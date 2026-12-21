// One run of a model on this machine (Ollama), for automations with
// `"engine": "local"`.
// The text holds other people's mail, calendar and CRM entries; with this
// engine it does not leave the machine:
//
//   - fixed loopback address, no redirects. OLLAMA_HOST and every other
//     environment variable are ignored on purpose: the service may be moved
//     for ordinary chats, never for this one;
//   - before any text is sent, the service must describe an on-device model
//     with sufficient context and confirm that cloud processing is disabled
//     on the same connection that will carry the prompt;
//   - nothing falls back to another engine. If this fails, the run fails.
//
// Same contract as runIsolatedClaude (isolated-claude.mjs): no tools, resolves
// and never rejects, and a run that did not end cleanly keeps no text.

import { Agent, request } from "node:http";
import { json } from "node:stream/consumers";
import { MAX_ANSWER_CHARS, SUMMARIZE_DEADLINE_MS } from "./isolated-claude.mjs";

export const LOCAL_ORIGIN = "http://127.0.0.1:11434";
export function requestLocal(url, { method, signal, headers, body, agent = new Agent(), acceptSocket }) {
  if (new URL(url).origin !== LOCAL_ORIGIN) throw new Error("Ollama requests must use the fixed loopback origin");
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method, signal, agent,
      headers: body === undefined ? headers : { ...headers, "content-length": Buffer.byteLength(body) },
    }, (res) => resolve({ status: res.statusCode, body: res, json: () => json(res) }));
    req.on("error", reject);
    if (!acceptSocket) { req.end(body); return; }
    // Wait for the agent to assign the socket before handing Node any data.
    req.once("socket", (socket) => {
      if (socket.destroyed || !acceptSocket(socket)) {
        req.destroy(new RunError("local_unavailable", "connection_changed"));
      } else {
        req.end(body);
      }
    });
  });
}

const CHECK_TIMEOUT_MS = 10_000;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 6000;
const TEMPLATE_TOKEN_RESERVE = 1024;
const MIN_CONTEXT = 16_384;
const MAX_CONTEXT = 131_072;
const NAME_RE = /^[a-z0-9][a-z0-9._:/-]{0,179}$/i;

/** A model name that may be configured. Cloud models are named as such. */
export function isLocalModelName(name) {
  return typeof name === "string" && NAME_RE.test(name) && !/cloud/i.test(name);
}

/**
 * Budget one token per UTF-8 byte instead of assuming language text will
 * compress. Leave space for the chat template and generated answer.
 */
export function contextFor(bytes) {
  const need = bytes + TEMPLATE_TOKEN_RESERVE + MAX_OUTPUT_TOKENS;
  const ctx = Math.max(MIN_CONTEXT, Math.ceil(need / 8192) * 8192);
  return ctx > MAX_CONTEXT ? null : ctx;
}

class RunError extends Error {
  constructor(cls, problem) { super(problem); this.cls = cls; this.problem = problem; }
}

/**
 * Run once. Resolves (never rejects) with
 *   { ok, text, truncated, usage: {in,out}|null, durationMs, errorClass, problems }
 * errorClass ∈ null | "local_unavailable" | "summarize_timeout" | "summarize_failed" | "stopped".
 */
