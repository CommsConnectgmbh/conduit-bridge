import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAutomations, MAX_ATTEMPTS, RETRY_MS, LATE_AFTER_MS } from "../src/automations.mjs";
import { loadAutomationsConfig } from "../src/automations-config.mjs";
import { zonedTime } from "../src/schedule-time.mjs";

// Automations are POSIX-only (owner/mode checks, process groups, sh scripts).
const POSIX = process.platform !== "win32";
const ptest = (name, fn) => test(name, { skip: !POSIX }, fn);
const TZ = "Europe/Berlin";
const OWNER = "owner@example.com";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "conduit-auto-"));
  chmodSync(dir, 0o700);
  return dir;
}

function script(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o700);
  return p;
}

const SOURCES_OK = JSON.stringify({ version: 1, sources: [
  { id: "calendar", title: "Calendar today", status: "ok", count: 2, newCount: null, fetchedAt: "2026-11-24T06:00:00+01:00", text: "09:00 Dentist" },
  { id: "mail", title: "Unread mail", status: "error", count: null, newCount: null, fetchedAt: "2026-11-24T06:00:01+01:00", text: "" },
] });
const SOURCES_ALL_FAIL = JSON.stringify({ version: 1, sources: [
  { id: "mail", title: "Unread mail", status: "error", count: null, fetchedAt: "2026-11-24T06:00:01+01:00", text: "" },
] });

function setup({ deliverBody = null, pushImpl: pushFn = null, knownOwners = () => [OWNER], collectBody = `cat <<'EOF'\n${SOURCES_OK}\nEOF`, deliver = true, push = true, extra = {}, summarize, emergency = { active: false }, capacity = () => true, extraSources, builtinConfig, clock } = {}) {
  const dir = sandbox();
  const out = join(dir, "delivered.jsonl");
  const collect = script(dir, "collect", collectBody);
  const deliverCmd = script(dir, "deliver", deliverBody || `cat >> "${out}"; echo >> "${out}"`);
  const cfg = {
    version: 1, owner: OWNER, tz: TZ, push: { contact: "mailto:owner@example.com" },
    automations: [{ id: "briefing", title: "Morning briefing", schedule: { time: "07:00", days: [1, 2, 3, 4, 5, 6, 7] },
      prompt: "Summarise in German.", collect: [collect], ...(deliver ? { deliver: [deliverCmd] } : {}), push, ...extra }],
  };
  const configPath = join(dir, "automations.json");
  writeFileSync(configPath, JSON.stringify(cfg));
  chmodSync(configPath, 0o600);
  const db = new DatabaseSync(":memory:");
  const calls = { summarize: [], push: [] };
  const time = clock || { t: zonedTime("2026-11-24", 7, 0, TZ) };
  const make = () => createAutomations({
    db, configPath, workDir: join(dir, "work"), emergency, now: () => time.t,
    deps: {
      knownOwners,
      capacity, extraSources, builtinConfig, connectionsOwner: () => OWNER,
      summarize: summarize || (async (x) => { calls.summarize.push(x); return { ok: true, sessionId: "s1", messageId: "m1", text: "Short summary.\n---\nDetails here.", usage: { in: 100, out: 20 }, durationMs: 1234 }; }),
      push: pushFn || (async (x) => { calls.push.push(x); return "sent"; }),
    },
  });
  const auto = make();
  auto.reload();
  auto.sweep();
  const delivered = () => existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { dir, db, auto, make, calls, time, delivered, configPath, emergency };
}

ptest("config: owner-only file, no unknown fields, argv only, known owner", () => {
  const dir = sandbox();
  const prog = script(dir, "c", "true");
  const p = join(dir, "automations.json");
  const base = { version: 1, owner: OWNER, tz: TZ, automations: [{ id: "a", title: "A", schedule: { time: "07:00", days: [1] }, prompt: "x", collect: [prog] }] };
  const write = (o, mode = 0o600) => { writeFileSync(p, JSON.stringify(o)); chmodSync(p, mode); return loadAutomationsConfig(p, { knownOwners: [OWNER] }); };
  assert.equal(write(base).enabled, true);
  assert.equal(write(base, 0o644).reason, "invalid_config", "readable by others");
  assert.equal(write({ ...base, extra: 1 }).reason, "invalid_config", "unknown top-level field");
  assert.equal(write({ ...base, automations: [{ ...base.automations[0], tools: ["Bash"] }] }).reason, "invalid_config", "no field can add tools");
  assert.equal(write({ ...base, automations: [{ ...base.automations[0], collect: `${prog} --x` }] }).reason, "invalid_config", "shell string refused");
  assert.equal(write({ ...base, automations: [{ ...base.automations[0], collect: ["relative/path"] }] }).reason, "invalid_config");
  assert.equal(write({ ...base, owner: "someone@else.test" }).reason, "no_owner");
  assert.equal(write({ ...base, tz: "Mars/Base" }).reason, "invalid_config");
  assert.equal(write({ ...base, automations: [{ ...base.automations[0], schedule: { time: "7:00", days: [1] } }] }).reason, "invalid_config");
  assert.equal(write({ ...base, automations: [{ ...base.automations[0], schedule: { time: "07:00", days: [0] } }] }).reason, "invalid_config");
  assert.equal(write({ ...base, automations: [{ ...base.automations[0], push: true }] }).reason, "invalid_config", "push needs a contact");
  // alerts (3.7.0): optional, argv only, push needs a contact, no unknown fields.
  assert.deepEqual(write({ ...base, alerts: { deliver: [prog] } }).config.alerts, { deliver: [prog], push: false });
  assert.equal(write(base).config.alerts, null, "no block, no alerts");
  assert.equal(write({ ...base, alerts: { deliver: `${prog} --x` } }).reason, "invalid_config", "alerts: shell string refused");
  assert.equal(write({ ...base, alerts: { deliver: [prog], extra: 1 } }).reason, "invalid_config", "alerts: unknown field");
  assert.equal(write({ ...base, alerts: { push: true } }).reason, "invalid_config", "alerts.push needs a contact");
  assert.equal(write({ ...base, alerts: { push: "yes" } }).reason, "invalid_config");
  assert.equal(write({ ...base, push: { contact: "mailto:a@b.test" }, alerts: { push: true } }).config.alerts.push, true);
  chmodSync(prog, 0o722);
  assert.equal(write(base).reason, "invalid_config", "group-writable command refused");
  assert.equal(loadAutomationsConfig(join(dir, "missing.json"), { knownOwners: [OWNER] }).reason, "not_configured");
});

