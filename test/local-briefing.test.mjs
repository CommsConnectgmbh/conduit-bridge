// A whole local briefing through the real phase 4 and database: Claude is
// never started, neither for the briefing nor after the local model failed.
// POSIX only: the stand-in for Claude is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const POSIX = process.platform !== "win32";
const ME = "owner@example.com";
let dir, dbm, createPhase4, p4, marker;
const asked = [], runs = [];
let answer;

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(), "conduit-local-"));
  process.env.DB_DIR = dir;
  marker = join(dir, "claude-was-started");
  writeFileSync(join(dir, "claude.mjs"), `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\n`, { mode: 0o700 });
  const out = JSON.stringify({ version: 1, sources: [{ id: "mail", title: "Mail", status: "ok", count: 1, newCount: null, fetchedAt: "2026-12-18T06:00:00Z", text: "SECRET-MAIL" }] });
  writeFileSync(join(dir, "collect"), `#!/bin/sh\ncat <<'EOF'\n${out}\nEOF\n`, { mode: 0o700 });
  writeFileSync(join(dir, "automations.json"), JSON.stringify({ version: 1, owner: ME, tz: "UTC",
    automations: [{ id: "briefing", title: "Briefing", schedule: { time: "03:00", days: [(new Date().getUTCDay() + 3) % 7 + 1] }, prompt: "x", collect: [join(dir, "collect")], engine: "local", localModel: "gemma4:12b" }] }), { mode: 0o600 });
  dbm = await import("../src/db.mjs");
  ({ createPhase4 } = await import("../src/phase4.mjs"));
  p4 = createPhase4({ dbDir: dir, db: dbm.db, emergency: { active: false }, log: () => {}, claudeBin: join(dir, "claude.mjs"), claudeModel: "opus",
    knownOwners: () => [ME], activeTurns: () => 0, maxTurns: 1, vapidEnvKey: null, ownerEmail: () => ME,
    connections: { builtinConfig: () => null, extraSources: async (o) => { asked.push(o.localOnly); return []; } },
    runLocal: async (o) => { runs.push(o); return answer; } });
  p4.start();
});
after(() => { p4?.automations.stopAll(); if (dir) rmSync(dir, { recursive: true, force: true }); });

async function runOnce() {
  const n = runs.length;
  const r = p4.automations.runNow("briefing");
  assert.equal(r.ok, true, JSON.stringify(r));
  for (let i = 0; i < 200; i++) {
    const row = dbm.db.prepare("SELECT * FROM automation_runs ORDER BY rowid DESC LIMIT 1").get();
    if (runs.length > n && !["collecting", "summarizing", "delivering"].includes(row.state)) return row;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error("the run did not end");
}

test("a local briefing: text to the local model, recorded as local, connectors told to stay out", { skip: !POSIX }, async () => {
  answer = { ok: true, text: "Kurz.\n---\nLang.", truncated: false, usage: { in: 1, out: 1 }, durationMs: 1, errorClass: null, problems: [] };
  const row = await runOnce();
  assert.equal(row.state, "done");
  assert.equal(runs[0].model, "gemma4:12b");
  assert.ok(runs[0].input.includes("SECRET-MAIL"));
  assert.deepEqual(asked, [true]);
  const m = dbm.db.prepare("SELECT engine, model, content FROM messages WHERE id = ?").get(row.msg_id);
  assert.deepEqual({ ...m }, { engine: "local", model: "gemma4:12b", content: "Kurz.\n---\nLang." });
  assert.equal(dbm.lastLocalModel(row.session_id), "gemma4:12b");
  assert.equal(dbm.lastLocalModel("unknown"), null);
  assert.deepEqual(p4.followUp(row.session_id, "briefing"), { engine: "local", model: "gemma4:12b" });
  assert.equal(existsSync(marker), false, "Claude was not started");
});

test("a failed local run fails; Claude does not step in", { skip: !POSIX }, async () => {
  dbm.db.prepare("UPDATE automation_runs SET created_at = created_at - 3600000").run();
  answer = { ok: false, text: "", truncated: false, usage: null, durationMs: 1, errorClass: "local_unavailable", problems: ["unreachable"] };
  const row = await runOnce();
  assert.equal(row.error_class, "local_unavailable");
  const m = dbm.db.prepare("SELECT engine, content, turn_status, turn_error FROM messages WHERE id = ?").get(row.msg_id);
  assert.equal(m.engine, "local"); assert.equal(m.content, ""); assert.equal(m.turn_status, "error");
  assert.match(m.turn_error, /local AI model/);
  assert.equal(existsSync(marker), false, "Claude was not started");
});

test("a chat from before the switch stays local when the file breaks, loses the entry or is deleted", { skip: !POSIX }, () => {
  const file = join(dir, "automations.json");
  const good = JSON.parse(readFileSync(file, "utf8"));
  const set = (text) => { writeFileSync(file, text, { mode: 0o600 }); p4.reload(); return p4.followUp("chat-written-by-claude", "briefing"); };
  const local = { engine: "local", model: "gemma4:12b" };
  assert.deepEqual(set(JSON.stringify(good)), local);
  assert.deepEqual(set("{ broken"), local);
  assert.deepEqual(p4.followUp("other-chat", "never-seen"), { engine: null, reason: "config" });
  assert.deepEqual(set(JSON.stringify({ ...good, automations: [{ ...good.automations[0], id: "renamed" }] })), local);
  rmSync(file); p4.reload();
  assert.deepEqual(p4.followUp("chat-written-by-claude", "briefing"), local);
  const { engine: _e, localModel: _m, ...claude } = good.automations[0];
  assert.deepEqual(set(JSON.stringify({ ...good, automations: [claude] })), { engine: "claude" }, "only the owner's file opens it again");
});
