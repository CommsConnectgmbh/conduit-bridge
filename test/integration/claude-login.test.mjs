// Claude sign-in watch and phone sign-in (bridge 3.7.0) against the real
// bridge with a stand-in CLI. What must hold:
//   - a warm turn that takes the prompt and then never talks to the model is
//     ended after CONDUIT_TURN_FIRST_REPLY_MS with a clear error, and the owner
//     is told once through alerts.deliver;
//   - an expired stored login is reported in /api/status and alerted once;
//   - signing in again from the phone: the link comes back, the code goes to
//     the waiting CLI, and afterwards the login reads as fine;
//   - the stored-login commands never see the bridge's own token.
// POSIX only: the stand-in CLI is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

const POSIX = process.platform !== "win32";
const HOST = "login.tunnel.example";
const SID_A = "abcdabcd-aaaa-4222-8333-444455556666";
const SID_B = "abcdabcd-bbbb-4222-8333-444455556666";
const EMAIL = "owner@example.com";

let dir, fakeLog, journalDir, bridge = null, bridgeKey, device, pairPort, port, statusFile, alertsFile;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRuns() {
  if (!existsSync(fakeLog)) return [];
  return readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const runsOf = (tag) => fakeRuns().filter((r) => r.tag === tag);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function killFakes() {
  for (const r of fakeRuns()) { try { process.kill(r.pid, "SIGKILL"); } catch { /* gone */ } }
}

async function startBridge({ warm, env = {} }) {
  const logs = { text: "" };
  const proc = spawn(process.execPath, [fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: join(dir, "home"), BRIDGE_PORT: String(port), PAIR_PORT: String(pairPort),
      PAIR_PUBLIC_HOST: HOST, PAIR_OWNER_EMAIL: EMAIL, DB_DIR: join(dir, "db"), LOG_DIR: join(dir, "logs"),
      PASTE_DIR: join(dir, "paste"), CLAUDE_CWD: join(dir, "home"), CLAUDE_BIN: join(dir, "fake-claude.mjs"),
      CODEX_BIN: join(dir, "fake-claude.mjs"),
      CONDUIT_SELFUPDATE: "0", CONDUIT_WARM: warm ? "1" : "0", BRIDGE_ALLOWED_HOSTS: `127.0.0.1,localhost,${HOST}`,
      CONDUIT_JOURNAL_DIR: journalDir, CONDUIT_TURN_FIRST_REPLY_MS: "800", FAKE_STATUS_FILE: statusFile, TZ: "Europe/Berlin", ...env,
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

async function client({ pair = null, sid = SID_A } = {}) {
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
  const prompt = (n, scenario, extra = {}) => send({
    type: "prompt", content: `TAG:${n} SCENARIO:${scenario}`, userMessageId: `u-${n}`, assistantMessageId: `a-${n}`, ...extra,
  });
  return { session, call, send, frames, waitFor, prompt, close: () => session.goaway() };
}

const isTerminal = (aid) => (f) => (f.type === "done" || f.type === "error") && f.assistantMessageId === aid;


const OK_UNTIL = "2027-01-01T00:00:00Z";
const setStored = (o) => writeFileSync(statusFile, JSON.stringify(o));
const alerts = () => (existsSync(alertsFile) ? readFileSync(alertsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
async function until(pred, what, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = pred(); if (v) return v; await sleep(50); }
  throw new Error("timed out waiting for " + what);
}

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(), "conduit-login-"));
  mkdirSync(join(dir, "home"), { recursive: true });
  mkdirSync(join(dir, "db"), { recursive: true, mode: 0o700 });
  journalDir = join(dir, "journal");
  fakeLog = join(dir, "fake-runs.jsonl");
  statusFile = join(dir, "stored-status.json");
  alertsFile = join(dir, "alerts.jsonl");
  setStored({ loggedIn: true, authMethod: "claude.ai", loginExpiresAt: OK_UNTIL });
  const fake = join(dir, "fake-claude.mjs");
  writeFileSync(fake, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const LOG = ${JSON.stringify(fakeLog)};
// The connector profile (3.9.0) gets only an allowlisted environment: its
// sign-in state lives in that profile's folder, like the real CLI's would.
const STATUS = process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR + "/fake-status.json" : process.env.FAKE_STATUS_FILE;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
if (process.argv.includes("--help")) process.exit(0);
if (process.argv[2] === "auth") {
  appendFileSync(LOG, JSON.stringify({ pid: process.pid, ppid: process.ppid, auth: process.argv[3], cfg: process.env.CLAUDE_CONFIG_DIR || null, token: !!process.env.CLAUDE_CODE_OAUTH_TOKEN, browser: process.env.BROWSER || null }) + "\\n");
  if (process.argv[3] === "status") {
    // The bridge's own sign-in: its token. Without it: the stored login.
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN) out({ loggedIn: true, authMethod: "oauth_token", loginExpiresAt: null });
    else { let t = '{"loggedIn":false,"authMethod":"none"}'; try { t = readFileSync(STATUS, "utf8"); } catch {} process.stdout.write(t + "\\n"); }
    process.exit(0);
  }
  if (process.argv[3] === "login") {
    process.stdout.write("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=s1\\nPaste code here if prompted > ");
    createInterface({ input: process.stdin }).once("line", (l) => {
      if (l.trim() !== "good-code#s1") { process.stdout.write("Login failed: That code wasn't accepted.\\n"); process.exit(1); }
      writeFileSync(STATUS, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", loginExpiresAt: "2027-02-01T00:00:00Z" }));
      process.stdout.write("Login successful.\\n"); process.exit(0);
    });
    setInterval(() => {}, 1000);
  }
} else if (process.argv.includes("--allowedTools") && process.argv[process.argv.indexOf("--allowedTools") + 1].startsWith("mcp__claude_ai_")) {
  // A connector run in the connector profile (3.9.0).
  appendFileSync(LOG, JSON.stringify({ pid: process.pid, connector: true, cfg: process.env.CLAUDE_CONFIG_DIR || null, token: !!process.env.CLAUDE_CODE_OAUTH_TOKEN, argv: process.argv.slice(2) }) + "\\n");
  const tool = process.argv[process.argv.indexOf("--allowedTools") + 1];
  let input = ""; process.stdin.on("data", (d) => { input += d; }); process.stdin.on("end", () => {
    const args = JSON.parse(input.split("\\n")[2]);
    // Like the real CLI (2.1.x): unless MCP_CONNECTION_NONBLOCKING is off, the
    // claude.ai connectors load in the background and the first event has none.
    const blocking = /^(0|false)$/i.test(process.env.MCP_CONNECTION_NONBLOCKING || "");
    out({ type: "system", subtype: "init", tools: blocking ? [tool, "mcp__claude_ai_Gmail__send_message"] : [], mcp_servers: blocking ? [{ name: "claude.ai Gmail", status: "connected" }] : [], slash_commands: [], plugins: [], permissionMode: "dontAsk" });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: tool, input: args }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: JSON.stringify({ threads: [{ id: "a" }, { id: "b" }, { id: "c" }] }) }] }] } });
    out({ type: "result", subtype: "success", is_error: false, result: "DONE" });
  });
} else {
  out({ type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" });
  createInterface({ input: process.stdin }).on("line", (raw) => {
    if (!raw.trim()) return;
    const tag = (/TAG:([A-Za-z0-9]+)/.exec(raw) || [])[1] || null;
    const sc = (/SCENARIO:([a-z-]+)/.exec(raw) || [])[1] || "ok";
    appendFileSync(LOG, JSON.stringify({ pid: process.pid, tag, sc }) + "\\n");
    if (sc === "silent") {
      // What the CLI prints before any request, then nothing (25.11.2026).
      out({ type: "system", subtype: "hook_started", hook_name: "UserPromptSubmit" });
      out({ type: "system", subtype: "hook_response", hook_name: "UserPromptSubmit" });
      out({ type: "system", subtype: "status", status: "requesting" });
      return;
    }
    if (sc === "authfail") {
      out({ type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key · Please run /login" });
      return;
    }
    out({ type: "assistant", message: { content: [{ type: "text", text: "answer " + tag }] } });
    out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
  });
  setInterval(() => {}, 1000);
}
`);
  chmodSync(fake, 0o755);
  // The owner's alert channel: a deliver command that records what it got.
  const deliver = join(dir, "alert-deliver.mjs");
  writeFileSync(deliver, `#!${process.execPath}
import { appendFileSync } from "node:fs";
let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => { appendFileSync(${JSON.stringify(alertsFile)}, JSON.stringify(JSON.parse(s)) + "\\n"); });
`);
  chmodSync(deliver, 0o700);
  // A briefing that is never due during the test (not today, early hour).
  const isoToday = ((new Date().getDay() + 6) % 7) + 1;
  const days = [1, 2, 3, 4, 5, 6, 7].filter((d) => d !== isoToday && d !== (isoToday % 7) + 1 && d !== ((isoToday + 5) % 7) + 1);
  const cfg = join(dir, "db", "automations.json");
  writeFileSync(cfg, JSON.stringify({ version: 1, owner: EMAIL, tz: "Europe/Berlin",
    automations: [{ id: "briefing", title: "Briefing", schedule: { time: "03:00", days }, prompt: "x", windowHours: 1 }],
    alerts: { deliver: [deliver] } }));
  chmodSync(cfg, 0o600);
  port = await freePort(); pairPort = await freePort();
});

after(async () => {
  if (!dir) return;
  await stopBridge("SIGTERM");
  killFakes();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("sign-in watch: no-reply turn, expired login, phone sign-in", { skip: !POSIX, timeout: 120_000 }, async () => {
  bridge = await startBridge({ warm: true, env: { CLAUDE_CODE_OAUTH_TOKEN: "bridge-token" } });
  const j = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`, { method: "POST" })).json();
  const p = JSON.parse(Buffer.from(new URL(j.url).hash.slice(1), "base64url").toString());
  bridgeKey = Uint8Array.from(Buffer.from(p.k, "base64url"));
  device = await generateKeyPair();
  const a = await client({ sid: SID_A, pair: { codeId: Uint8Array.from(Buffer.from(p.i, "base64url")), psk: Uint8Array.from(Buffer.from(p.p, "base64url")) } });

  // Boot check (after ~5 s): the stored login is fine, nothing is told.
  await until(() => bridge.logs.text.includes('"claude_login_checked"'), "boot check", 15_000);
  let st = await a.call("GET", "/api/status");
  assert.equal(st.body.features.claudeLogin, 1);
  assert.equal(st.body.claudeLogin.state, "ok");
  assert.equal(st.body.claudeLogin.ownToken, true);
  assert.equal(alerts().length, 0);

  // 1. A turn that takes the prompt and never talks to the model.
  await a.prompt("S1", "silent");
  const err = await a.waitFor(isTerminal("a-S1"), "S1 end", 10_000);
  assert.equal(err.type, "error");
  assert.match(err.message, /did not start to answer within 1s/);
  assert.ok(bridge.logs.text.includes('"warm_no_reply"'));
  const told = await until(() => alerts().find((x) => x.kind === "alert" && /did not answer/.test(x.title)), "no-reply alert");
  assert.match(told.summary, /confirmation window/);
  // The next answer clears the problem.
  await a.prompt("S2", "ok");
  const ok = await a.waitFor(isTerminal("a-S2"), "S2 end");
  assert.equal(ok.type, "done");
  st = await a.call("GET", "/api/claude-login");
  assert.equal(st.body.lastTurnProblem, null);

  // 2. The stored login expires: reported and told once.
  setStored({ loggedIn: true, authMethod: "claude.ai", loginExpiresAt: "2026-01-01T00:00:00Z" });
  st = await a.call("POST", "/api/claude-login/check");
  assert.equal(st.body.state, "expired");
  await until(() => alerts().find((x) => /expired/.test(x.title)), "expired alert");
  await a.call("POST", "/api/claude-login/check");
  await sleep(300);
  assert.equal(alerts().filter((x) => /expired/.test(x.title)).length, 1, "told once");

  // 3. Sign in again from the phone.
  const s1 = await a.call("POST", "/api/claude-login/start");
  assert.equal(s1.body.ok, true);
  assert.match(s1.body.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
  const bad = await a.call("POST", "/api/claude-login/code", { id: s1.body.id, code: "has spaces" });
  assert.equal(bad.body.error, "bad_code");
  const s2 = await a.call("POST", "/api/claude-login/start");
  assert.equal(s2.body.id, s1.body.id, "still the same attempt");
  const done = await a.call("POST", "/api/claude-login/code", { id: s1.body.id, code: "good-code#s1" });
  assert.equal(done.body.ok, true, JSON.stringify(done.body));
  assert.equal(done.body.state, "ok");
  assert.equal(done.body.login, null);

  // The stored-login commands never got the bridge's token and never a browser.
  const authRuns = fakeRuns().filter((r) => r.auth);
  assert.ok(authRuns.some((r) => r.auth === "login"));
  for (const r of authRuns.filter((x) => x.auth === "login" || x.browser === "/usr/bin/true")) assert.equal(r.token, false, JSON.stringify(r));
  assert.ok(!bridge.logs.text.includes("good-code"), "the code is never logged");
  a.close();
});

