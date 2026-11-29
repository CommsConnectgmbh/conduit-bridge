// Apple Reminders and Calendar (3.10.0): the collector with a stand-in
// osascript, and the connection kinds gated to macOS. The real EventKit read
// is proven live on the owner's Mac (release evidence), because it needs the
// owner's macOS permission for the bridge's own program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPLE_SCRIPT, appleAvailable, appleEnv, appleSource } from "../src/apple.mjs";
import { createConnections } from "../src/connections.mjs";
import { zonedTime } from "../src/schedule-time.mjs";

const POSIX = process.platform !== "win32";
const ptest = (name, fn) => test(name, { skip: !POSIX }, fn);
const TZ = "Europe/Berlin";
const NOW = zonedTime("2026-11-30", 6, 0, TZ);
const sandbox = () => { const d = mkdtempSync(join(tmpdir(), "conduit-apple-")); chmodSync(d, 0o700); return d; };

/** A stand-in osascript: records argv and env, answers with the given JSON. */
function fakeOsa(dir, answer, { code = 0, sleep = 0 } = {}) {
  const ans = join(dir, "answer.json");
  writeFileSync(ans, typeof answer === "string" ? answer : JSON.stringify(answer));
  const p = join(dir, "osascript");
  writeFileSync(p, `#!/bin/sh
"${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), env: process.env }))' "${dir}/call.json" "$@"
${sleep ? `sleep ${sleep}` : ""}
cat "${ans}"
exit ${code}
`);
  chmodSync(p, 0o700);
  return { bin: p, call: () => JSON.parse(readFileSync(join(dir, "call.json"), "utf8")) };
}
const conn = { sourceId: "c-1", title: "Reminders" };
const opts = (bin, extra = {}) => ({ tz: TZ, now: NOW, bin, available: true, env: { PATH: process.env.PATH, HOME: "/Users/x", BRIDGE_SECRET: "s", CLAUDE_CODE_OAUTH_TOKEN: "t" }, ...extra });

ptest("reminders: open ones become to-dos with a stable ref; argv and env are fixed", async () => {
  const dir = sandbox();
  const osa = fakeOsa(dir, { status: 3, items: [
    { id: "A1DB7A8C-371E-458B-A750-CDAD2D3E7B29", title: "Call the tax office\u0007", list: "Work", due: "2026-12-01T08:00:00.000Z", priority: 1 },
    { id: "B2", title: "Buy milk", list: "Home", due: null, priority: 0 },
    { id: "bad id with spaces", title: "Kept in the text, no to-do", list: "Home", due: null, priority: 0 },
  ], cut: false });
  const s = await appleSource(conn, { kind: "apple_reminders", ...opts(osa.bin) });
  assert.equal(s.status, "ok");
  assert.equal(s.count, 3);
  assert.deepEqual(s.tasks.map((t) => t.ref), ["rem:A1DB7A8C-371E-458B-A750-CDAD2D3E7B29", "rem:B2"]);
  assert.equal(s.tasks[0].text, "Call the tax office (due Tue 01/12, 09:00)");
  assert.equal(s.tasks[0].url, null);
  assert.match(s.text, /- Call the tax office \[Work\] \(due Tue 01\/12, 09:00\) \(high priority\)/);
  assert.match(s.text, /Kept in the text, no to-do/);
  assert.ok(!s.text.includes("\u0007"), "control characters removed");
  const c = osa.call();
  assert.deepEqual(c.argv.slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.equal(c.argv[3], APPLE_SCRIPT, "the bridge's own script, never anything from the app");
  assert.deepEqual(c.argv.slice(4), ["reminders", String(zonedTime("2026-11-30", 0, 0, TZ)), String(zonedTime("2026-12-02", 0, 0, TZ)), "100"]);
  assert.equal(c.env.BRIDGE_SECRET, undefined);
  assert.equal(c.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(c.env.PATH, "/usr/bin:/bin");
});

ptest("calendar: today and tomorrow as lines, all-day and cancelled marked, no to-dos", async () => {
  const dir = sandbox();
  const osa = fakeOsa(dir, { status: 3, items: [
    { title: "Dentist", start: "2026-11-30T08:00:00.000Z", end: "2026-11-30T08:30:00.000Z", allDay: false, location: "Praxis", calendar: "Privat", cancelled: false },
    { title: "Holiday", start: "2026-11-30T23:00:00.000Z", end: "2026-12-01T23:00:00.000Z", allDay: true, day: "2026-12-01", location: null, calendar: "Feiertage", cancelled: false },
    { title: "Call", start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T10:15:00.000Z", allDay: false, location: null, calendar: "Work", cancelled: true },
  ] });
  const s = await appleSource({ sourceId: "c-2", title: "Calendar" }, { kind: "apple_calendar", ...opts(osa.bin) });
  assert.equal(s.status, "ok");
  assert.equal(s.count, 3);
  assert.equal(s.tasks, undefined, "a calendar says nothing about to-dos");
  assert.match(s.text, /Mon 30\/11, 09:00 to Mon 30\/11, 09:30: Dentist @ Praxis \[Privat\]/);
  assert.match(s.text, /Tue 01\/12, all day: Holiday \[Feiertage\]/);
  assert.match(s.text, /Call \[Work\] \(cancelled\)/);
  assert.equal(osa.call().argv[4], "calendar");
});

ptest("macOS access: not asked, denied and write-only each say where to allow it; nothing is listed", async () => {
  for (const [status, re] of [[0, /has not been asked yet/], [2, /access not allowed: allow it in System Settings > Privacy & Security > Reminders/], [4, /write-only/]]) {
    const dir = sandbox();
    const s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, { status, asked: status === 0 }).bin) });
    assert.equal(s.status, "error", String(status));
    assert.match(s.error, re);
    assert.equal(s.tasks, undefined, "an error closes no to-dos");
  }
  const dir = sandbox();
  const s = await appleSource({ sourceId: "c-2", title: "Calendar" }, { kind: "apple_calendar", ...opts(fakeOsa(dir, { status: 2 }).bin) });
  assert.match(s.error, /Privacy & Security > Calendars/);
});

