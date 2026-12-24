// A turn claude starts by itself after background work, against the real
// bridge with a stand-in claude (events as recorded from claude 2.1.354):
//   - it reaches an open chat as a running answer, is stored, and the prompt
//     sent meanwhile queues behind it instead of ending up inside it;
//   - Stop ends it like any other turn, and nothing is run a second time;
//   - while another engine answers in the chat it is held and shown afterwards;
//   - a prompt sent before its first output waits for it;
//   - however it ends, nothing of it stays behind (the table at the end).
// POSIX only: the stand-in CLI is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

const POSIX = process.platform !== "win32";
const HOST = "followup.tunnel.example";
const SID = "abcdabcd-1111-4222-8333-444455557777";
const EMAIL = "owner@example.com";
const FAKE = fileURLToPath(new URL("../fixtures/fake-claude-background.mjs", import.meta.url));

const PROBE = new URL("../fixtures/probe-bridge.mjs", import.meta.url).href;

let dir, bridge = null, bridgeKey, device, pairPort, port;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startBridge({ warm, env = {} }) {
  const logs = { text: "" };
  const proc = spawn(process.execPath, ["--expose-gc", "--import", PROBE, fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: join(dir, "home"), BRIDGE_PORT: String(port), PAIR_PORT: String(pairPort),
      PAIR_PUBLIC_HOST: HOST, PAIR_OWNER_EMAIL: EMAIL, DB_DIR: join(dir, "db"), LOG_DIR: join(dir, "logs"),
      PASTE_DIR: join(dir, "paste"), CLAUDE_CWD: join(dir, "home"), CLAUDE_BIN: FAKE,
      CONDUIT_SELFUPDATE: "0", CONDUIT_WARM: warm ? "1" : "0", BRIDGE_ALLOWED_HOSTS: `127.0.0.1,localhost,${HOST}`,
      CONDUIT_JOURNAL_DIR: join(dir, "journal"), ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { logs.text += d; });
  proc.stderr.on("data", (d) => { logs.text += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return { proc, logs }; } catch { /* starting */ }
    await sleep(100);
  }
  throw new Error("bridge did not start:\n" + logs.text);
}

async function stopBridge(signal = "SIGTERM") {
  if (!bridge) return;
  const { proc } = bridge;
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill(signal);
    await exited;
  }
  bridge = null;
}

function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/e2e`, [SUBPROTOCOL], { headers: { host: HOST } });
  ws.binaryType = "arraybuffer";
  return { ready: new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); }),
    transport: { send: (b) => ws.send(b), close: () => ws.close(), get bufferedAmount() { return ws.bufferedAmount; },
      onMessage: (cb) => ws.on("message", (d) => cb(new Uint8Array(d))), onClose: (cb) => ws.on("close", cb) } };
}

/** A connected device: RPC calls plus one chat channel with a frame log. */
async function client({ pair = null, sid = SID } = {}) {
  const o = openWs(); await o.ready;
  const { session } = await connect({ transport: o.transport, host: HOST, device, bridgeKey, hello: { v: 1, label: "t" }, ...(pair ? { pair } : {}) });
  const call = async (method, path, body) => {
    const ch = await session.open(KIND.RPC, { method, path, headers: body ? { "content-type": "application/json" } : {} });
    const parts = []; const done = new Promise((res) => { ch.on("data", (x) => parts.push(Uint8Array.from(x))); ch.on("end", res); });
    if (body) await ch.write(new TextEncoder().encode(JSON.stringify(body)));
    await ch.end(); await done;
    const all = Buffer.concat(parts); const n = all.readUInt32BE(0);
    return { head: JSON.parse(all.subarray(4, 4 + n)), body: JSON.parse(all.subarray(4 + n)) };
  };
  // sid: null = an app that is connected but has no chat open.
  const chat = sid ? await session.open(KIND.CHAT, { sid }) : null;
  const frames = [];
  const reader = new MessageReader({ maxBytes: 1e6, onMessage: (m) => frames.push(JSON.parse(Buffer.from(m))) });
  chat?.on("data", (x) => reader.push(x));
  const send = (obj) => chat.write(encodeMessage(new TextEncoder().encode(JSON.stringify(obj))));
  const waitFor = async (pred, what, ms = 10_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const f = frames.find(pred);
      if (f) return f;
      await sleep(25);
    }
    throw new Error(`timed out waiting for ${what}; frames: ${JSON.stringify(frames).slice(0, 2000)}`);
  };
  const prompt = (n) => send({
    type: "prompt", content: `prompt ${n}`, userMessageId: `u-${n}`, assistantMessageId: `a-${n}`,
  });
  return { session, call, send, frames, waitFor, prompt, close: () => session.goaway() };
}

let owner = null; // the first client pairs, the others reuse its device
async function chatClient(sid) {
  if (owner) return client({ sid });
  const j = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`, { method: "POST" })).json();
  const p = JSON.parse(Buffer.from(new URL(j.url).hash.slice(1), "base64url").toString());
  bridgeKey = Uint8Array.from(Buffer.from(p.k, "base64url"));
  device = await generateKeyPair();
  owner = true;
  return client({ sid, pair: { codeId: Uint8Array.from(Buffer.from(p.i, "base64url")), psk: Uint8Array.from(Buffer.from(p.p, "base64url")) } });
}