test("owner boundary: only the account in PAIR_OWNER_EMAIL, and nothing without it", { skip: !POSIX, timeout: 120_000 }, async () => {
  // Same database and the device paired above (account owner@example.com).
  const checkDenied = async (what) => {
    const c = await client({ sid: SID_A });
    const st = await c.call("GET", "/api/status");
    assert.equal(st.body.claudeLogin, null, what + ": no sign-in state in the status");
    assert.equal(st.body.features.claudeLogin, undefined, what + ": feature not announced");
    for (const [m, p, body] of [["GET", "/api/claude-login"], ["POST", "/api/claude-login/check"], ["POST", "/api/claude-login/start"],
      ["POST", "/api/claude-login/code", { id: "x", code: "good-code#s1" }], ["POST", "/api/claude-login/cancel"]]) {
      const r = await c.call(m, p, body);
      assert.equal(r.head.status, 404, `${what}: ${m} ${p} -> ${r.head.status}`);
      assert.equal(r.body.ok, false);
    }
    c.close();
  };
  const loginRunsBefore = fakeRuns().filter((r) => r.auth === "login").length;

  // 1. Another account is the owner: this device's account is refused.
  await stopBridge("SIGTERM");
  bridge = await startBridge({ warm: true, env: { CLAUDE_CODE_OAUTH_TOKEN: "bridge-token", PAIR_OWNER_EMAIL: "someone-else@example.com" } });
  await checkDenied("other owner");

  // 2. No owner configured: the feature is off altogether (no fallback).
  await stopBridge("SIGTERM");
  bridge = await startBridge({ warm: true, env: { CLAUDE_CODE_OAUTH_TOKEN: "bridge-token", PAIR_OWNER_EMAIL: "" } });
  assert.ok(bridge.logs.text.includes('"claude_login_off"'));
  await checkDenied("no owner");
  await sleep(6000); // past the boot check delay: no check runs either
  assert.ok(!bridge.logs.text.includes('"claude_login_checked"'), "no sign-in check without an owner");

  // Not one sign-in was started by any refused call.
  assert.equal(fakeRuns().filter((r) => r.auth === "login").length, loginRunsBefore);
});

