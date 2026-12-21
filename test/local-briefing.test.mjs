// A whole local briefing through the real phase 4 and database: Claude is
// never started, neither for the briefing nor after the local model failed.
// POSIX only: the stand-in for Claude is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIsolatedLocal } from "../src/isolated-local.mjs";

const POSIX = process.platform !== "win32";
const ME = "owner@example.com";
let dir, dbm, createPhase4, p4, marker;
const asked = [], runs = [], requests = [];
let cloudStatus = { cloud: { disabled: true } };

async function fakeOllama(url, { method, body }) {
  const { pathname } = new URL(url);
  requests.push({ method, pathname, body });
  if (pathname === "/api/show") return Response.json({
    details: { parameter_size: "1B" }, capabilities: ["completion"],
    model_info: { "general.architecture": "invented", "invented.context_length": 131072 },
  });
  if (pathname === "/api/status") return Response.json(cloudStatus);
  assert.equal(pathname, "/api/chat");
  return new Response(JSON.stringify({
    message: { content: "Kurz.\n---\nLang." }, done: true, done_reason: "stop", prompt_eval_count: 600, eval_count: 8,
  }) + "\n");
}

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
  p4 = startPhase4();
});

function startPhase4(owner = ME, localEnabled = true) {
  const phase = createPhase4({ dbDir: dir, db: dbm.db, emergency: { active: false }, log: () => {}, claudeBin: join(dir, "claude.mjs"), claudeModel: "opus",
    knownOwners: () => [owner], activeTurns: () => 0, maxTurns: 1, vapidEnvKey: null, ownerEmail: () => owner, localEnabled,
    connections: { builtinConfig: () => null, extraSources: async (o) => { asked.push(o.run.engine === "local"); return []; } },
    runLocal: (o) => { runs.push(o); return runIsolatedLocal({ ...o, fetchFn: fakeOllama }); } });
  phase.start();
  return phase;
}
after(() => { p4?.automations.killAllNow(); if (dir) rmSync(dir, { recursive: true, force: true }); });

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
  const row = await runOnce();
  assert.equal(row.state, "done");
  assert.equal(dbm.getSession(row.session_id, ME).engine, "local");
  assert.equal(runs[0].model, "gemma4:12b");
  assert.ok(runs[0].input.includes("SECRET-MAIL"));
  assert.deepEqual(asked, [true]);
  const m = dbm.db.prepare("SELECT engine, model, content FROM messages WHERE id = ?").get(row.msg_id);
  assert.deepEqual({ ...m }, { engine: "local", model: "gemma4:12b", content: "Kurz.\n---\nLang." });
  assert.equal(dbm.lastLocalModel(row.session_id), "gemma4:12b");
  assert.equal(dbm.lastLocalModel("unknown"), null);
  assert.deepEqual(p4.mayCloud({ kind: "followup", sid: row.session_id, automationId: "briefing" }), false);
  assert.deepEqual(requests.map(({ method, pathname }) => [method, pathname]),
    [["POST", "/api/show"], ["GET", "/api/status"], ["POST", "/api/chat"]]);
  assert.equal(existsSync(marker), false, "Claude was not started");
});

test("briefings with active or unknown Ollama cloud lock fail without sending text", { skip: !POSIX }, async () => {
  for (const status of [{ cloud: { disabled: false } }, {}]) {
    dbm.db.prepare("UPDATE automation_runs SET created_at = created_at - 3600000").run();
    cloudStatus = status;
    const first = requests.length;
    const row = await runOnce();
    assert.equal(row.error_class, "local_unavailable");
    const m = dbm.db.prepare("SELECT engine, content, turn_status, turn_error FROM messages WHERE id = ?").get(row.msg_id);
    assert.equal(m.engine, "local"); assert.equal(m.content, ""); assert.equal(m.turn_status, "error");
    assert.match(m.turn_error, /cloud processing is disabled/);
    assert.deepEqual(requests.slice(first).map(({ method, pathname }) => [method, pathname]),
      [["POST", "/api/show"], ["GET", "/api/status"]]);
    assert.equal(existsSync(marker), false, "Claude was not started");
  }
});

test("Claude follow-ups require answer text after trimming ECMAScript whitespace", { skip: !POSIX }, () => {
  const file = join(dir, "automations.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  const { localModel, ...automation } = cfg.automations[0];
  writeFileSync(file, JSON.stringify({ ...cfg, automations: [{ ...automation, id: "provenance", engine: "claude" }] }));
  const whitespace = " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
  const contents = ["", ...whitespace, whitespace, `${whitespace}Antwort${whitespace}`];
  for (const [i, content] of contents.entries()) {
    const sid = `whitespace-${i}`;
    const aid = `whitespace-answer-${i}`;
    dbm.createScheduleSession(sid, ME, "Claude provenance", "provenance");
    dbm.insertAssistantPlaceholder(sid, aid, null, "test-claude", "ok", "claude");
    dbm.setTurnOrigin(sid, aid, "schedule", "scheduled");
    dbm.appendAssistant(aid, content, sid);
    const hasAnswer = content.trim().length > 0;
    assert.equal(dbm.hasClaudeScheduleTurn(sid), hasAnswer, JSON.stringify(content));
    assert.deepEqual(p4.mayCloud({ kind: "followup", sid, automationId: "provenance" }), hasAnswer);
  }
  assert.equal(existsSync(marker), false, "Claude was not started");
});