const isTerminal = (aid) => (f) => (f.type === "done" || f.type === "error") && f.assistantMessageId === aid;

const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const delta = (t) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { text: t } }, parent_tool_use_id: null });
const RESULT = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
const QUEUED_RESULT = { ...RESULT, origin: { kind: "task-notification", producer: "session-task" } };
const tasks = (...ids) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, run_id: `run-${id}`, task_type: "local_bash" })) });
const toolUse = (id) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "true" } }] }, parent_tool_use_id: null });
const toolResult = (id) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "X" }] }, parent_tool_use_id: null });
const at = (name) => ({ waitFile: join(dir, name) });
const go = (name) => writeFileSync(join(dir, name), "");

const script = (sid, steps) => writeFileSync(join(dir, `${sid}.json`), JSON.stringify(steps));
// A turn that leaves a background task behind.
const STARTS_TASK = [INIT, "prompt", "replay", tasks("b1"), delta("started"), RESULT];
const assistantRows = async (c, sid) => (await c.call("GET", `/api/sessions/${sid}/messages`)).body.messages
  .filter((r) => r.role === "assistant").map((r) => [r.id, r.content, r.turnStatus]);
/** Wait until the bridge logged `n` lines with event `msg` for the chat. */
async function logged(sid, msg, n = 1, extra = "") {
  const count = () => bridge.logs.text.split("\n").filter((l) => l.includes(`"${msg}"`) && l.includes(sid) && l.includes(extra)).length;
  for (let i = 0; count() < n; i++) {
    if (i > 400) throw new Error(`timed out waiting for ${n} x ${msg}\n${bridge.logs.text.slice(-3000)}`);
    await sleep(25);
  }
}

/** A local model service whose answer the test finishes by hand. */
let ollama, ollamaUrl, ollamaAnswer = null;
async function ollamaAsked() {
  for (let i = 0; !ollamaAnswer; i++) { if (i > 400) throw new Error("the other engine was not asked"); await sleep(25); }
  const res = ollamaAnswer; ollamaAnswer = null;
  // It is at work until then, so the bridge's stall watchdog leaves it alone.
  const beat = setInterval(() => res.write("\n"), 300);
  res.on("close", () => clearInterval(beat));
  return () => { clearInterval(beat); res.end(JSON.stringify({ message: { content: "local answer" }, done: true }) + "\n"); };
}
const askOther = (c, n) => c.send({ type: "prompt", content: `prompt ${n}`, userMessageId: `u-${n}`, assistantMessageId: `a-${n}`, engine: "ollama", model: "fake" });

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(), "conduit-followup-"));
  mkdirSync(join(dir, "home"), { recursive: true });
  script(SID, [
    INIT, "prompt", "replay", tasks("b1"), delta("started"), RESULT,
    at("task1-ends"), tasks(), INIT, delta("task one "), at("turn1-ends"), delta("finished"), QUEUED_RESULT,
    "prompt", INIT, "replay", tasks("b2"), delta("answer two"), RESULT,
    at("task2-ends"), tasks(), INIT, delta("partial"), at("never"),
  ]);
  port = await freePort(); pairPort = await freePort();
  ollama = http.createServer((req, res) => {
    if (req.url === "/api/chat") { req.resume(); res.writeHead(200); res.flushHeaders(); ollamaAnswer = res; } else { res.writeHead(200); res.end('{"models":[]}'); }
  });
  await new Promise((r) => ollama.listen(0, "127.0.0.1", r));
  ollamaUrl = `http://127.0.0.1:${ollama.address().port}`;
  bridge = await startBridge({ warm: true, env: { FAKE_CLAUDE_SCRIPT: dir, OLLAMA_HOST: ollamaUrl, CONDUIT_WARM_MAX: "16" } });
  // Before the answer a process would start without the option (see warm.mjs).
  await logged("", "warm_replay_support", 1, "true");
});

