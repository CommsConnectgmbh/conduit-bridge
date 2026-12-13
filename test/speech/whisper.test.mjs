import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { encodeWav } from "../../src/speech-wav.mjs";

const root = await mkdtemp(join(tmpdir(), "conduit-whisper-"));
process.env.CONDUIT_MODELS_DIR = join(root, "models");
process.env.CONDUIT_SPEECH_RUNTIME_DIR = join(root, "runtime");
const { createSpeechService, SpeechError } = await import("../../src/speech-service.mjs");
const { RUNTIME_DIR, support } = await import("../../src/speech-runtime.mjs");
const { CATALOG, modelDir, modelPath } = await import("../../src/speech-models.mjs");
const wav = encodeWav(new Float32Array(4000), 8000);

test.after(() => rm(root, { recursive: true, force: true }));

const UNIX = { skip: process.platform === "win32" };
const configKeys = ["SERVER", "MODEL", "VAD_MODEL", "WORDS_FILE"].map((key) => "CONDUIT_STT_" + key);
const logsFor = (logs, event) => logs.filter(([, name]) => name === event);

function speech(t, config = {}, whisperTimeouts = {}) {
  const clean = Object.fromEntries(configKeys.map((key) => [key, process.env[key]]));
  const logs = [];
  try {
    for (const key of configKeys) {
      if (config[key] === undefined) delete process.env[key];
      else process.env[key] = config[key];
    }
    const svc = createSpeechService({ whisperTimeouts, log: (...entry) => logs.push(entry) });
    t.after(() => svc.close());
    return { svc, logs };
  } finally {
    for (const [key, value] of Object.entries(clean)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function until(check) {
  const deadline = Date.now() + 10_000;
  do {
    const result = await check();
    if (result) return result;
    await wait(10);
  } while (Date.now() < deadline);
  throw new Error("condition was not met");
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function fixture(t, initialMode = "text", text = "  Guten\n Tag!\t") {
  const dir = await mkdtemp(join(root, "fixture-"));
  const server = join(dir, "whisper-server");
  const model = join(dir, "model.bin");
  const vad = join(dir, "vad.bin");
  const config = { CONDUIT_STT_SERVER: server, CONDUIT_STT_MODEL: model };
  const setMode = async (mode, body = "") => {
    const next = join(dir, "mode-next.json");
    await writeFile(next, JSON.stringify({ mode, body }));
    await rename(next, join(dir, "mode.json"));
  };
  await Promise.all([setMode(initialMode, text), writeFile(model, ""), writeFile(vad, "")]);
  await writeFile(server, String.raw`#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const file = (name) => path.join(__dirname, name);
const append = (name, entry) => fs.appendFileSync(file(name), JSON.stringify(entry) + "\n");
const mode = () => JSON.parse(fs.readFileSync(file("mode.json"), "utf8"));
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
append("starts", { pid: process.pid, port, args });
if (mode().mode === "exit") process.exit(1);
let slowQueue = Promise.resolve();
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const form = await new Response(Buffer.concat(chunks), {
    headers: { "content-type": req.headers["content-type"] },
  }).formData();
  append("requests", {
    method: req.method, path: req.url, prompt: form.get("prompt"), format: form.get("response_format"),
    type: form.get("file").type, wav: Buffer.from(await form.get("file").arrayBuffer()).toString("base64"),
  });
  const { mode: action, body } = mode();
  if (action === "hang") return;
  if (action === "slow") {
    slowQueue = slowQueue.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, 750));
      res.end(body);
    });
    return;
  }
  if (action === "status") { res.writeHead(Number(body), { location: "/redirected" }).end("private response"); return; }
  res.end(body);
});
server.on("error", () => { console.error("couldn't bind to server socket"); process.exit(1); });
function listen() {
  server.listen(port, "127.0.0.1", () => {
    process.stderr.write("private child output ".repeat(10000));
    process.stdout.write("whisper server list");
    setTimeout(() => process.stdout.write("ening at http://127.0.0.1:" + port + "\n"), 10);
  });
}
if (mode().mode === "hold") {
  const timer = setInterval(() => {
    if (mode().mode !== "hold") { clearInterval(timer); listen(); }
  }, 10);
} else listen();
setInterval(() => {
  if (mode().mode === "release") server.close();
}, 10);
`, { mode: 0o755 });
  const entries = async (name) => {
    const data = await readFile(join(dir, name), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    return data.trim().split("\n").filter(Boolean).map(JSON.parse);
  };
  return { config, vad, setMode, starts: () => entries("starts"), requests: () => entries("requests") };
}

async function listening(t, port) {
  let connections = 0;
  let received = 0;
  const server = createServer((_, res) => res.end("foreign receiver"));
  server.on("connection", (socket) => {
    connections++;
    socket.on("data", (chunk) => { received += chunk.length; });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { connections: () => connections, received: () => received };
}

const ready = (svc) => until(() => svc.status().ready.stt.includes("de"));
const unavailable = (error) => error instanceof SpeechError && error.status === 409
  && error.message === "speech recognition is not installed";

test("Whisper preloads its own server and transcribes a validated WAV", UNIX, async (t) => {
  const { config, vad, starts, requests } = await fixture(t);
  const { svc, logs } = speech(t, { ...config, CONDUIT_STT_VAD_MODEL: vad });
  await ready(svc);
  const [{ pid, port, args }] = await starts();
  assert.ok(alive(pid));
  assert.deepEqual(args, [
    "-m", config.CONDUIT_STT_MODEL, "-l", "de", "--suppress-nst", "--host", "127.0.0.1",
    "--port", String(port), "--vad", "-vm", vad,
  ]);
  assert.equal(svc.status().runtime.stt.available, true);
  assert.equal(svc.status().models.find((m) => m.kind === "stt").installed, false);
  const { ms, ...result } = await svc.transcribe(wav);
  assert.ok(Number.isFinite(ms) && ms >= 0);
  assert.deepEqual(result, { text: "Guten Tag!", seconds: 0.5 });
  await assert.rejects(svc.transcribe(Buffer.alloc(100)), { status: 400 });
  await assert.rejects(svc.transcribe(encodeWav(new Float32Array(126 * 8000), 8000)), { status: 400 });
  assert.deepEqual(await requests(), [{
    method: "POST", path: "/inference", format: "text", prompt: null, type: "audio/wav", wav: wav.toString("base64"),
  }]);
  assert.deepEqual(logs, []);
  svc.close();
  await until(() => !alive(pid));
});

test("Whisper caps the vocabulary and omits a missing file", UNIX, async (t) => {
  const { config, requests } = await fixture(t);
  const wordsFile = join(root, "words.txt");
  await writeFile(wordsFile, " # Kommentar\r\n\r\n ÖPNV \r\n ONNX Runtime\r\n" + "𐐀".repeat(700));
  const { svc } = speech(t, { ...config, CONDUIT_STT_WORDS_FILE: wordsFile });
  await ready(svc);
  await svc.transcribe(wav);
  assert.equal((await requests())[0].prompt, "ÖPNV, ONNX Runtime, " + "𐐀".repeat(680));
  await rm(wordsFile);
  await svc.transcribe(wav);
  assert.equal((await requests())[1].prompt, null);
});

test("a concurrent recording gets its full inference deadline after the first", UNIX, async (t) => {
  const { config, starts, requests } = await fixture(t, "slow", "Erkannt");
  const { svc } = speech(t, config, { inferenceMs: 1250 });
  await ready(svc);
  const results = await Promise.all([svc.transcribe(wav), svc.transcribe(wav)]);
  assert.deepEqual(results.map(({ text }) => text), ["Erkannt", "Erkannt"]);
  assert.equal((await requests()).length, 2);
  assert.equal((await starts()).length, 1);
});

test("Whisper filters only whole unwanted transcripts", UNIX, async (t) => {
  const { config, setMode } = await fixture(t);
  const wordsFile = join(root, "echo.txt");
  await writeFile(wordsFile, "Alpha\nBeta\nGamma\nDelta\n");
  const { svc, logs } = speech(t, { ...config, CONDUIT_STT_WORDS_FILE: wordsFile });
  await ready(svc);
  for (const [input, expected] of [
    ["♪ ...", ""], ["[Musik] (Stille) *Beifall*", ""], ["Amen.", ""], ["Vielen\nDank!", ""],
    ["Untertitel der Amara.org-Community", ""], ["Untertitel: Amara.org", ""], ["Untertitel...", ""],
    ["Untertitelung des ZDF, 2020", ""], ["Untertitelung im Auftrag des ZDF.", ""],
    ["ALPHA. Beta, Gamma delta.", ""], ["Alpha Beta Gamma", "Alpha Beta Gamma"],
    ["Alpha Beta Gamma Delta heute.", "Alpha Beta Gamma Delta heute."],
    ["Vielen Dank für deine Hilfe!", "Vielen Dank für deine Hilfe!"],
    ["Untertitel einschalten.", "Untertitel einschalten."], ["[Musik] Hallo", "[Musik] Hallo"],
    ["42", "42"],
  ]) {
    await setMode("text", input);
    assert.equal((await svc.transcribe(wav)).text, expected, input);
  }
  assert.deepEqual(logs, []);
});

test("with voice activity detection short phrases are speech", UNIX, async (t) => {
  const { config, setMode } = await fixture(t);
  const vadModel = join(root, "vad.bin");
  await writeFile(vadModel, "vad");
  const { svc } = speech(t, { ...config, CONDUIT_STT_VAD_MODEL: vadModel });
  await ready(svc);
  for (const [input, expected] of [["Amen.", "Amen."], ["Vielen Dank!", "Vielen Dank!"], ["[Musik]", ""]]) {
    await setMode("text", input);
    assert.equal((await svc.transcribe(wav)).text, expected, input);
  }
});

test("Whisper rejects redirects, oversized responses and non-200 responses", UNIX, async (t) => {
  const { config, setMode, requests } = await fixture(t, "status", "307");
  const { svc, logs } = speech(t, config);
  await ready(svc);
  await assert.rejects(svc.transcribe(wav), unavailable);
  await setMode("status", "201");
  await assert.rejects(svc.transcribe(wav), unavailable);
  await setMode("text", "ä".repeat(32 * 1024) + "x");
  await assert.rejects(svc.transcribe(wav), unavailable);
  assert.deepEqual((await requests()).map(({ path }) => path), Array(3).fill("/inference"));
  assert.deepEqual(logs, Array(3).fill(["warn", "speech_whisper_failed", {}]));
});

test("a conflicting listener receives no connection or data before or after a failed bind", UNIX, async (t) => {
  const { config, starts, setMode } = await fixture(t, "hold");
  const { svc } = speech(t, config, { restartMs: 200 });
  const { port, pid } = await until(async () => (await starts())[0]);
  const foreign = await listening(t, port);
  assert.deepEqual(svc.status().ready.stt, []);
  await assert.rejects(svc.transcribe(wav), unavailable);
  await setMode("text", "Neu gestartet");
  await until(() => !alive(pid));
  await ready(svc);
  assert.equal((await svc.transcribe(wav)).text, "Neu gestartet");
  assert.equal(foreign.connections(), 0);
  assert.equal(foreign.received(), 0);
});

test("a replacement listener after readiness receives no HTTP bytes", UNIX, async (t) => {
  const { config, starts, setMode } = await fixture(t);
  const { svc } = speech(t, config);
  await ready(svc);
  const [{ port, pid }] = await starts();
  await setMode("release");
  await until(async () => {
    // Binding temporarily is enough to observe that the fixture released it.
    const probe = createServer().listen(port, "127.0.0.1");
    try {
      await once(probe, "listening");
      await new Promise((resolve) => probe.close(resolve));
      return true;
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      return false;
    }
  });
  const foreign = await listening(t, port);
  assert.ok(alive(pid));
  await assert.rejects(svc.transcribe(wav), unavailable);
  assert.equal(foreign.connections(), 1);
  assert.equal(foreign.received(), 0);
});

test("Whisper falls back during backoff and restarts a dead child", UNIX, async (t) => {
  const { config, starts } = await fixture(t);
  const { svc } = speech(t, config, { restartMs: 300 });
  await ready(svc);
  const [{ pid }] = await starts();
  process.kill(pid, "SIGKILL");
  await until(() => !svc.status().ready.stt.includes("de"));
  await assert.rejects(svc.transcribe(wav), unavailable);
  await ready(svc);
  assert.notEqual((await starts())[1].pid, pid);
  assert.equal((await svc.transcribe(wav)).text, "Guten Tag!");
});

test("a child that hangs at startup is killed and restarted", UNIX, async (t) => {
  const { config, starts, setMode } = await fixture(t, "hold");
  const { svc, logs } = speech(t, config, { startupMs: 500, restartMs: 300 });
  const { pid } = await until(async () => (await starts())[0]);
  await assert.rejects(svc.transcribe(wav), unavailable);
  await until(() => logsFor(logs, "speech_whisper_child_stopped").length);
  assert.equal(alive(pid), false);
  await setMode("text", "Wieder bereit");
  await ready(svc);
  assert.equal((await svc.transcribe(wav)).text, "Wieder bereit");
});

test("an inference timeout kills the child and close cancels the queued restart", UNIX, async (t) => {
  const { config, starts, requests } = await fixture(t, "hang");
  const { svc, logs } = speech(t, config, { inferenceMs: 500, restartMs: 350 });
  await ready(svc);
  const [{ pid }] = await starts();
  await assert.rejects(svc.transcribe(wav), unavailable);
  assert.equal((await requests()).length, 1);
  await until(() => logsFor(logs, "speech_whisper_child_stopped").length);
  svc.close();
  await wait(400);
  assert.equal(alive(pid), false);
  assert.equal((await starts()).length, 1);
});

test("exiting the bridge process kills a running Whisper child", UNIX, async (t) => {
  const { config, starts } = await fixture(t);
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createSpeechService } from ${JSON.stringify(new URL("../../src/speech-service.mjs", import.meta.url).href)};
    createSpeechService();
    process.stdin.resume();
    process.stdin.once("end", () => process.exit(0));
  `], { env: { ...process.env, ...config }, stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.stdin.end(); });
  const { pid } = await until(async () => (await starts())[0]);
  const exit = once(parent, "exit");
  parent.stdin.end();
  assert.deepEqual(await exit, [0, null]);
  await until(() => !alive(pid));
});

test("a pending Whisper restart leaves an otherwise idle process free to exit", UNIX, async (t) => {
  const { config, starts } = await fixture(t, "exit");
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createSpeechService } from ${JSON.stringify(new URL("../../src/speech-service.mjs", import.meta.url).href)};
    createSpeechService({ whisperTimeouts: { restartMs: 30000 } });
  `], { env: { ...process.env, ...config }, stdio: "ignore" });
  t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill(); });
  assert.deepEqual(await once(parent, "exit", { signal: AbortSignal.timeout(10_000) }), [0, null]);
  assert.equal((await starts()).length, 1);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`the real bridge's ${signal} shutdown ends Whisper`, UNIX, async (t) => {
    const { config, starts } = await fixture(t);
    const dir = await mkdtemp(join(root, "bridge-"));
    const port = await newTestPort();
    const pairPort = await newTestPort();
    const parent = spawn(process.execPath, [fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
      env: {
        ...config, PATH: process.env.PATH, HOME: dir, BRIDGE_PORT: String(port), PAIR_PORT: String(pairPort),
        PAIR_PUBLIC_HOST: "whisper.example", PAIR_OWNER_EMAIL: "owner@example.com",
        DB_DIR: join(dir, "db"), LOG_DIR: join(dir, "logs"), PASTE_DIR: join(dir, "paste"), CLAUDE_CWD: dir,
        CONDUIT_SELFUPDATE: "0", CONDUIT_WARM: "0", CONDUIT_JOURNAL: "0",
      },
      stdio: "ignore",
    });
    t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill(); });
    await until(async () => {
      try { return (await fetch(`http://127.0.0.1:${port}/healthz`)).ok; } catch { return false; }
    });
    const { pid } = await until(async () => (await starts())[0]);
    const exit = once(parent, "exit", { signal: AbortSignal.timeout(10_000) });
    assert.ok(parent.kill(signal));
    assert.deepEqual(await exit, [0, null]);
    await until(() => !alive(pid));
  });
}

