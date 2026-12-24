import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { homedir } from "node:os";
import { ensurePrivateDir, tightenFile } from "./private-fs.mjs";

export const DB_DIR = process.env.DB_DIR || join(homedir(), "Library/conduit-bridge");
// Chat history is the most private thing the bridge stores: owner-only, and
// installs from older versions are corrected here on every start.
ensurePrivateDir(DB_DIR);
const DB_PATH = join(DB_DIR, "db.sqlite");

export const db = new DatabaseSync(DB_PATH);
// SQLite gives the -wal and -shm files the mode of the database file.
for (const f of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) tightenFile(f);
// Two bridge processes can briefly overlap (a self-update restart), and WAL
// allows that — but without a busy timeout every concurrent write throws
// SQLITE_BUSY immediately, which surfaces as a wave of failed turns rather than
// a short wait.
try { db.exec("PRAGMA busy_timeout = 5000"); } catch { /* older runtimes */ }

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_email TEXT NOT NULL,
    claude_session_id TEXT,
    title TEXT NOT NULL DEFAULT 'Neuer Chat',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user_updated ON sessions(user_email, updated_at DESC);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    ts INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session_ts ON messages(session_id, ts);

  -- Audit trail: one row per tool/file/shell action the assistant took, from the
  -- same tool_use/tool_result stream that drives the live activity panel.
  --
  -- SCOPE, deliberately: this is a record FOR THE USER of what the assistant did
  -- in their sessions — not a tamper-evident compliance log. The CASCADE below
  -- is intentional: deleting a chat deletes its trail with it, because delete
  -- has to mean delete. Anyone who needs an audit record that survives the
  -- subject deleting it needs to ship it off this machine as it is written; a
  -- log the audited party can erase proves nothing anyway.
  CREATE TABLE IF NOT EXISTS audit_log (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    assistant_id TEXT,
    tool_use_id TEXT,
    ts INTEGER NOT NULL,
    tool TEXT NOT NULL,
    summary TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_audit_session_ts ON audit_log(session_id, ts);
  CREATE INDEX IF NOT EXISTS idx_audit_tooluse ON audit_log(session_id, tool_use_id);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS paired_devices (
    jti        TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    label      TEXT NOT NULL DEFAULT 'Device',
    created_at INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    revoked    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_devices_email ON paired_devices(email, created_at DESC);
`);

// End-to-end devices: every app installation is identified by its X25519
// public key, authorised here when it pairs (QR on the loopback page, or a
// code issued through an already paired device). Revocation is a timestamp,
// not a delete, so the list keeps showing what was paired and when.
db.exec(`
  CREATE TABLE IF NOT EXISTS e2e_devices (
    pubkey     TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL UNIQUE,
    email      TEXT NOT NULL,
    label      TEXT NOT NULL,
    platform   TEXT NOT NULL,
    paired_via TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen  INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_e2e_devices_email ON e2e_devices(email, created_at DESC);
`);

// Idempotent column-adds: SQLite ALTER throws if column exists, so wrap each.
for (const ddl of [
  // Which user message an assistant row answers, and how that turn ended.
  // Retry handling used to infer the pairing from timestamp order, which ties
  // when two messages land in the same millisecond and silently reports a
  // failed turn as a finished one.
  "ALTER TABLE messages ADD COLUMN reply_to TEXT",
  // NOT called `status`: that column already exists on this table from an older
  // feature, carrying 'done'/'interrupted' for ~600 rows. Adding it again fails
  // silently, and writing our values into it would overload a column that
  // already means something else.
  "ALTER TABLE messages ADD COLUMN turn_status TEXT",
  "ALTER TABLE sessions ADD COLUMN cwd TEXT",
  "ALTER TABLE sessions ADD COLUMN tokens_in INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN tokens_out INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN cache_read INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN cache_create INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN turns INTEGER NOT NULL DEFAULT 0",
  // Full detail behind an audit row, so an old transcript can show what a step
  // actually ran and what came back — `summary` is truncated to 80 chars and
  // was only ever meant for a one-line label. Both are capped on write (see
  // AUDIT_INPUT_CAP / AUDIT_OUTPUT_CAP in server.mjs); `output_bytes` keeps the
  // true size so the UI can say how much was dropped.
  "ALTER TABLE audit_log ADD COLUMN input_full TEXT",
  "ALTER TABLE audit_log ADD COLUMN output TEXT",
  "ALTER TABLE audit_log ADD COLUMN output_bytes INTEGER",
  "ALTER TABLE audit_log ADD COLUMN duration_ms INTEGER",
  "ALTER TABLE sessions ADD COLUMN engine TEXT DEFAULT 'claude'",
  "ALTER TABLE sessions ADD COLUMN model TEXT",
  "ALTER TABLE sessions ADD COLUMN agy_conversation_id TEXT",
  "ALTER TABLE sessions ADD COLUMN codex_thread_id TEXT",
  "ALTER TABLE messages ADD COLUMN model TEXT",
  // The message a failed turn reported, so a replay after a reconnect (or a
  // history load after a restart) can say what went wrong instead of a generic
  // "ended with an error". Bridge-generated text only, never tool output.
  "ALTER TABLE messages ADD COLUMN turn_error TEXT",
  // The engine a task ran on, written when it is accepted. sessions.engine is
  // the chat's current choice and changes with the next switch, so it cannot
  // say what an earlier answer ran on. NULL: written before 3.3, not known.
  "ALTER TABLE messages ADD COLUMN engine TEXT",
  // Conduit 2.0 phase 4. Where a chat came from: 'live' (the owner) or
  // 'schedule' (created by an automation, always run without tools). Set by
  // the bridge when it creates the row and never changed afterwards; no client
  // route writes it. NULL on rows from before 3.6 means live.
  "ALTER TABLE sessions ADD COLUMN origin TEXT",
  "ALTER TABLE sessions ADD COLUMN automation_id TEXT",
  // Per task, written when it is accepted / ends, so the week view and the
  // proof "no scheduled run had rights" come from stored facts:
  //   origin   live | schedule
  //   profile  full | read_only | scheduled   (the rights it actually ran with)
  //   end_kind the journal's fixed end category (stall, exit, …) or NULL on ok
  //   tool_count tool steps it took
  // NULL on rows from before 3.6: unknown, shown as such.
  "ALTER TABLE messages ADD COLUMN origin TEXT",
  "ALTER TABLE messages ADD COLUMN profile TEXT",
  "ALTER TABLE messages ADD COLUMN end_kind TEXT",
  "ALTER TABLE messages ADD COLUMN tool_count INTEGER",
]) {
  try { db.exec(ddl); } catch { /* column already present */ }
}

// Web Push subscriptions, one row per browser endpoint, bound to the paired
// device that registered it: revoking the device deletes them (see
// revokeE2eDevice). bridge_kv holds small bridge facts such as the VAPID key
// fingerprint.
db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint    TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    email       TEXT NOT NULL,
    p256dh      TEXT NOT NULL,
    auth        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    last_result TEXT,
    last_at     INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_push_device ON push_subscriptions(device_id);
  CREATE TABLE IF NOT EXISTS bridge_kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// A null list is reserved for internal callers. HTTP reads always supply a
// list, even when none of the protected chats is authorized.
function visibleHistorySql(param) {
  return `(${param} IS NULL OR NOT EXISTS (
    SELECT 1 FROM bridge_kv marker
    WHERE marker.key = 'scout.v1:' || s.id
      AND (marker.value <> '1' OR s.id NOT IN (SELECT value FROM json_each(${param})))
  ))`;
}

const Q = {
  upsertSessionGuarded: db.prepare(`
    INSERT INTO sessions (id, user_email, title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
      WHERE sessions.user_email = excluded.user_email
  `),
  upsertSession: db.prepare(`
    INSERT INTO sessions (id, user_email, title, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at
  `),
  setClaudeSessionId: db.prepare(`UPDATE sessions SET claude_session_id = ?, updated_at = ? WHERE id = ?`),
  setAgyConversationId: db.prepare(`UPDATE sessions SET agy_conversation_id = ?, updated_at = ? WHERE id = ?`),
  setCodexThreadId: db.prepare(`UPDATE sessions SET codex_thread_id = ?, updated_at = ? WHERE id = ?`),
  setEngine: db.prepare(`UPDATE sessions SET engine = ?, model = ?, updated_at = ? WHERE id = ? AND user_email = ?`),
  setTitle: db.prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND user_email = ?`),
  setCwd: db.prepare(`UPDATE sessions SET cwd = ?, updated_at = ? WHERE id = ? AND user_email = ?`),
  touchSession: db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`),
  getSession: db.prepare(`SELECT * FROM sessions WHERE id = ? AND user_email = ?`),
  getSessionRaw: db.prepare(`SELECT * FROM sessions WHERE id = ?`),
  // Live chats and automation chats are listed separately: one briefing chat a
  // day would otherwise push the owner's own chats out of the newest-100 list
  // within a few months.
  listSessions: db.prepare(`
    SELECT id, title, updated_at, cwd, tokens_in, tokens_out, cache_read, cache_create, cost_usd, turns, engine, model, claude_session_id, agy_conversation_id, origin, automation_id
    FROM sessions WHERE user_email = ? AND (origin IS NULL OR origin <> 'schedule') ORDER BY updated_at DESC LIMIT 100
  `),
  listScheduleSessions: db.prepare(`
    SELECT id, title, updated_at, cwd, tokens_in, tokens_out, cache_read, cache_create, cost_usd, turns, engine, model, claude_session_id, agy_conversation_id, origin, automation_id
    FROM sessions WHERE user_email = ? AND origin = 'schedule' ORDER BY updated_at DESC LIMIT 30
  `),
  insertScheduleSession: db.prepare(`
    INSERT INTO sessions (id, user_email, title, created_at, updated_at, engine, origin, automation_id)
    VALUES (?, ?, ?, ?, ?, 'claude', 'schedule', ?)
  `),
  sessionOrigin: db.prepare(`SELECT origin, automation_id FROM sessions WHERE id = ?`),
  setTurnOrigin: db.prepare(`UPDATE messages SET origin = ?, profile = ? WHERE id = ? AND session_id = ?`),
  setTurnEnd: db.prepare(`UPDATE messages SET end_kind = ?, tool_count = ? WHERE id = ? AND session_id = ?`),
  turnsBetween: db.prepare(`
    SELECT m.ts, m.turn_status, m.end_kind, m.tool_count, m.profile, m.origin
    FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE s.user_email = ? AND m.role = 'assistant' AND m.ts >= ? AND m.ts < ?
  `),
  firstTurnMeta: db.prepare(`SELECT MIN(ts) AS ts FROM messages WHERE role = 'assistant' AND profile IS NOT NULL`),
  pushUpsert: db.prepare(`
    INSERT INTO push_subscriptions (endpoint, device_id, email, p256dh, auth, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET device_id = excluded.device_id, email = excluded.email,
      p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at, last_result = NULL, last_at = NULL
  `),
  pushCountForDevice: db.prepare(`SELECT COUNT(*) AS n FROM push_subscriptions WHERE device_id = ?`),
  pushDelete: db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ? AND device_id = ?`),
  pushDeleteEndpoint: db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ?`),
  pushDeleteDevice: db.prepare(`DELETE FROM push_subscriptions WHERE device_id = ?`),
  pushForDevice: db.prepare(`SELECT * FROM push_subscriptions WHERE device_id = ?`),
  // Only subscriptions of devices that are still paired.
  pushForOwner: db.prepare(`
    SELECT p.* FROM push_subscriptions p JOIN e2e_devices d ON d.device_id = p.device_id
    WHERE p.email = ? AND d.revoked_at IS NULL
  `),
  pushResult: db.prepare(`UPDATE push_subscriptions SET last_result = ?, last_at = ? WHERE endpoint = ?`),
  kvGet: db.prepare(`SELECT value FROM bridge_kv WHERE key = ?`),
  kvSet: db.prepare(`INSERT INTO bridge_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  deleteSession: db.prepare(`DELETE FROM sessions WHERE id = ? AND user_email = ?`),
  insertMessage: db.prepare(`INSERT INTO messages (id, session_id, role, content, ts) VALUES (?, ?, ?, ?, ?)`),
  insertAssistant: db.prepare(`INSERT INTO messages (id, session_id, role, content, ts, reply_to, model, turn_status, engine) VALUES (?, ?, 'assistant', '', ?, ?, ?, ?, ?)`),
  // A clean 'ok' may only replace a non-terminal state. Late writers exist (a
  // superseded turn's process exiting after the fact, the close handler running
  // after a stream error was already recorded), and none of them may turn a
  // recorded failure into a success.
  setMessageStatus: db.prepare(`
    UPDATE messages SET turn_status = ?1, turn_error = ?2
    WHERE id = ?3 AND session_id = ?4
      AND (?1 <> 'ok' OR turn_status IS NULL OR turn_status IN ('queued', 'running'))
  `),
  assistantFor: db.prepare(`SELECT id, content, turn_status, turn_error, model FROM messages WHERE session_id = ? AND reply_to = ? ORDER BY ts ASC LIMIT 1`),
  getAssistantTurn: db.prepare(`SELECT id, session_id, reply_to, ts, model, turn_status, turn_error, end_kind, length(content) AS chars FROM messages WHERE id = ? AND session_id = ? AND role = 'assistant'`),
  listMessages: db.prepare(`SELECT id, role, content, ts, reply_to, model, turn_status, turn_error FROM messages WHERE session_id = ? ORDER BY ts ASC`),
  // Turns a previous process left open. Read first (for the journal), then
  // closed in one statement each.
  listOpenTurns: db.prepare(`SELECT id, session_id, reply_to, ts, model, turn_status, length(content) AS chars FROM messages WHERE role = 'assistant' AND turn_status IN ('queued', 'running')`),
  closeOpenTurns: db.prepare(`
    UPDATE messages SET
      turn_status = CASE turn_status WHEN 'queued' THEN 'not_started' ELSE 'interrupted' END,
      turn_error = CASE turn_status WHEN 'queued' THEN ?1 ELSE ?2 END
    WHERE role = 'assistant' AND turn_status IN ('queued', 'running')
  `),
  auditForAssistant: db.prepare(`SELECT tool, status, ts FROM audit_log WHERE session_id = ? AND assistant_id = ? ORDER BY ts ASC LIMIT 2000`),
  getMessageInSession: db.prepare(`SELECT id FROM messages WHERE id = ? AND session_id = ?`),
  appendAssistant: db.prepare(`UPDATE messages SET content = content || ? WHERE id = ? AND session_id = ?`),
  insertAudit: db.prepare(`INSERT INTO audit_log (id, session_id, assistant_id, tool_use_id, ts, tool, summary, status, input_full) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`),
  finishAudit: db.prepare(`UPDATE audit_log SET status = ?, output = ?, output_bytes = ?, duration_ms = ? WHERE session_id = ? AND tool_use_id IS ? AND status = 'running'`),
  getAuditStep: db.prepare(`
    SELECT a.id, a.session_id, a.assistant_id, a.tool, a.summary, a.status, a.ts,
           a.input_full, a.output, a.output_bytes, a.duration_ms
    FROM audit_log a JOIN sessions s ON s.id = a.session_id
    WHERE a.id = ? AND s.user_email = ?
  `),
  sweepRunningAudit: db.prepare(`UPDATE audit_log SET status = 'interrupted' WHERE status = 'running'`),
  closeRunningAuditFor: db.prepare(`UPDATE audit_log SET status = 'interrupted' WHERE session_id = ? AND assistant_id = ? AND status = 'running'`),
  // Tool steps of one session, oldest first, for rebuilding the per-message
  // "what this turn did" summary when a transcript is loaded from history.
  // Rows predating assistant_id (or written by an interrupted turn) have no
  // message to hang off and are skipped rather than lumped onto the wrong one.
  listSessionAudit: db.prepare(`
    SELECT id, assistant_id, tool, summary, status, ts, duration_ms,
           -- Whether asking for this step's detail is worth a round trip.
           (input_full IS NOT NULL OR output IS NOT NULL) AS has_detail
    FROM audit_log
    WHERE session_id = ? AND assistant_id IS NOT NULL
    ORDER BY ts ASC LIMIT ?
  `),
  listAudit: db.prepare(`
    SELECT a.id, a.session_id, s.title AS session_title, a.tool, a.summary, a.status, a.ts
    FROM audit_log a JOIN sessions s ON s.id = a.session_id
    WHERE s.user_email = ?1 AND a.ts >= ?2 AND ${visibleHistorySql("?4")}
    ORDER BY a.ts DESC LIMIT ?3
  `),
  // Task overview across all chats of one account: every answer (a task) with
  // its chat, the start of the request it answers and how it ended.
  listTasks: db.prepare(`
    SELECT m.id, m.session_id, s.title AS session_title, m.engine, m.reply_to, m.ts, m.model,
           s.engine AS chat_engine, s.model AS chat_model,
           m.turn_status, m.turn_error, length(m.content) AS chars,
           substr(u.content, 1, 400) AS request
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    LEFT JOIN messages u ON u.id = m.reply_to AND u.session_id = m.session_id
    WHERE s.user_email = ?1 AND m.role = 'assistant' AND m.ts >= ?2 AND ${visibleHistorySql("?4")}
    ORDER BY m.ts DESC LIMIT ?3
  `),
  // Tasks that are still open, however old: running or queued, or the newest
  // task of a chat that did not end with "ok". The newest-first list above is
  // cut at a limit; these must never fall off it, so this one has none (at
  // most one per chat plus what runs or waits right now).
  listOpenTasks: db.prepare(`
    SELECT m.id, m.session_id, s.title AS session_title, m.engine, m.reply_to, m.ts, m.model,
           s.engine AS chat_engine, s.model AS chat_model,
           m.turn_status, m.turn_error, length(m.content) AS chars,
           substr(u.content, 1, 400) AS request
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    LEFT JOIN messages u ON u.id = m.reply_to AND u.session_id = m.session_id
    WHERE s.user_email = ?1 AND m.role = 'assistant' AND ${visibleHistorySql("?2")}
      AND (m.turn_status IN ('queued', 'running')
        OR ((m.turn_status IS NULL OR m.turn_status <> 'ok')
          AND m.id = (SELECT m2.id FROM messages m2 WHERE m2.session_id = m.session_id AND m2.role = 'assistant' ORDER BY m2.ts DESC LIMIT 1)))
    ORDER BY m.ts DESC
  `),
  // Tool steps of the listed tasks (a JSON array of their ids), by state, with
  // the time of the latest one. By task, not by time: an old open task keeps
  // all its steps whatever the history cut.
  listTaskSteps: db.prepare(`
    SELECT a.assistant_id, a.status, COUNT(*) AS n, MAX(a.ts) AS last_ts
    FROM audit_log a JOIN sessions s ON s.id = a.session_id
    WHERE s.user_email = ?1 AND a.assistant_id IN (SELECT value FROM json_each(?2))
      AND ${visibleHistorySql("?3")}
    GROUP BY a.assistant_id, a.status
  `),
  // The newest task of each chat of one account that ended "ok": open again
  // when the chat's saved work state says it is blocked (see listTasks).
  listLatestOkTasks: db.prepare(`
    SELECT m.id, m.session_id, s.title AS session_title, m.engine, m.reply_to, m.ts, m.model,
           s.engine AS chat_engine, s.model AS chat_model,
           m.turn_status, m.turn_error, length(m.content) AS chars,
           substr(u.content, 1, 400) AS request
    FROM messages m
    JOIN sessions s ON s.id = m.session_id
    LEFT JOIN messages u ON u.id = m.reply_to AND u.session_id = m.session_id
    WHERE s.user_email = ?1 AND m.role = 'assistant' AND m.turn_status = 'ok'
      AND ${visibleHistorySql("?2")}
      AND m.id = (SELECT m2.id FROM messages m2 WHERE m2.session_id = m.session_id AND m2.role = 'assistant' ORDER BY m2.ts DESC LIMIT 1)
  `),
  // The latest task of every chat on this bridge (all accounts), for the
  // overview file in the journal folder. Metadata only.
  listLatestTasks: db.prepare(`
    SELECT m.session_id, m.id, m.ts, m.model, m.turn_status, m.engine, s.updated_at
    FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE m.role = 'assistant'
      AND m.id = (SELECT m2.id FROM messages m2 WHERE m2.session_id = m.session_id AND m2.role = 'assistant' ORDER BY m2.ts DESC LIMIT 1)
    ORDER BY s.updated_at DESC
  `),
  addUsage: db.prepare(`
    UPDATE sessions SET
      tokens_in    = tokens_in    + ?,
      tokens_out   = tokens_out   + ?,
      cache_read   = cache_read   + ?,
      cache_create = cache_create + ?,
      cost_usd     = cost_usd     + ?,
      turns        = turns        + 1,
      updated_at   = ?
    WHERE id = ?
  `),
};


// --- End-to-end devices -----------------------------------------------------
const EQ = {
  insert: db.prepare(`
    INSERT INTO e2e_devices (pubkey, device_id, email, label, platform, paired_via, created_at, last_seen, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(pubkey) DO UPDATE SET
      email = excluded.email, label = excluded.label, platform = excluded.platform,
      paired_via = excluded.paired_via, last_seen = excluded.last_seen, revoked_at = NULL
  `),
  get: db.prepare(`SELECT * FROM e2e_devices WHERE pubkey = ?`),
  getById: db.prepare(`SELECT * FROM e2e_devices WHERE device_id = ?`),
  list: db.prepare(`SELECT * FROM e2e_devices WHERE email = ? ORDER BY created_at DESC LIMIT 200`),
  listAll: db.prepare(`SELECT * FROM e2e_devices ORDER BY created_at DESC LIMIT 500`),
  revoke: db.prepare(`UPDATE e2e_devices SET revoked_at = ? WHERE device_id = ? AND email = ? AND revoked_at IS NULL`),
  revokeAny: db.prepare(`UPDATE e2e_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`),
  touch: db.prepare(`UPDATE e2e_devices SET last_seen = ? WHERE pubkey = ?`),
};

/** Authorise a device key. Re-pairing a revoked key makes it valid again. */
export function addE2eDevice({ pubkey, deviceId, email, label, platform, pairedVia }) {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    // Preserve local pairing evidence even when a device later changes its
    // pairing route. Keep paired_via itself as the latest route for callers.
    const previous = EQ.get.get(pubkey);
    if (previous?.paired_via === "localhost") kvSet("scout.local-owner.v1:" + previous.email.toLowerCase(), "1");
    if (pairedVia === "localhost") kvSet("scout.local-owner.v1:" + email.toLowerCase(), "1");
    EQ.insert.run(pubkey, deviceId, email, String(label || "Device").slice(0, 80), String(platform || "web").slice(0, 20), pairedVia, now, now);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back */ }
    throw error;
  }
}

/** The device row for a key, or null. Callers must check revoked_at. */
export function getE2eDevice(pubkey) {
  return EQ.get.get(pubkey) || null;
}

/** The device row for a device id, or null. Callers must check revoked_at. */
export function getE2eDeviceById(deviceId) {
  return EQ.getById.get(deviceId) || null;
}

export function listE2eDevices(email) {
  return email ? EQ.list.all(email) : EQ.listAll.all();
}

/** Revoke by device id; scoped to an email unless called from the loopback page. */
export function revokeE2eDevice(deviceId, email) {
  const now = Date.now();
  const n = (email ? EQ.revoke.run(now, deviceId, email) : EQ.revokeAny.run(now, deviceId)).changes;
  // A revoked device gets no more notifications.
  if (n) Q.pushDeleteDevice.run(deviceId);
  return n;
}

export function touchE2eDevice(pubkey) {
  try { EQ.touch.run(Date.now(), pubkey); } catch { /* cosmetic */ }
}

// Owner identity for pairing when PAIR_OWNER_EMAIL isn't set: the email of the
// most recently active session, i.e. whoever last used this bridge. Keeps a
// paired phone on the same history without the installer knowing the email.
const DQ_latestEmail = db.prepare(`SELECT user_email FROM sessions ORDER BY updated_at DESC LIMIT 1`);
export function latestSessionEmail() {
  const r = DQ_latestEmail.get();
  return r ? String(r.user_email) : "";
}

export function ensureSession(sid, email, title = "Neuer Chat") {
  const now = Date.now();
  const existing = Q.getSessionRaw.get(sid);
  if (existing) {
    if (existing.user_email !== email) return null;
    Q.touchSession.run(now, sid);
    return existing;
  }
  // Guarded upsert: the plain ON CONFLICT branch bumped updated_at even when
  // the row belonged to someone else, which reorders their session list and
  // shifts "most recently active" — the signal pairing used to resolve an owner.
  Q.upsertSessionGuarded.run(sid, email, title, now, now);
  // Re-read and re-check the owner. The upsert's ON CONFLICT branch only bumps
  // updated_at and does not compare user_email, so if another process created
  // this sid between the check above and here, we would otherwise return THEIR
  // session as if it were ours.
  const row = Q.getSessionRaw.get(sid);
  if (row && row.user_email !== email) return null;
  return row;
}

export function setClaudeSessionId(sid, claudeSid) {
  Q.setClaudeSessionId.run(claudeSid, Date.now(), sid);
}

export function setAgyConversationId(sid, agyConvId) {
  Q.setAgyConversationId.run(agyConvId, Date.now(), sid);
}

export function setCodexThreadId(sid, threadId) {
  Q.setCodexThreadId.run(threadId, Date.now(), sid);
}

export function updateSessionEngine(sid, email, engine, model = null) {
  return Q.setEngine.run(engine, model, Date.now(), sid, email);
}

export function updateTitle(sid, email, title) {
  return Q.setTitle.run(title, Date.now(), sid, email);
}

export function updateCwd(sid, email, cwd) {
  return Q.setCwd.run(cwd, Date.now(), sid, email);
}

export function listSessions(email) {
  return [...Q.listSessions.all(email), ...Q.listScheduleSessions.all(email)];
}

// ── Conduit 2.0 phase 4: automation chats, task facts, push ────────────────

/** A new chat for one scheduled run. origin is fixed here and never changes. */
export function createScheduleSession(sid, email, title, automationId) {
  const now = Date.now();
  Q.insertScheduleSession.run(sid, email, title, now, now, automationId);
}

/** 'schedule' or 'live' for a session id (unknown ids: 'live'). */
export function sessionOrigin(sid) {
  const r = Q.sessionOrigin.get(sid);
  return r && r.origin === "schedule" ? { origin: "schedule", automationId: r.automation_id } : { origin: "live", automationId: null };
}

const ORIGINS = new Set(["live", "schedule"]);
const PROFILES = new Set(["full", "read_only", "scheduled"]);
export function setTurnOrigin(sid, msgId, origin, profile) {
  if (!ORIGINS.has(origin) || !PROFILES.has(profile)) throw new Error("bad turn origin/profile");
  Q.setTurnOrigin.run(origin, profile, msgId, sid);
}

export function setTurnEnd(sid, msgId, endKind, toolCount) {
  Q.setTurnEnd.run(endKind ?? null, Number.isInteger(toolCount) ? toolCount : null, msgId, sid);
}

export function turnsBetween(email, from, to) {
  return Q.turnsBetween.all(email, from, to);
}

/** Since when turns carry origin/profile (first 3.6 turn), or null. */
export function turnMetaSince() {
  return Q.firstTurnMeta.get()?.ts ?? null;
}

export const MAX_PUSH_PER_DEVICE = 5;

/** Store a validated subscription for a device. Returns false when the device has too many. */
export function savePushSubscription(deviceId, email, sub) {
  const existing = Q.pushForDevice.all(deviceId);
  if (!existing.some((r) => r.endpoint === sub.endpoint) && existing.length >= MAX_PUSH_PER_DEVICE) return false;
  // An endpoint belongs to one browser; if another device had it, it moves.
  Q.pushUpsert.run(sub.endpoint, deviceId, email, sub.p256dh, sub.auth, Date.now());
  return true;
}

export function deletePushSubscription(deviceId, endpoint) {
  return Q.pushDelete.run(endpoint, deviceId).changes;
}

export function deletePushEndpoint(endpoint) {
  return Q.pushDeleteEndpoint.run(endpoint).changes;
}

export function pushSubscriptionsForDevice(deviceId) {
  return Q.pushForDevice.all(deviceId);
}

export function pushSubscriptionsForOwner(email) {
  return Q.pushForOwner.all(email);
}

export function recordPushResult(endpoint, result) {
  Q.pushResult.run(result, Date.now(), endpoint);
}

export function kvGet(key) {
  return Q.kvGet.get(key)?.value ?? null;
}

// Ids of every live Scout marker, whatever their age. Retired or deleted
// markers carry another value and do not count.
export function liveScoutIds() {
  return db.prepare("SELECT substr(key,10) AS id FROM bridge_kv WHERE key LIKE 'scout.v1:%' AND value = '1'").all().map(r => r.id);
}

export function kvSet(key, value) {
  Q.kvSet.run(key, String(value));
}

export function getSession(sid, email) {
  return Q.getSession.get(sid, email);
}

/**
 * Owner of an existing session, or null when the session doesn't exist yet.
 *
 * Used by the WS upgrade handler to reject a socket that names someone else's
 * sid *before* it is subscribed to that session's runtime. Deliberately does
 * NOT create a row (unlike ensureSession) — a fresh chat gets its row on the
 * first prompt, and connecting must not litter the session list.
 */
export function sessionOwner(sid) {
  const row = Q.getSessionRaw.get(sid);
  return row ? row.user_email : null;
}

const localPairingOwners = db.prepare(`
  SELECT email FROM e2e_devices WHERE paired_via = 'localhost'
  UNION
  SELECT substr(key,length('scout.local-owner.v1:') + 1) AS email FROM bridge_kv
  WHERE key GLOB 'scout.local-owner.v1:*' AND value = '1'
`);

// A remote account can update its chats and mint more device codes. Neither
// action is evidence of local ownership. Keep historical local pairings in
// this check so revoking a device cannot silently change the inferred owner.
export function mayReserveScout(email, ownerEmail) {
  if (!email) return false;
  if (ownerEmail) return email.toLowerCase() === ownerEmail.toLowerCase();
  const owners = new Set(localPairingOwners.all().map(row => row.email.toLowerCase()));
  return owners.size === 1 && owners.has(email.toLowerCase());
}

// Only publish a new binding with all three keys. Recheck durable state
// under the writer lock so a concurrent retirement cannot be overwritten.
export function reserveScoutSession(sid, principal, account, { email, ownerEmail } = {}) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const keys = ["scout.principal.v1:", "scout.owner.v1:", "scout.v1:"].map(k => k + sid);
    const free = mayReserveScout(email,ownerEmail) && sessionOwner(sid) === null && kvGet("scout.discarded.v1:" + principal) === null &&
      keys.every(k => kvGet(k) === null);
    if (free) {
      kvSet(keys[0], principal);
      kvSet(keys[1], account);
      kvSet(keys[2], "1");
    }
    db.exec("COMMIT");
    return free;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back */ }
    throw error;
  }
}

