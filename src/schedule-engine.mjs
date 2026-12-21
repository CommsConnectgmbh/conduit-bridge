// Which engine may answer in a chat that an automation created. Such a chat
// holds text derived from the owner's mail, calendar and CRM. Once the local
// model wrote in it, or once its automation is set to the local model, no
// question in it goes to Claude again. What cannot be known is refused.

/**
 * pinned:     local model recorded on the chat, or null if not pinned.
 * localUsed:  model of the chat's latest local answer ("" if its name was not
 *             recorded), or null when no answer in this chat was local.
 * automation: the automation as automations.json has it now, or null.
 * remembered: model the automation was last set to while it was local, or null.
 * rejected:   automations.json exists but could not be used, so nobody knows
 *             what it says about this automation.
 * Returns { engine: "claude" }, { engine: "local", model } or
 * { engine: null, reason: "config" | "model" } when the question is refused.
 */
export function followUpEngine({ pinned = null, localUsed = null, automation = null, remembered = null, rejected = false }) {
  const local = (model) => (model ? { engine: "local", model } : { engine: null, reason: "model" });
  if (pinned !== null) return local(pinned);
  if (automation?.engine === "local") return local(automation.localModel);
  if (localUsed !== null) return local(localUsed || remembered);
  if (automation) return { engine: "claude" };
  // Removed, renamed or unreadable: what it was last set to still counts.
  if (remembered) return local(remembered);
  return rejected ? { engine: null, reason: "config" } : { engine: "claude" };
}
