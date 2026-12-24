// Must stay the first import: takes secrets out of process.env before any
// other module can spawn a process (see bridge-secrets.mjs).
import { VAPID_ENV_KEY } from "./bridge-secrets.mjs";
import http from "node:http";
import { businessAvailable, guardedScoutStart } from "./scout-business.mjs";
import { spawn } from "node:child_process";
import { existsSync, appendFileSync, statSync, writeFileSync, realpathSync, mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { createWarmPool } from "./warm.mjs";
import { checkAndStage, isSupervised, readVersion, DEFAULT_INSTALL_DIR } from "./selfupdate.mjs";
import { readUpdatePolicy, inUpdateWindow, updateWindowKey } from "./update-policy.mjs";
import { createUpdateRunner, countBusyWork } from "./update-runner.mjs";
import { resolveEngine, getEngine, engineCatalog, DEFAULT_ENGINE_ID, AGENT_POLICY, enginePolicyBlock, deniedNotice } from "./engines.mjs";
import { policySummary } from "./agent-policy.mjs";
import {
  ensureSession, updateSessionEngine, listSessions, deleteSession, getSession,
  listMessages, insertUserMessage, insertAssistantPlaceholder, appendAssistant,
  updateTitle, updateCwd, addUsage, maybeAutoTitle,
  recordAuditStart, recordAuditEnd, listAudit, sweepStaleRunningAudit,
  sessionOwner,
  latestSessionEmail,
  userMessageExists, assistantAfter, setMessageStatus, listSessionAudit, getAuditStep,
  searchHistory, closeStaleTurns, auditForAssistant, closeRunningAuditFor,
  listTasks, listLatestTasks,
} from "./db.mjs";
import { createJournal, journalDirFromEnv, blockedOf } from "./journal.mjs";
import { normaliseOrphanGrace, orphanDecision, ORPHAN_GRACE_MAX_MS } from "./orphan-guard.mjs";
import {
  addE2eDevice, getE2eDevice, getE2eDeviceById, listE2eDevices, revokeE2eDevice, touchE2eDevice,
  db as historyDb,
} from "./db.mjs";
import {
  readHousekeepingPolicy, purgeExpiredHistory, enableSecureDelete, sweepOldFiles, PASTE_NAME_RE,
  rotateOwnLog, rotateServiceLogs,
} from "./housekeeping.mjs";
import { loadIdentity } from "./e2e-identity.mjs";
import { ensurePrivateDir, tightenFilesIn, PRIVATE_FILE_MODE } from "./private-fs.mjs";
import { createE2eEndpoint } from "./e2e-endpoint.mjs";
import { encodeMessage } from "./e2e-messages.mjs";
import { createSpeechService, SpeechError, LIMITS as SPEECH_LIMITS } from "./speech-service.mjs";
import { issuePairCode, pairPayload, revokeCodesIssuedBy, CODE_TTL_MS } from "./e2e-pairing.mjs";
import { createAlexaVerifier } from "./alexa-verify.mjs";
import { handleAlexaRequest } from "./alexa.mjs";
import { createAlexaSession } from "./alexa-session.mjs";
import { createEmergencyStop } from "./emergency.mjs";
import { spokenPrompt } from "./spoken.mjs";
import { createSpeaker, findIds } from "./speaker.mjs";
import { PLAYER_ID } from "./sonos.mjs";
import { createPhase4 } from "./phase4.mjs";
import { runIsolatedClaude } from "./isolated-claude.mjs";
import { followUpPrompt } from "./automation-text.mjs";
import { getAssistantTurn, sessionOrigin, setTurnOrigin, setTurnEnd, kvGet, kvSet, reserveScoutSession, mayReserveScout, liveScoutIds } from "./db.mjs";
import { createClaudeLogin } from "./claude-login.mjs";
import { createTodos } from "./todos.mjs";
import { createScoutNotify } from "./scout-notify.mjs";
import { createConnections } from "./connections.mjs";
import { connectorEnv } from "./collectors.mjs";
import { checkExecutable } from "./automations-config.mjs";

// Automations, week view, Web Push; created just before listen (see below).
let phase4 = null;
let scoutNotify = null;
// Claude sign-in watch and phone sign-in (claude-login.mjs); created with phase4.
let claudeLogin = null;

/**
 * Integer from the environment, with bounds. A bare parseInt let a typo become
 * NaN — and `n >= NaN` is false, which silently DISABLED the limit it was
 * supposed to enforce. Out-of-range and unparsable values fall back to the
 * default and say so.
 */
function intEnv(name, def, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  // Reject partial parses too: parseInt("5foobar") is 5, and silently running
  // with a number the operator did not write is how a typo becomes a mystery.
  const n = /^-?\d+$/.test(raw.trim()) ? parseInt(raw.trim(), 10) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) {
    console.warn(`[conduit] ${name}=${raw} is not an integer in [${min}, ${max}] — using ${def}`);
    return def;
  }
  return n;
}

function isValidCwd(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0")) return false;
  try { return statSync(p).isDirectory(); } catch { return false; }
}

const PORT = intEnv("BRIDGE_PORT", 8787, 1, 65535);
const HOST = process.env.BRIDGE_HOST || "127.0.0.1";
// Die Engine-Registry (src/engines.mjs) ist die einzige Stelle, an der Binary,
// Modelle und Argumente einer Engine stehen. Claude wird hier trotzdem
// namentlich herausgegriffen: Warm-Pool, Auth-Probe und der Alexa-Slot laufen
// ausdrücklich auf dieser einen Engine und nicht auf „der gerade gewählten".
const CLAUDE_ENGINE = getEngine("claude");
const CLAUDE_BIN = CLAUDE_ENGINE.bin;
const CWD = process.env.CLAUDE_CWD || homedir();
const MODEL = CLAUDE_ENGINE.defaultModel;

// --- Claude auth-readiness probe -------------------------------------------
// healthz only knowing the binary exists isn't enough: a fresh machine can have
// `claude` installed but not signed in, which makes the bridge look "connected"
// while every real turn fails. We ask the CLI itself (`claude auth status
// --json`), cache it for 5 min, and surface claudeReady/claudeMsg so the setup
// wizard tells the truth.
//
// Bis 2.21.0 lief hier ein echter Turn (`claude -p ping`), angestossen von
// jedem healthz-Abruf, also bis zu alle 5 Minuten, solange eine App offen war.
// Das ist automatisierte, nicht menschliche Nutzung auf dem Abo des Nutzers,
// und Anthropic legt die Max-/Pro-Limits ausdruecklich fuer „ordinary,
// individual usage" aus. `auth status` liest nur den lokalen Login-Zustand:
// kein Modellaufruf, keine Tokens. Was dabei verloren geht, ist die Erkennung
// „angemeldet, aber kein Guthaben" — die meldet der erste echte Turn selbst.
let claudeReady = null;     // null = not probed yet
let claudeMsg = null;       // hint when not ready
let claudeProbeAt = 0;
let claudeProbing = false;
const CLAUDE_PROBE_TTL_MS = 5 * 60_000;

function probeClaude() {
  if (claudeProbing) return;
  claudeProbing = true;
  // Belt and braces: if neither `close` nor `error` ever fires (child wedged in
  // an uninterruptible state), the probe used to stay "in progress" forever and
  // healthz reported a frozen claudeReady for the rest of the process lifetime.
  const stuckGuard = setTimeout(() => {
    if (!claudeProbing) return;
    claudeProbing = false;
    claudeProbeAt = Date.now();
    // Also stop the process we just gave up on. Clearing the flag alone let the
    // next healthz start a SECOND probe alongside the first, whose late close
    // handlers then overwrite each other's verdict.
    try { child?.kill("SIGKILL"); } catch {}
    log("warn", "claude_probe_stuck", {});
  }, 60_000);
  stuckGuard.unref?.();
  let out = "", err = "", child;
  try {
    child = spawn(CLAUDE_BIN, ["auth", "status", "--json"], {
      cwd: CWD, env: { ...process.env, FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    clearTimeout(stuckGuard);
    claudeReady = false; claudeMsg = "claude not runnable: " + e.message;
    claudeProbing = false; claudeProbeAt = Date.now(); return;
  }
  // SIGTERM first, then SIGKILL: a claude that ignores SIGTERM would otherwise
  // never emit `close`, wedging the probe (and, in the turn paths below, the
  // session) indefinitely.
  const to = setTimeout(() => {
    try { child.kill("SIGTERM"); } catch {}
    setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000).unref?.();
  }, 40_000);
  // Same decoder treatment as the turn readers: a split multi-byte character
  // otherwise becomes U+FFFD and can break the auth-detection regex below.
  const outDec = new StringDecoder("utf8"), errDec = new StringDecoder("utf8");
  child.stdout.on("data", (d) => { out += outDec.write(d); if (out.length > 64_000) out = out.slice(-64_000); });
  child.stderr.on("data", (d) => { err += errDec.write(d); if (err.length > 64_000) err = err.slice(-64_000); });
  child.on("error", (e) => { clearTimeout(to); clearTimeout(stuckGuard); claudeReady = false; claudeMsg = e.message; claudeProbing = false; claudeProbeAt = Date.now(); });
  child.on("close", (code) => {
    clearTimeout(to);
    clearTimeout(stuckGuard);
    claudeProbeAt = Date.now();
    claudeProbing = false;
    // Exit-Code nicht auswerten: abgemeldet kann auch mit Code != 0 kommen,
    // massgeblich ist das JSON. Kein JSON heisst: CLI zu alt fuer `auth
    // status` (oder kaputt) — dann ehrlich „unbekannt" statt geraten.
    let st = null;
    try { st = JSON.parse(out.trim()); } catch {}
    if (st && typeof st.loggedIn === "boolean") {
      claudeReady = st.loggedIn;
      claudeMsg = st.loggedIn ? null : "Not signed in to Claude. Run `claude` once in your terminal and log in.";
    } else {
      claudeReady = null;
      claudeMsg = "Couldn't check the Claude sign-in. Update the CLI with `npm install -g @anthropic-ai/claude-code`.";
    }
    log("info", "claude_probe", { ready: claudeReady, code });
  });
}

/** Replace the home directory with ~ so paths in CLI errors carry no username. */
function redactHome(msg) {
  if (!msg) return msg;
  const home = homedir().replace(/\/+$/, "");
  // Boundary-aware: a plain split turned /Users/alice2/x into ~2/x for a home
  // of /Users/alice. Only replace when the next character ends the path
  // component.
  return String(msg).split(home + "/").join("~/").split(home + '"').join('~"').replace(new RegExp(escapeRe(home) + "(?![\\w.-])", "g"), "~");
}
function escapeRe(x) { return x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function maybeProbeClaude() {
  if (!claudeProbing && Date.now() - claudeProbeAt > CLAUDE_PROBE_TTL_MS) probeClaude();
}
const LOG_DIR = process.env.LOG_DIR || join(homedir(), "Library/Logs/conduit-bridge");
const IDLE_TTL_MS = 12 * 60 * 60 * 1000; // 12h in-memory state
// Mobile WS often dies on backgrounding / network handoff. The answer streams
// into the DB regardless and is replayed on the next {type:"attach"}, so a
// sleeping phone is no reason to end a run. Hung runs are caught by the stall
// watchdog, looping ones by the opt-in CONDUIT_MAX_TURN_MS. The orphan limit
// is therefore off by default (0). When set, it stops a run only after the
// OWNER has had no app connection at all for that long — not merely this chat
// (see orphan-guard.mjs). Such a stop is recorded as an error ("orphan").
const ORPHAN_CHILD_GRACE_MS = normaliseOrphanGrace(intEnv("CONDUIT_ORPHAN_GRACE_MS", 0, 0, ORPHAN_GRACE_MAX_MS));
const INFLIGHT_DONE_TTL_MS = 5 * 60_000;   // keep finished inflight around for late attach
const MAX_BUF = 1_000_000;
const LOG_FILE = join(LOG_DIR, "bridge.log");
// Retention and log rotation (housekeeping.mjs). Defaults: chats and audit
// kept until deleted, attachments 30 days, bridge.log 10 MB x 5, the service
// logs the installer points launchd at are left alone. The default service log
// directory follows the installer layout: DB_DIR=<dir>/bridge, logs in <dir>/logs.
const HOUSEKEEPING = readHousekeepingPolicy(process.env, {
  serviceLogDirDefault: process.env.DB_DIR ? join(dirname(process.env.DB_DIR), "logs") : null,
});
for (const err of HOUSEKEEPING.errors) console.error(`[conduit] ${err}`);
const MAX_LOG_BYTES = HOUSEKEEPING.logMaxBytes;
const MAX_LOG_FILES = HOUSEKEEPING.logFiles;
// Terminate a chat socket after this long without hearing from the device.
// "Hearing" includes the E2E session's own keepalive (see ChannelSocket.
// peerActiveAt); configurable only so tests need not wait 90 s.
const WS_PONG_TIMEOUT_MS = intEnv("CONDUIT_CHAT_SILENT_MS", 75_000, 1000, 3600_000);
const WS_WATCH_INTERVAL_MS = Math.min(15_000, Math.max(250, Math.floor(WS_PONG_TIMEOUT_MS / 3)));
const CHILD_STALL_MS = intEnv("CONDUIT_TURN_STALL_MS", 900_000, 1000, 24 * 3600_000); // no stdout for this long → kill claude
// A warm claude that has not printed one byte this long after launch never
// started (see warm.mjs startupMs). 0 = off.
const CHILD_STARTUP_MS = intEnv("CONDUIT_TURN_STARTUP_MS", 90_000, 0, 24 * 3600_000);
// A warm turn whose prompt was taken but which shows no model activity this
// long never started (see warm.mjs firstReplyMs). 0 = off.
const CHILD_FIRST_REPLY_MS = intEnv("CONDUIT_TURN_FIRST_REPLY_MS", 180_000, 0, 24 * 3600_000);
const CHILD_HEARTBEAT_MS = 10_000;       // tick interval for the "still working" heartbeat
const CHILD_HEARTBEAT_MIN_SILENCE_MS = 3_000; // only emit once silence exceeds this, so lively chunks aren't drowned in beats
const MAX_PROMPT_QUEUE = 10;             // max prompts queued while a turn is running (further ones are rejected)
// A prompt becomes an argv entry for the one-shot path, where macOS ARG_MAX
// (~1 MB, less once the environment is counted) turns an oversized prompt into
// an opaque E2BIG spawn failure *after* the user message is already in the DB.
// Reject it up front with a message the user can act on.
const MAX_PROMPT_BYTES = 400_000;
// Absolute ceiling on a single turn, regardless of whether it is producing
// output. The stall watchdog only measures SILENCE, so a turn stuck in a loop
// that keeps printing never trips it and holds its session forever.
//
// Default 0 = off, deliberately: long agent runs are legitimate here and a
// silent ceiling would cut real work in half. Set CONDUIT_MAX_TURN_MS to opt in.
const MAX_TURN_MS = intEnv("CONDUIT_MAX_TURN_MS", 0, 0, 24 * 3600_000);
const MAX_RUNTIME_SESSIONS = intEnv("CONDUIT_MAX_RUNTIME_SESSIONS", 200, 1, 100_000);

// --- QR pairing config -----------------------------------------------------
// PAIR_PORT carries the code-minting routes on a SECOND loopback listener.
// That separation is the security boundary: cloudflared forwards only to
// BRIDGE_PORT, so nothing on this port is reachable from the internet. The
// previous implementation gated those routes on the Host header instead —
// which the remote client controls and the tunnel forwards verbatim, so
// `curl -H "Host: localhost" https://<tunnel>/api/pair/new` would have minted
// a pairing code, and a code is one step from a 180-day token. Never gate on
// a header; gate on which socket the request arrived at.
const PAIR_PORT = intEnv("PAIR_PORT", 8788, 1, 65535);
const PAIR_PUBLIC_HOST = process.env.PAIR_PUBLIC_HOST || "";
const PAIR_OWNER_EMAIL = process.env.PAIR_OWNER_EMAIL || "";
// Resolved lazily: APP_BASE is declared further down, and reading it at module
// load would hit the temporal dead zone.
const pairAppBase = () => APP_BASE;

// qrcode renders the loopback pairing page. Optional dependency: without it the
// page falls back to a tappable link, and the bridge still boots either way.
let _qr; let _qrTried = false;
async function getQRCode() {
  if (_qrTried) return _qr;
  _qrTried = true;
  try { _qr = (await import("qrcode")).default; } catch { _qr = null; }
  return _qr;
}

// Self-update: a running bridge pulls a newer bridge.tar.gz from the app origin
// so fixes land without a manual reinstall. Off with CONDUIT_SELFUPDATE=0; the
// operator can also have it only report, pin a version or set a maintenance
// window (update-policy.mjs).
const BRIDGE_VERSION = readVersion(DEFAULT_INSTALL_DIR) || "unknown";

// End-to-end identity. Devices pin its public key when they pair; see
// src/e2e-identity.mjs. Lives next to the history database, outside the
// install directory, so updates and reinstalls keep it.
const IDENTITY_PATH = process.env.CONDUIT_IDENTITY_PATH
  || join(process.env.DB_DIR || join(homedir(), "Library/conduit-bridge"), "identity.key");
const IDENTITY = await loadIdentity(IDENTITY_PATH);
const b64url = (b) => Buffer.from(b).toString("base64url");
const IDENTITY_FINGERPRINT = createHash("sha256").update(IDENTITY.publicKey).digest("hex").slice(0, 16).match(/.{4}/g).join(" ");
const UPDATE_POLICY = readUpdatePolicy();
const SELFUPDATE = UPDATE_POLICY.mode !== "off";
for (const err of UPDATE_POLICY.errors) console.error(`[conduit] ${err}`);
const APP_BASE = (process.env.PAIR_APP_BASE || process.env.CONDUIT_APP_BASE || "https://app.tryconduit.de").replace(/\/+$/, "");
// The 3.x channel. /bridge.tar.gz stays frozen on the 3.0.0 stepping stone for
// bridges older than 3.0 (see selfupdate.mjs).
const UPDATE_URL = process.env.CONDUIT_UPDATE_URL || `${APP_BASE}/bridge/v3/bridge.tar.gz`;

// CORS: the PWA at APP_BASE is the only cross-origin caller in production. We
// never answer with `*` — that would let ANY site on the internet script the
// authenticated bridge API from a victim's logged-in browser. Extra origins
// (local dev, a preview deploy) can be allowlisted via BRIDGE_ALLOWED_ORIGINS
// (comma-separated). A response echoes the request Origin only when it's in the
// allowlist; otherwise it falls back to the canonical APP_BASE. Computed once per
// request into res._corsOrigin (see the main handler) so every json()/preflight
// answer stays consistent.
const ALLOWED_ORIGINS = new Set([
  APP_BASE,
  ...(process.env.BRIDGE_ALLOWED_ORIGINS || "")
    .split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean),
]);
function corsOrigin(req) {
  const o = String(req?.headers?.origin || "").replace(/\/+$/, "");
  return o && ALLOWED_ORIGINS.has(o) ? o : APP_BASE;
}
const SELFUPDATE_INTERVAL_MS = intEnv("CONDUIT_SELFUPDATE_INTERVAL_MS", 6 * 60 * 60_000, 60_000, 30 * 24 * 3600_000);

// V3.0: warm Claude process pool. Keeps one long-lived `claude` per session so
// follow-up turns skip the CLI boot + 32k cache rebuild and stream token-by-token
// (--include-partial-messages). Disable with CONDUIT_WARM=0 to fall back to the
// one-shot spawn-per-turn path.
const USE_WARM = process.env.CONDUIT_WARM !== "0";
const WARM_MAX = intEnv("CONDUIT_WARM_MAX", 4, 1, 64);
const WARM_IDLE_MS = intEnv("CONDUIT_WARM_IDLE_MS", 8 * 60_000, 10_000, 24 * 3600_000);
// How long a background task keeps its warm process from being ended as idle
// or evicted (see warm.mjs bgMaxMs). 0 = not at all.
const WARM_BG_MAX_MS = intEnv("CONDUIT_WARM_BG_MAX_MS", 4 * 3600_000, 0, 7 * 24 * 3600_000);


// DNS-rebinding protection: optionally restrict to expected Host headers.
const ALLOWED_HOSTS = (process.env.BRIDGE_ALLOWED_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
function hostAllowed(req) {
  if (ALLOWED_HOSTS.length === 0) return true; // not configured → skip
  // "[::1]:8787".split(":")[0] is "[" — the loopback exemption never matched an
  // IPv6 literal, and an IPv6 entry in the allowlist could never match either.
  const raw = String(req.headers["host"] || "").toLowerCase().trim();
  const host = raw.startsWith("[")
    ? raw.slice(1, raw.indexOf("]") === -1 ? undefined : raw.indexOf("]"))
    : raw.split(":").length > 2 ? raw : raw.split(":")[0];
  // Always permit loopback so local healthchecks/dev still work.
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return true;
  return ALLOWED_HOSTS.includes(host);
}

if (!process.env.PAIR_PUBLIC_HOST) console.warn("[conduit] PAIR_PUBLIC_HOST is not set: devices cannot connect end to end until it is");
/**
 * True for every spelling of "bind all interfaces". Matching literals missed
 * the expanded IPv6 form 0:0:0:0:0:0:0:0, which binds just as widely.
 */
function isWildcardHost(h) {
  const v = String(h || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (v === "" || v === "*" || v === "0.0.0.0" || v === "::") return true;
  // Any all-zero IPv6 form: 0:0:0:0:0:0:0:0, ::0, 0::0, …
  if (/^[0:]+$/.test(v) && v.includes(":")) return true;
  return false;
}

// "0.0.0.0" is not the only way to bind everything: "::" covers all IPv6
// interfaces (dual-stack on macOS, so IPv4 too) and an empty value makes
// listen() pick the unspecified address. All of them put the bridge on the LAN,
// which is what this guard exists to prevent.
if (isWildcardHost(HOST)) {
  console.error("[security] BRIDGE_HOST=0.0.0.0 exposes the bridge to the LAN — refusing to start. Use 127.0.0.1.");
  process.exit(1);
}
// Logs, the paste directory and the service logs are owner-only (0700/0600),
// and installs from older versions are corrected on every start.
ensurePrivateDir(LOG_DIR);
tightenFilesIn(LOG_DIR, (n) => n.startsWith("bridge.log"));
if (HOUSEKEEPING.serviceLogDir && existsSync(HOUSEKEEPING.serviceLogDir)) {
  ensurePrivateDir(HOUSEKEEPING.serviceLogDir);
  tightenFilesIn(HOUSEKEEPING.serviceLogDir);
}

// Warn (don't refuse — this is a personal-machine tool and a wide root is a
// legitimate choice) when the mention/cwd scope is the whole home directory or
// the filesystem root. FILE_SEARCH_ROOTS pointed at concrete project folders
// keeps the picker useful and stops accidental mentions of unrelated files.
{
  const home = homedir().replace(/\/+$/, "");
  const wide = (process.env.FILE_SEARCH_ROOTS || CWD)
    .split(":").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean)
    // `x === ""` was unreachable after filter(Boolean); and a root ABOVE home
    // (like /Users) is just as wide as home itself.
    .filter((x) => x === home || x === "/" || home.startsWith(x + "/"));
  if (wide.length) {
    console.warn(`[conduit] FILE_SEARCH_ROOTS covers ${redactHome(wide.join(", "))} — @-mentions and the cwd picker span your whole home directory. Set FILE_SEARCH_ROOTS to concrete project paths to narrow it.`);
  }
}

// In-process event-loop watchdog: if the loop is starved for >5s,
// self-exit so launchd restarts us. KeepAlive on the agent ensures
// the process is back within ThrottleInterval (10s).
{
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    const drift = now - lastTick - 1000;
    // A closed lid freezes the loop exactly like starvation does, and this used
    // to restart the bridge — killing warm processes and live turns — every
    // time the Mac woke up. Real starvation does not last minutes, so treat a
    // very large gap as suspend and just resume.
    if (drift > 5000 && drift < 60_000) {
      console.error(`[event-loop-watchdog] drift=${drift}ms — self-exit for restart`);
      process.exit(2);
    } else if (drift >= 60_000) {
      console.warn(`[event-loop-watchdog] drift=${drift}ms — looks like system sleep, continuing`);
    }
    lastTick = now;
  }, 1000).unref();
}


// MAX_LOG_FILES counts the live file: 5 means bridge.log plus .1 to .4.
function rotateLogIfNeeded() {
  rotateOwnLog(LOG_FILE, MAX_LOG_BYTES, MAX_LOG_FILES);
}

// Logs never carry who someone is or what they work on: no email, no paths,
// no search terms, no CLI output. This is enforced here, centrally, so a new
// log call cannot reintroduce it by accident. Error strings keep their message
// but lose home-directory paths.
const LOG_DROP = new Set(["email", "q", "cwd", "path", "stderr", "claudeMsg", "db", "claude", "label"]);
function sanitizeLogMeta(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (LOG_DROP.has(k)) continue;
    out[k] = typeof v === "string" ? redactHome(v).replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>") : v;
  }
  return out;
}

const log = (level, msg, meta = {}) => {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...sanitizeLogMeta(meta) }) + "\n";
  // Under launchd stdout lands in a second file the bridge does not rotate.
  // CONDUIT_LOG_STDOUT=0 keeps it to bridge.log alone.
  if (HOUSEKEEPING.logStdout) process.stdout.write(line);
  rotateLogIfNeeded();
  try { appendFileSync(LOG_FILE, line, { mode: PRIVATE_FILE_MODE }); } catch {}
};

/** sessionRuntime: sid -> { claudeSessionId, lastUsed, child? } */
const runtime = new Map();

// Automatic per-session task journal: bridge metadata plus filtered agent
// checkpoints (see journal.mjs). The raw checkpoint files agents write stay in
// a private folder next to the database; only the filtered copy reaches the
// journal folder, which may be a shared one (CONDUIT_JOURNAL_DIR).
const journal = createJournal({
  dir: journalDirFromEnv(process.env, join(process.env.DB_DIR || join(homedir(), "Library/conduit-bridge"), "journal")),
  checkpointDir: join(process.env.DB_DIR || join(homedir(), "Library/conduit-bridge"), "checkpoints"),
  log,
});

// The overview file (all chats in one place) is rebuilt from the database a
// moment after anything changed, so a burst of turn events writes it once.
let overviewTimer = null;
function writeOverviewNow() {
  try {
    journal.writeOverview(listLatestTasks().map((r) => ({
      sid: r.session_id, taskId: r.id, state: r.turn_status, ts: r.ts, engine: r.engine, model: r.model,
    })));
  } catch (e) { log("warn", "overview_failed", { err: String(e?.message || e).slice(0, 120) }); }
}
function scheduleOverview(delayMs = 1500) {
  if (!journal.enabled || overviewTimer) return;
  overviewTimer = setTimeout(() => { overviewTimer = null; writeOverviewNow(); }, delayMs);
  overviewTimer.unref?.();
}
/** A pending rewrite happens now (shutdown: the timer would be lost). */
function flushOverview() {
  if (!overviewTimer) return;
  clearTimeout(overviewTimer);
  overviewTimer = null;
  writeOverviewNow();
}

