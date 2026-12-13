import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { request } from "node:http";
import { createConnection, createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const TIMEOUT_MS = 30_000;
const LOOPBACK = "127.0.0.1";
const run = promisify(execFile);
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_PROMPT_CHARS = 700;
const ANNOTATIONS = /^(?:(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*)\s*)+$/u;
const CREDITS = /^untertitel(?:ung)?(?:\s*:\s*.*|\s+(?:von|der|des|durch|im auftrag)\s+.+)?[.!?…]*$/iu;

async function loadPrompt(path, log) {
  if (!path) return "";
  try {
    const terms = (await readFile(path, "utf8")).split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    return [...terms.join(", ")].slice(0, MAX_PROMPT_CHARS).join("").trimEnd();
  } catch (error) {
    if (error.code !== "ENOENT") log("warn", "speech_whisper_words_unreadable", {});
    return "";
  }
}

// Without voice activity detection whisper invents these for noise; with it
// they are what the user said.
const PHRASES = /^(?:amen|vielen dank)[.!?…]*$/iu;

function cleanTranscript(body, prompt, vad) {
  const text = body.replace(/\s+/gu, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(text) || ANNOTATIONS.test(text)
    || (!vad && PHRASES.test(text)) || CREDITS.test(text)) return "";
  const words = (value) => value.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) || [];
  const promptWords = words(prompt);
  return promptWords.length >= 4 && words(text).join(" ") === promptWords.join(" ") ? "" : text;
}

async function freePort() {
  const reservation = createServer();
  reservation.listen(0, LOOPBACK);
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  return port;
}

// The bridge's environment holds credentials the recognizer has no use for.
function childEnv() {
  const env = { _STDBUF_O: "L" };
  for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "LANG"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function checkFile(path, mode) {
  if (!path || !isAbsolute(path) || !statSync(path).isFile()) throw new Error("invalid file");
  accessSync(path, mode);
}

async function linuxOwnsSocket(pid, port, clientPort, signal) {
  const endpoint = (value) => `0100007F:${value.toString(16).toUpperCase().padStart(4, "0")}`;
  const local = endpoint(port);
  const remote = endpoint(clientPort);
  const proc = `/proc/${pid}`;
  const fd = `${proc}/fd`;
  // The TCP handshake can complete before the child's accept() exposes an fd.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await sleep(10, undefined, { signal });
    const connections = await readFile(`${proc}/net/tcp`, { encoding: "utf8", signal });
    const inode = connections.split("\n").map((line) => line.trim().split(/\s+/u))
      .find(([, from, to, state]) => from === local && to === remote && state === "01")?.[9];
    if (!inode || inode === "0") continue;
    const targets = await Promise.all((await readdir(fd)).map((file) => readlink(`${fd}/${file}`).catch(() => null)));
    if (targets.includes(`socket:[${inode}]`)) return true;
  }
  return false;
}

// Verify the exact connected socket before writing any HTTP bytes. The child
// can die between printing its ready line and a later TCP connect.
async function childOwnsSocket(pid, port, clientPort, signal) {
  const local = `${LOOPBACK}:${port}`;
  const remote = `${LOOPBACK}:${clientPort}`;
  if (process.platform === "darwin") {
    const { stdout } = await run("/usr/sbin/lsof", [
      "-nP", "-a", "-p", String(pid), "-i4TCP", "-sTCP:ESTABLISHED", "-Fn",
    ], { signal });
    return stdout.split("\n").includes(`n${local}->${remote}`);
  }
  if (process.platform === "linux") {
    return linuxOwnsSocket(pid, port, clientPort, signal);
  }
  if (process.platform === "win32") {
    const netstat = join(process.env.SystemRoot || "C:\\Windows", "System32", "netstat.exe");
    const { stdout } = await run(netstat, ["-ano", "-p", "tcp"], { signal, windowsHide: true });
    return stdout.split("\n").some((line) => {
      const [proto, from, to, , owner] = line.trim().split(/\s+/u);
      return proto === "TCP" && from === local && to === remote && owner === String(pid);
    });
  }
  return false;
}

function infer(socket, wav, prompt, signal) {
  const boundary = `conduit-${randomBytes(16).toString("hex")}`;
  const field = (name, value) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const fields = field("response_format", "text") + (prompt ? field("prompt", prompt) : "");
  const head = Buffer.from(fields + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: LOOPBACK,
      port: socket.remotePort,
      path: "/inference",
      method: "POST",
      createConnection: () => socket,
      signal,
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": head.length + wav.length + tail.length,
      },
    }, async (res) => {
      try {
        if (res.statusCode !== 200) throw new Error("unexpected status");
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) throw new Error("response too large");
          chunks.push(chunk);
        }
        resolve(Buffer.concat(chunks, size).toString("utf8"));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on("error", reject);
    req.write(head);
    req.write(wav);
    req.end(tail);
  });
}