after(async () => {
  if (!dir) return;
  await stopBridge("SIGTERM");
  ollama?.closeAllConnections(); ollama?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("a turn claude starts after background work is shown, stored, queued behind and stoppable", { skip: !POSIX, timeout: 120_000 }, async () => {
  const c = await chatClient(SID);

  await c.prompt("P1");
  assert.equal((await c.waitFor(isTerminal("a-P1"), "P1 terminal")).type, "done");

  go("task1-ends");
  const own = await c.waitFor((f) => f.type === "resumed", "the turn claude started");
  assert.equal(own.done, false);
  assert.equal(own.turnStatus, "running");
  assert.ok(own.assistantMessageId && own.assistantMessageId !== "a-P1");
  const aid = own.assistantMessageId;
  await c.waitFor((f) => f.type === "chunk" && f.assistantMessageId === aid, "its first text");

  await c.prompt("P2");
  await c.waitFor((f) => f.type === "queued" && f.assistantMessageId === "a-P2", "P2 queued behind it");
  go("turn1-ends");
  const end = await c.waitFor(isTerminal(aid), "its end");
  assert.equal(end.type, "done");
  assert.equal(end.turnStatus, "ok");
  assert.equal((await c.waitFor(isTerminal("a-P2"), "P2 terminal")).type, "done");

  let rows = (await c.call("GET", `/api/sessions/${SID}/messages`)).body.messages;
  assert.deepEqual(rows.filter((r) => r.role === "assistant").map((r) => [r.id, r.content, r.turnStatus]),
    [["a-P1", "started", "ok"], [aid, "task one finished", "ok"], ["a-P2", "answer two", "ok"]]);
  assert.equal(rows.find((r) => r.id === aid).replyTo, null);

  go("task2-ends");
  const second = await c.waitFor((f) => f.type === "resumed" && f.assistantMessageId !== aid, "the second own turn");
  await c.waitFor((f) => f.type === "chunk" && f.assistantMessageId === second.assistantMessageId, "its text");
  await c.send({ type: "stop" });
  const stopped = await c.waitFor(isTerminal(second.assistantMessageId), "stopped");
  assert.equal(stopped.type, "error");
  assert.match(stopped.message, /^Stopped\./);
  rows = (await c.call("GET", `/api/sessions/${SID}/messages`)).body.messages;
  assert.equal(rows.find((r) => r.id === second.assistantMessageId).content, "partial");
  assert.equal(rows.length, 6);
  assert.equal(bridge.logs.text.split("\n").filter((l) => l.includes("spawn_claude") && l.includes(SID)).length, 2, "one start per prompt, none for claude's own turns");
  c.close();
});

const chat = (n) => `abcdabcd-1111-4222-8333-0000000000${n}`;

test("a prompt sent before the first output of claude's own turn queues behind it", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(10);
  script(sid, [...STARTS_TASK, at("A1"), tasks(), INIT, tasks("x"), at("A2"), "noPrompt", delta("own report"), QUEUED_RESULT,
    "prompt", INIT, "replay", delta("answer two"), RESULT]);
  const c = await chatClient(sid);
  await c.prompt("A1");
  await c.waitFor(isTerminal("a-A1"), "A1 terminal");
  go("A1");
  await logged(sid, "warm_background", 3);
  await c.prompt("A2");
  await c.waitFor((f) => f.type === "queued" && f.assistantMessageId === "a-A2", "A2 queued");
  go("A2");
  await c.waitFor(isTerminal("a-A2"), "A2 terminal");
  const rows = await assistantRows(c, sid);
  assert.deepEqual(rows.map((r) => r[1]).sort(), ["answer two", "own report", "started"]);
  assert.deepEqual(rows.find((r) => r[0] === "a-A2"), ["a-A2", "answer two", "ok"]);
  const order = c.frames.filter((f) => f.type === "done").map((f) => f.assistantMessageId);
  assert.equal(order.length, 3);
  assert.equal(order.at(-1), "a-A2");
  c.close();
});

test("a prompt queued behind an own turn that shows nothing starts at its end", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(11);
  script(sid, [...STARTS_TASK, at("B1"), tasks(), INIT, tasks("x"), at("B2"), QUEUED_RESULT, "prompt", INIT, "replay", delta("answer two"), RESULT]);
  const c = await chatClient(sid);
  await c.prompt("B1");
  await c.waitFor(isTerminal("a-B1"), "B1 terminal");
  go("B1");
  await logged(sid, "warm_background", 3);
  await c.prompt("B2");
  await c.waitFor((f) => f.type === "queued", "B2 queued");
  go("B2");
  assert.equal((await c.waitFor(isTerminal("a-B2"), "B2 terminal")).type, "done");
  assert.deepEqual(await assistantRows(c, sid), [["a-B1", "started", "ok"], ["a-B2", "answer two", "ok"]]);
  c.close();
});