// Commit the owner-scoped delete, cascading history deletion and ID
// retirement together. A process exit between statements rolls back all.
export function deleteSession(sid, email, principal, discardedKey, scoutOnly = false) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const marker = "scout.v1:" + sid;
    const state = kvGet(marker);
    const owner = sessionOwner(sid);
    // A client-side Scout id may be stale or point at a normal chat.
    // Check alongside deletion under the same immediate transaction.
    if (scoutOnly && owner !== null && state !== "1") {
      db.exec("COMMIT");
      return {changes:0, empty:false, conflict:true};
    }
    const empty = owner === null && state === "1" && !!principal &&
      kvGet("scout.principal.v1:" + sid) === principal;
    const changes = owner === email ? Q.deleteSession.run(sid, email).changes : 0;
    if (changes || empty) {
      kvSet(marker, state === "1" ? "deleted" : "retired");
    } else if (owner === null && state === null && discardedKey) {
      // A discard can overtake even the first Scout access request.
      kvSet(discardedKey, "1");
    }
    db.exec("COMMIT");
    return { changes, empty };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back */ }
    throw error;
  }
}

export function listMessages(sid, email) {
  const s = Q.getSession.get(sid, email);
  if (!s) return null;
  return Q.listMessages.all(sid);
}

/** Tool steps for one session. Email-scoped through the session row, same as
 *  listMessages — a session id alone must never be enough to read someone
 *  else's trail. Returns null when the session isn't the caller's. */
