// Apple Reminders and Apple Calendar on the Mac the bridge runs on (3.10.0).
//
// Read through EventKit by /usr/bin/osascript (JavaScript for Automation)
// with a script that is part of the bridge and fixed argv: the mode and the
// time window, nothing from the app. Read only: the script never saves,
// removes or changes anything. macOS asks the owner once for access (the
// prompt names the program the bridge runs as, usually "node"); without it
// the read is an error that says where to allow it.
//
//   - apple_reminders: open reminders of all lists. Each becomes a to-do
//     that closes once it is completed (or deleted) in Reminders.
//   - apple_calendar: the events of today and tomorrow in every calendar the
//     Mac shows (iCloud, Google, Exchange accounts added in System Settings).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cleanText } from "./todos.mjs";
import { addDays, localDate, zonedTime } from "./schedule-time.mjs";

export const APPLE_KINDS = ["apple_reminders", "apple_calendar"];
export const OSASCRIPT = "/usr/bin/osascript";
export const APPLE_TIMEOUT_MS = 90_000; // the first read waits for the owner's answer to macOS
export const APPLE_MAX_ITEMS = 100;
const MAX_TEXT = 20_000;

/** Available only on macOS with osascript present. */
export function appleAvailable({ platform = process.platform, exists = existsSync } = {}) {
  return platform === "darwin" && exists(OSASCRIPT);
}

// EventKit status: 0 not asked, 1 restricted, 2 denied, 3 full access, 4 write only.
// The script prints one JSON object: { status, asked, items?, cut? }.
export const APPLE_SCRIPT = String.raw`
ObjC.import('EventKit'); ObjC.import('Foundation');
function pump(f, secs) { const end = Date.now() + secs * 1000; while (!f.done && Date.now() < end) $.NSRunLoop.currentRunLoop.runModeBeforeDate($.NSDefaultRunLoopMode, $.NSDate.dateWithTimeIntervalSinceNow(0.1)); }
function iso(d) { if (!d || d.isNil && d.isNil()) return null; const s = d.timeIntervalSince1970; return typeof s === 'number' ? new Date(s * 1000).toISOString() : null; }
function nil(v) { return !v || (typeof v.isNil === 'function' && v.isNil()); }
// A calendar day on the Mac's own calendar (no time zone conversion later).
function day(d) { if (nil(d)) return null; const c = $.NSCalendar.currentCalendar.componentsFromDate(28, d); return String(c.year).padStart(4, '0') + '-' + String(c.month).padStart(2, '0') + '-' + String(c.day).padStart(2, '0'); }
function str(v) { if (!v || (v.isNil && v.isNil())) return null; const s = ObjC.unwrap(v); return typeof s === 'string' ? s : null; }
function run(argv) {
  const mode = argv[0], max = Number(argv[3]) || 100;
  if (mode !== 'reminders' && mode !== 'calendar') return JSON.stringify({ error: 'mode' });
  const type = mode === 'reminders' ? $.EKEntityTypeReminder : $.EKEntityTypeEvent;
  const store = $.EKEventStore.alloc.init;
  let status = Number($.EKEventStore.authorizationStatusForEntityType(type)), asked = false;
  if (status === 0) {
    const f = { done: false };
    const fn = function (g, e) { f.done = true; };
    if (mode === 'reminders') store.requestFullAccessToRemindersWithCompletion(fn); else store.requestFullAccessToEventsWithCompletion(fn);
    pump(f, 75);
    asked = true;
    status = Number($.EKEventStore.authorizationStatusForEntityType(type));
  }
  if (status !== 3) return JSON.stringify({ status: status, asked: asked });
  const items = [];
  if (mode === 'reminders') {
    const f = { done: false, list: null };
    store.fetchRemindersMatchingPredicateCompletion(store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), $()), function (rs) { f.list = rs; f.done = true; });
    pump(f, 30);
    if (!f.done) return JSON.stringify({ status: status, error: 'timeout' });
    // nil is EventKit's failure, not an empty list: never report it as "no reminders".
    if (nil(f.list)) return JSON.stringify({ status: status, error: 'fetch' });
    const n = Number(f.list.count);
    if (!Number.isInteger(n) || n < 0) return JSON.stringify({ status: status, error: 'fetch' });
    for (let i = 0; i < n && items.length < max + 1; i++) {
      const r = f.list.objectAtIndex(i);
      const dc = nil(r.dueDateComponents) ? null : r.dueDateComponents;
      const due = dc ? $.NSCalendar.currentCalendar.dateFromComponents(dc) : null;
      // A due day without a time is a calendar day, not midnight somewhere.
      const timed = dc && Number(dc.hour) >= 0 && Number(dc.hour) < 24;
      items.push({ id: str(r.calendarItemIdentifier), title: str(r.title), list: str(r.calendar.title), due: due && timed ? iso(due) : null, dueDay: due && !timed ? day(due) : null, priority: Number(r.priority) || 0 });
    }
  } else {
    const from = $.NSDate.dateWithTimeIntervalSince1970(Number(argv[1]) / 1000), to = $.NSDate.dateWithTimeIntervalSince1970(Number(argv[2]) / 1000);
    const evs = store.eventsMatchingPredicate(store.predicateForEventsWithStartDateEndDateCalendars(from, to, $()));
    if (nil(evs)) return JSON.stringify({ status: status, error: 'fetch' });
    const n = Number(evs.count);
    if (!Number.isInteger(n) || n < 0) return JSON.stringify({ status: status, error: 'fetch' });
    for (let i = 0; i < n && items.length < max + 1; i++) {
      const e = evs.objectAtIndex(i);
      items.push({ title: str(e.title), start: iso(e.startDate), end: iso(e.endDate), allDay: !!e.isAllDay, day: e.isAllDay ? day(e.startDate) : null, location: str(e.location), calendar: str(e.calendar.title), cancelled: Number(e.status) === 3 });
    }
  }
  const cut = items.length > max;
  return JSON.stringify({ status: status, asked: asked, items: items.slice(0, max), cut: cut });
}`;