export function createWhisperStt({
  server, model, vadModel, wordsFile, log,
  timeouts: { startupMs = TIMEOUT_MS, inferenceMs = TIMEOUT_MS, restartMs = 250 } = {},
}) {
  if (!server && !model && !vadModel) return null;
  try {
    checkFile(server, constants.R_OK | constants.X_OK);
    checkFile(model, constants.R_OK);
    if (vadModel) checkFile(vadModel, constants.R_OK);
  } catch {
    log("warn", "speech_whisper_config_invalid", {});
    return null;
  }

  let closed = false;
  let current = null;
  let retry = null;
  let delay = restartMs;
  let queue = Promise.resolve();

  function scheduleRestart() {
    if (closed) return;
    retry = setTimeout(() => {
      retry = null;
      void start();
    }, delay);
    delay = Math.min(delay * 2, 30_000);
    retry.unref();
  }

  function stop(worker) {
    clearTimeout(worker.timer);
    worker.abort.abort();
    worker.child.kill("SIGKILL");
  }

  async function start() {
    try {
      const port = await freePort();
      if (closed) return;
      const args = ["-m", model, "-l", "de", "--suppress-nst", "--host", LOOPBACK, "--port", String(port)];
      if (vadModel) args.push("--vad", "-vm", vadModel);
      const child = spawn(server, args, {
        stdio: ["ignore", "pipe", "pipe"],
        // Darwin libc otherwise buffers whisper-server's printf when piped.
        env: childEnv(),
        windowsHide: true,
      });
      const worker = { child, port, ready: false, abort: new AbortController(), timer: null };
      current = worker;
      worker.timer = setTimeout(() => stop(worker), startupMs);
      worker.timer.unref();

      const readyLine = `whisper server listening at http://${LOOPBACK}:${port}`;
      let suffix = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (worker.ready || worker.abort.signal.aborted) return;
        const lines = (suffix + chunk).split("\n");
        const last = lines.pop();
        // Keep only a potential prefix of the expected line.
        suffix = last.length > readyLine.length + 1 ? "\0" : last;
        if (lines.some((line) => line.replace(/\r$/u, "") === readyLine)) {
          worker.ready = true;
          clearTimeout(worker.timer);
        }
      });
      child.stderr.resume();
      child.on("error", () => {});
      child.once("exit", () => worker.abort.abort());
      child.once("close", () => {
        clearTimeout(worker.timer);
        worker.abort.abort();
        current = null;
        if (!closed) log("warn", "speech_whisper_child_stopped", {});
        scheduleRestart();
      });
    } catch {
      if (!closed) log("warn", "speech_whisper_start_failed", {});
      scheduleRestart();
    }
  }

  function ready() {
    return !!current?.ready && !current.abort.signal.aborted && current.child.exitCode === null
      && current.child.signalCode === null;
  }

  function transcribe(wav) {
    if (!ready()) return null;
    const worker = current;
    // whisper-server serializes inference internally. Start each deadline
    // only once the previous request has finished, so queue time can't kill it.
    const job = queue.then(() => transcribeWith(worker, wav));
    queue = job.catch(() => {});
    return job;
  }

  async function transcribeWith(worker, wav) {
    if (worker !== current || !ready()) return null;
    const started = Date.now();
    const prompt = await loadPrompt(wordsFile, log);
    if (worker !== current || !ready()) return null;
    const timeout = AbortSignal.timeout(inferenceMs);
    const signal = AbortSignal.any([timeout, worker.abort.signal]);
    const socket = createConnection({ host: LOOPBACK, port: worker.port, signal });
    socket.on("error", () => {});
    let verified = false;
    try {
      await once(socket, "connect", { signal });
      if (!await childOwnsSocket(worker.child.pid, worker.port, socket.localPort, signal)) {
        throw new Error("unexpected socket owner");
      }
      signal.throwIfAborted();
      verified = true;
      const body = await infer(socket, wav, prompt, signal);
      delay = restartMs;
      return { text: cleanTranscript(body, prompt, !!vadModel), ms: Date.now() - started };
    } catch (error) {
      if ((!verified || timeout.aborted) && !worker.abort.signal.aborted) stop(worker);
      throw error;
    } finally {
      socket.destroy();
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    process.removeListener("exit", close);
    clearTimeout(retry);
    if (current && !current.abort.signal.aborted) stop(current);
  }

  process.once("exit", close);
  void start();
  return { ready, transcribe, close };
}
