// Work a warm claude does after a turn's result: background tasks, and the
// turn the CLI starts by itself when one ends. Neither the idle timer nor the
// eviction for another chat may kill it, up to bgMaxMs per task. The event
// order is the one recorded from claude 2.1.354.
import { test, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { createWarmPool, isModelActivity } = await import("../src/warm.mjs");
const opts = { skip: process.platform === "win32", timeout: 60_000 };
const FAKE = fileURLToPath(new URL("./fixtures/fake-claude-background.mjs", import.meta.url));
const MIN = 60_000;

const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const text = (t, extra = {}) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] }, parent_tool_use_id: null, ...extra });
const RESULT = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
const QUEUED_RESULT = { ...RESULT, origin: { kind: "task-notification", producer: "session-task" } };
const tasks = (...ids) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, run_id: `run-${id}`, task_type: "local_bash" })) });
// The turn that leaves a background task behind.
const STARTS_TASK = [INIT, "prompt", "replay", tasks("b1"), text("started"), RESULT];

let cleanup = [];
afterEach(async () => { mock.timers.reset(); for (const f of cleanup.reverse()) await f(); cleanup = []; });

const realSetTimeout = setTimeout;
const realNow = Date.now;
async function until(pred, what, ms = 15_000) {
  const t0 = realNow();
  while (!pred()) {
    if (realNow() - t0 > ms) throw new Error("timed out waiting for " + what);
    await new Promise((r) => realSetTimeout(r, 10));
  }
}

function setup(scripts, { maxWarm = 4, ...poolOpts } = {}) {
  // Only the pool's 30 s tick and the clock are driven by hand; the stand-in
  // CLI is a real process.
  mock.timers.enable({ apis: ["setInterval", "Date"], now: realNow() });
  const dir = mkdtempSync(join(tmpdir(), "warm-background-"));
  const logs = [], followUps = [];
  const files = {};
  for (const [sid, steps] of Object.entries(scripts)) {
    files[sid] = join(dir, `${sid}.json`);
    writeFileSync(files[sid], JSON.stringify(steps(dir)));
  }
  const pool = createWarmPool({
    claudeBin: FAKE, model: "opus", defaultCwd: dir, env: process.env, isUuid: () => false,
    envFor: (sid) => ({ FAKE_CLAUDE_SCRIPT: files[sid] }),
    log: (lvl, msg, meta) => logs.push({ lvl, msg, meta }), maxWarm,
    onFollowUp: (info) => {
      const f = { info, chunks: [], tools: [], done: false, error: null };
      followUps.push(f);
      return { onChunk: (c) => f.chunks.push(c), onToolUse: (b) => f.tools.push(b.name), onDone: () => { f.done = true; }, onError: (m) => { f.error = m; } };
    },
    ...poolOpts,
  });
  cleanup.push(async () => {
    pool.killAll();
    await until(() => logs.filter((l) => l.msg === "warm_exit").length >= logs.filter((l) => l.msg === "warm_spawn").length, "exits");
    rmSync(dir, { recursive: true, force: true });
  });
  const turn = (sid) => {
    const t = { chunks: [], done: false, error: null };
    pool.runTurn({ sid, sess: null, cwd: dir, prompt: "hi",
      handlers: { onChunk: (c) => t.chunks.push(c), onDone: () => { t.done = true; }, onError: (m) => { t.error = m; } } });
    return t;
  };
  const finished = async (sid) => { const t = turn(sid); await until(() => t.done || t.error, "turn end"); assert.equal(t.error, null); return t; };
  // Moves the clock on in the steps of the pool's own timer.
  const pass = (ms) => { for (let i = 0; i < ms; i += 30_000) mock.timers.tick(30_000); };
  const kills = () => logs.filter((l) => l.msg === "warm_kill").map((l) => `${l.meta.sid}:${l.meta.reason}`);
  return { dir, pool, logs, followUps, turn, finished, pass, kills, go: (n) => writeFileSync(join(dir, n), "") };
}

test("a process without background work is still ended when idle", opts, async () => {
  const s = setup({ a: () => [INIT, "prompt", "replay", text("hi"), RESULT] });
  await s.finished("a");
  s.pass(7 * MIN);
  assert.deepEqual(s.kills(), []);
  s.pass(2 * MIN);
  assert.deepEqual(s.kills(), ["a:idle"]);
});

test("a running background task keeps its process from the idle timer", opts, async () => {
  const s = setup({ a: () => STARTS_TASK });
  await s.finished("a");
  s.pass(60 * MIN);
  assert.deepEqual(s.kills(), []);
  assert.equal(s.pool.has("a"), true);
});

