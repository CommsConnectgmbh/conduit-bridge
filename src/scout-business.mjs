// One private app-server per turn. Account, effective configuration, thread
// and message all use that process. No login changes, no credentials in argv.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync, readFileSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const plans = new Set(["business", "team", "self_serve_business", "self_serve_business_prolite"]);
const provider = {
  model_provider: "openai",
  openai_base_url: "https://chatgpt.com/backend-api/codex",
  chatgpt_base_url: "https://chatgpt.com/backend-api",
};

const telemetry = {
  exporter:"none", trace_exporter:"none", metrics_exporter:"none",
  log_user_prompt:false, log_agent_responses:false, log_sse_deltas:false,
  log_guardian_assessments:false,
};
const overrides = {
  ...provider, project_doc_max_bytes:0, notify:[], "analytics.enabled":false,
  ...Object.fromEntries(Object.entries(telemetry).map(([k,v])=>["otel."+k,v])),
};

function trusted(config) {
  return Object.entries(provider).every(([k,v]) => config?.[k] === v) &&
    !config.model_providers?.openai && config.project_doc_max_bytes === 0 &&
    Array.isArray(config.notify) && config.notify.length === 0 &&
    config.analytics?.enabled === false &&
    Object.entries(telemetry).every(([k,v]) => config.otel?.[k] === v);
}