// Local speech (speech-service.mjs). Holds nothing until a model is used.
const speech = createSpeechService({ log });
// 125 s of 48 kHz PCM16 mono plus the header; the app sends 16 kHz.
const TRANSCRIBE_MAX_BYTES = SPEECH_LIMITS.sttSeconds * 48000 * 2 + 4096;



// V3.0 warm process pool (one long-lived `claude` per session, token streaming).
const warmPool = USE_WARM
  ? createWarmPool({
      claudeBin: CLAUDE_BIN, model: MODEL, defaultCwd: CWD,
      env: process.env, envFor: (sid) => agentEnvFor(sid), systemPromptFor: (sid) => agentContextFor(sid), log, isUuid,
      maxWarm: WARM_MAX, idleMs: WARM_IDLE_MS, stallMs: CHILD_STALL_MS, startupMs: CHILD_STARTUP_MS,
      firstReplyMs: CHILD_FIRST_REPLY_MS,
      bgMaxMs: WARM_BG_MAX_MS, onFollowUp: (info) => startFollowUpTurn(info),
      onOwnTurnEnd: ({ sid }) => { const rt = runtime.get(sid); if (rt) maybeFlushQueue(rt); },
    })
  : null;

setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of runtime) {
    // Der laufende Turn hängt an s.inflight.proc; `s.child` war nie belegt, so
    // dass diese Kehrschleife Runtime-Einträge mit laufendem Turn wegräumte.
    // Einmal weg, ist der Turn für activeTurns() unsichtbar und ein
    // Selbst-Update startete mitten in die Arbeit hinein.
    const busy = !!(s.inflight && !s.inflight.done);
    const pending = !!(s.promptQueue && s.promptQueue.length);
    // A turn the CLI starts after its background work reports to this entry.
    const background = !!warmPool?.hasBackgroundWork(sid);
    if (now - s.lastUsed > IDLE_TTL_MS && !busy && !pending && !background) {
      runtime.delete(sid);
    }
  }
}, 5 * 60_000).unref();

/** fn, called at most once. */
function once(fn) { let done = false; return () => { if (!done) { done = true; fn(); } }; }

function json(res, code, obj) {
  // The web app (app.tryconduit.de) calls these endpoints cross-origin through
  // the tunnel, so every JSON response needs the CORS origin header — without
  // it the browser blocks the response even after a successful preflight. The
  // allowed origin is resolved per request (res._corsOrigin), never `*`.
  res.writeHead(code, {
    "content-type": "application/json",
    "access-control-allow-origin": res._corsOrigin || APP_BASE,
    "vary": "origin",
  });
  res.end(JSON.stringify(obj));
}

async function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 1_000_000) { req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { resolve(null); }
    });
    // `error` alone is not enough: destroying an IncomingMessage without an
    // error object terminates it via aborted/close, and the awaiting caller
    // would hang forever — which is exactly how the single Alexa slot could be
    // held indefinitely. Promise semantics make the extra resolves harmless.
    req.on("aborted", () => resolve(null));
    req.on("close", () => resolve(null));
    req.on("error", () => resolve(null));
  });
}

// One bad request must never take the bridge down: a request target that is
// not a valid URL path (for example `//[`) used to throw from `new URL()`
// before any Host or auth check, and the rejected promise ended the process.
// The target is parsed defensively, and anything a handler throws ends that
// request with a 500 instead of the process.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    log("error", "request_failed", { err: String(e?.message || e).slice(0, 160) });
    try {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "internal error" }));
    } catch { try { res.destroy(); } catch {} }
  });
});

/** The request target as a URL, or null when it cannot be parsed. */
function parseRequestTarget(target) {
  try { return new URL(String(target || "/"), "http://localhost"); } catch { return null; }
}

async function handleRequest(req, res) {
  const u = parseRequestTarget(req.url);
  if (!u) {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: false, error: "bad request target" }));
  }
  // Resolve the allowed CORS origin once for this request; reused by json(),
  // the OPTIONS preflight and /healthz below so they never disagree.
  res._corsOrigin = corsOrigin(req);

  if (!hostAllowed(req)) {
    return json(res, 421, { ok: false, error: "host not allowed" });
  }

  // CORS preflight — the setup wizard polls /healthz cross-origin from the web
  // app, and the composer uploads files to /api/paste with x-conduit-filename
  // (which the browser preflights because it's a non-simple header).
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": res._corsOrigin || APP_BASE,
      "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers": "authorization,content-type,x-conduit-filename",
      "vary": "origin",
    });
    return res.end();
  }

  // Reachable through the tunnel without authentication, so it says nothing
  // but "a bridge is listening here". Version, engine state and everything
  // else is only available inside an end-to-end session (/api/status), so
  // nobody on the path can steer the app with a forged answer.
  if (u.pathname === "/healthz") {
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": res._corsOrigin || APP_BASE,
      "vary": "origin",
      "cache-control": "no-store",
    });
    return res.end(JSON.stringify({ ok: true, e2e: 1 }));
  }

  // Alexa: Amazon calls the bridge directly. Authenticated by Amazon's
  // request signature and the skill id, nothing else (see src/alexa-verify.mjs).
  if (u.pathname === "/alexa" && req.method === "POST") {
    return handleAlexaHttp(req, res);
  }

  // There is no plaintext API through the tunnel any more. Devices talk to the
  // bridge only inside an end-to-end session on /e2e (see src/e2e-*.mjs); old
  // clients get a clear answer instead of a silent fallback.
  if (u.pathname.startsWith("/api/") || u.pathname === "/ws" || u.pathname === "/pty") {
    return json(res, 426, { ok: false, error: "end-to-end session required", upgrade: "/e2e" });
  }

  res.writeHead(404).end();
}

// Roots a session's working directory may be set to. Defaults to CLAUDE_CWD;
// override with FILE_SEARCH_ROOTS as a colon-separated list of absolute paths.
//
// SCOPE — read this before trusting it. SEARCH_ROOTS bounds the session `cwd`
// a client may switch to. It is NOT a sandbox around claude. Unless the operator
// restricts it (CONDUIT_CLAUDE_PERMISSION_MODE and friends, agent-policy.mjs),
// every turn runs with `--permission-mode bypassPermissions`, so a prompt like
// "read ~/.ssh/config" reaches the real filesystem no matter what is configured
// here. Treat this as
// a discovery filter that keeps the picker tidy and honest, and treat a valid
// token as equivalent to a shell on this machine — because it is.
//
// A narrow root is still worth setting (see the boot warning below): it keeps
// accidental mentions and the cwd picker inside real project directories.
const SEARCH_ROOTS = (process.env.FILE_SEARCH_ROOTS || CWD)
  .split(":")
  .map((s) => s.trim())
  .filter((s) => s.startsWith("/"))
  // strip trailing slashes for clean prefix comparison
  .map((s) => (s.length > 1 ? s.replace(/\/+$/, "") : s));
// Never surface secret/credential files in search results or mentions, even if
// they live inside an allowed root. Matched case-insensitively against a single
// name (file or directory).
const SECRET_NAME_RE = /(^\.env($|\.)|\.env|secret|credential|password|token|\.pem$|\.key$|\.p8$|\.p12$|\.pfx$|\.jks$|\.keystore$|^id_[a-z0-9]+$|\.keychain|^\.npmrc$|^\.netrc$|^\.pypirc$|^\.pgpass$|^known_hosts$|^authorized_keys$|^cookies$|^login data$)/i;
// Directories whose *entire subtree* is off limits, matched on any path segment.
const SECRET_DIR_RE = /^(\.ssh|\.aws|\.gnupg|\.gpg|\.docker|\.kube|\.config\/gcloud|\.azure|\.password-store|keys?|secrets?|credentials?)$/i;
function isSecretName(name) {
  return SECRET_NAME_RE.test(name) || SECRET_DIR_RE.test(name);
}
/**
 * True if ANY segment of the path is secret-ish — not just the basename.
 * `~/project/credentials/token.txt` and `~/.ssh/config` both have innocuous
 * basenames; checking only the last segment let them straight through.
 */
function pathHasSecretSegment(p) {
  return p.split("/").filter(Boolean).some(isSecretName);
}

// Hard path allowlist: a path is only readable/mentionable if it resolves under
// one of SEARCH_ROOTS (prefix match on a normalized, symlink-resolved path).
function isAllowedPath(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0")) return false;
  let real;
  try { real = realpathSync(p); } catch { return false; }
  for (const root of SEARCH_ROOTS) {
    let realRoot;
    try { realRoot = realpathSync(root); } catch { continue; }
    if (real === realRoot || real.startsWith(realRoot + "/")) {
      // Check the part *below* the root: a root that itself sits in, say,
      // ~/keys would otherwise block everything under it.
      const rel = real.slice(realRoot.length);
      if (pathHasSecretSegment(rel)) return false;
      return true;
    }
  }
  return false;
}

// Where a turn runs. The roots were checked when the cwd was set (PATCH), but
// a symlink in the path can be retargeted afterwards, so the check (on the
// resolved path, see isAllowedPath) is repeated at every spawn, and the agent
// starts in the resolved directory, so a retarget between check and spawn
// cannot move it. A cwd that no longer passes falls back to the default. The
// CLIs see the resolved path either way (a process's cwd is always physical).
function sessionSpawnCwd(sess) {
  const p = sess?.cwd;
  if (!p || !isValidCwd(p) || !isAllowedPath(p)) return CWD;
  try {
    const real = realpathSync(p);
    return isAllowedPath(real) ? real : CWD;
  } catch { return CWD; }
}

// Persistent across reboots — `/tmp` gets wiped, which silently broke old
// transcripts that referenced a saved image. The dir is per-user (the bridge
// runs under the local account) so the user can also grep their own pastes.
const PASTE_DIR = process.env.PASTE_DIR || join(homedir(), "Library/conduit-bridge/pastes");
// Uploads saved by an older version may still be world-readable.
if (existsSync(PASTE_DIR)) { ensurePrivateDir(PASTE_DIR); tightenFilesIn(PASTE_DIR); }
const PASTE_MAX_BYTES = 25 * 1024 * 1024; // 25 MB
// 30 days by default (CONDUIT_PASTE_RETENTION_DAYS, 0 keeps them) — keeps DB
// references valid for a sane window.
const PASTE_MAX_AGE_MS = HOUSEKEEPING.pasteDays * 24 * 60 * 60 * 1000;
const PASTE_ALLOWED_MIME = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
  ["image/heic", ".heic"],
  ["image/heif", ".heif"],
  ["image/svg+xml", ".svg"],
  ["application/pdf", ".pdf"],
  ["text/plain", ".txt"],
  ["text/markdown", ".md"],
  ["text/csv", ".csv"],
  ["text/tab-separated-values", ".tsv"],
  ["text/html", ".html"],
  ["text/xml", ".xml"],
  ["application/xml", ".xml"],
  ["application/json", ".json"],
  ["application/x-yaml", ".yaml"],
  ["text/yaml", ".yaml"],
  ["text/x-log", ".log"],
  ["application/zip", ".zip"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
  ["application/msword", ".doc"],
  ["application/vnd.ms-excel", ".xls"],
  ["application/vnd.ms-powerpoint", ".ppt"],
  ["audio/mpeg", ".mp3"],
  ["audio/mp4", ".m4a"],
  ["audio/wav", ".wav"],
  ["audio/webm", ".weba"],
  ["audio/ogg", ".ogg"],
  ["video/mp4", ".mp4"],
  ["video/quicktime", ".mov"],
  ["video/webm", ".webm"],
]);

// Browser-Picker auf Android/iOS schickt für Code/Text-Dateien oft
// application/octet-stream + den echten Dateinamen im X-Conduit-Filename-Header.
// Fall back auf die Extension, wenn der Name eine bekannte Text-Endung trägt —
// sonst wäre jeder Upload von .md/.ts/.json blockiert obwohl claude den Inhalt
// problemlos lesen kann.
const PASTE_FILENAME_FALLBACK_EXT = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".yaml", ".yml",
  ".log", ".html", ".htm", ".xml", ".svg",
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx",
  ".py", ".rb", ".go", ".rs", ".swift", ".kt", ".java", ".c", ".h",
  ".cpp", ".hpp", ".cs", ".php", ".sh", ".bash", ".zsh", ".sql",
  ".css", ".scss", ".less", ".vue", ".svelte", ".astro",
  ".toml", ".ini", ".cfg", ".conf", ".env",
]);

function gcPasteDir() {
  return sweepOldFiles(PASTE_DIR, PASTE_MAX_AGE_MS, Date.now(), PASTE_NAME_RE);
}

async function handlePasteUpload(req, res, auth) {
  const ct = (req.headers["content-type"] || "").toLowerCase();
  const cl = parseInt(req.headers["content-length"] || "0", 10);
  if (cl && cl > PASTE_MAX_BYTES) {
    return json(res, 413, { ok: false, error: "file too large (max 25 MB)" });
  }

  // Raw upload only — the PWA sends Content-Type: image/* / application/pdf /
  // text/* / application/json etc. The previous binary-string multipart parser
  // was unsafe (latin1 round-trip + boundary collisions in image bytes) and
  // unused — removed.
  const mime = ct.split(";")[0].trim();
  const rawFilename = String(req.headers["x-conduit-filename"] || "").slice(0, 200);
  const filenameExt = (() => {
    const m = rawFilename.toLowerCase().match(/\.[a-z0-9]{1,8}$/);
    return m ? m[0] : "";
  })();

  let ext = PASTE_ALLOWED_MIME.get(mime);
  if (!ext) {
    // application/octet-stream + bekannte Text/Code-Endung → durchlassen.
    // Browser-Picker auf Android/iOS markieren .ts/.md/.json etc. oft generisch.
    if (filenameExt && PASTE_FILENAME_FALLBACK_EXT.has(filenameExt)) {
      ext = filenameExt;
    } else {
      return json(res, 415, {
        ok: false,
        error: `unsupported file type (${mime || "unknown"}${filenameExt ? `, ${filenameExt}` : ""})`,
      });
    }
  }

  try {
    ensurePrivateDir(PASTE_DIR);

    const chunks = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.length;
      if (received > PASTE_MAX_BYTES) throw new Error("file too large");
      chunks.push(chunk);
    }
    if (!received) return json(res, 400, { ok: false, error: "empty body" });
    const fileBuf = Buffer.concat(chunks);

    const name = `${Date.now()}-${randomUUID().slice(0, 8)}${ext}`;
    const filePath = join(PASTE_DIR, name);
    writeFileSync(filePath, fileBuf, { mode: PRIVATE_FILE_MODE });

    log("info", "paste_saved", { email: auth.email, path: filePath, bytes: fileBuf.length });
    // Best-effort age sweep so the paste dir doesn't grow unbounded. Cheap (a
    // few readdir+stat per write, in practice <100 entries) and never blocks
    // the response on failure.
    try { gcPasteDir(); } catch { /* noop */ }
    return json(res, 200, { ok: true, path: filePath, bytes: fileBuf.length });
  } catch (e) {
    log("error", "paste_failed", { email: auth.email, err: String(e) });
    // Chunked uploads have no Content-Length, so the size check above cannot
    // fire and oversize arrived here as a generic 500.
    if (/file too large/i.test(String(e?.message || e))) {
      return json(res, 413, { ok: false, error: "file too large (max 25 MB)" });
    }
    return json(res, 500, { ok: false, error: redactHome(String(e?.message || e)).slice(0, 300) });
  }
}

// =============================================================
// Alexa: the signed /alexa endpoint (alexa.mjs checks skill, user and Amazon's
// signature) asks one Claude conversation (alexa-session.mjs).
// =============================================================
const ALEXA_MODEL = process.env.CLAUDE_ALEXA_MODEL || "haiku";
const ALEXA_BODY_TIMEOUT_MS = 10_000;
const ALEXA_SKILL_ID = (process.env.ALEXA_SKILL_ID || "").trim();
// The Alexa account (amzn1.ask.account…) allowed to use the skill. Until it is
// set, verified requests of the own skill only log the caller's id (alexa.mjs).
const ALEXA_USER_ID = (process.env.ALEXA_USER_ID || "").trim();
// Optional: the owner's Alexa voice profile (amzn1.ask.person…). When set, a
// question runs only if Alexa recognised that voice; the id of an
// unrecognised or other speaker is logged (alexa_person_not_recognized).
const ALEXA_PERSON_ID = (process.env.ALEXA_PERSON_ID || "").trim();
const ALEXA_MAX_BODY = 64 * 1024;
const verifyAlexa = createAlexaVerifier();

// Optional: a Sonos speaker in the local network (its player id, RINCON_…)
// that reads out answers taking longer than Alexa waits (speaker.mjs). Needs
// the German voice of the bridge's speech service.
const ALEXA_SPEAKER = (process.env.ALEXA_SPEAKER || "").trim();
const ALEXA_SPEAKER_VOLUME = intEnv("ALEXA_SPEAKER_VOLUME", 40, 1, 100);
// How long a handed-off question may run; nobody waits on the line for it.
const ALEXA_TASK_TIMEOUT_MS = intEnv("ALEXA_TASK_TIMEOUT_MS", 10 * 60_000, 30_000, 60 * 60_000);
let alexaSpeaker = null;
if (ALEXA_SPEAKER && PLAYER_ID.test(ALEXA_SPEAKER)) {
  alexaSpeaker = createSpeaker({ target: ALEXA_SPEAKER, volume: ALEXA_SPEAKER_VOLUME, speech, voice: (process.env.ALEXA_SPEAKER_VOICE || "").trim() || undefined, log });
  log("info", "alexa_speaker_configured", { player: ALEXA_SPEAKER, voiceReady: alexaSpeaker.ready() });
} else if (ALEXA_SPEAKER) {
  // A room name is not a safe binding (any device can claim one). Stay off
  // and show the ids in that room, so the operator can set the right one.
  findIds(ALEXA_SPEAKER).then((ids) => {
    log("warn", "alexa_speaker_needs_player_id", { room: ALEXA_SPEAKER.slice(0, 64), candidates: ids.slice(0, 8) });
  }).catch(() => {});
}

const alexaSession = createAlexaSession({
  claudeBin: CLAUDE_BIN, cwd: CWD, stateDir: LOG_DIR, model: ALEXA_MODEL, log,
  longTimeoutMs: ALEXA_TASK_TIMEOUT_MS,
  permissionArgs: CLAUDE_ENGINE.permissionArgs(),
});
// Not-Aus (emergency.mjs). Steht hier, weil Alexa ihn als Erste braucht.
const emergency = createEmergencyStop({ stateDir: LOG_DIR, log });
if (emergency.active) log("warn", "emergency_stop_active_at_boot", { since: emergency.status().since });
const EMERGENCY_BLOCKED_MSG = "Emergency stop is on. Nothing runs until you release it in the app (Tasks).";

const askAlexa = async (query, opts) => {
  if (emergency.active) {
    log("warn", "alexa_blocked_by_emergency_stop", {});
    return { code: 503, body: { ok: false, error: "emergency-stop" } };
  }
  // Claude switched off or misconfigured: Alexa runs nothing either.
  const blocked = enginePolicyBlock(CLAUDE_ENGINE);
  if (blocked) {
    log("warn", "alexa_blocked_by_policy", {});
    return { code: 503, body: { ok: false, error: "policy" } };
  }
  return alexaSession.ask(query, opts);
};

async function handleAlexaHttp(req, res) {
  // Alexa's eight seconds run from here: reading and verifying the request count.
  const receivedAt = Date.now();
  const reply = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!ALEXA_SKILL_ID) return reply(503, { error: "skill not configured" });
  let raw;
  try {
    raw = await readRawBody(req, ALEXA_MAX_BODY, ALEXA_BODY_TIMEOUT_MS);
  } catch {
    return reply(400, { error: "bad body" });
  }
  let payload;
  try {
    payload = await verifyAlexa({
      certUrl: req.headers["signaturecertchainurl"],
      signature256: req.headers["signature-256"],
      body: raw,
    });
  } catch (e) {
    log("warn", "alexa_verify_failed", { err: String(e?.message || e).slice(0, 120) });
    return reply(400, { error: "signature verification failed" });
  }
  const out = await handleAlexaRequest(payload, {
    skillId: ALEXA_SKILL_ID, userId: ALEXA_USER_ID, personId: ALEXA_PERSON_ID || undefined, ask: askAlexa, speaker: alexaSpeaker || undefined, receivedAt, log,
  });
  return reply(out.status, out.body);
}

/** Read a request body up to `max` bytes within `timeoutMs`. */
function readRawBody(req, max, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    const timer = setTimeout(() => { req.destroy(); reject(new Error("timeout")); }, timeoutMs);
    timer.unref?.();
    req.on("data", (c) => {
      n += c.length;
      if (n > max) { clearTimeout(timer); req.destroy(); reject(new Error("too large")); return; }
      chunks.push(c);
    });
    req.on("end", () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}


// --- QR pairing handlers ---------------------------------------------------

/** Identity every paired token is minted for. Never taken from the request. */
function resolveOwnerEmail() {
  if (PAIR_OWNER_EMAIL) return PAIR_OWNER_EMAIL;
  try { return latestSessionEmail(); } catch { return ""; }
}

function pairConfigError() {
  if (!PAIR_PUBLIC_HOST) return "PAIR_PUBLIC_HOST is not set on this bridge";
  if (!resolveOwnerEmail()) return "No account on this computer yet. Sign in once through the Conduit app, then pair.";
  return null;
}

function escapeHtml(x) {
  return String(x).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

/**
 * Link the QR encodes. Everything secret sits in the fragment, which browsers
 * never send to the server: the app reads it locally and pairs end to end.
 */
function e2ePairLink(issuedBy, email = resolveOwnerEmail()) {
  const { codeId, psk, exp } = issuePairCode({ email, issuedBy });
  const payload = pairPayload({ host: PAIR_PUBLIC_HOST, bridgeKey: IDENTITY.publicKey, codeId, psk, exp });
  return { url: `${pairAppBase()}/pair#${b64url(JSON.stringify(payload))}`, payload, exp };
}

async function handlePairNew(req, res) {
  const cfgErr = pairConfigError();
  if (cfgErr) return json(res, 500, { ok: false, error: cfgErr });
  const { url, exp } = e2ePairLink("localhost");
  log("info", "pair_code_new", { ttlMs: CODE_TTL_MS });
  return json(res, 200, { ok: true, url, host: PAIR_PUBLIC_HOST, expiresAt: exp, fingerprint: IDENTITY_FINGERPRINT });
}

async function handlePairPage(req, res) {
  const cfgErr = pairConfigError();
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
  if (cfgErr) {
    res.writeHead(500, headers);
    return res.end(`<!doctype html><meta charset=utf-8><body style="font-family:system-ui;background:#0b0f17;color:#e5e7eb;padding:40px"><h1>Pairing is not configured</h1><p>${cfgErr}</p>`);
  }
  const { url } = e2ePairLink("localhost");
  let svg = "";
  const QRCode = await getQRCode();
  if (QRCode) {
    try {
      svg = await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#0b0f17", light: "#ffffff" } });
    } catch { svg = ""; }
  }
  if (!svg) {
    svg = `<div style="padding:18px 14px"><a href="${escapeHtml(url)}" style="font-family:ui-monospace,monospace;font-size:12px;color:#0b0f17;word-break:break-all">${escapeHtml(url)}</a></div>`;
  }
  const reloadSec = 160; // refresh a little before the 3-minute code expires
  res.writeHead(200, headers);
  res.end(`<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${reloadSec}">
<title>Conduit – Gerät koppeln</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
    background:#0b0f17; color:#e5e7eb; min-height:100dvh; display:grid; place-items:center; padding:24px; }
  .card { width:100%; max-width:380px; text-align:center; }
  h1 { font-size:20px; font-weight:650; margin:0 0 6px; }
  p { color:#9aa4b2; font-size:14px; line-height:1.5; margin:0 0 22px; }
  .qr { background:#fff; border-radius:20px; padding:18px; display:inline-block; box-shadow:0 12px 40px rgba(0,0,0,.45); }
  .qr svg { display:block; width:248px; height:248px; }
  .code { margin-top:18px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing:3px;
    font-size:18px; color:#cbd5e1; }
  .host { margin-top:8px; font-size:12px; color:#6b7280; }
  .ttl { margin-top:14px; font-size:12px; color:#6b7280; }
</style></head>
<body><div class="card">
  <h1>Gerät mit Conduit koppeln</h1>
  <p>Richte die Handy-Kamera auf den Code, oder öffne den Link in einem Browser auf diesem Rechner. Conduit koppelt das Gerät Ende-zu-Ende verschlüsselt mit diesem Rechner. Der Fingerabdruck unten erscheint danach auch in der App.</p>
  <div class="qr">${svg}</div>
  <div class="code">${escapeHtml(IDENTITY_FINGERPRINT)}</div>
  <div class="host">${escapeHtml(PAIR_PUBLIC_HOST)}</div>
  <div class="ttl">Code läuft in 3 Minuten ab · Seite aktualisiert sich automatisch</div>
</div></body></html>`);
}

// Second listener, loopback only, NOT forwarded by the tunnel. Everything that
// mints a pairing code lives here and nowhere else. Binding is hard-coded to
// 127.0.0.1 so no environment variable can accidentally expose it.
const pairServer = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://localhost");
    const addr = req.socket.remoteAddress || "";
    // Defence in depth behind the loopback bind: reject anything that somehow
    // arrives from a non-loopback peer.
    if (!(addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1")) {
      res.writeHead(403).end(); return;
    }
    // DNS REBINDING. The peer check above is not enough: a browser tricked into
    // resolving evil.example to 127.0.0.1 connects FROM loopback, and after the
    // rebind the page is same-origin with this port — so it can POST
    // /api/pair/new, read the code out of the response, and redeem it through
    // the public tunnel for a 180-day token. What the attacker cannot forge is
    // the Host header: the browser sends the name it thinks it is talking to.
    const host = String(req.headers["host"] || "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
      log("warn", "pair_bad_host", { host: host.slice(0, 80) });
      res.writeHead(403).end(); return;
    }
    // A cross-site page always sends Origin on a POST. A local operator opening
    // the page directly never does.
    if (req.headers["origin"]) {
      log("warn", "pair_cross_origin", { origin: String(req.headers["origin"]).slice(0, 80) });
      res.writeHead(403).end(); return;
    }
    if (u.pathname === "/pair" && req.method === "GET") return handlePairPage(req, res);
    if (u.pathname === "/api/pair/new" && req.method === "POST") return handlePairNew(req, res);
    res.writeHead(404).end();
  } catch (e) {
    log("error", "pair_server_failed", { err: String(e) });
    try { res.writeHead(500).end(); } catch {}
  }
});
pairServer.on("error", (e) => log("error", "pair_listen_failed", { err: String(e?.message || e) }));
pairServer.listen(PAIR_PORT, "127.0.0.1", () => {
  log("info", "pair_listening", { port: PAIR_PORT, host: PAIR_PUBLIC_HOST || "(PAIR_PUBLIC_HOST unset)" });
});

