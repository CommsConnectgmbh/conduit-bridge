// Work a warm claude does after a turn's result: background tasks, and the
// turn the CLI starts by itself when one ends. Neither the idle timer nor the
// eviction for another chat may kill it, up to bgMaxMs per task. The event
// order is the one recorded from claude 2.1.354.
import { test, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { createWarmPool, isModelActivity } = await import("../src/warm.mjs");
const { countBusyWork, createUpdateRunner } = await import("../src/update-runner.mjs");
const opts = { skip: process.platform === "win32", timeout: 60_000 };
const FAKE = fileURLToPath(new URL("./fixtures/fake-claude-background.mjs", import.meta.url));
const MIN = 60_000;

const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const text = (t, extra = {}) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] }, parent_tool_use_id: null, ...extra });
const RESULT = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
const QUEUED_RESULT = { ...RESULT, origin: { kind: "task-notification", producer: "session-task" } };
const tasks = (...ids) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, run_id: `run-${id}`, task_type: "local_bash" })) });
const delta = (t) => ({ type: "stream_event", event: { type: "content_block_delta", delta: { text: t } }, parent_tool_use_id: null });
const toolUse = (id) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: {} }] }, parent_tool_use_id: null });
const toolResult = (id) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "X" }] }, parent_tool_use_id: null });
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

function setup(scripts, { maxWarm = 4, env = {}, ...poolOpts } = {}) {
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
    claudeBin: FAKE, model: "opus", defaultCwd: dir, env: { ...process.env, ...env }, isUuid: () => false,
    envFor: (sid) => ({ FAKE_CLAUDE_SCRIPT: files[sid] }),
    log: (lvl, msg, meta) => logs.push({ lvl, msg, meta }), maxWarm,
    onFollowUp: (info) => {
      const f = { info, chunks: [], tools: [], done: false, error: null, ends: 0 };
      followUps.push(f);
      return { onChunk: (c) => f.chunks.push(c), onToolUse: (b) => f.tools.push(b.name), onDone: () => { f.done = true; f.ends++; }, onError: (m) => { f.error = m; f.ends++; } };
    },
    ...poolOpts,
  });
  cleanup.push(async () => {
    pool.killAll();
    await until(() => logs.filter((l) => l.msg === "warm_exit").length >= logs.filter((l) => l.msg === "warm_spawn").length, "exits");
    rmSync(dir, { recursive: true, force: true });
  });
  const turn = (sid) => {
    const t = { chunks: [], tools: [], done: false, error: null, ends: 0 };
    pool.runTurn({ sid, sess: null, cwd: dir, prompt: "hi",
      handlers: { onChunk: (c) => t.chunks.push(c), onToolUse: (b) => t.tools.push(b.name), onDone: () => { t.done = true; t.ends++; }, onError: (m, info) => { t.error = m; t.info = info; t.ends++; } } });
    return t;
  };
  const finished = async (sid) => { await pool.ready; const t = turn(sid); await until(() => t.done || t.error, "turn end"); assert.equal(t.error, null); return t; };
  // Moves the clock on in the steps of the pool's own timer.
  const pass = (ms) => { for (let i = 0; i < ms; i += 30_000) mock.timers.tick(30_000); };
  // The number of running background tasks the pool was told of last.
  const taskCount = () => logs.filter((l) => l.msg === "warm_background").at(-1)?.meta.tasks;
  const kills = () => logs.filter((l) => l.msg === "warm_kill").map((l) => `${l.meta.sid}:${l.meta.reason}`);
  return { dir, files, pool, logs, followUps, turn, finished, pass, kills, taskCount, go: (n) => writeFileSync(join(dir, n), "") };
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

test("a queued result before the prompt was taken does not end the prompt", opts, async () => {
  const s = setup({ a: () => [INIT, "prompt", QUEUED_RESULT, INIT, { wait: 100 }, "replay", text("answer"), RESULT] });
  const t = await s.finished("a");
  assert.deepEqual(t.chunks, ["answer"]);
});

test("the CLI's confirmation of a prompt is not activity of the model", () => {
  assert.equal(isModelActivity({ type: "user", isReplay: true }), false);
  assert.equal(isModelActivity({ type: "user" }), true);
});

test("a prompt sent after claude's own turn began waits for its end and gets only its own answer", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, tasks(), INIT, tasks("b2"), { waitFile: join(d, "go") }, { wait: 100 }, "noPrompt",
    toolUse("t1"), toolResult("t1"), delta("own report"), QUEUED_RESULT, "prompt", INIT, "replay", delta("the answer"), RESULT] });
  await s.finished("a");
  await until(() => s.taskCount() === 1 && s.logs.filter((l) => l.msg === "warm_background").length === 3, "the own turn's start");
  const t = s.turn("a");
  s.go("go");
  await until(() => t.done || t.error, "the answer");
  assert.equal(t.error, null);
  assert.deepEqual([t.chunks, t.tools], [["the answer"], []]);
  assert.equal(s.followUps.length, 1);
  assert.deepEqual([s.followUps[0].chunks, s.followUps[0].tools, s.followUps[0].done], [["own report"], ["Bash"], true]);
});

