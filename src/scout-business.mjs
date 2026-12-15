// A paired client may ask whether Scout is available. The answer is only
// advisory. Check the same CLI again at dispatch (including queued turns).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const plans = new Set(["business", "team", "self_serve_business", "self_serve_business_prolite"]);
const flags = ["-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"'];
export function scoutEnvironment(env) {
  const clean = { ...env };
  for (const key of ["OPENAI_API_KEY","CODEX_API_KEY","OPENAI_BASE_URL","OPENAI_API_BASE","CODEX_BASE_URL","CHATGPT_BASE_URL"]) delete clean[key];
  return clean;
}

function standardConfig(env) {
  try {
    const config = readFileSync(join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8");
    return !/^\s*(?:\[\s*model_providers\b|(?:openai_base_url|chatgpt_base_url|model_providers)\s*[.=])/m.test(config);
  } catch (e) { return e.code === "ENOENT"; }
}

export function businessAvailable(bin, cwd, env, signal) {
  if (!standardConfig(env) || signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(bin, ["app-server", ...flags], { cwd, env: scoutEnvironment(env), stdio: ["pipe","pipe","ignore"] });
    let done = false, buffer = "", initialized = false;
    const finish = (ok = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      child.stdin.end();
      child.kill("SIGKILL");
      resolve(ok);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, 10000);
    signal?.addEventListener("abort", cancel, {once:true});
    child.once("error", cancel);
    child.once("close", cancel);
    child.stdin.on("error", cancel);
    child.stdout.on("error", cancel);
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 1048576) return cancel();
      while (!done && buffer.includes("\n")) {
        const pos = buffer.indexOf("\n");
        let msg;
        try { msg = JSON.parse(buffer.slice(0,pos)); } catch { return cancel(); }
        buffer = buffer.slice(pos+1);
        if (!initialized && msg?.id === 1 && msg.result) {
          initialized = true;
          send({method:"initialized"});
          send({id:2, method:"account/read", params:{refreshToken:false}});
        } else if (initialized && msg?.id === 2) {
          const account = msg.result?.account;
          return finish(account?.type === "chatgpt" && plans.has(account.planType));
        }
      }
    });
    send({id:1,method:"initialize",params:{clientInfo:{name:"conduit_scout",version:"1"}}});
  });
}

// Keep an actual cancellable transport in the queue slot during account/read.
// Never hand a prompt to the CLI performing the probe.
export function guardedScoutStart(bin, cwd, env, args, hooks, start) {
  const ac = new AbortController();
  const clean = scoutEnvironment(env);
  let proc = null;
  businessAvailable(bin, cwd, clean, ac.signal).then((ok) => {
    if (ac.signal.aborted) return hooks.onClose(null, "SIGTERM", "");
    if (!ok) return hooks.onFailure("Scout requires a verified Codex Business account.");
    const index = args[1] === "resume" ? 2 : 1;
    proc = start(bin, clean, [...args.slice(0,index), ...flags, ...args.slice(index)]);
  }).catch(() => hooks.onFailure("Scout could not verify Codex Business."));
  return {
    kind:"child",
    stop: (reason) => proc ? proc.stop(reason) : ac.abort(),
    isAlive: () => proc ? proc.isAlive() : true,
    isDead: () => proc ? proc.isDead() : false,
  };
}