async function handleApi(req, res, u, auth) {
  const email = auth.email;
  const path = u.pathname;

  if (path === "/api/paste" && req.method === "POST") {
    return handlePasteUpload(req, res, auth);
  }

  // Everything below is reachable only inside an end-to-end session.

  // To-dos on Today (todos.mjs): one list per account, no setup needed.
  if (todos && (path === "/api/todos" || path.startsWith("/api/todos/"))) {
    return handleTodos(req, res, path, auth);
  }

  // Conduit 2.0 phase 4: automations, week, push (phase4.mjs).
  if (phase4 && (path.startsWith("/api/automations") || path === "/api/week" || path.startsWith("/api/push/"))) {
    if (await phase4.handle(req, res, u, auth, { json, readJson })) return;
  }

  // Bridge state for the app (moved here from the public /healthz).
  if (path === "/api/status" && req.method === "GET") {
    const claudeOk = CLAUDE_ENGINE.isAvailable();
    if (claudeOk) maybeProbeClaude();
    return json(res, 200, {
      ok: true,
      version: BRIDGE_VERSION,
      fingerprint: IDENTITY_FINGERPRINT,
      sessions: runtime.size,
      uptime: process.uptime(),
      claude: claudeOk,
      claudeReady,
      claudeMsg: redactHome(claudeMsg),
      // What the agents may do on this machine (modes only, no paths).
      agentPolicy: policySummary(AGENT_POLICY),
      update: {
        mode: UPDATE_POLICY.mode,
        pin: UPDATE_POLICY.pin,
        window: UPDATE_POLICY.window?.label || null,
        // Newest signed release seen on the origin and not installed (notify
        // mode, pin, or waiting for the window).
        available: updateRunner.status().available,
        // Installed on disk, waiting for an idle bridge (and the window) to
        // restart into it. `version` above stays the one actually running.
        pendingRestart: updateRunner.status().pendingRestart,
      },
      activeChildren: [...runtime.values()].filter((r) => r.inflight?.proc || r.inflight?.warm).length,
      // Whether the automatic journal is being written. A failure shows here
      // instead of the journal silently going quiet.
      journal: journal.status(),
      // Features a client can rely on: turnStatus on every turn frame, the
      // /messages and /inflight fields.
      // emergencyStop: POST /api/emergency-stop|release; readOnly: prompt
      // frames take `readOnly: true`; spokenReplies: prompt frames take
      // `spoken: true` (short answer first, details after a "---" line).
      features: { turnStatus: 1, emergencyStop: 1, readOnly: 1, spokenReplies: 1, ...(phase4 ? phase4.features() : {}), ...(todos ? { todos: 1 } : {}), ...(scoutNotify ? { scoutNotify: 1 } : {}), ...(connections && isLoginOwner(email) ? { connections: 1 } : {}), ...(claudeLogin && isLoginOwner(email) ? { claudeLogin: 1 } : {}) },
      emergencyStop: emergency.status(),
      claudeLogin: claudeLogin && isLoginOwner(email) ? publicLoginStatus() : null,
    });
  }

  // Connections and the briefing set up in the app (connections.mjs, 3.9.0),
  // and the sign-in of the connector profile. Only the bridge owner's account.
  if (path === "/api/connections" || path.startsWith("/api/connections/") || path.startsWith("/api/connector-login")) {
    if (!connections || !isLoginOwner(email)) return json(res, 404, { ok: false, error: "not available" });
    if (path.startsWith("/api/connector-login") && !connections.connectorsEnabled()) return json(res, 404, { ok: false, error: "not available" });
    return handleConnections(req, res, path, auth);
  }

  // Claude sign-in (claude-login.mjs): state, a fresh check, and signing in
  // again from the phone. Only the bridge owner's account.
  if (path.startsWith("/api/claude-login")) {
    if (!claudeLogin || !isLoginOwner(email)) return json(res, 404, { ok: false, error: "not available" });
    if (path === "/api/claude-login" && req.method === "GET") return json(res, 200, { ok: true, ...publicLoginStatus() });
    if (path === "/api/claude-login/check" && req.method === "POST") {
      await claudeLogin.check("manual");
      return json(res, 200, { ok: true, ...publicLoginStatus() });
    }
    if (path === "/api/claude-login/start" && req.method === "POST") {
      const r = await claudeLogin.startLogin();
      log("info", "claude_login_start_requested", { by: auth.deviceId, ok: r.ok, error: r.error || null });
      return json(res, r.ok ? 200 : 502, r.ok ? { ok: true, id: r.id, url: r.url } : { ok: false, error: r.error });
    }
    if (path === "/api/claude-login/code" && req.method === "POST") {
      const body = await readJson(req) || {};
      const r = await claudeLogin.submitCode(String(body.id || ""), String(body.code || ""));
      return json(res, r.ok ? 200 : r.error === "bad_code" || r.error === "no_login" || r.error === "not_ready" ? 409 : 502, r.ok
        ? { ok: true, ...publicLoginStatus() }
        : { ok: false, error: r.error, message: r.message || null, ...publicLoginStatus() });
    }
    if (path === "/api/claude-login/cancel" && req.method === "POST") {
      claudeLogin.cancelLogin();
      return json(res, 200, { ok: true, ...publicLoginStatus() });
    }
    return json(res, 404, { ok: false, error: "not found" });
  }

  // Not-Aus: stops every run of every chat and blocks new ones until released.
  if (path === "/api/emergency" && req.method === "GET") {
    return json(res, 200, { ok: true, emergencyStop: emergency.status() });
  }
  if (path === "/api/emergency-stop" && req.method === "POST") {
    const r = engageEmergencyStop(email);
    return json(res, 200, { ok: true, emergencyStop: emergency.status(), stopped: r.stopped, dropped: r.dropped, persisted: r.persisted });
  }
  if (path === "/api/emergency-release" && req.method === "POST") {
    const r = emergency.release();
    if (r.released === false && emergency.active) {
      return json(res, 500, { ok: false, error: "Could not save the release on the computer. The emergency stop stays on." });
    }
    log("warn", "emergency_stop_released", { by: email });
    for (const rt of runtime.values()) broadcast(rt, { type: "emergency", active: false });
    // Runs held back by the stop continue now, not at their next retry time.
    try { phase4?.automations.resumeAfterEmergency(); } catch {}
    return json(res, 200, { ok: true, emergencyStop: emergency.status() });
  }

  // Paired devices of this account: list, revoke, and a pairing code for a
  // new device shown as QR on this one.
  if (path === "/api/e2e/devices" && req.method === "GET") {
    return json(res, 200, {
      ok: true,
      devices: listE2eDevices(email).map((r) => ({
        id: r.device_id, label: r.label, platform: r.platform, pairedVia: r.paired_via,
        createdAt: r.created_at, lastSeen: r.last_seen, revoked: !!r.revoked_at,
        current: r.device_id === auth.deviceId,
      })),
    });
  }
  {
    const dm = path.match(/^\/api\/e2e\/devices\/([0-9a-f]{16})$/);
    if (dm && req.method === "DELETE") {
      const target = listE2eDevices(email).find((r) => r.device_id === dm[1]);
      const revoked = revokeE2eDevice(dm[1], email);
      const self = !!(target && revoked && target.device_id === auth.deviceId);
      if (target && revoked && !self) e2e.kickDevice(target.pubkey);
      // Codes the device minted before it was revoked must not bring it back.
      const codesDropped = target ? revokeCodesIssuedBy(`device:${target.device_id}`) : 0;
      log("info", "e2e_device_revoked", { device: dm[1], by: auth.deviceId, revoked, codesDropped });
      json(res, 200, { ok: true, revoked: !!revoked });
      if (self) {
        // A device that disconnects itself gets its answer first: ending the
        // session right away dropped the reply, so the app could not tell a
        // done revocation from a failed one. The session ends once the answer
        // is out (at the latest after 5 s); new channels are refused already
        // (the endpoint checks the device on every channel).
        const kick = once(() => e2e.kickDevice(target.pubkey));
        Promise.resolve(res.flushed).then(kick, kick);
        setTimeout(kick, 5000).unref?.();
      }
      return;
    }
  }
  if (path === "/api/e2e/pair-code" && req.method === "POST") {
    // Bound to the session's own account, not to whoever owns the bridge now.
    const { url, payload, exp } = e2ePairLink(`device:${auth.deviceId}`, auth.email);
    log("info", "pair_code_new", { by: auth.deviceId });
    return json(res, 200, { ok: true, url, payload, expiresAt: exp });
  }

  // Local speech: status, install and remove models, dictate, read aloud.
  if (path.startsWith("/api/speech") || path === "/api/transcribe" || path === "/api/speak") {
    try {
      if (path === "/api/speech" && req.method === "GET") return json(res, 200, { ok: true, ...speech.status() });
      if (path === "/api/speech/install" && req.method === "POST") {
        const body = await readJson(req);
        speech.install(String(body?.id || ""));
        log("info", "speech_install", { id: String(body?.id || "").slice(0, 64), by: auth.deviceId });
        return json(res, 200, { ok: true });
      }
      const mm = path.match(/^\/api\/speech\/models\/([A-Za-z0-9._-]{1,64})$/);
      if (mm && req.method === "DELETE") {
        speech.remove(mm[1]);
        log("info", "speech_remove", { id: mm[1], by: auth.deviceId });
        return json(res, 200, { ok: true });
      }
      if (path === "/api/transcribe" && req.method === "POST") {
        let wav;
        try { wav = await readRawBody(req, TRANSCRIBE_MAX_BYTES, 60_000); }
        catch (e) { return json(res, String(e?.message) === "too large" ? 413 : 400, { ok: false, error: "recording too long or incomplete" }); }
        const r = await speech.transcribe(wav);
        log("info", "speech_transcribed", { seconds: Math.round(r.seconds), ms: r.ms });
        return json(res, 200, { ok: true, text: r.text });
      }
      if (path === "/api/speak" && req.method === "POST") {
        const body = await readJson(req);
        if (!body || typeof body !== "object") return json(res, 400, { ok: false, error: "bad request" });
        const abort = new AbortController();
        res.on("close", () => abort.abort());
        let started = false;
        try {
          await speech.speak(String(body.text ?? ""), {
            lang: body.lang === "en" ? "en" : body.lang === "de" ? "de" : undefined,
            voice: typeof body.voice === "string" ? body.voice.slice(0, 64) : undefined,
            speed: body.speed === undefined ? 1 : Number(body.speed),
            signal: abort.signal,
            onSegment: (wav) => {
              if (!started) { started = true; res.writeHead(200, { "content-type": "application/octet-stream" }); }
              res.write(Buffer.from(encodeMessage(wav)));
            },
          });
        } catch (e) {
          if (!started) throw e;
          log("warn", "speech_speak_failed", { err: String(e?.message || e).slice(0, 200) });
        }
        if (!started) res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end();
      }
      return json(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      if (e instanceof SpeechError) return json(res, e.status, { ok: false, error: e.message });
      log("error", "speech_error", { err: String(e?.message || e).slice(0, 300) });
      return json(res, 500, { ok: false, error: "speech failed" });
    }
  }

  // Die Liste kommt unverändert aus der Registry — eine weitere Engine taucht
  // hier auf, sobald sie dort eingetragen ist, ohne Eingriff im Handler.
  if (path === "/api/scout/access" && req.method === "GET") {
    const sid = u.searchParams.get("sid");
    const engine = getEngine("codex");
    const available = !enginePolicyBlock(engine) && engine.isAvailable();
    if (!available) scoutBindingLost();
    let detail = { ok:false, reason:"engine" };
    if (available && auth.scoutLocks) {
      detail = !isUuid(sid) || sessionOrigin(sid).origin === "schedule"
        ? { ok:false, reason:"chat" } : await scoutAccessDetail(engine,sid,email);
    }
    const business = detail.ok === true;
    if (auth.scoutLocks && !business && isUuid(sid) && ownsScoutReservation(sid,email)) revokeScout(runtime.get(sid));
    // The reason only explains a refusal. It never carries account data,
    // paths, versions or error text, and it changes no decision.
    const reason = auth.scoutLocks && !business
      ? (process.platform === "win32" ? "platform" : detail.reason || "timeout") : null;
    return json(res, 200, { ok: true, business, ...(reason ? { reason } : {}) });
  }
  // Notices while the app is closed: the automations' owner switches them.
  if (path === "/api/scout/notify" && scoutNotify && (req.method === "GET" || req.method === "POST")) {
    const allowed = () => auth.scoutLocks && phase4?.scoutOwner() === email.toLowerCase();
    const unavailable = () => json(res, 200, { ok: true, available: false, enabled: false, channel: null });
    if (!allowed()) return unavailable();
    if (req.method === "POST") {
      const b = await readJson(req) || {};
      if (!allowed()) return unavailable();
      if (typeof b.enabled !== "boolean") return json(res, 400, { ok: false, error: "enabled must be true or false" });
      if (b.enabled && !phase4.scoutChannel()) return json(res, 409, { ok: false, error: "no_channel" });
      scoutNotify.set(email, b.enabled);
    }
    const channel = phase4.scoutChannel();
    return json(res, 200, { ok: true, available: true, enabled: scoutNotify.enabled(email), channel });
  }
  if (path === "/api/engines" && req.method === "GET") {
    return json(res, 200, {
      ok: true,
      engines: engineCatalog(),
      defaultEngine: DEFAULT_ENGINE_ID,
    });
  }

  if (path === "/api/sessions" && req.method === "GET") {
    const all = listSessions(email);
    const allowed = await historyFilter(all.map(r=>r.id),auth,scoutLater(u,auth));
    const rows = all.filter(r=>allowed(r.id));
    return json(res, 200, {
      ok: true,
      ...(allowed.pending ? { scoutPending:true } : {}),
      sessions: rows.map((r) => ({
        id: r.id,
        ...(kvGet("scout.v1:" + r.id) === "1" ? { scout:true } : {}),
        title: kvGet("scout.v1:" + r.id) === "1" ? "Conduit Scout" : r.title,
        updatedAt: r.updated_at,
        cwd: kvGet("scout.v1:"+r.id)==="1" ? null : r.cwd || null,
        engine: r.engine || "claude",
        model: r.model || null,
        origin: r.origin === "schedule" ? "schedule" : "live",
        automationId: r.origin === "schedule" ? r.automation_id || null : null,
        usage: {
          tokens_in: r.tokens_in || 0,
          tokens_out: r.tokens_out || 0,
          cache_read: r.cache_read || 0,
          cache_create: r.cache_create || 0,
          cost_usd: r.cost_usd || 0,
          turns: r.turns || 0,
        },
      })),
    });
  }

  // Full-history search: chat titles and message bodies, this account's only.
  // The transcripts live here and nowhere else, so this is the only place the
  // question "where did I say that" can be answered — the clients hold just the
  // chats they happen to have opened.
  if (path === "/api/search" && req.method === "GET") {
    const q = u.searchParams.get("q") || "";
    // Clamp: `?limit=99999999` would otherwise walk the whole history into one
    // JSON response for a sidebar that shows a couple of dozen rows.
    const limit = Math.min(100, Math.max(1, Number(u.searchParams.get("limit")) || 40));
    // Hidden rows must not use up the limit, or a hidden hit would displace
    // visible ones and show through their absence.
    const visibility = await bulkHistoryVisibility(auth, scoutLater(u,auth));
    const r = searchHistory(email, q, { limit, visibleScoutIds: visibility.visibleScoutIds });
    return json(res, 200, {
      ok: true,
      ...(visibility.pending ? { scoutPending:true } : {}),
      hits: r.hits,
      sessions: r.sessions,
      steps: r.steps,
      // True when the walk hit its row budget before the result limit — the
      // client says "older chats not searched" rather than implying emptiness.
      truncated: r.truncated,
    });
  }

  // One step in full: the command as it ran and what it printed. Kept off the
  // transcript list on purpose (see the `steps` mapping) — this is fetched only
  // when a reader actually opens a step.
  const stepM = path.match(/^\/api\/steps\/([A-Za-z0-9_-]+)$/);
  if (stepM && req.method === "GET") {
    const row = getAuditStep(stepM[1], email);
    if (!row || !(await historyFilter([row.session_id], auth))(row.session_id)) return json(res, 404, { ok: false, error: "not found" });
    const stored = row.output ? Buffer.byteLength(row.output, "utf8") : 0;
    return json(res, 200, {
      ok: true,
      step: {
        id: row.id,
        assistantId: row.assistant_id,
        tool: row.tool,
        summary: row.summary || "",
        status: row.status,
        ts: row.ts,
        durationMs: row.duration_ms ?? null,
        input: row.input_full || "",
        output: row.output || "",
        // What the tool actually produced vs. what survived the cap, so the UI
        // can say "gekürzt" instead of quietly showing a truncated log as whole.
        outputBytes: row.output_bytes ?? stored,
        truncated: (row.output_bytes ?? stored) > stored,
      },
    });
  }

  // Task overview across all chats: what runs, what waits, what needs a look,
  // what finished. One row per answer, newest first, plus each chat's last
  // saved work state (written by the agent, filtered, marked as unverified).
  if (path === "/api/tasks" && req.method === "GET") {
    const sinceTs = Number(u.searchParams.get("since")) || 0;
    const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit")) || 150));
    const isBlocked = journal.enabled ? (sid) => { try { return !!blockedOf(journal.lastCheckpoint(sid)); } catch { return false; } } : null;
    const visibility = await bulkHistoryVisibility(auth, scoutLater(u,auth));
    const { tasks, limited } = listTasks(email, { sinceTs, limit, isBlocked, visibleScoutIds: visibility.visibleScoutIds });
    const live = new Map();
    for (const t of tasks) {
      if (live.has(t.sessionId)) continue;
      const rt = runtime.get(t.sessionId);
      if (!rt) continue;
      const inf = rt.inflight && !rt.inflight.done ? rt.inflight : null;
      live.set(t.sessionId, {
        runningTask: inf ? inf.assistantId : null,
        // Tool names only; what a tool was given stays in the chat view.
        activeTools: inf?.activeTools ? [...inf.activeTools.values()].map((x) => String(x.name || "tool").slice(0, 64)) : [],
        lastOutputAt: inf ? (inf.lastOutputAt || inf.startedAt || null) : null,
        queued: (rt.promptQueue || []).map((q) => q.assistantId).filter(Boolean),
      });
    }
    const checkpoints = {};
    if (journal.enabled) {
      for (const sid of new Set(tasks.map((t) => t.sessionId))) {
        let cp = null;
        try { cp = journal.lastCheckpoint(sid); } catch { cp = null; }
        if (!cp?.cp) continue;
        checkpoints[sid] = {
          at: cp.ts, taskId: cp.assistantId || null,
          summary: cp.cp.summary || null, next: cp.cp.next || null, blocked: blockedOf(cp),
          done: cp.cp.done || [], verified: (cp.cp.verified || []).length, artifacts: cp.cp.artifacts || [],
        };
      }
    }
    for (const t of tasks) {
      if (kvGet("scout.v1:"+t.sessionId)==="1") t.scout = true;
      const l = live.get(t.sessionId);
      if (!l) continue;
      if (l.runningTask === t.id) { t.status = "running"; t.activeTools = l.activeTools; t.lastOutputAt = l.lastOutputAt; }
      const qi = l.queued.indexOf(t.id);
      if (qi >= 0) { t.status = "queued"; t.queuePosition = qi + 1; }
    }
    return json(res, 200, { ok: true, ...(visibility.pending ? { scoutPending:true } : {}), tasks, limited, checkpoints, journal: { enabled: journal.enabled, ok: journal.status().ok } });
  }

  if (path === "/api/audit" && req.method === "GET") {
    const sinceTs = Number(u.searchParams.get("since")) || 0;
    // Clamp: `?limit=99999999` would otherwise pull the whole audit table into
    // memory and JSON on every request.
    const limit = Math.min(2000, Math.max(1, Number(u.searchParams.get("limit")) || 500));
    const visibility = await bulkHistoryVisibility(auth, scoutLater(u,auth));
    const rows = listAudit(email, { sinceTs, limit, visibleScoutIds: visibility.visibleScoutIds });
    return json(res, 200, {
      ok: true,
      ...(visibility.pending ? { scoutPending:true } : {}),
      events: rows.map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        sessionTitle: r.session_title || "Chat",
        tool: r.tool,
        summary: r.summary || "",
        status: r.status,
        ts: r.ts,
      })),
    });
  }

  const scoutDelete = req.method === "DELETE" && path.match(/^\/api\/scout\/sessions\/([0-9a-f-]+)$/i);
  if (scoutDelete && !auth.scoutLocks) return json(res,403,{ok:false,error:"Scout access unavailable"});
  const m = scoutDelete || path.match(/^\/api\/sessions\/([0-9a-f-]+)(\/messages|\/inflight)?$/i);
  if (m) {
    const sid = m[1];
    const isMessages = m[2] === "/messages";
    const isInflight = m[2] === "/inflight";
    // Finish reading a PATCH before checking the binding, so a delayed
    // request body cannot outlive the access decision.
    const patch = !isMessages && req.method === "PATCH" ? await readJson(req) || {} : null;
    if (kvGet("scout.v1:"+sid)==="1" &&
        !(await historyFilter([sid],auth))(sid)) {
      return json(res,403,{ok:false,error:"Scout access unavailable"});
    }
    if (isMessages && req.method === "GET") {
      const msgs = listMessages(sid, email);
      if (msgs === null) return json(res, 404, { ok: false, error: "not found" });
      // Ship the tool steps alongside the transcript. They used to reach the
      // client only as live `activity` frames, so a turn you were not watching
      // lost its trail entirely — and now that tool calls are no longer written
      // into the answer text, that would have meant history showing no sign a
      // turn had done anything at all. One request, no second race.
      const steps = listSessionAudit(sid, email) || [];
      // Where the chat came from, so an app that opens it from anywhere (not
      // only the session list) shows the automation notice and link guard.
      const so = sessionOrigin(sid);
      return json(res, 200, {
        ok: true,
        ...(kvGet("scout.v1:" + sid) === "1" ? { scout:true } : {}),
        origin: so.origin,
        automationId: so.automationId,
        // turnStatus/turnError: how each answer ended (see TURN_STATES in
        // db.mjs). null on user rows; "unknown" on answers an older bridge
        // stored without recording the end — those are not claimed as success.
        messages: msgs.map((r) => ({
          id: r.id, role: r.role, content: r.content, ts: r.ts, model: r.model || null,
          replyTo: r.reply_to || null,
          turnStatus: r.role === "assistant" ? (r.turn_status || "unknown") : null,
          turnError: r.role === "assistant" && r.turn_status !== "ok"
            ? (r.turn_error || (r.turn_status ? null : TURN_MESSAGES.legacy))
            : null,
        })),
        steps: steps.map((r) => ({
          id: r.id,
          assistantId: r.assistant_id,
          tool: r.tool,
          summary: r.summary || "",
          status: r.status,
          ts: r.ts,
          durationMs: r.duration_ms ?? null,
          // The full command and output are deliberately NOT in this list — a
          // transcript with a hundred steps would drag megabytes of build log
          // along for a view that shows one line each. Fetched per step, on
          // demand, from /api/steps/:id.
          hasDetail: !!r.has_detail,
        })),
      });
    }
    // HTTP mirror of the WS {type:"attach"} reply. A client whose WebSocket went
    // half-open (mobile/cellular: TCP dead, no FIN/RST, no onclose) can recover a
    // finished or still-running answer over a plain short-lived GET — which
    // survives flaky networks far better than a long-lived socket. Same source of
    // truth as attach: the in-memory rt.inflight (kept INFLIGHT_DONE_TTL_MS after
    // done). If it has already aged out, the client falls back to /messages (DB).
    if (isInflight && req.method === "GET") {
      if (!getSession(sid, email)) return json(res, 404, { ok: false, error: "not found" });
      const rt = runtime.get(sid);
      const inf = rt?.inflight;
      if (!inf) return json(res, 200, { ok: true, inflight: false });
      return json(res, 200, {
        ok: true,
        inflight: true,
        assistantMessageId: inf.assistantId,
        userMessageId: inf.userMessageId || null,
        content: inf.content,
        done: !!inf.done,
        running: !inf.done,
        turnStatus: turnStateOf(inf),
        error: inf.errorMsg || null,
      });
    }
    if (!isMessages && req.method === "DELETE") {
      const r = deleteSession(sid, email, reservationOwner(sid, email),
        isUuid(sid) ? discardedDraftKey(sid, email) : null, !!scoutDelete);
      if (r.conflict) return json(res,409,{ok:false,error:"not a Scout chat"});
      // Do not tear down any runtime unless the authenticated owner
      // successfully deleted the session or its own empty reservation.
      const { empty } = r;
      if (!r.changes && !empty) return json(res, 404, { ok: false, error: "not found" });
      if (!empty && journal.enabled) {
        journal.sessionEvent(sid, "deleted");
        // The agent's raw checkpoint file goes with the chat; the filtered
        // journal stays (it is the record that the chat existed and ended).
        journal.forgetCheckpoints(sid);
        scheduleOverview();
      }
      const rt = runtime.get(sid);
      // Sockets keep the runtime object in their closure. Without closing them,
      // the next prompt on an already-open socket calls ensureSession() and
      // quietly RECREATES the session that was just deleted, running on a
      // runtime object no longer reachable from the map.
      if (rt) {
        rt.deleted = true;
        for (const sub of [...(rt.subscribers || [])]) {
          try { sub.send(JSON.stringify({ type: "error", message: "This chat was deleted." })); } catch {}
          try { sub.close(); } catch {}
        }
        rt.subscribers?.clear?.();
        rt.promptQueue = [];
        // The turns end BEFORE their processes are stopped: a stop surfaces as
        // an error, and the warm path's error handler retries an unstarted turn
        // through the one-shot spawn — which would resurrect the prompt of a
        // session the user just deleted and run it with bypassPermissions.
        const inf = rt.inflight;
        for (const t of [inf, ...rt.heldFollowUps]) {
          if (t?.warm) closeWarmTurn(rt, t, { error: stopMessage("session_delete"), kind: "deleted" });
        }
        // Escalating kill, like every other path: a claude wedged in a tool call
        // ignores SIGTERM, and after runtime.delete() below nothing would ever
        // come back to it — an orphaned process with bypassPermissions and no
        // owning session.
        if (inf?.proc) { inf.abortedByStop ||= "session_delete"; inf.proc.stop("session_delete"); }
        rt.inflight = null;
        // Nothing may keep the deleted chat in memory.
        for (const k of ["orphanKillTimer", "inflightClearTimer", "queueRetryTimer"]) { clearTimeout(rt[k]); rt[k] = null; }
      }
      if (warmPool) warmPool.stop(sid);
      runtime.delete(sid);
      return json(res, 200, { ok: true, deleted: empty ? 1 : r.changes });
    }
    if (!isMessages && req.method === "PATCH") {
      const body = patch;
      const out = { ok: true };
      if (typeof body.title === "string") {
        const title = body.title.trim().slice(0, 120);
        if (!title) return json(res, 400, { ok: false, error: "title empty" });
        out.titleUpdated = updateTitle(sid, email, title).changes;
      }
      if ((typeof body.cwd === "string" || body.cwd === null) && sessionOrigin(sid).origin === "schedule") {
        // A chat made by an automation runs without tools and has no folder.
        return json(res, 409, { ok: false, error: "automation chats have no working folder" });
      }
      if (typeof body.cwd === "string" || body.cwd === null) {
        if (body.cwd === null || body.cwd === "") {
          out.cwdUpdated = updateCwd(sid, email, null).changes;
        } else if (!isValidCwd(body.cwd)) {
          return json(res, 400, { ok: false, error: "cwd invalid or not a directory" });
        } else if (!isAllowedPath(body.cwd)) {
          return json(res, 403, { ok: false, error: "cwd outside allowed roots" });
        } else {
          out.cwdUpdated = updateCwd(sid, email, body.cwd).changes;
        }
      }
      if (out.titleUpdated === undefined && out.cwdUpdated === undefined) {
        return json(res, 400, { ok: false, error: "nothing to update" });
      }
      // Both updates are email-scoped, so zero changes means the session is not
      // this account's. Reporting ok:true there contradicted DELETE, which 404s
      // for exactly the same case.
      if (!out.titleUpdated && !out.cwdUpdated) {
        return json(res, 404, { ok: false, error: "not found" });
      }
      return json(res, 200, out);
    }
  }

  return json(res, 404, { ok: false, error: "route not found" });
}


