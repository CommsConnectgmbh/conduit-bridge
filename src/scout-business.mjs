// One private app-server per turn. Account, effective configuration, thread
// and message all use that process. No login changes, no credentials in argv.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync,
  readlinkSync, realpathSync, rmSync, statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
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
const isolated = { apps:false, plugins:false, memories:false, shell_tool:false, unified_exec:false, shell_snapshot:false, view_image:false, image_generation:false, multi_agent:false, multi_agent_v2:false, tool_suggest:false, remote_plugin:false };
const overrides = {
  mcp_servers:{}, web_search:"disabled",
  ...Object.fromEntries(Object.keys(isolated).map(k=>["features."+k,false])),
  ...provider, project_doc_max_bytes:0, notify:[], "analytics.enabled":false,
  ...Object.fromEntries(Object.entries(telemetry).map(([k,v])=>["otel."+k,v])),
};

function trusted(config) {
  return Object.entries(provider).every(([k,v]) => config?.[k] === v) &&
    !config.model_providers?.openai && config.project_doc_max_bytes === 0 &&
    config.web_search === "disabled" && config.mcp_servers != null &&
    Object.keys(config.mcp_servers).length === 0 && !Object.keys(config.plugins || {}).length &&
    Object.keys(isolated).every(k=>config.features?.[k] === false) &&
    !config.instructions && !config.developer_instructions && !config.model_instructions_file &&
    !config.compact_prompt && !config.experimental_compact_prompt_file &&
    Array.isArray(config.notify) && config.notify.length === 0 &&
    config.analytics?.enabled === false &&
    Object.entries(telemetry).every(([k,v]) => config.otel?.[k] === v);
}

const digest = data => createHash("sha256").update(data).digest("hex");
function exists(path) {
  try { lstatSync(path); return true; } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return false;
  }
}

// Credentials and mutable session history belong to the CLI. Snapshot only
// the profile inputs that affect configuration and hook trust.
function fingerprint(path) {
  try {
    const target = realpathSync(path);
    const fd = openSync(target,constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd,{bigint:true});
      if (!s.isFile()) throw Error("Scout profile input is not a file");
      return JSON.stringify([target,String(s.dev),String(s.ino),String(s.ctimeNs),digest(readFileSync(fd))]);
    } finally { closeSync(fd); }
  } catch (e) {
    if (e.code === "ENOENT" && !exists(path)) return null;
    throw e;
  }
}

// Scout never provisions trust, edits instructions or handles credentials.
// A host with global instructions or user hooks needs a separate owner-only
// CLI home. Its rules and safeguards are reviewed for ONE Business identity.
// On macOS UF_IMMUTABLE protects the versioned directory and the actual
// files, including dependencies, against in-place edits and replacement.
function hookPolicy(env) {
  const base = env.CODEX_HOME || join(homedir(),".codex");
  const home = join(base,"conduit-scout-v2");
  const docs = ["AGENTS.override.md","AGENTS.md"];
  if (!exists(home)) {
    const clean = () => ![...docs,"conduit-scout-hooks.json"].some(f=>exists(join(base,f)));
    if (!clean()) throw Error("Scout profile required");
    return { home:base, pins:[], valid:() => clean() && !exists(home) };
  }
  const policyFile = join(home,"policy.json");
  const dir = lstatSync(home), info = lstatSync(policyFile);
  if (process.platform !== "darwin" || !dir.isDirectory() || !info.isFile() ||
      [dir,info].some(s=>s.uid !== process.getuid() || (s.mode & 0o077)) ||
      realpathSync(home) !== home) throw Error("unsafe Scout profile");
  const { owner, files, pins, sources } = JSON.parse(readFileSync(policyFile,"utf8"));
  if (!/^[a-f0-9]{64}$/.test(owner) || !Array.isArray(pins) || !Array.isArray(sources) ||
      !files["AGENTS.override.md"] || !files["hooks.json"] || !files["config.toml"]) throw Error("invalid Scout profile");
  const guards = join(home,"guards-v1");
  const frozen = [guards, ...Object.keys(files).map(name=>{
    if (!/^(?:AGENTS\.override\.md|hooks\.json|config\.toml|guards-v1\/[\w.-]+\.py)$/.test(name)) throw Error("unexpected file");
    return join(home,name);
  })];
  const valid = () => {
    if (exists(join(home,"AGENTS.md")) || !lstatSync(guards).isDirectory() ||
        realpathSync(home) !== home || readlinkSync(join(home,"auth.json")) !== join(base,"auth.json")) return false;
    const flags = execFileSync("/usr/bin/stat",["-f","%f",...frozen],{env:{PATH:"/usr/bin:/bin"},encoding:"utf8",timeout:2000}).trim().split("\n");
    return flags.length === frozen.length && flags.every(x=>(Number(x)&2)===2) &&
      Object.entries(files).every(([name,sha])=>{
        const file = join(home,name);
        return lstatSync(file).isFile() && digest(readFileSync(file))===sha;
      }) && sources.every(s=>digest(readFileSync(s.path))===s.sha256);
  };
  if (!valid()) throw Error("Scout profile changed");
  return {home, owner, pins, valid, files};
}