// Only what osascript needs; never the bridge's own secrets or tokens.
const APPLE_ENV_ALLOW = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"];
export function appleEnv(env = {}) {
  const out = { PATH: "/usr/bin:/bin" };
  for (const k of APPLE_ENV_ALLOW) if (typeof env[k] === "string") out[k] = env[k];
  return out;
}

const nowIso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const errorSource = (id, title, at, why) => ({ id, title, status: "error", count: null, newCount: null, fetchedAt: nowIso(at), text: "", error: why });
const REF_RE = /^[A-Za-z0-9._:@#/+=-]{1,128}$/;

function runOsascript(bin, args, { timeoutMs, env, spawnFn, register }) {
  return new Promise((resolve) => {
    let out = "", done = false, child;
    try { child = spawnFn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true }); }
    catch { return resolve({ code: null, out: "", spawnError: true }); }
    const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
    const handle = { stop: kill, killNow: kill, pid: child.pid };
    register?.(handle, true);
    const t = setTimeout(() => { kill(); if (!done) { done = true; register?.(handle, false); resolve({ code: null, out: "", timedOut: true }); } }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; if (out.length > 2 * 1024 * 1024) kill(); });
    child.stderr.on("data", () => {});
    child.on("error", () => { if (!done) { done = true; clearTimeout(t); register?.(handle, false); resolve({ code: null, out: "", spawnError: true }); } });
    child.on("close", (code) => { clearTimeout(t); register?.(handle, false); if (!done) { done = true; resolve({ code, out }); } });
  });
}

const fmt = (isoStr, tz) => {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("en-GB", { timeZone: tz, weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
};
// A calendar day (YYYY-MM-DD) as it is, without any time zone conversion.
const dayFmt = (day) => {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const d = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "2-digit" });
};

