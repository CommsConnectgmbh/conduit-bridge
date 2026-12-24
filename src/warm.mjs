// Warm Claude process pool (v3.0).
//
// Instead of spawning a fresh `claude -p …` for every prompt (~2.5-3.5s boot +
// a full 32k-token system-prompt cache rebuild each cold turn), we keep ONE
// long-lived `claude --print --input-format stream-json` child per session.
// Each turn is a JSON user-message written to the child's stdin; the answer
// streams back token-by-token (--include-partial-messages → content_block_delta)
// on stdout. The process stays warm between turns, so:
//   • no per-turn CLI boot, MCP servers stay connected,
//   • the prompt cache is reused (cache_creation drops ~32k → <1k),
//   • follow-ups start streaming noticeably faster and at lower cost.
//
// The pool is LRU-capped and idle-evicts. A turn that dies unexpectedly surfaces
// via handlers.onError so the caller can fall back to a one-shot spawn.

import { getEngine, isQueuedTurnResult } from "./engines.mjs";
import { noteClaudeModel } from "./models.mjs";
const resolveClaudeModel = (m) => getEngine("claude").resolveModel(m);
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

// From the end of a background task to the turn the CLI starts for it: 0.05 to
// 0.14 s measured (claude 2.1.354). Generous, since it only delays a kill.
const FOLLOW_UP_GRACE_MS = 10_000;

// One NDJSON event may not exceed this; see onStdout.
const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** An event that shows the CLI talks to the model (see firstReplyMs). */
export function isModelActivity(ev) {
  if (!ev || typeof ev !== "object") return false;
  // The CLI confirming that it took a prompt (--replay-user-messages).
  if (ev.isReplay) return false;
  if (ev.type === "stream_event" || ev.type === "assistant" || ev.type === "user" || ev.type === "result") return true;
  return ev.type === "system" && ev.subtype === "api_retry";
}

