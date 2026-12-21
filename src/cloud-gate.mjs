import { loadAutomationsConfig } from "./automations-config.mjs";
import { hasClaudeScheduleTurn, kvGet, kvSet, lastLocalModel } from "./db.mjs";

const HISTORY = "automation.local.history";
const sameOwner = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function createCloudGate({ db, configPath, knownOwners, lastFileOwner, connectionsOwner }) {
  const read = (acceptedOwner) => loadAutomationsConfig(configPath, {
    knownOwners: [...knownOwners(), ...(acceptedOwner ? [acceptedOwner] : [])],
  });
  const session = (sid) => db.prepare(
    "SELECT user_email, engine, automation_id FROM sessions WHERE id = ? AND origin = 'schedule'"
  ).get(sid);
  const noteLocal = () => kvSet(HISTORY, "1");

  function hasLocalHistory() {
    if (kvGet(HISTORY) === "1") return true;
    const { seen } = db.prepare(`SELECT
      EXISTS (SELECT 1 FROM bridge_kv WHERE key GLOB 'automation.local.owner:*')
      OR EXISTS (SELECT 1 FROM automation_runs WHERE engine = 'local' OR local_model IS NOT NULL)
      OR EXISTS (
        SELECT 1 FROM sessions s WHERE s.origin = 'schedule' AND (s.engine = 'local' OR EXISTS (
          SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role = 'assistant' AND m.engine = 'local'
        ))
      ) AS seen`).get();
    if (seen) noteLocal();
    return !!seen;
  }

  function mayCloud({ kind, automationId, run, sid }) {
    try {
      const acceptedOwner = lastFileOwner();
      const loaded = read(acceptedOwner);
      const cfg = loaded.config;
      if (cfg?.automations.some((a) => a.engine === "local")) noteLocal();
      if (loaded.reason === "not_configured" && hasLocalHistory()) return false;
      if (kind !== "summary" && kind !== "followup" && kind !== "connector" && kind !== "check") return false;
      const chat = sid ? session(sid) : null;
      if (sid && (!chat || chat.automation_id !== automationId)) return false;
      if (chat && (chat.engine === "local" || lastLocalModel(sid) !== null)) {
        noteLocal();
        return false;
      }
      if (kind === "followup" && (!chat || !hasClaudeScheduleTurn(sid))) return false;
      if ((kind === "summary" || kind === "connector") && run?.engine !== "claude") return false;
      // The summary preflight can run before a chat exists, on an unpaired bridge.
      const owner = chat?.user_email || connectionsOwner() ||
        (kind === "summary" ? ((cfg && acceptedOwner) || knownOwners()[0]) : null);
      if (cfg) {
        if (!sameOwner(owner, cfg.owner)) return false;
        // Check has no run or automation. It must also respect a mixed file.
        if (kind === "check") return cfg.automations.length > 0 && cfg.automations.every((a) => a.engine === "claude");
        return cfg.automations.find((a) => a.id === automationId)?.engine === "claude";
      }
      return loaded.reason === "not_configured" && run?.builtin !== false && (automationId === "briefing" || kind === "check") &&
        sameOwner(owner, connectionsOwner());
    } catch { return false; }
  }

  function mayDeliverLocal(sid, deliveryOwner) {
    try {
      const owner = sid && session(sid)?.user_email;
      return sameOwner(owner, read(lastFileOwner()).config?.owner) && sameOwner(owner, deliveryOwner);
    } catch { return false; }
  }

  return { mayCloud, mayDeliverLocal, hasLocalHistory, noteLocal };
}