test("a prompt claude takes into its own turn keeps that turn's steps apart", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(12);
  script(sid, [...STARTS_TASK, "prompt", tasks(), INIT, { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null }, toolUse("t-own"), toolResult("t-own"), "replay", delta("both answered"), QUEUED_RESULT]);
  const c = await chatClient(sid);
  await c.prompt("C1");
  await c.waitFor(isTerminal("a-C1"), "C1 terminal");
  await c.prompt("C2");
  assert.equal((await c.waitFor(isTerminal("a-C2"), "C2 terminal")).type, "done");
  const own = await c.waitFor((f) => f.type === "resumed", "claude's own turn");
  assert.deepEqual([own.done, own.turnStatus, own.error], [true, "ok", null]);
  assert.match(own.content, /^Claude took your next message into this run/);
  const rows = await assistantRows(c, sid);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.find((r) => r[0] === "a-C2"), ["a-C2", "both answered", "ok"]);
  assert.ok(!c.frames.some((f) => f.type === "activity" && f.assistantMessageId === "a-C2"), "no foreign step in the answer");
  c.close();
});

test("claude's own turn during another engine's answer is shown once that answer is over", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(13);
  script(sid, [...STARTS_TASK, at("D1"), tasks(), INIT, delta("own "), toolUse("t-d"), toolResult("t-d"), delta("report"), QUEUED_RESULT, { wait: 50 },
    tasks("x"), tasks(), INIT, delta("x".repeat(400_000)), delta("y".repeat(400_000)), delta("tail"), at("D2"), delta(" live"), QUEUED_RESULT]);
  const c = await chatClient(sid);
  await c.prompt("D1");
  await c.waitFor(isTerminal("a-D1"), "D1 terminal");
  await askOther(c, "D2");
  const answer = await ollamaAsked();
  go("D1");
  await logged(sid, "warm_follow_up_held", 2);
  await sleep(300);
  assert.deepEqual(c.frames.filter((f) => f.assistantMessageId && !["a-D1", "a-D2"].includes(f.assistantMessageId)), [], "one live answer per chat");
  answer();
  await c.waitFor((f) => f.type === "resumed" && !f.done, "the second own turn, live");
  const types = c.frames.filter((f) => ["resumed", "done", "error"].includes(f.type)).map((f) => [f.type, f.done ?? null, f.assistantMessageId]);
  const [first, second] = c.frames.filter((f) => f.type === "resumed");
  assert.deepEqual(types, [["done", null, "a-D1"], ["done", null, "a-D2"], ["resumed", true, first.assistantMessageId],
    ["done", null, first.assistantMessageId], ["resumed", false, second.assistantMessageId]]);
  assert.deepEqual([first.content, first.turnStatus], ["own report", "ok"]);
  // Bounded while it is held, live from here on.
  assert.ok(second.content.startsWith("x".repeat(400_000) + "y".repeat(100_000) + "\n\n[Cut here"), second.content.slice(-200));
  assert.ok(second.content.length < 501_000);
  go("D2");
  await c.waitFor((f) => f.type === "chunk" && f.text === " live" && f.assistantMessageId === second.assistantMessageId, "its live text");
  assert.equal((await c.waitFor(isTerminal(second.assistantMessageId), "its end")).type, "done");
  assert.deepEqual((await assistantRows(c, sid)).map((r) => [r[1].slice(0, 12), r[2]]).sort(),
    [["local answer", "ok"], ["own report", "ok"], ["started", "ok"], ["xxxxxxxxxxxx", "ok"]]);
  c.close();
});

