// What happens to the files of a deleted chat (journal, checkpoints, its
// entry in the overview), against the real bridge with a stand-in claude:
//   - retention removes them for expired chats only, with the journal on and
//     with it switched off since;
//   - a restart or crash does not lose the job, whatever prevented it;
//   - a new chat with the same id never sees what the old one left;
//   - an agent that outlives the bridge keeps the job open until it has ended;
//   - files of chats deleted by an older version stay.
// POSIX only: the stand-in CLI is a shebang script.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

const POSIX = { skip: process.platform === "win32" };
const NOT_ROOT = { skip: process.platform === "win32" || process.getuid?.() === 0 };
const HOST = "deletion.tunnel.example";
const EMAIL = "owner@example.com";
const DAY = 24 * 60 * 60 * 1000;
const id = (n) => `abcdabcd-${n}-4222-8333-444455556666`;
const OLD = id("1111"), CURRENT = id("2222"), BUSY = id("3333"), ORPHAN = id("4444"), FOREIGN = id("5555");
const OVERVIEW = "00-Conduit-Uebersicht.md";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
async function until(check, what, ms = 45_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
}

const FAKE = `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "auth") { process.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n"); process.exit(0); }
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const raw = process.argv.slice(2).join(" ");
const tag = (/TAG:([A-Za-z0-9]+)/.exec(raw) || [])[1] || null;
const sc = (/SCENARIO:([a-z]+)/.exec(raw) || [])[1] || null;
const si = process.argv.indexOf("--append-system-prompt");
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, tag, sys: si >= 0 ? process.argv[si + 1] : null,
  journal: process.env.CONDUIT_JOURNAL_FILE || null, checkpoint: process.env.CONDUIT_CHECKPOINT_FILE || null }) + "\\n");
out({ type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" });
if (sc === "stubborn") {
  // Asked to stop, it goes on saving its work instead.
  process.on("SIGTERM", () => setInterval(() => writeFileSync(process.env.CONDUIT_CHECKPOINT_FILE, JSON.stringify({ next: "late old state" })), 200));
}
out({ type: "assistant", message: { content: [{ type: "text", text: "answer" }] } });
if (sc === "ok") out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
else setInterval(() => {}, 1000);
`;

