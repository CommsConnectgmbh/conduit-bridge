// A bridge started from inside a Claude Code session must not pass that
// session's variables on to the agents it runs.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { CLAUDE_SESSION_ENV_KEYS, dropClaudeSessionEnv } from "../src/session-env.mjs";

const markers = () => Object.fromEntries(CLAUDE_SESSION_ENV_KEYS.map((k) => [k, "outer"]));
const KEEP = {
  CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_SUBAGENT_MODEL: "m",
  CLAUDE_CONFIG_DIR: "/c", CLAUDE_BIN: "/b", CLAUDE_MODEL: "opus", ANTHROPIC_API_KEY: "k",
};

// The journal of a chat whose agent started this bridge.
const OUTER_CHAT = { CONDUIT_JOURNAL_FILE: "/outer/journal.md", CONDUIT_CHECKPOINT_FILE: "/outer/checkpoint.json" };

test("removes the outer session's variables and keeps sign-in and settings", () => {
  const env = { ...markers(), ...KEEP };
  assert.deepEqual(dropClaudeSessionEnv(env), [...CLAUDE_SESSION_ENV_KEYS]);
  assert.deepEqual(env, KEEP);
  assert.deepEqual(dropClaudeSessionEnv(env), []);
});

test("an empty value is removed too", () => {
  const env = { CLAUDECODE: "" };
  assert.deepEqual(dropClaudeSessionEnv(env), ["CLAUDECODE"]);
  assert.deepEqual(env, {});
});

test("a process started after bridge-secrets.mjs does not inherit them", () => {
  const url = new URL("../src/bridge-secrets.mjs", import.meta.url).href;
  const script = `
    await import(${JSON.stringify(url)});
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { encoding: "utf8" });
    process.stdout.write(r.stdout);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, ...markers(), ...KEEP, ...OUTER_CHAT },
  });
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(r.stdout);
  for (const k of [...CLAUDE_SESSION_ENV_KEYS, ...Object.keys(OUTER_CHAT)]) assert.equal(seen[k], undefined, k);
  for (const [k, v] of Object.entries(KEEP)) assert.equal(seen[k], v, k);
});