test("in the background phase a plain Stop changes nothing, one with scope background ends the work", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(14);
  script(sid, [...STARTS_TASK, at("E1"), tasks(), INIT, delta("report"), QUEUED_RESULT, tasks("b2"), at("never")]);
  const c = await chatClient(sid);
  await c.prompt("E1");
  await c.waitFor(isTerminal("a-E1"), "E1 terminal");
  await c.send({ type: "stop" }); // meant for the answer that has just ended
  await c.send({ type: "ping" });
  await c.waitFor((f) => f.type === "pong", "the stop to be handled");
  go("E1");
  const own = await c.waitFor((f) => f.type === "resumed", "claude's own turn");
  assert.equal((await c.waitFor(isTerminal(own.assistantMessageId), "its end")).type, "done");
  await logged(sid, "warm_background", 3);
  assert.ok(!bridge.logs.text.split("\n").some((l) => l.includes("warm_kill") && l.includes(sid)));
  await c.send({ type: "stop", scope: "background" });
  await logged(sid, "warm_kill", 1, '"stop"');
  await logged(sid, "warm_exit");
  assert.equal((await assistantRows(c, sid)).length, 2);
  c.close();
});

test("a held turn that is cut off by the end of the bridge is kept as interrupted", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(15);
  script(sid, [...STARTS_TASK, at("F1"), tasks(), INIT, delta("half a report"), at("never")]);
  let c = await chatClient(sid);
  await c.prompt("F1");
  await c.waitFor(isTerminal("a-F1"), "F1 terminal");
  await askOther(c, "F2");
  await ollamaAsked();
  go("F1");
  await logged(sid, "warm_follow_up_held");
  await stopBridge();
  // Next: a claude that does not know --replay-user-messages.
  bridge = await startBridge({ warm: true, env: { FAKE_CLAUDE_SCRIPT: dir, FAKE_CLAUDE_NO_REPLAY: "1" } });
  await logged("", "warm_replay_support", 1, "false");
  c = await chatClient(sid);
  assert.deepEqual((await assistantRows(c, sid)).filter((r) => r[1] === "half a report").map((r) => r[2]), ["interrupted"]);
  c.close();
});

test("a claude without --replay-user-messages stays on the warm path", { skip: !POSIX, timeout: 60_000 }, async () => {
  const sid = chat(16);
  script(sid, [INIT, "prompt", delta("one"), RESULT, "prompt", INIT, delta("two"), RESULT]);
  const c = await chatClient(sid);
  for (const n of ["G1", "G2"]) {
    await c.prompt(n);
    assert.equal((await c.waitFor(isTerminal(`a-${n}`), n)).type, "done");
  }
  assert.deepEqual(await assistantRows(c, sid), [["a-G1", "one", "ok"], ["a-G2", "two", "ok"]]);
  await logged(sid, "warm_spawn");
  assert.equal(bridge.logs.text.split("\n").filter((l) => l.includes("warm_spawn") && l.includes(sid)).length, 1);
  assert.ok(!bridge.logs.text.includes("warm_fallback_oneshot"));
  c.close();
});

/** What the bridge still holds, see fixtures/probe-bridge.mjs. */
async function probe() {
  const lines = () => bridge.logs.text.split("\n").slice(0, -1).filter((l) => l.startsWith("PROBE "));
  const n = lines().length;
  bridge.proc.kill("SIGUSR2");
  for (let i = 0; lines().length === n; i++) { if (i > 400) throw new Error("no answer from the probe"); await sleep(25); }
  return JSON.parse(lines().at(-1).slice(6));
}
async function settled(pred, what) {
  let last;
  for (let i = 0; i < 60; i++) { last = await probe(); if (pred(last)) return; await sleep(100); }
  assert.fail(`${what}: ${JSON.stringify(last)}`);
}

// Every way claude's own turn can end, times what the chat is doing:
//   direct  it is the running answer
//   held    another engine is answering
//   silent  it has not shown anything yet
// each with and without a prompt that waits.
const ENDS = {
  result: { status: "ok" },
  crash: { status: "error" },
  stall: { status: "error" },
  stop: { status: "error" },
  delete: {},
  shutdown: { status: "interrupted" },
};
const PHASES = ["direct", "held", "silent"];