test("a prompt sent just before claude's own turn began does not get that turn's output", opts, async () => {
  const s = setup({ a: () => [...STARTS_TASK, "prompt", tasks(), INIT, delta("own report"), QUEUED_RESULT, INIT, "replay", delta("the answer"), RESULT] });
  await s.finished("a");
  const t = await s.finished("a");
  assert.deepEqual(t.chunks, ["the answer"]);
  assert.deepEqual([s.followUps[0]?.chunks, s.followUps[0]?.done], [["own report"], true]);
});

test("a prompt claude takes into its own turn gets the output from there on, and both end", opts, async () => {
  const s = setup({ a: () => [...STARTS_TASK, "prompt", tasks(), INIT, { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null },
    toolUse("t1"), toolResult("t1"), "replay", delta("both answered"), QUEUED_RESULT] });
  await s.finished("a");
  const t = await s.finished("a");
  assert.deepEqual([t.chunks, t.tools], [["both answered"], []]);
  assert.deepEqual([s.followUps[0]?.tools, s.followUps[0]?.done], [["Bash"], true]);
  assert.equal(s.pool.stats().busy, 0);
});

test("a local command's output, printed before the CLI confirms the prompt, stays the prompt's", opts, async () => {
  const s = setup({ a: () => [INIT, "prompt", text("usage: 28 %"), "replay", RESULT] });
  assert.deepEqual((await s.finished("a")).chunks, ["usage: 28 %"]);
  assert.equal(s.followUps.length, 0);
});

test("a prompt waiting behind claude's own turn is reported when the process dies", opts, async () => {
  const s = setup({ a: () => [...STARTS_TASK, tasks(), INIT, tasks("b2")] });
  await s.finished("a");
  await until(() => s.logs.filter((l) => l.msg === "warm_background").length === 3, "the own turn's start");
  const t = s.turn("a");
  s.pool.stop("a");
  await until(() => t.error, "the error");
  assert.match(t.error, /warm claude exited/);
});

test("an own turn that falls silent before any output is ended after stallMs", opts, async () => {
  const s = setup({ a: () => [...STARTS_TASK, tasks(), INIT, tasks("b2")] }, { stallMs: 20 * MIN, idleMs: 600 * MIN });
  await s.finished("a");
  await until(() => s.logs.filter((l) => l.msg === "warm_background").length === 3, "the own turn's start");
  s.pass(19 * MIN);
  assert.deepEqual(s.kills(), []);
  s.pass(2 * MIN);
  assert.deepEqual(s.kills(), ["a:stall"]);
});

const OLD_CLI = { env: { FAKE_CLAUDE_NO_REPLAY: "1" } };

test("a CLI without --replay-user-messages runs warm, asked once and started without the option", opts, async () => {
  const s = setup({ a: () => [INIT, "prompt", text("one"), RESULT, "prompt", text("two"), RESULT] }, OLD_CLI);
  assert.deepEqual((await s.finished("a")).chunks, ["one"]);
  assert.deepEqual((await s.finished("a")).chunks, ["two"]);
  assert.equal(s.logs.filter((l) => l.msg === "warm_spawn").length, 1);
  assert.deepEqual(s.logs.filter((l) => l.msg === "warm_replay_support").map((l) => l.meta.supported), [false]);
});

test("shutting down also ends a question to the CLI that is still open", opts, async () => {
  const s = setup({}, { env: { FAKE_CLAUDE_HELP_HANGS: "1" } });
  let answered = false;
  s.pool.ready.then(() => { answered = true; });
  await new Promise((r) => realSetTimeout(r, 300));
  assert.equal(answered, false);
  s.pool.killAll();
  await until(() => answered, "the end of the --help process", 5_000);
});

// Without confirmations the output cannot be told apart, so nothing is guessed:
// as before background work was looked after, claude's own turns are not shown
// and a prompt gets everything from its start to its own result.
test("without the option, claude's own turn is not shown, but keeps its process", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, tasks(), INIT, tasks(), delta("own report"), { waitFile: join(d, "end") }, QUEUED_RESULT, tasks("b2"), tasks(), { waitFile: join(d, "never") }],
    b: () => [INIT] }, { ...OLD_CLI, maxWarm: 1 });
  await s.finished("a");
  await until(() => s.logs.filter((l) => l.msg === "warm_background").length === 3, "the own turn");
  await new Promise((r) => realSetTimeout(r, 200));
  s.pass(10 * MIN);
  assert.deepEqual([s.pool.backgroundCount(), s.pool.ownTurn("a"), s.kills()], [1, false, []]);
  assert.match(s.turn("b").error, /warm pool exhausted/);
  s.go("end");
  await until(() => s.logs.filter((l) => l.msg === "warm_background").length === 5, "its end");
  s.pass(5 * MIN);
  assert.equal(s.pool.backgroundCount(), 0);
  assert.equal(s.followUps.length, 0);
  s.pass(5 * MIN);
  assert.deepEqual(s.kills(), ["a:idle"]);
});