test("a running background task keeps its process from eviction; a free one goes instead", opts, async () => {
  const s = setup({
    a: () => STARTS_TASK,
    b: () => [INIT, "prompt", "replay", text("hi"), RESULT],
    c: () => [INIT, "prompt", "replay", text("hi"), RESULT],
  }, { maxWarm: 2 });
  await s.finished("a");
  s.pass(MIN);
  await s.finished("b");
  await s.finished("c");
  assert.deepEqual(s.kills(), ["b:evict"]);
});

test("maxWarm stays the ceiling when every process has background work", opts, async () => {
  const s = setup({ a: () => STARTS_TASK, b: () => STARTS_TASK }, { maxWarm: 1 });
  await s.finished("a");
  const t = s.turn("b");
  assert.match(t.error, /warm pool exhausted/);
  assert.equal(s.pool.stats().warm, 1);
  assert.deepEqual(s.kills(), []);
});

test("a task that runs past bgMaxMs no longer holds the process, however busy the chat is", opts, async () => {
  const s = setup({
    a: () => [...STARTS_TASK, "prompt", "replay", text("again"), RESULT],
    b: () => [INIT, "prompt", "replay", text("hi"), RESULT],
  }, { maxWarm: 1, bgMaxMs: 60 * MIN });
  await s.finished("a");
  s.pass(55 * MIN);
  await s.finished("a");
  assert.match(s.turn("b").error, /warm pool exhausted/);
  s.pass(6 * MIN);
  assert.equal(s.pool.backgroundCount(), 0);
  await s.finished("b");
  assert.deepEqual(s.kills(), ["a:evict"]);
});

test("the end of the last task starts a new idle period instead of an instant kill", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, { waitFile: join(d, "end") }, tasks(), { waitFile: join(d, "never") }] });
  await s.finished("a");
  s.pass(60 * MIN);
  assert.equal(s.pool.backgroundCount(), 1);
  s.go("end");
  // The CLI announces the end, then starts its own turn about 0.1 s later.
  await until(() => s.logs.some((l) => l.msg === "warm_background" && l.meta.tasks === 0), "end of the task");
  assert.equal(s.pool.backgroundCount(), 1, "the turn that is about to start counts");
  s.pass(5 * MIN);
  assert.deepEqual(s.kills(), []);
  assert.equal(s.pool.backgroundCount(), 0);
  s.pass(5 * MIN);
  assert.deepEqual(s.kills(), ["a:idle"]);
});

test("a turn the CLI starts by itself reaches the caller and is not killed while it runs", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, tasks(), INIT,
    { type: "stream_event", event: { type: "content_block_delta", delta: { text: "it " } }, parent_tool_use_id: null },
    { waitFile: join(d, "go") },
    { type: "stream_event", event: { type: "content_block_delta", delta: { text: "finished" } }, parent_tool_use_id: null },
    text("it finished"), QUEUED_RESULT] });
  const t = await s.finished("a");
  await until(() => s.followUps[0]?.chunks.length === 1, "first text of the follow-up");
  assert.equal(s.followUps[0].info.sid, "a");
  assert.equal(s.pool.stats().busy, 1);
  s.pass(10 * MIN);
  assert.deepEqual(s.kills(), []);
  s.go("go");
  await until(() => s.followUps[0].done, "end of the follow-up");
  assert.equal(s.followUps[0].chunks.join(""), "it finished");
  assert.deepEqual(t.chunks, ["started"], "nothing is added to the finished answer");
  assert.equal(s.followUps.length, 1);
  assert.equal(s.pool.stats().busy, 0);
});

test("output of a background agent alone is no turn of its own", opts, async () => {
  const sub = { parent_tool_use_id: "toolu_1" };
  const s = setup({ a: (d) => [...STARTS_TASK, text("agent talk", sub),
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }, ...sub },
    tasks("b1", "b2"), INIT, text("more agent talk", sub), text("report"), QUEUED_RESULT] });
  await s.finished("a");
  await until(() => s.followUps[0]?.done, "follow-up");
  assert.equal(s.followUps.length, 1);
  assert.deepEqual(s.followUps[0].chunks, ["report"]);
  assert.deepEqual(s.followUps[0].tools, []);
});

test("a prompt the CLI takes into its own running turn ends with that turn's result", opts, async () => {
  const s = setup({ a: () => [...STARTS_TASK, tasks(), INIT, "prompt", "replay", text("both answered"), QUEUED_RESULT] });
  await s.finished("a");
  const t = await s.finished("a");
  assert.deepEqual(t.chunks, ["both answered"]);
});

test("a queued result before the prompt was taken does not end the prompt", opts, async () => {
  const s = setup({ a: () => [INIT, "prompt", QUEUED_RESULT, INIT, { wait: 100 }, "replay", text("answer"), RESULT] });
  const t = await s.finished("a");
  assert.deepEqual(t.chunks, ["answer"]);
});

test("the CLI's confirmation of a prompt is not activity of the model", () => {
  assert.equal(isModelActivity({ type: "user", isReplay: true }), false);
  assert.equal(isModelActivity({ type: "user" }), true);
});