/** Bring a new chat into `phase`, optionally with a prompt waiting. */
async function enter(sid, phase, end, prompt) {
  const init = { ...INIT, session_id: sid };
  const next = [init, "prompt", "replay", delta("next answer"), RESULT];
  script(sid, [init, "prompt", "replay", tasks("b1"), delta("started"), RESULT, at(`${sid}-own`), tasks(), init, tasks("x"), tasks(),
    ...(phase === "silent" ? [] : [delta("half a report")]), at(`${sid}-end`),
    ...(end === "crash" ? [{ exit: 1 }] : end === "result" ? [QUEUED_RESULT, "prompt", init, "replay", delta("next answer"), RESULT] : []), at("never")]);
  script(`${sid}-2`, [...next, at("never")]);
  const c = await chatClient(sid), n = Number(sid.slice(-6)); // message ids are unique across chats
  await c.prompt(`P${n}`);
  await c.waitFor(isTerminal(`a-P${n}`), "the first answer");
  let answer = null;
  if (phase === "held") { await askOther(c, `O${n}`); answer = await ollamaAsked(); }
  go(`${sid}-own`);
  if (phase === "direct") await c.waitFor((f) => f.type === "chunk" && f.text === "half a report", "the own turn");
  else if (phase === "held") await logged(sid, "warm_follow_up_held");
  else await logged(sid, "warm_background", 4);
  if (prompt) {
    await c.send({ type: "prompt", content: "next", userMessageId: `u-Q${n}`, assistantMessageId: `a-Q${n}`, engine: "claude" });
    await c.waitFor((f) => f.type === "queued" && f.assistantMessageId === `a-Q${n}`, "the prompt to wait");
  }
  return { sid, n, c, phase, end, prompt, answer };
}

/** The rows of the chat: the own turn, and the prompt that waited. */
async function checkRows(x, promptStatus) {
  const rows = await assistantRows(x.c, x.sid);
  const own = rows.filter((r) => !/^a-[POQ]/.test(r[0])).map((r) => r.slice(1));
  assert.deepEqual(own, x.phase === "silent" ? [] : [["half a report", ENDS[x.end].status]]);
  if (x.prompt) assert.deepEqual(rows.find((r) => r[0] === `a-Q${x.n}`).slice(1), [promptStatus === "ok" ? "next answer" : "", promptStatus]);
}

const tableEnv = (env = {}) => ({ FAKE_CLAUDE_SCRIPT: dir, OLLAMA_HOST: ollamaUrl, CONDUIT_WARM_MAX: "32", CONDUIT_MAX_TURN_MS: "3000000", ...env });
let chatNo = 100;
for (const ends of [["result", "crash", "stop", "delete"], ["stall"]]) {
  test(`table: start the bridge for ${ends}`, { skip: !POSIX, timeout: 60_000 }, async () => {
    await stopBridge();
    bridge = await startBridge({ warm: true, env: tableEnv(ends[0] === "stall" ? { CONDUIT_TURN_STALL_MS: "2500" } : {}) });
    await logged("", "warm_replay_support", 1, "true");
  });
  for (const end of ends) for (const phase of PHASES) for (const prompt of [false, true]) {
    test(`own turn ${phase}, ${prompt ? "a prompt waits" : "no prompt"}, ended by ${end}: nothing stays behind`, { skip: !POSIX, timeout: 60_000 }, async () => {
      const sid = chat(++chatNo).slice(0, 24) + String(chatNo).padStart(12, "0");
      const before = (await probe()).timers.length;
      const x = await enter(sid, phase, end, prompt);
      const { c } = x;
      if (end === "delete") {
        assert.equal((await c.call("DELETE", `/api/sessions/${sid}`)).body.ok, true);
        await settled((p) => !p.chats[sid] && !p.procs[sid] && p.timers.length <= before, "the deleted chat is gone from memory");
        assert.ok(!bridge.logs.text.split("\n").some((l) => l.includes(sid) && (l.includes("queue_flush_start") || l.includes("warm_fallback"))), "nothing starts for it");
        c.close();
        return;
      }
      if (end === "stop") await c.send({ type: "stop", scope: "background" });
      else go(`${sid}-end`);
      if (phase === "held") {
        await logged(sid, "claude_done", 2);
        assert.equal(c.frames.filter((f) => f.type === "resumed").length, 0, "still held");
        x.answer();
        const own = await c.waitFor((f) => f.type === "resumed", "the held turn");
        assert.deepEqual([own.done, own.content], [true, "half a report"]);
        await c.waitFor(isTerminal(own.assistantMessageId), "its end");
      }
      // Stop on the running answer also drops what waits behind it, as always.
      const dropped = end === "stop" && phase === "direct";
      if (prompt && !dropped) assert.equal((await c.waitFor(isTerminal(`a-Q${x.n}`), "the prompt that waited")).type, "done");
      if (phase === "direct") {
        const own = c.frames.find((f) => f.type === "resumed").assistantMessageId;
        assert.equal((await c.waitFor(isTerminal(own), "the own turn's end")).type, end === "result" ? "done" : "error");
      }
      await settled((p) => p.timers.length <= before && !p.procs[sid] && p.chats[sid].every((r) => !r.live && !r.held && !r.queue), "timers, processes and the chat are free");
      await checkRows(x, dropped ? "not_started" : "ok");
      c.close();
    });
  }
}

