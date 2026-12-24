// Secrets the bridge itself needs but no child process may ever see. This
// module is the FIRST import of server.mjs: ES modules evaluate their imports
// in order, depth first, and some later imports already start processes while
// loading (engines.mjs asks `agy models`), each inheriting process.env. Taking
// the values out here, before any of that, is what makes "no agent run can
// read it" true. The variables of a Claude Code session the bridge may have been
// started from go at the same point, for the same reason (see session-env.mjs).
// So do journal and checkpoint paths of an outer chat: an agent gets these only
// for its own chat (journal.agentEnv).

import { takeVapidKeyFromEnv } from "./vapid-env.mjs";
import { dropClaudeSessionEnv } from "./session-env.mjs";

export const VAPID_ENV_KEY = takeVapidKeyFromEnv(process.env);
dropClaudeSessionEnv(process.env);
delete process.env.CONDUIT_JOURNAL_FILE;
delete process.env.CONDUIT_CHECKPOINT_FILE;