// To-dos (3.8.0) need no setup at all: no owner, no automations.json entry for
// the account. Runs after the boundary test, on the bridge without an owner.
test("to-dos: any paired account, through the E2E session, kept across a restart", { skip: !POSIX, timeout: 60_000 }, async () => {
  if (!bridge) bridge = await startBridge({ warm: false, env: { PAIR_OWNER_EMAIL: "" } });
  let c = await client({ sid: SID_A });
  const st = await c.call("GET", "/api/status");
  assert.equal(st.body.features.todos, 1);
  const empty = await c.call("GET", "/api/todos");
  assert.deepEqual(empty.body.todos, []);
  const a = await c.call("POST", "/api/todos", { text: "Call the tax office", clientId: "c_0000000001" });
  assert.equal(a.head.status, 200);
  const again = await c.call("POST", "/api/todos", { text: "Call the tax office", clientId: "c_0000000001" });
  assert.equal(again.body.todo.id, a.body.todo.id, "a retried add is one to-do");
  assert.equal((await c.call("POST", "/api/todos", { text: "  " })).head.status, 400);
  const b = await c.call("POST", "/api/todos", { text: "Book the train" });
  const tick = await c.call("POST", `/api/todos/${a.body.todo.id}`, { done: true });
  assert.equal(tick.body.todo.done, true);
  assert.equal((await c.call("POST", `/api/todos/${b.body.todo.id}/delete`)).head.status, 200);
  assert.equal((await c.call("POST", "/api/todos/t_00000000-0000-4000-8000-000000000000", { done: true })).head.status, 404);
  assert.equal((await c.call("POST", "/api/todos/nope")).head.status, 404);
  c.close();

  await stopBridge("SIGTERM");
  bridge = await startBridge({ warm: false, env: { PAIR_OWNER_EMAIL: "" } });
  c = await client({ sid: SID_A });
  const l = await c.call("GET", "/api/todos");
  assert.deepEqual(l.body.todos.map((t) => [t.text, t.done]), [["Call the tax office", true]]);
  assert.ok(l.body.version >= 3);
  c.close();
});

