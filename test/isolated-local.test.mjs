// The local engine: text goes to the loopback service only, only after that
// service described the model as one that runs here, and only a complete,
// confirmed answer is kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { contextFor, isLocalModelName, runIsolatedLocal } from "../src/isolated-local.mjs";
import { followUpEngine } from "../src/schedule-engine.mjs";

const SHOW = { details: { parameter_size: "11.9B" }, capabilities: ["completion"],
  model_info: { "general.architecture": "gemma4", "gemma4.context_length": 131072 } };
const CLOUD_OFF = { cloud: { disabled: true } };
const say = (content) => ({ message: { role: "assistant", content }, done: false });
const END = { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 50, eval_count: 7 };
const SECRET = "SECRET-MAIL-TEXT";

/** lines: objects, raw strings or Uint8Arrays; hang: never ends by itself. */
function service({ show = SHOW, showStatus = 200, status = CLOUD_OFF, statusCode = 200,
  statusRaw, chatStatus = 200, lines = [say("Hallo"), END], hang = false, down = false } = {}) {
  const calls = [];
  const fetchFn = async (url, o) => {
    calls.push({ url, ...o, body: o.body ? JSON.parse(o.body) : undefined });
    if (down) throw new TypeError("fetch failed");
    if (url.endsWith("/api/show")) return new Response(JSON.stringify(show), { status: showStatus });
    if (url.endsWith("/api/status")) return new Response(statusRaw ?? JSON.stringify(status), { status: statusCode });
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(l instanceof Uint8Array ? l : enc.encode(typeof l === "string" ? l : JSON.stringify(l) + "\n"));
        if (!hang) return c.close();
        o.signal.addEventListener("abort", () => c.error(o.signal.reason));
      },
    }), { status: chatStatus });
  };
  return { calls, fetchFn };
}
async function run(opts = {}, extra = {}) {
  const s = service(opts);
  const seen = [], reg = [];
  const r = await runIsolatedLocal({ model: "gemma4:12b", input: SECRET, fetchFn: s.fetchFn, onText: (t) => seen.push(t), register: (h, on) => { reg.push(on); extra.onHandle?.(h, on); }, ...extra.args });
  assert.deepEqual(reg, [true, false], "registered once, released once");
  return { ...r, seen, calls: s.calls };
}
const failed = (r, cls, problem) => {
  assert.equal(r.ok, false); assert.equal(r.errorClass, cls); assert.deepEqual(r.problems, [problem]);
  assert.equal(r.text, ""); assert.equal(r.usage, null); assert.deepEqual(r.seen, []);
};
const sent = (r) => JSON.stringify(r.calls).includes(SECRET);

