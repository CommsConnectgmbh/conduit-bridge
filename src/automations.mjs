// Scheduled automations (Conduit 2.0, phase 4): the morning briefing and
// anything like it. Off unless the owner writes automations.json.
//
// A run has three stages, and only the middle one involves a model:
//   collecting   the owner's collect command fetches data (no model).
//   summarizing  Claude in the scheduled profile: no tools, no MCP, no hooks,
//                no settings (isolated-claude.mjs), or the local model if the
//                automation says so (isolated-local.mjs). Other people's text can
//                at worst distort the summary; there is nothing it could do.
//   delivering   the owner's deliver command (e.g. Telegram) and Web Push.
//
// States of a run (table automation_runs):
//   claimed → collecting → summarizing → delivering → done
//                                    ↘ failed (final) / back to claimed (retry)
//   skipped: the slot's window passed while the bridge was not running.
// One scheduled run per owner, automation and local date; a
// lock row for the owner and automation keeps scheduled runs, manual runs and resends from
// overlapping. At most MAX_ATTEMPTS attempts, RETRY_MS apart, inside the
// window; an emergency stop or a full bridge does not use up an attempt.
//
// Crash recovery on start (sweep): a run caught in collecting or summarizing
// is retried (its attempt counted); a run caught in delivering is finished
// with every channel still pending marked "unknown" — it may have gone out, so
// it is never sent blindly a second time.
//
// The emergency stop reaches every stage: commands and the model run in their
// own process groups, registered here, and are killed by stopAll(); each stage
// checks the stop before it starts; a run stopped this way never delivers.

import { mkdirSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { checkExecutable, loadAutomationsConfig } from "./automations-config.mjs";
import { COLLECT_TIMEOUT_MS, DELIVER_TIMEOUT_MS, MAX_COLLECT_BYTES, MAX_SOURCES, commandEnv, parseCollectOutput, runCommand } from "./automation-commands.mjs";
import { FAILURE_SUMMARY, deliveryPayload, headerFacts, renderHeader, scheduledPrompt, summaryOf } from "./automation-text.mjs";
import { addDays, dueSlot, localDate, nextSlot, slotOn } from "./schedule-time.mjs";
import { SUMMARIZE_DEADLINE_MS } from "./isolated-claude.mjs";

export const MAX_ATTEMPTS = 3;
export const RETRY_MS = 10 * 60 * 1000;
export const DEFER_MS = 60 * 1000;
export const LATE_AFTER_MS = 2 * 3600 * 1000;
export const MANUAL_THROTTLE_MS = 2 * 60 * 1000;
export const TICK_MS = 30 * 1000;
const FINAL = new Set(["done", "failed", "skipped"]);
const NON_RETRYABLE = new Set(["collect_invalid", "collect_too_large", "profile_mismatch", "engine_unconfirmed", "local_disabled"]);
const CHANNEL_STATES = new Set(["sent", "failed", "unknown", "off", "pending", "held"]);

export function ensureAutomationSchema(db) {
  for (const ddl of ["ALTER TABLE automation_runs ADD COLUMN notice_due INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE automation_runs ADD COLUMN delivery_started INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE automation_runs ADD COLUMN late_sent INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE automation_runs ADD COLUMN engine TEXT",
    "ALTER TABLE automation_runs ADD COLUMN local_model TEXT"]) {
    try { db.exec(ddl); } catch { /* table new or column present */ }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      automation_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      engine TEXT,
      local_model TEXT,
      slot_date TEXT,
      slot_at INTEGER,
      tz TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER,
      error_class TEXT,
      session_id TEXT,
      msg_id TEXT,
      header TEXT,
      summary TEXT,
      delivery TEXT,
      duration_ms INTEGER,
      tokens_in INTEGER,
      tokens_out INTEGER,
      notice_sent INTEGER NOT NULL DEFAULT 0,
      -- A failure notice that is owed but not yet sent (emergency stop, lock
      -- busy, restart). Kept in the table so it survives any number of restarts.
      notice_due INTEGER NOT NULL DEFAULT 0,
      -- Set when a delivery actually begins; only then can a cut-off delivery
      -- have gone out (and "pending" become "unknown" after a crash).
      delivery_started INTEGER NOT NULL DEFAULT 0,
      -- The "late" warning is acknowledged on its own: it must never stand in
      -- for the final failure notice.
      late_sent INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_automation_runs_created ON automation_runs(automation_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS automation_owner_meta (
      owner TEXT NOT NULL,
      automation_id TEXT NOT NULL,
      first_seen INTEGER NOT NULL,
      PRIMARY KEY (owner, automation_id)
    );
    CREATE TABLE IF NOT EXISTS automation_owner_locks (
      owner TEXT NOT NULL,
      automation_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      locked_at INTEGER NOT NULL,
      PRIMARY KEY (owner, automation_id)
    );
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('automation_runs') WHERE name = 'owner'").get()) {
      db.exec("ALTER TABLE automation_runs ADD COLUMN owner TEXT; DROP INDEX IF EXISTS idx_automation_slot");
    }
    // Keep the old index name so 3.10.4 can reopen this schema even after
    // different owners have used the same slot. Its inserts omit owner.
    db.exec(`
      DROP TABLE IF EXISTS automation_owner_upgrade;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_slot ON automation_runs(automation_id, slot_date)
        WHERE kind = 'schedule' AND owner IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_owner_slot ON automation_runs(owner, automation_id, slot_date)
        WHERE kind = 'schedule' AND owner IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_automation_owner_created ON automation_runs(owner, automation_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS automation_meta (automation_id TEXT PRIMARY KEY, first_seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS automation_locks (automation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, locked_at INTEGER NOT NULL);
    `);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const normalizeOwner = (owner) => String(owner || "").toLowerCase();

function adoptLegacyRuns(db, owner, knownOwners, recover) {
  if (!db.prepare("SELECT 1 FROM automation_runs WHERE owner IS NULL LIMIT 1").get()) return;
  const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    const hasSessions = !!hasTable.get("sessions");
    if (hasSessions) {
      // A linked chat proves the account even on a bridge used by multiple
      // accounts. On a conflict keep the existing owned slot and the old row.
      const linked = db.prepare(`SELECT r.id, s.user_email FROM automation_runs r
        JOIN sessions s ON s.id = r.session_id AND s.origin = 'schedule' AND s.automation_id = r.automation_id
        WHERE r.owner IS NULL AND s.user_email <> ''`);
      const assign = db.prepare("UPDATE OR IGNORE automation_runs SET owner = ? WHERE id = ? RETURNING *");
      for (const row of linked.all()) recover(assign.get(normalizeOwner(row.user_email), row.id));
    }
    // Older versions can write more unowned runs after a rollback. Adopt runs
    // without a surviving chat when all retained account evidence agrees.
    const retained = [];
    for (const [table, column] of [["sessions", "user_email"], ["paired_devices", "email"],
      ["e2e_devices", "email"], ["automation_runs", "owner"]]) {
      if (hasTable.get(table)) retained.push(...db.prepare(
        `SELECT DISTINCT ${column} AS owner FROM ${table} WHERE ${column} IS NOT NULL`
      ).all().map((row) => normalizeOwner(row.owner)));
    }
    const accounts = new Set([...knownOwners.map(normalizeOwner), ...retained].filter(Boolean));
    if (retained.includes(owner) && accounts.size === 1 && accounts.has(owner)) {
      const noChat = hasSessions
        ? "NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id = automation_runs.session_id)"
        : "1";
      const unlinked = db.prepare(`UPDATE OR IGNORE automation_runs SET owner = ? WHERE owner IS NULL AND ${noChat} RETURNING *`);
      for (const row of unlinked.all(owner)) recover(row);
      db.prepare("INSERT OR IGNORE INTO automation_owner_meta SELECT ?, automation_id, first_seen FROM automation_meta").run(owner);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function rowToRun(r) {
  if (!r) return null;
  let header = null, delivery = null;
  try { header = r.header ? JSON.parse(r.header) : null; } catch { /* keep null */ }
  try { delivery = r.delivery ? JSON.parse(r.delivery) : null; } catch { /* keep null */ }
  return {
    id: r.id, owner: r.owner, automationId: r.automation_id, kind: r.kind, slotDate: r.slot_date, slotAt: r.slot_at, tz: r.tz, state: r.state, attempts: r.attempts,
    engine: r.engine, localModel: r.local_model,
    nextAttemptAt: r.next_attempt_at, errorClass: r.error_class, sessionId: r.session_id, messageId: r.msg_id,
    header, summary: r.summary, delivery: delivery || { telegram: "off", push: "off" },
    durationMs: r.duration_ms, tokens: r.tokens_in === null || r.tokens_in === undefined ? null : { in: r.tokens_in, out: r.tokens_out },
    noticeSent: !!r.notice_sent, noticeDue: !!r.notice_due, deliveryStarted: !!r.delivery_started, lateSent: !!r.late_sent, createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at,
  };
}

/** The API view of a run: no internal fields. */
export function publicRun(run, now = Date.now()) {
  if (!run) return null;
  const late = run.kind === "schedule" && run.slotAt !== null && (
    (run.state === "done" && run.endedAt !== null && run.endedAt - run.slotAt > LATE_AFTER_MS)
    || (!FINAL.has(run.state) && now - run.slotAt > LATE_AFTER_MS));
  return {
    id: run.id, kind: run.kind, slotDate: run.slotDate, state: run.state, attempts: run.attempts,
    errorClass: run.errorClass, startedAt: run.startedAt, endedAt: run.endedAt, late,
    sessionId: run.sessionId, messageId: run.messageId, header: run.header, summary: run.summary,
    delivery: run.delivery, durationMs: run.durationMs, tokens: run.tokens,
  };
}

/**
 * deps:
 *   summarize({ run, automation, prompt, header, register }) → Promise<{ ok, errorClass, sessionId, messageId, text, usage, durationMs }>
 *       creates the chat (origin schedule) and runs the model in the scheduled profile.
 *   push({ automation, run, payload }) → Promise<"sent" | "failed" | "off">
 *   capacity() → boolean   a turn slot is free right now
 *   knownOwners() → string[]
 */
export function createAutomations({ db, configPath, workDir, emergency, log = () => {}, now = Date.now, localEnabled = true, deps }) {
  ensureAutomationSchema(db);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  let loaded = { enabled: false, reason: "not_configured", detail: null, config: null };
  // The config of the last enabled load. A run that is under way keeps it
  // when the app switches the briefing off or a config edit is rejected.
  let lastConfig = null;
  let running = 0;
  let ownerGeneration = 0;
  const currentOwner = () => normalizeOwner(loaded.config?.owner);
  const bindOwner = (owner, allowRejected = false) => {
    const generation = ownerGeneration;
    return () => generation === ownerGeneration && ownerMatches(owner, allowRejected);
  };
  const active = new Set(); // process handles of running stages
  let timer = null;
  let lastTick = now();
  let ticking = false;
  const lastResend = new Map(); // runId -> ms

  const Q = {
    bySlot: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND automation_id = ? AND slot_date = ? AND kind = 'schedule'`),
    byId: db.prepare(`SELECT * FROM automation_runs WHERE id = ?`),
    insert: db.prepare(`INSERT INTO automation_runs (id, automation_id, owner, kind, slot_date, slot_at, tz, state, attempts, next_attempt_at, delivery, created_at, engine, local_model)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`),
    update: db.prepare(`UPDATE automation_runs SET state = ?, attempts = ?, next_attempt_at = ?, error_class = ?, session_id = ?, msg_id = ?,
      header = ?, summary = ?, delivery = ?, duration_ms = ?, tokens_in = ?, tokens_out = ?, notice_sent = ?, notice_due = ?, delivery_started = ?, late_sent = ?, started_at = ?, ended_at = ? WHERE id = ? AND owner = ?`),
    latest: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND automation_id = ? ORDER BY COALESCE(slot_at, created_at) DESC, rowid DESC LIMIT 1`),
    latestOk: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND automation_id = ? AND state = 'done' AND error_class IS NULL ORDER BY COALESCE(slot_at, created_at) DESC, rowid DESC LIMIT 1`),
    seen: db.prepare(`INSERT INTO automation_owner_meta (owner, automation_id, first_seen) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`),
    firstSeen: db.prepare(`SELECT first_seen FROM automation_owner_meta WHERE owner = ? AND automation_id = ?`),
    lastManual: db.prepare(`SELECT created_at FROM automation_runs WHERE owner = ? AND automation_id = ? AND kind = 'manual' ORDER BY created_at DESC LIMIT 1`),
    recoverable: db.prepare(`SELECT * FROM automation_runs WHERE owner IS NOT NULL AND state IN ('collecting', 'summarizing', 'delivering')`),
    open: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND automation_id = ? AND state NOT IN ('done', 'failed', 'skipped')`),
    lock: db.prepare(`INSERT INTO automation_owner_locks (owner, automation_id, run_id, locked_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`),
    unlock: db.prepare(`DELETE FROM automation_owner_locks WHERE owner = ? AND automation_id = ? AND run_id = ?`),
    clearLocks: db.prepare(`DELETE FROM automation_owner_locks`),
    finalPending: db.prepare(`SELECT * FROM automation_runs WHERE owner IS NOT NULL AND state IN ('done', 'failed') AND delivery_started = 1 AND delivery LIKE '%"pending"%'`),
    undelivered: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND state = 'delivering' AND delivery_started = 0`),
    noticesDue: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND notice_due = 1 AND notice_sent = 0`),
    resumeHeld: db.prepare(`UPDATE automation_runs SET next_attempt_at = ? WHERE owner = ? AND state = 'claimed' AND error_class = 'emergency'`),
    isLocked: db.prepare(`SELECT 1 FROM automation_owner_locks WHERE owner = ? AND automation_id = ?`),
    runsBetween: db.prepare(`SELECT * FROM automation_runs WHERE owner = ? AND kind = 'schedule' AND slot_date >= ? AND slot_date <= ? ORDER BY slot_date ASC`),
  };

  const save = (r) => Q.update.run(r.state, r.attempts, r.nextAttemptAt ?? null, r.errorClass ?? null, r.sessionId ?? null, r.messageId ?? null,
    r.header ? JSON.stringify(r.header) : null, r.summary ?? null, JSON.stringify(r.delivery || { telegram: "off", push: "off" }),
    r.durationMs ?? null, r.tokens ? r.tokens.in : null, r.tokens ? r.tokens.out : null, r.noticeSent ? 1 : 0, r.noticeDue ? 1 : 0, r.deliveryStarted ? 1 : 0, r.lateSent ? 1 : 0, r.startedAt ?? null, r.endedAt ?? null, r.id, r.owner);
  const get = (id) => rowToRun(Q.byId.get(id));

  const register = (h, on) => { if (on) active.add(h); else active.delete(h); };
  const stopped = () => emergency?.active === true;
  const disabledEngine = (r) => localEnabled || r.engine === "claude" ? null
    : r.engine === "local" ? "local_disabled" : "engine_unconfirmed";

  function readConfig(knownOwners = deps.knownOwners()) {
    let next = loadAutomationsConfig(configPath, { knownOwners });
    // A rejected file takes precedence over the app briefing.
    if (!next.enabled && next.reason === "not_configured" && deps.builtinConfig) {
      let b = null;
      try { b = deps.builtinConfig(); } catch (e) { log("error", "builtin_briefing_failed", { err: String(e?.message || e).slice(0, 120) }); }
      if (b) next = { enabled: true, reason: null, detail: null, config: b, builtin: true };
    }
    return next;
  }

  function ownerMatches(owner, allowRejected = false) {
    if (!owner || normalizeOwner(lastConfig?.owner) !== owner) return false;
    const knownOwners = deps.knownOwners();
    if (!knownOwners.map(normalizeOwner).includes(owner)) return false;
    const next = readConfig(knownOwners);
    return next.enabled ? normalizeOwner(next.config.owner) === owner
      : allowRejected || next.reason === "not_configured";
  }

  function reload() {
    const knownOwners = deps.knownOwners();
    loaded = readConfig(knownOwners);
    const previousOwner = normalizeOwner(lastConfig?.owner);
    if (previousOwner && (loaded.enabled
      ? previousOwner !== currentOwner()
      : !knownOwners.map(normalizeOwner).includes(previousOwner))) ownerGeneration++;
    if (loaded.enabled) {
      const owner = currentOwner();
      lastConfig = loaded.config;
      adoptLegacyRuns(db, owner, knownOwners, recoverRun);
      for (const a of loaded.config.automations) Q.seen.run(owner, a.id, now());
    } else if (loaded.reason !== "not_configured") {
      log("warn", "automations_config_rejected", { reason: loaded.reason, detail: loaded.detail });
    }
    return loaded;
  }

  function automationById(id, owner = currentOwner()) {
    return owner && currentOwner() === owner ? loaded.config.automations.find((a) => a.id === id) || null : null;
  }

  function tryLock(r) {
    return Q.lock.run(r.owner, r.automationId, r.id, now()).changes === 1;
  }
  const unlock = (r) => Q.unlock.run(r.owner, r.automationId, r.id);

  /** Startup also recovers runs that could only be attributed after a reload. */
  function recoverRun(row) {
    if (!row) return;
    const r = rowToRun(row);
    if (r.state === "collecting" || r.state === "summarizing") {
      // The interrupted attempt was counted when it started.
      r.errorClass = "bridge_restart";
      if (r.attempts >= MAX_ATTEMPTS) {
        r.state = "failed";
        r.endedAt = now();
        r.noticeDue = true;
      } else {
        r.state = "claimed";
        r.nextAttemptAt = now();
      }
      save(r);
      log("warn", "automation_run_recovered", { id: r.id, automation: r.automationId, from: row.state });
      return;
    }
    if (r.state === "delivering" && !r.deliveryStarted) {
      // Written, but nothing was sent yet: the next tick delivers it.
      log("warn", "automation_delivery_resumed", { id: r.id, automation: r.automationId });
      return;
    }
    if (!r.deliveryStarted || (r.state !== "delivering" && r.state !== "done" && r.state !== "failed")) return;
    const pending = ["telegram", "push"].filter((ch) => r.delivery[ch] === "pending");
    if (r.state !== "delivering" && !pending.length) return;
    for (const ch of pending) r.delivery[ch] = "unknown";
    if (r.state === "delivering") {
      r.state = "done";
      r.endedAt ??= now();
    }
    save(r);
    log("warn", "automation_delivery_unknown", { id: r.id, automation: r.automationId });
  }

  function sweep() {
    Q.clearLocks.run();
    for (const row of Q.finalPending.all()) recoverRun(row);
    for (const row of Q.recoverable.all()) recoverRun(row);
  }

  /** The automation's own sources, then the connections set up in the app. */
  async function runCollect(a, r, canContinue) {
    const own = await runOwnCollect(a, r.tz);
    if (!canContinue()) return own;
    if (!own.ok || !deps.extraSources) return own;
    // The connections are the bridge owner's: they go only into briefings of
    // that same account, never into one an automations.json gives to another.
    const connOwner = String(deps.connectionsOwner?.() || "").toLowerCase();
    if (!connOwner || r.owner !== connOwner) return own;
    if (stopped()) return { ok: false, errorClass: "emergency" };
    let extra = [];
    try { extra = await deps.extraSources({ register, localOnly: a.engine === "local" }); } catch (e) { log("error", "connections_collect_failed", { err: String(e?.message || e).slice(0, 120) }); }
    if (stopped()) return { ok: false, errorClass: "emergency" };
    const ids = new Set(own.sources.map((s) => s.id));
    const sources = [...own.sources, ...extra.filter((s) => !ids.has(s.id))].slice(0, MAX_SOURCES);
    return { ...own, sources };
  }

  async function runOwnCollect(a, tz) {
    if (!a.collect) return { ok: true, sources: [] };
    try { checkExecutable(a.collect[0]); } catch { return { ok: false, errorClass: "collect_failed" }; }
    const out = await runCommand({
      argv: a.collect, timeoutMs: COLLECT_TIMEOUT_MS, maxBytes: MAX_COLLECT_BYTES,
      env: commandEnv(process.env, tz), cwd: workDir, register,
    });
    if (out.stopped) return { ok: false, errorClass: "emergency" };
    if (out.tooLarge) return { ok: false, errorClass: "collect_too_large" };
    if (out.timedOut || out.spawnError || out.code !== 0) {
      // Why, for the log: on 25.11.2026 three attempts failed and nothing said
      // whether the command timed out, could not start or exited with an error.
      log("warn", "automation_collect_failed", { automation: a.id, code: out.code ?? null, signal: out.signal || null, timedOut: !!out.timedOut, spawnError: !!out.spawnError });
      return { ok: false, errorClass: "collect_failed" };
    }
    return parseCollectOutput(out.stdout);
  }

  /** Source to-dos of this run; a failure here never stops the briefing. */
  function syncSourceTodos(a, r, sources) {
    if (!deps.todos) return;
    for (const src of sources) {
      // No `tasks` field: the source says nothing about to-dos, so nothing
      // is added or closed. An empty list does close (everything was settled).
      if (!Array.isArray(src.tasks)) continue;
      try {
        deps.todos.syncSource(r.owner, { automationId: a.id, sourceId: src.id, sourceTitle: src.title, status: src.status, tasks: src.tasks, cut: !!src.tasksCut, runId: r.id });
      } catch (e) { log("error", "todos_sync_failed", { automation: a.id, source: src.id, err: String(e?.message || e).slice(0, 120) }); }
    }
  }

  function todoCounts(owner) {
    if (!deps.todos) return null;
    try { return { open: deps.todos.openCount(owner) }; } catch { return null; }
  }

  async function deliver(a, r, { header, summary, fullText }, canContinue) {
    if (!canContinue()) return;
    const payload = deliveryPayload({ automation: a, run: r, header, summary, fullText, appHint: "Details in Conduit", todos: todoCounts(r.owner) });
    if (stopped()) {
      r.delivery = { telegram: a.deliver ? "held" : "off", push: a.push ? "held" : "off" };
      save(r);
      return;
    }
    r.delivery = { telegram: a.deliver ? "pending" : "off", push: a.push ? "pending" : "off" };
    r.deliveryStarted = true;
    save(r);
    let haltedByStop = false;
    if (a.deliver) {
      let res = "failed";
      try {
        checkExecutable(a.deliver[0]);
        const out = await runCommand({ argv: a.deliver, stdin: JSON.stringify(payload), timeoutMs: DELIVER_TIMEOUT_MS,
          env: commandEnv(process.env, r.tz), cwd: workDir, register });
        // Killed while sending: it may have gone out.
        res = out.stopped || out.timedOut ? "unknown" : out.code === 0 ? "sent" : "failed";
        if (out.stopped) haltedByStop = true;
      } catch { res = "failed"; }
      r.delivery.telegram = res;
      save(r);
    }
    if (a.push) {
      // A stop during the Telegram step ends the whole delivery, even if the
      // stop was released again before that process ended.
      if (stopped() || haltedByStop || !canContinue()) r.delivery.push = "held";
      else {
        let res = "failed";
        const ac = new AbortController();
        const h = { stop: () => ac.abort(), killNow: () => ac.abort() };
        register(h, true);
        try {
          res = await deps.push({ automation: a, run: r, signal: ac.signal, payload: { t: "briefing", a: a.id, r: r.id, title: r.errorClass ? `${a.title}: failed` : `${a.title} ready`, body: "Tap to open" } });
        } catch { res = "failed"; } finally { register(h, false); }
        // Stopped while sending: it may have reached the push service.
        if (ac.signal.aborted) res = "unknown";
        r.delivery.push = CHANNEL_STATES.has(res) ? res : "failed";
      }
      save(r);
    }
  }

  async function notifyFailure(a, r, cls, canContinue = bindOwner(r.owner)) {
    if (!canContinue()) return;
    // Nothing can be told for a run whose engine is switched off; drop the debt,
    // or the sweep picks the row up again on every tick.
    if (disabledEngine(r)) {
      if (r.noticeDue) { r.noticeDue = false; save(r); }
      return;
    }
    // A failed or late local run has no confirmed briefing to give to the
    // external command. The app can still receive a status notification.
    if (r.engine === "local") a = { ...a, deliver: null };
    const late = cls === "late";
    if (late ? (r.lateSent || r.noticeSent) : r.noticeSent) return;
    if (stopped()) {
      // Not now, but not forgotten: a failure is told after the release. A
      // "late" warning only matters while it is current, so it is dropped.
      if (!late && !r.noticeDue) { r.noticeDue = true; save(r); }
      return;
    }
    if (late) r.lateSent = true;
    else { r.noticeSent = true; r.noticeDue = false; }
    // One write: the notice is taken AND its delivery has begun. A crash after
    // it leaves "pending" channels that the sweep marks unknown, never a notice
    // that is neither owed nor sent.
    r.delivery = { telegram: a.deliver ? "pending" : "off", push: a.push ? "pending" : "off" };
    r.deliveryStarted = true;
    save(r);
    const summary = FAILURE_SUMMARY[cls] || FAILURE_SUMMARY.summarize_failed;
    await deliver(a, r, { header: r.header ? renderHeader(r.header.sources) : "", summary, fullText: null }, canContinue);
  }

  /** Not counted as an attempt; try again shortly. */
  function defer(r, cls) {
    r.state = "claimed";
    r.errorClass = cls;
    r.nextAttemptAt = now() + DEFER_MS;
    save(r);
  }

  async function fail(a, r, cls, canContinue) {
    const retry = !NON_RETRYABLE.has(cls) && cls !== "expired" && r.attempts < MAX_ATTEMPTS && now() + RETRY_MS < windowEnd(a, r);
    r.errorClass = cls;
    if (retry) {
      r.state = "claimed";
      r.nextAttemptAt = now() + RETRY_MS;
      save(r);
      log("warn", "automation_attempt_failed", { id: r.id, automation: a.id, cls, attempt: r.attempts });
      return;
    }
    r.state = "failed";
    r.endedAt = now();
    // Final state and "a notice is owed" in one write: a crash right after
    // cannot leave a failed run that nobody is told about.
    if (!r.noticeSent) r.noticeDue = true;
    save(r);
    log("warn", "automation_run_failed", { id: r.id, automation: a.id, cls, attempts: r.attempts });
    await notifyFailure(a, r, cls, canContinue);
  }

  /** End of the time a run may still deliver in: slot (or creation) + window. */
  function windowEnd(a, r) {
    return (r.kind === "schedule" && r.slotAt !== null ? r.slotAt : r.createdAt) + a.windowMs;
  }
  const pastWindow = (a, r) => now() >= windowEnd(a, r);

  async function execute(a, r) {
    running++;
    try { return await executeRun(a, r); } finally { running--; }
  }

  async function executeRun(a, r) {
    if (!ownerMatches(r.owner)) return "owner_changed";
    const canContinue = bindOwner(r.owner, true);
    if (!tryLock(r)) return "busy";
    let tmp = null;
    try {
      if (stopped()) { defer(r, "emergency"); return "emergency"; }
      if (pastWindow(a, r)) { await fail(a, r, "expired"); return "failed"; }
      if (r.attempts >= MAX_ATTEMPTS) { await fail(a, r, r.errorClass || "summarize_failed"); return "failed"; }
      if (!deps.capacity()) { defer(r, "capacity"); return "capacity"; }
      // Rows from before engine selection was recorded cannot safely be retried.
      if ((r.engine !== "local" && r.engine !== "claude") || (r.engine === "claude" && a.engine === "local")) {
        await fail(a, r, "engine_unconfirmed"); return "failed";
      }
      const disabled = disabledEngine(r);
      if (disabled) { await fail(a, r, disabled); return "failed"; }
      a = { ...a, engine: r.engine, localModel: r.localModel };
      r.attempts += 1;
      r.state = "collecting";
      r.errorClass = null;
      r.startedAt = now();
      save(r);
      const c = await runCollect(a, r, canContinue);
      if (!canContinue()) return endOwnerChanged(r);
      if (c.errorClass === "emergency" || stopped()) { r.attempts -= 1; defer(r, "emergency"); return "emergency"; }
      if (!c.ok) { await fail(a, r, c.errorClass, canContinue); return "failed"; }
      const sources = c.sources;
      r.header = headerFacts(sources);
      save(r);
      syncSourceTodos(a, r, sources);
      if (sources.length && sources.every((s) => s.status === "error")) { await fail(a, r, "all_sources_failed", canContinue); return "failed"; }

      if (pastWindow(a, r)) { await fail(a, r, "expired", canContinue); return "failed"; }
      // Collecting took time; live chats may have filled every slot since.
      if (!deps.capacity()) { r.attempts -= 1; defer(r, "capacity"); return "capacity"; }
      r.state = "summarizing";
      save(r);
      tmp = mkdtempSync(join(workDir, "run-"));
      const date = r.slotDate || localDate(now(), r.tz);
      const prompt = scheduledPrompt({ title: a.title, date, tz: r.tz, ownerPrompt: a.prompt, sources });
      const s = await deps.summarize({ run: r, automation: a, prompt, header: renderHeader(sources), cwd: tmp, register, canContinue,
        deadlineMs: Math.max(1000, Math.min(SUMMARIZE_DEADLINE_MS, windowEnd(a, r) - now())) });
      if (!canContinue()) return endOwnerChanged(r);
      r.sessionId = s.sessionId ?? r.sessionId;
      r.messageId = s.messageId ?? r.messageId;
      r.durationMs = s.durationMs ?? null;
      r.tokens = s.usage || null;
      save(r);
      if (s.errorClass === "stopped" || stopped()) { r.attempts -= 1; defer(r, "emergency"); return "emergency"; }
      if (!s.ok) { await fail(a, r, s.errorClass || "summarize_failed", canContinue); return "failed"; }
      r.summary = summaryOf(s.text);
      if (Array.isArray(s.todos) && deps.todos) {
        try { deps.todos.replaceBriefing(r.owner, { automationId: a.id, runId: r.id, todos: s.todos }); }
        catch (e) { log("error", "todos_briefing_failed", { automation: a.id, err: String(e?.message || e).slice(0, 120) }); }
      }
      // Written, but the window is over (e.g. the Mac slept meanwhile): keep
      // it in the app, do not send a morning briefing in the afternoon.
      if (pastWindow(a, r)) {
        r.state = "done"; r.errorClass = "expired"; r.endedAt = now();
        r.delivery = { telegram: "off", push: "off" };
        save(r);
        return "done";
      }
      r.state = "delivering";
      // This delivery has not begun yet (a late warning may have set the flag
      // earlier); same write as the state, so a crash here resumes it.
      r.deliveryStarted = false;
      save(r);
      await deliver(a, r, { header: renderHeader(sources), summary: r.summary, fullText: s.text }, canContinue);
      r.state = "done";
      r.endedAt = now();
      save(r);
      log("info", "automation_run_done", { id: r.id, automation: a.id, kind: r.kind, telegram: r.delivery.telegram, push: r.delivery.push });
      return "done";
    } catch (e) {
      log("error", "automation_run_crashed", { id: r.id, automation: a.id, err: String(e?.message || e).slice(0, 200) });
      if (!canContinue()) return endOwnerChanged(r);
      try { await fail(a, r, "summarize_failed", canContinue); } catch { /* logged above */ }
      return "failed";
    } finally {
      if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } }
      unlock(r);
    }
  }

  function endOwnerChanged(r) {
    r.state = "failed";
    r.errorClass = "owner_changed";
    r.nextAttemptAt = null;
    r.endedAt = now();
    r.noticeDue = false;
    r.delivery = { telegram: "off", push: "off" };
    save(r);
    return "owner_changed";
  }

  function newRun(a, kind, slot) {
    const id = `r_${randomUUID()}`;
    const ch = JSON.stringify({ telegram: a.deliver ? "pending" : "off", push: a.push ? "pending" : "off" });
    const res = Q.insert.run(id, a.id, currentOwner(), kind, slot?.slotDate ?? null, slot?.slotAt ?? null, loaded.config.tz, "claimed", now(), ch, now(), a.engine ?? "claude", a.localModel ?? null);
    return res.changes === 1 ? get(id) : null;
  }

  async function tickOnce() {
    if (!loaded.enabled) return;
    const config = loaded.config;
    const owner = currentOwner();
    const canContinue = bindOwner(owner);
    if (!canContinue()) return;
    // Deliveries a crash interrupted before anything was sent.
    if (!stopped()) {
      for (const row of Q.undelivered.all(owner)) {
        if (!canContinue() || loaded.config !== config) return;
        const r = rowToRun(row);
        const a = automationById(r.automationId, owner);
        if (!a || !tryLock(r)) continue;
        try {
          const disabled = disabledEngine(r);
          if (disabled) {
            r.delivery = { telegram: "off", push: "off" };
            await fail(a, r, disabled);
          } else if (pastWindow(a, r)) {
            // Same rule as a run that finishes late: kept, not sent.
            r.state = "done"; r.errorClass = "expired"; r.endedAt = r.endedAt ?? now();
            r.delivery = { telegram: "off", push: "off" };
            save(r);
          } else {
            const fullText = a.deliverFull && deps.fullText ? await deps.fullText(r) : null;
            if (!canContinue()) return;
            await deliver(a, r, { header: r.header ? renderHeader(r.header.sources) : "", summary: r.summary || "", fullText }, canContinue);
            r.state = "done"; r.endedAt = r.endedAt ?? now(); save(r);
          }
        } finally { unlock(r); }
      }
    }
    // Owed failure notices (stored): sent when nothing stops them; a busy
    // lock or an active stop leaves them for a later tick.
    if (!stopped()) {
      for (const row of Q.noticesDue.all(owner)) {
        if (!canContinue() || loaded.config !== config) return;
        const r = rowToRun(row);
        const a = automationById(r.automationId, owner);
        if (!a || !tryLock(r)) continue;
        try { await notifyFailure(a, r, r.errorClass || "summarize_failed", canContinue); } finally { unlock(r); }
      }
    }
    const t = now();
    const tz = config.tz;
    for (const a of config.automations) {
      if (!canContinue() || loaded.config !== config) return;
      // Windows that ended without any run: the bridge was off (skipped).
      for (let back = 7; back >= 0; back--) {
        const date = addDays(localDate(t, tz), -back);
        const s = slotOn(a.schedule, date, tz);
        const since = Q.firstSeen.get(owner, a.id)?.first_seen ?? t;
        if (s && s.slotAt >= since && t >= s.slotAt + a.windowMs && !Q.bySlot.get(owner, a.id, date)) {
          const id = `r_${randomUUID()}`;
          Q.insert.run(id, a.id, owner, "schedule", date, s.slotAt, tz, "skipped", null, JSON.stringify({ telegram: "off", push: "off" }), t, a.engine ?? "claude", a.localModel ?? null);
        }
      }
      const due = dueSlot(a.schedule, tz, t, a.windowMs);
      let r = due ? rowToRun(Q.bySlot.get(owner, a.id, due.slotDate)) || newRun(a, "schedule", due) : null;
      // Open runs whose window is over: expired.
      for (const row of Q.open.all(owner, a.id)) {
        const o = rowToRun(row);
        if (!canContinue() || loaded.config !== config) return;
        if (t < windowEnd(a, o)) continue;
        if (!tryLock(o)) continue;
        try {
          if (o.state === "delivering" && !o.deliveryStarted) {
            // The briefing was written; only its delivery is too late. It is a
            // result (kept, viewable), not a failure, whatever stops sending.
            o.state = "done"; o.errorClass = "expired"; o.endedAt = o.endedAt ?? t;
            o.delivery = { telegram: "off", push: "off" };
            save(o);
            continue;
          }
          o.state = "failed"; o.errorClass = "expired"; o.endedAt = t;
          if (!o.noticeSent) o.noticeDue = true;
          save(o);
          log("warn", "automation_run_expired", { id: o.id, automation: a.id });
          await notifyFailure(a, o, "expired", canContinue);
        } finally { unlock(o); }
      }
      // Manual runs that were deferred (emergency stop, no free slot, restart).
      for (const row of Q.open.all(owner, a.id)) {
        if (!canContinue() || loaded.config !== config) return;
        if (row.kind !== "manual" || row.state !== "claimed") continue;
        if ((row.next_attempt_at ?? 0) <= now() && !Q.isLocked.get(owner, a.id)) await execute(a, rowToRun(row));
      }
      if (!canContinue() || loaded.config !== config) return;
      if (!r) continue;
      r = get(r.id);
      if (FINAL.has(r.state)) continue;
      // Late notice once, never during an emergency stop.
      if (t - r.slotAt > LATE_AFTER_MS && !r.lateSent && !r.noticeSent && !stopped() && tryLock(r)) {
        try { await notifyFailure(a, r, "late", canContinue); } finally { unlock(r); }
        r = get(r.id);
      }
      if (r.state === "claimed" && (r.nextAttemptAt ?? 0) <= now()) await execute(a, r);
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try { await tickOnce(); } catch (e) { log("error", "automation_tick_failed", { err: String(e?.message || e).slice(0, 200) }); } finally { ticking = false; }
  }

  return {
    get enabled() { return loaded.enabled; },
    reload,
    sweep,
    tick,
    /** Start the timer. A jump in wall time (wake from sleep) ticks at once. */
    start() {
      reload();
      sweep();
      const loop = () => {
        const t = now();
        const jumped = Math.abs(t - lastTick - TICK_MS) > 2 * 60 * 1000;
        lastTick = t;
        if (jumped) log("info", "automation_clock_jump", {});
        tick();
      };
      timer = setInterval(loop, TICK_MS);
      timer.unref?.();
      setImmediate(() => tick());
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    /** Emergency stop: kill every running stage. */
    stopAll() {
      let n = 0;
      for (const h of [...active]) { try { h.stop(); n++; } catch { /* gone */ } }
      return n;
    },
    activeCount() { return active.size; },
    /** After the emergency stop is released: held runs go on right away. */
    resumeAfterEmergency() {
      Q.resumeHeld.run(now(), currentOwner());
      setImmediate(() => tick());
    },
    /** Bridge shutdown: the groups are detached and would outlive us. */
    killAllNow() {
      if (timer) clearInterval(timer);
      timer = null;
      for (const h of [...active]) { try { (h.killNow || h.stop)(); } catch { /* gone */ } }
    },

    status() {
      const t = now();
      if (!loaded.enabled) return { enabled: false, reason: loaded.reason, tz: null, automations: [] };
      return {
        enabled: true, reason: null, tz: loaded.config.tz,
        // Where the briefing is set up: in the app (3.9.0) or in automations.json.
        source: loaded.builtin ? "app" : "file",
        automations: loaded.config.automations.map((a) => ({
          id: a.id, title: a.title, schedule: a.schedule,
          nextAt: nextSlot(a.schedule, loaded.config.tz, t)?.slotAt ?? null,
          channels: { telegram: !!a.deliver, push: a.push },
          lastRun: publicRun(rowToRun(Q.latest.get(currentOwner(), a.id)), t),
          latestOk: publicRun(rowToRun(Q.latestOk.get(currentOwner(), a.id)), t),
        })),
      };
    },

    /** Manual run ("Create now"). Never counts as the day's scheduled run. */
    runNow(id) {
      const owner = currentOwner();
      const a = automationById(id);
      if (!a || !ownerMatches(owner)) return { ok: false, error: "disabled" };
      if (stopped()) return { ok: false, error: "emergency" };
      if (Q.isLocked.get(owner, a.id)) return { ok: false, error: "busy" };
      const last = Q.lastManual.get(owner, a.id);
      if (last && now() - last.created_at < MANUAL_THROTTLE_MS) return { ok: false, error: "throttled" };
      const r = newRun(a, "manual", null);
      execute(a, r).catch(() => {});
      return { ok: true, runId: r.id };
    },

    /** Resend the stored header and summary of a finished run. */
    redeliver(runId) {
      const r = get(runId);
      const a = r ? automationById(r.automationId, r.owner) : null;
      if (!r || !a || !ownerMatches(r.owner)) return { ok: false, error: "not_deliverable" };
      if (r.state !== "done" || !r.summary) return { ok: false, error: "not_deliverable" };
      if (disabledEngine(r)) return { ok: false, error: "not_deliverable" };
      if (stopped()) return { ok: false, error: "emergency" };
      if (now() - (lastResend.get(r.id) || -Infinity) < MANUAL_THROTTLE_MS) return { ok: false, error: "throttled" };
      if (!tryLock(r)) return { ok: false, error: "busy" };
      const canContinue = bindOwner(r.owner);
      lastResend.set(r.id, now());
      (async () => {
        try {
          // The run stays "done": a resend is not a new result. deliver()
          // stores the pending channels and the delivery start in one write,
          // so a crash leaves them to the sweep ("unknown"); the owner can
          // simply resend again.
          await deliver(a, r, { header: r.header ? renderHeader(r.header.sources) : "", summary: r.summary, fullText: a.deliverFull && deps.fullText ? await deps.fullText(r) : null }, canContinue);
        } finally {
          unlock(r);
        }
      })().catch(() => {});
      return { ok: true };
    },

    /** Scheduled runs per local date, for the week view. */
    runsBetween(fromDate, toDate) {
      return Q.runsBetween.all(currentOwner(), fromDate, toDate).map((row) => ({ ...publicRun(rowToRun(row), now()), automationId: row.automation_id }));
    },

    _get: get,
    _config: () => (loaded.enabled ? loaded.config : running > 0 ? lastConfig : null),
  };
}
