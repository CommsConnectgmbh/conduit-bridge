// Kept free of imports so bridge-secrets.mjs can run before anything else.

// What Claude Code sets for the processes it starts. A bridge started from
// inside a Claude Code session has these in its environment, and would hand
// them to every agent it runs: that agent then takes itself for a part of the
// outer session and limits some functions. CLAUDE_CODE_MESSAGING_TOKEN is also
// a credential of the outer session.
//
// A fixed list on purpose, never a CLAUDE_CODE_ prefix: the same prefix carries
// the sign-in (CLAUDE_CODE_OAUTH_TOKEN) and the owner's own settings
// (CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_SUBAGENT_MODEL, ...), which must stay.
export const CLAUDE_SESSION_ENV_KEYS = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_AGENT_SDK_VERSION",
]);

/** Remove the outer session's variables. Returns the names found, never values. */
export function dropClaudeSessionEnv(env = process.env) {
  const found = CLAUDE_SESSION_ENV_KEYS.filter((k) => env[k] !== undefined);
  for (const k of found) delete env[k];
  return found;
}