ptest("a scheduled run: collect, summarize, deliver header + summary, push", async () => {
  const s = setup();
  await s.auto.tick();
  const st = s.auto.status();
  const run = st.automations[0].lastRun;
  assert.equal(run.state, "done");
  assert.equal(run.kind, "schedule");
  assert.equal(run.slotDate, "2026-11-24");
  assert.equal(run.summary, "Short summary.");
  assert.deepEqual(run.delivery, { telegram: "sent", push: "sent" });
  assert.deepEqual(run.tokens, { in: 100, out: 20 });
  assert.equal(run.header.sources[1].status, "error");
  assert.equal(s.calls.summarize.length, 1);
  const prompt = s.calls.summarize[0].prompt;
  assert.match(prompt, /You have no tools/);
  assert.match(prompt, /<<<CONDUIT-DATA[\s\S]*09:00 Dentist[\s\S]*CONDUIT-DATA>>>/);
  assert.match(prompt, /Unread mail \[UNAVAILABLE/);
  const [d] = s.delivered();
  assert.equal(d.summary, "Short summary.");
  assert.match(d.header, /Calendar today: ok, 2 items/);
  assert.match(d.header, /Unread mail: UNAVAILABLE/);
  assert.equal(d.full, undefined, "full text only with deliverFull");
  assert.equal(s.calls.push[0].payload.title, "Morning briefing ready");
  assert.equal(JSON.stringify(s.calls.push[0].payload).includes("Short summary"), false, "push carries no content");
});

ptest("never twice per slot: repeated ticks and a restart", async () => {
  const s = setup();
  await s.auto.tick();
  await s.auto.tick();
  s.time.t += 60_000;
  const again = s.make();
  again.reload(); again.sweep();
  await again.tick();
  const n = s.db.prepare("SELECT COUNT(*) AS n FROM automation_runs WHERE kind = 'schedule'").get().n;
  assert.equal(n, 1);
  assert.equal(s.calls.summarize.length, 1);
  assert.equal(s.delivered().length, 1);
});

ptest("emergency stop active: nothing runs, no attempt used; after release it runs", async () => {
  const marker = join(tmpdir(), `conduit-collect-ran-${process.pid}-${Date.now()}`);
  const s = setup({ emergency: { active: true }, collectBody: `touch "${marker}"\ncat <<'EOF'\n${SOURCES_OK}\nEOF` });
  await s.auto.tick();
  let run = s.auto.status().automations[0].lastRun;
  assert.equal(run.state, "claimed");
  assert.equal(run.errorClass, "emergency");
  assert.equal(run.attempts, 0);
  assert.equal(existsSync(marker), false, "collect never started");
  s.emergency.active = false;
  s.time.t += 61_000;
  await s.auto.tick();
  run = s.auto.status().automations[0].lastRun;
  assert.equal(run.state, "done");
  assert.equal(run.attempts, 1);
});

ptest("stopAll during collect kills the process group and never delivers", async () => {
  const s = setup({ collectBody: `sleep 30 & wait` });
  const p = s.auto.tick();
  for (let i = 0; i < 100 && s.auto.activeCount() === 0; i++) await new Promise((r) => setTimeout(r, 20));
  s.emergency.active = true;
  assert.equal(s.auto.stopAll(), 1);
  await p;
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.state, "claimed");
  assert.equal(run.errorClass, "emergency");
  assert.equal(run.attempts, 0, "an emergency stop does not use up an attempt");
  assert.equal(s.delivered().length, 0);
  assert.equal(s.calls.summarize.length, 0);
});

ptest("emergency stop during summarize: no delivery, no push", async () => {
  const em = { active: false };
  let release;
  const s = setup({ emergency: em, summarize: async () => { em.active = true; await new Promise((r) => { release = r; setTimeout(r, 10); }); return { ok: false, errorClass: "stopped", sessionId: "s1", messageId: "m1", text: "" }; } });
  await s.auto.tick();
  void release;
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.errorClass, "emergency");
  assert.equal(s.delivered().length, 0);
  assert.equal(s.calls.push.length, 0);
});

ptest("collect failure: retried with spacing, then failed with one failure notice", async () => {
  const s = setup({ collectBody: "exit 3" });
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) { await s.auto.tick(); s.time.t += RETRY_MS + 1000; }
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.state, "failed");
  assert.equal(run.errorClass, "collect_failed");
  assert.equal(run.attempts, MAX_ATTEMPTS);
  const d = s.delivered();
  assert.equal(d.length, 1, "exactly one failure notice");
  assert.equal(d[0].status, "failed");
  assert.equal(s.calls.summarize.length, 0);
});

ptest("all sources unavailable: no model run, a failure notice instead", async () => {
  const s = setup({ collectBody: `cat <<'EOF'\n${SOURCES_ALL_FAIL}\nEOF` });
  for (let i = 0; i < MAX_ATTEMPTS + 1; i++) { await s.auto.tick(); s.time.t += RETRY_MS + 1000; }
  assert.equal(s.calls.summarize.length, 0);
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.errorClass, "all_sources_failed");
  assert.equal(s.delivered()[0].errorClass, "all_sources_failed");
});