const worlds = [];
/** One bridge with its own folders, ports and paired device. */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), "conduit-deletion-"));
  const w = { dir, dbDir: join(dir, "db"), journalDir: join(dir, "journal"), cpDir: join(dir, "db", "checkpoints"), proc: null, text: "" };
  worlds.push(w);
  for (const d of ["home", "db", "journal", "db/checkpoints"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "fake-claude.mjs"), FAKE);
  chmodSync(join(dir, "fake-claude.mjs"), 0o755);
  const port = await freePort(), pairPort = await freePort();

  w.start = async (env = {}) => {
    w.text = "";
    w.proc = spawn(process.execPath, [fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
      env: {
        PATH: process.env.PATH, HOME: join(dir, "home"), BRIDGE_PORT: String(port), PAIR_PORT: String(pairPort),
        ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
        PAIR_PUBLIC_HOST: HOST, PAIR_OWNER_EMAIL: EMAIL, DB_DIR: w.dbDir, LOG_DIR: join(dir, "logs"),
        PASTE_DIR: join(dir, "paste"), CLAUDE_CWD: join(dir, "home"), CLAUDE_BIN: join(dir, "fake-claude.mjs"),
        CONDUIT_SELFUPDATE: "0", CONDUIT_WARM: "0", BRIDGE_ALLOWED_HOSTS: `127.0.0.1,localhost,${HOST}`,
        CONDUIT_JOURNAL_DIR: w.journalDir, FAKE_LOG: join(dir, "runs.jsonl"), ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const s of [w.proc.stdout, w.proc.stderr]) s.on("data", (d) => { w.text += d; });
    for (let i = 0; i < 200; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return; } catch { /* starting */ }
      await sleep(100);
    }
    throw new Error("bridge did not start:\n" + w.text);
  };
  w.stop = async (signal = "SIGTERM") => {
    const { proc } = w;
    w.proc = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill(signal);
    await exited;
  };
  /** Connect the device (paired on first use); with `sid`, open that chat. */
  w.client = async (sid = null) => {
    let pair;
    if (!w.device) {
      const j = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`, { method: "POST" })).json();
      const p = JSON.parse(Buffer.from(new URL(j.url).hash.slice(1), "base64url").toString());
      const bytes = (s) => Uint8Array.from(Buffer.from(s, "base64url"));
      w.bridgeKey = bytes(p.k);
      w.device = await generateKeyPair();
      pair = { codeId: bytes(p.i), psk: bytes(p.p) };
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/e2e`, [SUBPROTOCOL], { headers: { host: HOST } });
    ws.binaryType = "arraybuffer";
    await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
    const transport = { send: (b) => ws.send(b), close: () => ws.close(), get bufferedAmount() { return ws.bufferedAmount; },
      onMessage: (cb) => ws.on("message", (d) => cb(new Uint8Array(d))), onClose: (cb) => ws.on("close", cb) };
    const { session } = await connect({ transport, host: HOST, device: w.device, bridgeKey: w.bridgeKey, hello: { v: 1, label: "t" }, ...(pair ? { pair } : {}) });
    const call = async (method, path) => {
      const ch = await session.open(KIND.RPC, { method, path, headers: {} });
      const parts = [];
      const done = new Promise((res) => { ch.on("data", (x) => parts.push(Uint8Array.from(x))); ch.on("end", res); });
      await ch.end(); await done;
      const all = Buffer.concat(parts); const n = all.readUInt32BE(0);
      return { status: JSON.parse(all.subarray(4, 4 + n)).status, body: JSON.parse(all.subarray(4 + n)) };
    };
    const frames = [];
    const chat = sid ? await session.open(KIND.CHAT, { sid }) : null;
    let closed = false;
    chat?.on("close", () => { closed = true; });
    const reader = new MessageReader({ maxBytes: 1e6, onMessage: (m) => frames.push(JSON.parse(Buffer.from(m))) });
    chat?.on("data", (x) => reader.push(x));
    /** Send a prompt and wait for its first text, or with "ok" for its end. */
    const prompt = async (tag, scenario) => {
      await chat.write(encodeMessage(new TextEncoder().encode(JSON.stringify({
        type: "prompt", content: `TAG:${tag} SCENARIO:${scenario}`, userMessageId: `u-${tag}`, assistantMessageId: `a-${tag}`,
      }))));
      const type = scenario === "ok" ? "done" : "chunk";
      await until(() => frames.some((f) => f.type === type && f.assistantMessageId === `a-${tag}`), `${tag} ${type}`);
      return w.run(tag);
    };
    return { call, prompt, chatClosed: () => closed, close: () => session.goaway() };
  };
  w.run = (tag) => readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.tag === tag);
  w.sql = (fn) => {
    const db = new DatabaseSync(join(w.dbDir, "db.sqlite"));
    try { db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON"); return fn(db); } finally { db.close(); }
  };
  w.chat = (sid, daysAgo, email = EMAIL) => w.sql((db) => {
    const t = Date.now() - daysAgo * DAY;
    db.prepare("INSERT INTO sessions (id, user_email, title, created_at, updated_at) VALUES (?, ?, 't', ?, ?)").run(sid, email, t, t);
    db.prepare("INSERT INTO messages (id, session_id, role, content, ts) VALUES (?, ?, 'user', 'q', ?)").run(`u-${sid}`, sid, t);
    db.prepare("INSERT INTO messages (id, session_id, role, content, ts, reply_to, turn_status) VALUES (?, ?, 'assistant', 'a', ?, ?, 'ok')").run(`a-${sid}`, sid, t, `u-${sid}`);
  });
  w.chats = () => w.sql((db) => db.prepare("SELECT id FROM sessions ORDER BY id").all().map((r) => r.id));
  w.jobs = () => w.sql((db) => db.prepare("SELECT session_id FROM journal_cleanup ORDER BY session_id").all().map((r) => r.session_id));
  /** Journal with one part, raw and saved checkpoint, as left by earlier turns. */
  w.leave = (sid) => {
    writeFileSync(join(w.journalDir, `Conduit-Journal-${sid}.md`), `old journal of ${sid}\n`);
    writeFileSync(join(w.journalDir, `Conduit-Journal-${sid}-Teil-1.md`), `old part of ${sid}\n`);
    writeFileSync(join(w.cpDir, `${sid}.json`), JSON.stringify({ next: `old state of ${sid}` }));
    writeFileSync(join(w.cpDir, `${sid}.saved.json`), JSON.stringify({ ts: 1, assistantId: null, cp: { next: `old state of ${sid}` } }));
  };
  w.leaveOverview = (sids) => writeFileSync(join(w.journalDir, OVERVIEW), ["# Overview", "",
    ...sids.flatMap((sid) => [`- 2026-01-01T00:00:00Z · erfolgreich beendet · Sitzung \`${sid}\` · Aufgabe \`a\``, `  - Journal: \`Conduit-Journal-${sid}.md\``, `    > Nächster Schritt: old state of ${sid}`]), ""].join("\n"));
  w.overview = () => readFileSync(join(w.journalDir, OVERVIEW), "utf8");
  /** All files of a chat with their content. */
  w.files = (sid) => Object.fromEntries([w.journalDir, w.cpDir].flatMap((d) => readdirSync(d).filter((f) => f.includes(sid)).sort().map((f) => [f, readFileSync(join(d, f), "utf8")])));
  return w;
}