for (const end of ["stall", "crash"]) {
  test(`a prompt claude had not taken yet when its own turn ended by ${end} is run once more, and both end`, { skip: !POSIX, timeout: 60_000 }, async () => {
    const n = ++chatNo, sid = chat(10).slice(0, 24) + String(n).padStart(12, "0"), init = { ...INIT, session_id: sid };
    script(sid, [init, "prompt", "replay", tasks("b1"), delta("started"), RESULT, "prompt", tasks(), init,
      { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null }, delta("half a report"), end === "crash" ? { exit: 1 } : at("never")]);
    script(`${sid}-2`, [init, { type: "assistant", message: { content: [{ type: "text", text: "the answer" }] } }, RESULT, { exit: 0 }]); // the one-shot run
    const c = await chatClient(sid);
    await c.prompt(`P${n}`);
    await c.waitFor(isTerminal(`a-P${n}`), "the first answer");
    await c.prompt(`Q${n}`);
    assert.equal((await c.waitFor(isTerminal(`a-Q${n}`), "the prompt")).type, "done");
    const own = await c.waitFor((f) => f.type === "resumed", "claude's own turn");
    assert.deepEqual([own.content, own.done, own.turnStatus], ["half a report", true, "error"]);
    assert.deepEqual((await assistantRows(c, sid)).map((r) => r.slice(1)).sort(), [["half a report", "error"], ["started", "ok"], ["the answer", "ok"]]);
    await settled((p) => !p.procs[sid] && p.chats[sid].every((r) => !r.live && !r.held && !r.queue), "the chat is free");
    assert.equal(bridge.logs.text.split("\n").filter((l) => l.includes("warm_fallback_oneshot") && l.includes(sid)).length, 1);
    c.close();
  });
}

