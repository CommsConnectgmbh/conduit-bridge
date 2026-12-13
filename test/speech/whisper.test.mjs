import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeWav } from "../../src/speech-wav.mjs";

const root = await mkdtemp(join(tmpdir(), "conduit-whisper-"));
process.env.CONDUIT_MODELS_DIR = join(root, "models");
process.env.CONDUIT_SPEECH_RUNTIME_DIR = join(root, "runtime");
const { createSpeechService, SpeechError } = await import("../../src/speech-service.mjs");
const { RUNTIME_DIR, support } = await import("../../src/speech-runtime.mjs");
const { CATALOG, modelDir, modelPath } = await import("../../src/speech-models.mjs");
const wav = encodeWav(new Float32Array(4000), 8000);

test.after(() => rm(root, { recursive: true, force: true }));

function speech(t, url, wordsFile) {
  const previous = {
    CONDUIT_STT_URL: process.env.CONDUIT_STT_URL,
    CONDUIT_STT_WORDS_FILE: process.env.CONDUIT_STT_WORDS_FILE,
  };
  process.env.CONDUIT_STT_URL = url;
  if (wordsFile) process.env.CONDUIT_STT_WORDS_FILE = wordsFile;
  else delete process.env.CONDUIT_STT_WORDS_FILE;
  const logs = [];
  try {
    const svc = createSpeechService({ log: (...entry) => logs.push(entry) });
    t.after(() => svc.close());
    return { svc, logs };
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function fakeWhisper(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), {
      headers: { "content-type": req.headers["content-type"] },
    }).formData();
    requests.push({ method: req.method, path: req.url, form });
    respond(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { requests, url: `http://localhost:${server.address().port}/inference` };
}

test("Whisper transcribes a validated WAV without Parakeet", async (t) => {
  const { url, requests } = await fakeWhisper(t, (_req, res) => res.end("  Guten\n Tag!\t"));
  const { svc, logs } = speech(t, url);
  assert.deepEqual(svc.status().ready.stt, ["de"]);
  assert.equal(svc.status().runtime.stt.available, true);
  assert.equal(svc.status().models.find((m) => m.kind === "stt").installed, false);
  const { ms, ...result } = await svc.transcribe(wav);
  assert.ok(Number.isFinite(ms) && ms >= 0);
  assert.deepEqual(result, { text: "Guten Tag!", seconds: 0.5 });
  await assert.rejects(svc.transcribe(Buffer.alloc(100)), { status: 400 });
  await assert.rejects(svc.transcribe(encodeWav(new Float32Array(126 * 8000), 8000)), { status: 400 });
  assert.equal(requests.length, 1);
  const [{ method, path, form }] = requests;
  assert.equal(method, "POST");
  assert.equal(path, "/inference");
  assert.equal(form.get("response_format"), "text");
  assert.equal(form.has("prompt"), false);
  assert.equal(form.get("file").type, "audio/wav");
  assert.deepEqual(Buffer.from(await form.get("file").arrayBuffer()), wav);
  assert.deepEqual(logs, []);
});

test("Whisper receives the start of the vocabulary and omits a missing file", async (t) => {
  const { url, requests } = await fakeWhisper(t, (_req, res) => res.end("Das Protokoll ist fertig."));
  const wordsFile = join(root, "words.txt");
  await writeFile(wordsFile, " # Kommentar\r\n\r\n ÖPNV \r\n ONNX Runtime\r\n" + "𐐀".repeat(700));
  const { svc } = speech(t, url, wordsFile);
  await svc.transcribe(wav);
  assert.equal(requests[0].form.get("prompt"), "ÖPNV, ONNX Runtime, " + "𐐀".repeat(680));
  await rm(wordsFile);
  await svc.transcribe(wav);
  assert.equal(requests[1].form.has("prompt"), false);
});

test("Whisper filters only whole unwanted transcripts", async (t) => {
  let transcript;
  const { url } = await fakeWhisper(t, (_req, res) => res.end(transcript));
  const wordsFile = join(root, "echo.txt");
  await writeFile(wordsFile, "Alpha\nBeta\nGamma\nDelta\n");
  const { svc, logs } = speech(t, url, wordsFile);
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
    transcript = input;
    assert.equal((await svc.transcribe(wav)).text, expected, input);
  }
  assert.deepEqual(logs, []);
});

test("remote, non-HTTP and aliased URLs are ignored", async (t) => {
  for (const url of ["http://192.0.2.1:8088/inference", "https://127.0.0.1/inference", "http://127.1/inference", "http://localhost@example.invalid/inference"]) {
    const { svc, logs } = speech(t, url);
    assert.deepEqual(svc.status().ready.stt, []);
    await assert.rejects(svc.transcribe(wav), { status: 409 });
    assert.deepEqual(logs, [["warn", "speech_whisper_url_ignored", {}]]);
  }
});

test("Whisper rejects redirects, oversized responses and non-200 without Parakeet", async (t) => {
  let send = (_req, res) => res.writeHead(307, { location: "/redirected" }).end();
  const { url, requests } = await fakeWhisper(t, (req, res) => send(req, res));
  const { svc, logs } = speech(t, url);
  const unavailable = (error) => error instanceof SpeechError && error.status === 409
    && error.message === "speech recognition is not installed";
  await assert.rejects(svc.transcribe(wav), unavailable);
  send = (_req, res) => res.writeHead(201).end("private transcript");
  await assert.rejects(svc.transcribe(wav), unavailable);
  send = (_req, res) => {
    res.write("ä".repeat(32 * 1024));
    res.end("x");
  };
  await assert.rejects(svc.transcribe(wav), unavailable);
  assert.deepEqual(requests.map(({ path }) => path), ["/inference", "/inference", "/inference"]);
  assert.deepEqual(logs, Array(3).fill(["warn", "speech_whisper_failed", {}]));
});

test("Whisper failure falls back to installed Parakeet", { skip: !support.stt }, async (t) => {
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
  const { url, requests } = await fakeWhisper(t, (_req, res) => res.writeHead(503).end("private response"));
  const { svc, logs } = speech(t, url);
  assert.deepEqual(svc.status().ready.stt, model.langs);
  const { ms, ...result } = await svc.transcribe(wav);
  assert.ok(Number.isFinite(ms) && ms >= 0);
  assert.deepEqual(result, { text: "Parakeet 8000", seconds: 0.5 });
  assert.equal(requests.length, 1);
  assert.deepEqual(logs, [["warn", "speech_whisper_failed", {}]]);
});
