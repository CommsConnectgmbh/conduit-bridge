// A turn claude starts by itself after background work, against the real
// bridge with a stand-in claude (events as recorded from claude 2.1.354):
//   - it reaches an open chat as a running answer, is stored, and the prompt
//     sent meanwhile queues behind it instead of ending up inside it;
//   - Stop ends it like any other turn, and nothing is run a second time.
// POSIX only: the stand-in CLI is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

const POSIX = process.platform !== "win32";
const HOST = "followup.tunnel.example";
const SID = "abcdabcd-1111-4222-8333-444455557777";
const EMAIL = "owner@example.com";
const FAKE = fileURLToPath(new URL("../fixtures/fake-claude-background.mjs", import.meta.url));

let dir, bridge = null, bridgeKey, device, pairPort, port;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startBridge({ warm, env = {} }) {
  const logs = { text: "" };
  const proc = spawn(process.execPath, [fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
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

const isTerminal = (aid) => (f) => (f.type === "done" || f.type === "error") && f.assistantMessageId === aid;

const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const delta = (t) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { text: t } }, parent_tool_use_id: null });
const RESULT = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
const QUEUED_RESULT = { ...RESULT, origin: { kind: "task-notification", producer: "session-task" } };
const tasks = (...ids) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, run_id: `run-${id}`, task_type: "local_bash" })) });
const go = (name) => writeFileSync(join(dir, name), "");

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(), "conduit-followup-"));
  mkdirSync(join(dir, "home"), { recursive: true });
  const at = (name) => ({ waitFile: join(dir, name) });
  writeFileSync(join(dir, "script.json"), JSON.stringify([
    INIT, "prompt", "replay", tasks("b1"), delta("started"), RESULT,
    at("task1-ends"), tasks(), INIT, delta("task one "), at("turn1-ends"), delta("finished"), QUEUED_RESULT,
    "prompt", INIT, "replay", tasks("b2"), delta("answer two"), RESULT,
    at("task2-ends"), tasks(), INIT, delta("partial"), at("never"),
  ]));
  port = await freePort(); pairPort = await freePort();
});

after(async () => {
  if (!dir) return;
  await stopBridge("SIGTERM");
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("a turn claude starts after background work is shown, stored, queued behind and stoppable", { skip: !POSIX, timeout: 120_000 }, async () => {
  bridge = await startBridge({ warm: true, env: { FAKE_CLAUDE_SCRIPT: join(dir, "script.json") } });
  const j = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`, { method: "POST" })).json();
  const p = JSON.parse(Buffer.from(new URL(j.url).hash.slice(1), "base64url").toString());
  bridgeKey = Uint8Array.from(Buffer.from(p.k, "base64url"));
  device = await generateKeyPair();
  const c = await client({ pair: { codeId: Uint8Array.from(Buffer.from(p.i, "base64url")), psk: Uint8Array.from(Buffer.from(p.p, "base64url")) } });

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
  assert.equal((bridge.logs.text.match(/spawn_claude/g) || []).length, 2, "one start per prompt, none for claude's own turns");
  c.close();
});