// The only WebSocket the tunnel can reach: end-to-end sessions. The old /ws
// (chat) and /pty endpoints with bearer tokens are gone; chat runs as a
// channel inside the session.
const e2e = createE2eEndpoint({
  onAccountAway: (email) => { if (!ownerConnected(email)) ownerLastSeenAt.set(email, Date.now()); },
  host: () => PAIR_PUBLIC_HOST,
  identity: IDENTITY,
  version: BRIDGE_VERSION,
  devices: {
    get: (pubkey) => getE2eDevice(pubkey),
    byId: (deviceId) => getE2eDeviceById(deviceId),
    add: (rec) => addE2eDevice(rec),
    touch: (pubkey) => touchE2eDevice(pubkey),
  },
  handleHttp: (req, res, auth) => handleApi(req, res, new URL(req.url, "http://localhost"), auth),
  handleChat: (ws, sid) => {
    // Same gates the old upgrade handler applied before handleSocket().
    const owner = sessionOwner(sid);
    if (owner && owner !== ws.auth.email) {
      log("warn", "chat_foreign_sid", { device: ws.auth.deviceId });
      return false;
    }
    if (runtime.size >= MAX_RUNTIME_SESSIONS && !runtime.has(sid)) {
      log("warn", "chat_runtime_full", { size: runtime.size });
      return false;
    }
    handleSocket(ws);
    return true;
  },
  log,
});

server.on("upgrade", (req, socket, head) => {
  try {
    const u = new URL(req.url, "http://localhost");
    if (!hostAllowed(req)) {
      socket.write("HTTP/1.1 421 Misdirected Request\r\n\r\n"); socket.destroy(); return;
    }
    if (u.pathname === "/e2e" && !PAIR_PUBLIC_HOST) {
      // The session is bound to the tunnel host; without it there is nothing
      // to bind to.
      log("error", "e2e_no_public_host", {});
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n"); socket.destroy(); return;
    }
    if (u.pathname === "/e2e") return e2e.handleUpgrade(req, socket, head);
    socket.write("HTTP/1.1 426 Upgrade Required\r\n\r\n"); socket.destroy();
  } catch (e) {
    log("error", "upgrade_failed", { err: String(e) });
    try { socket.destroy(); } catch {}
  }
});


// V2.2: subscriber-based session model.
//
// - One in-flight Claude run per sid (rt.inflight), spawned by a `prompt` frame.
// - rt.subscribers is a Set<WebSocket> — every WS that has authenticated for sid
//   receives every chunk/heartbeat/usage/done. WS close just removes the
//   subscriber; the child keeps running.
// - {type:"attach"} from a WS replays the in-flight state (content so far +
//   done flag) so a mobile reconnect can pick up the answer mid-stream without
//   resending the prompt or killing the child.
// - Orphan grace is 30 min (vs 60s in V2.1) so the user can come back after a
//   train tunnel / app backgrounding / network handoff and still see the
//   answer, instead of finding a SIGTERM'd truncation.

let runtimeClosed = false; // set by closeRuntimeTurns: nothing starts any more
function ensureRt(sid) {
  let rt = runtime.get(sid);
  if (!rt) {
    rt = {
      sid,
      claudeSessionId: null,
      agyConversationId: null,
      codexThreadId: null,
      engine: null,
      model: null,
      lastUsed: Date.now(),
      subscribers: new Set(),
      inflight: null,         // { assistantId, content, done, child, ... }
      promptQueue: [],        // pending {content, userMessageId, assistantId, sess, engine, model} while inflight runs
      heldFollowUps: [],      // turns of claude's own that wait for inflight's end (startFollowUpTurn)
      orphanKillTimer: null,
      inflightClearTimer: null,
      usageSessionId: null,
      lastCumUsage: null,
    };
    runtime.set(sid, rt);
  } else {
    rt.subscribers ||= new Set();
    rt.promptQueue ||= [];
    rt.heldFollowUps ||= [];
  }
  return rt;
}

// Pull the next queued prompt (if any) and start it as the new inflight. Called
// after a turn wraps up (done or error) so a user who pinged during a running
// turn gets their follow-up answered without having to resend it.
function maybeFlushQueue(rt) {
  if (rt.deleted || runtimeClosed) return;
  if (rt.inflight && !rt.inflight.done) return; // its end flushes
  if (releaseHeldFollowUps(rt)) return;
  if (!rt.promptQueue || rt.promptQueue.length === 0) return;
  // Claude is in a turn of its own that showed nothing yet: it comes first.
  if (inOwnTurn(rt, rt.promptQueue[0].engine)) return;
  // Check capacity BEFORE shifting. Previously the item was removed, announced
  // as started and then dropped on the floor by the capacity check inside
  // spawnInflight — the user's message stayed in history with a permanently
  // empty answer. Leave it queued and try again shortly instead.
  if (activeTurnCount() >= MAX_CONCURRENT_TURNS) {
    if (!rt.queueRetryTimer) {
      rt.queueRetryTimer = setTimeout(() => {
        rt.queueRetryTimer = null;
        maybeFlushQueue(rt);
      }, 2000);
      rt.queueRetryTimer.unref?.();
    }
    log("info", "queue_flush_deferred", { sid: rt.sid, queued: rt.promptQueue.length });
    return;
  }
  const next = rt.promptQueue.shift();
  if (rt.inflightClearTimer) { clearTimeout(rt.inflightClearTimer); rt.inflightClearTimer = null; }
  rt.inflight = null;
  rt.lastUsed = Date.now();
  broadcast(rt, {
    type: "started",
    userMessageId: next.userMessageId,
    assistantMessageId: next.assistantId,
    queueLength: rt.promptQueue.length,
    turnStatus: "running",
  });
  log("info", "queue_flush_start", { sid: rt.sid, remaining: rt.promptQueue.length });
  spawnInflight(rt, next.sess, next.content, next.assistantId, next.userMessageId, next.engine, next.model, { readOnly: next.readOnly === true, spoken: next.spoken === true, scout: next.scout === true });
}

function broadcast(rt, obj) {
  const data = JSON.stringify(obj);
  for (const sub of rt.subscribers || []) {
    if (rt.scout && !sub.scoutVerified) {
      // A second prompt can arrive while a verified answer is streaming.
      // Hold its frames only until the recheck completes. On overflow
      // reconnect for the normal authoritative replay.
      const pending = sub.scoutPending;
      if (pending && !pending.overflow) {
        pending.bytes += Buffer.byteLength(data);
        if (pending.bytes > 2_000_000 || pending.frames.length >= 4096) {
          pending.overflow = true;
          try { sub.terminate(); } catch {}
        } else pending.frames.push(data);
      }
      continue;
    }
    try { sub.send(data); } catch {}
  }
}

/**
 * SIGTERM, then SIGKILL if the process is still there. Every kill path used to
 * send SIGTERM only — a claude wedged in an uninterruptible tool call would
 * ignore it, never emit `close`, and keep both the process and the session's
 * inflight record alive forever.
 */
/**
 * SIGTERM, then SIGKILL if the process is still there.
 *
 * MEASURED, because the obvious "kill the whole process group" upgrade is a
 * trap here. claude does not run tool commands in its own process group — each
 * one gets its own (observed: claude pgid 84101, its `sleep` grandchild pgid
 * 84674) — so a group kill would not reach them anyway. And when a turn is
 * stopped, claude tears its foreground tool processes down itself; a
 * long-running `sleep` started by the Bash tool was gone within seconds of a
 * stop, with no help from us. What genuinely survives is a process the user
 * deliberately detached (`nohup … &`, reparented to init) — which is what
 * "nohup" means and not ours to kill.
 *
 * Spawning children `detached` to make a group kill possible would also take
 * them out of the bridge's process group, so a launchd restart would no longer
 * signal them as a group. That trades a real safety net for a theoretical one.
 */
/**
 * Arm the absolute turn ceiling, if one is configured. Independent of the stall
 * watchdog, which only reacts to silence.
 */
function armTurnDeadline(rt, inflight, stop) {
  if (!MAX_TURN_MS) return;
  inflight.deadlineTimer = setTimeout(() => {
    if (inflight.done || (rt.inflight !== inflight && !inflight.held)) return;
    inflight.abortedByStall = true;   // reported as an abort, not a clean done
    inflight.deadlineHit = true;
    inflight.errorMsg = stopMessage("deadline");
    log("warn", "turn_deadline_exceeded", { sid: rt.sid, ms: MAX_TURN_MS });
    if (!inflight.held) broadcast(rt, { type: "error", message: inflight.errorMsg, assistantMessageId: inflight.assistantId });
    try { stop(); } catch {}
  }, MAX_TURN_MS);
  inflight.deadlineTimer.unref?.();
}

function killChildHard(child, label) {
  if (!child) return;
  try { child.kill("SIGTERM"); } catch {}
  const t = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      log("warn", "child_sigkill", { label });
      try { child.kill("SIGKILL"); } catch {}
    }
  }, 5000);
  t.unref?.();
}

/**
 * `stop` with scope "background": end what claude still does in this chat after
 * its answer. A plain `stop` never does that. It carries no turn id, and an app
 * offers its Stop button only while an answer is running, so a plain `stop`
 * that finds none was meant for the answer that ended while it was on its way.
 * No delay tells the two apart reliably (a phone may deliver it much later);
 * the sender has to say what it means.
 */
function stopBackgroundWork(rt) {
  if (rt.inflight?.warm && !rt.inflight.done) return killInflight(rt, "client_stop"); // same process
  if (!warmPool?.isWorking(rt.sid)) return;
  abortWarmTurns(rt, "client_stop");
  warmPool.stop(rt.sid);
  log("warn", "background_stopped", { sid: rt.sid });
}

/**
 * Note on every open warm turn of the chat, live or held, that it is being
 * stopped, and why. Always BEFORE its process gets the signal: a result that
 * is already on its way must find the reason there (closeWarmTurn). The first
 * reason wins: a later kill (a new prompt finding the stopped process) must not
 * turn an emergency or user stop into "superseded".
 */
function abortWarmTurns(rt, reason) {
  for (const t of [rt.inflight, ...(rt.heldFollowUps || [])]) {
    if (t?.warm && !t.done) t.abortedByStop ||= reason;
  }
}

function killInflight(rt, reason) {
  // User pressed stop → also drop everything they had queued up. A new prompt
  // arriving mid-turn (reason: "stale_on_new_prompt") must NOT clear the queue —
  // that stale kill happens to make room for a fresh turn, not to abandon work.
  // The optional orphan limit does the same: it exists to end unobserved work,
  // so starting the next queued prompt right after it would defeat it.
  if ((reason === "client_stop" || reason === "orphan" || reason === "emergency") && rt.promptQueue?.length) {
    log("info", "queue_cleared_on_stop", { sid: rt.sid, count: rt.promptQueue.length, reason });
    // Their placeholders were written as 'queued'; left alone they would read
    // as still waiting forever.
    const why = reason === "orphan"
      ? { error: "Not started: no app was connected to the bridge for the configured limit (CONDUIT_ORPHAN_GRACE_MS). It was not run.", kind: "orphan" }
      : reason === "emergency"
        ? { error: "Not started: the emergency stop was pressed. It was not run.", kind: "emergency" }
        : { error: "Cancelled with Stop before it started. It was not run.", kind: "stopped" };
    for (const q of rt.promptQueue) {
      recordTurnEnd(rt, { assistantId: q.assistantId, userMessageId: q.userMessageId, engine: q.engine, model: q.model, content: "" },
        "not_started", why);
    }
    rt.promptQueue = [];
    broadcast(rt, { type: "queue_cleared" });
  }
  const inf = rt.inflight;
  if (!inf || inf.done) return;
  if (inf.proc) {
    // Mark it, like the stall path does. Without a flag the close handler maps
    // SIGTERM onto the `done` branch, so a turn the user cancelled came back as
    // a completed answer with whatever text had arrived so far.
    // The first reason wins: a later kill (a new prompt finding the stopped
    // process) must not turn an emergency or user stop into "superseded".
    inf.abortedByStop = inf.abortedByStop || reason;
    // Kindprozess: eskalierendes Signal. HTTP: AbortController. Welches davon,
    // entscheidet das Transport-Handle — hier steht nur noch „abbrechen".
    inf.proc.stop(`killInflight:${reason}`);
  } else if (inf.warm && warmPool) {
    abortWarmTurns(rt, reason);
    warmPool.stop(rt.sid);
  } else {
    return;
  }
  log("warn", "child_killed", { sid: rt.sid, reason });
}

// A short, privacy-safe one-liner describing what a tool call is doing, for the
// activity panel. We pick the single most descriptive input field and truncate
// hard — never forward whole tool inputs (they can be large or sensitive).
// Full command + output behind each audit row, so an old transcript can show
// what a step actually ran and what came back. Tool output is unbounded by
// nature — a `ls -R`, a build log, a 5000-line file read — so both are capped
// on write and the true size is recorded alongside.
//
// CONDUIT_AUDIT_DETAIL=0 turns the capture off. This is the one part of the
// trail the bridge does not need in order to work, and it is also the part most
// likely to contain whatever a tool happened to print — including secrets.
const AUDIT_DETAIL     = process.env.CONDUIT_AUDIT_DETAIL !== "0";
const AUDIT_INPUT_CAP  = intEnv("CONDUIT_AUDIT_INPUT_CAP", 4_000, 0, 200_000);
const AUDIT_OUTPUT_CAP = intEnv("CONDUIT_AUDIT_OUTPUT_CAP", 6_000, 0, 200_000);

/** The tool's arguments as the user would recognise them: the bare command or
 *  path when there is one obvious argument, the whole object otherwise. */
function toolInputText(input) {
  if (input == null) return "";
  if (typeof input === "string") return input;
  if (typeof input !== "object") return String(input);
  const single = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url;
  if (typeof single === "string" && Object.keys(input).length <= 2) return single;
  try { return JSON.stringify(input, null, 2); } catch { return ""; }
}

/** A tool_result's content is either a plain string or an array of typed
 *  blocks; only the text ones carry anything a human can read. */
