// When the file removal of a deleted chat is over, with a fake clock and fake
// processes; files and database are covered in journal.test.mjs,
// housekeeping.test.mjs and integration/chat-deletion.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatCleanup } from "../src/chat-cleanup.mjs";

const T0 = 1_800_000_000_000;

function setup({ bootedAt = 0 } = {}) {
  const w = { t: T0, jobs: [], procs: [], alive: new Set(), removable: true, overviewOk: true, held: new Set(), overviews: 0 };
  const store = {
    listJournalCleanups: () => w.jobs.map((j) => ({ journalDirs: [], ...j })),
    finishJournalCleanup: (sid) => { w.jobs = w.jobs.filter((j) => j.sid !== sid); },
    recordAgentProcess: (sid, pid, startedAt) => w.procs.push({ sid, pid, startedAt }),
    forgetAgentProcess: (pid) => { w.procs = w.procs.filter((p) => p.pid !== pid); },
    agentProcesses: (sid = null) => w.procs.filter((p) => sid === null || p.sid === sid),
  };
  const journal = {
    forgetSessions: (sids) => { for (const s of sids) w.held.add(s); return new Set(w.removable ? sids : []); },
    release: (sid) => w.held.delete(sid),
  };
  const make = () => createChatCleanup({
    store, journal, writeOverview: () => { w.overviews++; return w.overviewOk; }, now: () => w.t, alive: (pid) => w.alive.has(pid), bootedAt,
  });
  const open = () => w.jobs.map((j) => j.sid);
  return { w, make, open };
}

test("a job stays until the files are gone, the overview is written and a moment has passed", () => {
  const { w, make, open } = setup();
  const c = make();
  w.jobs.push({ sid: "a", requestedAt: w.t });
  c.chatsDeleted();
  assert.deepEqual([open(), w.overviews], [["a"], 0]);
  assert.equal(c.run(), 1);
  w.t += 10_000;
  w.removable = false;
  assert.equal(c.run(), 1);
  w.removable = true;
  w.overviewOk = false;
  assert.equal(c.run(), 1);
  assert.ok(w.held.has("a"));
  w.overviewOk = true;
  assert.equal(c.run(), 0);
  assert.deepEqual([open(), w.held.size], [[], 0]);
  const n = w.overviews;
  c.run();
  assert.equal(w.overviews, n, "nothing to do, nothing written");
});

test("a job waits for the agents of the deleted chat, also across a restart, not for those of a new one", () => {
  const { w, make, open } = setup();
  let exit;
  make().trackAgent("a", { pid: 11, once: (ev, fn) => { assert.equal(ev, "exit"); exit = fn; } });
  make().trackAgent("a", { pid: 12, once: () => {} });
  w.alive.add(11).add(12);
  w.t += 5;
  w.jobs.push({ sid: "a", requestedAt: w.t });
  w.t += 5;
  w.procs.push({ sid: "a", pid: 13, startedAt: w.t }, { sid: "b", pid: 14, startedAt: T0 }); // new chat with the id; another chat
  w.alive.add(13).add(14);
  w.t += 60_000;
  assert.equal(make().run(), 1);
  exit();
  w.alive.delete(11);
  // The bridge is gone; one agent outlived it.
  const next = make();
  assert.equal(next.start(), 1);
  w.alive.delete(12);
  assert.equal(next.run(), 1, "what the agent started may still be ending");
  w.t += 10_000;
  assert.equal(next.run(), 0);
  assert.deepEqual([open(), w.procs.map((p) => p.pid)], [[], [13, 14]]);
});

test("a process from before the machine started is gone, whoever has its pid now", () => {
  const { w, make } = setup({ bootedAt: T0 + 3_600_000 });
  w.procs.push({ sid: "a", pid: 11, startedAt: T0 });
  w.alive.add(11);
  w.jobs.push({ sid: "a", requestedAt: T0 });
  w.t += 3_700_000;
  assert.equal(make().start(), 0);
  assert.deepEqual(w.procs, []);
});
