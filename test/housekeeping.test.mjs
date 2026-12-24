// Retention and log rotation against a throwaway history database (the real
// schema from db.mjs) and a temp directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, utimesSync, statSync, openSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readHousekeepingPolicy, purgeExpiredHistory, enableSecureDelete, sweepOldFiles, PASTE_NAME_RE, rotateOwnLog, rotateServiceLogs,
} from "../src/housekeeping.mjs";

const dir = mkdtempSync(join(tmpdir(), "conduit-housekeeping-"));
let closeDb = () => {};
// Not after(): see agent-policy.test.mjs. Windows keeps the database locked
// until it is closed.
process.on("exit", () => {
  try { closeDb(); } catch {}
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
});

process.env.DB_DIR = join(dir, "db");
const { db, deleteSession, ensureSession, isDeletedChat, noteChatDeleted, noteJournalFolder, noteMissingJournalFolders, deletedChatFolders, finishDeletedChatFolder } = await import("../src/db.mjs");
closeDb = () => db.close();

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 9, 12);

function chat(id, lastActivityDaysAgo, { messages = [], audit = [] } = {}) {
  const t = NOW - lastActivityDaysAgo * DAY;
  db.prepare("INSERT INTO sessions (id, user_email, title, created_at, updated_at) VALUES (?, 'u@example.com', 't', ?, ?)").run(id, t - DAY, t);
  for (const [mid, daysAgo] of messages) {
    db.prepare("INSERT INTO messages (id, session_id, role, content, ts) VALUES (?, ?, 'user', 'x', ?)").run(mid, id, NOW - daysAgo * DAY);
  }
  for (const [aid, daysAgo, status = "done"] of audit) {
    db.prepare("INSERT INTO audit_log (id, session_id, ts, tool, status) VALUES (?, ?, ?, 'Bash', ?)").run(aid, id, NOW - daysAgo * DAY, status);
  }
}
const ids = (table) => db.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map((r) => r.id);

test("defaults keep today's behaviour", () => {
  const p = readHousekeepingPolicy({});
  assert.deepEqual(
    { chat: p.chatDays, audit: p.auditDays, paste: p.pasteDays, logMax: p.logMaxBytes, logFiles: p.logFiles, stdout: p.logStdout, svc: p.serviceLogMaxBytes },
    { chat: 0, audit: 0, paste: 30, logMax: 10 * 1024 * 1024, logFiles: 5, stdout: true, svc: 0 },
  );
  assert.deepEqual(p.errors, []);
  const bad = readHousekeepingPolicy({ CONDUIT_RETENTION_DAYS: "-3", CONDUIT_LOG_FILES: "lots" });
  assert.equal(bad.chatDays, 0);
  assert.equal(bad.logFiles, 5);
  assert.equal(bad.errors.length, 2);
  assert.equal(readHousekeepingPolicy({}, { serviceLogDirDefault: "/x/logs" }).serviceLogDir, "/x/logs");
});

test("no retention set: nothing is deleted", () => {
  chat("keep-old", 400, { messages: [["m0", 400]] });
  assert.deepEqual(purgeExpiredHistory(db, { now: NOW }), { sessions: 0, audit: 0 });
  assert.ok(ids("sessions").includes("keep-old"));
  db.prepare("DELETE FROM sessions").run();
});

test("chats past the retention go with their messages and audit; recent and busy ones stay", () => {
  chat("old", 40, { messages: [["m1", 41], ["m2", 40]], audit: [["a1", 40]] });
  // updated_at is old, but a message is recent: last activity counts.
  chat("revived", 40, { messages: [["m3", 2]] });
  chat("recent", 5, { messages: [["m4", 5]], audit: [["a2", 5]] });
  chat("busy", 60, { messages: [["m5", 60]] });
  assert.equal(enableSecureDelete(db), true);
  const r = purgeExpiredHistory(db, { chatDays: 30, now: NOW, keep: new Set(["busy"]) });
  assert.deepEqual(r, { sessions: 1, audit: 0 });
  assert.deepEqual(ids("sessions"), ["busy", "recent", "revived"]);
  assert.deepEqual(ids("messages"), ["m3", "m4", "m5"]);
  assert.deepEqual(ids("audit_log"), ["a2"]);
  db.prepare("DELETE FROM sessions").run();
});