// Even with shell and delegation flags off this CLI can still advertise
// patch and collaboration. Require an already trusted, synchronous veto
// on every tool before admitting any prompt. Never install or trust it here.
const veto = "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"SCOUT_DENY\"}}'";
function approvedHooks(result, policy) {
  const [entry] = result.data;
  if (!policy.valid() || result.data.length !== 1 || entry.errors.length || entry.warnings.length ||
      !Array.isArray(entry.hooks) || !entry.hooks.length ||
      entry.hooks.length !== (policy.owner ? policy.pins.length : 1)) return false;
  const first = entry.hooks[0];
  if (first.command !== veto || first.matcher !== "*" || first.async !== false) return false;
  const remaining = policy.pins.slice();
  return entry.hooks.every(h => {
    if (h.source !== "user" || h.sourcePath !== join(policy.home,"hooks.json") ||
        h.trustStatus !== "trusted" || h.handlerType !== "command" || h.enabled !== true ||
        h.eventName !== "preToolUse" || !/^sha256:[0-9a-f]{64}$/.test(h.currentHash)) return false;
    if (!policy.owner) return h === first;
    const i = remaining.findIndex(p => p.hash === h.currentHash && p.commandSha256 === digest(h.command));
    if (i < 0) return false;
    const [pin] = remaining.splice(i,1);
    if (h === first) return pin.script === "deny";
    return !!policy.files["guards-v1/"+pin.script] &&
      h.command === "/opt/homebrew/bin/python3 -I -S -B '" + join(policy.home,"guards-v1",pin.script) + "'";
  });
}

function identity(result, accountId) {
  const a = result?.account;
  if (a?.type !== "chatgpt" || !plans.has(a.planType) || !result.userId || typeof accountId !== "string" || !accountId.trim()) return null;
  return createHash("sha256").update(JSON.stringify([result.userId,accountId])).digest("hex");
}

// Also fail closed on replacement of the login file during setup. Never
// open it or copy credentials. Some installs use only the system keychain.
function loginStamp(home) {
  try {
    const s = statSync(join(home,"auth.json"), { bigint:true });
    return [s.dev,s.ino,s.ctimeNs,s.size].join(":");
  } catch (e) { if (e.code === "ENOENT") return "absent"; throw e; }
}

// Resolves to a boolean only. A refusal may additionally report one coarse
// reason through onReason, called before the promise settles. The reason
// explains the refusal, it never changes it.
export function businessAvailable(bin,cwd,env,bind = () => true,onReason,{signal} = {}) {
  return new Promise(resolve => {
    const probe = (ok,reason) => {
      if (!ok) try { onReason?.(reason || "timeout"); } catch {}
      resolve(ok);
    };
    try { connect(bin,cwd,env,{ probe, bind, signal }); } catch (e) { probe(false,e?.scoutReason); }
  });
}

const refuse = (reason,message) => Object.assign(Error(message),{ scoutReason:reason });

export function guardedScoutStart(bin,cwd,env,options) {
  return connect(bin,cwd,env,options);
}