// Connections (3.9.0): owner only; the calendar link never comes back; the
// briefing settings are saved; a file briefing stays in charge.
test("connections: owner only, the calendar link stays on the bridge, settings saved, file briefing wins", { skip: !POSIX, timeout: 90_000 }, async () => {
  // Without an owner (the bridge left by the tests above): not there at all.
  if (!bridge) bridge = await startBridge({ warm: false, env: { PAIR_OWNER_EMAIL: "" } });
  let c = await client({ sid: SID_A });
  let st = await c.call("GET", "/api/status");
  assert.equal(st.body.features.connections, undefined);
  for (const [m, p, b] of [["GET", "/api/connections"], ["POST", "/api/connections", { kind: "github" }], ["GET", "/api/connector-login"], ["POST", "/api/connector-login/start"]]) {
    assert.equal((await c.call(m, p, b)).head.status, 404, `${m} ${p} without owner`);
  }
  c.close();

  await stopBridge("SIGTERM");
  bridge = await startBridge({ warm: false });
  c = await client({ sid: SID_A });
  st = await c.call("GET", "/api/status");
  assert.equal(st.body.features.connections, 1);
  const add = await c.call("POST", "/api/connections", { kind: "ics", title: "Family", link: "webcal://cal.example.com/private/SECRETKEY123.ics" });
  assert.equal(add.head.status, 200);
  assert.equal(add.body.connection.hint, "cal.example.com");
  assert.equal((await c.call("POST", "/api/connections", { kind: "ics", link: "http://10.0.0.1/x.ics" })).head.status, 400);
  assert.equal((await c.call("POST", "/api/connections", { kind: "exec", link: "/bin/sh" })).head.status, 400);
  const list = await c.call("GET", "/api/connections");
  assert.ok(!JSON.stringify(list.body).includes("SECRETKEY123"), "the link never goes back");
  assert.ok(!bridge.logs.text.includes("SECRETKEY123"), "nor into the log");
  assert.deepEqual(list.body.connections.map((x) => x.kind), ["ics"]);
  assert.ok(list.body.kinds.some((k) => k.kind === "gmail" && k.viaClaude), "connectors are on by default (3.9.5)");
  // The test's automations.json defines alerts only... it is the file's briefing that counts.
  const sb = await c.call("POST", "/api/connections/briefing", { enabled: true, time: "06:45", days: [1, 2, 3, 4, 5], prompt: "Kurz." });
  assert.equal(sb.head.status, 200);
  assert.equal((await c.call("POST", "/api/connections/briefing", { enabled: true, time: "25:00", days: [1], prompt: "x" })).head.status, 400);
  const after = await c.call("GET", "/api/connections");
  assert.deepEqual(after.body.briefing.settings, { enabled: true, time: "06:45", days: [1, 2, 3, 4, 5], prompt: "Kurz." });
  assert.equal(after.body.briefing.source, "file", "an automations.json keeps its briefing; the app's settings wait");
  // Removing works and is final.
  const id = add.body.connection.id;
  assert.equal((await c.call("POST", `/api/connections/${id}/delete`)).head.status, 200);
  assert.equal((await c.call("POST", `/api/connections/${id}/check`)).head.status, 404);
  c.close();
});

