// The local engine: text goes to the loopback service only, only after that
// service described the model as one that runs here, and only a complete,
// confirmed answer is kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { contextFor, isLocalModelName, runIsolatedLocal } from "../src/isolated-local.mjs";
import { followUpEngine } from "../src/schedule-engine.mjs";

const SHOW = { details: { parameter_size: "11.9B" }, capabilities: ["completion"] };
const say = (content) => ({ message: { role: "assistant", content }, done: false });
const END = { message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 50, eval_count: 7 };
const SECRET = "SECRET-MAIL-TEXT";

/** lines: objects, raw strings or Uint8Arrays; hang: never ends by itself. */
function service({ show = SHOW, showStatus = 200, lines = [say("Hallo"), END], hang = false, down = false } = {}) {
  const calls = [];
  const fetchFn = async (url, o) => {
    calls.push({ url, ...o, body: JSON.parse(o.body) });
    if (down) throw new TypeError("fetch failed");
    if (url.endsWith("/api/show")) return new Response(JSON.stringify(show), { status: showStatus });
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(l instanceof Uint8Array ? l : enc.encode(typeof l === "string" ? l : JSON.stringify(l) + "\n"));
        if (!hang) return c.close();
        o.signal.addEventListener("abort", () => c.error(o.signal.reason));
      },
    }));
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
    assert.deepEqual(r.calls.map((c) => c.url), ["http://127.0.0.1:11434/api/show", "http://127.0.0.1:11434/api/chat"]);
    assert.ok(r.calls.every((c) => c.redirect === "error"));
    assert.ok(!JSON.stringify(r.calls[0]).includes(SECRET), "the check carries no text");
    const b = r.calls[1].body;
    assert.deepEqual([b.stream, b.think, b.truncate, b.shift, "tools" in b], [true, false, false, false, false]);
    assert.deepEqual(b.messages, [{ role: "user", content: SECRET }]);
  } finally { if (before === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = before; }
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

test("an answer above the limit is cut and says so; too long an input is refused before sending", async () => {
  const r = await run({ lines: [say("abc"), say("def"), END] }, { args: { maxChars: 4 } });
  assert.deepEqual([r.ok, r.text, r.truncated], [true, "abcd", true]);
  const long = await run({}, { args: { input: "x".repeat(400_000) } });
  failed(long, "summarize_failed", "input_too_long"); assert.equal(long.calls.length, 0);
  assert.equal(contextFor(100), 16384);
  assert.equal(contextFor(28_000), 24576);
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