ptest("invalid or oversized collect output fails without retry", async () => {
  const s = setup({ collectBody: "echo '{\"version\":2}'" });
  await s.auto.tick();
  assert.equal(s.auto.status().automations[0].lastRun.state, "failed");
  assert.equal(s.auto.status().automations[0].lastRun.errorClass, "collect_invalid");
  const big = setup({ collectBody: "head -c 600000 /dev/zero | tr '\\0' 'a'" });
  await big.auto.tick();
  assert.equal(big.auto.status().automations[0].lastRun.errorClass, "collect_too_large");
});

ptest("no free turn slot: deferred, attempt not used", async () => {
  let free = false;
  const s = setup({ capacity: () => free });
  await s.auto.tick();
  assert.equal(s.auto.status().automations[0].lastRun.errorClass, "capacity");
  assert.equal(s.auto.status().automations[0].lastRun.attempts, 0);
  free = true; s.time.t += 61_000;
  await s.auto.tick();
  assert.equal(s.auto.status().automations[0].lastRun.state, "done");
});

ptest("restart recovery: delivering becomes done with unknown delivery; collecting is retried", () => {
  const s = setup();
  const ins = s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at) VALUES ('${OWNER}', ?, 'briefing', ?, ?, ?, ?, ?, 1, ?, ?)`);
  ins.run("r_a", "manual", null, null, TZ, "delivering", JSON.stringify({ telegram: "sent", push: "pending" }), 1);
  s.db.prepare("UPDATE automation_runs SET delivery_started = 1 WHERE id = 'r_a'").run();
  ins.run("r_b", "manual", null, null, TZ, "collecting", JSON.stringify({ telegram: "pending", push: "pending" }), 2);
  s.db.prepare("INSERT INTO automation_owner_locks VALUES (?, 'briefing', 'r_b', 1)").run(OWNER);
  s.auto.sweep();
  const a = s.auto._get("r_a"), b = s.auto._get("r_b");
  assert.equal(a.state, "done");
  assert.deepEqual(a.delivery, { telegram: "sent", push: "unknown" }, "never resent blindly");
  assert.equal(b.state, "claimed");
  assert.equal(b.errorClass, "bridge_restart");
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM automation_owner_locks").get().n, 0, "stale locks cleared");
});

ptest("window passed while the bridge was off: skipped, nothing runs", async () => {
  const s = setup();
  s.time.t = zonedTime("2026-11-24", 7, 0, TZ) + 7 * 3600000;
  await s.auto.tick();
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.state, "skipped");
  assert.equal(s.calls.summarize.length, 0);
});

ptest("late notice is sent once, never during an emergency stop", async () => {
  let free = false;
  const em = { active: false };
  const s = setup({ capacity: () => free, emergency: em });
  await s.auto.tick();
  s.time.t += LATE_AFTER_MS + 60_000;
  em.active = true;
  await s.auto.tick();
  assert.equal(s.delivered().length, 0, "no notice during an emergency stop");
  em.active = false;
  await s.auto.tick();
  s.time.t += 61_000;
  await s.auto.tick();
  const late = s.delivered().filter((d) => d.status === "failed");
  assert.equal(late.length, 1);
  assert.ok(late[0].summary.includes("late"));
  void free;
});

ptest("manual run: busy, throttled and emergency are refused", async () => {
  const em = { active: false };
  const s = setup({ emergency: em, collectBody: `sleep 0.3\ncat <<'EOF'\n${SOURCES_OK}\nEOF` });
  const first = s.auto.runNow("briefing");
  assert.equal(first.ok, true);
  assert.equal(s.auto.runNow("briefing").error, "busy");
  for (let i = 0; i < 200 && s.auto._get(first.runId).state !== "done"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.auto._get(first.runId).state, "done");
  assert.equal(s.auto.runNow("briefing").error, "throttled");
  s.time.t += 3 * 60_000;
  em.active = true;
  assert.equal(s.auto.runNow("briefing").error, "emergency");
  assert.equal(s.auto.runNow("nope").error, "disabled");
});

ptest("resend sends only the stored header and summary", async () => {
  const s = setup();
  await s.auto.tick();
  const id = s.auto.status().automations[0].lastRun.id;
  assert.equal(s.auto.redeliver(id).ok, true);
  for (let i = 0; i < 100 && s.delivered().length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  const [, again] = s.delivered();
  assert.equal(again.summary, "Short summary.");
  assert.equal(s.calls.summarize.length, 1, "no new model run");
  assert.equal(s.auto.redeliver(id).error, "throttled");
});

ptest("deliverFull adds the full text", async () => {
  const s = setup({ extra: { deliverFull: true } });
  await s.auto.tick();
  assert.equal(s.delivered()[0].full, "Short summary.\n---\nDetails here.");
});

test("review fix: the bridge's first import takes the VAPID key out before anything can spawn", () => {
  const src = readFileSync(new URL("../src/server.mjs", import.meta.url), "utf8");
  const first = src.split("\n").find((l) => /^import\s/.test(l));
  assert.match(first, /bridge-secrets\.mjs/);
  const sec = readFileSync(new URL("../src/bridge-secrets.mjs", import.meta.url), "utf8");
  assert.equal(/^import .*(engines|server|models|phase4)/m.test(sec), false, "bridge-secrets must not pull in modules that spawn");
});

ptest("review fix: a push in flight is stopped by the emergency stop and recorded as unknown", async () => {
  let started;
  const begun = new Promise((r) => { started = r; });
  const s = setup({ pushImpl: ({ signal }) => new Promise((resolve) => { started(); signal.addEventListener("abort", () => resolve("failed")); }) });
  const p = s.auto.tick();
  await begun;
  assert.equal(s.auto.activeCount(), 1, "a push in flight counts as busy (self-update waits)");
  s.emergency.active = true;
  s.auto.stopAll();
  await p;
  assert.equal(s.auto.status().automations[0].lastRun.delivery.push, "unknown");
});

ptest("review fix: a deferred manual run is picked up again", async () => {
  let free = false;
  const s = setup({ capacity: () => free });
  s.time.t += 8 * 3600000; // no scheduled slot due
  const r = s.auto.runNow("briefing");
  for (let i = 0; i < 50 && s.auto._get(r.runId).errorClass !== "capacity"; i++) await new Promise((x) => setTimeout(x, 10));
  assert.equal(s.auto._get(r.runId).state, "claimed");
  free = true;
  s.time.t += 61_000;
  await s.auto.tick();
  assert.equal(s.auto._get(r.runId).state, "done");
});

ptest("review fix: capacity is checked again right before the model starts", async () => {
  let n = 0;
  const s = setup({ capacity: () => ++n === 1 });
  await s.auto.tick();
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.errorClass, "capacity");
  assert.equal(run.attempts, 0);
  assert.equal(s.calls.summarize.length, 0);
});

ptest("review fix: recovery never allows a fourth attempt, and the failure notice still goes out", async () => {
  const s = setup();
  s.time.t += 8 * 3600000; // no scheduled slot in the way
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at) VALUES ('${OWNER}', 'r_x', 'briefing', 'manual', NULL, NULL, ?, 'summarizing', ?, ?, ?)`).run(TZ, MAX_ATTEMPTS, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 60_000);
  s.auto.sweep();
  assert.equal(s.auto._get("r_x").state, "failed");
  await s.auto.tick();
  const r = s.auto._get("r_x");
  assert.equal(r.attempts, MAX_ATTEMPTS, "no fourth attempt");
  assert.equal(r.noticeSent, true);
  assert.equal(r.delivery.telegram, "sent");
  assert.equal(s.delivered().filter((d) => d.status === "failed").length, 1);
  assert.equal(s.calls.summarize.length, 0);
});

