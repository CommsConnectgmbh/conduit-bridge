// What a deleted chat leaves outside the database (journal, checkpoints, its
// lines in the overview) goes with it, whatever happens in between.
//
// The job is written into the database in the same transaction that deletes
// the chat (queueJournalCleanup in db.mjs), so a crash, a restart or a file
// that cannot be removed right now never loses it. A job is over only when
//   - every agent process of the chat has ended, and what such a process
//     started had a moment to end too (settleMs); until then a late checkpoint
//     can still appear;
//   - all files are gone; and
//   - the overview has been written without the chat.
// Until then the journal neither reads nor writes anything under that chat id
// (journal.mjs), so a new chat with the same id cannot inherit old content.
//
// Only chats with a job are touched: files of chats deleted by an older
// version stay where they are.

import { uptime } from "node:os";

/** Is this process still there? A process we may not signal is (EPERM). */
export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/**
 * @param {object} o
 * @param {object} o.store   the job and agent process functions of db.mjs
 * @param {object} o.journal see createJournal
 * @param {() => boolean} o.writeOverview rewrites the overview now; true when it is up to date
 */
export function createChatCleanup({
  store, journal, writeOverview, log = () => {}, now = Date.now, alive = pidAlive, bootedAt = Date.now() - uptime() * 1000,
  settleMs = 10_000, firstDelayMs = 1_500, maxDelayMs = 10 * 60_000,
}) {
  let timer = null;
  let delay = firstDelayMs;
  // sid -> when one of its agent processes was last seen running
  const lastSeen = new Map();

  /** An agent of chat `sid` was started. Kept in the database, so an agent that
   *  outlives a crashed bridge is still known to the next one. */
  function trackAgent(sid, child) {
    const { pid } = child;
    if (!pid) return;
    try { store.recordAgentProcess(sid, pid, now()); }
    catch (e) { log("warn", "agent_process_not_recorded", { err: String(e?.message || e).slice(0, 120) }); }
    child.once("exit", () => { try { store.forgetAgentProcess(pid); } catch { /* checked again when read */ } });
  }

  /** Processes from before the machine started are gone, whoever has the pid now
   *  (as is one whose pid this bridge got). */
  const running = (p) => p.startedAt >= bootedAt - 60_000 && p.pid !== process.pid && alive(p.pid);

  /** Has everything that could still write for the deleted chat ended? */
  function writersEnded(job) {
    // Only processes started up to the deletion: a new chat with the same id
    // has its own.
    for (const p of store.agentProcesses(job.sid)) {
      if (p.startedAt > job.requestedAt) continue;
      if (running(p)) lastSeen.set(job.sid, now());
      else store.forgetAgentProcess(p.pid);
    }
    return now() - Math.max(job.requestedAt, lastSeen.get(job.sid) ?? 0) >= settleMs;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(run, delay);
    timer.unref?.();
  }

  const removeFiles = (jobs) => journal.forgetSessions(jobs.map((j) => j.sid), jobs.flatMap((j) => j.journalDirs));

  /** Chats were just deleted: their files go now, the rest follows shortly
   *  (one overview for a whole series of deletions). */
  function chatsDeleted() {
    delay = firstDelayMs;
    try { removeFiles(store.listJournalCleanups()); }
    catch (e) { log("error", "chat_cleanup_failed", { err: String(e?.message || e).slice(0, 120) }); }
    schedule();
  }

  /** One pass over all open jobs; comes back by itself while any is left. */
  function run() {
    clearTimeout(timer);
    timer = null;
    let left = 0;
    try {
      const jobs = store.listJournalCleanups();
      if (jobs.length) {
        // Asked before the files are removed: a process that ends in between
        // must not leave a file behind.
        const ended = new Set(jobs.filter(writersEnded).map((j) => j.sid));
        const removed = removeFiles(jobs);
        const listed = !writeOverview();
        for (const { sid } of jobs) {
          if (listed || !ended.has(sid) || !removed.has(sid)) { left++; continue; }
          store.finishJournalCleanup(sid);
          journal.release(sid);
          lastSeen.delete(sid);
        }
        if (left < jobs.length) log("info", "chat_files_removed", { chats: jobs.length - left });
      }
    } catch (e) {
      left = left || 1;
      log("error", "chat_cleanup_failed", { err: String(e?.message || e).slice(0, 120) });
    }
    if (left) {
      delay = Math.min(delay * 2, maxDelayMs);
      schedule();
    } else delay = firstDelayMs;
    return left;
  }

  /** Once at startup: open jobs of the previous process, and its agents that
   *  have ended since. */
  function start() {
    try { for (const p of store.agentProcesses()) if (!running(p)) store.forgetAgentProcess(p.pid); }
    catch (e) { log("warn", "agent_process_sweep_failed", { err: String(e?.message || e).slice(0, 120) }); }
    return run();
  }

  return { trackAgent, chatsDeleted, run, start };
}
