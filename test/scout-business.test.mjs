import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { businessAvailable, guardedScoutStart } from "../src/scout-business.mjs";

const mac = process.platform === "darwin";
const sha = data => createHash("sha256").update(data).digest("hex");
const flags = (path, enabled = true) => execFileSync("/usr/bin/chflags", [enabled ? "uchg" : "nouchg", path]);

const veto = `printf '%s' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"SCOUT_DENY"}}'`;
const pinned = "sha256:" + "f".repeat(64);

function fixture(t, {separate = false} = {}) {
  const root = mkdtempSync(join(realpathSync("."),"scout-profile-test-"));
  const base = join(root,"profile");
  const home = separate ? join(base,"conduit-scout-v2") : base;
  const bin = join(root,"fake.mjs");
  const log = join(root,"env");
  mkdirSync(home,{mode:0o700,recursive:true});
  const files = {"config.toml":"","hooks.json":"{}"};
  if (separate) {
    files["AGENTS.override.md"] = "Synthetic rules";
    mkdirSync(join(home,"guards-v1"),{mode:0o700});
    writeFileSync(join(base,"auth.json"),"{}",{mode:0o600});
    symlinkSync(join(base,"auth.json"),join(home,"auth.json"));
  }
  for (const [name,text] of Object.entries(files)) {
    writeFileSync(join(home,name),text,{mode:0o600});
  }
  if (separate) writeFileSync(join(home,"policy.json"),JSON.stringify({
    sources:[],
    files:Object.fromEntries(Object.entries(files).map(([name,value]) => [name,sha(value)])),
    ...(separate ? {owner:sha(JSON.stringify(["user","workspace"])),pins:[{hash:pinned,commandSha256:sha(veto),script:"deny"}]} : {}),
  }),{mode:0o600});
  const plan = join(root,"plan");
  writeFileSync(plan,"allow");
  writeFileSync(bin,`#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const plan = readFileSync(${JSON.stringify(plan)},"utf8");
writeFileSync(${JSON.stringify(log)},JSON.stringify(process.env));
const config = {};
if (process.argv.some(arg => arg.startsWith("cli_auth_credentials_store="))) process.exit(2);
for (const override of process.argv.slice(4).filter((_,i)=>!(i % 2))) {
  const idx=override.indexOf("=");
  const [key,property]=override.slice(0,idx).split(".");
  const value=JSON.parse(override.slice(idx+1));
  if (property) (config[key] ??= {})[property]=value;
  else config[key]=value;
}
const hook = {source:"user",sourcePath:process.env.CODEX_HOME+"/hooks.json",command:${JSON.stringify(veto)},matcher:"*",async:false,
  enabled:true,trustStatus:"trusted",handlerType:"command",eventName:"preToolUse",currentHash:${JSON.stringify(pinned)}};
let accountReads = 0;
createInterface({input:process.stdin}).on("line",line => {
  const m=JSON.parse(line);
  const reply=result=>console.log(JSON.stringify({id:m.id,result}));
  switch (m.method) {
    case "initialize": return reply({userAgent:"conduit_scout/0.177.4"});
    case "config/read": return reply({config});
    case "mcpServerStatus/list": return reply({data:[]});
    case "skills/list": return reply({data:[{skills:[],errors:[]}]});
    case "hooks/list": return reply({data:[{hooks:plan==="extra-hook"?[hook,hook]:[hook],errors:[],warnings:[]}]});
    case "account/read": return reply({userId:"user",account:{type:"chatgpt",planType:"business"}});
    case "account/rateLimits/read":
      if (++accountReads === 2 && plan.startsWith("change:")) {
        writeFileSync(process.env.CODEX_HOME+"/"+plan.slice(7),"modified");
      }
      return reply({accountId:plan==="wrong-workspace"?"foreign":"workspace"});
    case "thread/start":
    case "thread/resume": return reply({thread:{id:"test-thread"},modelProvider:"openai"});
    case "turn/start":
      appendFileSync(${JSON.stringify(plan)},"\\n"+m.method);
      reply({turn:{id:"turn"}});
      console.log(JSON.stringify({method:"turn/completed",params:{threadId:"test-thread",turn:{id:"turn",status:"completed"}}}));
  }
});
`,{mode:0o700});
  const paths = separate ? [join(home,"guards-v1"),...Object.keys(files).map(file => join(home,file))] : [];
  const protect = () => { for (const path of paths) flags(path); };
  t.after(() => {
    for (const path of paths) flags(path,false);
    rmSync(root,{recursive:true,force:true});
  });
  const env = {
    CODEX_HOME:base,
    HTTP_PROXY:"synthetic", HTTPS_PROXY:"synthetic", NODE_EXTRA_CA_CERTS:"synthetic",
    SSL_CERT_FILE:"synthetic", NODE_OPTIONS:"--no-warnings", CONDUIT_PRIVATE:"synthetic",
    PATH:root, XDG_CONFIG_HOME:root,
  };
  return { root, home, bin, log, env, plan, protect };
}