function connect(bin,cwd,env,{probe,hooks,model,resumeId,prompt,sandbox,bind,signal}) {
  if (process.platform === "win32") throw refuse("platform","Scout requires POSIX process groups");
  if (signal?.aborted) throw refuse("timeout","Scout stopped");
  let policy;
  try {
    policy = hookPolicy(env);
    const paths = ["config.toml","hooks.json","hooks_state.json","policy.json",
      "AGENTS.md","AGENTS.override.md"].map(name => join(policy.home,name));
    const fingerprints = paths.map(fingerprint);
    const recheck = policy.valid;
    policy.valid = () => {
      try { return recheck() && paths.every((path,i) => fingerprint(path) === fingerprints[i]); }
      catch { return false; }
    };
  } catch (e) { throw refuse("setup",e?.message); }
  const flags = Object.entries(overrides).flatMap(([k,v]) => ["-c", k+"="+JSON.stringify(v)]);
  // Keep the host profile and login session, but isolate discovery of home
  // skills and project files. Leave the configured credential store intact.
  cwd = mkdtempSync(join(realpathSync(tmpdir()),"conduit-scout-"));
  const clean = { HOME:cwd, TMPDIR:cwd, CODEX_HOME:policy.home, PATH:env.PATH || "/usr/bin:/bin" };
  const loginEnv = process.platform === "darwin"
    ? ["__CF_USER_TEXT_ENCODING"]
    : ["DBUS_SESSION_BUS_ADDRESS","XDG_RUNTIME_DIR"];
  for (const key of ["USER","LOGNAME",...loginEnv]) {
    if (env[key]) clean[key] = env[key];
  }
  const cleanup = () => { try { rmSync(cwd,{recursive:true,force:true}); } catch {} };
  let child;
  try {
    child = spawn(bin, ["app-server", ...flags], { cwd, detached:true, env:clean, stdio:["pipe","pipe","ignore"] });
  } catch (e) { cleanup(); throw e; }
  child.once("close", cleanup);
  let done = false, buffer = "", step = 0, owner, user, stamp, threadId, turnId, usage;
  const abort = () => finish("stop","timeout");
  signal?.addEventListener("abort",abort,{once:true});
  // Probe-only reason. Unknown failures, timeouts and start errors stay "timeout".
  const failWith = reason => finish("blocked",reason);
  const fail = () => failWith("timeout");
  const timer = setTimeout(fail, probe ? 12000 : 60000);
  function finish(state,reason) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort",abort);
    child.stdin.end();
    if (child.pid) {
      // Only this turn's isolated process group, never another CLI session.
      try { process.kill(-child.pid,"SIGKILL"); } catch { child.kill("SIGKILL"); }
    } else child.kill("SIGKILL");
    if (state === "stop") cleanup();
    if (probe) return probe(state === "ok",reason);
    if (state === "blocked") return hooks.onFailure("Scout could not confirm the Codex Business session and destination.", true);
    if (state === "failed") return hooks.onFailure(reason === "limit" ? "Scout: Codex usage limit reached." : "Scout could not complete the Codex turn.");
    hooks.onClose(state === "ok" ? 0 : null, state === "stop" ? "SIGTERM" : null, "");
  }
  const send = msg => child.stdin.write(JSON.stringify(msg)+"\n");
  function request(method,params) { send({id:++step,method,params}); }
  // Config alone can miss plugin-managed servers. Check the actual inventory
  // both before opening the thread and for this specific start or resume.
  const skills = () => request("skills/list",{cwds:[cwd],forceReload:true});
  const systemOnly = r => r.data?.length === 1 && r.data[0].errors?.length === 0 &&
    r.data[0].skills.every(s=>s.scope === "system" || s.enabled === false);
  const noServers = r => Array.isArray(r.data) && !r.data.length && r.nextCursor == null;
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
      if (msg.method === "account/updated" && user) return failWith("account");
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
        // Only this one fixed code passes; the CLI's own error text stays out.
        finish(p.turn.status === "completed" ? "ok" : "failed",
          p.turn.error?.codexErrorInfo === "usageLimitExceeded" ? "limit" : undefined);
      }
      return;
    }
    if (msg.id !== step || !msg.result || msg.error) return fail();
    const r = msg.result;
    switch (step) {
      case 1:
        // Opening a thread must not execute a session hook before we can
        // inspect its effective hooks. Only admit CLI builds tested for this.
        if (r.userAgent?.split(" ")[0] !== "conduit_scout/0.177.4") return failWith("cli");
        send({method:"initialized"});
        config();
        break;
      case 2:
        if (!trusted(r.config)) return failWith("setup");
        request("mcpServerStatus/list",{});
        break;
      case 3:
        if (!noServers(r)) return failWith("setup");
        skills();
        break;
      case 4:
        if (!systemOnly(r)) return failWith("setup");
        request("hooks/list",{cwds:[cwd]});
        break;
      case 5:
        if (!approvedHooks(r,policy)) return failWith("setup");
        stamp = loginStamp(policy.home);
        account();
        break;
      case 6:
        if (r.account?.type !== "chatgpt" || !plans.has(r.account.planType)) return failWith("account");
        user = r;
        workspace();
        break;
      case 7: {
        owner = identity(user,r.accountId);
        if (!owner || (policy.owner && policy.owner !== owner)) return failWith("account");
        if (!policy.valid()) return failWith("setup");
        if (stamp !== loginStamp(policy.home) || !bind(owner)) return failWith("account");
        if (probe) return finish("ok");
        const params = {cwd,approvalPolicy:"never",sandbox,modelProvider:"openai",config:{...provider,mcp_servers:{},features:isolated,web_search:"disabled",project_doc_max_bytes:0,notify:[],otel:telemetry,analytics:{enabled:false}}};
        if (model && model !== "default") params.model = model;
        if (resumeId) request("thread/resume",{...params,threadId:resumeId,excludeTurns:true});
        else request("thread/start",params);
        break;
      }
      case 8:
        threadId = r.thread?.id;
        if (!threadId || (resumeId && resumeId !== threadId) || r.modelProvider !== "openai") return fail();
        config();
        break;
      case 9:
        if (!trusted(r.config)) return fail();
        request("mcpServerStatus/list",{threadId});
        break;
      case 10:
        if (!noServers(r)) return fail();
        skills();
        break;
      case 11:
        if (!systemOnly(r)) return fail();
        request("hooks/list",{threadId});
        break;
      case 12:
        if (!approvedHooks(r,policy)) return fail();
        account();
        break;
      case 13:
        user = r;
        workspace();
        break;
      case 14:
        if (identity(user,r.accountId) !== owner || loginStamp(policy.home) !== stamp || !bind(owner) || !policy.valid()) return fail();
        request("turn/start",{threadId,input:[{type:"text",text:prompt,text_elements:[]}]});
        break;
      case 15:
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