ptest("review fix: a briefing finished after its window is kept but not delivered", async () => {
  const s = setup({ summarize: async () => { s.time.t += 7 * 3600000; return { ok: true, sessionId: "s", messageId: "m", text: "Late.\n---\nx", usage: null, durationMs: 1 }; } });
  await s.auto.tick();
  const run = s.auto._get(s.db.prepare("SELECT id FROM automation_runs WHERE state <> 'skipped' LIMIT 1").get().id);
  assert.equal(run.state, "done");
  assert.equal(run.errorClass, "expired");
  assert.equal(s.delivered().length, 0);
  assert.equal(s.calls.push.length, 0);
});

ptest("review fix: days the bridge was off are all marked skipped (up to a week)", async () => {
  const s = setup();
  s.db.prepare("UPDATE automation_owner_meta SET first_seen = ?").run(s.time.t - 5 * 86400000);
  s.time.t += 7 * 3600000;
  await s.auto.tick();
  const n = s.db.prepare("SELECT COUNT(*) AS n FROM automation_runs WHERE state = 'skipped'").get().n;
  assert.equal(n, 6, "five earlier days and today");
});

ptest("review 2: a stop during the Telegram step ends the whole delivery, even after a quick release", async () => {
  const s = setup({ deliverBody: "sleep 30" });
  const p = s.auto.tick();
  for (let i = 0; i < 200; i++) {
    const r = s.db.prepare("SELECT state FROM automation_runs WHERE state = 'delivering'").get();
    if (r && s.auto.activeCount() > 0) break;
    await new Promise((x) => setTimeout(x, 20));
  }
  s.emergency.active = true;
  s.auto.stopAll();
  s.emergency.active = false; // released before the process has ended
  await p;
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.delivery.telegram, "unknown");
  assert.equal(run.delivery.push, "held");
  assert.equal(s.calls.push.length, 0);
});

ptest("review 2: a late notice holds the automation lock while it is sent", async () => {
  let free = false;
  const s = setup({ capacity: () => free, deliverBody: "sleep 1" });
  await s.auto.tick();
  s.time.t += LATE_AFTER_MS + 60_000;
  const p = s.auto.tick();
  for (let i = 0; i < 100 && s.auto.activeCount() === 0; i++) await new Promise((x) => setTimeout(x, 10));
  s.time.t += 3 * 60_000;
  assert.equal(s.auto.runNow("briefing").error, "busy");
  await p;
});

ptest("review 2/9: a resend keeps the run done, and a crash during it ends as unknown", async () => {
  const s = setup();
  await s.auto.tick();
  const id = s.auto.status().automations[0].lastRun.id;
  assert.equal(s.auto._get(id).state, "done");
  // From now on delivery hangs, so the resend is in flight when we "crash".
  writeFileSync(join(s.dir, "deliver"), "#!/bin/sh\nsleep 30\n");
  const rd = s.auto.redeliver(id);
  assert.equal(rd.ok, true, `resend refused: ${rd.error}`);
  for (let i = 0; i < 200 && s.auto.activeCount() === 0; i++) await new Promise((x) => setTimeout(x, 10));
  assert.equal(s.auto._get(id).state, "done", "a resend is not a new result");
  const again = s.make(); again.reload(); again.sweep();
  assert.equal(again._get(id).delivery.telegram, "unknown");
  s.emergency.active = true; s.auto.stopAll(); s.emergency.active = false;
});