ptest("a list at the limit is truncated (so it closes nothing); failures are errors, never a partial list", async () => {
  let dir = sandbox();
  let s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, { status: 3, items: [{ id: "A", title: "x" }], cut: true }).bin) });
  assert.equal(s.status, "truncated");
  dir = sandbox();
  s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, { status: 3, items: [] }, { code: 1 }).bin) });
  assert.deepEqual([s.status, s.error], ["error", "Reminders could not be read"]);
  dir = sandbox();
  s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, "not json").bin) });
  assert.match(s.error, /unexpected format/);
  dir = sandbox();
  s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, { status: 3 }).bin) });
  assert.match(s.error, /unexpected format/, "no items is not an empty list");
  dir = sandbox();
  const t0 = Date.now();
  s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, { status: 3, items: [] }, { sleep: 30 }).bin, { timeoutMs: 500 }) });
  assert.match(s.error, /did not answer in time/);
  assert.ok(Date.now() - t0 < 5000);
  s = await appleSource(conn, { kind: "apple_reminders", ...opts("/nonexistent/osascript") });
  assert.equal(s.status, "error");
  s = await appleSource(conn, { kind: "apple_reminders", ...opts("/usr/bin/true", { available: false }) });
  assert.match(s.error, /need the bridge on a Mac/);
});

test("the script only reads: no save, remove or commit; only two modes", () => {
  assert.doesNotMatch(APPLE_SCRIPT, /save|remove|commit|delete|doShellScript|\$\.system|NSTask|openURL/i);
  assert.match(APPLE_SCRIPT, /mode !== 'reminders' && mode !== 'calendar'/);
  assert.deepEqual(Object.keys(appleEnv({ HOME: "/h", PATH: "/opt/x", SECRET: "s", LANG: "de_DE.UTF-8" })).sort(), ["HOME", "LANG", "PATH"]);
  assert.equal(appleAvailable({ platform: "linux", exists: () => true }), false);
  assert.equal(appleAvailable({ platform: "darwin", exists: () => false }), false);
  assert.equal(appleAvailable({ platform: "darwin", exists: () => true }), true);
});

ptest("connections: Apple kinds only on a Mac; a reminder reaches the briefing's sources with its to-do", async () => {
  const mk = (extra) => createConnections({ db: new DatabaseSync(":memory:"), now: () => NOW, deps: { claudeBin: "claude", ghBin: null, connectorConfigDir: "/x", workDir: "/x", env: {}, tz: () => TZ, connectorsEnabled: true, ...extra } });
  const off = mk({ appleAvailable: false });
  assert.ok(!(await off.status()).kinds.some((k) => k.kind.startsWith("apple_")), "not offered off a Mac");
  assert.equal((await off.add({ kind: "apple_reminders" })).error, "kind");
  const dir = sandbox();
  const osa = fakeOsa(dir, { status: 3, items: [{ id: "R1", title: "Pay the invoice", list: "Work", due: null, priority: 0 }] });
  const on = mk({ appleAvailable: true, appleBin: osa.bin });
  const kinds = (await on.status()).kinds.filter((k) => k.kind.startsWith("apple_"));
  assert.deepEqual(kinds.map((k) => [k.kind, k.title, k.available, k.viaClaude]), [["apple_reminders", "Apple Reminders", true, false], ["apple_calendar", "Apple Calendar", true, false]]);
  const a = (await on.add({ kind: "apple_reminders" })).connection;
  assert.equal(a.title, "Apple Reminders");
  const chk = await on.check(a.id);
  assert.deepEqual(chk.result, { status: "ok", count: 1 });
  const srcs = await on.extraSources();
  assert.equal(srcs.length, 1);
  assert.deepEqual(srcs[0].tasks, [{ ref: "rem:R1", text: "Pay the invoice", url: null }]);
  assert.match(srcs[0].text, /Pay the invoice \[Work\]/);
});

