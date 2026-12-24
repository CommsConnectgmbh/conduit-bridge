// What a deleted chat leaves behind, against the real bridge with a stand-in
// claude: journal, checkpoints and overview entry go for exactly that chat, in
// the folder its journal was written in, whatever happens in between; what an
// agent saves late goes too; the id is never used again.
// POSIX only: the stand-in CLI is a shebang script.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

const POSIX = { skip: process.platform === "win32", timeout: 180_000 };
const NOT_ROOT = { ...POSIX, skip: POSIX.skip || process.getuid?.() === 0 };
const EMAIL = "owner@example.com";
const DAY = 24 * 60 * 60 * 1000;
const id = (n) => `abcdabcd-${n}-4222-8333-444455556666`;
const OLD = id("1111"), CURRENT = id("2222"), BUSY = id("3333"), ORPHAN = id("4444"), FOREIGN = id("5555"), WORKING = id("6666"), IDLE = id("7777");
const OVERVIEW = "00-Conduit-Uebersicht.md";
const DELETED = "This chat was deleted.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
async function until(check, what, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
}

// Ends by itself when its bridge is gone, so no test has to signal it.
const FAKE = `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "auth") { process.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n"); process.exit(0); }
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 100).unref();
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const { CONDUIT_JOURNAL_FILE: journal = null, CONDUIT_CHECKPOINT_FILE: checkpoint = null, FAKE_LOG } = process.env;
const warm = process.argv.includes("--input-format");
const note = (tag) => appendFileSync(FAKE_LOG, JSON.stringify({ tag, warm, journal, checkpoint }) + "\\n");
if (process.argv.includes("--help")) { note("help"); process.stdout.write("  --replay-user-messages\\n"); process.exit(0); }
const INIT = { type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" };
const RESULT = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
const tasks = (...ids) => out({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, run_id: id })) });
// A turn claude starts by itself, as after background work.
const own = (text) => { tasks(); out(INIT); say(text); };
const save = () => writeFileSync(checkpoint, JSON.stringify({ next: "late state" }));
out(INIT);
function run(raw) {
  const scenario = /SCENARIO:([a-z]+)/.exec(raw)?.[1];
  note(/TAG:([A-Za-z0-9]+)/.exec(raw)?.[1]);
  if (process.argv.includes("--replay-user-messages")) out({ ...JSON.parse(raw), isReplay: true });
  say("answer");
  if (scenario !== "hang") out(RESULT);
  if (scenario === "ok") return;
  if (scenario === "background" || scenario === "own") tasks("b1");
  if (scenario === "own") own("own report");
  // Idle, until it goes on by itself once the test says so.
  if (scenario === "later") setInterval(() => {
    if (!existsSync(FAKE_LOG + ".later")) return;
    save(); own("later report"); out({ ...RESULT, origin: { kind: "task-notification" } });
    process.exit(0);
  }, 50);
  // Asked to stop, it saves its work once more, goes on talking and stays.
  process.on("SIGTERM", () => { save(); if (scenario !== "hang") { own("late report"); out(RESULT); } });
  setInterval(() => {}, 1000);
}
if (warm) createInterface({ input: process.stdin }).on("line", (l) => { if (l.trim()) run(l); });
else run(process.argv.slice(2).join(" "));
`;