/** Apple Reminders or Calendar as a collect source. Never throws. */
export async function appleSource(conn, { kind, tz, now = Date.now(), register = null, spawnFn = spawn, bin = OSASCRIPT, env = process.env,
  available = appleAvailable(), timeoutMs = APPLE_TIMEOUT_MS } = {}) {
  const at = now;
  const id = conn.sourceId, title = conn.title;
  const what = kind === "apple_reminders" ? "Reminders" : "Calendar";
  if (!APPLE_KINDS.includes(kind)) return errorSource(id, title, at, "unknown kind");
  if (!available) return errorSource(id, title, at, "Apple Reminders and Calendar need the bridge on a Mac");
  const today = localDate(at, tz);
  const from = zonedTime(today, 0, 0, tz), to = zonedTime(addDays(today, 2), 0, 0, tz);
  const args = ["-l", "JavaScript", "-e", APPLE_SCRIPT, kind === "apple_reminders" ? "reminders" : "calendar", String(from), String(to), String(APPLE_MAX_ITEMS)];
  const r = await runOsascript(bin, args, { timeoutMs, env: appleEnv(env), spawnFn, register });
  if (r.code !== 0) return errorSource(id, title, at, r.timedOut ? `${what} did not answer in time` : `${what} could not be read`);
  let j;
  try { j = JSON.parse(String(r.out).trim()); } catch { return errorSource(id, title, at, `${what} answered in an unexpected format`); }
  if (!j || typeof j !== "object") return errorSource(id, title, at, `${what} answered in an unexpected format`);
  if (j.error) return errorSource(id, title, at, j.error === "timeout" ? `${what} did not answer in time` : `${what} could not be read`);
  if (j.status !== 3) {
    const where = `System Settings > Privacy & Security > ${kind === "apple_reminders" ? "Reminders" : "Calendars"}`;
    return errorSource(id, title, at, j.status === 0 ? `macOS has not been asked yet: tap Check while you are at the Mac and allow it (${where})`
      : j.status === 4 ? `macOS gives the bridge write-only access: allow full access in ${where}`
        : `macOS access not allowed: allow it in ${where}`);
  }
  if (!Array.isArray(j.items)) return errorSource(id, title, at, `${what} answered in an unexpected format`);
  const lines = [], tasks = [];
  if (kind === "apple_reminders") {
    lines.push(`Open Apple reminders (${j.items.length}${j.cut ? "+" : ""}):`);
    for (const x of j.items) {
      const t = (cleanText(String(x?.title || "")) || "").slice(0, 200) || "(no title)";
      const list = (cleanText(String(x?.list || "")) || "").slice(0, 60);
      const due = fmt(x?.due, tz) || dayFmt(x?.dueDay);
      lines.push(`- ${t}${list ? ` [${list}]` : ""}${due ? ` (due ${due})` : ""}${x?.priority >= 1 && x?.priority <= 4 ? " (high priority)" : ""}`);
      const ref = `rem:${String(x?.id || "")}`.slice(0, 128);
      if (x?.id && REF_RE.test(ref)) tasks.push({ ref, text: `${t}${due ? ` (due ${due})` : ""}`.slice(0, 300), url: null });
    }
  } else {
    lines.push(`Apple calendar, today and tomorrow (${tz}), ${j.items.length}${j.cut ? "+" : ""} events:`);
    for (const x of j.items) {
      const t = (cleanText(String(x?.title || "")) || "").slice(0, 200) || "(no title)";
      const when = x?.allDay ? `${dayFmt(x?.day) || "?"}, all day` : `${fmt(x?.start, tz) || "?"} to ${fmt(x?.end, tz) || "?"}`;
      const loc = (cleanText(String(x?.location || "")) || "").slice(0, 120);
      const cal = (cleanText(String(x?.calendar || "")) || "").slice(0, 60);
      lines.push(`- ${when}: ${t}${loc ? ` @ ${loc}` : ""}${cal ? ` [${cal}]` : ""}${x?.cancelled ? " (cancelled)" : ""}`);
    }
  }
  let text = lines.join("\n");
  let cut = !!j.cut;
  if (text.length > MAX_TEXT) { text = text.slice(0, MAX_TEXT); cut = true; }
  return { id, title, status: cut ? "truncated" : "ok", count: j.items.length, newCount: null, fetchedAt: nowIso(at), text,
    ...(kind === "apple_reminders" ? { tasks } : {}) };
}