test("existing Scout profile with keychain login works without pins on POSIX", {skip:process.platform === "win32"}, async t => {
  const {root,home,bin,log,plan,env} = fixture(t);
  writeFileSync(join(home,"config.toml"),'cli_auth_credentials_store = "keyring"');
  const {CODEX_HOME,...untrusted} = env;
  const launchEnv = {...untrusted,CODEX_HOME,USER:"fixture-user",LOGNAME:"fixture-user",
    DBUS_SESSION_BUS_ADDRESS:"unix:path=/synthetic/bus",XDG_RUNTIME_DIR:"/synthetic/runtime",
    __CF_USER_TEXT_ENCODING:"0x0:0:0",NODE_PATH:"synthetic",ALL_PROXY:"synthetic",
    BRIDGE_PORT:"synthetic",OPENAI_API_KEY:"synthetic"};
  assert.equal(await businessAvailable(bin,root,{CODEX_HOME}),true,"native platform without extra variables");
  if (mac) {
    assert.equal(await businessAvailable(bin,root,{CODEX_HOME,__CF_USER_TEXT_ENCODING:"0x0:0:0"}),true);
    assert.ok(JSON.parse(readFileSync(log,"utf8")).__CF_USER_TEXT_ENCODING);
  }

  // Exercise the non-macOS decision on a Mac as well, using a POSIX child.
  const platform = Object.getOwnPropertyDescriptor(process,"platform");
  try {
    Object.defineProperty(process,"platform",{value:"linux"});
    assert.equal(await businessAvailable(bin,root,launchEnv),true,"probe without a file login or pins");
    for (const resumeId of [undefined,"test-thread"]) {
      writeFileSync(plan,"allow");
      assert.equal(await run(bin,root,launchEnv,resumeId),0);
      assert.equal(readFileSync(plan,"utf8"),"allow\nturn/start");
    }
  } finally { Object.defineProperty(process,"platform",platform); }

  const actual = JSON.parse(readFileSync(log,"utf8"));
  assert.equal(actual.CODEX_HOME,home);
  assert.notEqual(actual.HOME,home);
  assert.equal(actual.TMPDIR,actual.HOME);
  for (const key of ["USER","LOGNAME","DBUS_SESSION_BUS_ADDRESS","XDG_RUNTIME_DIR"]) {
    assert.equal(actual[key],launchEnv[key],key);
  }
  for (const key of Object.keys(untrusted).filter(key => /^(?:.*PROXY|NODE_|.*CERT|CONDUIT_|BRIDGE_|OPENAI_|XDG_CONFIG_HOME)/.test(key))
    .concat(["NODE_PATH","ALL_PROXY","BRIDGE_PORT","OPENAI_API_KEY"])) assert.equal(actual[key],undefined,key);
});

function run(bin,cwd,env,resumeId) {
  return new Promise(resolve => guardedScoutStart(bin,cwd,env,{
    resumeId,prompt:"Synthetic prompt",bind:()=>true,hooks:{
      onActivity(){},onLine(){},onClose:resolve,onFailure:resolve,
    },
  }));
}

test("Scout rehashes profile inputs after the last account reply on start and resume", {skip:process.platform === "win32"}, async t => {
  const {root,home,bin,plan} = fixture(t);
  for (const resumeId of [undefined,"test-thread"]) {
    for (const file of ["hooks.json","hooks_state.json","config.toml"]) {
      writeFileSync(plan,"change:"+file);
      writeFileSync(join(home,file),"baseline");
      assert.match(await run(bin,root,{CODEX_HOME:home},resumeId),/could not confirm/);
      assert.equal(readFileSync(plan,"utf8"),"change:"+file);
      assert.equal(readFileSync(join(home,file),"utf8"),"modified","fixture reached the final account check");
    }
  }
});

test("separate Scout profile keeps its existing bound guards and login symlink", {skip:!mac}, async t => {
  const {root,home,bin,env,plan,protect} = fixture(t,{separate:true});
  protect();
  const probe = () => businessAvailable(bin,root,env);
  assert.equal(await probe(),true);
  assert.equal(await run(bin,root,env,"test-thread"),0);
  writeFileSync(plan,"wrong-workspace");
  assert.equal(await probe(),false);
  writeFileSync(plan,"extra-hook");
  assert.equal(await probe(),false);
  writeFileSync(plan,"allow");
  flags(join(home,"hooks.json"),false);
  assert.equal(await probe(),false);
});