after(async () => {
  for (const w of worlds) {
    await w.stop("SIGKILL");
    if (existsSync(join(w.dir, "runs.jsonl"))) {
      for (const l of readFileSync(join(w.dir, "runs.jsonl"), "utf8").trim().split("\n")) { try { process.kill(JSON.parse(l).pid, "SIGKILL"); } catch { /* gone */ } }
    }
    for (const d of [w.journalDir, w.cpDir]) { try { chmodSync(d, 0o700); } catch { /* gone */ } }
    rmSync(w.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("retention removes the files of expired chats only, with the journal on or switched off", { ...POSIX, timeout: 240_000 }, async () => {
  const on = await world(), off = await world();
  for (const w of [on, off]) {
    await w.start(); // creates the database
    await w.stop();
    w.chat(OLD, 40);
    w.chat(CURRENT, 2);
    for (const sid of [OLD, CURRENT, ORPHAN]) w.leave(sid);
    w.leaveOverview([OLD, CURRENT]);
  }
  await on.start({ CONDUIT_RETENTION_DAYS: "30" });
  await off.start({ CONDUIT_RETENTION_DAYS: "30", CONDUIT_JOURNAL: "0" });
  // A chat as old as the expired one, but with an agent at work.
  const c = await on.client(BUSY);
  await c.prompt("B1", "hang");
  writeFileSync(join(on.journalDir, `Conduit-Journal-${BUSY}-Teil-1.md`), "part");
  writeFileSync(join(on.cpDir, `${BUSY}.json`), JSON.stringify({ next: "raw" }));
  writeFileSync(join(on.cpDir, `${BUSY}.saved.json`), JSON.stringify({ ts: 1, cp: { next: "saved" } }));
  on.sql((db) => {
    const t = Date.now() - 40 * DAY;
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(t, BUSY);
    db.prepare("UPDATE messages SET ts = ? WHERE session_id = ?").run(t, BUSY);
  });
  const kept = [[on, CURRENT], [on, BUSY], [on, ORPHAN], [off, CURRENT], [off, ORPHAN]].map(([w, sid]) => [w, sid, w.files(sid)]);
  for (const [, sid, files] of kept) assert.equal(Object.keys(files).length, 4, sid);
  const offOverview = off.overview();
  const viewer = await on.client(OLD);

  // Housekeeping runs one minute after the start.
  for (const w of [on, off]) assert.ok(w.chats().includes(OLD), "expired chat gone before the first housekeeping");
  for (const w of [on, off]) {
    await until(() => !w.chats().includes(OLD), "housekeeping", 90_000);
    await until(() => w.jobs().length === 0, "the job to be over");
    assert.deepEqual(w.files(OLD), {});
  }
  assert.deepEqual([on.chats(), off.chats()], [[CURRENT, BUSY], [CURRENT]]);
  assert.ok(viewer.chatClosed(), "the expired chat stayed open in an app");
  for (const [w, sid, files] of kept) assert.deepEqual(w.files(sid), files, `files of ${sid} changed`);
  assert.ok(!on.overview().includes(OLD) && on.overview().includes(CURRENT) && on.overview().includes(BUSY));
  // Off: only the entry of the deleted chat goes, nothing is written.
  assert.equal(off.overview(), offOverview.split("\n").filter((l, i, all) => !all.slice(Math.max(0, i - 2), i + 1).some((x) => x.startsWith("- ") && x.includes(OLD))).join("\n"));
  await on.stop();
  await off.stop();
});

test("switched off: deleting a chat by hand removes its files, a refused deletion touches nothing", POSIX, async () => {
  const w = await world();
  await w.start();
  await w.stop();
  w.chat(OLD, 1);
  w.chat(FOREIGN, 1, "someone@example.org");
  // Deleted from the database, then a crash before any file was removed.
  w.sql((db) => db.prepare("INSERT INTO journal_cleanup (session_id, requested_at, journal_dirs) VALUES (?, ?, '[]')").run(CURRENT, Date.now() - 60_000));
  for (const sid of [OLD, FOREIGN, CURRENT, ORPHAN]) w.leave(sid);
  w.leaveOverview([OLD, FOREIGN, CURRENT]);
  const kept = [FOREIGN, ORPHAN].map((sid) => w.files(sid));
  await w.start({ CONDUIT_JOURNAL: "0" });
  assert.deepEqual([w.files(CURRENT), w.jobs()], [{}, []], "job of the previous process");
  const c = await w.client();
  assert.equal((await c.call("DELETE", `/api/sessions/${FOREIGN}`)).status, 404);
  assert.deepEqual([w.files(FOREIGN), w.jobs(), w.chats()], [kept[0], [], [OLD, FOREIGN]]);
  assert.equal((await c.call("DELETE", `/api/sessions/${OLD}`)).status, 200);
  assert.deepEqual(w.files(OLD), {});
  await until(() => w.jobs().length === 0, "the job to be over");
  assert.ok(!w.overview().includes(OLD) && !w.overview().includes(CURRENT) && w.overview().includes(FOREIGN));
  assert.deepEqual([FOREIGN, ORPHAN].map((sid) => w.files(sid)), kept);
  await w.stop();
});

test("files that cannot be removed: kept as a job over a crash, never seen by a new chat with the id", { ...NOT_ROOT, timeout: 180_000 }, async () => {
  const w = await world();
  await w.start();
  await w.stop();
  w.chat(OLD, 1);
  w.leave(OLD);
  const files = w.files(OLD);
  await w.start();
  let c = await w.client();
  for (const d of [w.journalDir, w.cpDir]) chmodSync(d, 0o500);
  assert.equal((await c.call("DELETE", `/api/sessions/${OLD}`)).status, 200);
  const status = async () => (await c.call("GET", "/api/status")).body.journal;
  assert.equal((await status()).ok, false, "files that could not be removed are not reported");
  assert.ok((await status()).errors.some((e) => e.what === "journal_delete"));
  await w.stop("SIGKILL");
  assert.deepEqual([w.chats(), w.jobs(), w.files(OLD)], [[], [OLD], files]);

  await w.start();
  c = await w.client(OLD);
  // The same id again, with everything still there.
  const run = await c.prompt("N1", "ok");
  assert.deepEqual([run.journal, run.checkpoint, run.sys], [null, null, null], "the new chat's agent was pointed at the old files");
  assert.deepEqual((await c.call("GET", "/api/tasks")).body.checkpoints, {});
  assert.deepEqual([w.chats(), w.jobs(), w.files(OLD)], [[OLD], [OLD], files], "old files changed");

  for (const d of [w.journalDir, w.cpDir]) chmodSync(d, 0o700);
  await until(() => w.jobs().length === 0, "the job to be over", 90_000);
  assert.deepEqual([w.chats(), w.files(OLD)], [[OLD], {}], "the new chat stays, the old files go");
  assert.ok(!w.overview().includes("old state"));
  assert.equal((await status()).ok, true);
  // From here on the new chat has a journal of its own.
  const next = await c.prompt("N2", "ok");
  assert.equal(next.journal, join(w.journalDir, `Conduit-Journal-${OLD}.md`));
  assert.ok(next.sys.includes(next.journal) && !next.sys.includes("Last saved checkpoint"));
  await until(() => existsSync(next.journal) && readFileSync(next.journal, "utf8").includes("a-N2"), "the new journal");
  assert.ok(!readFileSync(next.journal, "utf8").includes("old journal"));
  await w.stop();
});

test("an agent that outlives the bridge keeps the job open; what it saves late goes too", { ...POSIX, timeout: 180_000 }, async () => {
  const w = await world();
  await w.start();
  let c = await w.client(OLD);
  const agent = await c.prompt("S1", "stubborn");
  assert.equal((await (await w.client()).call("DELETE", `/api/sessions/${OLD}`)).status, 200);
  // It goes on saving after the files were removed. The bridge dies before it
  // would have used force.
  await until(() => existsSync(agent.checkpoint), "the late checkpoint", 4_000);
  await w.stop("SIGKILL");
  process.kill(agent.pid, 0); // still there

  await w.start();
  c = await w.client(OLD);
  const run = await c.prompt("N1", "ok");
  assert.equal(run.checkpoint, null, "the new chat shares a file with the old agent, which is still writing");
  // Longer than a job without a running agent takes.
  await sleep(15_000);
  assert.deepEqual(w.jobs(), [OLD], "job closed although the old agent is running");
  assert.ok(!w.overview().includes("late old state"));
  process.kill(agent.pid, "SIGKILL");
  await until(() => w.jobs().length === 0, "the job to be over", 90_000);
  assert.deepEqual([w.files(OLD), w.chats()], [{}, [OLD]]);
  await w.stop();
});