// Only explicitly pinned, already trusted local command hooks. Never change
// Codex trust or disable its guards. Hosts without hooks need no policy file.
// The owner-only JSON array binds each event and CLI currentHash to its
// reviewed command, script and helper digests. A changed or missing entry blocks Scout.
function hookPolicy(env) {
  const home = env.CODEX_HOME || join(homedir(),".codex");
  const file = join(home,"conduit-scout-hooks.json");
  let stat;
  try { stat = lstatSync(file); } catch (e) {
    if (e.code === "ENOENT") return {home, pins:[]};
    throw e;
  }
  if (!stat.isFile() || !process.getuid || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw Error("unsafe policy");
  const pins = JSON.parse(readFileSync(file,"utf8"));
  if (!Array.isArray(pins) || !pins.length) throw Error("invalid policy");
  return {home, pins};
}

// Do not inject a workstation's private context into a paired chat. Only
// explicitly identified context hooks may be suppressed. Never change CLI
// trust or write its config. Other hooks must be pinned pre-tool safeguards.
function contextFlags(policy) {
  const keys = policy.pins.filter(p => p.excludeContext === true).map(p => {
    if (!["sessionStart","userPromptSubmit"].includes(p.event) || !p.key) throw Error("invalid context hook");
    return JSON.stringify(p.key) + "={enabled=false}";
  });
  return keys.length ? ["-c", "hooks.state={" + keys.join(",") + "}"] : [];
}

function approvedHooks(result, policy) {
  const [entry] = result.data;
  if (result.data.length !== 1 || entry.errors.length || entry.warnings.length ||
      !Array.isArray(entry.hooks) || entry.hooks.length !== policy.pins.length) return false;
  const remaining = policy.pins.slice();
  return entry.hooks.every(h => {
    if (h.source !== "user" || h.sourcePath !== join(policy.home,"hooks.json") ||
        h.trustStatus !== "trusted" || h.handlerType !== "command" || !/^sha256:[0-9a-f]{64}$/.test(h.currentHash)) return false;
    const i = remaining.findIndex(p => p.event === h.eventName && p.hash === h.currentHash);
    if (i < 0) return false;
    const [pin] = remaining.splice(i,1);
    if (pin.excludeContext === true) {
      if (h.enabled !== false || pin.key !== h.key) return false;
    } else if (h.enabled !== true || h.eventName !== "preToolUse") return false;
    const digest = data => createHash("sha256").update(data).digest("hex");
    return digest(h.command) === pin.commandSha256 && Array.isArray(pin.helpers) &&
      [pin, ...pin.helpers].every(file => digest(readFileSync(file.script)) === file.sha256);
  });
}

function identity(result, accountId) {
  const a = result?.account;
  if (a?.type !== "chatgpt" || !plans.has(a.planType) || !result.userId || typeof accountId !== "string" || !accountId.trim()) return null;
  return createHash("sha256").update(JSON.stringify([result.userId,accountId])).digest("hex");
}

// Also fail closed on replacement of the login file during setup. Never
// open it or copy credentials. Some installs use only the system keychain.
function loginStamp(env) {
  try {
    const s = statSync(join(env.CODEX_HOME || join(homedir(),".codex"), "auth.json"), { bigint:true });
    return [s.dev,s.ino,s.ctimeNs,s.size].join(":");
  } catch (e) { if (e.code === "ENOENT") return "absent"; throw e; }
}

export function businessAvailable(bin,cwd,env,bind = () => true) {
  return new Promise(resolve => {
    try { connect(bin,cwd,env,{ probe:resolve, bind }); } catch { resolve(false); }
  });
}

export function guardedScoutStart(bin,cwd,env,options) {
  return connect(bin,cwd,env,options);
}

function connect(bin,cwd,env,{probe,hooks,model,resumeId,prompt,sandbox,bind}) {
  const clean = { ...env };
  const policy = hookPolicy(clean);
  for (const key of ["OPENAI_API_KEY","CODEX_API_KEY","OPENAI_BASE_URL","OPENAI_API_BASE","CODEX_BASE_URL","CHATGPT_BASE_URL"]) delete clean[key];
  for (const key of Object.keys(clean)) if (key.startsWith("OTEL_")) delete clean[key];
  const flags = Object.entries(overrides).flatMap(([k,v]) => ["-c", k+"="+JSON.stringify(v)]);
  const group = process.platform !== "win32";
  const child = spawn(bin, ["app-server", ...flags, ...contextFlags(policy)], { cwd, detached:group, env:clean, stdio:["pipe","pipe","ignore"] });
  let done = false, buffer = "", step = 0, owner, user, stamp, threadId, turnId, usage;
  const fail = () => finish("blocked");
  const timer = setTimeout(fail, probe ? 12000 : 60000);
  function finish(state) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    child.stdin.end();
    if (group && child.pid) {
      // Only this turn's isolated process group, never another CLI session.
      try { process.kill(-child.pid,"SIGKILL"); } catch { child.kill("SIGKILL"); }
    } else child.kill("SIGKILL");
    if (probe) return probe(state === "ok");
    if (state === "blocked") return hooks.onFailure("Scout could not confirm the Codex Business session and destination.");
    if (state === "failed") return hooks.onFailure("Scout could not complete the Codex turn.");
    hooks.onClose(state === "ok" ? 0 : null, state === "stop" ? "SIGTERM" : null, "");
  }
  const send = msg => child.stdin.write(JSON.stringify(msg)+"\n");
  function request(method,params) { send({id:++step,method,params}); }
  const account = () => request("account/read",{refreshToken:false});
  // account/read exposes the user but only a display name for the workspace.
  // The authenticated usage snapshot supplies its stable ChatGPT account ID.
  const workspace = () => request("account/rateLimits/read",{});
  const config = () => request("config/read",{cwd,includeLayers:false});
  const event = data => hooks.onLine(JSON.stringify(data));
  function handle(msg) {
    if (msg.method) {
      // No server-initiated permission, login or token refresh requests.
      if (msg.id != null) return fail();
      if (msg.method === "account/updated" && user) return fail();
      const p = msg.params;
      if (msg.method === "hook/completed") hooks?.onHook?.(p.run.eventName,p.run.status);
      if (!turnId || p?.threadId !== threadId || (p.turnId && p.turnId !== turnId)) return;
      if (msg.method === "item/started" || msg.method === "item/completed") {
        const item = p.item;
        event({type:msg.method.replace("/","."),item:{...item,
          type:item.type.replace(/[A-Z]/g,c=>"_"+c.toLowerCase()), exit_code:item.exitCode, aggregated_output:item.aggregatedOutput}});
      } else if (msg.method === "thread/tokenUsage/updated" && p.tokenUsage?.last) {
        usage = p.tokenUsage.last;
      } else if (msg.method === "turn/completed" && p.turn?.id === turnId) {
        if (usage) event({type:"turn.completed",usage:{input_tokens:usage.inputTokens,output_tokens:usage.outputTokens,cached_input_tokens:usage.cachedInputTokens}});
        finish(p.turn.status === "completed" ? "ok" : "failed");
      }
      return;
    }
    if (msg.id !== step || !msg.result || msg.error) return fail();
    const r = msg.result;
    switch (step) {
      case 1:
        // Opening a thread must not execute a session hook before we can
        // inspect its effective hooks. Only admit CLI builds tested for this.
        if (r.userAgent?.split(" ")[0] !== "conduit_scout/0.177.4") return fail();
        send({method:"initialized"});
        config();
        break;
      case 2:
        if (!trusted(r.config)) return fail();
        request("hooks/list",{cwds:[cwd]});
        break;
      case 3:
        if (!approvedHooks(r,policy)) return fail();
        stamp = loginStamp(clean);
        account();
        break;
      case 4:
        if (r.account?.type !== "chatgpt" || !plans.has(r.account.planType)) return fail();
        user = r;
        workspace();
        break;
      case 5: {
        owner = identity(user,r.accountId);
        if (!owner || stamp !== loginStamp(clean) || !bind(owner)) return fail();
        if (probe) return finish("ok");
        const params = {cwd,approvalPolicy:"never",sandbox,modelProvider:"openai",config:{...provider,project_doc_max_bytes:0,notify:[],otel:telemetry,analytics:{enabled:false}}};
        if (model && model !== "default") params.model = model;
        if (resumeId) request("thread/resume",{...params,threadId:resumeId,excludeTurns:true});
        else request("thread/start",params);
        break;
      }
      case 6:
        threadId = r.thread?.id;
        if (!threadId || (resumeId && resumeId !== threadId) || r.modelProvider !== "openai") return fail();
        config();
        break;
      case 7:
        if (!trusted(r.config)) return fail();
        request("hooks/list",{threadId});
        break;
      case 8:
        if (!approvedHooks(r,policy)) return fail();
        account();
        break;
      case 9:
        user = r;
        workspace();
        break;
      case 10:
        if (identity(user,r.accountId) !== owner || loginStamp(clean) !== stamp || !bind(owner)) return fail();
        request("turn/start",{threadId,input:[{type:"text",text:prompt,text_elements:[]}]});
        break;
      case 11:
        turnId = r.turn?.id;
        if (!turnId) return fail();
        event({type:"thread.started",thread_id:threadId});
        clearTimeout(timer);
        step++;
        break;
      default: fail();
    }
  }
  child.once("error",fail);
  child.once("close",()=>finish(turnId ? "failed" : "blocked"));
  child.stdin.on("error",fail);
  child.stdout.on("error",fail);
  child.stdout.setEncoding("utf8").on("data",chunk=>{
    if (done) return;
    hooks?.onActivity();
    buffer += chunk;
    if (buffer.length > 16*1024*1024) return fail();
    while (!done && buffer.includes("\n")) {
      const pos = buffer.indexOf("\n");
      const line = buffer.slice(0,pos);
      buffer = buffer.slice(pos+1);
      try { handle(JSON.parse(line)); } catch { fail(); }
    }
  });
  request("initialize",{clientInfo:{name:"conduit_scout",version:"1"}});
  return {kind:"child",stop:()=>finish("stop"),isAlive:()=>!done,isDead:()=>done};
}
