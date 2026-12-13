import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";

const TIMEOUT_MS = 30_000;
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

function cleanTranscript(body, prompt) {
  const text = body.replace(/\s+/gu, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(text) || ANNOTATIONS.test(text)
    || /^(?:amen|vielen dank)[.!?…]*$/iu.test(text) || CREDITS.test(text)) return "";
  const words = (value) => value.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) || [];
  const promptWords = words(prompt);
  return promptWords.length >= 4 && words(text).join(" ") === promptWords.join(" ") ? "" : text;
}

// Keep localhost local even when the OS hosts file has been customized.
function loopbackLookup(_host, options, callback) {
  const addresses = [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
  const candidates = options.family ? addresses.filter(({ family }) => family === options.family) : addresses;
  if (options.all) callback(null, candidates);
  else callback(null, candidates[0].address, candidates[0].family);
}

function infer(url, wav, prompt) {
  const boundary = `conduit-${randomBytes(16).toString("hex")}`;
  const field = (name, value) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const fields = field("response_format", "text") + (prompt ? field("prompt", prompt) : "");
  const head = Buffer.from(fields + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "POST",
      agent: false,
      lookup: loopbackLookup,
      signal: AbortSignal.timeout(TIMEOUT_MS),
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

export function createWhisperStt({ url, wordsFile, log }) {
  if (!url) return null;
  const endpoint = URL.parse(url);
  // Check the authority before URL normalization can turn aliases such as
  // 127.1 or 2130706433 into 127.0.0.1.
  if (!endpoint || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?=[:/?#]|$)/iu.test(url.trim())
    || !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)
    || endpoint.username || endpoint.password) {
    log("warn", "speech_whisper_url_ignored", {});
    return null;
  }
  return async (wav) => {
    const started = Date.now();
    const prompt = await loadPrompt(wordsFile, log);
    const body = await infer(endpoint, wav, prompt);
    return { text: cleanTranscript(body, prompt), ms: Date.now() - started };
  };
}