// ── The JXA script itself, run against a stand-in EventKit ─────────────────
// (the real one needs the owner's macOS permission; these cover the script's
// own decisions: nil answers, due days without a time, all-day days).
const NIL = { isNil: () => true };
const nsDate = (ms) => ({ timeIntervalSince1970: ms / 1000, __ms: ms });
const nsArray = (xs) => ({ count: xs.length, objectAtIndex: (i) => xs[i] });
function runScript(mode, { reminders, events, status = 3, macDay = (ms) => new Date(ms).toISOString().slice(0, 10) } = {}) {
  const store = {
    predicateForIncompleteRemindersWithDueDateStartingEndingCalendars: () => ({}),
    predicateForEventsWithStartDateEndDateCalendars: () => ({}),
    fetchRemindersMatchingPredicateCompletion: (_p, cb) => cb(reminders),
    eventsMatchingPredicate: () => events,
  };
  const $ = Object.assign(() => NIL, {
    EKEntityTypeReminder: 1, EKEntityTypeEvent: 0, NSDefaultRunLoopMode: "default",
    EKEventStore: { authorizationStatusForEntityType: () => status, alloc: { init: store } },
    NSRunLoop: { currentRunLoop: { runModeBeforeDate: () => true } },
    NSDate: { dateWithTimeIntervalSinceNow: () => ({}), dateWithTimeIntervalSince1970: (s) => nsDate(s * 1000) },
    NSCalendar: { currentCalendar: {
      dateFromComponents: (c) => nsDate(Date.UTC(c.year, c.month - 1, c.day, c.hour >= 0 && c.hour < 24 ? c.hour : 0)),
      componentsFromDate: (_u, d) => { const [y, m, dd] = macDay(d.__ms).split("-").map(Number); return { year: y, month: m, day: dd }; },
    } },
  });
  const ObjC = { import: () => {}, unwrap: (v) => v };
  const run = new Function("ObjC", "$", `${APPLE_SCRIPT}\nreturn run;`)(ObjC, $);
  return JSON.parse(run([mode, String(NOW), String(NOW + 2 * 86_400_000), "100"]));
}

test("script: a nil answer from EventKit is a failure, never an empty list", () => {
  assert.deepEqual(runScript("reminders", { reminders: NIL }), { status: 3, error: "fetch" });
  assert.deepEqual(runScript("reminders", { reminders: null }), { status: 3, error: "fetch" });
  assert.deepEqual(runScript("calendar", { events: NIL }), { status: 3, error: "fetch" });
  assert.deepEqual(runScript("reminders", { reminders: nsArray([]) }), { status: 3, asked: false, items: [], cut: false }, "a real empty list stays empty");
  assert.deepEqual(runScript("reminders", { status: 2 }), { status: 2, asked: false });
  assert.deepEqual(runScript("other"), { error: "mode" });
});

ptest("a failed reminders read closes no open to-do", async () => {
  const dir = sandbox();
  const s = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(dir, runScript("reminders", { reminders: NIL })).bin) });
  assert.deepEqual([s.status, s.error, s.tasks], ["error", "Reminders could not be read", undefined]);
  const t = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(sandbox(), { status: 3, error: "timeout" }).bin) });
  assert.match(t.error, /did not answer in time/);
});

ptest("script + collector: a due day without a time and an all-day event keep the Mac's calendar day in any briefing zone", async () => {
  const rem = (title, comps) => ({ calendarItemIdentifier: `id-${title}`, title, calendar: { title: "Work" }, dueDateComponents: comps, priority: 0 });
  const out = runScript("reminders", { reminders: nsArray([
    rem("Day only", { year: 2026, month: 12, day: 1, hour: 9223372036854775807, isNil: () => false }),
    rem("Timed", { year: 2026, month: 12, day: 1, hour: 8, isNil: () => false }),
    rem("No due", NIL),
  ]) });
  assert.deepEqual(out.items.map((x) => [x.title, x.due, x.dueDay]), [["Day only", null, "2026-12-01"], ["Timed", "2026-12-01T08:00:00.000Z", null], ["No due", null, null]]);
  // The Mac is in Berlin: the all-day event of 1 December starts 2026-11-30T23:00Z there.
  const berlinDay = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "Europe/Berlin" });
  const ev = { title: "Holiday", startDate: nsDate(Date.UTC(2026, 10, 30, 23)), endDate: nsDate(Date.UTC(2026, 11, 1, 23)), isAllDay: true, location: NIL, calendar: { title: "Feiertage" }, status: 0 };
  const cal = runScript("calendar", { events: nsArray([ev]), macDay: berlinDay });
  assert.equal(cal.items[0].day, "2026-12-01");
  for (const tz of ["Europe/Berlin", "America/New_York", "Pacific/Auckland"]) {
    const s = await appleSource({ sourceId: "c-2", title: "Calendar" }, { kind: "apple_calendar", ...opts(fakeOsa(sandbox(), cal).bin, { tz }) });
    assert.match(s.text, /Tue 01\/12, all day: Holiday/, tz);
    const r = await appleSource(conn, { kind: "apple_reminders", ...opts(fakeOsa(sandbox(), out).bin, { tz }) });
    assert.match(r.text, /Day only \[Work\] \(due Tue 01\/12\)/, tz);
  }
});