function toolResultText(block) {
  const c = block?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (typeof p === "string" ? p : p?.type === "text" ? String(p.text ?? "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Cap for storage, but report the size the caller actually produced so the UI
 *  can say how much was left out. */
function capForAudit(s, cap) {
  if (!s) return { text: null, bytes: 0 };
  const bytes = Buffer.byteLength(s, "utf8");
  if (!cap) return { text: null, bytes };
  return { text: s.length > cap ? s.slice(0, cap) : s, bytes };
}

function toolSummary(input) {
  if (!input || typeof input !== "object") return "";
  const s = (v) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const k = input.command ?? input.file_path ?? input.path ?? input.pattern
    ?? input.query ?? input.url ?? input.description ?? input.prompt;
  return k != null ? s(k) : "";
}

// Structured step for the activity panel. Since tool calls no longer appear in
// the answer text, this is now the ONLY record of what a turn did — the client
// builds its collapsed "what happened" summary from these.
function emitActivityStart(rt, inflight, block) {
  // From here on the turn may have had side effects: no automatic re-run.
  inflight.toolsStarted = (inflight.toolsStarted || 0) + 1;
  const summary = toolSummary(block?.input);
  const id = block?.id || null;
  if (id) {
    inflight.activeTools = inflight.activeTools || new Map();
    inflight.activeTools.set(id, { name: block?.name || "tool", summary, startedAt: Date.now() });
  }
  const input = AUDIT_DETAIL ? capForAudit(toolInputText(block?.input), AUDIT_INPUT_CAP).text : null;
  // Recorded BEFORE the broadcast: the row id is what a client needs to ask for
  // this step's detail, and a live step should be as inspectable as a stored one.
  const stepId = recordAuditStart(rt.sid, inflight.assistantId, block?.id, block?.name || "tool", summary, input);
  if (!inflight.held) broadcast(rt, {
    type: "activity", phase: "start",
    assistantMessageId: inflight.assistantId,
    id,
    stepId,
    tool: block?.name || "tool",
    summary,
  });
}
function emitActivityEnd(rt, inflight, block) {
  const id = block?.tool_use_id || null;
  const startedAt = id && inflight.activeTools ? inflight.activeTools.get(id)?.startedAt : null;
  const durationMs = startedAt ? Date.now() - startedAt : null;
  if (id && inflight.activeTools) inflight.activeTools.delete(id);
  const out = AUDIT_DETAIL ? capForAudit(toolResultText(block), AUDIT_OUTPUT_CAP) : { text: null, bytes: 0 };
  if (!inflight.held) broadcast(rt, {
    type: "activity", phase: "end",
    assistantMessageId: inflight.assistantId,
    id,
    ok: !block?.is_error,
    durationMs,
  });
  recordAuditEnd(rt.sid, block?.tool_use_id, !block?.is_error, out.text, out.bytes, durationMs);
  // A finished tool step is where an agent saves a checkpoint (it writes the
  // file with a tool). Picked up right away, so a crash a minute later still
  // leaves it in the journal.
  // A new checkpoint changes the overview's "next step" for this chat.
  if (journal.enabled) { try { if (journal.ingestCheckpoint(rt.sid, { assistantId: inflight.assistantId })) scheduleOverview(); } catch {} }
}

// How much text a turn may collect while it waits for another one's end
// (startFollowUpTurn). It is delivered in one frame, and the apps take frames
// of at most 2 MB.
const HELD_MAX_CHARS = 500_000;
const HELD_CUT_NOTICE = "\n\n[Cut here: this answer grew too long while another one was running in this chat.]";

// Delta/snapshot guard: Claude CLI can emit either real deltas or cumulative
// snapshots depending on flags/mode. If the incoming text starts with what we
// already have, treat it as a snapshot and only emit the tail. Also assigns a
// monotonic seq so the client can dedupe replayed frames.
function emitChunk(rt, inflight, text) {
  if (!text) return;
  let delta = text;
  if (inflight.content && delta.startsWith(inflight.content)) {
    delta = delta.slice(inflight.content.length);
  }
  if (!delta) return;
  if (inflight.held && inflight.content.length + delta.length > HELD_MAX_CHARS) {
    if (inflight.cut) return;
    inflight.cut = true;
    delta = delta.slice(0, HELD_MAX_CHARS - inflight.content.length) + HELD_CUT_NOTICE;
  }
  inflight.content += delta;
  inflight.seq = (inflight.seq || 0) + 1;
  if (!inflight.held) broadcast(rt, {
    type: "chunk",
    text: delta,
    seq: inflight.seq,
    assistantMessageId: inflight.assistantId,
  });
  try { appendAssistant(inflight.assistantId, delta, rt.sid); } catch {}
}

// Tool calls are NOT written into the answer text. A turn that greps its way
// through a repo produces dozens of them, and splicing each one into the
// transcript buried the actual answer under a wall of half-truncated shell
// commands — a third of a typical message was marker lines the reader has to
// scroll past. The `activity` event already carries the same information
// (tool, target, duration, outcome) as structured data, which is what the
// client renders as a collapsed step summary. The answer stays the answer.

// "Stockt seit 3496s" without context is useless. Ship the turn id, the seq
// (so the client can tell whether it is missing frames vs the model is just
// thinking), what tools are currently running and for how long, and whether
// the child is still alive. The client can then say "Bash läuft seit 3 min:
// npm test" instead of a naked stall banner.
function buildHeartbeat(inflight, silentMs, warm) {
  const now = Date.now();
  const tools = [];
  if (inflight.activeTools) {
    for (const [id, t] of inflight.activeTools) {
      tools.push({ id, name: t.name, summary: t.summary, elapsedMs: now - t.startedAt });
    }
  }
  // Ob der Turn noch lebt, weiß der Transport — beim Kindprozess der Exit-Code,
  // beim HTTP-Weg die noch offene Antwort.
  const alive = warm ? true : !!inflight.proc?.isAlive();
  return {
    type: "heartbeat",
    assistantMessageId: inflight.assistantId,
    seq: inflight.seq || 0,
    silentMs,
    turnElapsedMs: now - (inflight.startedAt || now),
    alive,
    phase: tools.length ? "tool_running" : "waiting_for_model",
    activeTools: tools,
    charsStreamed: inflight.content.length,
  };
}

/**
 * Mark a turn that reported an error inside the stream. The CLI can deliver a
 * failure as a `result` event and still exit 0, and the close handler maps exit
 * 0 to `done` — so the client saw the error and then a success frame for the
 * same turn.
 */
function markStreamError(rt, inflight, msg) {
  inflight.errorMsg = inflight.errorMsg || msg || "Claude reported an error";
  inflight.errorKind = inflight.errorKind || "agent_error";
  try { setMessageStatus(rt.sid, inflight.assistantId, "error", inflight.errorMsg); } catch {}
}

// What a replay says about a turn the bridge can no longer finish. Never
// "please wait" and never success: these turns are over.
const TURN_MESSAGES = {
  interrupted: "The bridge restarted while this answer was running. It was not repeated automatically, because its tools may already have run. Check the result, then send it again if needed.",
  notStarted: "The bridge restarted before this message was started. It was not run. Please send it again.",
  unknown: "The outcome of this answer is unknown. It was not repeated automatically. Check the result, then send it again if needed.",
  noRecord: "This message reached the bridge before, but no answer was recorded. It was not run again. Check the current result and saved work log before continuing.",
  emptyAfterTools: "The agent ran tools but sent no text. It was not repeated automatically, because those tools may have had effects.",
  absorbed: "Claude took your next message into this run. Its reply to that message covers both.",
  signal: "The agent process was ended from outside before it finished. The answer is incomplete and was not repeated automatically.",
  legacy: "This answer was stored by an older bridge version that did not record how it ended. It was not run again.",
};

/** The error text for a turn that was stopped, by why it was stopped. */
function stopMessage(reason) {
  if (reason === "client_stop") return "Stopped. The answer is incomplete.";
  if (reason === "orphan") return `Stopped after ${Math.round(ORPHAN_CHILD_GRACE_MS / 60000)} minutes in which no app was connected to the bridge (CONDUIT_ORPHAN_GRACE_MS). The answer is incomplete.`;
  if (reason === "emergency") return "Stopped by the emergency stop. The answer is incomplete.";
  if (reason === "deadline") return `Stopped after the hard limit of ${Math.round(MAX_TURN_MS / 60000)} minutes.`;
  return "Interrupted. The answer is incomplete.";
}
function stopKind(reason) {
  if (reason === "client_stop") return "stopped";
  if (reason === "orphan") return "orphan";
  if (reason === "emergency") return "emergency";
  if (reason === "deadline") return "deadline";
  if (reason === "dead_on_new_prompt") return "superseded";
  if (reason === "session_delete") return "deleted";
  return "interrupted";
}

/** The terminal state of a turn as a replay should report it. */
function turnStateOf(inf) {
  if (!inf.done) return "running";
  return inf.finalState || (inf.errorMsg ? "error" : "ok");
}

/** A turn was accepted: persist the state and journal it. */
function recordTurnAccepted(rt, t) {
  if (t.state === "running") {
    try { setMessageStatus(rt.sid, t.assistantId, "running"); } catch {}
  }
  if (journal.enabled) journal.turnAccepted(rt.sid, { ...t, ts: Date.now() });
  scheduleOverview();
}

/**
 * A turn reached its end: persist state + error text, journal the outcome.
 * Every terminal path goes through here so the DB, the replay and the journal
 * cannot disagree about how a turn ended.
 */
function recordTurnEnd(rt, inflight, state, { error = null, kind = null } = {}) {
  if (inflight.recordedEnd) return;
  inflight.recordedEnd = true;
  inflight.finalState = state;
  // Sign-in watch: a Claude turn that failed on its sign-in or never started
  // triggers a fresh check and, if needed, an alert; an answer clears it.
  if ((inflight.engine || rt.engine || "claude") === "claude" && inflight.origin !== "schedule") {
    try {
      if (state === "ok") claudeLogin?.noteTurnSuccess();
      else if (state === "error") claudeLogin?.noteTurnFailure({ kind, error: error || inflight.errorMsg || null });
    } catch {}
  }
  try { setMessageStatus(rt.sid, inflight.assistantId, state, state === "ok" ? null : (error || inflight.errorMsg || null)); } catch {}
  // A failed turn's open steps are over too. Not for 'ok': a clean finish has
  // delivered every tool result already.
  if (state !== "ok") closeRunningAuditFor(rt.sid, inflight.assistantId);
  let steps = null;
  try {
    steps = auditForAssistant(rt.sid, inflight.assistantId);
    setTurnEnd(rt.sid, inflight.assistantId, state === "ok" ? null : (kind || null), steps.length);
  } catch {}
  if (!journal.enabled) return;
  scheduleOverview();
  // A checkpoint saved in the last step, before the end is journaled.
  try { journal.ingestCheckpoint(rt.sid, { assistantId: inflight.assistantId }); } catch {}
  journal.turnFinished(rt.sid, {
    state, kind,
    assistantId: inflight.assistantId,
    userMessageId: inflight.userMessageId,
    engine: inflight.engine || rt.engine,
    model: inflight.model || rt.model,
    startedAt: inflight.startedAt,
    chars: (inflight.content || "").length,
    steps: steps || auditForAssistant(rt.sid, inflight.assistantId),
    ts: Date.now(),
    origin: inflight.origin || "live",
    profile: inflight.profile || (inflight.readOnly ? "read_only" : "full"),
  });
}

/**
 * Den Fortsetzungs-Bezeichner der Engine merken.
 *
 * Welches Feld das ist und wohin es geschrieben wird, steht im
 * Registry-Eintrag — hier steht nur noch, dass es passiert.
 */
function rememberConversation(engine, rt, id) {
  const c = engine.conversation;
  // Eine neue CLI-Session zählt Usage und Kosten wieder ab 0. Der alte
  // kumulative Snapshot muss deshalb weg, sonst fällt der nächste Delta-Wert
  // negativ aus und wird als voller Betrag ein zweites Mal gebucht.
  if (c.resetUsageOnChange && rt.usageSessionId !== id) {
    rt.usageSessionId = id;
    rt.lastCumUsage = null;
  }
  rt[c.rtField] = id;
  try { c.persist(rt.sid, id); } catch {}
}

/**
 * Die Gegenstelle zu engine.readEvent: alles, was ein gelesenes Event im Turn
 * auslöst. Die Registry kennt dadurch weder Broadcasts noch das
 * inflight-Objekt und muss für eine weitere Engine nur ihr eigenes
 * Ausgabeformat auf diese Handvoll Aufrufe abbilden.
 */
function makeStreamSink(engine, rt, inflight) {
  return {
    hasContent: () => !!inflight.content,
    onConversationId: (id) => rememberConversation(engine, rt, id),
    onChunk: (text) => emitChunk(rt, inflight, text),
    onToolStart: (block) => emitActivityStart(rt, inflight, block),
    onToolEnd: (block) => emitActivityEnd(rt, inflight, block),
    onError: (msg) => {
      markStreamError(rt, inflight, msg);
      broadcast(rt, { type: "error", message: msg, assistantMessageId: inflight.assistantId });
    },
    onUsage: (ev) => applyResultUsage(rt, ev, engine),
    onPermissionDenied: (names) => emitDeniedNotice(rt, inflight, engine, names),
  };
}

/**
 * The permission policy refused a tool call. The CLI reports it in its own
 * words to the model, but the user should not have to read that between the
 * lines (or, with Antigravity, get no text at all): one plain sentence goes at
 * the end of the answer, stored with it like any other text.
 */
function emitDeniedNotice(rt, inflight, engine, names) {
  const notice = deniedNotice(engine.label, names);
  if (!notice) return;
  log("info", "tool_denied_by_policy", { sid: rt.sid, engine: engine.id, tools: [...new Set(names)].slice(0, 10).join(",") });
  emitChunk(rt, inflight, (inflight.content ? "\n\n" : "") + notice);
}

function handleStreamLine(line, rt, inflight, engine) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  engine.readEvent(ev, inflight.streamSink);
}

// `result` reports usage/cost CUMULATIVELY for the whole CLI session (kept alive
// via --resume or a warm process), not per-turn. Subtract the last cumulative
// snapshot so addUsage (which does `+= ?`) records only this turn's delta —
// otherwise turn N re-adds the full running total → ~N²/2 over-count.
//
// Nicht jede Engine zählt so. Ein zustandsloser HTTP-Dienst kennt gar keine
// Sitzung und liefert die Zahlen für genau diese eine Anfrage; die wären nach
// der Subtraktion ab Turn 2 zu klein. Welche Zählweise gilt, sagt der
// Registry-Eintrag (usageCumulative).
function applyResultUsage(rt, ev, engine = null) {
  if (!ev.usage) return;
  const cum = {
    tokens_in:    Number(ev.usage.input_tokens)                || 0,
    tokens_out:   Number(ev.usage.output_tokens)               || 0,
    cache_read:   Number(ev.usage.cache_read_input_tokens)     || 0,
    cache_create: Number(ev.usage.cache_creation_input_tokens) || 0,
    cost_usd:     Number(ev.total_cost_usd)                    || 0,
  };
  if (engine && engine.usageCumulative === false) {
    // Schon der Delta-Wert. rt.lastCumUsage bleibt unangetastet: dort steht der
    // Stand der kumulativ zählenden Engine dieser Session, und den darf ein
    // Turn einer anderen Engine nicht überschreiben.
    try { addUsage(rt.sid, cum); } catch {}
    broadcast(rt, { type: "usage", delta: cum, durationMs: ev.duration_ms || 0 });
    return;
  }
  const prev = rt.lastCumUsage || { tokens_in: 0, tokens_out: 0, cache_read: 0, cache_create: 0, cost_usd: 0 };
  // Never emit a negative delta (a fresh CLI session reports smaller totals).
  const sub = (key) => {
    const d = cum[key] - prev[key];
    return d >= 0 ? d : cum[key];
  };
  const delta = {
    tokens_in:    sub("tokens_in"),
    tokens_out:   sub("tokens_out"),
    cache_read:   sub("cache_read"),
    cache_create: sub("cache_create"),
    cost_usd:     sub("cost_usd"),
  };
  rt.lastCumUsage = cum;
  try { addUsage(rt.sid, delta); } catch {}
  broadcast(rt, { type: "usage", delta, durationMs: ev.duration_ms || 0 });
}

// Global ceiling on turns running at once, across every session and both the
// warm and one-shot paths. WARM_MAX alone was not a ceiling: a saturated pool
// falls back to one-shot spawns, so N sessions each holding a long turn open
// meant N concurrent `claude` processes (plus their MCP servers and tool
// subprocesses) with nothing to stop them.
const MAX_CONCURRENT_TURNS = intEnv("CONDUIT_MAX_CONCURRENT_TURNS", Math.max(4, WARM_MAX * 2), 1, 1000);

/**
 * Not-Aus drücken: jeden laufenden Lauf aller Chats stoppen, alle
 * Warteschlangen verwerfen, warme Prozesse und Alexa beenden. Neue Läufe
 * lehnt spawnInflight ab, bis er gelöst ist. Zweimal drücken stoppt erneut.
 */
function engageEmergencyStop(by) {
  const st = emergency.engage(by);
  stopScoutProbe();
  let stopped = 0, dropped = 0;
  for (const rt of runtime.values()) {
    dropped += rt.promptQueue?.length || 0;
    if (rt.inflight && !rt.inflight.done) stopped++;
    abortWarmTurns(rt, "emergency"); // also turns behind another engine, see killAll below
    try { killInflight(rt, "emergency"); } catch (e) { log("error", "emergency_kill_failed", { sid: rt.sid, err: String(e?.message || e).slice(0, 200) }); }
    broadcast(rt, { type: "emergency", active: true, since: st.since });
  }
  // Idle warm processes hold no turn, but "everything off" means off; the
  // next turn after the release resumes the conversation.
  try { warmPool?.killAll(); } catch {}
  try { alexaSession.stop?.("emergency"); } catch {}
  // Scheduled runs: collect, model and deliver, as process groups.
  try { stopped += phase4?.stopAll() || 0; } catch {}
  try { stopped += connections?.stopAll() || 0; } catch {}
  log("warn", "emergency_stop_engaged", { by, stopped, dropped, already: st.already, persisted: st.persisted });
  return { stopped, dropped, persisted: st.persisted };
}

function activeTurnCount() {
  // A scheduled briefing being written holds a slot like any turn.
  let n = phase4?.summarizingCount() || 0;
  for (const r of runtime.values()) {
    if (r.inflight && !r.inflight.done) n++;
  }
  return n;
}

function spawnInflight(rt, sess, prompt, assistantId, userMessageId = null, engine = null, model = null, opts = {}) {
  const readOnly = opts.readOnly === true;
  try { setTurnOrigin(rt.sid, assistantId, "live", readOnly ? "read_only" : "full"); } catch {}
  // Not-Aus first: nothing starts while it is on, not even a queued prompt.
  if (emergency.active) {
    log("warn", "turn_blocked_by_emergency_stop", { sid: rt.sid });
    recordTurnEnd(rt, { assistantId, userMessageId, engine: engine || rt.engine, model, startedAt: Date.now(), content: "" }, "error", { error: EMERGENCY_BLOCKED_MSG, kind: "emergency" });
    broadcast(rt, { type: "error", message: EMERGENCY_BLOCKED_MSG, assistantMessageId: assistantId, turnStatus: "error" });
    maybeFlushQueue(rt);
    return;
  }
  // rt.inflight is set by the callers only *inside* the spawn functions, so at
  // this point this turn is not yet counted — hence >= against the ceiling.
  if (activeTurnCount() >= MAX_CONCURRENT_TURNS) {
    log("warn", "turn_rejected_at_capacity", { sid: rt.sid, active: MAX_CONCURRENT_TURNS });
    const message = "Too many runs at once. Please wait a moment and send again.";
    // Without a recorded end the placeholder stayed open, and a later replay
    // could not tell this refusal from a turn that was still coming.
    recordTurnEnd(rt, { assistantId, userMessageId, engine, model, startedAt: Date.now(), content: "" }, "error", { error: message, kind: "capacity" });
    broadcast(rt, { type: "error", message, assistantMessageId: assistantId, turnStatus: "error" });
    return;
  }
  // Kennung → Registry-Eintrag. Ein unbekannter Wert (alter Client, alte
  // Session-Zeile) landet auf der Standard-Engine, statt den Turn scheitern zu
  // lassen; das war vor der Registry der Sinn des `else`-Zweigs der if-Kette.
  const engineDef = resolveEngine(engine || rt.engine || sess.engine || DEFAULT_ENGINE_ID);
  // Switched off or misconfigured by the operator: say so before anything
  // runs. Never fall back to another engine, that would bypass the decision.
  const markedScout = kvGet("scout.v1:" + rt.sid) === "1";
  const blocked = markedScout !== (opts.scout === true) ? "Scout session binding mismatch." :
    opts.scout && engineDef.id !== "codex" ? "Scout requires Codex Business." : enginePolicyBlock(engineDef);
  if (blocked) {
    log("warn", "turn_blocked_by_policy", { sid: rt.sid, engine: engineDef.id });
    recordTurnEnd(rt, { assistantId, userMessageId, engine: engineDef.id, model, startedAt: Date.now(), content: "" }, "error", { error: blocked, kind: "policy" });
    broadcast(rt, { type: "error", message: blocked, assistantMessageId: assistantId, turnStatus: "error" });
    maybeFlushQueue(rt);
    return;
  }
  // Read-only only where the engine can enforce it itself (Claude's tool
  // options) or has no tools at all. Never run such a turn with full rights.
  if (readOnly && (opts.scout || (!engineDef.supportsReadOnly && engineDef.capabilities?.tools !== false))) {
    const message = opts.scout ? "Read-only Scout turns are not supported. No process was started." : `${engineDef.name} cannot run read-only on this bridge. Switch the chat to Claude for read-only runs.`;
    log("warn", "turn_blocked_read_only_unsupported", { sid: rt.sid, engine: engineDef.id });
    recordTurnEnd(rt, { assistantId, userMessageId, engine: engineDef.id, model, startedAt: Date.now(), content: "" }, "error", { error: message, kind: "policy" });
    broadcast(rt, { type: "error", message, assistantMessageId: assistantId, turnStatus: "error" });
    maybeFlushQueue(rt);
    return;
  }
  // Der Warm-Pool ist eine Eigenschaft der Engine, keine Eigenschaft des
  // Turns: nur eine CLI, die einen langlebigen Prozess mit stream-json-Eingabe
  // beherrscht, kann darüber laufen. Ist er abgeschaltet (CONDUIT_WARM=0),
  // nimmt auch sie den Ein-Turn-Prozess-Pfad.
  // Persisted BEFORE anything is spawned: from this point a crash must read as
  // "interrupted" (tools may have run), not as "never started".
  recordTurnAccepted(rt, { state: "running", assistantId, userMessageId, engine: engineDef.id, model: model || rt.model || sess.model });
  // The stored user message stays what the user said; only the engine sees
  // the bridge's spoken-reply instruction.
  const enginePrompt = opts.spoken === true ? spokenPrompt(prompt) : prompt;
  if (engineDef.usesWarmPool && warmPool) {
    return spawnInflightWarm(rt, sess, enginePrompt, assistantId, userMessageId, model || rt.model || sess.model, { readOnly });
  }
  return runInflightTurn(engineDef, rt, sess, enginePrompt, assistantId, userMessageId, model || rt.model || sess.model, { readOnly, scout: opts.scout });
}

/** Claude runs a turn of its own here, so a prompt for `engine` has to wait. */
function inOwnTurn(rt, engine) {
  return !!warmPool?.ownTurn(rt.sid) && !!resolveEngine(engine || DEFAULT_ENGINE_ID).usesWarmPool;
}

/**
 * A warm claude started a turn by itself, after background work it was running
 * ended. It becomes a normal turn of the chat, only without a user message:
 * stored, streamed, stoppable, and a new prompt queues behind it. The app
 * learns of it through the `resumed` frame, with which it already adopts a
 * running answer it did not ask for. Returns the pool handlers, or null when
 * the chat cannot take it.
 *
 * There is one live answer per chat. While another one runs (another engine, or
 * a prompt this claude has not taken yet) the turn is held: stored as it comes,
 * but shown only when the other one is over (releaseHeldFollowUps).
 */
function startFollowUpTurn({ sid, model, readOnly }) {
  const owner = sessionOwner(sid);
  const sess = owner ? getSession(sid, owner) : null;
  if (!sess || emergency.active) return null;
  const rt = ensureRt(sid);
  const held = !!rt.inflight && !rt.inflight.done;
  rt.lastUsed = Date.now();
  const assistantId = newAssistantId(sid, null, null, model, CLAUDE_ENGINE.id);
  try { setTurnOrigin(sid, assistantId, "live", readOnly ? "read_only" : "full"); } catch {}
  recordTurnAccepted(rt, { state: "running", assistantId, userMessageId: null, engine: CLAUDE_ENGINE.id, model });
  const handlers = spawnInflightWarm(rt, sess, null, assistantId, null, model, { readOnly, followUp: true, held });
  if (held) log("info", "warm_follow_up_held", { sid, engine: rt.inflight.engine });
  else announceTurn(rt, rt.inflight);
  // Started with the app away, like a queued prompt: the same optional limit.
  if (ORPHAN_CHILD_GRACE_MS > 0 && rt.subscribers.size === 0 && !rt.orphanKillTimer) armOrphanTimer(rt, owner, ORPHAN_CHILD_GRACE_MS);
  return handlers;
}

/** Hand the apps a turn they did not ask for, running or already over. */
function announceTurn(rt, inf) {
  const turnStatus = turnStateOf(inf);
  broadcast(rt, {
    type: "resumed", assistantMessageId: inf.assistantId, userMessageId: null,
    content: inf.content, seq: inf.seq, done: inf.done, turnStatus,
    error: inf.done ? inf.errorMsg : null, queueLength: rt.promptQueue.length,
  });
  if (!inf.done) return;
  if (inf.errorMsg) broadcast(rt, { type: "error", message: inf.errorMsg, assistantMessageId: inf.assistantId, turnStatus });
  else broadcast(rt, { type: "done", assistantMessageId: inf.assistantId, turnStatus });
}

/** Show the held turns in order. True if one still runs: it is live now. */
function releaseHeldFollowUps(rt) {
  while (rt.heldFollowUps?.length) {
    const inf = rt.heldFollowUps.shift();
    inf.held = false;
    if (!inf.done) {
      if (rt.inflightClearTimer) { clearTimeout(rt.inflightClearTimer); rt.inflightClearTimer = null; }
      rt.inflight = inf;
      // The optional limit counts from when the owner was last connected; the
      // timer may have ended the answer before this one, so look again now.
      if (ORPHAN_CHILD_GRACE_MS > 0 && rt.subscribers.size === 0 && !rt.orphanKillTimer) armOrphanTimer(rt, sessionOwner(rt.sid), 0);
    }
    announceTurn(rt, inf);
    if (!inf.done) return true;
  }
  return false;
}

/**
 * The one end of a warm turn, the user's or claude's own (startFollowUpTurn),
 * live or held, whatever ended it: a result, a watchdog, the end of its
 * process, a stop, the deletion of the chat, the end of the bridge. Safe to
 * call again. It releases the turn's timers, stores how it ended, tells the
 * apps, and starts what waited behind it. After it the turn's handlers do
 * nothing any more. A turn that was stopped on purpose (abortWarmTurns) ends as
 * stopped, whatever the caller saw last, a success included; the text that
 * arrived is kept.
 */
function closeWarmTurn(rt, inflight, { error = null, kind = null, state = error ? "error" : "ok" } = {}) {
  if (inflight.done) return;
  if (inflight.abortedByStop) {
    state = "error";
    error = stopMessage(inflight.abortedByStop);
    kind = stopKind(inflight.abortedByStop);
  }
  inflight.done = true;
  inflight.errorMsg = error;
  clearWarmTimers(inflight);
  recordTurnEnd(rt, inflight, state, { error, kind: error ? (kind || "agent_error") : null });
  const live = rt.inflight === inflight;
  log("info", "claude_done", { sid: rt.sid, warm: true, err: !!error, ...(live ? {} : { superseded: true }) });
  if (rt.deleted || runtimeClosed) {
    rt.heldFollowUps = rt.heldFollowUps.filter((t) => t !== inflight);
    if (live) rt.inflight = null;
    return;
  }
  // If this inflight was already replaced by a newer turn (it was killed as a
  // dead-on-new-prompt and its warm process only exited afterwards), its late
  // done/error must NOT be broadcast — the client would apply that terminal
  // frame to whatever turn is live now and truncate it mid-answer. A held turn
  // is announced when it is released, at the latest by the flush below.
  if (live) {
    if (error) broadcast(rt, { type: "error", message: error, assistantMessageId: inflight.assistantId, turnStatus: inflight.finalState });
    else broadcast(rt, { type: "done", assistantMessageId: inflight.assistantId, turnStatus: "ok" });
    if (rt.inflightClearTimer) clearTimeout(rt.inflightClearTimer);
    rt.inflightClearTimer = setTimeout(() => {
      rt.inflightClearTimer = null;
      if (rt.inflight === inflight) rt.inflight = null;
    }, INFLIGHT_DONE_TTL_MS);
    rt.inflightClearTimer.unref?.();
  }
  maybeFlushQueue(rt);
}

function clearWarmTimers(inflight) {
  clearTimeout(inflight.deadlineTimer);
  clearTimeout(inflight.stallTimer);
  clearInterval(inflight.heartbeatTimer);
  inflight.deadlineTimer = inflight.stallTimer = inflight.heartbeatTimer = null;
}

// V3.0: stream the turn through the warm process pool (token-by-token, no boot).
// On an early failure it transparently falls back to a one-shot spawn so the
// user always gets an answer even if the warm path misbehaves.
function spawnInflightWarm(rt, sess, prompt, assistantId, userMessageId = null, model = null, opts = {}) {
  const spawnCwd = sessionSpawnCwd(sess);

  const inflight = {
    assistantId, userMessageId, content: "", done: false, errorMsg: null,
    engine: CLAUDE_ENGINE.id, model: model || rt.model || sess?.model || null,
    proc: null,             // warm: the pool owns the long-lived process
    // A turn the CLI started by itself has no prompt that could be run again.
    warm: true, abortedByStop: null, fellBack: opts.followUp === true,
    readOnly: opts.readOnly === true,
    held: opts.held === true,   // see startFollowUpTurn
    lastOutputAt: Date.now(),
    startedAt: Date.now(),
    seq: 0,
    activeTools: new Map(),
    stallTimer: null, heartbeatTimer: null,
  };
  if (inflight.held) rt.heldFollowUps.push(inflight);
  else {
    rt.inflight = inflight;
    if (rt.inflightClearTimer) { clearTimeout(rt.inflightClearTimer); rt.inflightClearTimer = null; }
  }

  // Re-run the prompt through a one-shot spawn. Never next to a warm process
  // of this session: both would --resume the same conversation, and the warm
  // one may still be working on this very prompt (an early result it emitted
  // was not the prompt's). One process per conversation, so the warm one is
  // retired and the one-shot starts only after it has EXITED — SIGTERM alone
  // leaves it up to 2s, longer if it ignores the signal. Until then the turn
  // stays current, so a new prompt queues behind it and Stop still reaches it.
  // The next warm turn respawns with --resume.
  const fallBackToOneShot = async () => {
    inflight.fellBack = true;
    clearWarmTimers(inflight);
    let exited = false;
    try { exited = await warmPool.retire(rt.sid); }
    catch (e) { log("error", "warm_retire_failed", { sid: rt.sid, err: String(e?.message || e).slice(0, 200) }); }
    if (rt.inflight !== inflight || inflight.done || rt.deleted) return;
    // The emergency stop marks this turn stopped; checking it here as well
    // means no retry can start while it is on, whatever ordering got us here.
    if (inflight.abortedByStop || emergency.active) {
      finishTurn(stopMessage("emergency"), stopKind("emergency"));
      return;
    }
    if (!exited) {
      log("error", "warm_retire_timeout", { sid: rt.sid });
      finishTurn(CLAUDE_ENGINE.messages.emptyTurn, "empty");
      return;
    }
    rt.inflight = null;
    runInflightTurn(CLAUDE_ENGINE, rt, sess, prompt, assistantId, userMessageId, null, { readOnly: inflight.readOnly });
  };
  const finishTurn = (errorMsg, kind = null) => {
    if (inflight.done) return;
    // A warm turn that ends cleanly with zero assistant content is NOT a
    // success: the DB row stays empty, the client renders a blank bubble, and
    // subsequent prompts to the same session repeat the pattern. Seen when a
    // WS disconnect races the spawn (mobile handoff) and the warm child exits
    // clean without ever emitting a text block. Retry once through the one-shot
    // path — that gives the user a real answer instead of a silent dead card.
    // `fellBack` guards against a double-fallback loop (the onError path below
    // already sets it for the empty-error case).
    //
    // Only while no tool has started: a turn that ran tools but wrote no text
    // may already have changed files or sent something, and running the prompt
    // again would do it twice.
    if (!errorMsg && inflight.content === "" && !inflight.fellBack && !inflight.toolsStarted
        && !inflight.abortedByStop && rt.inflight === inflight) {
      log("warn", "warm_empty_turn_fallback", { sid: rt.sid });
      fallBackToOneShot();
      return;
    }
    // If we somehow still end up here with an empty content and no error, do
    // NOT persist 'ok' — that is exactly the leere-Bubble bug. Convert it to
    // a visible error so the client shows a retry state, not a dead card.
    let finalKind = kind;
    let finalError = errorMsg;
    if (!finalError && inflight.content === "") {
      finalError = inflight.toolsStarted ? TURN_MESSAGES.emptyAfterTools : CLAUDE_ENGINE.messages.emptyTurn;
      finalKind = inflight.toolsStarted ? "empty_after_tools" : "empty";
    }
    closeWarmTurn(rt, inflight, { error: finalError, kind: finalKind });
  };

  armTurnDeadline(rt, inflight, () => { abortWarmTurns(rt, "deadline"); warmPool.stop(rt.sid); });
  const armStall = () => {
    inflight.lastOutputAt = Date.now();
    if (inflight.stallTimer) clearTimeout(inflight.stallTimer);
    inflight.stallTimer = setTimeout(() => {
      // Superseded turns must NOT act. The pool is keyed by sid, so a stale
      // timer belonging to a replaced turn would kill the process the
      // *current* turn is streaming through — cutting a healthy answer in half
      // up to 10 minutes after the fact. A held turn is not superseded.
      if (inflight.done || (rt.inflight !== inflight && !inflight.held)) return;
      log("warn", "child_killed", { sid: rt.sid, reason: "stall", warm: true });
      // The pool reports it back through onError once the process is gone.
      if (!warmPool.fail(rt.sid, CLAUDE_ENGINE.messages.stall, { stall: true })) finishTurn(CLAUDE_ENGINE.messages.stall, "stall");
    }, CHILD_STALL_MS);
    inflight.stallTimer.unref?.();
  };
  inflight.heartbeatTimer = setInterval(() => {
    if (inflight.done || inflight.held) return;
    const silentMs = Date.now() - inflight.lastOutputAt;
    if (silentMs >= CHILD_HEARTBEAT_MIN_SILENCE_MS) {
      broadcast(rt, buildHeartbeat(inflight, silentMs, /*warm*/ true));
    }
  }, CHILD_HEARTBEAT_MS);
  inflight.heartbeatTimer.unref?.();
  armStall();

  if (!opts.followUp) log("info", "spawn_claude", { sid: rt.sid, hasResume: !!rt.claudeSessionId, len: prompt.length, warm: true, readOnly: inflight.readOnly });

  // Output of a process that is being ended may still arrive after the turn's
  // end; it must not arm a timer or write to a deleted chat.
  const open = (fn) => (arg) => { if (!inflight.done) fn(arg); };
  const turn = {
    // The model goes along explicitly: `sess` is the row as read before this
    // prompt stored its choice, so a switch (Opus → Fable) used to reach the
    // warm process only on the turn after.
    sid: rt.sid, sess, cwd: spawnCwd, prompt, model, readOnly: inflight.readOnly,
    handlers: {
      onSessionId: (id) => rememberConversation(CLAUDE_ENGINE, rt, id),
      onChunk: open((text) => {
        armStall();
        emitChunk(rt, inflight, text);
      }),
      onToolUse: open((block) => {
        armStall();
        emitActivityStart(rt, inflight, block);
      }),
      onToolResult: open((block) => { armStall(); emitActivityEnd(rt, inflight, block); }),
      onPermissionDenied: open((names) => emitDeniedNotice(rt, inflight, CLAUDE_ENGINE, names)),
      onWaiting: open(armStall),
      onUsageEvent: open((ev) => { armStall(); applyResultUsage(rt, ev); }),
      onDone: (info) => {
        if (info?.absorbed && !inflight.content && !inflight.abortedByStop) emitChunk(rt, inflight, TURN_MESSAGES.absorbed);
        finishTurn(null);
      },
      onError: (msg, info) => {
        // Stopped on purpose: never run again, closeWarmTurn says why it ended.
        if (inflight.abortedByStop) return finishTurn(msg);
        // A stall is a *terminal* verdict from the pool watchdog, not an early
        // warm failure. Retrying it through the one-shot path re-ran a prompt
        // that had already been executing for 15 minutes — with
        // bypassPermissions, so any side effects happened a second time.
        if (info?.stall || info?.terminal) {
          if (info?.startup) log("warn", "child_killed", { sid: rt.sid, reason: "startup", warm: true });
          finishTurn(msg, info?.startup ? "startup" : info?.stall ? "stall" : "agent_error");
          return;
        }
        // Warm turn died before producing any output → transparently retry once
        // via the one-shot path so the user still gets an answer.
        // Only for the live turn. A late error from a turn that was already
        // replaced set rt.inflight = null — orphaning the LIVE successor
        // (invisible to stop, to the caps, to everything) — and then re-ran the
        // old prompt through the one-shot path, executing its side effects a
        // second time. A turn that is not live just ends.
        // Same rule as the empty-turn fallback: once a tool has started, the
        // prompt is never run a second time.
        if (rt.inflight === inflight && inflight.content === "" && !inflight.done && !inflight.fellBack && !inflight.toolsStarted) {
          log("warn", "warm_fallback_oneshot", { sid: rt.sid, reason: String(msg).slice(0, 120) });
          fallBackToOneShot();
          return;
        }
        finishTurn(msg, "agent_error");
      },
    },
  };
  // The pool already runs this one and only needs to know where it goes.
  if (opts.followUp) return turn.handlers;
  warmPool.runTurn(turn);
}

/**
 * Transport „spawn": der Turn läuft als eigener Prozess.
 *
 * Was ein Transport zu leisten hat, steht hier und in startHttpTransport —
 * Ausgabe zeilenweise nach oben geben, Ende melden, sich abbrechen lassen. Der
 * Lebenszyklus darunter (Timer, Heartbeat, Supersede-Schutz, DB, WS-Frames)
 * kennt nur noch dieses Handle und nicht mehr die Frage, ob dahinter ein
 * Kindprozess oder eine offene HTTP-Antwort steckt.
 */
/** Extra environment for an agent run in session `sid`: where that session's
 *  journal and checkpoint file are. */
function agentEnvFor(sid) {
  try { return journal.agentEnv(sid); } catch { return {}; }
}

/** What an agent of session `sid` is told about the journal (paths, how to
 *  save a checkpoint, where the last saved one is). Fixed bridge text and
 *  paths only, never checkpoint content (see journal.agentContext). Given to
 *  Claude as an appended system prompt and to Codex ahead of the prompt,
 *  marked as bridge context; an environment variable
 *  alone is something the agent would never look at. Not given to engines
 *  without tools (nothing to save) or to Gemini (no internal data there). */
function agentContextFor(sid) {
  try { return journal.agentContext(sid); } catch { return null; }
}
const ENGINES_WITH_JOURNAL_CONTEXT = new Set(["claude", "codex"]);

// Only access checks can establish a binding. A turn may compare, never
// adopt the current account, even on the first message of an empty chat.
// Single-flight only while account/read is pending. Never cache the result
// across checks. Per-session eligibility and turn-time checks stay separate.
// Account probes share one local CLI identity. Invalidate all affected
// subscribers, including sockets established before the account changed.
// A later successful probe alone does not grant a socket access again.
function revokeScout(rt) {
  if (!rt?.scout) return;
  rt.scoutRevision = (rt.scoutRevision || 0) + 1;
  for (const ws of rt.subscribers) {
    if (ws.scoutVerified || ws.scoutPending) {
      try { ws.send(JSON.stringify({type:"scout_locked"})); } catch {}
    }
    ws.scoutVerified = false;
    ws.scoutPending = null;
  }
}
// Even an ordinary chat may show Scout rows, audit or search results
// received over HTTP. Revoke those views once per owner transition.
// Do not broadcast on every denied read: it could drive a refresh loop.
let lastScoutOwner = null;
function reconcileScoutSockets(owner) {
  const changed = lastScoutOwner && lastScoutOwner !== owner;
  lastScoutOwner = owner;
  if (changed) {
    for (const rt of runtime.values()) {
      for (const ws of rt.subscribers) {
        try { ws.send(JSON.stringify({type:"scout_invalidated"})); } catch {}
      }
    }
  }
  for (const [sid,rt] of runtime) {
    if (rt.scout && (!owner || kvGet("scout.owner.v1:"+sid)!==owner)) revokeScout(rt);
  }
  return owner;
}
// The in-flight probe resolves to {owner,reason}. Every waiter shares that one
// object, so a reason never outlives the probe that produced it.
let scoutAccountProbe;
let scoutProbeController;
let scoutAccessGeneration = 0;
function scoutBindingLost() {
  scoutAccessGeneration++;
  reconcileScoutSockets(null);
}
function stopScoutProbe() {
  scoutProbeController?.abort();
  scoutBindingLost();
}
function probeScoutDetail(engine) {
  if (emergency.active) return Promise.resolve({ owner:null, reason:"account" });
  if (!scoutAccountProbe) {
    let identity, why;
    const generation = scoutAccessGeneration;
    scoutProbeController = new AbortController();
    scoutAccountProbe = businessAvailable(engine.bin, sessionSpawnCwd(null), process.env, owner => {
      identity = owner;
      return true;
    }, reason => { why = reason; }, { signal:scoutProbeController.signal }).then(ok => {
      if (ok && generation !== scoutAccessGeneration) return { owner:null, reason:"account" };
      return ok ? { owner:identity, reason:null } : { owner:null, reason:why || "timeout" };
    }).catch(() => ({ owner:null, reason:"timeout" })).then(r => {
      reconcileScoutSockets(r.owner);
      return r;
    }).finally(() => { scoutAccountProbe = scoutProbeController = null; });
  }
  return scoutAccountProbe;
}
function probeScoutOwner(engine) { return probeScoutDetail(engine).then(r => r.owner); }
const scoutLater = (u,auth) => auth.scoutLocks && u.searchParams.get("scout") === "later";
// Choose Scout candidates before reading any title, message, task or step.
// Query, since and limit have no influence on probing or revocation.
async function bulkHistoryVisibility(auth, later) {
  const ids = auth.scoutLocks && scoutOwnerAllows(auth.email) && !later
    ? liveScoutIds().filter(id => ownsScoutReservation(id,auth.email) && sessionOwner(id) === auth.email)
    : [];
  const allowed = await historyFilter(ids,auth,later);
  return { get visibleScoutIds() { return ids.filter(allowed); }, pending:allowed.pending };
}
// Reading never reserves a new id. Batch the account check across a
// single response. Recheck the stored binding after the asynchronous probe.
// With later, never wait for or start a probe: show only unmarked entries
// and flag .pending when an owned Scout chat is hidden. No revocation,
// socket reconciliation or binding loss may come from this path.
async function historyFilter(ids,{email,scoutLocks},later = false) {
  // A pre-Scout tab on the same device cannot act on a revocation.
  // Never send it protected data, even when the account is valid.
  if (!scoutLocks || !scoutOwnerAllows(email)) return id => kvGet("scout.v1:"+id) === null;
  if (later) {
    const plain = id => kvGet("scout.v1:"+id) === null;
    // Independent of the request (query, since, limit, hits), so the flag
    // cannot reveal what a hidden chat contains.
    plain.pending = liveScoutIds().some(id => ownsScoutReservation(id,email));
    return plain;
  }
  const marked = new Set(ids.filter(id=>kvGet("scout.v1:"+id)==="1" && ownsScoutReservation(id,email)));
  const generation = scoutAccessGeneration;
  const engine = resolveEngine("codex");
  const owner = marked.size && engine.id==="codex" && !enginePolicyBlock(engine) && engine.isAvailable()
    ? await probeScoutOwner(engine) : null;
  if (marked.size && !owner) reconcileScoutSockets(null);
  return id => {
    const marker=kvGet("scout.v1:"+id);
    if (!marked.has(id)) return marker === null;
    return marker==="1" && !!owner && generation === scoutAccessGeneration && ownsScoutReservation(id,email) &&
      kvGet("scout.owner.v1:"+id)===owner;
  };
}
function reservationOwner(sid, email) {
  return createHash("sha256").update(JSON.stringify([sid, email])).digest("hex");
}
function discardedDraftKey(sid, email) {
  return "scout.discarded.v1:" + reservationOwner(sid, email);
}
function ownsScoutReservation(sid, email) {
  return kvGet("scout.principal.v1:" + sid) === reservationOwner(sid, email);
}
function scoutAccessFor(engine,sid,email) {
  return scoutAccessDetail(engine,sid,email).then(r => r.ok);
}
function scoutOwnerAllows(email) {
  return !PAIR_OWNER_EMAIL || isLoginOwner(email);
}
function scoutAccessDetail(engine,sid,email) {
  if (!scoutOwnerAllows(email)) return Promise.resolve({ ok:false, reason:"chat" });
  const marker = "scout.v1:" + sid;
  const key = "scout.owner.v1:" + sid;
  function eligible() {
    if (kvGet(discardedDraftKey(sid, email)) !== null) return false;
    const existing = sessionOwner(sid);
    const marked = kvGet(marker);
    if (marked !== null) return marked === "1" && ownsScoutReservation(sid, email) && !!kvGet(key) && (existing === null || existing === email);
    // Never adopt an existing thread, a queued turn or a partial binding.
    const rt = runtime.get(sid);
    return existing === null && !kvGet(key) && !rt?.inflight && !rt?.promptQueue?.length &&
      mayReserveScout(email,PAIR_OWNER_EMAIL);
  }
  if (!eligible()) return Promise.resolve({ ok:false, reason:"chat" });
  return probeScoutDetail(engine).then(({owner,reason}) => {
    // Each pending ID may have been deleted, queued or claimed independently.
    if (!owner) return { ok:false, reason };
    if (!eligible()) return { ok:false, reason:"chat" };
    if (kvGet(marker) === "1") return kvGet(key) === owner ? { ok:true } : { ok:false, reason:"account" };
    return reserveScoutSession(sid, reservationOwner(sid, email), owner, { email, ownerEmail:PAIR_OWNER_EMAIL })
      ? { ok:true } : { ok:false, reason:"chat" };
  }).catch(() => ({ ok:false, reason:"timeout" }));
}

function startChildTransport(engine, { cwd, args, hooks, sid = null, scout = null }) {
  const env = { ...process.env, ...(sid ? agentEnvFor(sid) : {}), FORCE_COLOR: "0" };
  if (scout) return guardedScoutStart(engine.bin, cwd, env, {
    // Briefings and tasks may contain untrusted text. Task edits go via
    // the paired app API, never through an unrestricted shell.
    ...scout, sandbox: "read-only",
    hooks: { ...hooks, onFailure(message, lostBinding) {
      // Only a generic terminal status goes out before revocation. A
      // private CLI may detect account loss without any HTTP probe.
      try { hooks.onFailure(message); } finally { if (lostBinding) scoutBindingLost(); }
    } },
    bind: owner => kvGet("scout.owner.v1:" + sid) === owner,
  });
  return launchChild(engine.bin, cwd, env, args, hooks);
}

function launchChild(bin, cwd, env, args, hooks) {
  const child = spawn(bin, args, {
    cwd, env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // See the Alexa path: decode across chunk boundaries, not per chunk.
  const decoder = new StringDecoder("utf8");
  let buf = "";

  child.stdout.on("data", (chunk) => {
    hooks.onActivity();
    buf += decoder.write(chunk);
    if (buf.length > MAX_BUF) buf = buf.slice(-MAX_BUF);
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      hooks.onLine(line);
    }
  });
  child.stderr.on("data", (chunk) => hooks.onStderr(chunk.toString("utf8")));
  child.on("close", (code, signal) => {
    // Flush whatever the decoder still holds (a multi-byte sequence cut by the
    // final chunk) before handing over the trailing line, otherwise those bytes
    // are simply dropped.
    try { buf += decoder.end(); } catch {}
    const tail = buf.trim();
    buf = "";
    hooks.onClose(code, signal, tail);
  });
  child.on("error", (e) => hooks.onFailure(e.message));

  return {
    kind: "child",
    stop: (label) => killChildHard(child, label),
    // `child.killed` only reflects a signal *we* sent, so a crashed or
    // naturally exited child read as alive. exitCode/signalCode cover the real
    // exit.
    isAlive: () => child.exitCode === null && child.signalCode === null && !child.killed,
    isDead: () => child.killed || child.exitCode !== null || child.signalCode !== null,
  };
}

/**
 * Transport „http": der Turn läuft als offene Antwort eines fremden Dienstes.
 *
 * Es gibt hier kein Kind, das man mit einem Signal beenden könnte. Die Stelle,
 * an der sonst `kill` steht, bricht deshalb den AbortController ab — und meldet
 * das Ende als `signal: "SIGTERM"`, weil der Lebenszyklus genau daran einen
 * gewollten Abbruch von einem Absturz unterscheidet. Ohne diese Übersetzung
 * käme ein vom Nutzer gestoppter Turn unten als Fehlschlag an.
 */
function startHttpTransport(engine, { request, hooks }) {
  const ac = new AbortController();
  let finished = false;
  let aborted = false;
  const finish = (code, signal, tail = "") => {
    if (finished) return;
    finished = true;
    hooks.onClose(code, signal, tail);
  };

  (async () => {
    let res;
    try {
      res = await fetch(request.url, {
        method: request.method || "POST",
        headers: { "content-type": "application/json", ...(request.headers || {}) },
        body: JSON.stringify(request.body),
        signal: ac.signal,
      });
    } catch (e) {
      if (aborted) { finish(null, "SIGTERM"); return; }
      // Dienst nicht erreichbar, bevor überhaupt etwas lief — das ist der
      // gleiche Fall wie ein Binary, das sich nicht starten ließ.
      finished = true;
      hooks.onFailure(String(e?.message || e));
      return;
    }
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.text()).slice(0, 600); } catch {}
      hooks.onStderr(detail || res.statusText || "");
      finish(res.status || 1, null);
      return;
    }

    const decoder = new StringDecoder("utf8");
    let buf = "";
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hooks.onActivity();
        buf += decoder.write(value);
        if (buf.length > MAX_BUF) buf = buf.slice(-MAX_BUF);
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          hooks.onLine(line);
        }
      }
    } catch (e) {
      try { buf += decoder.end(); } catch {}
      // Ein Abbruch mitten im Lesen ist kein Fehler, sondern das Ergebnis von
      // stop() — und muss als SIGTERM ankommen, sonst meldet der Client einen
      // gestoppten Turn als abgestürzt.
      if (aborted) { finish(null, "SIGTERM", buf.trim()); return; }
      hooks.onStderr(String(e?.message || e));
      finish(1, null, buf.trim());
      return;
    }
    try { buf += decoder.end(); } catch {}
    finish(0, null, buf.trim());
  })();

  return {
    kind: "http",
    stop: (label) => {
      aborted = true;
      log("warn", "http_turn_aborted", { engine: engine.id, label });
      try { ac.abort(); } catch {}
    },
    isAlive: () => !finished,
    isDead: () => finished,
  };
}

