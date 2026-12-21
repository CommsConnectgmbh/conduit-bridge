// Scout speaks up while the app is closed (opt-in per account).
//
// Once a minute: which dated to-dos have come due, which chats got stuck. New
// ones go out as ONE short notification, never with a to-do's or chat's text
// (it shows on a lock screen); the tap opens Scout, where the points are. At
// most MAX_PER_DAY a day, nothing at night: what came up waits until morning.
// No model is asked, nothing is run, nothing is read that the app does not
// already show. Protected Scout chats never count as a stuck chat.

export const QUIET_FROM = "21:00";
export const QUIET_TO = "08:00";
export const MAX_PER_DAY = 4;
const RETRY_MS = 15 * 60_000;
const KEEP_MS = 14 * 86400_000;
const SETTLE_MS = 5 * 60_000;
const STUCK_MAX_AGE_MS = 24 * 3600_000;
// The form the app stores: a calendar day, perhaps a time, then the text.
const DUE_RE = /^(20\d\d-\d\d-\d\d)(?: ([01]\d|2[0-3]):([0-5]\d))? · /;

/** "YYYY-MM-DD" and "HH:MM" of an instant in a zone. */
export function localStamp(ts, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz || undefined, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** Points that are due now: { token, kind }. Older than yesterday is no news. */
export function duePoints({ todos = [], stuck = [], now, tz }) {
  const { day, time } = localStamp(now, tz);
  const yesterday = localStamp(Date.parse(day + "T12:00:00Z") - 86400_000, "UTC").day;
  const out = [];
  for (const t of todos) {
    const m = !t.done && DUE_RE.exec(t.text || "");
    if (!m || m[1] < yesterday) continue;
    const at = m[1] + " " + (m[2] ? m[2] + ":" + m[3] : QUIET_TO);
    if (at <= day + " " + time) out.push({ token: `todo:${t.id}:${at}`, kind: "todo" });
  }
  for (const s of stuck) {
    if (now - s.at >= SETTLE_MS && now - s.at <= STUCK_MAX_AGE_MS) out.push({ token: `stuck:${s.id}`, kind: "stuck" });
  }
  return out;
}

export function noticeText(points) {
  const t = points.filter((p) => p.kind === "todo").length, s = points.length - t;
  const parts = [];
  if (t) parts.push(t === 1 ? "Eine Aufgabe ist fällig" : `${t} Aufgaben sind fällig`);
  if (s) parts.push(s === 1 ? "ein Projekt kommt nicht weiter" : `${s} Projekte kommen nicht weiter`);
  const line = parts.join(", ");
  return line[0].toUpperCase() + line.slice(1) + ".";
}

/**
 * `send({email,title,text,signal})` → "sent" | "off" | "failed" | "unknown".
 * "off" and "failed" mean definite non-delivery. `stuck(email)` →
 * [{ id, at }]; `held()` is true during the emergency stop.
 */
export function createScoutNotify({ kvGet, kvSet, todos, stuck, send, held = () => false, tz = () => null, now = Date.now, log = () => {} }) {
  const key = (email) => "scout.notify.v1:" + String(email).toLowerCase();
  let timer = null, pending = null, retryAt = 0;
  function read(email) {
    let v = null;
    try { v = JSON.parse(kvGet(key(email)) || "null"); } catch { v = null; }
    return { enabled: v?.enabled === true, seen: v?.seen && typeof v.seen === "object" ? v.seen : {}, day: v?.day || "", count: Number(v?.count) || 0 };
  }
  const write = (email, v) => kvSet(key(email), JSON.stringify(v));
  const points = (email) => duePoints({ todos: todos(email), stuck: stuck(email), now: now(), tz: tz() });

  function set(email, enabled) {
    if (!enabled && pending?.key === key(email)) pending.controller.abort();
    const v = read(email);
    if (enabled && !v.enabled) {
      // What is open already stands in the chat: only news from now on.
      for (const p of points(email)) v.seen[p.token] = now();
      retryAt = 0;
    }
    write(email, { ...v, enabled: !!enabled });
    return !!enabled;
  }

  async function tick(email) {
    if (pending || !email || held() || now() < retryAt) return "idle";
    const v = read(email);
    if (!v.enabled) return "idle";
    const { day, time } = localStamp(now(), tz());
    if (time < QUIET_TO || time >= QUIET_FROM) return "quiet";
    const count = v.day === day ? v.count : 0;
    if (count >= MAX_PER_DAY) return "limit";
    const fresh = points(email).filter((p) => !v.seen[p.token]);
    if (!fresh.length) return "idle";
    // Reserve the points and their daily slot together before either channel
    // can run. A restart treats an unfinished attempt as possibly delivered.
    const at = now();
    const seen = Object.fromEntries(Object.entries(v.seen).filter(([, old]) => at - old < KEEP_MS));
    for (const p of fresh) seen[p.token] = at;
    write(email, { ...v, seen, day, count: count + 1 });
    const controller = new AbortController();
    pending = { key: key(email), controller };
    try {
      let r = "unknown";
      try { r = await send({ email, title: "Conduit Scout", text: noticeText(fresh), signal: controller.signal }); } catch {}
      if (r === "sent") log("info", "scout_notice_sent", { points: fresh.length });
      else if (!controller.signal.aborted && (r === "off" || r === "failed")) {
        write(email, v);
        retryAt = now() + RETRY_MS;
        log("warn", "scout_notice_not_sent", { result: r });
      } else {
        r = "unknown";
        log("warn", "scout_notice_outcome_unknown", {});
      }
      return r;
    } finally { pending = null; }
  }

  return {
    enabled: (email) => read(email).enabled, set, tick,
    start(owner) {
      if (timer) return;
      timer = setInterval(() => { void tick(owner()).catch((e) => log("error", "scout_notice_failed", { err: String(e?.message || e).slice(0, 120) })); }, 60_000);
      timer.unref?.();
    },
    stop() { pending?.controller.abort(); clearInterval(timer); timer = null; },
  };
}