const deleted = () => deletedChatFolders().map((c) => [c.sid, c.folder]).sort();
const clearAll = () => db.exec("DELETE FROM sessions; DELETE FROM chat_journals");
const OWNER = "u@example.com";

test("only chats that were really removed are noted as deleted", () => {
  chat("stays", 40);
  chat("goes", 40);
  // A DELETE that has no effect.
  db.exec("CREATE TEMP TRIGGER keep_it BEFORE DELETE ON sessions WHEN OLD.id = 'stays' BEGIN SELECT RAISE(IGNORE); END");
  try {
    assert.deepEqual(purgeExpiredHistory(db, { chatDays: 30, now: NOW, onDelete: (id) => noteChatDeleted(id, "/j") }), { sessions: 1, audit: 0 });
    assert.equal(deleteSession("stays", OWNER, "/j").changes, 0);
  } finally { db.exec("DROP TRIGGER keep_it"); }
  assert.equal(deleteSession("stays", "someone@example.org", "/j").changes, 0);
  assert.deepEqual([deleted(), ids("sessions"), isDeletedChat("stays")], [[["goes", "/j"]], ["stays"], false]);
  clearAll();
});

test("a chat and the note that it was deleted are stored together or not at all", () => {
  const purge = () => purgeExpiredHistory(db, { chatDays: 30, now: NOW, onDelete: (id) => noteChatDeleted(id, "/j") });
  chat("x1", 40);
  chat("x2", 40);
  // The second chat cannot be deleted: the first one comes back, its note goes.
  db.exec("CREATE TEMP TRIGGER fail_it BEFORE DELETE ON sessions WHEN OLD.id = 'x2' BEGIN SELECT RAISE(ABORT, 'no'); END");
  try { assert.throws(purge, /no/); } finally { db.exec("DROP TRIGGER fail_it"); }
  // The note cannot be stored: the chat stays.
  db.exec("CREATE TEMP TRIGGER fail_note BEFORE INSERT ON chat_journals BEGIN SELECT RAISE(ABORT, 'full'); END");
  try {
    assert.throws(purge, /full/);
    assert.throws(() => deleteSession("x1", OWNER, "/j"), /full/);
  } finally { db.exec("DROP TRIGGER fail_note"); }
  assert.deepEqual([ids("sessions"), deleted()], [["x1", "x2"], []]);
  clearAll();
});

test("every folder a chat's journal was written in is noted before the deletion", () => {
  chat("moved", 1);
  chat("before", 1);
  noteJournalFolder("moved", "/a");
  noteJournalFolder("moved", "/b");
  noteJournalFolder("moved", "/a");
  // Chats from before the table existed get the current folder, others keep theirs.
  assert.equal(noteMissingJournalFolders("/c"), 1);
  assert.equal(noteMissingJournalFolders("/d"), 0);
  assert.deepEqual(deleted(), [], "noting a folder deletes nothing");
  for (const id of ["moved", "before"]) deleteSession(id, OWNER, "/current");
  assert.deepEqual(deleted(), [["before", "/c"], ["moved", "/a"], ["moved", "/b"]]);
  clearAll();
});

test("the id of a deleted chat is never used again, also when its files are long gone", () => {
  assert.equal(ensureSession("used", OWNER).id, "used");
  deleteSession("used", OWNER, "/j");
  assert.equal(ensureSession("used", OWNER), null);
  finishDeletedChatFolder("used", "/j");
  assert.deepEqual(deleted(), []);
  assert.deepEqual([ensureSession("used", OWNER), ensureSession("used", "someone@example.org"), ids("sessions")], [null, null, []]);
  assert.equal(ensureSession("fresh", OWNER).id, "fresh");
  // An older bridge does not know the rule. A chat it made is left alone here
  // until it is deleted in turn.
  chat("used", 1);
  noteMissingJournalFolders("/k");
  assert.equal(ensureSession("used", OWNER).id, "used");
  assert.deepEqual(deleted(), []);
  deleteSession("used", OWNER, "/j");
  assert.deepEqual(deleted(), [["used", "/k"]]);
  clearAll();
});

test("audit retention trims old steps but keeps the chats and running steps", () => {
  chat("c", 1, { messages: [["m6", 1]], audit: [["old-step", 20], ["running-step", 20, "running"], ["new-step", 1]] });
  const r = purgeExpiredHistory(db, { auditDays: 7, now: NOW });
  assert.deepEqual(r, { sessions: 0, audit: 1 });
  assert.deepEqual(ids("audit_log"), ["new-step", "running-step"]);
  assert.deepEqual(ids("messages"), ["m6"]);
  db.prepare("DELETE FROM sessions").run();
});

