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
const OTHER = "other@example.com";
let dir, dbm, createPhase4, p4, marker;
const asked = [], runs = [], requests = [];
const localRefusal = { engine: null, reason: "local_follow_up" };
const unknownOrigin = { engine: null, reason: "claude_origin" };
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
    connections: { builtinConfig: () => null, extraSources: async (o) => { asked.push(o.localOnly); return []; } },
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
  assert.equal(dbm.scheduleLocalModel(row.session_id), "gemma4:12b");
  assert.equal(runs[0].model, "gemma4:12b");
  assert.ok(runs[0].input.includes("SECRET-MAIL"));
  assert.deepEqual(asked, [true]);
  const m = dbm.db.prepare("SELECT engine, model, content FROM messages WHERE id = ?").get(row.msg_id);
  assert.deepEqual({ ...m }, { engine: "local", model: "gemma4:12b", content: "Kurz.\n---\nLang." });
  assert.equal(dbm.lastLocalModel(row.session_id), "gemma4:12b");
  assert.equal(dbm.lastLocalModel("unknown"), null);
  assert.deepEqual(p4.followUp(row.session_id, "briefing"), localRefusal);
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

test("old chats without assistant messages stay local after config changes", { skip: !POSIX }, () => {
  const file = join(dir, "automations.json");
  const good = JSON.parse(readFileSync(file, "utf8"));
  const set = (text) => { writeFileSync(file, text, { mode: 0o600 }); p4.reload(); };
  const id = "briefing";
  const legacy = "legacy-local-chat";
  const current = "new-local-chat";

  // Before the engine was stored on the chat, only its automation's setting
  // identified the model if the run stopped before creating an assistant row.
  dbm.createScheduleSession(legacy, ME, "Old briefing", id);
  dbm.insertUserMessage(legacy, "legacy-user", "Invented private appointment");
  dbm.createScheduleSession(current, ME, "New briefing", id, "local", "new-test:1b");

  const { engine: _e, localModel: _m, ...claude } = good.automations[0];
  set(JSON.stringify({ ...good, automations: [claude] }));
  dbm.createScheduleSession("legacy-without-answer", ME, "Old briefing", id);
  dbm.insertUserMessage("legacy-without-answer", "unanswered-user", "Erfundener Termin");
  assert.deepEqual(p4.followUp("legacy-without-answer", id), unknownOrigin);
  dbm.insertAssistantPlaceholder("legacy-without-answer", "empty-answer", "unanswered-user", "test-claude", "interrupted", "claude");
  dbm.setTurnOrigin("legacy-without-answer", "empty-answer", "schedule", "scheduled");
  assert.deepEqual(p4.followUp("legacy-without-answer", id), unknownOrigin);
  assert.deepEqual(p4.followUp(legacy, id), localRefusal);
  assert.deepEqual(p4.followUp(current, id), localRefusal);

  set(JSON.stringify({ ...good, automations: [{ ...good.automations[0], localModel: "changed-test:2b" }] }));
  const unbound = "old-claude-chat";
  const neverLocal = "never-local";
  dbm.createScheduleSession(unbound, ME, "Old Claude briefing", neverLocal);
  dbm.insertAssistantPlaceholder(unbound, "saved-answer", null, "test-claude", "ok", "claude");
  dbm.setTurnOrigin(unbound, "saved-answer", "schedule", "scheduled");
  dbm.appendAssistant("saved-answer", "Invented Claude answer", unbound);
  assert.equal(dbm.scheduleLocalModel(unbound), null);
  assert.deepEqual(p4.followUp(unbound, neverLocal), { engine: "claude" });

  set("{ broken");
  const checkRefusals = () => {
    assert.deepEqual(p4.followUp(unbound, neverLocal), { engine: null, reason: "config" });
    assert.deepEqual(p4.followUp(legacy, id), localRefusal);
    assert.equal(existsSync(marker), false, "Claude was not started");
  };
  checkRefusals();

  // A mode-000 file is unreadable to the running bridge's user. A root
  // test runner can still read it, so use an unresolvable path in that case.
  writeFileSync(file, JSON.stringify(good));
  if (process.getuid() === 0) {
    rmSync(file);
    symlinkSync(file, file);
  } else {
    chmodSync(file, 0o000);
  }
  p4.reload();
  checkRefusals();
  rmSync(file);
  symlinkSync(join(dir, "missing.json"), file);
  p4.reload();
  checkRefusals();
  rmSync(file);
  set(JSON.stringify({ ...good, automations: [{ ...good.automations[0], id: "renamed" }] }));
  assert.deepEqual(p4.followUp(legacy, id), localRefusal);
  rmSync(file); p4.reload();
  assert.deepEqual(p4.followUp(legacy, id), localRefusal);
  assert.deepEqual(p4.followUp(current, id), localRefusal);
});