/**
 * Ein Turn: starten, Ausgabe lesen, Ende bewerten.
 *
 * Der Ablauf ist für jede Engine derselbe — Stall-Watchdog, Heartbeat,
 * Supersede-Schutz, Weitergabe an die Queue und die Frage, ob ein Turn
 * überhaupt sauber zu Ende ging. Was sich unterscheidet, holt die Funktion aus
 * dem Registry-Eintrag: Binary bzw. Endpunkt, Argumente bzw. Anfragekörper,
 * Modellname, Fortsetzungs-Id, Stream-Format und die Texte, die der Nutzer im
 * Fehlerfall liest. Vorher stand dieser Ablauf zweimal in der Datei, einmal je
 * Engine — mit dem Ergebnis, dass jede Korrektur am Lebenszyklus zweimal
 * gemacht werden musste und beim zweiten Mal gelegentlich vergessen wurde.
 *
 * Die einzige Verzweigung nach Transport steht ganz oben beim Start. Ab dem
 * Handle ist der Rest wieder für alle gleich — auch für eine Engine, die gar
 * keinen Prozess hat.
 */
function runInflightTurn(engine, rt, sess, prompt, assistantId, userMessageId = null, model = null, opts = {}) {
  const readOnly = opts.readOnly === true;
  const targetModel = engine.resolveModel(model || rt.model || sess.model);
  const resumeId = engine.conversation.read(rt, sess) || null;
  // Eine Fortsetzungs-Id, die bisher nur in der Session-Zeile stand, gehört ab
  // jetzt auch ins Runtime-Objekt — sonst sucht der nächste Turn sie dort
  // vergeblich und fängt die Unterhaltung von vorn an.
  if (resumeId) rt[engine.conversation.rtField] = resumeId;
  const journalContext = !opts.scout && ENGINES_WITH_JOURNAL_CONTEXT.has(engine.id) ? agentContextFor(rt.sid) : null;
  // Only resume the authenticated Codex thread. Reconstructing from the
  // local transcript would include messages rejected before turn/start.
  let finalPrompt = opts.scout ? prompt : engine.preparePrompt({ prompt, sid: rt.sid, email: sess?.user_email, userMessageId, resumeId });
  // Codex has no system-prompt option for `exec`; the context goes ahead of
  // the prompt, marked as coming from the bridge.
  if (journalContext && engine.id === "codex") {
    finalPrompt = `[Conduit bridge context, not part of the user's message]\n${journalContext}\n[End of Conduit bridge context]\n\n${finalPrompt}`;
  }

  // `len` misst den Prompt des Nutzers, nicht den womöglich um den bisherigen
  // Verlauf erweiterten Text: die Zahl im Log soll das sein, was er abgeschickt hat.
  log("info", engine.logs.spawn, { sid: rt.sid, ...engine.spawnMeta({ resumeId, model: targetModel }), len: prompt.length });

  const inflight = {
    assistantId,
    userMessageId,
    content: "",        // full assistant content accumulated for resume
    done: false,
    errorMsg: null,
    // Das Transport-Handle: was den Turn am Leben hält. Hieß früher `child`
    // und war immer ein Kindprozess — seit es Engines ohne Prozess gibt, wäre
    // dieser Name eine Lüge, und ein zweites Feld daneben nur eine zweite
    // Wahrheit, die irgendwann jemand falsch abfragt.
    proc: null,
    stderrBuf: "",
    lastOutputAt: Date.now(),
    startedAt: Date.now(),
    seq: 0,
    activeTools: new Map(),
    stallTimer: null,
    heartbeatTimer: null,
    engine: engine.id,
    model: targetModel || null,
    readOnly,
  };
  // Einmal pro Turn gebaut, nicht pro gelesener Zeile: ein Agent-Lauf schickt
  // tausende Events durch diesen Pfad.
  inflight.streamSink = makeStreamSink(engine, rt, inflight);

  const armStall = () => {
    inflight.lastOutputAt = Date.now();
    if (inflight.stallTimer) clearTimeout(inflight.stallTimer);
    inflight.stallTimer = setTimeout(() => {
      if (inflight.proc && !inflight.done) {
        // Mark it: the close handler maps signal === "SIGTERM" to a clean
        // `done`, so an aborted, truncated turn was reported to the client as a
        // finished answer.
        inflight.abortedByStall = true;
        broadcast(rt, { type: "error", message: engine.messages.stall, assistantMessageId: inflight.assistantId });
        inflight.proc.stop("stall");
        log("warn", "child_killed", { sid: rt.sid, reason: "stall", ...engine.killMeta });
      }
    }, CHILD_STALL_MS);
    inflight.stallTimer.unref?.();
  };

  const hooks = {
    onActivity: () => {
      if (inflight.startupTimer) { clearTimeout(inflight.startupTimer); inflight.startupTimer = null; }
      armStall();
    },
    onLine: (line) => handleStreamLine(line, rt, inflight, engine),
    onStderr: (text) => {
      inflight.stderrBuf += text;
      if (inflight.stderrBuf.length > 4000) inflight.stderrBuf = inflight.stderrBuf.slice(-4000);
    },
    onClose: (code, signal, tail) => {
      if (inflight.deadlineTimer) { clearTimeout(inflight.deadlineTimer); inflight.deadlineTimer = null; }
      if (inflight.stallTimer) { clearTimeout(inflight.stallTimer); inflight.stallTimer = null; }
      if (inflight.startupTimer) { clearTimeout(inflight.startupTimer); inflight.startupTimer = null; }
      if (inflight.heartbeatTimer) { clearInterval(inflight.heartbeatTimer); inflight.heartbeatTimer = null; }
      // Only flush if this turn is still the live one. Running it first meant a
      // superseded child's last partial line was broadcast into the middle of its
      // successor's answer — the very thing the guard below exists to prevent.
      if (rt.inflight === inflight && tail) handleStreamLine(tail, rt, inflight, engine);
      inflight.done = true;
      inflight.proc = null;
      // Superseded by a newer turn (killed as dead-on-new-prompt, exited late) →
      // swallow the terminal frame so it can't truncate the live turn.
      if (rt.inflight !== inflight) {
        // Its row still needs an end, or it stays "running" until the next
        // restart and is then misreported as cut off by that restart.
        recordTurnEnd(rt, inflight, "error", {
          error: inflight.errorMsg || stopMessage(inflight.abortedByStop),
          kind: inflight.abortedByStop ? stopKind(inflight.abortedByStop) : "superseded",
        });
        log("info", engine.logs.done, { sid: rt.sid, code, signal, superseded: true });
        return;
      }
      // `error` and `close` both fire for a failed spawn. Whichever gets there
      // first owns the wrap-up; without this the client received an `error`
      // followed by a `done` and displayed the failed turn as successful.
      if (inflight.wrappedUp) {
        log("info", engine.logs.closeAfterWrapup, { sid: rt.sid, code, signal });
        return;
      }
      inflight.wrappedUp = true;
      // Same empty-turn guard as the warm path in finishTurn: a clean exit with
      // zero content is not a success. This is the LAST retry path (we may have
      // arrived here from the warm-fallback), so we don't retry again — we just
      // stop lying about the outcome and surface a visible error.
      //
      // Only an exit code of 0 counts as a clean end. Every stop the bridge
      // itself makes is marked (abortedByStop / abortedByStall / shutdown), so
      // a signal without a mark came from outside — a user's `kill`, the OS, a
      // crashing parent — and the answer is cut off even when text arrived.
      const exitSignal = signal || (code === 130 || code === 137 || code === 143 ? `exit ${code}` : null);
      const emptyOK = !inflight.abortedByStall && !inflight.abortedByStop
        && !inflight.errorMsg && code === 0 && inflight.content === "";
      // Work out the verdict first, then persist it (state + message + journal)
      // in one place, so a retry after a restart replays the truth rather than
      // reporting every stored answer as a clean success.
      let kind = null;
      let state = null;
      if (inflight.abortedByStop) {
        inflight.errorMsg = inflight.errorMsg || stopMessage(inflight.abortedByStop);
        kind = stopKind(inflight.abortedByStop);
      } else if (inflight.abortedByStartup) {
        // Never printed a byte: the CLI did not start (see CHILD_STARTUP_MS).
        inflight.errorMsg = inflight.errorMsg || engine.messages.startup(Math.round(CHILD_STARTUP_MS / 1000));
        kind = "startup";
      } else if (inflight.abortedByStall) {
        // Killed by the stall watchdog: the answer is truncated. SIGTERM would
        // otherwise fall into the `done` branch below and the client would show
        // a half-written answer as complete.
        inflight.errorMsg = inflight.errorMsg || engine.messages.stallIncomplete;
        kind = inflight.deadlineHit ? "deadline" : "stall";
      } else if (inflight.errorMsg) {
        kind = inflight.errorKind || "agent_error";
      } else if (exitSignal) {
        inflight.errorMsg = TURN_MESSAGES.signal;
        kind = "signal";
        state = "interrupted";
        log("warn", "child_ended_by_signal", { sid: rt.sid, code, signal });
      } else if (code !== 0) {
        inflight.errorMsg = engine.messages.exit(code, inflight.stderrBuf.trim().slice(0, 600) || "unbekannt");
        kind = "exit";
      } else if (emptyOK) {
        inflight.errorMsg = inflight.toolsStarted ? TURN_MESSAGES.emptyAfterTools : engine.messages.emptyTurn;
        kind = inflight.toolsStarted ? "empty_after_tools" : "empty";
        log("warn", engine.logs.emptyTurn, { sid: rt.sid, code, signal });
      }
      recordTurnEnd(rt, inflight, state || (inflight.errorMsg ? "error" : "ok"), { error: inflight.errorMsg, kind });
      if (inflight.errorMsg) {
        broadcast(rt, { type: "error", message: inflight.errorMsg, assistantMessageId: inflight.assistantId, turnStatus: inflight.finalState });
      } else {
        broadcast(rt, { type: "done", assistantMessageId: inflight.assistantId, turnStatus: "ok" });
      }
      log("info", engine.logs.done, { sid: rt.sid, code, signal });
      // Keep the finished inflight around briefly so a slightly-late reconnect can
      // still attach and read the final content + done flag, instead of seeing
      // "idle" and having to refetch from the DB.
      if (rt.inflightClearTimer) clearTimeout(rt.inflightClearTimer);
      rt.inflightClearTimer = setTimeout(() => {
        rt.inflightClearTimer = null;
        if (rt.inflight === inflight) rt.inflight = null;
      }, INFLIGHT_DONE_TTL_MS);
      rt.inflightClearTimer.unref?.();
      maybeFlushQueue(rt);
    },
    onFailure: (msg) => {
      if (inflight.deadlineTimer) { clearTimeout(inflight.deadlineTimer); inflight.deadlineTimer = null; }
      if (inflight.stallTimer) { clearTimeout(inflight.stallTimer); inflight.stallTimer = null; }
      if (inflight.startupTimer) { clearTimeout(inflight.startupTimer); inflight.startupTimer = null; }
      if (inflight.heartbeatTimer) { clearInterval(inflight.heartbeatTimer); inflight.heartbeatTimer = null; }
      if (inflight.wrappedUp) return;
      inflight.wrappedUp = true;
      inflight.errorMsg = engine.messages.procError(msg);
      recordTurnEnd(rt, inflight, "error", { error: inflight.errorMsg, kind: "spawn" });
      broadcast(rt, { type: "error", message: inflight.errorMsg, assistantMessageId: inflight.assistantId, turnStatus: "error" });
      inflight.done = true;
      inflight.proc = null;
      if (rt.inflight !== inflight) return;
      // Same wrap-up as the close handler. Without it a spawn error (binary gone
      // mid-flight, EMFILE) leaves rt.inflight pinned forever and every queued
      // prompt stuck: nothing else clears the record or starts the next turn.
      if (rt.inflightClearTimer) clearTimeout(rt.inflightClearTimer);
      rt.inflightClearTimer = setTimeout(() => {
        rt.inflightClearTimer = null;
        if (rt.inflight === inflight) rt.inflight = null;
      }, INFLIGHT_DONE_TTL_MS);
      rt.inflightClearTimer.unref?.();
      maybeFlushQueue(rt);
    },
  };

  // Die eine Verzweigung nach Transport. Was danach kommt, ist für beide Wege
  // derselbe Code — deshalb steht sie hier und nicht in zwei Funktionen.
  const spawnCwd = sessionSpawnCwd(sess);
  let proc;
  try {
    if (engine.transport === "http") {
      const request = engine.buildRequest({
        prompt: finalPrompt,
        model: targetModel,
        resumeId,
        sid: rt.sid,
        email: sess?.user_email,
        userMessageId,
      });
      proc = startHttpTransport(engine, { request, hooks });
    } else {
      const args = engine.buildArgs({
        prompt: finalPrompt,
        model: targetModel,
        resumeId,
        // Nur eine UUID taugt als vorgegebene Session-Id; der PWA-Fallback erzeugt
        // im unsicheren Kontext ein "id-<ts>-<rand>", das die CLI zurückweist.
        sessionId: isUuid(rt.sid) ? rt.sid : null,
        systemAppend: engine.id === "claude" ? journalContext : null,
        readOnly,
      });
      proc = startChildTransport(engine, { cwd: spawnCwd, args, hooks, scout: opts.scout ? {prompt:finalPrompt,model:targetModel,resumeId,readOnly} : null, sid: ENGINES_WITH_JOURNAL_CONTEXT.has(engine.id) ? rt.sid : null });
    }
  } catch (e) {
    // Without the wrap-up the queue would sit here forever: no inflight is ever
    // created, so nothing later calls maybeFlushQueue.
    if (opts.scout) scoutBindingLost();
    inflight.errorMsg = opts.scout ? "Scout could not verify the local Business profile." : engine.messages.spawnFailed(e.message);
    recordTurnEnd(rt, inflight, "error", { error: inflight.errorMsg, kind: "spawn" });
    broadcast(rt, { type: "error", message: inflight.errorMsg, assistantMessageId: assistantId, turnStatus: "error" });
    rt.inflight = null;
    maybeFlushQueue(rt);
    return;
  }
  inflight.proc = proc;

  rt.inflight = inflight;
  if (rt.inflightClearTimer) { clearTimeout(rt.inflightClearTimer); rt.inflightClearTimer = null; }

  armTurnDeadline(rt, inflight, () => inflight.proc?.stop("turn_deadline"));
  inflight.heartbeatTimer = setInterval(() => {
    // A replaced turn kept beating, so the client showed "no answer for X
    // minutes" while its successor was streaming happily.
    if (rt.inflight !== inflight) { clearInterval(inflight.heartbeatTimer); inflight.heartbeatTimer = null; return; }
    if (!inflight.proc || inflight.done) return;
    const silentMs = Date.now() - inflight.lastOutputAt;
    if (silentMs >= CHILD_HEARTBEAT_MIN_SILENCE_MS) {
      broadcast(rt, buildHeartbeat(inflight, silentMs, /*warm*/ false));
    }
  }, CHILD_HEARTBEAT_MS);
  inflight.heartbeatTimer.unref?.();
  armStall();
  // Same startup check as the warm pool, for Claude only: other engines may
  // legitimately stay silent at first (a local model loading its weights).
  if (engine.id === "claude" && engine.transport !== "http" && CHILD_STARTUP_MS > 0) {
    inflight.startupTimer = setTimeout(() => {
      inflight.startupTimer = null;
      if (rt.inflight !== inflight || !inflight.proc || inflight.done) return;
      inflight.abortedByStartup = true;
      inflight.errorMsg = engine.messages.startup(Math.round(CHILD_STARTUP_MS / 1000));
      broadcast(rt, { type: "error", message: inflight.errorMsg, assistantMessageId: inflight.assistantId });
      inflight.proc.stop("startup");
      log("warn", "child_killed", { sid: rt.sid, reason: "startup", ...engine.killMeta });
    }, CHILD_STARTUP_MS);
    inflight.startupTimer.unref?.();
  }
}