test("attachments older than the limit are swept, 0 keeps them", () => {
  const p = join(dir, "pastes");
  mkdirSync(p);
  writeFileSync(join(p, "old.png"), "x");
  writeFileSync(join(p, "new.png"), "x");
  const old = (NOW - 31 * DAY) / 1000;
  utimesSync(join(p, "old.png"), old, old);
  assert.equal(sweepOldFiles(p, 0, NOW), 0);
  assert.equal(sweepOldFiles(p, 30 * DAY, NOW + 0), 1);
  assert.deepEqual(readdirSync(p), ["new.png"]);
  assert.equal(sweepOldFiles(join(dir, "missing"), DAY), 0);
});

test("bridge.log rotation keeps the configured number of files", () => {
  const d = join(dir, "own");
  mkdirSync(d);
  const f = join(d, "bridge.log");
  for (let i = 0; i < 5; i++) {
    writeFileSync(f, "x".repeat(200 + i));
    assert.equal(rotateOwnLog(f, 100, 3), true);
  }
  assert.equal(rotateOwnLog(join(d, "none.log"), 100, 3), false);
  assert.deepEqual(readdirSync(d).sort(), ["bridge.log.1", "bridge.log.2"]);
  assert.equal(statSync(f + ".1").size, 204);
});

test("service logs are copied and truncated in place, so an open writer keeps appending", () => {
  const d = join(dir, "svc");
  mkdirSync(d);
  const f = join(d, "de.tryconduit.tunnel.err.log");
  writeFileSync(f, "a".repeat(2000));
  writeFileSync(join(d, "small.log"), "b");
  writeFileSync(join(d, "notes.txt"), "c".repeat(2000));
  assert.deepEqual(rotateServiceLogs(d, 0, 3), [], "off by default");
  assert.deepEqual(rotateServiceLogs(d, 1000, 2), ["de.tryconduit.tunnel.err.log"]);
  assert.equal(statSync(f).size, 0);
  assert.equal(readFileSync(f + ".1", "utf8").length, 2000);
  for (let i = 0; i < 3; i++) { writeFileSync(f, "z".repeat(1500)); rotateServiceLogs(d, 1000, 2); }
  assert.deepEqual(readdirSync(d).sort(), [
    "de.tryconduit.tunnel.err.log", "de.tryconduit.tunnel.err.log.1", "de.tryconduit.tunnel.err.log.2", "notes.txt", "small.log",
  ]);
  assert.ok(!existsSync(f + ".3"));
});

test("a writer holding the file open in append mode (like launchd) continues at the new end",
  { skip: process.platform === "win32" && "only launchd writes service logs; the Windows tasks do not" }, () => {
  const d = join(dir, "append");
  mkdirSync(d);
  const f = join(d, "de.tryconduit.bridge.out.log");
  const fd = openSync(f, "a");
  try {
    writeSync(fd, "o".repeat(3000));
    assert.deepEqual(rotateServiceLogs(d, 1000, 3), ["de.tryconduit.bridge.out.log"]);
    writeSync(fd, "after\n");
  } finally { closeSync(fd); }
  assert.equal(readFileSync(f, "utf8"), "after\n");
  assert.equal(statSync(f + ".1").size, 3000);
});

test("paste sweep only touches files named the way the bridge names attachments", () => {
  const dir = mkdtempSync(join(tmpdir(), "paste-pattern-"));
  const old = NOW - 40 * DAY;
  const ours = ["1760000000000-0a1b2c3d.png", "1760000000001-deadbeef.txt", "1760000000002-01234567"];
  const theirs = ["notes.txt", ".zshrc", "Documents.pdf", "1760000000000-0a1b2c3d.png.bak", "176000000000-0a1b2c3d.png"];
  for (const n of [...ours, ...theirs]) { writeFileSync(join(dir, n), "x"); utimesSync(join(dir, n), old / 1000, old / 1000); }
  assert.equal(sweepOldFiles(dir, 30 * DAY, NOW, PASTE_NAME_RE), ours.length);
  for (const n of theirs) assert.ok(existsSync(join(dir, n)), `${n} kept`);
  for (const n of ours) assert.ok(!existsSync(join(dir, n)), `${n} removed`);
  rmSync(dir, { recursive: true, force: true });
});