export async function runIsolatedLocal({ model, input, deadlineMs = SUMMARIZE_DEADLINE_MS, maxChars = MAX_ANSWER_CHARS,
  onText = null, register = null, fetchFn = requestLocal, now = Date.now }) {
  const started = now();
  const ac = new AbortController();
  // The agent bypasses proxy settings and is private to this run.
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let checkedSocket;
  const acceptSocket = (socket) => (checkedSocket ??= socket) === socket;
  // Why the run was aborted; the first reason stays.
  let aborted = null;
  const abort = (cls) => { if (!aborted) { aborted = cls; ac.abort(); } };
  const handle = { stop: () => abort("stopped"), killNow: () => abort("stopped") };
  const deadline = setTimeout(() => abort("summarize_timeout"), deadlineMs);

  const post = (path, body, signal) => fetchFn(LOCAL_ORIGIN + path, {
    method: "POST", redirect: "error", signal, agent, acceptSocket, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const get = (path, signal) => fetchFn(LOCAL_ORIGIN + path, { method: "GET", redirect: "error", signal, agent, acceptSocket });

  let text = "";
  let usage = null;
  let errorClass = null;
  let problems = [];
  try {
    register?.(handle, true);
    if (!isLocalModelName(model)) throw new RunError("local_unavailable", "not_local");
    const numCtx = contextFor(Buffer.byteLength(input));
    if (numCtx === null) throw new RunError("summarize_failed", "input_too_long");
    await checkRunsHere(model, numCtx, post, ac.signal);
    await checkCloudDisabled(get, ac.signal);
    ac.signal.throwIfAborted();
    let res;
    try {
      res = await post("/api/chat", {
        model, stream: true, think: false, truncate: false, shift: false,
        messages: [{ role: "user", content: input }],
        options: { temperature: 0.2, num_ctx: numCtx, num_predict: MAX_OUTPUT_TOKENS },
      }, ac.signal);
    } catch (e) {
      if (e instanceof RunError) throw e;
      throw new RunError("local_unavailable", "unreachable");
    }
    if (res.status !== 200 || !res.body) throw new RunError("local_unavailable", "refused");
    const end = await readAnswer(res.body, (delta) => {
      if (text.length + delta.length > maxChars) throw new RunError("summarize_failed", "answer_too_long");
      text += delta;
    });
    const tin = end.prompt_eval_count, tout = end.eval_count;
    // Without the counts nobody can tell whether the whole input was read.
    if (!Number.isInteger(tin) || !Number.isInteger(tout)) throw new RunError("summarize_failed", "no_counts");
    if (tin + tout >= numCtx) throw new RunError("summarize_failed", "context_full");
    if (!text.trim()) throw new RunError("summarize_failed", "empty");
    usage = { in: tin, out: tout };
    ac.signal.throwIfAborted();
  } catch (e) {
    errorClass = aborted || (e instanceof RunError ? e.cls : "summarize_failed");
    problems = [aborted ? "aborted" : e instanceof RunError ? e.problem : "broken_stream"];
    // Closes the connection, which ends the computation in the service too.
    ac.abort();
    text = ""; usage = null;
  } finally {
    clearTimeout(deadline);
    agent.destroy();
    register?.(handle, false);
  }
  if (!errorClass) onText?.(text);
  return { ok: !errorClass, text, truncated: false, usage, durationMs: now() - started, errorClass, problems };
}

/** The service must say that this model is stored and computed here. */
async function checkRunsHere(model, numCtx, post, signal) {
  let info;
  try {
    const res = await post("/api/show", { model }, AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]));
    if (res.status !== 200) throw new Error("status");
    info = await res.json();
  } catch { throw new RunError("local_unavailable", "unreachable"); }
  if (!info || typeof info !== "object" || isRemote(info) || !info.details?.parameter_size
    || !Array.isArray(info.capabilities) || !info.capabilities.includes("completion")) {
    throw new RunError("local_unavailable", "not_local");
  }
  const metadata = info.model_info;
  const architecture = metadata?.["general.architecture"];
  const limit = typeof architecture === "string" && architecture ? metadata[`${architecture}.context_length`] : undefined;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RunError("local_unavailable", "context_unknown");
  if (limit < numCtx) throw new RunError("local_unavailable", "context_too_small");
}

async function checkCloudDisabled(get, signal) {
  try {
    const res = await get("/api/status", AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]));
    if (res.status === 200 && (await res.json())?.cloud?.disabled === true) return;
  } catch (e) {
    if (e instanceof RunError) throw e;
    // Missing or unverifiable status is treated like enabled cloud.
  }
  throw new RunError("local_unavailable", "cloud_not_disabled");
}

function isRemote(record) {
  return Object.hasOwn(record, "remote_model") || Object.hasOwn(record, "remote_host");
}

/** Reads the NDJSON answer. Returns the final object, throws on anything else. */
async function readAnswer(body, addText) {
  const decoder = new TextDecoder();
  let buf = "";
  let end = null;
  const feed = (line) => {
    if (line.length > MAX_LINE_CHARS) throw new RunError("summarize_failed", "unreadable_output");
    if (!line.trim()) return;
    if (end) throw new RunError("summarize_failed", "output_after_end");
    let ev;
    try { ev = JSON.parse(line); } catch { throw new RunError("summarize_failed", "unreadable_output"); }
    if (!ev || typeof ev !== "object" || ev.error) throw new RunError("summarize_failed", "service_error");
    if (isRemote(ev)) throw new RunError("local_unavailable", "not_local");
    // No tool was offered, so a call to one is not an answer.
    if (ev.message?.tool_calls?.length) throw new RunError("summarize_failed", "tool_call");
    if (typeof ev.message?.content === "string") addText(ev.message.content);
    if (ev.done === true) {
      if (ev.done_reason !== "stop") throw new RunError("summarize_failed", ev.done_reason === "length" ? "answer_too_long" : "not_finished");
      end = ev;
    }
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); feed(line); }
    if (buf.length > MAX_LINE_CHARS) throw new RunError("summarize_failed", "unreadable_output");
  }
  feed(buf + decoder.decode());
  if (!end) throw new RunError("summarize_failed", "not_finished");
  return end;
}
