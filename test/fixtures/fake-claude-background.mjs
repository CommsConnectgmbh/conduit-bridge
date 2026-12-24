#!/usr/bin/env node
// Stand-in for `claude --print --input-format stream-json` with work that goes
// on after a turn's result, event for event as recorded from claude 2.1.354.
// FAKE_CLAUDE_SCRIPT is a JSON file (or a folder with <session id>.json): a list of steps run in order, regardless
// of turns. A step is an event to print, or
//   "prompt"        wait for the next user message on stdin
//   "replay"        confirm the last one, as --replay-user-messages does
//   {"wait": ms}    pause
//   {"waitFile": p} wait until that file exists
//   {"exit": code}  die on the spot
//   {"onTerm": [e]} print these events on SIGTERM and exit then
//   "noPrompt"      exit with code 3 if a prompt has arrived that no step took
// A process started with --resume runs <session id>-2.json from the folder.
// FAKE_CLAUDE_NO_REPLAY=1 makes it a CLI that does not know
// --replay-user-messages: absent from --help, refused as an argument. FAKE_CLAUDE_HELP_HANGS=1 makes
// --help never return.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv[2] === "auth") { process.stdout.write(JSON.stringify({ loggedIn: true }) + "\n"); process.exit(0); }
const REPLAY = "--replay-user-messages", knows = process.env.FAKE_CLAUDE_NO_REPLAY !== "1";
if (process.argv.includes("--help") && process.env.FAKE_CLAUDE_HELP_HANGS) await new Promise((r) => setTimeout(r, 1 << 30));
if (process.argv.includes("--help")) { process.stdout.write(`Usage: claude [options]\n  --verbose${knows ? `\n  ${REPLAY}  Re-emit user messages` : ""}\n`); process.exit(0); }
if (process.argv.includes(REPLAY) && !knows) { process.stderr.write(`error: unknown option '${REPLAY}'\n`); process.exit(1); }
let script = process.env.FAKE_CLAUDE_SCRIPT;
if (statSync(script).isDirectory()) {
  const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
  script = join(script, process.argv.includes("--resume") ? `${arg("--resume")}-2.json` : `${arg("--session-id")}.json`);
}
const steps = JSON.parse(readFileSync(script, "utf8"));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prompts = [];
let wake = null, last = null;
createInterface({ input: process.stdin }).on("line", (l) => { if (l.trim()) { prompts.push(JSON.parse(l)); wake?.(); } });
setInterval(() => {}, 1 << 30);
for (const s of steps) {
  if (s === "prompt") {
    while (!prompts.length) await new Promise((r) => { wake = r; });
    last = prompts.shift();
  } else if (s === "replay") {
    if (process.argv.includes(REPLAY)) out({ ...last, isReplay: true });
  } else if (s === "noPrompt") {
    if (prompts.length) { process.stderr.write("a prompt arrived too early\n"); process.exit(3); }
  } else if ("exit" in s) process.exit(s.exit);
  else if (s.onTerm) process.on("SIGTERM", () => { process.stdout.write(s.onTerm.map((e) => JSON.stringify(e) + "\n").join(""), () => process.exit(143)); });
  else if (s.wait) await sleep(s.wait);
  else if (s.waitFile) { while (!existsSync(s.waitFile)) await sleep(20); }
  else out(s);
}