export function listSessionAudit(sid, email, limit = 1000) {
  const s = Q.getSession.get(sid, email);
  if (!s) return null;
  return Q.listSessionAudit.all(sid, Math.max(1, Math.min(2000, Number(limit) || 1000)));
}

// --- History search --------------------------------------------------------
// Matching runs in JS rather than in SQL on purpose. SQLite's LIKE and lower()
// only fold case for ASCII, so a search for "ökonomie" would never find
// "Ökonomie" — in a German transcript that is exactly the case people search
// for. FTS5 was the other candidate and is worse here: assistant text is
// appended chunk by chunk (appendAssistant), so an FTS trigger would reindex
// every answer dozens of times per turn to speed up a query that walks a
// personal history in a few milliseconds.
const SQ = {
  // Newest first so the walk can stop at the first `limit` hits — the common
  // search ("what did I call that script last week") never reads the old tail.
  scanMessages: db.prepare(`
    SELECT m.id, m.session_id, m.role, m.content, m.ts, s.title AS session_title
    FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE s.user_email = ?1 AND m.content <> '' AND ${visibleHistorySql("?2")}
    ORDER BY m.ts DESC
  `),
  scanSessions: db.prepare(`
    SELECT s.id, s.title, s.updated_at FROM sessions s
    WHERE s.user_email = ?1 AND ${visibleHistorySql("?2")} ORDER BY s.updated_at DESC LIMIT 500
  `),
  // Tool steps: the command as it ran and what it printed. Rows without an
  // assistant_id are skipped — the transcript hangs steps off their answer, so a
  // step with nothing to hang off could be found here but never opened.
  scanSteps: db.prepare(`
    SELECT a.id, a.session_id, a.assistant_id, a.tool, a.summary, a.status, a.ts,
           a.input_full, a.output, s.title AS session_title
    FROM audit_log a JOIN sessions s ON s.id = a.session_id
    WHERE s.user_email = ?1 AND a.assistant_id IS NOT NULL AND ${visibleHistorySql("?2")}
    ORDER BY a.ts DESC
  `),
};