test("without the option, a prompt goes to claude at once and only its own result ends it", opts, async () => {
  const s = setup({
    before: () => [...STARTS_TASK, "prompt", tasks(), INIT, text("own"), QUEUED_RESULT, { wait: 3500 }, INIT, text("the answer"), RESULT],
    during: () => [...STARTS_TASK, tasks(), INIT, tasks("b2"), "prompt", toolUse("t1"), delta("own "), QUEUED_RESULT, INIT, delta("the answer"), RESULT],
  }, OLD_CLI);
  for (const sid of ["before", "during"]) {
    await s.finished(sid);
    if (sid === "during") await until(() => s.logs.filter((l) => l.msg === "warm_background" && l.meta.sid === sid).length === 3, "the own turn's start");
    const t = await s.finished(sid);
    assert.match(t.chunks.join(""), /^own\s+the answer$/);
    assert.equal(s.pool.stats().busy, 0);
  }
  assert.equal(s.followUps.length, 0);
});

/** How claude's own turn can end. `then`: what the stand-in does after "end". */
const ENDS = {
  result: { then: [QUEUED_RESULT, "prompt", INIT, "replay", delta("next answer"), RESULT], error: null },
  stall: { act: (s) => s.pass(21 * MIN), error: /stalled/ },
  crash: { then: [{ exit: 1 }], error: /exited \(code 1/ },
  stop: { act: (s) => s.pool.stop("a"), error: /exited/, deliberate: true },
  shutdown: { act: (s) => s.pool.killAll(), error: /exited/, deliberate: true },
};
for (const [end, e] of Object.entries(ENDS)) for (const shown of [true, false]) for (const prompt of ["none", "waits", "written"]) {
  test(`own turn ${shown ? "with" : "without"} output, prompt ${prompt}, ended by ${end}: everything is released once`, opts, async () => {
    const next = [INIT, "prompt", "replay", delta("next answer"), RESULT];
    next.push(...next.slice(1));
    let starts = 0, ownEnds = 0;
    const s = setup({
      a: (d) => [...STARTS_TASK, ...(prompt === "written" ? ["prompt"] : []), tasks(), INIT, { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null },
        ...(shown ? [delta("own report")] : []), tasks("x"), tasks(), { waitFile: join(d, "end") },
        ...(prompt === "written" ? (e.then || []).filter((x) => x !== "prompt") : e.then || []), { waitFile: join(d, "never") }],
      b: () => next,
    }, { stallMs: 20 * MIN, idleMs: 600 * MIN, onOwnTurnEnd: () => { ownEnds++; },
      envFor: (sid) => ({ FAKE_CLAUDE_SCRIPT: s.files[starts++ ? "b" : sid] }) });
    await s.finished("a");
    const events = () => s.logs.filter((l) => l.msg === "warm_background").length;
    const t = prompt === "written" ? s.turn("a") : null;
    await until(() => events() === 4, "the own turn");
    assert.equal(s.followUps.length, shown ? 1 : 0);
    const w = prompt === "waits" ? s.turn("a") : t;
    e.act?.(s);
    s.go("end");
    if (e.error) await until(() => s.logs.some((l) => l.msg === "warm_exit"), "the end of the process");
    if (w) {
      await until(() => w.done || w.error, "the end of the prompt");
      if (e.deliberate) assert.match(w.error, /exited/);
      // Written, and the process gone: reported as not run, so the caller runs it.
      else if (prompt === "written" && e.error) assert.deepEqual([w.chunks, w.info, !!w.error], [[], undefined, true]);
      else assert.deepEqual([w.error, w.chunks], [null, ["next answer"]]);
    }
    if (shown) {
      await until(() => s.followUps[0].ends, "the end of the own turn");
      const f = s.followUps[0];
      assert.deepEqual([f.chunks, f.ends], [["own report"], 1]);
      if (e.error) assert.match(f.error, e.error); else assert.equal(f.error, null);
    } else await until(() => ownEnds, "the end of the own turn");
    s.pass(MIN);
    await new Promise((r) => realSetTimeout(r, 50));
    assert.deepEqual([s.pool.backgroundCount(), s.pool.stats().busy, s.pool.ownTurn("a")], [0, 0, false]);
    assert.equal(ownEnds, shown ? 0 : 1, "told once, and only if nobody has handlers for it");
    if (w) assert.equal(w.ends, 1);
    // The next prompt runs, whatever ended the turn before.
    if (end !== "result") { starts = 1; assert.deepEqual((await s.finished("a")).chunks, ["next answer"]); }
  });
}

test("a process whose exit is never reported does not keep its turns", opts, async () => {
  const s = setup({ a: () => [...STARTS_TASK, tasks(), INIT, delta("own report")] });
  await s.finished("a");
  await until(() => s.followUps[0]?.chunks.length, "the own turn");
  // Stuck in the kernel, seen from here: it is killed, but no exit arrives.
  const { emit } = ChildProcess.prototype;
  let exit = null;
  ChildProcess.prototype.emit = function (name, ...a) {
    if (name !== "exit") return emit.call(this, name, ...a);
    exit = () => emit.call(this, name, ...a);
    return true;
  };
  try {
    s.pool.stop("a");
    assert.deepEqual([s.pool.has("a"), s.followUps[0].error], [true, null], "still to be reported");
    await until(() => s.followUps[0].error && exit, "the end without an exit");
    assert.equal(s.pool.has("a"), false);
  } finally { ChildProcess.prototype.emit = emit; }
  exit();
  assert.equal(s.followUps[0].ends, 1);
});

test("bgMaxMs 0: neither a task nor its end holds the process, a turn claude has begun does", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, { waitFile: join(d, "end") }, tasks(), { waitFile: join(d, "init") }, INIT, tasks("b2")], b: () => [INIT] }, { maxWarm: 1, bgMaxMs: 0 });
  await s.finished("a");
  assert.equal(s.pool.backgroundCount(), 0);
  s.go("end");
  await until(() => s.taskCount() === 0, "end of the task");
  assert.equal(s.pool.backgroundCount(), 0);
  s.go("init");
  await until(() => s.taskCount() === 1, "the own turn");
  assert.equal(s.pool.backgroundCount(), 1);
  assert.match(s.turn("b").error, /warm pool exhausted/);
});