test("a good run: fixed loopback address whatever the environment says, no tools, nothing cut", async () => {
  const before = process.env.OLLAMA_HOST;
  process.env.OLLAMA_HOST = "http://example.com:1";
  try {
    const r = await run();
    assert.equal(r.ok, true); assert.equal(r.text, "Hallo"); assert.deepEqual(r.seen, ["Hallo"]);
    assert.deepEqual(r.usage, { in: 50, out: 7 });
    assert.deepEqual(r.calls.map((c) => [c.method, c.url]), [
      ["POST", "http://127.0.0.1:11434/api/show"],
      ["GET", "http://127.0.0.1:11434/api/status"],
      ["POST", "http://127.0.0.1:11434/api/chat"],
    ]);
    assert.ok(r.calls.every((c) => c.redirect === "error"));
    assert.ok(!JSON.stringify(r.calls[0]).includes(SECRET), "the check carries no text");
    assert.equal(r.calls[1].body, undefined);
    const b = r.calls[2].body;
    assert.deepEqual([b.stream, b.think, b.truncate, b.shift, "tools" in b], [true, false, false, false, false]);
    assert.deepEqual(b.messages, [{ role: "user", content: SECRET }]);
  } finally { if (before === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = before; }
});

test("no prompt is sent unless /api/status explicitly reports cloud.disabled true", async () => {
  for (const opts of [{ statusCode: 404 }, { statusCode: 302 }, { statusRaw: "invalid" }, { status: null },
    { status: {} }, { status: { cloud: { disabled: false } } }, { status: { cloud: { disabled: "true" } } }]) {
    const r = await run(opts);
    failed(r, "local_unavailable", "cloud_not_disabled");
    assert.equal(sent(r), false);
  }
});

test("model context is required and must cover the requested num_ctx", async () => {
  const withInfo = (model_info) => ({ show: { ...SHOW, model_info } });
  for (const info of [null, {}, { "gemma4.context_length": 32768 },
    { "general.architecture": "gemma4", "other.context_length": 32768 },
    { "general.architecture": "gemma4", "gemma4.context_length": "32768" }]) {
    const r = await run(withInfo(info));
    failed(r, "local_unavailable", "context_unknown");
    assert.equal(sent(r), false);
  }
  const limit = (n) => withInfo({ "general.architecture": "gemma4", "gemma4.context_length": n });
  const small = await run(limit(16383));
  failed(small, "local_unavailable", "context_too_small");
  assert.equal(sent(small), false);
  assert.equal((await run(limit(16384))).ok, true);
  const tokenRich = await run(limit(16384), { args: { input: "🧪".repeat(3000) } });
  failed(tokenRich, "local_unavailable", "context_too_small");
  assert.equal(tokenRich.calls.length, 1, "the prompt's UTF-8 bytes must determine the requested window");
});

test("no text leaves unless the service says the model runs here", async () => {
  for (const show of [{ ...SHOW, remote_model: "x" }, { ...SHOW, remote_host: "https://ollama.com" }, { ...SHOW, details: {} }, { ...SHOW, capabilities: ["embedding"] }, {}, null]) {
    const r = await run({ show });
    failed(r, "local_unavailable", "not_local"); assert.equal(sent(r), false);
  }
  for (const o of [{ showStatus: 404 }, { down: true }]) { const r = await run(o); failed(r, "local_unavailable", "unreachable"); assert.equal(sent(r), false); }
  const cloud = await run({}, { args: { model: "qwen3:480b-cloud" } });
  failed(cloud, "local_unavailable", "not_local"); assert.equal(cloud.calls.length, 0);
  assert.equal(isLocalModelName("http://evil"), true, "a name is only ever a JSON field, never an address");
});

test("only one complete, confirmed answer counts", async () => {
  const cases = [
    [[say("x"), { ...END, done_reason: "length" }], "answer_too_long"],
    [[say("x"), { ...END, done_reason: undefined }], "not_finished"],
    [[say("x")], "not_finished"],
    [[say("x"), { error: "boom" }], "service_error"],
    [[say("x"), END, say("more")], "output_after_end"],
    [[say("x"), "{oops\n", END], "unreadable_output"],
    [[{ message: { content: "", tool_calls: [{ function: { name: "sh" } }] }, done: false }, END], "tool_call"],
    [[say("  "), END], "empty"],
    [[say("x"), { ...END, prompt_eval_count: undefined }], "no_counts"],
    [[say("x"), { ...END, prompt_eval_count: 16380 }], "context_full"],
  ];
  for (const [lines, problem] of cases) failed(await run({ lines }), "summarize_failed", problem);
});

test("umlauts split across chunks survive; a last line without a newline counts; thinking is dropped", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(say("Grüße")) + "\n");
  const cut = bytes.indexOf(0xc3) + 1;
  const r = await run({ lines: [{ message: { content: "", thinking: "hm" }, done: false }, bytes.slice(0, cut), bytes.slice(cut), JSON.stringify(END)] });
  assert.equal(r.text, "Grüße");
});

test("an answer above the limit fails; too long an input is refused before sending", async () => {
  const r = await run({ lines: [say("abc"), say("def"), END] }, { args: { maxChars: 4 } });
  failed(r, "summarize_failed", "answer_too_long");
  const long = await run({}, { args: { input: "x".repeat(400_000) } });
  failed(long, "summarize_failed", "input_too_long"); assert.equal(long.calls.length, 0);
  assert.equal(contextFor(100), 16384);
  assert.equal(contextFor(28_000), 40960);
});

test("stop and deadline end the request and keep nothing", async () => {
  const s = await run({ lines: [say("half")], hang: true }, { onHandle: (h, on) => { if (on) setTimeout(() => h.stop(), 20); } });
  failed(s, "stopped", "aborted"); assert.equal(s.calls.at(-1).signal.aborted, true);
  failed(await run({ lines: [say("half")], hang: true }, { args: { deadlineMs: 20 } }), "summarize_timeout", "aborted");
  const early = await run({}, { onHandle: (h, on) => { if (on) h.stop(); } });
  failed(early, "stopped", "aborted"); assert.equal(sent(early), false);
});

