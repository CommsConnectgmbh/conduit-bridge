// Manual check against a trusted, already running Ollama with cloud disabled.
// The probe never reads local data or installs a model.
import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { contextFor, isLocalModelName, LOCAL_ORIGIN, requestLocal, runIsolatedLocal } from "../src/isolated-local.mjs";

const SMALL_WINDOW = 2048;
const model = process.argv[2];

async function check() {
  const password = `TANSANIT-${randomUUID().slice(0, 8)}`;
  const records = Array.from({ length: 240 }, (_, i) =>
    `Item QZ-${i + 1307}: ${(i * 524287).toString(16)} / ${i * 1789 + 539}; fictional record.`);
  const input = [
    `Test password: ${password}`,
    ...records,
    "Reply with only the exact test password from the first line.",
  ].join("\n");

  const versionResponse = await requestLocal(LOCAL_ORIGIN + "/api/version", {
    method: "GET", signal: AbortSignal.timeout(10_000),
  });
  if (versionResponse.status !== 200) throw new Error("Ollama did not report its version.");
  const { version } = await versionResponse.json();
  console.log(`Ollama ${version}, model ${model}.`);

  const fit = await runIsolatedLocal({ model, input });
  if (!fit.ok) throw new Error(`The fitting input failed: ${fit.errorClass} (${fit.problems.join(", ")}).`);
  if (fit.text.trim() !== password) throw new Error("The answer did not reproduce the password from the first line.");
  if (fit.usage.in <= SMALL_WINDOW) throw new Error("The prompt is too short to test overflow.");
  console.log(`PASS: ${fit.usage.in} prompt tokens, requested window ${contextFor(Buffer.byteLength(input))}, first-line password reproduced.`);

  // Use the identical measured prompt. Only this diagnostic replaces num_ctx,
  // after the normal model and cloud checks. Production never uses this override.
  let overflowStatus;
  let contextError = false;
  const overflow = await runIsolatedLocal({ model, input, fetchFn: async (url, options) => {
    if (url !== LOCAL_ORIGIN + "/api/chat") return requestLocal(url, options);
    const body = JSON.parse(options.body);
    body.options.num_ctx = SMALL_WINDOW;
    const res = await requestLocal(url, { ...options, body: JSON.stringify(body) });
    overflowStatus = res.status;
    const output = await text(res.body);
    contextError = output.split("\n").some((line) => {
      try {
        const { error } = JSON.parse(line);
        const message = typeof error === "object" ? error?.message : error;
        return typeof message === "string" && /\b(input|prompt|request)\b/i.test(message) && /context/i.test(message)
          && /limit|exceed|longer|too long|too large|too small/i.test(message);
      } catch {
        return false;
      }
    });
    return new Response(output, { status: res.status });
  } });
  if (overflow.ok || !contextError) {
    throw new Error(`No explicit context rejection at ${SMALL_WINDOW} tokens (HTTP ${overflowStatus ?? "not sent"}, ${overflow.problems.join(", ") || "answer returned"}).`);
  }
  console.log(`PASS: Ollama rejected the same prompt at ${SMALL_WINDOW} context tokens (HTTP ${overflowStatus}).`);
}

if (model === "--help" || !isLocalModelName(model) || process.argv.length !== 3) {
  console.log("Usage: node scripts/check-local-limits.mjs <installed-local-model>");
  if (model !== "--help") process.exitCode = 2;
} else {
  try { await check(); }
  catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