test("bgMaxMs 0: right after a task ends its process makes room for another chat", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, { waitFile: join(d, "end") }, tasks()], b: () => [INIT, "prompt", "replay", text("hi"), RESULT] }, { maxWarm: 1, bgMaxMs: 0 });
  await s.finished("a");
  s.go("end");
  await until(() => s.taskCount() === 0, "end of the task");
  await s.finished("b");
  assert.deepEqual(s.kills(), ["a:evict"]);
});

/** The update runner on a real pool: an applied release waits for its restart. */
async function updateRig(s) {
  const restarts = [], timers = [];
  let install;
  const runner = createUpdateRunner({
    policy: { mode: "install", pin: null, window: null },
    check: () => new Promise((r) => { install = () => r({ updated: true, from: "1.0.0", to: "1.0.1" }); }),
    busy: () => countBusyWork(new Map(), { background: s.pool.backgroundCount() }),
    isSupervised: () => true, restart: (to) => restarts.push(to), log: () => {},
    now: () => new Date(), setTimer: (fn) => { timers.push(fn); return fn; }, clearTimer: () => {},
  });
  const ticking = runner.tick();
  return { restarts, runner, retry: () => { for (const fn of timers.splice(0)) fn(); }, land: async () => { install(); await ticking; } };
}

test("an update waits for background work and claude's own turn, then restarts exactly once", opts, async () => {
  const s = setup({ a: (d) => [...STARTS_TASK, { waitFile: join(d, "end") }, tasks(), INIT, delta("report"), { waitFile: join(d, "done") }, QUEUED_RESULT] });
  const u = await updateRig(s);
  await s.finished("a");
  await u.land();
  assert.deepEqual([u.restarts, u.runner.status().restartBlockedBy], [[], "busy"]);
  s.pass(60 * MIN);
  u.retry();
  assert.deepEqual(u.restarts, []);
  s.go("end");
  await until(() => s.followUps[0]?.chunks.length, "the own turn");
  // From its first output on it is a turn of the chat, which server.mjs counts.
  s.go("done");
  await until(() => s.followUps[0].done, "its end");
  mock.timers.tick(11_000);
  u.retry();
  assert.deepEqual(u.restarts, ["1.0.1"]);
  u.retry();
  await u.runner.tick();
  assert.deepEqual(u.restarts, ["1.0.1"]);
});

test("an update restarts exactly once when a task passes bgMaxMs", opts, async () => {
  const s = setup({ a: () => STARTS_TASK }, { bgMaxMs: 60 * MIN });
  const u = await updateRig(s);
  await s.finished("a");
  await u.land();
  s.pass(59 * MIN);
  u.retry();
  assert.deepEqual(u.restarts, []);
  s.pass(2 * MIN);
  u.retry();
  u.retry();
  await u.runner.tick();
  assert.deepEqual(u.restarts, ["1.0.1"]);
});