ptest("review 3: a background child left by collect is ended with the command", async () => {
  const pidFile = join(tmpdir(), `conduit-bg-${process.pid}-${Date.now()}`);
  const s = setup({ collectBody: `(sleep 60 > /dev/null 2>&1 < /dev/null & echo $! > "${pidFile}")\ncat <<'EOF'\n${SOURCES_OK}\nEOF` });
  await s.auto.tick();
  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) { try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { alive = false; } }
  assert.equal(alive, false, "the background child outlived its command");
});

ptest("review 3: a failure notice cut off by a crash ends as unknown, not pending", () => {
  const s = setup();
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, delivery_started, notice_sent) VALUES ('${OWNER}', 'r_f', 'briefing', 'manual', NULL, NULL, ?, 'failed', 3, ?, 1, 1, 1)`).run(TZ, JSON.stringify({ telegram: "pending", push: "pending" }));
  s.auto.sweep();
  assert.deepEqual(s.auto._get("r_f").delivery, { telegram: "unknown", push: "unknown" });
});

ptest("review 5: an owed notice survives a busy lock, a restart and an emergency stop", async () => {
  const em = { active: false };
  const s = setup({ emergency: em });
  s.time.t += 8 * 3600000;
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at) VALUES ('${OWNER}', 'r_o', 'briefing', 'manual', NULL, NULL, ?, 'summarizing', ?, ?, ?)`).run(TZ, MAX_ATTEMPTS, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 60_000);
  s.auto.sweep();
  // Lock busy on the next tick: kept.
  s.db.prepare("INSERT INTO automation_owner_locks VALUES (?, 'briefing', 'r_other', 1)").run(OWNER);
  await s.auto.tick();
  assert.equal(s.delivered().length, 0);
  s.db.prepare("DELETE FROM automation_owner_locks").run();
  // Emergency stop, then a restart (fresh instance, new sweep): still owed.
  em.active = true;
  await s.auto.tick();
  const again = s.make(); again.reload(); again.sweep();
  assert.equal(again._get("r_o").delivery.telegram, "pending", "never sent, so not 'unknown'");
  em.active = false;
  await again.tick();
  const r = again._get("r_o");
  assert.equal(r.noticeSent, true);
  assert.equal(r.delivery.telegram, "sent");
  assert.equal(s.delivered().filter((d) => d.status === "failed").length, 1);
});

ptest("review 5: a window that ends during an emergency stop is told after the release", async () => {
  let free = false;
  const em = { active: false };
  const s = setup({ capacity: () => free, emergency: em });
  await s.auto.tick(); // claimed, deferred
  em.active = true;
  s.time.t += 7 * 3600000; // window over while stopped
  await s.auto.tick();
  assert.equal(s.auto.status().automations[0].lastRun.errorClass, "expired");
  assert.equal(s.delivered().length, 0);
  em.active = false;
  await s.auto.tick();
  const exp = s.delivered().filter((d) => d.errorClass === "expired");
  assert.equal(exp.length, 1);
  void free;
});

ptest("review 6: a late warning does not swallow the final failure notice", async () => {
  const s = setup({ capacity: () => false });
  await s.auto.tick();
  s.time.t += LATE_AFTER_MS + 60_000;
  await s.auto.tick();
  s.time.t += 5 * 3600000; // window over
  await s.auto.tick();
  const d = s.delivered();
  assert.equal(d.length, 2, "late warning and the final notice");
  assert.equal(d[1].errorClass, "expired");
});

ptest("review 6: taking a notice and starting its delivery is one write", async () => {
  const s = setup({ deliverBody: "sleep 30" });
  s.time.t += 8 * 3600000;
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, notice_due) VALUES ('${OWNER}', 'r_n', 'briefing', 'manual', NULL, NULL, ?, 'failed', 3, ?, ?, 1)`).run(TZ, JSON.stringify({ telegram: "off", push: "off" }), s.time.t - 60_000);
  const p = s.auto.tick();
  for (let i = 0; i < 100 && s.auto.activeCount() === 0; i++) await new Promise((x) => setTimeout(x, 10));
  // "Crash" here: a fresh instance sweeps the stored state.
  const row = s.db.prepare("SELECT notice_sent, notice_due, delivery_started, delivery FROM automation_runs WHERE id = 'r_n'").get();
  assert.equal(row.notice_sent, 1);
  assert.equal(row.notice_due, 0);
  assert.equal(row.delivery_started, 1, "delivery start stored together with taking the notice");
  s.emergency.active = true; s.auto.stopAll(); await p;
});

ptest("review 7: a crash right after the final failure still owes the notice", async () => {
  const s = setup({ collectBody: "exit 3" });
  for (let i = 0; i < MAX_ATTEMPTS; i++) { await s.auto.tick(); s.time.t += RETRY_MS + 1000; }
  const row = s.db.prepare("SELECT state, notice_due, notice_sent FROM automation_runs WHERE state = 'failed'").get();
  assert.ok(row, "run failed");
  assert.equal(row.notice_sent, 1);
  // The flag is written with the final state; checked directly on the write path:
  const r2 = s.db.prepare("SELECT COUNT(*) AS n FROM automation_runs WHERE state = 'failed' AND notice_sent = 0 AND notice_due = 0").get().n;
  assert.equal(r2, 0);
});

ptest("review 7: a delivery cut off before it began is sent after the restart", async () => {
  const s = setup();
  s.time.t += 8 * 3600000;
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, summary, header) VALUES ('${OWNER}', 'r_d', 'briefing', 'manual', NULL, NULL, ?, 'delivering', 1, ?, ?, 'Written summary.', ?)`)
    .run(TZ, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 60_000, JSON.stringify({ sources: [] }));
  s.auto.sweep();
  assert.equal(s.auto._get("r_d").state, "delivering", "not marked done before anything was sent");
  await s.auto.tick();
  const r = s.auto._get("r_d");
  assert.equal(r.state, "done");
  assert.equal(r.delivery.telegram, "sent");
  assert.equal(s.delivered()[0].summary, "Written summary.");
});

