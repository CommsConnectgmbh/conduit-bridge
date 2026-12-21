// Conduit 2.0 phase 4, wired into the bridge: automations (scheduled
// briefings), the week overview and Web Push. Everything here is off until the
// owner writes automations.json; without it the routes answer "not
// configured" and nothing is scheduled.
//
// What server.mjs hands in is small on purpose (who the owner can be, how many
// turns run, the emergency stop, the journal); the security-relevant parts
// (no-tools profile, command runner, push policy) live in their own modules
// with their own tests.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  appendAssistant, createScheduleSession, listMessages, insertAssistantPlaceholder, insertUserMessage, kvGet, kvSet, lastLocalModel, setMessageStatus,
  hasClaudeScheduleTurn, pinScheduleChat, pinScheduleChats, scheduleLocalModel, setTurnEnd, setTurnOrigin, savePushSubscription, deletePushSubscription, deletePushEndpoint, pushSubscriptionsForDevice,
  pushSubscriptionsForOwner, recordPushResult, sessionOwner, turnsBetween, turnMetaSince,
} from "./db.mjs";
import { createAutomations } from "./automations.mjs";
import { runIsolatedClaude } from "./isolated-claude.mjs";
import { runIsolatedLocal } from "./isolated-local.mjs";
import { b64u, generateVapidPrivateKey, sendPush, validateSubscription, vapidKeys } from "./webpush.mjs";
import { addDays, dayBounds, localDate, systemZone } from "./schedule-time.mjs";
import { followUpEngine } from "./schedule-engine.mjs";
import { FAILURE_SUMMARY } from "./automation-text.mjs";
import { splitTodos } from "./todos.mjs";
import { DELIVER_TIMEOUT_MS, commandEnv, runCommand } from "./automation-commands.mjs";
import { checkExecutable } from "./automations-config.mjs";

export { VAPID_ENV, takeVapidKeyFromEnv } from "./vapid-env.mjs";
const VAPID_FILE = "vapid-private.key";
const VAPID_FP_KEY = "vapid_public_fp";
const PUSH_TEST_THROTTLE_MS = 60_000;

/**
 * Key resolution, failing closed on a change: a new key would silently
 * invalidate every subscription (push services answer 403 forever).
 *   env key   → use it (owner keeps it in a secret store)
 *   key file  → use it (0600 in the bridge's private folder)
 *   neither, but a fingerprint is on record → "vapid_mismatch", push off
 *   neither, nothing on record → generate the file (first use)
 */
export function resolveVapid({ envKey, dbDir }) {
  let priv = envKey;
  const file = join(dbDir, VAPID_FILE);
  if (!priv && existsSync(file)) priv = readFileSync(file, "utf8").trim();
  const recorded = kvGet(VAPID_FP_KEY);
  if (!priv) {
    if (recorded) return { keys: null, reason: "vapid_mismatch" };
    priv = generateVapidPrivateKey();
    writeFileSync(file, priv + "\n", { mode: 0o600, flag: "wx" });
  }
  let keys;
  try { keys = vapidKeys(priv); } catch { return { keys: null, reason: "vapid_mismatch" }; }
  const fp = createHash("sha256").update(keys.publicRaw).digest("hex").slice(0, 32);
  if (!recorded) kvSet(VAPID_FP_KEY, fp);
  else if (recorded !== fp) return { keys: null, reason: "vapid_mismatch" };
  return { keys, reason: null };
}

