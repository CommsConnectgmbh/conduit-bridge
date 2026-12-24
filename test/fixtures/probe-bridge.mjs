// Loaded into the real bridge with --import (background-followup.test.mjs):
// tells from outside what a chat still holds. SIGUSR2 prints one line
// "PROBE {timers, chats, procs}":
//   timers  the timers of turns that are still set, by the function that set them
//   chats   per chat id the runtime objects a garbage collection leaves behind
//   procs   per chat id what its living warm processes are still at
// It also runs the pool's 30 s check more often. Needs --expose-gc.
import { promisify } from "node:util";

const TURN = /\b(spawnInflightWarm|runInflightTurn|armStall|armTurnDeadline|armReply|killProc|startFollowUpTurn)\b/;
const timers = new Map();
const { setTimeout: st, setInterval: si, clearTimeout: ct, clearInterval: ci } = globalThis;
const note = (t, ms) => {
  // The 2 s SIGKILL timer of a killed process ends by itself.
  const by = ms === 2000 ? null : TURN.exec(new Error().stack)?.[1];
  if (by) timers.set(t, `${by} ${ms}`);
  return t;
};
globalThis.setTimeout = Object.assign((fn, ms, ...a) => {
  const t = note(st((...b) => { timers.delete(t); fn(...b); }, ms, ...a), ms);
  return t;
}, { [promisify.custom]: st[promisify.custom] });
globalThis.setInterval = (fn, ms, ...a) => note(si(fn, ms === 30_000 ? 250 : ms, ...a), ms);
globalThis.clearTimeout = (t) => { timers.delete(t); ct(t); };
globalThis.clearInterval = (t) => { timers.delete(t); ci(t); };

const chats = [], procs = [];
const set = Map.prototype.set;
Map.prototype.set = function (k, v) {
  if (v && typeof v === "object") {
    if ("promptQueue" in v && "inflight" in v) chats.push([k, new WeakRef(v)]);
    else if ("bgTasks" in v) procs.push([k, new WeakRef(v)]);
  }
  return set.call(this, k, v);
};

process.on("SIGUSR2", () => {
  globalThis.gc();
  // A dereferenced WeakRef lives until the end of the job, so collect first.
  const out = { timers: [...timers.values()], chats: {}, procs: {} };
  for (const [sid, ref] of chats) {
    const rt = ref.deref();
    if (rt) (out.chats[sid] ||= []).push({ live: !!rt.inflight && !rt.inflight.done, held: rt.heldFollowUps?.length || 0, queue: rt.promptQueue.length });
  }
  for (const [sid, ref] of procs) {
    const p = ref.deref();
    if (p?.alive && (p.busy || p.selfTurn || p.bgTasks.size)) (out.procs[sid] ||= []).push({ busy: p.busy, own: !!p.selfTurn, tasks: p.bgTasks.size });
  }
  process.stdout.write(`PROBE ${JSON.stringify(out)}\n`);
});