ptest("review 8: a late warning's flag does not hide an unbegun briefing delivery", async () => {
  const s = setup();
  s.time.t += 8 * 3600000;
  // As left by a crash: late warning sent earlier (delivery_started 1), then
  // the run reached delivering. The fixed path resets the flag with the state.
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, summary, header, late_sent, delivery_started) VALUES ('${OWNER}', 'r_l', 'briefing', 'manual', NULL, NULL, ?, 'delivering', 1, ?, ?, 'S.', ?, 1, 0)`)
    .run(TZ, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 60_000, JSON.stringify({ sources: [] }));
  s.auto.sweep();
  await s.auto.tick();
  assert.equal(s.auto._get("r_l").delivery.telegram, "sent");
  const src = readFileSync(new URL("../src/automations.mjs", import.meta.url), "utf8");
  assert.match(src, /r\.state = "delivering";[\s\S]{0,200}r\.deliveryStarted = false;\s*save\(r\);/, "state and reset in one write");
});

ptest("review 8: a delivery resumed after its window is kept, not sent", async () => {
  const s = setup();
  s.time.t += 8 * 3600000;
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, summary, header) VALUES ('${OWNER}', 'r_w', 'briefing', 'manual', NULL, NULL, ?, 'delivering', 1, ?, ?, 'Old.', ?)`)
    .run(TZ, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 7 * 3600000, JSON.stringify({ sources: [] }));
  s.auto.sweep();
  await s.auto.tick();
  const r = s.auto._get("r_w");
  assert.equal(r.state, "done");
  assert.equal(r.errorClass, "expired");
  assert.equal(s.delivered().length, 0);
});