// A result that still arrives after a stop was sent to the process does not turn
// the stopped turn into a finished answer. Which turn of the process it is:
//   answer      the prompt's
//   own         claude's own, the running answer
//   held        claude's own, behind another engine
//   heldPrompt  claude's own, behind a prompt the same claude has not taken yet
const LATE = {
  "a user stop": { phases: ["answer", "own", "heldPrompt"], message: /^Stopped\. /, kind: "stopped", stop: (c) => c.send({ type: "stop" }) },
  "a background stop": { phases: ["answer", "own", "held", "heldPrompt"], message: /^Stopped\. /, kind: "stopped", stop: (c) => c.send({ type: "stop", scope: "background" }) },
  "the emergency stop": { phases: ["answer", "own", "held", "heldPrompt"], message: /emergency stop/, kind: "emergency", stop: (c) => c.call("POST", "/api/emergency-stop") },
};
for (const [name, how] of Object.entries(LATE)) for (const phase of how.phases) {
  test(`a late success after ${name} does not finish the stopped turn: ${phase}`, { skip: !POSIX, timeout: 60_000 }, async (t) => {
    if (!bridge) { bridge = await startBridge({ warm: true, env: tableEnv() }); await logged("", "warm_replay_support", 1, "true"); }
    const n = ++chatNo, sid = chat(10).slice(0, 24) + String(n).padStart(12, "0"), init = { ...INIT, session_id: sid };
    const late = { onTerm: [delta(" and more"), phase === "answer" ? RESULT : QUEUED_RESULT] };
    script(sid, phase === "answer" ? [init, "prompt", "replay", late, delta("half a report"), at("never")]
      : [init, "prompt", "replay", tasks("b1"), delta("started"), RESULT, late, ...(phase === "heldPrompt" ? ["prompt"] : [at(`${sid}-own`)]), tasks(), init,
        { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null }, delta("half a report"), at("never")]);
    // Nothing may be run again; if something is, it shows as an answer.
    script(`${sid}-2`, [init, "prompt", "replay", delta("ran again"), RESULT, at("never")]);
    const c = await chatClient(sid);
    await c.prompt(`P${n}`);
    if (phase !== "answer") await c.waitFor(isTerminal(`a-P${n}`), "the first answer");
    let answerOther;
    if (phase === "held") { await askOther(c, `O${n}`); answerOther = await ollamaAsked(); }
    if (phase === "heldPrompt") await c.prompt(`Q${n}`);
    if (phase === "own" || phase === "held") go(`${sid}-own`);
    if (phase.startsWith("held")) await logged(sid, "warm_follow_up_held");
    else await c.waitFor((f) => f.type === "chunk" && f.text === "half a report", "its text");

    t.after(async () => { if (name.includes("emergency")) await c.call("POST", "/api/emergency-release"); await c.close(); });
    await how.stop(c);
    await logged(sid, "warm_exit");
    if (phase === "held") { answerOther(); await c.waitFor(isTerminal(`a-O${n}`), "the other answer"); }
    if (phase !== "answer") await c.waitFor((f) => f.type === "resumed", "claude's own turn");
    const aid = phase === "answer" ? `a-P${n}` : c.frames.find((f) => f.type === "resumed").assistantMessageId;
    const end = await c.waitFor(isTerminal(aid), "its end");
    assert.equal(end.type, "error", "reported as finished");
    assert.match(end.message, how.message);
    const rows = await assistantRows(c, sid);
    assert.deepEqual(rows.find((r) => r[0] === aid), [aid, "half a report and more", "error"]);
    if (phase === "heldPrompt") assert.deepEqual(rows.find((r) => r[0] === `a-Q${n}`), [`a-Q${n}`, "", "error"]);
    const db = new DatabaseSync(join(dir, "db", "db.sqlite"), { readOnly: true });
    try { assert.equal(db.prepare("SELECT end_kind FROM messages WHERE id = ?").get(aid).end_kind, how.kind); } finally { db.close(); }
    assert.ok(!rows.some((r) => r[1].includes("ran again")) && !bridge.logs.text.split("\n").some((l) => l.includes(sid) && l.includes("warm_fallback")), "nothing runs again");
  });
}

test("own turns in every phase, ended by the end of the bridge: kept as interrupted, prompts as not started", { skip: !POSIX, timeout: 60_000 }, async () => {
  await stopBridge();
  bridge = await startBridge({ warm: true, env: tableEnv() });
  await logged("", "warm_replay_support", 1, "true");
  const open = [];
  for (const phase of PHASES) for (const prompt of [false, true]) {
    open.push(await enter(chat(10).slice(0, 24) + String(++chatNo).padStart(12, "0"), phase, "shutdown", prompt));
  }
  const { logs } = bridge;
  await stopBridge();
  assert.ok(!logs.text.includes("queue_flush_start"), "nothing starts while it goes down");
  bridge = await startBridge({ warm: true, env: tableEnv() });
  for (const x of open) {
    x.c = await chatClient(x.sid);
    await checkRows(x, "not_started");
    x.c.close();
  }
});

test("with CONDUIT_ORPHAN_GRACE_MS an own turn that was held while the app left is covered by the limit too", { skip: !POSIX, timeout: 150_000 }, async () => {
  const GRACE = 60_000;
  const sid = chat(98);
  await stopBridge();
  bridge = await startBridge({ warm: true, env: tableEnv({ CONDUIT_ORPHAN_GRACE_MS: String(GRACE) }) });
  await logged("", "warm_replay_support", 1, "true");
  script(sid, [...STARTS_TASK, at("Z1"), tasks(), INIT, delta("half a report"), at("never")]);
  const c = await chatClient(sid);
  await c.prompt("Z1");
  await c.waitFor(isTerminal("a-Z1"), "Z1 terminal");
  await askOther(c, "Z2");
  const answer = await ollamaAsked();
  go("Z1");
  await logged(sid, "warm_follow_up_held");
  await c.close();
  // The other answer ends, by the limit or by itself, after the grace period.
  await sleep(GRACE + 3_000);
  answer();
  await logged(sid, "warm_kill");
  const back = await chatClient(sid);
  const row = (await assistantRows(back, sid)).find((r) => r[1].startsWith("half a report"));
  assert.equal(row[2], "error", "the held turn escaped the limit");
  back.close();
});
