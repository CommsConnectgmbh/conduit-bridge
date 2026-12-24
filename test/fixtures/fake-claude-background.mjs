#!/usr/bin/env node
// Stand-in for `claude --print --input-format stream-json` with work that goes
// on after a turn's result, event for event as recorded from claude 2.1.354.
// FAKE_CLAUDE_SCRIPT is a JSON file: a list of steps run in order, regardless
// of turns. A step is an event to print, or
//   "prompt"        wait for the next user message on stdin
//   "replay"        confirm the last one, as --replay-user-messages does
//   {"wait": ms}    pause
//   {"waitFile": p} wait until that file exists
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "auth") { process.stdout.write(JSON.stringify({ loggedIn: true }) + "\n"); process.exit(0); }
const steps = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCRIPT, "utf8"));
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
    if (process.argv.includes("--replay-user-messages")) out({ ...last, isReplay: true });
  } else if (s.wait) await sleep(s.wait);
  else if (s.waitFile) { while (!existsSync(s.waitFile)) await sleep(20); }
  else out(s);
}