export function createWarmPool({
  claudeBin,
  model,
  defaultCwd,
  env,
  // Per-session additions to `env` (e.g. CONDUIT_JOURNAL_FILE).
  envFor = null,
  // Per-session text for --append-system-prompt (journal + checkpoint file).
  systemPromptFor = null,
  log,
  isUuid,
  maxWarm = 4,
  idleMs = 8 * 60_000,
  // A busy proc that emits no stdout for this long is wedged (hung Bash tool,
  // dropped upstream stream). 900s sits well above the CLI's 600s max Bash-tool
  // timeout, so a legit long silent op (incl. a slow Agent/Task run) never trips
  // it — only a genuinely dead turn does. Overridable via CONDUIT_TURN_STALL_MS.
  stallMs = 900_000,
  // A freshly spawned claude that has not written a single byte to stdout
  // after this long never started. A healthy CLI prints its `system/init`
  // event within a second; on 22.11.2026 three turns sat at zero bytes for the
  // full 15-minute stall window, blocked in openat() while macOS waited for a
  // permission dialog nobody can click from the phone. Only the very first
  // output of a process counts, so a long, silent turn on a process that did
  // start is still the stall watchdog's business. 0 disables the check.
  // Overridable via CONDUIT_TURN_STARTUP_MS.
  startupMs = 90_000,
  // A turn whose prompt the CLI accepted but which produced no event of the
  // model at all (no stream event, no message, no retry notice, no result)
  // after this long never started. On 25.11.2026 a resumed process printed
  // its init, took the prompt, and then sat for 14 minutes without sending a
  // single request, so the startup check above (first byte only) never fired
  // and the user saw nothing until the stall window. A healthy turn emits its
  // first stream event within seconds, a retry notice while the API is busy.
  // 0 disables the check. Overridable via CONDUIT_TURN_FIRST_REPLY_MS.
  firstReplyMs = 180_000,
  // While a hook runs, the clock allows this long instead (the CLI's own hook
  // timeout applies first); a hook that never answers still ends the turn.
  hookMaxMs = 600_000,
  // Told when a turn is given up this way (sid, seconds, stderr tail).
  onNoReply = null,
  // Work goes on after a turn's result: background agents and Bash commands
  // run in the same process, and when one ends the CLI starts a turn of its
  // own. Such a process is neither idle nor evictable. Each task counts for at
  // most this long after it started, so a dev server or a hung command cannot
  // hold a pool slot for good; long agent runs still fit. 0 = tasks do not
  // count. Overridable via CONDUIT_WARM_BG_MAX_MS.
  bgMaxMs = 4 * 3600_000,
  // Called with { sid, model, readOnly } at the first output of a turn the CLI
  // started by itself. Returns handlers as for runTurn, or null to drop it.
  onFollowUp = null,
}) {
  /** sid -> proc */
  const procs = new Map();
  /** Killed procs whose process has not exited yet (SIGKILL follows after 2s). */
  const dying = new Set();

  function killProc(p, reason) {
    if (!p) return;
    // Remember WHY. The exit handler reports every death as a plain error, and
    // the caller reads an unflagged error on a turn with no output yet as "the
    // warm path misbehaved" and retries the prompt through a one-shot spawn.
    // For a deliberate stop or shutdown that would re-run exactly what was just
    // cancelled — with bypassPermissions.
    p.killReason = reason;
    p.alive = false;
    if (procs.get(p.sid) === p) procs.delete(p.sid);
    if (!p.exitedAt) dying.add(p);
    try { p.child.stdin.end(); } catch {}
    try { p.child.kill("SIGTERM"); } catch {}
    const t = setTimeout(() => { try { p.child.kill("SIGKILL"); } catch {} }, 2000);
    t.unref?.();
    log("info", "warm_kill", { sid: p.sid, reason });
  }

  /** Work beyond a turn we know of: a background task, or the CLI's own turn. */
  function hasBackground(p) {
    if (!p.alive || p.busy) return false;
    const now = Date.now();
    if (p.selfTurn && now - p.lastOutAt <= stallMs) return true;
    if (now < p.followUpUntil) return true;
    for (const since of p.bgTasks.values()) if (now - since < bgMaxMs) return true;
    return false;
  }

  /** The CLI's complete list of running background tasks (never a delta). */
  function onBackgroundTasks(p, list) {
    const now = Date.now();
    const next = new Map();
    for (const task of list) {
      const key = `${task?.task_id}/${task?.run_id}`;
      next.set(key, p.bgTasks.get(key) ?? now);
    }
    const ended = [...p.bgTasks.keys()].some((key) => !next.has(key));
    p.bgTasks = next;
    if (ended) {
      p.lastUsed = now;
      p.followUpUntil = now + FOLLOW_UP_GRACE_MS;
    }
    log("info", "warm_background", { sid: p.sid, tasks: next.size });
  }

  /** @returns {boolean} true when there is room for another proc. */
  function evictIfNeeded() {
    if (procs.size < maxWarm) return true;
    let lru = null;
    for (const p of procs.values()) {
      if (p.busy || hasBackground(p)) continue;
      if (!lru || p.lastUsed < lru.lastUsed) lru = p;
    }
    if (lru) { killProc(lru, "evict"); return true; }
    // Every proc is at work — nothing evictable. maxWarm has to be a hard ceiling
    // here, not a hint: spawning anyway let the pool grow without bound (one
    // long-running turn per session, each claude dragging its own MCP servers
    // and tool subprocesses behind it) until the machine gave out.
    return false;
  }

  const idleTimer = setInterval(() => {
    const now = Date.now();
    for (const p of [...procs.values()]) {
      if (!p.busy && now - p.lastUsed > idleMs && !hasBackground(p)) {
        if (p.bgTasks.size) log("warn", "warm_background_limit", { sid: p.sid, tasks: p.bgTasks.size, bgMaxMs });
        killProc(p, "idle");
        continue;
      }
      // Busy but silent past the stall window → the turn is wedged and will
      // never resolve on its own. Surface a clear error (so the UI stops showing
      // "Stockt seit Xs" forever and the user can retry) and kill the proc; the
      // next turn respawns with --resume, so conversation context survives.
      if (p.busy && p.turn && !p.turn.finished && now - (p.lastOutAt || p.lastUsed) > stallMs) {
        const t = p.turn;
        t.finished = true;
        const secs = Math.round((now - (p.lastOutAt || p.lastUsed)) / 1000);
        // Second argument marks this as a terminal stall verdict. The caller
        // otherwise treats an early onError as "warm path misbehaved" and
        // retries the same prompt through the one-shot spawn — re-running a
        // turn that had already been executing for the whole stall window.
        t.handlers.onError?.(
          `The answer stalled for ${secs}s without new output and was stopped. Check the current result and saved work log before continuing.`,
          { stall: true },
        );
        killProc(p, "stall");
      }
    }
  }, 30_000);
  idleTimer.unref?.();

  function onStartupTimeout(p) {
    p.startupTimer = null;
    if (!p.alive || p.firstOutAt) return;
    const t = p.turn;
    const secs = Math.round(startupMs / 1000);
    log("warn", "warm_startup_stall", { sid: p.sid, secs, stderr: p.stderrBuf.length > 0 });
    if (t && !t.finished) {
      t.finished = true;
      // Terminal: a one-shot retry would start the same CLI against the same
      // blocked resource and hang for another full stall window.
      t.handlers.onError?.(getEngine("claude").messages.startup(secs), { stall: true, startup: true });
    }
    killProc(p, "startup_stall");
  }

  function armReply(p, t, ms = firstReplyMs) {
    if (firstReplyMs <= 0) return;
    if (t.replyTimer) clearTimeout(t.replyTimer);
    t.replyArmed = true;
    t.replyLimitMs = ms;
    t.replyTimer = setTimeout(() => onReplyTimeout(p, t), ms);
    t.replyTimer.unref?.();
  }

  function onReplyTimeout(p, t) {
    t.replyTimer = null;
    if (t.finished || p.turn !== t || !p.alive) return;
    const secs = Math.round((t.replyLimitMs || firstReplyMs) / 1000);
    // The CLI's last words, for the log only (private file), without home paths.
    const stderr = p.stderrBuf.trim().slice(-300).replace(/\/(Users|home)\/[^/\s]+/g, "~");
    log("warn", "warm_no_reply", { sid: p.sid, secs, sawInit: !!p.claudeSessionId, hooksRunning: t.hooksRunning || 0, stderr: stderr || null });
    t.finished = true;
    t.handlers.onError?.(getEngine("claude").messages.noReply(secs), { stall: true, startup: true, noReply: true });
    killProc(p, "no_reply");
    try { onNoReply?.({ sid: p.sid, secs, stderr }); } catch {}
  }

  function onExit(p, code, signal) {
    if (p.startupTimer) { clearTimeout(p.startupTimer); p.startupTimer = null; }
    if (p.turn?.replyTimer) { clearTimeout(p.turn.replyTimer); p.turn.replyTimer = null; }
    // Drain the decoder and any final line the process did not newline-terminate,
    // so a last complete record is not lost on exit.
    try {
      p.stdoutBuf += p.outDecoder.end();
      const tail = p.stdoutBuf.trim();
      p.stdoutBuf = "";
      if (tail) routeEvent(p, tail);
    } catch { /* best effort */ }
    p.alive = false;
    if (procs.get(p.sid) === p) procs.delete(p.sid);
    dying.delete(p);
    if (!p.exitedAt) { p.exitedAt = Date.now(); p.markExited(); }
    const t = p.turn;
    p.turn = null;
    p.busy = false;
    if (t && !t.finished) {
      t.finished = true;
      // Pass the reason through: a deliberate stop/shutdown/eviction is
      // terminal, not "the warm path failed early". Without this the caller
      // retries the prompt through a one-shot spawn and the stop button
      // re-runs the very thing it was pressed to cancel.
      const deliberate = p.killReason === "stop" || p.killReason === "shutdown" || p.killReason === "evict"
        || p.killReason === "retire";
      t.handlers.onError?.(
        `warm claude exited (code ${code}${signal ? ", " + signal : ""}): ${p.stderrBuf.trim().slice(0, 300) || "unbekannt"}`,
        deliberate ? { terminal: true, reason: p.killReason } : undefined,
      );
    }
    log("info", "warm_exit", { sid: p.sid, code, signal });
  }

  function emitText(t, txt) {
    const sep = t.newBlock && t.sawText ? "\n\n" : "";
    t.newBlock = false;
    t.sawText = true;
    t.handlers.onChunk?.(sep + txt);
  }

  /** The first output of a turn the CLI started by itself opens it for the caller. */
  function openFollowUp(p, ev) {
    if (ev.parent_tool_use_id) return null; // a background agent talking
    const speaks = ev.type === "stream_event"
      ? ev.event?.type === "content_block_delta" && !!ev.event.delta?.text
      : ev.type === "assistant" && Array.isArray(ev.message?.content)
        && ev.message.content.some((b) => b.type === "tool_use" || (b.type === "text" && b.text));
    if (!speaks || !p.alive || p.selfTurn === "dropped") return null;
    const handlers = onFollowUp?.({ sid: p.sid, model: p.model, readOnly: p.readOnly });
    if (!handlers) { p.selfTurn = "dropped"; return null; }
    p.busy = true;
    p.lastUsed = Date.now();
    p.turn = { handlers, followUp: true, sawDelta: false, finished: false, replyTimer: null, replyArmed: false, hooksRunning: 0 };
    log("info", "warm_follow_up", { sid: p.sid });
    return p.turn;
  }

  function routeEvent(p, line) {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    let t = p.turn;

    if (ev.type === "system" && ev.subtype === "init" && ev.session_id) {
      noteClaudeModel(ev.model);
      p.claudeSessionId = ev.session_id;
      // Every turn opens with an init; without a prompt of ours it is the CLI's.
      if (!t) p.selfTurn = true;
      t?.handlers.onSessionId?.(ev.session_id);
      return;
    }
    if (ev.type === "system" && ev.subtype === "background_tasks_changed" && Array.isArray(ev.tasks)) {
      onBackgroundTasks(p, ev.tasks);
      return;
    }
    if (!t && p.selfTurn) t = openFollowUp(p, ev);
    if (!t && ev.type === "result") { p.selfTurn = false; p.lastUsed = Date.now(); }
    if (!t || t.finished) return;
    if (ev.type === "user" && ev.isReplay) {
      if (t.uuid && ev.uuid === t.uuid) t.taken = true;
      return;
    }
    // Only the model side counts: a stream event, a message, a result, or the
    // CLI's notice that it is retrying the API. Hook and status events come
    // before any request and say nothing about whether one will ever be sent.
    // A result of a turn the CLI queued by itself (background notices on
    // --resume) is not this prompt's activity; it is dropped further down.
    if (t.replyArmed && isModelActivity(ev) && !(ev.type === "result" && isQueuedTurnResult(ev))) { if (t.replyTimer) clearTimeout(t.replyTimer); t.replyTimer = null; t.replyArmed = false; }
    // A hook that runs is the CLI at work (its own timeout applies): while it
    // runs the clock allows hookMaxMs, and it starts over once every hook has
    // answered.
    else if (t.replyArmed && ev.type === "system" && ev.subtype === "hook_started") {
      t.hooksRunning = (t.hooksRunning || 0) + 1;
      armReply(p, t, Math.max(firstReplyMs, hookMaxMs));
    } else if (t.replyArmed && ev.type === "system" && ev.subtype === "hook_response") {
      t.hooksRunning = Math.max(0, (t.hooksRunning || 0) - 1);
      if (!t.hooksRunning) armReply(p, t);
    }

    // A new text block (after a tool call, or a second one in the same
    // message) is its own paragraph. The separator goes in front of its first
    // non-empty delta, so an empty block adds nothing and the deltas inside a
    // block stay exactly as streamed.
    if (ev.type === "stream_event" && ev.event?.type === "content_block_start") {
      if (ev.event.content_block?.type === "text") t.newBlock = true;
      return;
    }
    // Token-level streaming: incremental text deltas.
    if (ev.type === "stream_event" && ev.event?.type === "content_block_delta") {
      const txt = ev.event.delta?.text;
      if (typeof txt === "string" && txt) {
        emitText(t, txt);
        t.sawDelta = true;
      }
      return;
    }
    // Full assistant message: tool-use markers, plus a text fallback if the run
    // emitted no partial deltas at all (keeps output correct either way).
    if (ev.type === "assistant" && ev.message?.content) {
      for (const block of ev.message.content) {
        if (block.type === "tool_use") {
          t.handlers.onToolUse?.(block);
        } else if (block.type === "text" && !t.sawDelta && !ev.parent_tool_use_id && typeof block.text === "string" && block.text) {
          t.newBlock = true;
          emitText(t, block.text);
        }
      }
      return;
    }
    // Tool results come back as a `user` message echoing each tool_use_id — the
    // signal that a step finished. Surface it so the activity panel can flip a
    // running step to done/failed.
    if (ev.type === "user" && ev.message?.content) {
      for (const block of ev.message.content) {
        if (block.type === "tool_result") t.handlers.onToolResult?.(block);
      }
      return;
    }
    if (ev.type === "result") p.selfTurn = false;
    // Unless the CLI had taken the prompt into that turn (it does so when a
    // prompt arrives while its own turn runs): then no other result follows.
    if (ev.type === "result" && isQueuedTurnResult(ev) && !t.followUp && !t.taken) {
      // A turn the CLI queued by itself ended (on --resume: the notifications
      // of background tasks the previous process left behind), not the prompt.
      // Taken as the prompt's end, the turn read as empty, the caller re-ran
      // the prompt through a one-shot spawn with the same --resume id, and two
      // agents worked the same chat while this process went on answering.
      log("info", "warm_queued_result_ignored", { sid: p.sid, origin: String(ev.origin.kind).slice(0, 40) });
      return;
    }
    if (ev.type === "result") {
      // Tool calls the permission policy refused, collected by the CLI. Told
      // to the caller before the turn ends so the notice lands in the answer.
      if (Array.isArray(ev.permission_denials) && ev.permission_denials.length) {
        t.handlers.onPermissionDenied?.(ev.permission_denials.map((d) => d?.tool_name));
      }
      t.finished = true;
      p.busy = false;
      p.lastUsed = Date.now();
      p.turn = null;
      if (ev.is_error) {
        // Terminal: the CLI ran the turn and reported a failure. Without the
        // flag the caller reads this as "warm misbehaved before producing
        // output" and re-runs the prompt through the one-shot path — so a turn
        // that had already executed its tools executes them a second time.
        t.handlers.onError?.(
          ev.result ? String(ev.result).slice(0, 600) : "Claude reported an error",
          { terminal: true, reason: "cli_error" },
        );
      }
      else {
        t.handlers.onUsageEvent?.(ev);
        t.handlers.onDone?.();
      }
      return;
    }
  }

  function onStdout(p, d) {
    p.lastOutAt = Date.now();
    if (!p.firstOutAt) {
      p.firstOutAt = p.lastOutAt;
      if (p.startupTimer) { clearTimeout(p.startupTimer); p.startupTimer = null; }
    }
    p.stdoutBuf += p.outDecoder.write(d);
    // A single event larger than the cap used to be sliced from the FRONT, so
    // the line became invalid JSON and routeEvent dropped it without a word. If
    // that was the `result` event, the turn simply hung until the stall
    // watchdog fired 15 minutes later. Drop it deliberately and say so.
    if (p.stdoutBuf.length > MAX_LINE_BYTES && !p.stdoutBuf.includes("\n")) {
      log("warn", "warm_oversized_line_dropped", { sid: p.sid, bytes: p.stdoutBuf.length });
      p.stdoutBuf = "";
      return;
    }
    // (No slice(-N) here any more: keeping the TAIL of an unterminated line
    // produced invalid JSON that routeEvent then discarded silently. The guard
    // above bounds memory; anything under it is a whole, parsable line.)
    let i;
    while ((i = p.stdoutBuf.indexOf("\n")) !== -1) {
      const line = p.stdoutBuf.slice(0, i).trim();
      p.stdoutBuf = p.stdoutBuf.slice(i + 1);
      if (line) routeEvent(p, line);
    }
  }

  function spawnProc(sid, sess, cwdIn, modelIn, readOnly = false) {
    // defaultCwd was destructured and never used; an undefined cwd meant the
    // child silently inherited the BRIDGE's working directory.
    const cwd = cwdIn || defaultCwd;
    if (!evictIfNeeded()) {
      log("warn", "warm_pool_full", { sid, pool: procs.size, maxWarm });
      return null;
    }
    let targetModel = modelIn || model;
    // Dieselbe Abbildung wie im Prozess-Pfad. Vorher standen hier exakte
    // Vergleiche und dort ein includes(): ein Modell wie "claude-sonnet-4" ging
    // warm unveraendert an --model und wurde nur im One-Shot zu "sonnet".
    targetModel = resolveClaudeModel(targetModel);

    const args = [
      "--print",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--include-partial-messages",
      "--verbose",
      // Says when the CLI takes a prompt, see `taken` in routeEvent.
      "--replay-user-messages",
      // Same policy as the one-shot path (agent-policy.mjs); default
      // bypassPermissions.
      ...getEngine("claude").permissionArgs({ readOnly }),
    ];
    if (targetModel) args.push("--model", targetModel);
    const systemAppend = systemPromptFor ? systemPromptFor(sid) : null;
    if (systemAppend) args.push("--append-system-prompt", systemAppend);

    const resumeId = sess?.claude_session_id;
    if (resumeId) args.push("--resume", resumeId);
    else if (isUuid(sid)) args.push("--session-id", sid);

    const child = spawn(claudeBin, args, {
      cwd,
      env: { ...env, ...(envFor ? envFor(sid) : {}), FORCE_COLOR: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const p = {
      sid, child, alive: true, busy: false,
      lastUsed: Date.now(), lastOutAt: Date.now(),
      claudeSessionId: resumeId || null,
      model: targetModel,
      // Rechte stehen beim Start fest; ein Wechsel heißt neuer Prozess.
      readOnly: !!readOnly,
      stdoutBuf: "", stderrBuf: "", turn: null,
      // Decode across chunk boundaries; a split multi-byte character would
      // otherwise land in the transcript as U+FFFD.
      outDecoder: new StringDecoder("utf8"),
      exitedAt: 0, markExited: null, exited: null,
      firstOutAt: 0, startupTimer: null,
      // Background tasks (key -> first seen), the CLI's own turn, and until
      // when one is expected to start; see hasBackground.
      bgTasks: new Map(), selfTurn: false, followUpUntil: 0,
    };
    if (startupMs > 0) {
      p.startupTimer = setTimeout(() => onStartupTimeout(p), startupMs);
      p.startupTimer.unref?.();
    }
    p.exited = new Promise((resolve) => { p.markExited = resolve; });
    procs.set(sid, p);
    child.stdout.on("data", (d) => onStdout(p, d));
    child.stderr.on("data", (d) => {
      p.stderrBuf += d.toString("utf8");
      if (p.stderrBuf.length > 4000) p.stderrBuf = p.stderrBuf.slice(-4000);
    });
    child.on("exit", (code, signal) => onExit(p, code, signal));
    child.on("error", (e) => { log("error", "warm_proc_error", { sid, err: e.message }); onExit(p, -1, null); });
    log("info", "warm_spawn", { sid, resume: !!resumeId, model: targetModel, pool: procs.size });
    return p;
  }

  /**
   * Run one turn for `sid`. Reuses the warm proc if present, else spawns one.
   * handlers: { onSessionId, onChunk, onToolUse, onToolResult, onPermissionDenied, onUsageEvent, onDone, onError }
   * Returns true if the turn was started, false if the proc was busy.
   */
  function runTurn({ sid, sess, cwd, prompt, model: modelIn, readOnly = false, handlers }) {
    let p = procs.get(sid);
    let targetModel = modelIn || sess?.model || model;
    // Dieselbe Abbildung wie im Prozess-Pfad. Vorher standen hier exakte
    // Vergleiche und dort ein includes(): ein Modell wie "claude-sonnet-4" ging
    // warm unveraendert an --model und wurde nur im One-Shot zu "sonnet".
    targetModel = resolveClaudeModel(targetModel);

    // Busy first: the cwd branch below KILLS the process, and checking busy
    // afterwards meant a concurrent turn with a different cwd silently killed
    // the one already streaming instead of being told the session is busy.
    if (p && p.alive && p.busy) { handlers.onError?.("warm proc busy"); return false; }
    if (!p || !p.alive) p = spawnProc(sid, sess, cwd, targetModel, readOnly);
    // Compare against effective cwd, model and rights. If changed, respawn: a
    // process started with full rights must never run a read-only turn, and
    // a read-only one never a normal turn.
    else if (p.cwd !== (cwd || defaultCwd) || (p.model && targetModel && p.model !== targetModel) || p.readOnly !== !!readOnly) {
      killProc(p, "config_change");
      p = spawnProc(sid, sess, cwd, targetModel, readOnly);
    }
    // Pool saturated with busy procs. Caller falls back / surfaces the error;
    // the turn is not started rather than pushed onto an unbounded pool.
    if (!p) { handlers.onError?.("warm pool exhausted — try again shortly"); return false; }
    p.cwd = cwd || defaultCwd;
    p.model = targetModel;
    if (p.busy) { handlers.onError?.("warm proc busy"); return false; }

    p.busy = true;
    p.lastUsed = Date.now();
    p.lastOutAt = Date.now();
    const turn = { handlers, uuid: randomUUID(), taken: false, sawDelta: false, finished: false, replyTimer: null, replyArmed: false, hooksRunning: 0 };
    p.turn = turn;
    try {
      p.child.stdin.write(
        JSON.stringify({ type: "user", uuid: turn.uuid, message: { role: "user", content: prompt } }) + "\n",
      );
      armReply(p, turn);
    } catch (e) {
      p.turn.finished = true;
      p.busy = false;
      p.turn = null;
      handlers.onError?.("warm stdin write failed: " + e.message);
      return false;
    }
    return true;
  }

  // Interrupting a single turn cleanly isn't supported over stream-json input, so
  // `stop` kills just this session's warm proc (warmth for other sessions stays).
  // The next turn respawns with --resume, preserving conversation context.
  function stop(sid) {
    const p = procs.get(sid);
    if (!p) return false;
    killProc(p, "stop");
    return true;
  }

  /**
   * Stop every process of `sid` — the live one and any still dying from an
   * earlier kill — and resolve once all of them have exited: true, or false if
   * one is still there after `timeoutMs`. For callers that start another
   * process on the same conversation and must not run next to this one.
   */
  async function retire(sid, timeoutMs = 5000) {
    const p = procs.get(sid);
    if (p) killProc(p, "retire");
    const waiting = [...dying].filter((d) => d.sid === sid).map((d) => d.exited);
    if (!waiting.length) return true;
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref?.(); });
    try { return await Promise.race([Promise.all(waiting).then(() => true), timedOut]); }
    finally { clearTimeout(timer); }
  }

  function has(sid) {
    const p = procs.get(sid);
    return !!(p && p.alive);
  }

  /** Processes at work without a turn of ours (see hasBackground). */
  function backgroundCount() { return [...procs.values()].filter(hasBackground).length; }
  function hasBackgroundWork(sid) {
    const p = procs.get(sid);
    return !!p && hasBackground(p);
  }

  function killAll() { for (const p of [...procs.values()]) killProc(p, "shutdown"); }
  function stats() {
    return { warm: procs.size, busy: [...procs.values()].filter((p) => p.busy).length };
  }

  return { runTurn, stop, retire, has, backgroundCount, hasBackgroundWork, killAll, stats };
}