// The connector profile end to end through the server (3.9.0): signed out at
// first, sign-in from the phone into the profile's own folder, then a Gmail
// read through it, without the bridge's token.
test("connector profile: sign in from the phone, then Gmail is read through it", { skip: !POSIX, timeout: 90_000 }, async () => {
  await stopBridge("SIGTERM");
  // Switched off with CONDUIT_CONNECTORS=0 the connectors are not there at all.
  bridge = await startBridge({ warm: false, env: { CLAUDE_CODE_OAUTH_TOKEN: "bridge-token", CONDUIT_CONNECTORS: "0" } });
  let c = await client({ sid: SID_A });
  assert.equal((await c.call("POST", "/api/connections", { kind: "gmail" })).head.status, 400);
  assert.equal((await c.call("GET", "/api/connector-login")).head.status, 404);
  assert.ok(!(await c.call("GET", "/api/connections")).body.kinds.some((k) => k.viaClaude));
  // Nor is the connector profile ever started, not even for a sign-in check (3.9.3).
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(fakeRuns().filter((r) => r.ppid === bridge.proc.pid && (r.cfg || "").endsWith("connector-profile")), [], "no run in the connector profile while the switch is off");
  c.close();
  await stopBridge("SIGTERM");
  // By default (3.9.5) they are on.
  bridge = await startBridge({ warm: false, env: { CLAUDE_CODE_OAUTH_TOKEN: "bridge-token" } });
  c = await client({ sid: SID_A });
  const add = await c.call("POST", "/api/connections", { kind: "gmail" });
  assert.equal(add.head.status, 200);
  const id = add.body.connection.id;
  // Not signed in yet: the read says so and starts no connector run.
  let chk = await c.call("POST", `/api/connections/${id}/check`);
  assert.equal(chk.body.result.status, "error");
  assert.match(chk.body.connection.last.error, /sign-in for connectors needed/);
  assert.equal(fakeRuns().filter((r) => r.connector).length, 0);
  // Sign in from the phone into the connector profile.
  let st = await c.call("POST", "/api/connector-login/check");
  assert.equal(st.body.state, "signed_out");
  const s1 = await c.call("POST", "/api/connector-login/start");
  assert.equal(s1.body.ok, true);
  assert.match(s1.body.url, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
  const done = await c.call("POST", "/api/connector-login/code", { id: s1.body.id, code: "good-code#s1" });
  assert.equal(done.body.ok, true, JSON.stringify(done.body));
  st = await c.call("GET", "/api/connector-login");
  assert.equal(st.body.state, "ok");
  // The computer's own sign-in is untouched by it.
  const own = await c.call("GET", "/api/claude-login");
  assert.equal(own.body.ownToken, true);
  // Now the read goes through the profile.
  chk = await c.call("POST", `/api/connections/${id}/check`);
  assert.deepEqual(chk.body.result, { status: "ok", count: 3 });
  const run = fakeRuns().filter((r) => r.connector).at(-1);
  assert.ok(run.cfg && run.cfg.endsWith("connector-profile"), "in the connector profile");
  assert.equal(run.token, false, "never with the bridge's token");
  const login = fakeRuns().filter((r) => r.auth === "login").at(-1);
  assert.equal(login.token, false);
  c.close();
});