test("the same automation ID in two accounts keeps separate bindings across removal and restart", { skip: !POSIX }, () => {
  const file = join(dir, "automations.json");
  const id = "shared-id";
  const modelA = "test-a:1b";
  const modelB = "test-b:1b";
  const configure = (owner, model) => {
    writeFileSync(file, JSON.stringify({
      version: 1, owner, tz: "UTC",
      automations: [{
        id, title: "Test", schedule: { time: "03:00", days: [(new Date().getUTCDay() + 3) % 7 + 1] },
        prompt: "Invented", collect: [join(dir, "collect")], engine: "local", localModel: model,
      }],
    }), { mode: 0o600 });
  };
  const restart = (owner) => {
    p4.automations.killAllNow();
    p4 = startPhase4(owner);
  };

  dbm.createScheduleSession("old-a", ME, "Old A", id);
  dbm.createScheduleSession("old-b", OTHER, "Old B", id);
  configure(ME, modelA);
  restart(ME);
  assert.equal(dbm.scheduleLocalModel("old-a"), modelA);
  assert.equal(dbm.scheduleLocalModel("old-b"), null);
  assert.deepEqual(p4.followUp("old-b", id), unknownOrigin);

  configure(OTHER, modelB);
  restart(OTHER);
  assert.equal(dbm.scheduleLocalModel("old-b"), modelB);
  dbm.createScheduleSession("late-a", ME, "Late A", id);
  assert.deepEqual(p4.followUp("late-a", id), localRefusal);
  assert.deepEqual(p4.followUp("old-a", id), localRefusal);
  assert.equal(dbm.scheduleLocalModel("late-a"), modelA);

  rmSync(file);
  p4.reload();
  assert.deepEqual(p4.followUp("old-b", id), localRefusal);
  restart(OTHER);
  dbm.createScheduleSession("removed-a", ME, "Removed A", id);
  dbm.createScheduleSession("removed-b", OTHER, "Removed B", id);
  assert.deepEqual(p4.followUp("removed-a", id), localRefusal);
  assert.deepEqual(p4.followUp("removed-b", id), localRefusal);
  assert.deepEqual(p4.followUp("old-b", id), localRefusal);
  assert.equal(existsSync(marker), false);
});

test("switching local briefing off keeps the chat binding and refuses questions", { skip: !POSIX }, () => {
  p4.automations.killAllNow();
  p4 = startPhase4(ME, false);
  dbm.createScheduleSession("disabled-local-chat", ME, "Old local", "removed", "local", "test-local:1b");
  dbm.createScheduleSession("unclassified-chat", ME, "Unknown engine", "removed");
  assert.deepEqual(p4.followUp("disabled-local-chat", "removed"), localRefusal);
  assert.deepEqual(p4.followUp("unclassified-chat", "removed"), unknownOrigin);
  assert.equal(dbm.scheduleLocalModel("disabled-local-chat"), "test-local:1b");
  assert.equal(existsSync(marker), false);
});

test("Claude follow-ups require answer text after trimming ECMAScript whitespace", { skip: !POSIX }, () => {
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
    assert.deepEqual(p4.followUp(sid, "provenance"), hasAnswer ? { engine: "claude" } : unknownOrigin);
  }
  assert.equal(existsSync(marker), false, "Claude was not started");
});