async function newTestPort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("missing and invalid configuration keep Whisper disabled", async (t) => {
  const off = speech(t);
  assert.deepEqual(off.svc.status().ready.stt, []);
  await assert.rejects(off.svc.transcribe(wav), unavailable);
  assert.deepEqual(off.logs, []);
  const file = join(root, "not-executable");
  await writeFile(file, "");
  for (const config of [
    { CONDUIT_STT_SERVER: "relative", CONDUIT_STT_MODEL: file },
    ...(process.platform !== "win32" ? [{ CONDUIT_STT_SERVER: file, CONDUIT_STT_MODEL: file }] : []),
    { CONDUIT_STT_SERVER: root, CONDUIT_STT_MODEL: file },
    { CONDUIT_STT_MODEL: file },
  ]) {
    const { svc, logs } = speech(t, config);
    await assert.rejects(svc.transcribe(wav), unavailable);
    assert.deepEqual(logs, [["warn", "speech_whisper_config_invalid", {}]]);
  }
});

test("an unavailable or failing Whisper falls back to installed Parakeet", {
  skip: !support.stt || process.platform === "win32",
}, async (t) => {
  const model = CATALOG.find((m) => m.kind === "stt");
  await mkdir(modelDir(model.id), { recursive: true });
  for (const file of model.files) {
    const path = modelPath(model.id, file.name);
    await writeFile(path, "");
    await truncate(path, file.size);
  }
  const stub = join(RUNTIME_DIR, "node_modules", "sherpa-onnx-node");
  await mkdir(stub, { recursive: true });
  await writeFile(join(stub, "index.js"), `
    exports.OfflineRecognizer = {
      async createAsync() {
        return {
          createStream() { return { acceptWaveform(audio) { this.audio = audio; } }; },
          async decodeAsync({ audio }) { return { text: 'Parakeet ' + audio.sampleRate }; },
        };
      },
    };
  `);
  await writeFile(join(RUNTIME_DIR, ".verified"), "");
  const { config, requests, setMode } = await fixture(t, "hold");
  const { svc, logs } = speech(t, config);
  assert.deepEqual(svc.status().ready.stt, model.langs);
  const check = async () => {
    const { ms, ...result } = await svc.transcribe(wav);
    assert.ok(Number.isFinite(ms) && ms >= 0);
    assert.deepEqual(result, { text: "Parakeet 8000", seconds: 0.5 });
  };
  await check();
  assert.equal((await requests()).length, 0);
  await setMode("status", "503");
  // Parakeet already reports German, so observe Whisper's POST on fallback.
  await until(async () => {
    await check();
    return (await requests()).length > 0;
  });
  assert.equal((await requests()).length, 1);
  assert.deepEqual(logs, [["warn", "speech_whisper_failed", {}]]);
});