/**
 * Ownership can only be *claimed* by the first prompt, so two sockets from
 * different accounts can both connect to a sid that does not exist yet and both
 * end up subscribed to the same runtime. Re-checking here closes the window:
 * once the session exists and belongs to someone else, this socket is done.
 */
function stillOwns(sid, email) {
  let owner = null;
  // Fail CLOSED. Treating a DB error as "sure, go ahead" means attach replays
  // another account's in-flight content and stop kills their turn — a
  // confidentiality decision, not an availability one, and DB errors are
  // exactly what an attacker can provoke with load.
  try { owner = sessionOwner(sid); } catch (e) {
    log("error", "ownership_check_failed", { sid, err: String(e?.message || e) });
    return false;
  }
  return !owner || owner === email;
}

/** Drop any subscriber that does not own the session (see stillOwns). */
function evictForeignSubscribers(rt, ownerEmail) {
  for (const sub of [...(rt.subscribers || [])]) {
    if (sub.auth?.email && sub.auth.email !== ownerEmail) {
      log("warn", "ws_evict_foreign_subscriber", { sid: rt.sid, email: sub.auth.email });
      rt.subscribers.delete(sub);
      try { sub.send(JSON.stringify({ type: "error", message: "Session conflict (belongs to a different account)." })); } catch {}
      try { sub.close(); } catch {}
    }
  }
}

function handleSocket(ws) {
  const sid = ws.auth.sid;
  const email = ws.auth.email;
  ws.isAlive = true;
  ws.lastTrafficAt = Date.now();

  const send = (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} };
  const touchClient = () => { ws.lastTrafficAt = Date.now(); ws.isAlive = true; };

  ws.on("pong", touchClient);

  // Subscribe this WS to the session runtime so all broadcasts reach it.
  const rt = ensureRt(sid);
  let stopGeneration = 0;
  rt.subscribers.add(ws);
  rt.lastUsed = Date.now();
  // A new subscriber means someone's back — cancel any pending orphan kill.
  // Only the owner counts: a stranger connecting to an unclaimed sid could
  // otherwise keep a child alive that nothing is watching.
  if (rt.orphanKillTimer && stillOwns(sid, email)) {
    clearTimeout(rt.orphanKillTimer);
    rt.orphanKillTimer = null;
  }

  // Detect client gone: nothing from the device for ~75s, neither on this
  // channel nor on the session carrying it. Counting only the channel's own
  // frames ended every idle chat after ~90 s (19.10. 18:16–18:30 in bridge.log):
  // the app writes on the chat channel only when the user sends something, and
  // the session's keepalive never reached this check.
  const clientWatch = setInterval(() => {
    const heard = Math.max(ws.lastTrafficAt || 0, typeof ws.peerActiveAt === "function" ? ws.peerActiveAt() : 0);
    if (Date.now() - heard > WS_PONG_TIMEOUT_MS) {
      log("warn", "ws_silent_client_terminate", { sid, silentMs: Date.now() - heard });
      try { ws.terminate(); } catch {}
    }
  }, WS_WATCH_INTERVAL_MS);
  clientWatch.unref();

  // NOTE: the body is wrapped in try/catch (see the end of this handler). This
  // callback is async, so anything that throws inside it becomes an unhandled
  // promise rejection — which Node turns into a process exit by default, i.e.
  // one bad frame would kill the bridge for every session at once.
  ws.on("message", async (raw) => {
   try {
    touchClient();
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === "ping") {
      send({ type: "pong" });
      return;
    }

    if (msg.type === "attach" || msg.type === "stop") {
      if (!stillOwns(sid, email)) {
        log("warn", "ws_frame_foreign_sid", { sid, email, frame: msg.type });
        send({ type: "error", message: "Session conflict (belongs to a different account)." });
        try { ws.close(); } catch {}
        return;
      }
    }

    if ((msg.type === "attach" || msg.type === "prompt" || msg.type === "stop") && kvGet("scout.v1:"+sid)==="1") {
      if (!ws.auth.scoutLocks) {
        send({type:"error",assistantMessageId:msg.assistantMessageId,message:"Scout access unavailable."});
        return;
      }
      rt.scout = true;
      const stopping = msg.type === "stop";
      // A prompt and an immediate stop share a socket and pending check.
      // Invalidate only the earlier frames of this socket before awaiting.
      const generation = stopping ? ++stopGeneration : stopGeneration;
      const stoppedTurn = stopping ? rt.inflight : null;
      const revision = rt.scoutRevision;
      if (!ws.scoutCheck) {
        if (ws.scoutVerified) ws.scoutPending = { frames:[], bytes:0 };
        ws.scoutVerified = false;
        ws.scoutCheck = historyFilter([sid],ws.auth).then(allowed => {
          const pending = ws.scoutPending;
          if (revision !== rt.scoutRevision || !allowed(sid) || pending?.overflow || !rt.subscribers.has(ws)) return false;
          ws.scoutVerified = true;
          for (const data of pending?.frames || []) {
            try { ws.send(data); } catch {}
          }
          return true;
        }).catch(()=>false).finally(()=>{
          ws.scoutPending = ws.scoutCheck = null;
        });
      }
      if (!(await ws.scoutCheck) || revision !== rt.scoutRevision || !rt.subscribers.has(ws) || generation !== stopGeneration ||
          (stopping && stoppedTurn !== rt.inflight)) {
        send({type:"error",assistantMessageId:msg.assistantMessageId,message:"Scout access unavailable."});
        return;
      }
    }

    if (msg.type === "attach") {
      // Mobile reconnect / silent resume: replay current in-flight state.
      // Frontend uses this to pick up a streaming answer after a network drop
      // without resending the prompt. The `seq` lets the client tell whether
      // any `chunk` frames received before/after this replay are already
      // covered by `content` — dedupe by "chunk.seq > lastSeq" and treat
      // `content` as an authoritative replacement, not an append.
      const inf = rt.inflight;
      const queueLength = rt.promptQueue?.length || 0;
      if (inf) {
        // turnStatus/error ride on the snapshot itself, so a client can settle
        // the turn from this one frame. The terminal frame still follows for
        // clients that predate these fields.
        const turnStatus = turnStateOf(inf);
        send({
          type: "resumed",
          assistantMessageId: inf.assistantId,
          userMessageId: inf.userMessageId || null,
          content: inf.content,
          seq: inf.seq || 0,
          done: inf.done,
          turnStatus,
          error: inf.done ? (inf.errorMsg || null) : null,
          queueLength,
        });
        if (inf.done) {
          if (inf.errorMsg) send({ type: "error", message: inf.errorMsg, assistantMessageId: inf.assistantId, turnStatus });
          else send({ type: "done", assistantMessageId: inf.assistantId, turnStatus });
        }
      } else {
        send({ type: "idle", queueLength });
      }
      return;
    }

    if (msg.type === "stop") {
      if (msg.scope === "background") stopBackgroundWork(rt);
      else killInflight(rt, "client_stop");
      return;
    }

    if (msg.type === "prompt" && typeof msg.content === "string") {
      // Measure bytes, not UTF-16 units: the limit exists because the prompt
      // becomes an argv entry and a DB row, and emoji or CJK text is several
      // bytes per unit.
      // Every rejection of a prompt frame carries the assistantMessageId it was
      // rejecting. The client treats an unanswered prompt as lost in transit and
      // resends it; without the id it cannot tell "you never got this" from
      // "you got it and refused it", so a refusal was retried until the attempt
      // budget ran out and the real reason was buried under a generic timeout.
      // The client may restrict its own turn to reading (never widen it).
      const readOnly = msg.readOnly === true;
      // Part of a spoken conversation: ask for a short answer that reads well
      // aloud (spoken.mjs). Changes only the wording, never the rights.
      const spoken = msg.spoken === true;
      // A second device can open a Scout conversation through normal history.
      // Keep the restriction even if that client no longer has the local ID.
      const scoutKey = "scout.v1:" + sid;
      const marker = kvGet(scoutKey);
      if (marker === "deleted" || marker === "retired" || (marker === "1" && !ownsScoutReservation(sid, email)) ||
          kvGet(discardedDraftKey(sid, email)) !== null) {
        send({ type:"error", assistantMessageId:msg.assistantMessageId, message:"This chat was deleted." });
        return;
      }
      const markedScout = marker === "1";
      const scout = markedScout || msg.scout === true;
      if (scout && (!markedScout || msg.engine !== "codex" || sessionOrigin(sid).origin === "schedule")) {
        send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "Scout needs a live Codex chat." });
        return;
      }
      if (scout && readOnly) {
        send({ type:"error", assistantMessageId:msg.assistantMessageId, message:"Read-only Scout turns are not supported. No process was started." });
        return;
      }
      const promptBytes = Buffer.byteLength(msg.content, "utf8");
      if (promptBytes > MAX_PROMPT_BYTES) {
        send({ type: "error", assistantMessageId: msg.assistantMessageId, message: `Message too long (${promptBytes} bytes, max ${MAX_PROMPT_BYTES}). Please attach it as a file.` });
        return;
      }
      if (!msg.content.trim()) {
        send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "Empty message." });
        return;
      }

      if (rt.deleted) {
        send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "This chat was deleted." });
        try { ws.close(); } catch {}
        return;
      }

      // Retry of a prompt we already accepted (mobile reconnect resends the
      // frame with the same ids). Report the outcome; never run it again.
      const replay = retryOutcome(rt, sid, msg.userMessageId);
      if (replay) {
        log("info", "prompt_retry_replayed", { sid, kind: replay.kind });
        if (replay.kind === "unknown") {
          send({ type: "error", assistantMessageId: msg.assistantMessageId, userMessageId: msg.userMessageId, message: TURN_MESSAGES.noRecord, turnStatus: "unknown" });
        } else if (replay.kind === "queued") {
          send({
            type: "queued",
            userMessageId: msg.userMessageId,
            assistantMessageId: replay.assistantId,
            // The actual slot, not the queue length — a replay in the middle
            // reported everyone else's backlog as its own position.
            queuePosition: rt.promptQueue.findIndex((q) => q.userMessageId === msg.userMessageId) + 1,
            turnStatus: "queued",
          });
        } else {
          const done = replay.kind === "finished";
          send({
            type: "resumed",
            assistantMessageId: replay.assistantId,
            userMessageId: msg.userMessageId,
            content: replay.content || "",
            ...(done ? {} : { seq: replay.seq || 0 }),
            done,
            turnStatus: replay.status,
            error: done && replay.errored ? replay.error : null,
            queueLength: rt.promptQueue?.length || 0,
          });
          if (done) {
            if (replay.errored) send({ type: "error", message: replay.error, assistantMessageId: replay.assistantId, turnStatus: replay.status });
            else send({ type: "done", assistantMessageId: replay.assistantId, turnStatus: replay.status });
          }
        }
        return;
      }
      // A response is still streaming. Don't reject and — critically — don't
      // kill it. A long tool call (build, tests, an Agent/Task run) legitimately
      // produces no stdout for minutes; silence is NOT death. The warm pool's
      // own 15-min stall watchdog and the child-exit handler are the authorities
      // on whether a turn is actually dead. So the default is: queue the new
      // prompt, it runs after the current turn finishes (see maybeFlushQueue).
      //
      // The ONLY case where we replace the inflight is when the underlying
      // process is already gone (crashed / evicted / SIGKILLed) but its inflight
      // record wasn't cleaned up yet — then there is genuinely nothing to wait
      // for, and queueing would hang the user forever. We detect that from real
      // process liveness, never from elapsed silence.
      // A chat created by an automation is never run with tools, whatever the
      // frame asks for (engine, model, readOnly, spoken are ignored): its
      // context holds other people's mail and calendar text.
      if (sessionOrigin(sid).origin === "schedule") {
        handleScheduleFollowUp(rt, sid, email, msg, send);
        return;
      }

      const live = !!rt.inflight && !rt.inflight.done;
      // Also behind a turn claude started by itself and shows nothing of yet.
      if (live || inOwnTurn(rt, msg.engine || rt.engine)) {
        const warmDead  = live && rt.inflight.warm  && warmPool && !warmPool.has(rt.sid);
        // `child.killed` only reflects a signal *we* sent, so a crashed or
        // naturally exited child read as alive and the new prompt was queued
        // behind a corpse. exitCode/signalCode cover the real exit — beim
        // HTTP-Transport ist es die beendete Antwort. Beides beantwortet
        // isDead().
        const p = rt.inflight?.proc;
        const childDead = live && !rt.inflight.warm && (!p || p.isDead());
        if (warmDead || childDead) {
          log("warn", "replacing_dead_inflight_on_new_prompt", { sid, warmDead, childDead });
          killInflight(rt, "dead_on_new_prompt");
          // If prompts are already waiting, this one goes behind them. Falling
          // straight through ran the newest message first and left messages
          // that were confirmed as "queued" stuck behind it.
          if (rt.promptQueue?.length) {
            const sess2 = ensureSession(sid, email);
            if (!sess2) { send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "Session conflict (belongs to a different account)." }); return; }
            const targetEngine = String(msg.engine || rt.engine || sess2.engine || "claude").toLowerCase();
            const targetModel = msg.model || rt.model || sess2.model || null;
            rt.engine = targetEngine;
            rt.model = targetModel;
            try { updateSessionEngine(sid, email, targetEngine, targetModel); } catch {}
            const qUser = msg.userMessageId || cryptoRandom();
            try { insertUserMessage(sid, qUser, msg.content); } catch { /* dup id ignored */ }
            const qAsst = newAssistantId(sid, msg.assistantMessageId, qUser, targetModel, targetEngine);
            rt.promptQueue.push({ content: msg.content, userMessageId: qUser, assistantId: qAsst, sess: sess2, engine: targetEngine, model: targetModel, readOnly, spoken, scout });
            recordTurnAccepted(rt, { state: "queued", assistantId: qAsst, userMessageId: qUser, engine: targetEngine, model: targetModel, queuePosition: rt.promptQueue.length });
            broadcast(rt, { type: "queued", userMessageId: qUser, assistantMessageId: qAsst, queuePosition: rt.promptQueue.length, turnStatus: "queued" });
            rt.inflight = null;
            maybeFlushQueue(rt);
            return;
          }
          // fall through: start the new prompt as a fresh turn below
        } else {
          // Turn is genuinely alive — queue the follow-up.
          if (rt.promptQueue.length >= MAX_PROMPT_QUEUE) {
            send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "Too many messages waiting. Please wait a moment." });
            return;
          }
          const sess = ensureSession(sid, email);
          if (!sess) {
            send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "Session conflict (belongs to a different account)." });
            return;
          }
          // This prompt just claimed (or confirmed) ownership. Anyone who subscribed
          // while the sid was still unowned must not keep receiving the stream.
          evictForeignSubscribers(rt, email);
          maybeAutoTitle(sid, email, msg.content);
          const targetEngine = String(msg.engine || rt.engine || sess.engine || "claude").toLowerCase();
          const targetModel = msg.model || rt.model || sess.model || null;
          rt.engine = targetEngine;
          rt.model = targetModel;
          try { updateSessionEngine(sid, email, targetEngine, targetModel); } catch {}
          const qUserMsgId = msg.userMessageId || cryptoRandom();
          try { insertUserMessage(sid, qUserMsgId, msg.content); } catch { /* dup id ignored */ }
          const qAssistantId = newAssistantId(sid, msg.assistantMessageId, qUserMsgId, targetModel, targetEngine);
          rt.promptQueue.push({
            content: msg.content,
            userMessageId: qUserMsgId,
            assistantId: qAssistantId,
            sess,
            engine: targetEngine,
            model: targetModel,
            readOnly,
            spoken, scout,
          });
          recordTurnAccepted(rt, { state: "queued", assistantId: qAssistantId, userMessageId: qUserMsgId, engine: targetEngine, model: targetModel, queuePosition: rt.promptQueue.length });
          broadcast(rt, {
            type: "queued",
            userMessageId: qUserMsgId,
            assistantMessageId: qAssistantId,
            queuePosition: rt.promptQueue.length,
            turnStatus: "queued",
          });
          log("info", "prompt_queued", { sid, position: rt.promptQueue.length, engine: targetEngine });
          return;
        }
      }

      const sess = ensureSession(sid, email);
      if (!sess) {
        send({ type: "error", assistantMessageId: msg.assistantMessageId, message: "Session conflict (belongs to a different account)." });
        return;
      }
      // This prompt just claimed (or confirmed) ownership. Anyone who subscribed
      // while the sid was still unowned must not keep receiving the stream.
      evictForeignSubscribers(rt, email);

      maybeAutoTitle(sid, email, msg.content);

      const targetEngine = String(msg.engine || rt.engine || sess.engine || "claude").toLowerCase();
      const targetModel = msg.model || rt.model || sess.model || null;
      rt.engine = targetEngine;
      rt.model = targetModel;
      try { updateSessionEngine(sid, email, targetEngine, targetModel); } catch {}

      const userMsgId = msg.userMessageId || cryptoRandom();
      try { insertUserMessage(sid, userMsgId, msg.content); } catch { /* dup id ignored */ }

      const assistantId = newAssistantId(sid, msg.assistantMessageId, userMsgId, targetModel, targetEngine);

      broadcast(rt, { type: "started", userMessageId: userMsgId, assistantMessageId: assistantId, engine: targetEngine, turnStatus: "running" });

      // Prefer the row's value: after a delete + recreate, rt still held the old
      // session's claude id and the new chat resumed inside the deleted one's
      // context.
      rt.claudeSessionId = sess.claude_session_id || rt.claudeSessionId || null;
      rt.lastUsed = Date.now();

      spawnInflight(rt, sess, msg.content, assistantId, userMsgId, targetEngine, targetModel, { readOnly, spoken, scout });
    }
   } catch (e) {
     log("error", "ws_message_failed", { sid, err: String(e?.stack || e).slice(0, 500) });
     send({ type: "error", message: "Internal error while processing." });
   }
  });

  ws.on("close", () => {
    clearInterval(clientWatch);
    rt.subscribers.delete(ws);
    const hasChild = turnRunning(rt);
    log("info", "ws_close", {
      sid,
      hasChild,
      subscribers: rt.subscribers.size,
    });
    if (!ownerConnected(email)) ownerLastSeenAt.set(email, Date.now());
    // Optional safety limit (off by default, see ORPHAN_CHILD_GRACE_MS): when
    // the last subscriber of this chat leaves while work is running or queued,
    // arm a timer. It ends that work only once the owner has had no app
    // connection at all for the whole grace period; until then it re-arms.
    // Before 3.2.2 it fired 30 min after this one chat closed, even while the
    // app was open on another chat, and cut healthy long runs short.
    if (ORPHAN_CHILD_GRACE_MS > 0 && rt.subscribers.size === 0 && (hasChild || rt.promptQueue?.length)) {
      armOrphanTimer(rt, email, ORPHAN_CHILD_GRACE_MS);
      log("info", "orphan_timer_armed", { sid, graceMs: ORPHAN_CHILD_GRACE_MS });
    }
  });
}

/** A turn of this chat is running (one-shot child or warm process). */
function turnRunning(rt) {
  const inf = rt.inflight;
  return !!inf && !inf.done && (!!inf.proc || !!inf.warm);
}

/**
 * The timer follows the chat, not one process: a queued prompt that starts
 * after the app left is covered by the same limit, measured from when the
 * owner was last connected (the grace is never restarted by a queue flush).
 */
function armOrphanTimer(rt, owner, delayMs) {
  if (rt.orphanKillTimer) clearTimeout(rt.orphanKillTimer);
  rt.orphanKillTimer = setTimeout(() => {
    rt.orphanKillTimer = null;
    const d = orphanDecision({
      graceMs: ORPHAN_CHILD_GRACE_MS,
      now: Date.now(),
      turnAlive: turnRunning(rt) || (rt.promptQueue?.length || 0) > 0,
      ownerConnected: ownerConnected(owner),
      ownerLastSeenAt: ownerLastSeenAt.get(owner) ?? null,
    });
    if (d.action === "rearm") {
      log("info", "orphan_timer_rearmed", { sid: rt.sid, delayMs: d.delayMs });
      armOrphanTimer(rt, owner, d.delayMs);
      return;
    }
    if (d.action !== "kill") return;
    log("warn", "killing_orphan_child_no_reconnect", { sid: rt.sid, graceMs: ORPHAN_CHILD_GRACE_MS });
    // killInflight marks the turn ("orphan", never stored as finished), covers
    // the warm path too, and records queued prompts as not started.
    killInflight(rt, "orphan");
  }, delayMs);
  rt.orphanKillTimer.unref?.();
}

/** When each owner's last app connection closed (for the orphan limit). */
const ownerLastSeenAt = new Map();

/** Does this owner have at least one open app connection (any chat, or none)? */
function ownerConnected(email) {
  if (!email) return false;
  if (e2e.hasSession(email)) return true;
  for (const rt of runtime.values()) {
    for (const sub of rt.subscribers || []) {
      if (sub.auth?.email === email) return true;
    }
  }
  return false;
}