export function createPhase4({ dbDir, db, emergency, journal = null, log, claudeBin, claudeModel, knownOwners, activeTurns, maxTurns, vapidEnvKey, todos = null, connections = null, ownerEmail = () => null, send = sendPush, runLocal = runIsolatedLocal, localEnabled = process.env.CONDUIT_LOCAL_BRIEFING !== "0" }) {
  let summarizing = 0;
  const testPushes = new Set(); // AbortControllers of /api/push/test sends
  const alertRuns = new Set();  // runCommand handles of alert deliveries
  let vapid = { keys: null, reason: "not_configured" };
  const lastPushTest = new Map();

  const localSetting = process.env.CONDUIT_LOCAL_BRIEFING !== undefined;
  const localHistoryKey = "automation.local.history";
  const localKey = (owner, id) => "automation.local.owner:" + JSON.stringify([owner.toLowerCase(), id]);

  const automations = createAutomations({
    db, emergency, log, localEnabled,
    configPath: join(dbDir, "automations.json"),
    workDir: join(dbDir, "automations-work"),
    deps: {
      knownOwners,
      capacity: () => activeTurns() + summarizing < maxTurns,
      summarize,
      todos,
      builtinConfig: connections ? builtinConfig : null,
      extraSources: connections ? (o) => connections.extraSources(o) : null,
      connectionsOwner: () => ownerEmail(),
      push: pushToOwner,
      // The stored answer of a run, for a delivery resumed after a restart.
      fullText: async (run) => {
        if (!run.owner || !run.sessionId || !run.messageId) return null;
        const sidOwner = sessionOwner(run.sessionId);
        if (sidOwner?.toLowerCase() !== run.owner) return null;
        const m = (listMessages(run.sessionId, sidOwner) || []).find((x) => x.id === run.messageId);
        return m?.content || null;
      },
    },
  });

  // Preserve evidence left by earlier local-briefing builds before those
  // chats or runs can be removed. The marker also survives config changes.
  if (localSetting || (kvGet(localHistoryKey) !== "1" && db.prepare(`SELECT
    EXISTS (SELECT 1 FROM bridge_kv WHERE key GLOB 'automation.local.owner:*')
    OR EXISTS (SELECT 1 FROM sessions WHERE origin = 'schedule' AND (schedule_local_model IS NOT NULL OR engine = 'local'))
    OR EXISTS (SELECT 1 FROM automation_runs WHERE engine = 'local' OR local_model IS NOT NULL) AS seen`).get().seen === 1)) {
    kvSet(localHistoryKey, "1");
  }

  function builtinConfig() {
    // The app configuration always uses Claude, including its connectors.
    if (kvGet(localHistoryKey) === "1") return null;
    return connections.builtinConfig(ownerEmail());
  }

  // While a run is under way after the app switched its briefing off, this is
  // still the config that run started with (automations.mjs _config).
  function config() { return automations._config(); }

  /** Save the local choice in each chat before replacing a remembered config. */
  function noteEngines() {
    const st = automations.status();
    if (!st.enabled || st.source !== "file") return;
    const { owner, automations: entries } = config();
    if (entries.some((a) => a.engine === "local")) kvSet(localHistoryKey, "1");
    for (const a of entries) {
      const key = localKey(owner, a.id);
      const previous = kvGet(key);
      const model = a.engine === "local" ? a.localModel : "";
      if (previous || model) {
        pinScheduleChats(owner, a.id, previous || model);
        kvSet(key, model);
      }
    }
  }
  /** Engine for a question in a chat of this automation (schedule-engine.mjs). */
  function followUp(sid, automationId) {
    const owner = sessionOwner(sid);
    if (!owner) return { engine: null, reason: "config" };
    const st = automations.status();
    const cfg = st.source === "file" ? config() : null;
    const choice = followUpEngine({
      pinned: scheduleLocalModel(sid),
      localUsed: lastLocalModel(sid),
      automation: cfg?.owner.toLowerCase() === owner.toLowerCase() ? cfg.automations.find((a) => a.id === automationId) || null : null,
      remembered: kvGet(localKey(owner, automationId)) || null,
      rejected: !st.enabled && st.reason !== "not_configured",
    });
    if (choice.engine === "local") {
      pinScheduleChat(sid, choice.model);
      return { engine: null, reason: "local_follow_up" };
    }
    // An old chat can have been created just before a crash, without a model
    // recorded anywhere. Allow Claude only with evidence of a Claude turn.
    if (choice.engine === "claude" && !hasClaudeScheduleTurn(sid)) return { engine: null, reason: "claude_origin" };
    return choice;
  }

  /** One scheduled run: its own chat (origin schedule), the model without tools. */
  async function summarize({ run, automation, prompt, cwd, register, deadlineMs, canContinue }) {
    // Never a fallback from local to Claude: the owner chose "local" so that
    // this text stays on the machine.
    const local = automation.engine === "local";
    const engine = local ? "local" : "claude";
    const model = local ? automation.localModel : claudeModel || null;
    const sid = randomUUID();
    const userId = randomUUID();
    const assistantId = randomUUID();
    const date = run.slotDate || localDate(Date.now(), run.tz);
    createScheduleSession(sid, run.owner, `${automation.title} · ${date}`, automation.id, engine, model);
    insertUserMessage(sid, userId, `${automation.title} (${run.kind === "manual" ? "started by hand" : "scheduled"}, ${date})`);
    insertAssistantPlaceholder(sid, assistantId, userId, model, "running", engine);
    setTurnOrigin(sid, assistantId, "schedule", "scheduled");
    const startedAt = Date.now();
    journal?.enabled && journal.turnAccepted(sid, { state: "running", assistantId, userMessageId: userId, engine, model, ts: startedAt });
    summarizing++;
    let r;
    try {
      const common = { input: prompt, register, ...(deadlineMs ? { deadlineMs } : {}) };
      r = local ? await runLocal({ ...common, model }) : await runIsolatedClaude({ ...common, bin: claudeBin, cwd, model: claudeModel });
    } finally { summarizing--; }
    // The to-do block goes to the list, not into the chat (3.8.0).
    const stillOwned = canContinue();
    const split = splitTodos(stillOwned ? r.text || "" : "");
    const text = split.text;
    if (r.ok && text) appendAssistant(assistantId, text + (r.truncated ? "\n\n[answer cut at the length limit]" : ""), sid);
    const ok = stillOwned && r.ok;
    const errorClass = !stillOwned ? "owner_changed" : local && !ok && r.problems?.includes("answer_too_long") ? "answer_too_long" : r.errorClass;
    setMessageStatus(sid, assistantId, ok ? "ok" : "error", ok ? null : (FAILURE_SUMMARY[errorClass] || FAILURE_SUMMARY.summarize_failed));
    setTurnEnd(sid, assistantId, ok ? null : "agent_error", 0);
    if (r.errorClass === "profile_mismatch") log("error", "scheduled_profile_mismatch", { automation: automation.id, problems: r.problems });
    if (local && !ok && r.errorClass !== "stopped") log("warn", "local_briefing_failed", { automation: automation.id, cls: r.errorClass, problems: r.problems });
    journal?.enabled && journal.turnFinished(sid, {
      state: ok ? "ok" : "error", kind: ok ? null : "agent_error", assistantId, userMessageId: userId, engine,
      model, startedAt, chars: text.length, steps: [], ts: Date.now(), origin: "schedule", profile: "scheduled",
    });
    // A cut answer may have lost part of the list: then keep the previous suggestions.
    return { ok, errorClass, sessionId: sid, messageId: assistantId, text, todos: ok && !r.truncated && split.found ? split.todos : null, usage: r.usage, durationMs: r.durationMs };
  }

  async function pushOne(sub, payload, signal) {
    if (!vapid.keys) return "off";
    const cfg = config();
    try {
      const { status } = await send({ subscription: sub, payload, keys: vapid.keys, subject: cfg.push.contact, signal });
      if (status >= 200 && status < 300) { recordPushResult(sub.endpoint, "sent"); return "sent"; }
      if (status === 404 || status === 410) { deletePushEndpoint(sub.endpoint); return "failed"; }
      if (status === 401 || status === 403) { recordPushResult(sub.endpoint, "vapid_rejected"); return "vapid_rejected"; }
      recordPushResult(sub.endpoint, "failed");
      return "failed";
    } catch {
      recordPushResult(sub.endpoint, "failed");
      return "failed";
    }
  }

  async function pushToOwner({ run, payload, signal }) {
    const cfg = config();
    if (!cfg?.push || !vapid.keys) return "off";
    if (run && run.owner !== cfg.owner.toLowerCase()) return "off";
    const subs = pushSubscriptionsForOwner(run?.owner || cfg.owner);
    if (!subs.length) return "off";
    const results = await Promise.all(subs.map((s) => pushOne(s, payload, signal)));
    return results.includes("sent") ? "sent" : "failed";
  }

  /** One run of the owner's alerts.deliver command. */
  async function deliverAlert(cfg, { kind, title, text, appHint }) {
    try {
      checkExecutable(cfg.alerts.deliver[0]);
      const payload = { version: 1, kind: "alert", alert: String(kind).slice(0, 40), title: String(title).slice(0, 80), status: "alert", summary: String(text).slice(0, 2000), appHint };
      const out = await runCommand({ argv: cfg.alerts.deliver, stdin: JSON.stringify(payload), timeoutMs: DELIVER_TIMEOUT_MS,
        env: commandEnv(process.env, cfg.tz), cwd: join(dbDir, "automations-work"),
        // Reachable for the emergency stop and shutdown, like every other command.
        register: (h, on) => { if (on) alertRuns.add(h); else alertRuns.delete(h); } });
      return out.code === 0 && !out.timedOut && !out.stopped ? "sent" : "failed";
    } catch { return "failed"; }
  }

  /** Where a notice from Scout can go right now: a device with push, else the
   *  owner's alert command, else nowhere. */
  function scoutChannel() {
    const cfg = config();
    if (cfg?.push && vapid.keys && pushSubscriptionsForOwner(cfg.owner).length) return "push";
    return cfg?.alerts?.deliver ? "message" : null;
  }
  /** A notice from Scout: by push, and only if no device took it by the alert
   *  command, so it never arrives twice. Nothing during the emergency stop. */
  async function scoutNotice({ title, text }) {
    if (emergency?.active) return "off";
    let r = "off";
    try { r = await pushToOwner({ payload: { t: "scout", title, body: text } }); } catch { r = "failed"; }
    const cfg = config();
    if (r === "sent" || !cfg?.alerts?.deliver || emergency?.active) return r;
    return deliverAlert(cfg, { kind: "scout", title, text, appHint: "Scout in Conduit öffnen" });
  }

  /**
   * A bridge alert (sign-in trouble, a turn that never started) to the owner:
   * the alerts.deliver command (same JSON contract as a briefing, kind
   * "alert") and Web Push. Off without an `alerts` block in automations.json.
   * The command is held while the emergency stop is on (it runs nothing
   * unattended then); the push, which runs no command, still goes.
   * Returns "sent" if any channel took it, "off" if none is set, else "failed".
   */
  async function alert({ kind, title, text }) {
    const cfg = config();
    if (!cfg?.alerts) return "off";
    const res = [];
    if (cfg.alerts.deliver) {
      if (emergency?.active) res.push("held");
      else res.push(await deliverAlert(cfg, { kind, title, text, appHint: "Details in Conduit" }));
    }
    if (cfg.alerts.push) {
      let r = "failed";
      try { r = await pushToOwner({ payload: { t: "alert", a: String(kind).slice(0, 40), title: String(title).slice(0, 80), body: String(text).slice(0, 220) } }); } catch { r = "failed"; }
      res.push(r);
    }
    if (!res.length) return "off";
    return res.includes("sent") ? "sent" : res.every((x) => x === "off") ? "off" : "failed";
  }

  function isOwner(auth) {
    const cfg = config();
    return !!cfg && auth.email.toLowerCase() === cfg.owner.toLowerCase();
  }

  /** 7 local days, oldest first. Counted from stored facts only. */
  function week(email, { withBriefings = true } = {}) {
    const tz = config()?.tz || systemZone();
    const today = localDate(Date.now(), tz);
    const from = addDays(today, -6);
    // Briefing facts only for the automations' owner; turns are per account anyway.
    const runs = automations.enabled && withBriefings ? automations.runsBetween(from, today) : [];
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const date = addDays(today, -i);
      const [s, e] = dayBounds(date, tz);
      const turns = { ok: 0, error: 0, interrupted: 0, not_started: 0, unknown: 0, stalledNoTools: 0 };
      for (const t of turnsBetween(email, s, e)) {
        if (t.turn_status in turns && t.turn_status !== "unknown") turns[t.turn_status]++;
        else if (t.turn_status === "running" || t.turn_status === "queued") { /* still open: not an end */ }
        else turns.unknown++;
        if (t.end_kind === "stall" && t.tool_count === 0) turns.stalledNoTools++;
      }
      const b = runs.find((r) => r.slotDate === date) || null;
      days.push({ date, turns, briefing: b ? { state: b.state, late: b.late, durationMs: b.durationMs, tokens: b.tokens } : null });
    }
    return { tz, days, dataSince: turnMetaSince() };
  }

  /** Returns true when the request was handled. */
  async function handle(req, res, u, auth, { json, readJson }) {
    const path = u.pathname;
    if (path === "/api/week" && req.method === "GET") return json(res, 200, week(auth.email, { withBriefings: isOwner(auth) })), true;

    if (path === "/api/automations" && req.method === "GET") {
      const st = automations.status();
      if (st.enabled && !isOwner(auth)) return json(res, 200, { enabled: false, reason: "no_owner", tz: null, automations: [] }), true;
      return json(res, 200, st), true;
    }
    let m = path.match(/^\/api\/automations\/([a-z0-9-]{1,32})\/run$/);
    if (m && req.method === "POST") {
      if (!isOwner(auth)) return json(res, 409, { error: "disabled" }), true;
      const r = automations.runNow(m[1]);
      log("info", "automation_manual_run", { automation: m[1], ok: r.ok, error: r.error || null, by: auth.deviceId });
      return json(res, r.ok ? 202 : 409, r.ok ? { ok: true, runId: r.runId } : { error: r.error }), true;
    }
    m = path.match(/^\/api\/automations\/runs\/(r_[0-9a-f-]{36})\/redeliver$/);
    if (m && req.method === "POST") {
      if (!isOwner(auth)) return json(res, 409, { error: "not_deliverable" }), true;
      const r = automations.redeliver(m[1]);
      return json(res, r.ok ? 202 : 409, r.ok ? { ok: true } : { error: r.error }), true;
    }

    if (path === "/api/push/key" && req.method === "GET") {
      if (!isOwner(auth) || !config()?.push) return json(res, 200, { enabled: false, reason: "not_configured" }), true;
      if (!vapid.keys) return json(res, 200, { enabled: false, reason: vapid.reason }), true;
      return json(res, 200, { enabled: true, publicKey: b64u.enc(vapid.keys.publicRaw) }), true;
    }
    if (path === "/api/push/subscribe" && req.method === "POST") {
      if (!isOwner(auth) || !vapid.keys) return json(res, 409, { error: "push not enabled" }), true;
      const body = await readJson(req) || {};
      let sub;
      try { sub = validateSubscription(body.subscription); } catch (e) { return json(res, 400, { error: String(e.message).slice(0, 80) }), true; }
      if (!savePushSubscription(auth.deviceId, auth.email.toLowerCase(), sub)) return json(res, 400, { error: "too many subscriptions for this device" }), true;
      log("info", "push_subscribed", { device: auth.deviceId, host: new URL(sub.endpoint).hostname });
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/push/unsubscribe" && req.method === "POST") {
      const body = await readJson(req) || {};
      deletePushSubscription(auth.deviceId, String(body.endpoint || ""));
      return json(res, 200, { ok: true }), true;
    }
    if (path === "/api/push/status" && req.method === "GET") {
      const subs = pushSubscriptionsForDevice(auth.deviceId);
      const last = subs.map((s) => ({ r: s.last_result, at: s.last_at || 0 })).sort((a, b) => b.at - a.at)[0];
      return json(res, 200, { subscribed: subs.length > 0, lastResult: last?.r || null, lastAt: last?.at || null }), true;
    }
    if (path === "/api/push/test" && req.method === "POST") {
      if (!isOwner(auth) || !vapid.keys) return json(res, 409, { error: "push not enabled" }), true;
      if (emergency?.active) return json(res, 409, { error: "emergency" }), true;
      const prev = lastPushTest.get(auth.deviceId) || 0;
      if (Date.now() - prev < PUSH_TEST_THROTTLE_MS) return json(res, 429, { error: "throttled" }), true;
      lastPushTest.set(auth.deviceId, Date.now());
      const subs = pushSubscriptionsForDevice(auth.deviceId);
      if (!subs.length) return json(res, 409, { error: "not subscribed" }), true;
      const ac = new AbortController();
      testPushes.add(ac);
      let results;
      try { results = await Promise.all(subs.map((s) => pushOne(s, { t: "test", title: "Conduit", body: "Test notification" }, ac.signal))); }
      finally { testPushes.delete(ac); }
      const result = results.includes("sent") ? "sent" : results.includes("vapid_rejected") ? "vapid_rejected" : "failed";
      return json(res, 200, { ok: true, result }), true;
    }
    return false;
  }

  function ensureVapid() {
    if (vapid.keys || !automations.enabled || !config().push) return;
    try { vapid = resolveVapid({ envKey: vapidEnvKey, dbDir }); } catch (e) { vapid = { keys: null, reason: "vapid_mismatch" }; log("error", "vapid_load_failed", { err: String(e?.message || e).slice(0, 120) }); }
    if (!vapid.keys) log("warn", "push_disabled", { reason: vapid.reason });
  }

  return {
    automations,
    handle,
    week,
    start() {
      automations.start();
      noteEngines();
      ensureVapid();
    },
    /** After the app changed the briefing or the connections. */
    reload() {
      automations.reload();
      noteEngines();
      ensureVapid();
      return automations.status();
    },
    alert,
    scoutNotice,
    scoutChannel,
    owner: () => config()?.owner || null,
    isOwner,
    followUp,
    tz: () => config()?.tz || null,
    summarizingCount: () => summarizing,
    /** Emergency stop: every automation stage and every test push. */
    stopAll() {
      for (const ac of testPushes) ac.abort();
      for (const h of alertRuns) { try { h.stop(); } catch {} }
      return automations.stopAll();
    },
    killAllNow() {
      for (const ac of testPushes) ac.abort();
      for (const h of alertRuns) { try { h.killNow(); } catch {} }
      automations.killAllNow();
    },
    features() { return { automations: 1, week: 1, push: 1 }; },
  };
}