const worlds = [];
/** One bridge with its own folders, ports, host name and paired device. */
async function world() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "conduit-deletion-")));
  const host = `deletion-${randomBytes(8).toString("hex")}.tunnel.example`;
  const w = { dir, dbDir: join(dir, "db"), journalDir: join(dir, "journal"), cpDir: join(dir, "db", "checkpoints"), proc: null, text: "" };
  worlds.push(w);
  for (const d of ["home", "db", "journal", "db/checkpoints"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "fake-claude.mjs"), FAKE);
  chmodSync(join(dir, "fake-claude.mjs"), 0o755);
  writeFileSync(join(dir, "runs.jsonl"), "");
  const port = await freePort(), pairPort = await freePort();

  w.start = async (env = {}) => {
    w.text = "";
    const proc = w.proc = spawn(process.execPath, [w.server || fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
      env: {
        PATH: process.env.PATH, HOME: join(dir, "home"), BRIDGE_PORT: String(port), PAIR_PORT: String(pairPort),
        ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
        PAIR_PUBLIC_HOST: host, PAIR_OWNER_EMAIL: EMAIL, DB_DIR: w.dbDir, LOG_DIR: join(dir, "logs"),
        PASTE_DIR: join(dir, "paste"), CLAUDE_CWD: join(dir, "home"), CLAUDE_BIN: join(dir, "fake-claude.mjs"),
        CONDUIT_SELFUPDATE: "0", CONDUIT_WARM: "0", BRIDGE_ALLOWED_HOSTS: `127.0.0.1,localhost,${host}`,
        CONDUIT_JOURNAL_DIR: w.journalDir, FAKE_LOG: join(dir, "runs.jsonl"), ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => { w.text += d; });
    // Our own process says it has both ports, under this world's random name.
    const listening = () => w.text.includes('"bridge_listening"') && w.text.split("\n").some((l) => l.includes('"pair_listening"') && l.includes(host));
    for (let i = 0; i < 200 && proc.exitCode === null && !listening(); i++) await sleep(100);
    if (!listening()) throw new Error("bridge did not start:\n" + w.text);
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
    const ws = new WebSocket(`ws://127.0.0.1:${port}/e2e`, [SUBPROTOCOL], { headers: { host } });
    ws.binaryType = "arraybuffer";
    await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
    const transport = { send: (b) => ws.send(b), close: () => ws.close(), get bufferedAmount() { return ws.bufferedAmount; },
      onMessage: (cb) => ws.on("message", (d) => cb(new Uint8Array(d))), onClose: (cb) => ws.on("close", cb) };
    const { session } = await connect({ transport, host, device: w.device, bridgeKey: w.bridgeKey, hello: { v: 1, label: "t" }, ...(pair ? { pair } : {}) });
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
    const reader = new MessageReader({ maxBytes: 1e6, onMessage: (m) => frames.push(JSON.parse(Buffer.from(m))) });
    chat?.on("data", (x) => reader.push(x));
    /** Send a prompt; resolves to its first frame of one of these types. */
    const prompt = async (tag, scenario = "ok", types = scenario === "hang" ? ["chunk", "error"] : ["done", "error"]) => {
      await chat.write(encodeMessage(new TextEncoder().encode(JSON.stringify({
        type: "prompt", content: `TAG:${tag} SCENARIO:${scenario}`, userMessageId: `u-${tag}`, assistantMessageId: `a-${tag}`,
      }))));
      let f;
      await until(() => (f = frames.find((x) => types.includes(x.type) && x.assistantMessageId === `a-${tag}`)), `${tag} ${types}`);
      return f;
    };
    return { call, prompt, frames, close: () => session.goaway() };
  };
  w.runs = (tag) => readFileSync(join(dir, "runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.tag === tag);
  w.run = (tag) => w.runs(tag)[0];
  /** Did the running bridge log event `msg` (for that chat)? */
  w.logged = (msg, sid = "") => w.text.split("\n").some((l) => l.includes(`"${msg}"`) && l.includes(sid));
  // Asked once per start; processes from then on tell claude's own turns apart.
  w.replayKnown = () => until(() => w.logged("warm_replay_support"), "the answer to --help");
  w.sql = (fn) => {
    const db = new DatabaseSync(join(w.dbDir, "db.sqlite"));
    try { db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON"); return fn(db); } finally { db.close(); }
  };
  w.chat = (sid, daysAgo, email = EMAIL) => w.sql((db) => {
    const t = Date.now() - daysAgo * DAY;
    db.prepare("INSERT INTO sessions (id, user_email, title, created_at, updated_at) VALUES (?, ?, 't', ?, ?)").run(sid, email, t, t);
    db.prepare("INSERT INTO messages (id, session_id, role, content, ts, turn_status) VALUES (?, ?, 'assistant', 'a', ?, 'ok')").run(`a-${sid}`, sid, t);
  });
  w.chats = () => w.sql((db) => db.prepare("SELECT id FROM sessions ORDER BY id").all().map((r) => r.id));
  /** Folders still to be cleaned for deleted chats. */
  w.open = () => w.sql((db) => db.prepare("SELECT session_id, journal_dir FROM chat_journals WHERE deleted_at IS NOT NULL AND journal_dir IS NOT NULL ORDER BY 1, 2").all().map((r) => [r.session_id, r.journal_dir]));
  w.age = (sid, days) => w.sql((db) => db.prepare("UPDATE chat_journals SET deleted_at = deleted_at - ? WHERE session_id = ?").run(days * DAY, sid));
  /** Journal with one part, raw and saved checkpoint, as left by earlier turns. */
  w.leave = (sid, journalDir = w.journalDir) => {
    writeFileSync(join(journalDir, `Conduit-Journal-${sid}.md`), `journal of ${sid}\n`);
    writeFileSync(join(journalDir, `Conduit-Journal-${sid}-Teil-1.md`), `part of ${sid}\n`);
    writeFileSync(join(w.cpDir, `${sid}.json`), JSON.stringify({ next: `state of ${sid}` }));
    writeFileSync(join(w.cpDir, `${sid}.saved.json`), JSON.stringify({ ts: 1, assistantId: null, cp: { next: `state of ${sid}` } }));
  };
  w.leaveOverview = (sids) => writeFileSync(join(w.journalDir, OVERVIEW), ["# Overview", "",
    ...sids.flatMap((sid) => [`- 2026-01-01T00:00:00Z · erfolgreich beendet · Sitzung \`${sid}\` · Aufgabe \`a\``, `  - Journal: \`Conduit-Journal-${sid}.md\``]), ""].join("\n"));
  w.overview = () => readFileSync(join(w.journalDir, OVERVIEW), "utf8");
  /** All files of a chat with their content. */
  w.files = (sid) => Object.fromEntries([w.journalDir, w.cpDir].flatMap((d) => readdirSync(d).filter((f) => f.includes(sid)).sort().map((f) => [f, readFileSync(join(d, f), "utf8")])));
  return w;
}

after(async () => {
  for (const w of worlds) {
    await w.stop("SIGKILL");
    for (const d of [join(w.dir, "volumes"), w.journalDir, w.cpDir]) { try { chmodSync(d, 0o700); } catch { /* gone */ } }
    rmSync(w.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("retention removes the files of expired chats only, with the journal on or switched off", { ...POSIX, timeout: 240_000 }, async () => {
  const on = await world(), off = await world(), warm = await world();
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
  assert.equal((await c.prompt("B1", "hang")).type, "chunk");
  // Two more behind warm agents: one has background work left, one is idle.
  await warm.start({ CONDUIT_RETENTION_DAYS: "30", CONDUIT_WARM: "1" });
  await warm.replayKnown();
  assert.equal((await (await warm.client(WORKING)).prompt("W1", "background")).type, "done");
  assert.equal((await (await warm.client(IDLE)).prompt("W2", "later")).type, "done");
  await until(() => warm.logged("warm_background", WORKING), "the background work");
  for (const [w, sid] of [[on, BUSY], [warm, WORKING], [warm, IDLE]]) w.sql((db) => {
    const t = Date.now() - 40 * DAY;
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(t, sid);
    db.prepare("UPDATE messages SET ts = ? WHERE session_id = ?").run(t, sid);
  });
  const kept = [[on, CURRENT], [on, BUSY], [on, ORPHAN], [off, CURRENT], [off, ORPHAN], [warm, WORKING]].map(([w, sid]) => [w, sid, w.files(sid)]);
  for (const [, sid, files] of kept) assert.equal(Object.keys(files).length, sid === BUSY || sid === WORKING ? 1 : 4, sid);
  const viewer = await on.client(OLD);

  // Housekeeping runs one minute after the start; until then nothing goes.
  for (const w of [on, off]) assert.deepEqual([w.chats().includes(OLD), Object.keys(w.files(OLD)).length, w.open()], [true, 4, []]);
  for (const w of [on, off]) {
    await until(() => !w.chats().includes(OLD), "housekeeping", 90_000);
    await until(() => Object.keys(w.files(OLD)).length === 0, "the files to go", 5_000);
    // The overview is rewritten right after the files are gone.
    await until(() => !w.overview().includes(OLD), "the overview to lose the chat", 5_000);
    assert.ok(w.overview().includes(CURRENT));
  }
  await until(() => !warm.chats().includes(IDLE), "housekeeping", 90_000);
  await until(() => Object.keys(warm.files(IDLE)).length === 0, "the files to go", 5_000);
  assert.deepEqual([on.chats(), off.chats(), warm.chats()], [[CURRENT, BUSY], [CURRENT], [WORKING]]);
  for (const [w, sid, files] of kept) assert.deepEqual(w.files(sid), files, `files of ${sid} changed`);
  // An app that still has the expired chat open cannot bring it back.
  assert.equal((await viewer.prompt("V1")).message, DELETED);
  assert.deepEqual([on.run("V1"), on.chats(), on.files(OLD)], [undefined, [CURRENT, BUSY], {}]);
  // Nor can its agent, when it goes on by itself. What it saves goes with the next run.
  writeFileSync(join(warm.dir, "runs.jsonl.later"), "");
  await until(() => warm.logged("warm_exit", IDLE), "the idle agent to end");
  assert.ok(!warm.logged("warm_follow_up", IDLE), "a turn started in a chat that is gone");
  assert.deepEqual([warm.chats(), Object.keys(warm.files(IDLE))], [[WORKING], [`${IDLE}.json`]]);
  for (const w of [on, off, warm]) await w.stop();
});

test("deleted by hand: the noted folder is cleaned, late files go too, the id stays taken for good", POSIX, async () => {
  const w = await world();
  const first = w.journalDir;
  await w.start();
  assert.equal((await (await w.client(OLD)).prompt("A1")).type, "done");
  await w.stop();
  w.chat(FOREIGN, 1, "someone@example.org");
  w.leave(FOREIGN);
  assert.ok(w.overview().includes(OLD));

  // The journal moves to another folder, where files of the same name lie.
  const second = join(w.dir, "second");
  mkdirSync(second);
  w.leave(OLD, second);
  await w.start({ CONDUIT_JOURNAL_DIR: second });
  const c = await w.client();
  const kept = w.files(FOREIGN);
  assert.equal((await c.call("DELETE", `/api/sessions/${FOREIGN}`)).status, 404);
  assert.equal((await c.call("DELETE", `/api/sessions/${OLD}`)).status, 200);
  assert.deepEqual([w.files(OLD), w.files(FOREIGN), w.chats(), w.open()], [{}, kept, [FOREIGN], [[OLD, first]]]);
  assert.ok(!w.overview().includes(OLD), "entry in the overview of the folder used before");
  assert.equal(readdirSync(second).filter((f) => f.includes(OLD)).length, 2, "files in a folder never noted for the chat");

  // No app gets the id back, now ...
  assert.equal((await (await w.client(OLD)).prompt("R1")).message, DELETED);
  // ... after a restart, which also takes what was saved late ...
  w.leave(OLD, first);
  rmSync(join(first, `Conduit-Journal-${OLD}.md`)); // cut off half-way
  await w.stop("SIGKILL");
  await w.start({ CONDUIT_JOURNAL_DIR: second });
  assert.deepEqual([w.files(OLD), w.open()], [{}, [[OLD, first]]]);
  assert.equal((await (await w.client(OLD)).prompt("R1")).message, DELETED);
  // ... or when the 30 days are over.
  await w.stop();
  w.age(OLD, 31);
  w.leave(OLD, first);
  await w.start({ CONDUIT_JOURNAL_DIR: second });
  assert.deepEqual([w.files(OLD), w.open()], [{}, []]);
  assert.equal((await (await w.client(OLD)).prompt("R1")).message, DELETED);
  assert.deepEqual([w.run("R1"), w.chats(), w.files(FOREIGN)], [undefined, [FOREIGN], kept]);
  await w.stop();
});

test("the journal folder cannot be reached: the deletion stays open and is done once the folder is back", { ...NOT_ROOT, timeout: 240_000 }, async () => {
  const w = await world();
  await w.start(); // creates the database
  await w.stop();
  // A drive that is not mounted: the bridge cannot create the folder either.
  const volumes = join(w.dir, "volumes");
  w.journalDir = join(volumes, "drive", "journal");
  mkdirSync(w.journalDir, { recursive: true });
  const env = { CONDUIT_JOURNAL_DIR: w.journalDir, CONDUIT_RETENTION_DAYS: "30" };
  // Expired and deleted by hand, there at the start or only afterwards; one stays.
  w.chat(OLD, 40);
  w.chat(CURRENT, 2);
  w.chat(BUSY, 2);
  const gone = [OLD, CURRENT, WORKING, IDLE];
  for (const sid of [...gone, BUSY]) w.leave(sid);
  w.leaveOverview([...gone, BUSY]);
  const kept = w.files(BUSY);
  renameSync(join(volumes, "drive"), join(w.dir, "away"));
  chmodSync(volumes, 0o500);

  await w.start(env);
  const noted = w.sql((db) => db.prepare("SELECT session_id, journal_dir FROM chat_journals ORDER BY 1").all().map((r) => [r.session_id, r.journal_dir]));
  assert.deepEqual(noted, [OLD, CURRENT, BUSY].map((sid) => [sid, w.journalDir]), "noted at the start");
  w.chat(WORKING, 40);
  w.chat(IDLE, 2);
  const c = await w.client();
  for (const sid of [CURRENT, IDLE]) assert.equal((await c.call("DELETE", `/api/sessions/${sid}`)).status, 200);
  await until(() => !w.chats().includes(OLD) && !w.chats().includes(WORKING), "housekeeping", 90_000);
  const open = gone.map((sid) => [sid, w.journalDir]);
  assert.deepEqual([w.chats(), w.open()], [[BUSY], open]);
  // Also when the 30 days are over before the folder is back.
  await w.stop();
  for (const sid of gone) w.age(sid, 31);
  await w.start(env);
  assert.deepEqual(w.open(), open);
  await w.stop();

  chmodSync(volumes, 0o700);
  renameSync(join(w.dir, "away"), join(volumes, "drive"));
  for (const sid of gone) assert.ok(Object.keys(w.files(sid)).length >= 2 && w.overview().includes(sid));
  await w.start(env);
  assert.deepEqual([gone.map((sid) => w.files(sid)), w.files(BUSY), w.open()], [[{}, {}, {}, {}], kept, []]);
  assert.ok(gone.every((sid) => !w.overview().includes(sid)) && w.overview().includes(BUSY));
  await w.stop();
});

test("an agent at work: its end writes nothing, what it saves late goes with the next run", POSIX, async () => {
  const w = await world();
  await w.start();
  assert.equal((await (await w.client(OLD)).prompt("S1", "hang")).type, "chunk");
  assert.deepEqual(Object.keys(w.files(OLD)), [`Conduit-Journal-${OLD}.md`]);
  assert.equal((await (await w.client()).call("DELETE", `/api/sessions/${OLD}`)).status, 200);
  await until(() => Object.keys(w.files(OLD)).length > 0, "the late checkpoint", 5_000);
  assert.deepEqual(Object.keys(w.files(OLD)), [`${OLD}.json`]);
  await w.stop();
  assert.deepEqual(Object.keys(w.files(OLD)), [`${OLD}.json`], "the shutdown wrote for the deleted chat");
  await w.start();
  assert.deepEqual(w.files(OLD), {});
  await w.stop();
});

test("a warm agent with background work, or in a turn of its own: the deletion ends it, it brings nothing back", POSIX, async () => {
  const w = await world();
  await w.start({ CONDUIT_WARM: "1" });
  await w.replayKnown();
  for (const [sid, scenario] of [[OLD, "background"], [CURRENT, "own"]]) {
    const c = await w.client(sid);
    assert.equal((await c.prompt(`T${scenario}`, scenario)).type, "done");
    if (scenario === "own") await until(() => c.frames.some((f) => f.type === "chunk" && f.text === "own report"), "its own turn");
    else await until(() => w.logged("warm_background", sid), "the background work");
    assert.deepEqual(Object.keys(w.files(sid)), [`Conduit-Journal-${sid}.md`]);
    await until(() => existsSync(join(w.journalDir, OVERVIEW)) && w.overview().includes(sid), "the overview");
    assert.equal((await (await w.client()).call("DELETE", `/api/sessions/${sid}`)).status, 200);
    // It ignores the request to stop, saves and starts another turn first.
    await until(() => w.logged("warm_exit", sid), "the agent to end", 15_000);
    assert.deepEqual([w.chats(), Object.keys(w.files(sid))], [[], [`${sid}.json`]]);
    assert.equal(w.logged("warm_follow_up", sid), scenario === "own", "a turn started in the deleted chat");
    assert.ok(!w.overview().includes(sid));
    assert.equal((await (await w.client(sid)).prompt("R1")).message, DELETED);
  }
  await w.stop();
  // The first one's late file went with the second deletion.
  assert.deepEqual([OLD, CURRENT].map((sid) => Object.keys(w.files(sid))), [[], [`${CURRENT}.json`]], "the shutdown wrote for a deleted chat");
  assert.deepEqual(w.runs("R1"), []);
  await w.start({ CONDUIT_WARM: "1" });
  assert.deepEqual([w.files(OLD), w.files(CURRENT), w.chats()], [{}, {}, []]);
  await w.stop();
});

test("files that cannot be removed are reported and go after a crash", NOT_ROOT, async () => {
  const w = await world();
  await w.start();
  await w.stop();
  w.chat(OLD, 1);
  w.leave(OLD);
  const files = w.files(OLD);
  await w.start();
  const c = await w.client();
  for (const d of [w.journalDir, w.cpDir]) chmodSync(d, 0o500);
  assert.equal((await c.call("DELETE", `/api/sessions/${OLD}`)).status, 200);
  const { journal } = (await c.call("GET", "/api/status")).body;
  assert.equal(journal.ok, false);
  assert.deepEqual(journal.errors.map((e) => e.what).filter((x) => x.endsWith("_delete")).sort(), ["checkpoint_delete", "journal_delete"]);
  await w.stop("SIGKILL");
  assert.deepEqual([w.chats(), w.files(OLD)], [[], files]);
  // However long it takes, the job stays open until the files are gone.
  w.age(OLD, 31);
  await w.start();
  assert.deepEqual([w.files(OLD), w.open()], [files, [[OLD, w.journalDir]]]);
  await w.stop();
  for (const d of [w.journalDir, w.cpDir]) chmodSync(d, 0o700);
  await w.start();
  assert.deepEqual([w.files(OLD), w.open()], [{}, []]);
  await w.stop();
});

test("an agent gets no journal or checkpoint path from the environment of the bridge", POSIX, async () => {
  const w = await world();
  const outer = { CONDUIT_JOURNAL_FILE: join(w.dir, "outer.md"), CONDUIT_CHECKPOINT_FILE: join(w.dir, "outer.json") };
  for (const warm of [false, true]) {
    for (const on of [false, true]) {
      const tag = `E${Number(warm)}${Number(on)}`;
      await w.start({ ...outer, CONDUIT_WARM: warm ? "1" : "0", CONDUIT_JOURNAL: on ? "1" : "0" });
      if (warm) await w.replayKnown();
      assert.equal((await (await w.client(CURRENT)).prompt(tag)).type, "done");
      const own = on ? [join(w.journalDir, `Conduit-Journal-${CURRENT}.md`), join(w.cpDir, `${CURRENT}.json`)] : [null, null];
      const r = w.run(tag);
      assert.deepEqual([r.warm, r.journal, r.checkpoint], [warm, ...own]);
      await w.stop();
    }
  }
  // Nor does the run that only asks claude for its options.
  assert.deepEqual(w.runs("help").map((r) => [r.journal, r.checkpoint]), [[null, null], [null, null]]);
});