const SNIPPET_BEFORE = 70;
const SNIPPET_AFTER = 190;

/** All positions of `needle` in `hay` (both already lower-cased), capped so a
 *  query that matches hundreds of times in one message can't blow up the JSON. */
function allIndexes(hay, needle, cap = 8) {
  const out = [];
  let i = hay.indexOf(needle);
  while (i >= 0 && out.length < cap) {
    out.push(i);
    i = hay.indexOf(needle, i + needle.length);
  }
  return out;
}

/**
 * One readable line of context around the first match, plus the offsets of every
 * match inside it so the client can mark them without re-implementing the
 * case folding. Newlines collapse to spaces: a snippet is a preview, and a code
 * block's line breaks turn it into a wall in a 288px sidebar.
 */
function buildSnippet(content, lowered, needle, firstAt) {
  const start = Math.max(0, firstAt - SNIPPET_BEFORE);
  const end = Math.min(content.length, firstAt + needle.length + SNIPPET_AFTER);
  const raw = content.slice(start, end);
  // Collapse runs of whitespace, keeping a map from raw offsets to snippet
  // offsets so the marks still point at the match after the rewrite.
  let text = "";
  const map = new Array(raw.length + 1).fill(0);
  let pendingSpace = false;
  for (let i = 0; i < raw.length; i++) {
    map[i] = text.length + (pendingSpace ? 1 : 0);
    const ch = raw[i];
    if (ch === "\n" || ch === "\r" || ch === "\t" || ch === " ") {
      if (text.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) { text += " "; pendingSpace = false; }
    text += ch;
  }
  map[raw.length] = text.length;
  const marks = allIndexes(lowered.slice(start, end), needle)
    .map((at) => [map[at], Math.max(0, map[Math.min(raw.length, at + needle.length)] - map[at])])
    .filter(([, len]) => len > 0);
  return {
    // Only the tail may be trimmed: a leading cut would shift every mark, and
    // the loop above can never produce leading whitespace anyway.
    snippet: (start > 0 ? "…" : "") + text.replace(/\s+$/, "") + (end < content.length ? "…" : ""),
    // The leading ellipsis shifts every mark by one character.
    marks: start > 0 ? marks.map(([at, len]) => [at + 1, len]) : marks,
  };
}

/** First field of a step that contains the needle, in the order a reader would
 *  expect to be told about: what ran, then what it printed, then the label. */
function stepMatch(row, needle) {
  for (const [field, text] of [
    ["input", row.input_full],
    ["output", row.output],
    ["summary", row.summary],
  ]) {
    const s = text ? String(text) : "";
    if (!s) continue;
    const lowered = s.toLocaleLowerCase("de");
    const at = lowered.indexOf(needle);
    if (at >= 0) return { field, text: s, lowered, at };
  }
  return null;
}

/**
 * Search a user's own history: message bodies, chat titles, and the tool steps
 * behind the answers (the command as it ran and what it printed).
 *
 * Email-scoped through the session join — a search must never surface another
 * account's transcript, the same rule listMessages follows. `maxScan` bounds the
 * work for a history far larger than a laptop's: past it the answer says so
 * (`truncated`) instead of quietly pretending the older chats hold nothing.
 */
export function searchHistory(email, query, { limit = 40, maxScan = 20000, visibleScoutIds = null } = {}) {
  const needle = String(query || "").trim().toLocaleLowerCase("de");
  const hits = [];
  const sessions = [];
  const steps = [];
  if (needle.length < 2) return { hits, sessions, steps, scanned: 0, truncated: false };

  const visibility = visibleScoutIds === null ? null : JSON.stringify(visibleScoutIds);
  for (const r of SQ.scanSessions.all(email, visibility)) {
    const title = String(r.title || "");
    const at = title.toLocaleLowerCase("de").indexOf(needle);
    if (at < 0) continue;
    sessions.push({ id: r.id, title, updatedAt: r.updated_at, marks: [[at, needle.length]] });
    if (sessions.length >= 20) break;
  }

  let scanned = 0;
  let truncated = false;
  for (const r of SQ.scanMessages.iterate(email, visibility)) {
    if (scanned >= maxScan) { truncated = true; break; }
    scanned++;
    const content = String(r.content || "");
    const lowered = content.toLocaleLowerCase("de");
    const at = lowered.indexOf(needle);
    if (at < 0) continue;
    const { snippet, marks } = buildSnippet(content, lowered, needle, at);
    hits.push({
      messageId: r.id,
      sessionId: r.session_id,
      sessionTitle: r.session_title || "Chat",
      role: r.role,
      ts: r.ts,
      snippet,
      marks,
    });
    if (hits.length >= limit) break;
  }

  // Tool steps get their own walk and their own budget: an agent run writes far
  // more steps than messages, and letting them share a budget would mean a busy
  // week of Bash calls pushing the answers out of the result.
  let stepScanned = 0;
  for (const r of SQ.scanSteps.iterate(email, visibility)) {
    if (stepScanned >= maxScan) { truncated = true; break; }
    stepScanned++;
    const m = stepMatch(r, needle);
    if (!m) continue;
    const { snippet, marks } = buildSnippet(m.text, m.lowered, needle, m.at);
    steps.push({
      stepId: r.id,
      sessionId: r.session_id,
      sessionTitle: r.session_title || "Chat",
      assistantId: r.assistant_id,
      tool: r.tool,
      summary: r.summary || "",
      status: r.status,
      ts: r.ts,
      // Which part matched, so the row can say "Befehl" or "Ausgabe" instead of
      // leaving the reader to guess what they are looking at.
      field: m.field,
      snippet,
      marks,
    });
    if (steps.length >= limit) break;
  }
  return { hits, sessions, steps, scanned: scanned + stepScanned, truncated };
}

export function insertUserMessage(sid, msgId, content) {
  const now = Date.now();
  Q.insertMessage.run(msgId, sid, "user", content, now);
  try { Q.touchSession.run(now, sid); } catch {}
}

/**
 * Turn states stored in messages.turn_status. The row is written with a state
 * from the start, so a process that dies at any point leaves something a
 * restart can recognise as unfinished — a NULL placeholder used to read as a
 * clean, finished answer.
 *
 *   queued       accepted, waiting behind a running turn (queue is in memory)
 *   running      handed to an agent; tools may be executing
 *   ok           finished cleanly
 *   error        finished with an error, or stopped (turn_error says which)
 *   interrupted  the bridge went away while it was running; never repeated
 *                automatically because its tools may already have had effects
 *   not_started  the bridge went away while it was still queued; it never ran
 *
 * NULL is a row written before this column was filled; treated as legacy.
 */
export const TURN_STATES = Object.freeze(["queued", "running", "ok", "error", "interrupted", "not_started"]);
export const OPEN_TURN_STATES = Object.freeze(["queued", "running"]);

export function insertAssistantPlaceholder(sid, msgId, replyTo = null, model = null, status = "queued", engine = null) {
  const now = Date.now();
  Q.insertAssistant.run(msgId, sid, now, replyTo, model, status, engine == null ? null : String(engine).slice(0, 40));
  try { Q.touchSession.run(now, sid); } catch {}
}

/** Record a turn's state, so a later retry or history load can replay the
 *  truth. `error` is the bridge's own message for a failed turn. Returns
 *  whether a row changed (false also when 'ok' would overwrite a failure). */
export function setMessageStatus(sid, msgId, status, error = null) {
  let changed = false;
  try { changed = Q.setMessageStatus.run(status, error == null ? null : String(error).slice(0, 2000), msgId, sid).changes > 0; } catch { /* row may be gone */ }
  try { Q.touchSession.run(Date.now(), sid); } catch {}
  return changed;
}

/** One assistant turn's stored state, or null. */
export function getAssistantTurn(sid, msgId) {
  try { return Q.getAssistantTurn.get(msgId, sid) || null; } catch { return null; }
}

/**
 * Close every turn a previous process left queued or running. Nothing can
 * still be executing them: the process that owned them is gone. Returns the
 * rows as they were, so the caller can journal what was lost.
 */
export function closeStaleTurns(messages = {}) {
  let rows = [];
  try { rows = Q.listOpenTurns.all(); } catch { return []; }
  if (!rows.length) return [];
  try { Q.closeOpenTurns.run(messages.notStarted ?? null, messages.interrupted ?? null); } catch { return []; }
  return rows;
}

/** A turn ended: any of its steps still 'running' never got a result and
 *  never will. Without this a failed turn kept a spinning step in history
 *  until the next restart swept it. */
export function closeRunningAuditFor(sid, assistantId) {
  try { return Q.closeRunningAuditFor.run(sid, assistantId).changes || 0; } catch { return 0; }
}

/** Tool steps recorded for one assistant turn, oldest first (for the journal). */
export function auditForAssistant(sid, assistantId) {
  try { return Q.auditForAssistant.all(sid, assistantId); } catch { return []; }
}

/**
 * Append streamed text to an assistant message.
 *
 * Scoped by session on purpose: message ids come from the client, and
 * insertAssistantPlaceholder swallows a primary-key conflict. Without the
 * session in the WHERE clause, a turn could append its output onto an existing
 * row belonging to a different session.
 */
/**
 * Has this exact user message already been recorded in this session?
 *
 * The basis for retry handling: client message ids are stable across a mobile
 * reconnect, so a repeated id means "same prompt sent twice", not "new prompt".
 */
export function userMessageExists(sid, msgId) {
  return !!Q.getMessageInSession.get(msgId, sid);
}

/**
 * The assistant message that answered a given user message, if any.
 *
 * Uses the explicit reply_to link. Rows written before that column existed have
 * no link and are deliberately NOT matched: answering "no record" makes the
 * caller re-run the prompt, which is the safe direction compared with handing
 * back some other turn's answer.
 */
export function assistantAfter(sid, userMsgId) {
  return Q.assistantFor.get(sid, userMsgId) || null;
}

export function appendAssistant(msgId, text, sid) {
  Q.appendAssistant.run(text, msgId, sid);
  try { Q.touchSession.run(Date.now(), sid); } catch {}
}

// --- Audit trail ---------------------------------------------------------
let auditSeq = 0;
function auditRowId() {
  return `${Date.now().toString(36)}-${(auditSeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
/** Record a tool call starting. Best-effort: never let auditing break a turn.
 *  Returns the row id so the caller can hand it to the client, which needs it
 *  to ask for this step's detail later. */
export function recordAuditStart(sid, assistantId, toolUseId, tool, summary, inputFull) {
  const id = auditRowId();
  try {
    Q.insertAudit.run(id, sid, assistantId || null, toolUseId || null, Date.now(), String(tool || "tool"), summary || null, inputFull ?? null);
  } catch { /* auditing must never break a turn */ }
  return id;
}
/** Flip a recorded tool call to done/failed when its result comes back, and
 *  store what it produced. `outputBytes` is the size BEFORE capping. */
export function recordAuditEnd(sid, toolUseId, ok, output, outputBytes, durationMs) {
  if (!toolUseId) return;
  try {
    Q.finishAudit.run(
      ok ? "done" : "failed",
      output ?? null,
      Number.isFinite(outputBytes) ? Math.round(outputBytes) : null,
      Number.isFinite(durationMs) ? Math.round(durationMs) : null,
      sid, toolUseId,
    );
  } catch {}
}
/** Everything recorded about one step. Email-scoped through its session — a
 *  step id on its own must not expose another account's command output. */
export function getAuditStep(id, email) {
  try { return Q.getAuditStep.get(String(id), email) || null; } catch { return null; }
}
/** Read the audit trail for a user, newest first. */
export function listAudit(email, { sinceTs = 0, limit = 500, visibleScoutIds = null } = {}) {
  const lim = Math.max(1, Math.min(2000, Number(limit) || 500));
  const visibility = visibleScoutIds === null ? null : JSON.stringify(visibleScoutIds);
  return Q.listAudit.all(email, Number(sinceTs) || 0, lim, visibility);
}
/**
 * Any row still 'running' at startup can't actually be running — the process
 * that owned it is gone (crash, kill, or a self-update restart mid-tool). Flip
 * them to a terminal 'interrupted' so the trail never shows a permanently
 * ambiguous row. Returns how many were swept.
 */
export function sweepStaleRunningAudit() {
  try { return Q.sweepRunningAudit.run().changes || 0; }
  catch { return 0; }
}

/** The start of a request as one short line, for a list row. */
export function requestSnippet(text, maxLen = 160) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + "…" : s;
}

/**
 * Tasks (answers) of one account across all chats, newest first, with the
 * tool steps each one ran. A turn stored without a recorded end (older
 * bridge) is "unknown", never counted as a success. `limit` cuts the history;
 * open tasks (running, queued, or a chat's newest one that did not end "ok")
 * are always included, whatever their age. `limited` says the history was cut.
 */
export function listTasks(email, { sinceTs = 0, limit = 100, isBlocked = null, visibleScoutIds = null } = {}) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 100));
  const since = Math.max(0, Number(sinceTs) || 0);
  const visibility = visibleScoutIds === null ? null : JSON.stringify(visibleScoutIds);
  let rows = [];
  let limited = false;
  try {
    const recent = Q.listTasks.all(email, since, lim, visibility);
    limited = recent.length === lim;
    const seen = new Set(recent.map((r) => r.id));
    rows = recent;
    for (const r of Q.listOpenTasks.all(email, visibility)) if (!seen.has(r.id)) { seen.add(r.id); rows.push(r); }
    // A chat whose saved work state says it is blocked is open too, even
    // when its last answer ended "ok".
    if (isBlocked) for (const r of Q.listLatestOkTasks.all(email, visibility)) if (!seen.has(r.id) && isBlocked(r.session_id)) { seen.add(r.id); rows.push(r); }
    rows.sort((a, b) => b.ts - a.ts);
  } catch { return { tasks: [], limited: false }; }
  const steps = new Map();
  try {
    for (const r of Q.listTaskSteps.all(email, JSON.stringify(rows.map((t) => t.id)), visibility)) {
      const s = steps.get(r.assistant_id) || { total: 0, done: 0, failed: 0, running: 0, interrupted: 0, lastAt: null };
      const k = ["done", "failed", "running", "interrupted"].includes(r.status) ? r.status : "interrupted";
      s[k] += r.n;
      s.total += r.n;
      if (r.last_ts && (!s.lastAt || r.last_ts > s.lastAt)) s.lastAt = r.last_ts;
      steps.set(r.assistant_id, s);
    }
  } catch { /* steps are an extra; the task list stands without them */ }
  const tasks = rows.map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    sessionTitle: r.session_title || "Chat",
    // null: a task from before 3.3, whose engine was never recorded.
    engine: r.engine || null,
    model: r.model || null,
    // The chat's current choice, which the next message runs on (a task
    // carries what it ran on; a client opening the chat needs this one).
    chatEngine: r.chat_engine || null,
    chatModel: r.chat_model || null,
    userMessageId: r.reply_to || null,
    request: requestSnippet(r.request),
    startedAt: r.ts,
    status: r.turn_status || "unknown",
    error: r.turn_status && r.turn_status !== "ok" ? (r.turn_error || null) : null,
    chars: r.chars || 0,
    steps: steps.get(r.id) || { total: 0, done: 0, failed: 0, running: 0, interrupted: 0, lastAt: null },
  }));
  return { tasks, limited };
}

/**
 * The latest task of every chat on this bridge, most recently active first,
 * for the overview file. All of them: which are open is decided there, with
 * the saved work state, and only finished ones are cut.
 */
export function listLatestTasks() {
  try { return Q.listLatestTasks.all(); } catch { return []; }
}

export function addUsage(sid, usage) {
  // Use Math.trunc (not `| 0`): bitwise ops clamp to 32-bit signed (~2.1B),
  // which cumulative cache-read tokens can exceed over a long session.
  const int = (x) => Math.trunc(Number(x)) || 0;
  Q.addUsage.run(
    int(usage.tokens_in),
    int(usage.tokens_out),
    int(usage.cache_read),
    int(usage.cache_create),
    Number(usage.cost_usd) || 0,
    Date.now(),
    sid,
  );
}

// Function words and conversational filler. German prompts open with a lot of
// scaffolding ("kannst du mal", "sag mal ganz kurz") that carries no topic, so
// stripping it is what turns a truncated sentence into a usable label.
const TITLE_STOPWORDS = new Set(`
ab aber ach alle allem allen aller alles als also am an andere anderen anderes auch auf aus
bei beim bin bis bist bitte brauch brauche brauchst
da dabei dafuer dafür damit dann daran darauf das dass dein deine deinem deinen deiner dem den denn der
des dessen dich die diese diesem diesen dieser dieses dir doch dort du durch
eben ehre eigentlich ein eine einem einen einer eines einfach er erst es etwa etwas euch euer
fuer für
ganz gar geht gemacht gerade gern gerne gibt gleich guck gucken
hab habe haben hallo halt hast hat hatte hatten heute hier hin
ich ihm ihn ihnen ihr ihre ihrem ihren im immer in ins ist
ja jede jedem jeden jeder jetzt
kann kannst kein keine keinen koennen koennte koenntest können könnte könntest kurz
lass lassen leider
mach machen machst macht mal man mehr mein meine meinem meinen meiner mich mir mit moechte
muss müssen möchte
nach nicht nichts noch nun nur
ob oder ohne
sag sage sagen sagst schau schaue schon schnell sehr sein seine sich sie sind so soll sollen sollte
sollten sondern sowie
total
ueber um und uns unser unsere unter
viel viele vielleicht vom von vor
waere war waren warum was weg weil weiss weiter welche wenn wer werden wie wieder will wir wird wirst wo
wohl wollen worden wuerde wuerdest würde würdest wäre weiß
zu zum zur zwar
über
a about after all also am an and any are as at
be because been but by
can could
did do does doing don dont
for from
get got
had has have he her here hers him his how
i if in into is it its
just
me more most my
no not now
of on once only or other our out
please
same she should so some
than that the their them then there these they this those to too
use
very
want was we were what when where which while who why will with would
you your
`.trim().split(/\s+/));

/** Cheap, local chat-title extraction — no model call.
 *  Drops filler and keeps content words in their original order. German noun
 *  capitalisation survives untouched, which is a free topic signal. */
export function keywordTitle(text, maxLen = 48) {
  let s = String(text || "");
  // Strip things that are never a topic: fenced code, inline code, urls,
  // absolute paths, and the @/path attachment refs the client prepends.
  s = s.replace(/```[\s\S]*?```/g, " ")
       .replace(/`[^`]*`/g, " ")
       .replace(/https?:\/\/\S+/g, " ")
       .replace(/@?(?:\/[\w.\-]+){2,}\/?/g, " ")
       .replace(/\s+/g, " ")
       .trim();
  if (!s) return "";

  // Protect email addresses from the tokeniser — a counterparty's address is
  // often the single most identifying thing in a mail-related chat.
  const mails = [];
  s = s.replace(/[\w.+\-]+@[\w\-]+\.[\w.\-]+/g, (m) => {
    mails.push(m);
    return ` \u0000${mails.length - 1}\u0000 `;
  });
  const unmask = (w) => w.replace(/\u0000(\d+)\u0000/g, (_, i) => mails[Number(i)] ?? "");

  const seen = new Set();
  const words = [];
  for (const raw of s.split(/[^\p{L}\p{N}_+#.\-\u0000]+/u)) {
    // Keep the token but judge it without trailing punctuation.
    const w = raw.replace(/^[.\-]+|[.\-]+$/g, "");
    if (w.length < 2) continue;
    const low = w.toLocaleLowerCase("de");
    if (TITLE_STOPWORDS.has(low)) continue;
    if (seen.has(low)) continue;
    seen.add(low);
    words.push(unmask(w));
    if (words.length >= 8) break;
  }
  // Nothing but filler, code or paths — hand back the cleaned text so the
  // caller's fallback never puts a raw attachment path in the sidebar.
  if (!words.length) return unmask(s).replace(/\s+/g, " ").trim().slice(0, maxLen);

  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > maxLen) break;
    out = next;
  }
  // A single word longer than maxLen would otherwise yield an empty title.
  if (!out) out = words[0].slice(0, maxLen);
  return out.charAt(0).toLocaleUpperCase("de") + out.slice(1);
}

export function maybeAutoTitle(sid, email, firstUserText) {
  const s = Q.getSession.get(sid, email);
  if (!s) return;
  if (s.title && s.title !== "Neuer Chat") return;
  const t = keywordTitle(firstUserText);
  if (t) Q.setTitle.run(t, Date.now(), sid, email);
}