test("follow-up questions: local once local was involved, Claude only when that is certain", () => {
  const local = { engine: "local", localModel: "new:1b" }, claude = { engine: "claude", localModel: null };
  const L = (model) => ({ engine: "local", model }), C = { engine: "claude" };
  for (const [input, want] of [
    [{}, C], [{ automation: claude }, C], [{ automation: local }, L("new:1b")],
    [{ localUsed: "old:1b", automation: claude }, L("old:1b")], [{ localUsed: "old:1b", rejected: true }, L("old:1b")],
    [{ localUsed: "", remembered: "r:1b" }, L("r:1b")], [{ localUsed: "" }, { engine: null, reason: "model" }],
    [{ remembered: "r:1b" }, L("r:1b")], [{ remembered: "r:1b", rejected: true }, L("r:1b")],
    [{ rejected: true }, { engine: null, reason: "config" }],
  ]) assert.deepEqual(followUpEngine(input), want, JSON.stringify(input));
});

test("a cloud-backed chat response keeps no text", async () => {
  for (const field of ["remote_model", "remote_host"]) {
    failed(await run({ lines: [say("partial"), { ...END, [field]: "remote.example.test" }] }),
      "local_unavailable", "not_local");
  }
});

test("oversized NDJSON lines fail even when the newline arrives in the same chunk", async () => {
  const oversized = JSON.stringify({ ...say("answer"), padding: "x".repeat(4 * 1024 * 1024) });
  failed(await run({ lines: [oversized + "\n", END] }), "summarize_failed", "unreadable_output");
  failed(await run({ lines: [say("answer"), JSON.stringify({ ...END, padding: "x".repeat(4 * 1024 * 1024) })] }),
    "summarize_failed", "unreadable_output");
});

test("only HTTP 200 is accepted; redirects are refused", async () => {
  for (const status of [201, 302]) {
    const show = await run({ showStatus: status });
    failed(show, "local_unavailable", "unreachable");
    assert.equal(sent(show), false);
    failed(await run({ chatStatus: status }), "local_unavailable", "refused");
  }
});

const localModule = new URL("../src/isolated-local.mjs", import.meta.url).href;
async function proxyChild(proxy, script) {
  return promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    timeout: 5000,
    env: { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, HTTPS_PROXY: proxy },
  });
}

test("Node's environment proxy sees no requests from the local engine", async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) return t.skip("Node lacks built-in environment proxy support");
  const requests = [];
  const proxy = createServer((req, res) => { requests.push(req.url); res.writeHead(502).end(); });
  proxy.on("connect", (req, socket) => { requests.push(req.url); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  try {
    await new Promise((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") return t.skip("loopback listen is denied");
    throw error;
  }
  t.after(() => proxy.close());
  const address = `http://127.0.0.1:${proxy.address().port}`;
  await proxyChild(address, `await fetch("http://127.0.0.1:11434/api/show").catch(() => {});`);
  assert.equal(requests.length, 1, "control request reached the proxy");
  requests.length = 0;
  const paths = [];
  const ollama = createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    if (req.url === "/api/show") return res.end(JSON.stringify(SHOW));
    if (req.url === "/api/status") return res.end(JSON.stringify(CLOUD_OFF));
    res.writeHead(307, { location: address + "/redirect" }).end();
  });
  await new Promise((resolve, reject) => {
    ollama.once("error", reject);
    ollama.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => ollama.close());
  const { stdout } = await proxyChild(address, `
    import { Socket } from "node:net";
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (args, ...rest) {
      // Keep production's fixed port while giving this test its own socket.
      if (Array.isArray(args) && Number(args[0].port) === 11434) args[0].port = ${ollama.address().port};
      return connect.call(this, args, ...rest);
    };
    const { runIsolatedLocal } = await import(${JSON.stringify(localModule)});
    const result = await runIsolatedLocal({ model: "invented:1b", input: "synthetic note", deadlineMs: 2000 });
    console.log(JSON.stringify(result));
  `);
  assert.deepEqual(paths, ["/api/show", "/api/status", "/api/chat"]);
  assert.deepEqual(requests, []);
  assert.deepEqual(JSON.parse(stdout).problems, ["refused"]);
});

test("the local engine dials loopback directly with the Node environment proxy enabled", async (t) => {
  if (!process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) return t.skip("Node lacks built-in environment proxy support");
  const { stdout } = await proxyChild("http://127.0.0.1:18088", `
    import { Socket } from "node:net";
    const ports = [];
    Socket.prototype.connect = function ([options]) {
      ports.push(Number(options.port));
      queueMicrotask(() => this.destroy(new Error("synthetic connection failure")));
      return this;
    };
    const { runIsolatedLocal } = await import(${JSON.stringify(localModule)});
    await runIsolatedLocal({ model: "invented:1b", input: "synthetic note", deadlineMs: 200 });
    console.log(JSON.stringify(ports));
  `);
  assert.deepEqual(JSON.parse(stdout), [11434]);
});