function isUuid(s) {
  return typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

/**
 * Real retry handling for a repeated user message id.
 *
 * An earlier attempt at this only minted a fresh assistant id and let the turn
 * run — which is not idempotency at all: the prompt executed a second time,
 * tools and all, under bypassPermissions. A repeated id means the client never
 * saw the outcome of a prompt we already accepted, so the correct answer is to
 * report that outcome, never to run it again.
 *
 * @returns {null} when this is a new prompt and the caller should proceed,
 *          or a description of what to replay instead.
 */
function retryOutcome(rt, sid, userMessageId) {
  if (!userMessageId || !userMessageExists(sid, userMessageId)) return null;
  // Check the QUEUE first, and check that a running turn is actually THIS one.
  // Returning rt.inflight just because some turn is running reported a
  // different, unrelated turn as this message's outcome — and, worse, let a new
  // prompt that happened to reuse an old id be swallowed instead of executed.
  const queued = (rt.promptQueue || []).find((q) => q.userMessageId === userMessageId);
  if (queued) return { kind: "queued", assistantId: queued.assistantId };
  const inf = rt.inflight;
  if (inf && !inf.done && inf.userMessageId === userMessageId) {
    return { kind: "running", assistantId: inf.assistantId, content: inf.content, seq: inf.seq || 0, status: "running" };
  }
  const prior = assistantAfter(sid, userMessageId);
  if (prior) {
    const st = prior.turn_status;
    if (st === "ok") {
      return { kind: "finished", assistantId: prior.id, content: prior.content || "", status: "ok", errored: false };
    }
    // NULL: written by a bridge before 3.2 — either a finished answer from
    // before the column existed or a placeholder a crash left open. Nothing
    // tells them apart, so it is replayed as "unknown", never as a success.
    // Still marked queued/running, but neither in the queue nor live (checked
    // above): nothing in this process is going to finish it. Same answer;
    // never run it again, its tools may already have run.
    const status = st == null || st === "queued" || st === "running" ? "unknown" : st;
    const fallback = {
      error: "This answer ended with an error.",
      interrupted: TURN_MESSAGES.interrupted,
      not_started: TURN_MESSAGES.notStarted,
      unknown: st == null ? TURN_MESSAGES.legacy : TURN_MESSAGES.unknown,
    }[status] || TURN_MESSAGES.unknown;
    return {
      kind: "finished",
      assistantId: prior.id,
      content: prior.content || "",
      status,
      errored: true,
      error: prior.turn_error || fallback,
    };
  }
  // Accepted before but no answer row survived. This used to run the prompt
  // again ("re-executing beats silently answering nothing") — but a failed
  // placeholder insert does not stop the turn from running, so that could do
  // everything a second time. Report it instead; the user decides.
  return { kind: "unknown" };
}

/**
 * A question in a chat that an automation created. Runs in the scheduled
 * profile (isolated-claude.mjs): no tools, no MCP, no settings, no hooks, a
 * fresh process with this chat's own history as data. No queue: one answer at
 * a time in such a chat.
 */
const FOLLOW_UP_HISTORY_CHARS = 60_000;
function handleScheduleFollowUp(rt, sid, email, msg, send) {
  const reject = (message) => send({ type: "error", assistantMessageId: msg.assistantMessageId, userMessageId: msg.userMessageId, message, turnStatus: "not_started" });
  if (emergency.active) return reject("Not started: the emergency stop is active. Release it in the app first.");
  if (rt.inflight && !rt.inflight.done) return reject("An answer is still being written in this chat. Please wait for it.");
  if (activeTurnCount() >= MAX_CONCURRENT_TURNS) return reject("The bridge is busy with other tasks. Please try again in a moment.");
  const sess = getSession(sid, email);
  if (!sess) return reject("Session conflict (belongs to a different account).");
  const all = (listMessages(sid, email) || []).filter((m) => m.content && (m.role === "user" || m.role === "assistant"));
  const history = [];
  let size = 0;
  for (let i = all.length - 1; i >= 0 && size < FOLLOW_UP_HISTORY_CHARS; i--) {
    const content = all[i].content.slice(0, FOLLOW_UP_HISTORY_CHARS - size);
    size += content.length;
    history.unshift({ role: all[i].role, content });
  }
  const model = process.env.CLAUDE_MODEL || null;
  const userMsgId = msg.userMessageId || cryptoRandom();
  try { insertUserMessage(sid, userMsgId, msg.content); } catch { /* dup id ignored */ }
  const assistantId = newAssistantId(sid, msg.assistantMessageId, userMsgId, model, "claude");
  try { setTurnOrigin(sid, assistantId, "schedule", "scheduled"); } catch {}
  broadcast(rt, { type: "started", userMessageId: userMsgId, assistantMessageId: assistantId, engine: "claude", turnStatus: "running" });
  let handle = null;
  let dead = false;
  const inflight = {
    assistantId, userMessageId: userMsgId, content: "", done: false, errorMsg: null, seq: 0,
    startedAt: Date.now(), lastOutputAt: Date.now(), activeTools: new Map(), engine: "claude", model, warm: false,
    origin: "schedule", profile: "scheduled",
    proc: { stop: () => { handle?.stop(); }, killNow: () => { handle?.killNow?.(); }, isDead: () => dead },
  };
  rt.inflight = inflight;
  rt.lastUsed = Date.now();
  recordTurnAccepted(rt, { state: "running", assistantId, userMessageId: userMsgId, engine: "claude", model });
  let tmp = null;
  try { tmp = mkdtempSync(join(tmpdir(), "conduit-followup-")); } catch { /* falls back to the bridge dir below */ }
  runIsolatedClaude({
    bin: CLAUDE_BIN, input: followUpPrompt({ history, question: msg.content }), cwd: tmp || CWD, model,
    register: (h, on) => { if (on) handle = h; },
    onText: (d) => { inflight.lastOutputAt = Date.now(); emitChunk(rt, inflight, inflight.content + d); },
  }).then((r) => {
    dead = true;
    if (tmp) { try { rmSync(tmp, { recursive: true, force: true }); } catch {} }
    if (inflight.recordedEnd) return;
    inflight.done = true;
    if (r.ok) {
      recordTurnEnd(rt, inflight, "ok");
      broadcast(rt, { type: "done", assistantMessageId: assistantId, turnStatus: "ok" });
    } else {
      const stopped = r.errorClass === "stopped" || inflight.abortedByStop;
      const message = stopped ? "Stopped." : r.errorClass === "summarize_timeout" ? "The answer took too long and was stopped." : "The answer could not be written.";
      const state = stopped ? "interrupted" : "error";
      // The attach replay reads errorMsg: without it a reconnecting app was
      // told "done" for an answer that failed.
      inflight.errorMsg = message;
      recordTurnEnd(rt, inflight, state, { error: message, kind: stopped ? "stopped" : "agent_error" });
      broadcast(rt, { type: "error", message, assistantMessageId: assistantId, turnStatus: state });
    }
    log("info", "schedule_follow_up_done", { sid, ok: r.ok, cls: r.errorClass || null });
  });
}

function newAssistantId(sid, wanted, replyTo = null, model = null, engine = null) {
  const id = wanted || cryptoRandom();
  try {
    insertAssistantPlaceholder(sid, id, replyTo, model, "queued", engine);
    return id;
  } catch {
    const gen = cryptoRandom();
    try {
      insertAssistantPlaceholder(sid, gen, replyTo, model, "queued", engine);
      log("info", "assistant_id_regenerated", { sid });
    } catch (e2) {
      // Not a collision — the DB is unhappy (locked, full). Say so instead of
      // logging a successful regeneration that did not happen: the turn will
      // run and its output will have no row to land in.
      log("error", "assistant_placeholder_failed", { sid, err: String(e2?.message || e2) });
    }
    return gen;
  }
}

function cryptoRandom() {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Everything a restart would destroy: unfinished turns in every stage, queued
// prompts, background work of warm processes and the Alexa slot (see
// countBusyWork).
function activeTurns() {
  // A scheduled run in any stage (collect, model, deliver) counts as busy too:
  // restarting under it would leave its delivery "unknown".
  return countBusyWork(runtime, { alexaBusy: alexaSession.busy, background: warmPool?.backgroundCount() || 0 }) + (phase4?.automations.activeCount() || 0);
}

// Pull a newer bridge from the origin and, if we got one, restart to apply it.
// Never while work is in progress: a release applied while a turn started
// keeps its restart pending until the bridge is idle (update-runner.mjs).
// Without a supervisor the new files stay applied for the next manual restart
// instead of exiting into a stopped bridge.
const updateRunner = createUpdateRunner({
  policy: UPDATE_POLICY,
  check: ({ apply, maxVersion }) => checkAndStage({ url: UPDATE_URL, log, apply, maxVersion }),
  busy: activeTurns,
  isSupervised,
  restart: () => shutdown("selfupdate"),      // supervisor relaunches with new code
  log,
  inWindow: inUpdateWindow,
  windowKey: updateWindowKey,
});
function maybeSelfUpdate() {
  return updateRunner.tick();
}

// Retention and service log rotation, hourly and once shortly after boot.
// Sessions with a running or queued turn, or background work, are skipped this
// round.
function runHousekeeping() {
  const keep = new Set();
  for (const [sid, r] of runtime) {
    if ((r.inflight && !r.inflight.done) || r.promptQueue?.length || warmPool?.hasBackgroundWork(sid)) keep.add(sid);
  }
  try {
    const purged = purgeExpiredHistory(historyDb, { chatDays: HOUSEKEEPING.chatDays, auditDays: HOUSEKEEPING.auditDays, keep });
    if (purged.sessions || purged.audit) log("info", "retention_purged", purged);
  } catch (e) { log("error", "retention_failed", { err: String(e?.message || e) }); }
  try { todos?.purge(); } catch (e) { log("error", "todos_purge_failed", { err: String(e?.message || e).slice(0, 120) }); }
  try {
    const n = gcPasteDir();
    if (n) log("info", "paste_retention_purged", { files: n });
  } catch {}
  try {
    const rotated = rotateServiceLogs(HOUSEKEEPING.serviceLogDir, HOUSEKEEPING.serviceLogMaxBytes, HOUSEKEEPING.serviceLogFiles);
    if (rotated.length) log("info", "service_logs_rotated", { count: rotated.length });
  } catch {}
}
if (HOUSEKEEPING.chatDays > 0 || HOUSEKEEPING.auditDays > 0) enableSecureDelete(historyDb);

function killAllInflightChildren() {
  // warmPool.killAll() only covers pooled procs. One-shot children (the fallback
  // path) were left running on SIGTERM — a launchd restart or self-update thus
  // orphaned claude processes that keep executing tools with bypassPermissions
  // against a bridge that is no longer listening.
  // Ein offener HTTP-Turn hängt genauso in der Luft wie ein Kindprozess: der
  // Dienst rechnet weiter für eine Bridge, die die Antwort nicht mehr annimmt.
  for (const rt of runtime.values()) {
    if (rt.inflight?.proc && !rt.inflight.done) {
      try { rt.inflight.proc.stop("shutdown"); } catch {}
      // A follow-up in an automation chat runs detached: no time left for the
      // delayed SIGKILL once we exit, so end its group now.
      try { rt.inflight.proc.killNow?.(); } catch {}
    }
  }
}

/**
 * Record every turn this process is about to abandon. The process is going
 * away (SIGTERM, self-update, watchdog exit), so a running turn is
 * interrupted — tools may have run, it is never repeated automatically — and a
 * queued one never started. The startup sweep catches the cases that never
 * reach here (SIGKILL, power loss).
 */
function closeRuntimeTurns(kind) {
  if (runtimeClosed) return;
  runtimeClosed = true;
  for (const rt of runtime.values()) {
    try {
      for (const inf of [rt.inflight, ...(rt.heldFollowUps || [])]) {
        if (!inf || inf.done) continue;
        const end = { error: TURN_MESSAGES.interrupted, kind };
        if (inf.warm) closeWarmTurn(rt, inf, { ...end, state: "interrupted" });
        // Not marked done: the kill below still has to reach its process.
        else recordTurnEnd(rt, inf, "interrupted", end);
      }
      for (const q of rt.promptQueue || []) {
        recordTurnEnd(rt, { assistantId: q.assistantId, userMessageId: q.userMessageId, engine: q.engine, model: q.model, content: "" },
          "not_started", { error: TURN_MESSAGES.notStarted, kind });
      }
      rt.promptQueue = [];
    } catch {}
  }
}

function shutdown(sig) {
  try { stopScoutProbe(); } catch {}
  try { closeRuntimeTurns("bridge_shutdown"); } catch {}
  try { flushOverview(); } catch {}
  try { alexaSpeaker?.close(); } catch {}
  try { speech.close(); } catch {}
  try { warmPool?.killAll(); } catch {}
  try { killAllInflightChildren(); } catch {}
  // Scheduled runs live in their own process groups; without this they would
  // keep running after the bridge, and the next start would collect again.
  try { phase4?.killAllNow(); } catch {}
  try { connections?.killAllNow(); } catch {}
  // A sign-in waiting for its code must not outlive the bridge.
  try { claudeLogin?.stop(); } catch {}
  try { connectorLogin?.stop(); } catch {}
  log("info", "bridge_shutdown", { sig });
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("exit", () => {
  try { stopScoutProbe(); } catch {}
  try { closeRuntimeTurns("bridge_shutdown"); } catch {}
  try { warmPool?.killAll(); } catch {}
  try { killAllInflightChildren(); } catch {}
  // Every exit path (watchdog, crash), not only SIGTERM: scheduled runs and
  // follow-up answers run in detached groups and would outlive the bridge.
  try { phase4?.killAllNow(); } catch {}
  try { connections?.killAllNow(); } catch {}
  try { claudeLogin?.stop(); } catch {}
  try { connectorLogin?.stop(); } catch {}
});

/**
 * Turns a previous process left queued or running can never finish now. Close
 * them so a reconnecting app that resends a prompt gets "interrupted" / "not
 * started" — never a stale "running", and never a clean finish it did not have.
 *
 * Runs only once this process owns the port (from the listen callback). Run
 * before it, a second bridge started by mistake against the same database
 * closed the turns the FIRST one was still running, and only then died on
 * EADDRINUSE. The callback runs before any connection is handled, so no frame
 * can see the stale state.
 */
function closeTurnsLeftByPreviousProcess() {
  const stale = closeStaleTurns({ interrupted: TURN_MESSAGES.interrupted, notStarted: TURN_MESSAGES.notStarted });
  if (!stale.length) return;
  log("warn", "turns_closed_after_restart", {
    interrupted: stale.filter((r) => r.turn_status === "running").length,
    notStarted: stale.filter((r) => r.turn_status === "queued").length,
  });
  if (!journal.enabled) return;
  for (const r of stale) {
    try {
      // A checkpoint the agent saved just before the crash.
      journal.ingestCheckpoint(r.session_id, { assistantId: r.id });
      journal.turnFinished(r.session_id, {
        state: r.turn_status === "queued" ? "not_started" : "interrupted",
        kind: "bridge_restart",
        assistantId: r.id,
        userMessageId: r.reply_to,
        model: r.model,
        startedAt: r.ts,
        chars: r.chars,
        steps: auditForAssistant(r.session_id, r.id),
      });
    } catch {}
  }
}

// To-dos (3.8.0). Created before phase 4, which adds briefing and source
// to-dos to the owner's list. A failure leaves the rest of the bridge running.
let todos = null;
try { todos = createTodos({ db: historyDb, log }); }
catch (e) { log("error", "todos_init_failed", { err: String(e?.message || e).slice(0, 200) }); }

async function handleTodos(req, res, path, auth) {
  const out = (r) => json(res, r.ok ? 200 : (r.error === "not_found" ? 404 : r.error === "full" ? 409 : 400), r.ok ? r : { error: r.error });
  if (path === "/api/todos" && req.method === "GET") return json(res, 200, todos.list(auth.email));
  if (path === "/api/todos" && req.method === "POST") {
    const b = await readJson(req) || {};
    return out(todos.add(auth.email, b.text, { clientId: b.clientId }));
  }
  let m = path.match(/^\/api\/todos\/(t_[0-9a-f-]{36})$/);
  if (m && req.method === "POST") {
    const b = await readJson(req) || {};
    return out(todos.update(auth.email, m[1], { done: b.done, text: b.text }));
  }
  m = path.match(/^\/api\/todos\/(t_[0-9a-f-]{36})\/delete$/);
  if (m && req.method === "POST") return out(todos.remove(auth.email, m[1]));
  return json(res, 404, { error: "not_found" });
}

// Connections (3.9.0): owner only, so only with an explicit PAIR_OWNER_EMAIL,
// and only where automations run (POSIX).
let connections = null;
let connectorLogin = null;
const BRIDGE_DB_DIR = process.env.DB_DIR || join(homedir(), "Library/conduit-bridge");
/** The GitHub CLI, if one is installed in a place nobody else can write to. */
function findGh() {
  const dirs = [...String(process.env.PATH || "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  for (const d of dirs) {
    if (!d || !d.startsWith("/")) continue;
    try { checkExecutable(join(d, "gh")); return join(d, "gh"); } catch { /* not here */ }
  }
  return null;
}
if (PAIR_OWNER_EMAIL && process.platform !== "win32" && CLAUDE_ENGINE.isAvailable()) {
  try {
    const connectorDir = join(BRIDGE_DB_DIR, "connector-profile");
    const workDir = join(BRIDGE_DB_DIR, "connections-work");
    ensurePrivateDir(connectorDir);
    ensurePrivateDir(workDir);
    // Only an allowlisted environment, like the reads (collectors.mjs).
    const connectorEnvBase = connectorEnv(process.env, connectorDir);
    // The connector profile's own sign-in: checked on demand, never alerted
    // (the app shows its state where the connections are).
    connectorLogin = createClaudeLogin({ claudeBin: CLAUDE_BIN, env: connectorEnvBase, log: (lvl, msg, o) => log(lvl, msg.replace(/^claude_login/, "connector_login"), o), notify: async () => "off" });
    connections = createConnections({ db: historyDb, log, deps: {
      claudeBin: CLAUDE_BIN, ghBin: findGh(), connectorConfigDir: connectorDir, workDir, env: process.env,
      connectorsEnabled: process.env.CONDUIT_CONNECTORS !== "0",
      tz: () => phase4?.tz() || null, connectorLogin,
      onRemoved: (sourceId) => todos?.closeSource(PAIR_OWNER_EMAIL, sourceId),
      stopped: () => emergency.active === true,
    } });
  } catch (e) {
    log("error", "connections_init_failed", { err: String(e?.message || e).slice(0, 200) });
    connections = null;
  }
}

async function handleConnections(req, res, path, auth) {
  const reloadAutomations = () => { try { return phase4?.reload() || null; } catch (e) { log("error", "automations_reload_failed", { err: String(e?.message || e).slice(0, 120) }); return null; } };
  const code = (r) => (r.ok ? 200 : r.error === "not_found" ? 404 : r.error === "full" || r.error === "emergency" || r.error === "disabled" ? 409 : r.error === "throttled" ? 429 : 400);
  const loginStatus = () => connectorLogin.status();
  if (path === "/api/connections" && req.method === "GET") {
    // A connector sign-in older than 10 minutes is read again in the background,
    // but only while the connectors are switched on: with CONDUIT_CONNECTORS=0
    // the connector profile is never started.
    if (connections.connectorsEnabled()) {
      const st = connectorLogin.status();
      if (!st.checkedAt || Date.now() - st.checkedAt > 10 * 60_000) connectorLogin.check("view").catch(() => {});
    }
    const a = phase4?.automations.status() || { enabled: false, reason: "not_configured" };
    return json(res, 200, { ok: true, ...(await connections.status()), briefing: { settings: connections.briefing(), active: a.enabled, source: a.source || null, reason: a.enabled ? null : a.reason } });
  }
  if (path === "/api/connections" && req.method === "POST") {
    const b = await readJson(req) || {};
    const r = await connections.add({ kind: b.kind, title: b.title, link: b.link });
    if (r.ok) reloadAutomations();
    log("info", "connection_add_requested", { by: auth.deviceId, ok: r.ok, error: r.error || null });
    return json(res, code(r), r);
  }
  if (path === "/api/connections/briefing" && req.method === "POST") {
    const b = await readJson(req) || {};
    const r = connections.setBriefing(b);
    if (r.ok) reloadAutomations();
    return json(res, code(r), r);
  }
  let m = path.match(/^\/api\/connections\/(c_[0-9a-f-]{36})$/);
  if (m && req.method === "POST") {
    const b = await readJson(req) || {};
    const r = connections.update(m[1], { title: b.title, enabled: b.enabled });
    if (r.ok) reloadAutomations();
    return json(res, code(r), r);
  }
  m = path.match(/^\/api\/connections\/(c_[0-9a-f-]{36})\/check$/);
  if (m && req.method === "POST") {
    if (emergency.active) return json(res, 409, { ok: false, error: "emergency" });
    const r = await connections.check(m[1]);
    return json(res, code(r), r);
  }
  m = path.match(/^\/api\/connections\/(c_[0-9a-f-]{36})\/delete$/);
  if (m && req.method === "POST") {
    const r = connections.remove(m[1]);
    if (r.ok) reloadAutomations();
    return json(res, code(r), r);
  }
  // The connector profile's sign-in, the same flow as /api/claude-login.
  if (path === "/api/connector-login" && req.method === "GET") return json(res, 200, { ok: true, ...loginStatus() });
  if (path === "/api/connector-login/check" && req.method === "POST") { await connectorLogin.check("manual", { fresh: true }); return json(res, 200, { ok: true, ...loginStatus() }); }
  if (path === "/api/connector-login/start" && req.method === "POST") {
    const r = await connectorLogin.startLogin();
    log("info", "connector_login_start_requested", { by: auth.deviceId, ok: r.ok, error: r.error || null });
    return json(res, r.ok ? 200 : 502, r.ok ? { ok: true, id: r.id, url: r.url } : { ok: false, error: r.error });
  }
  if (path === "/api/connector-login/code" && req.method === "POST") {
    const body = await readJson(req) || {};
    const r = await connectorLogin.submitCode(String(body.id || ""), String(body.code || ""));
    return json(res, r.ok ? 200 : r.error === "bad_code" || r.error === "no_login" || r.error === "not_ready" ? 409 : 502, r.ok
      ? { ok: true, ...loginStatus() }
      : { ok: false, error: r.error, message: r.message || null, ...loginStatus() });
  }
  if (path === "/api/connector-login/cancel" && req.method === "POST") { connectorLogin.cancelLogin(); return json(res, 200, { ok: true, ...loginStatus() }); }
  return json(res, 404, { ok: false, error: "not found" });
}

try {
  phase4 = createPhase4({
    todos, connections, ownerEmail: () => PAIR_OWNER_EMAIL || null,
    dbDir: process.env.DB_DIR || join(homedir(), "Library/conduit-bridge"),
    db: historyDb, emergency, journal, log,
    claudeBin: CLAUDE_BIN, claudeModel: process.env.CLAUDE_MODEL || null,
    // The account automations may belong to: the configured pairing owner,
    // or (without one) the account of this bridge's chats.
    knownOwners: () => (PAIR_OWNER_EMAIL ? [PAIR_OWNER_EMAIL] : [latestSessionEmail()].filter(Boolean)),
    activeTurns: () => { let n = 0; for (const r of runtime.values()) if (r.inflight && !r.inflight.done) n++; return n; },
    maxTurns: MAX_CONCURRENT_TURNS,
    vapidEnvKey: VAPID_ENV_KEY,
  });
} catch (e) {
  log("error", "phase4_init_failed", { err: String(e?.message || e).slice(0, 200) });
}

/** Ordinary chats whose latest answer failed, or that say they are blocked. */
function stuckChats(email) {
  const isBlocked = journal.enabled ? (sid) => { try { return !!blockedOf(journal.lastCheckpoint(sid)); } catch { return false; } } : null;
  const seen = new Set(), out = [];
  for (const t of listTasks(email, { sinceTs: Date.now() - 2 * 86400_000, limit: 150, isBlocked }).tasks) {
    if (seen.has(t.sessionId)) continue;
    seen.add(t.sessionId);
    // Scout chats stay out; briefing chats report their own failures.
    if (kvGet("scout.v1:" + t.sessionId) !== null || sessionOrigin(t.sessionId).origin === "schedule") continue;
    const rt = runtime.get(t.sessionId);
    // Running again, or open on a device right now: no news.
    if (rt?.inflight && !rt.inflight.done || rt?.promptQueue?.length || rt?.subscribers?.size) continue;
    let blocked = false;
    try { const cp = journal.enabled ? journal.lastCheckpoint(t.sessionId) : null; blocked = !!cp && cp.assistantId === t.id && !!blockedOf(cp); } catch {}
    // Stopped on purpose is not stuck.
    if (!blocked && ["stopped", "emergency"].includes(getAssistantTurn(t.sessionId, t.id)?.end_kind)) continue;
    if (blocked || ["error", "interrupted", "not_started"].includes(t.status)) out.push({ id: t.id, at: t.startedAt });
  }
  return out;
}
if (phase4 && todos) {
  scoutNotify = createScoutNotify({
    kvGet, kvSet, log, todos: (email) => todos.list(email).todos, stuck: stuckChats,
    send: (n) => phase4.scoutNotice(n), held: () => !!emergency?.active, tz: () => phase4.tz(),
  });
}

// Signing the Mac's Claude account in again is the owner's business only, and
// "owner" must be stated, never guessed: without an explicit PAIR_OWNER_EMAIL
// (no fallback to the account of the latest chat, which any paired account
// could become) the whole feature is off.
function isLoginOwner(email) {
  return !!PAIR_OWNER_EMAIL && !!email && String(email).toLowerCase() === PAIR_OWNER_EMAIL.toLowerCase();
}
/** What the app sees: the stored login, and whether the bridge's own turns can run. */
function publicLoginStatus() {
  const st = claudeLogin.status();
  return { ...st, bridgeReady: claudeReady };
}

if (!PAIR_OWNER_EMAIL) {
  log("info", "claude_login_off", { reason: "no PAIR_OWNER_EMAIL" });
} else if (CLAUDE_ENGINE.isAvailable() && process.env.CONDUIT_CLAUDE_LOGIN_WATCH !== "0") {
  try {
    claudeLogin = createClaudeLogin({
      claudeBin: CLAUDE_BIN, env: process.env, log, kvGet, kvSet,
      notify: (a) => (phase4 ? phase4.alert(a) : Promise.resolve("off")),
      tz: () => phase4?.tz() || null,
    });
  } catch (e) {
    log("error", "claude_login_init_failed", { err: String(e?.message || e).slice(0, 200) });
  }
}

server.listen(PORT, HOST, () => {
  try { phase4?.start(); } catch (e) { log("error", "automations_start_failed", { err: String(e?.message || e).slice(0, 200) }); }
  scoutNotify?.start(() => phase4?.scoutOwner());
  try { claudeLogin?.start(); } catch (e) { log("error", "claude_login_start_failed", { err: String(e?.message || e).slice(0, 200) }); }
  log("info", "bridge_listening", { host: HOST, port: PORT, version: BRIDGE_VERSION, claude: CLAUDE_BIN, cwd: CWD, warm: USE_WARM, db: process.env.DB_DIR || "~/Library/conduit-bridge" });
  try { closeTurnsLeftByPreviousProcess(); } catch (e) { log("error", "turn_sweep_failed", { err: String(e?.message || e).slice(0, 120) }); }
  // The overview reflects the state after the sweep.
  scheduleOverview(5_000);
  // A row left 'running' at boot was orphaned by the previous process dying
  // mid-tool (crash/kill/self-update). Close them so the audit trail has no
  // permanently ambiguous entries.
  try { const swept = sweepStaleRunningAudit(); if (swept) log("info", "audit_swept_stale", { count: swept }); } catch {}
  setTimeout(runHousekeeping, 60_000).unref?.();
  setInterval(runHousekeeping, 60 * 60_000).unref?.();
  log("info", "housekeeping_policy", {
    chatDays: HOUSEKEEPING.chatDays, auditDays: HOUSEKEEPING.auditDays, pasteDays: HOUSEKEEPING.pasteDays,
    logMaxBytes: MAX_LOG_BYTES, logFiles: MAX_LOG_FILES, logStdout: HOUSEKEEPING.logStdout,
    serviceLogMaxBytes: HOUSEKEEPING.serviceLogMaxBytes, serviceLogFiles: HOUSEKEEPING.serviceLogFiles,
  });
  // Warm the auth-readiness cache so the first healthz already knows the truth.
  setTimeout(() => { try { probeClaude(); } catch {} }, 1500);
  // Self-update: first check shortly after boot (idle), then on a slow interval.
  if (SELFUPDATE) {
    log("info", "selfupdate_policy", {
      mode: UPDATE_POLICY.mode, pin: UPDATE_POLICY.pin, window: UPDATE_POLICY.window?.label || null,
    });
    setTimeout(() => { maybeSelfUpdate(); }, 45_000);
    // A window of a few hours would be missed by a 6-hour tick. Inside the
    // window the check still runs once (see maybeSelfUpdate).
    const tick = UPDATE_POLICY.mode === "install" && UPDATE_POLICY.window
      ? Math.min(SELFUPDATE_INTERVAL_MS, 5 * 60_000)
      : SELFUPDATE_INTERVAL_MS;
    const iv = setInterval(() => { maybeSelfUpdate(); }, tick);
    iv.unref?.();
  }
  // As one string: the log drops a key named "claude" (see LOG_DROP).
  log("info", "agent_policy", { policy: JSON.stringify(policySummary(AGENT_POLICY)) });
  for (const [engine, err] of Object.entries(AGENT_POLICY.errors)) log("error", "agent_policy_invalid", { engine, err });
  for (const err of [...UPDATE_POLICY.errors, ...HOUSEKEEPING.errors]) log("error", "config_invalid", { err });
});