ptest("review 9: a resumed delivery with deliverFull loads the stored full text", async () => {
  const dir = sandbox();
  void dir;
  const s = setup({ extra: { deliverFull: true } });
  s.time.t += 8 * 3600000;
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, summary, header, session_id, msg_id) VALUES ('${OWNER}', 'r_ft', 'briefing', 'manual', NULL, NULL, ?, 'delivering', 1, ?, ?, 'S.', ?, 'sess', 'msg')`)
    .run(TZ, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 60_000, JSON.stringify({ sources: [] }));
  const a = s.make();
  // fullText dependency: what phase4 loads from the chat.
  const withFull = createAutomations({ db: s.db, configPath: s.configPath, workDir: join(s.dir, "work2"), emergency: s.emergency, now: () => s.time.t,
    deps: { knownOwners: () => [OWNER], capacity: () => true, summarize: async () => ({ ok: false }), push: async () => "sent",
      fullText: async (run) => (run.messageId === "msg" ? "S.\n---\nFull details." : null) } });
  void a;
  withFull.reload(); withFull.sweep();
  await withFull.tick();
  assert.equal(s.delivered()[0].full, "S.\n---\nFull details.");
});

ptest("review 10: a written briefing past its window stays done during an emergency stop", async () => {
  const s = setup();
  s.time.t += 8 * 3600000;
  s.db.prepare(`INSERT INTO automation_runs (owner, id, automation_id, kind, slot_date, slot_at, tz, state, attempts, delivery, created_at, summary, header) VALUES ('${OWNER}', 'r_e', 'briefing', 'manual', NULL, NULL, ?, 'delivering', 1, ?, ?, 'S.', ?)`)
    .run(TZ, JSON.stringify({ telegram: "pending", push: "pending" }), s.time.t - 7 * 3600000, JSON.stringify({ sources: [] }));
  s.auto.sweep();
  s.emergency.active = true;
  await s.auto.tick();
  s.emergency.active = false;
  await s.auto.tick();
  const r = s.auto._get("r_e");
  assert.equal(r.state, "done");
  assert.equal(r.errorClass, "expired");
  assert.equal(r.noticeDue, false);
  assert.equal(s.delivered().length, 0, "no false failure notice");
});

ptest("config: engine local needs a local model name; the default stays Claude", () => {
  const dir = sandbox();
  const p = join(dir, "automations.json");
  const load = (extra) => {
    writeFileSync(p, JSON.stringify({ version: 1, owner: OWNER, tz: TZ, automations: [{ id: "a", title: "A", schedule: { time: "07:00", days: [1] }, prompt: "x", ...extra }] }), { mode: 0o600 });
    return loadAutomationsConfig(p, { knownOwners: [OWNER] });
  };
  const pick = (r) => [r.config.automations[0].engine, r.config.automations[0].localModel];
  assert.deepEqual(pick(load({})), ["claude", null]);
  assert.deepEqual(pick(load({ engine: "claude" })), ["claude", null]);
  assert.deepEqual(pick(load({ engine: "local", localModel: "gemma4:12b" })), ["local", "gemma4:12b"]);
  for (const bad of [{ engine: "local" }, { engine: "local", localModel: "" }, { engine: "local", localModel: "qwen3:480b-cloud" },
    { engine: "local", localModel: "a b" }, { engine: "local", localModel: 5 }, { engine: "codex" }, { engine: null }, { localModel: "gemma4:12b" }]) {
    assert.equal(load(bad).reason, "invalid_config", JSON.stringify(bad));
  }
});

ptest("config: a file that cannot be reached is rejected, not taken for missing", () => {
  const dir = sandbox();
  writeFileSync(join(dir, "plain"), "x");
  assert.equal(loadAutomationsConfig(join(dir, "plain", "automations.json"), { knownOwners: [OWNER] }).reason, "invalid_config");
  assert.equal(loadAutomationsConfig(join(dir, "automations.json"), { knownOwners: [OWNER] }).reason, "not_configured");
});

ptest("a dangling automations file link blocks the enabled app briefing and its connector", async () => {
  let appConfig;
  const connectorCalls = [];
  const s = setup({
    builtinConfig: () => appConfig,
    extraSources: async (options) => { connectorCalls.push(options); return []; },
  });
  appConfig = loadAutomationsConfig(s.configPath, { knownOwners: [OWNER] }).config;
  unlinkSync(s.configPath);
  s.auto.reload();
  assert.equal(s.auto.status().source, "app", "the app briefing is enabled");

  symlinkSync(join(s.dir, "missing.json"), s.configPath);
  s.auto.reload();
  await s.auto.tick();
  assert.deepEqual(s.auto.status(), { enabled: false, reason: "invalid_config", tz: null, automations: [] });
  assert.deepEqual(s.auto.runNow("briefing"), { ok: false, error: "disabled" });
  assert.equal(connectorCalls.length, 0);
  assert.equal(s.calls.summarize.length, 0);
});

ptest("retries with no stored engine or with Claude after switching to local fail before collection", async () => {
  const dir = sandbox();
  const marker = join(dir, "collect-ran");
  const connectorCalls = [];
  const s = setup({
    extra: { engine: "local", localModel: "invented:1b" },
    collectBody: `touch "${marker}"\ncat <<'EOF'\n${SOURCES_OK}\nEOF`,
    extraSources: async (options) => { connectorCalls.push(options); return []; },
    push: false,
    deliver: false,
  });
  // Keep the current scheduled slot out of the way of these two manually
  // seeded retries so that any collector call must come from a retry.
  s.time.t += 8 * 3_600_000;
  const insert = s.db.prepare(`INSERT INTO automation_runs
    (owner, id, automation_id, kind, tz, state, attempts, next_attempt_at, delivery, created_at, engine)
    VALUES ('${OWNER}', ?, 'briefing', 'manual', ?, 'claimed', 1, ?, '{"telegram":"off","push":"off"}', ?, ?)`);
  insert.run("legacy", TZ, s.time.t, s.time.t - RETRY_MS, null);
  insert.run("claude-retry", TZ, s.time.t, s.time.t - RETRY_MS, "claude");
  await s.auto.tick();
  for (const id of ["legacy", "claude-retry"]) {
    const run = s.auto._get(id);
    assert.equal(run.state, "failed", id);
    assert.equal(run.errorClass, "engine_unconfirmed", id);
    assert.equal(run.attempts, 1, id);
  }
  assert.equal(s.auto.status().automations[0].lastRun.errorClass, "engine_unconfirmed");
  assert.equal(existsSync(marker), false, "owner collector must not start");
  assert.equal(connectorCalls.length, 0);
  assert.equal(s.calls.summarize.length, 0);
});

ptest("a local retry keeps its engine and model after restart and config reset", async () => {
  const attempts = [], collectors = [];
  const s = setup({
    extra: { engine: "local", localModel: "invented:1b" },
    extraSources: async ({ localOnly }) => { collectors.push(localOnly); return []; },
    summarize: async ({ automation, prompt }) => {
      attempts.push([automation.engine, automation.localModel, prompt.includes("09:00 Dentist")]);
      return attempts.length === 1 ? { ok: false, errorClass: "local_unavailable" } : { ok: true, text: "Summary." };
    },
  });
  await s.auto.tick();
  assert.equal(s.auto.status().automations[0].lastRun.state, "claimed");
  const cfg = JSON.parse(readFileSync(s.configPath, "utf8"));
  delete cfg.automations[0].engine;
  delete cfg.automations[0].localModel;
  writeFileSync(s.configPath, JSON.stringify(cfg));
  s.time.t += RETRY_MS;
  const restarted = s.make();
  restarted.reload();
  restarted.sweep();
  await restarted.tick();
  assert.deepEqual(attempts, [["local", "invented:1b", true], ["local", "invented:1b", true]]);
  assert.deepEqual(collectors, [true, true]);
  assert.equal(restarted.status().automations[0].lastRun.state, "done");
});

ptest("a failed local summarization only sends the app status notification", async () => {
  const s = setup({
    extra: { engine: "local", localModel: "invented:1b", windowHours: 1 },
    clock: { t: zonedTime("2026-11-24", 7, 55, TZ) },
    summarize: async () => ({ ok: false, errorClass: "summarize_failed", text: "" }),
  });
  await s.auto.tick();
  const run = s.auto.status().automations[0].lastRun;
  assert.equal(run.state, "failed");
  assert.equal(run.summary, null);
  assert.deepEqual(run.delivery, { telegram: "off", push: "sent" });
  assert.equal(s.delivered().length, 0);
  assert.equal(s.calls.push.length, 1);
});

ptest("same ID after account change and restart keeps slots, retries, notices and delivery owner-scoped", async () => {
  const other = "second@example.com";
  const s = setup({ knownOwners: () => [OWNER, other] });
  const firstConfig = readFileSync(s.configPath, "utf8");
  await s.auto.tick();
  const first = s.auto.status().automations[0].lastRun;
  assert.equal(first.state, "done");
  const seed = s.db.prepare(`INSERT INTO automation_runs
    (owner, id, automation_id, kind, tz, state, attempts, next_attempt_at, created_at, engine, summary, notice_due)
    VALUES (?, ?, 'briefing', 'manual', ?, ?, 1, ?, ?, 'claude', ?, ?)`);
  seed.run(OWNER, "retry", TZ, "summarizing", s.time.t, s.time.t, null, 0);
  seed.run(OWNER, "notice", TZ, "failed", s.time.t, s.time.t, null, 1);
  seed.run(OWNER, "delivery", TZ, "delivering", s.time.t, s.time.t, "First account only.", 0);

  const otherConfig = JSON.parse(firstConfig);
  otherConfig.owner = other.toUpperCase();
  const otherOutput = join(s.dir, "second-delivery.jsonl");
  otherConfig.automations[0].deliver = [script(s.dir, "deliver-second", `cat >> "${otherOutput}"; echo >> "${otherOutput}"`)];
  writeFileSync(s.configPath, JSON.stringify(otherConfig));
  const restarted = s.make();
  restarted.reload();
  restarted.sweep();
  const day = "2026-11-24";
  assert.equal(restarted.status().automations[0].lastRun, null);
  assert.deepEqual(restarted.runsBetween(day, day), []);
  assert.deepEqual(restarted.redeliver(first.id), { ok: false, error: "not_deliverable" });

  await restarted.tick();
  await restarted.tick();
  const [second] = restarted.runsBetween(day, day);
  assert.equal(second.state, "done");
  assert.notEqual(second.id, first.id);
  assert.equal(restarted._get(second.id).owner, other);
  assert.equal(restarted._get("retry").attempts, 1);
  assert.equal(restarted._get("notice").noticeDue, true);
  assert.equal(restarted._get("delivery").deliveryStarted, false);
  assert.equal(s.delivered().length, 1);
  assert.equal(readFileSync(otherOutput, "utf8").trim().split("\n").length, 1);
  assert.deepEqual(s.calls.push.map(({ run }) => run.owner), [OWNER, other]);

  writeFileSync(s.configPath, firstConfig);
  restarted.reload();
  assert.deepEqual(restarted.runsBetween(day, day).map(({ id }) => id), [first.id]);
  assert.deepEqual(restarted.redeliver(second.id), { ok: false, error: "not_deliverable" });
  await restarted.tick();
  assert.equal(restarted._get("retry").state, "done");
  assert.equal(restarted._get("notice").noticeSent, true);
  assert.equal(restarted._get("delivery").state, "done");
  assert.equal(s.delivered().length, 4);
  assert.equal(restarted.redeliver(first.id).ok, true);
  for (let i = 0; i < 100 && s.delivered().length < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.delivered().length, 5);
  assert.equal(readFileSync(otherOutput, "utf8").trim().split("\n").length, 1);
});

ptest("a rejected config lets an in-flight local run finish with its pinned engine", async () => {
  const collecting = Promise.withResolvers();
  const collected = Promise.withResolvers();
  const s = setup({
    extra: { engine: "local", localModel: "invented:1b" },
    extraSources: async ({ localOnly }) => {
      collecting.resolve(localOnly);
      return collected.promise;
    },
  });
  const inFlight = s.auto.tick();
  try {
    assert.equal(await collecting.promise, true);
    writeFileSync(s.configPath, "{ broken");
    s.auto.reload();
    assert.equal(s.auto.status().reason, "invalid_config");
    assert.deepEqual(s.auto.runNow("briefing"), { ok: false, error: "disabled" });
  } finally {
    collected.resolve([]);
    await inFlight;
  }
  const run = s.db.prepare("SELECT state, error_class FROM automation_runs").get();
  assert.equal(run.state, "done", run.error_class);
  assert.equal(run.error_class, null);
  assert.deepEqual(s.calls.summarize.map(({ automation }) => [automation.engine, automation.localModel]), [["local", "invented:1b"]]);
});

ptest("an owner switch during collect discards the old result and leaves the new slot free", async () => {
  const other = "second@example.com";
  const s = setup({ knownOwners: () => [OWNER, other], collectBody: `
touch started
while [ ! -f release ]; do sleep 0.02; done
cat <<'SOURCES'
${SOURCES_OK}
SOURCES
` });
  const inFlight = s.auto.tick();
  const work = join(s.dir, "work");
  for (let i = 0; i < 100 && !existsSync(join(work, "started")); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  try {
    assert.ok(existsSync(join(work, "started")));
    const cfg = JSON.parse(readFileSync(s.configPath, "utf8"));
    cfg.owner = other;
    writeFileSync(s.configPath, JSON.stringify(cfg));
  } finally {
    writeFileSync(join(work, "release"), "");
    await inFlight;
  }

  const first = s.auto.status().automations[0].lastRun;
  assert.equal(first.errorClass, "owner_changed");
  assert.equal(first.header, null);
  assert.equal(s.calls.summarize.length, 0);
  assert.equal(s.delivered().length, 0);
  s.auto.reload();
  await s.auto.tick();
  assert.deepEqual(s.calls.summarize.map(({ run }) => run.owner), [other]);
});

ptest("a new owner can run manually while the previous owner's model is still running", async () => {
  const other = "second@example.com";
  const firstModel = Promise.withResolvers();
  const started = Promise.withResolvers();
  const s = setup({
    knownOwners: () => [OWNER, other],
    summarize: async ({ run }) => {
      if (run.owner === OWNER) {
        started.resolve();
        return firstModel.promise;
      }
      return { ok: true, text: "Second account only." };
    },
  });
  const first = s.auto.runNow("briefing");
  assert.equal(first.ok, true);
  await started.promise;

  const cfg = JSON.parse(readFileSync(s.configPath, "utf8"));
  cfg.owner = other;
  writeFileSync(s.configPath, JSON.stringify(cfg));
  s.auto.reload();

  const second = s.auto.runNow("briefing");
  firstModel.resolve({ ok: true, text: "First account only." });
  assert.equal(second.ok, true, "neither the old lock nor the old throttle blocks this owner");
  for (let i = 0; i < 100 && s.auto._get(second.runId).state !== "done"; i++) await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(s.auto._get(first.runId).errorClass, "owner_changed");
  assert.equal(s.auto._get(first.runId).summary, null);
  assert.equal(s.auto._get(second.runId).state, "done");
  assert.deepEqual(s.delivered().map(({ summary }) => summary), ["Second account only."]);
});
