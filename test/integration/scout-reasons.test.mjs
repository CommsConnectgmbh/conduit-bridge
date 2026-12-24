// Scout refusal reasons (GET /api/scout/access) and the scout=later list mode,
// against the real bridge with a simulated Codex app-server. The plan file
// selects how the stand-in CLI behaves; the count file records every spawn.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";
import { businessAvailable, guardedScoutStart } from "../../src/scout-business.mjs";
import { scoutFixture } from "../fixtures/scout-profile.mjs";

const POSIX = process.platform !== "win32";
const HOST = "reasons.tunnel.example";
const EMAIL = "owner@example.com";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res,rej) => { const s = net.createServer(); s.once("error",rej); s.listen(0,"127.0.0.1",() => { const p = s.address().port; s.close(() => res(p)); }); });
const uuid = () => crypto.randomUUID();

// Stand-in for `codex app-server`. Reads its behaviour from the plan file on
// every message, so a test can change the world between two probes.
function fakeSource(plan,count) {
  return `#!${process.execPath}
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const plan = () => readFileSync(${JSON.stringify(plan)},"utf8");
appendFileSync(${JSON.stringify(count)},"spawn\\n");
const out = o => console.log(JSON.stringify(o));
const config={model_provider:"openai",openai_base_url:"https://chatgpt.com/backend-api/codex",chatgpt_base_url:"https://chatgpt.com/backend-api",
  project_doc_max_bytes:0,web_search:"disabled",mcp_servers:{},notify:[],analytics:{enabled:false},
  otel:{exporter:"none",trace_exporter:"none",metrics_exporter:"none",log_user_prompt:false,log_agent_responses:false,log_sse_deltas:false,log_guardian_assessments:false},
  features:{apps:false,plugins:false,memories:false,shell_tool:false,unified_exec:false,shell_snapshot:false,view_image:false,image_generation:false,multi_agent:false,multi_agent_v2:false,tool_suggest:false,remote_plugin:false}};
createInterface({input:process.stdin}).on("line",line=>{
  const m=JSON.parse(line), state=plan(), home=process.env.CODEX_HOME;
  const mutateProfile = () => {
    writeFileSync(home+"/AGENTS.md","late rules");
  };
  const reply=result=>out({id:m.id,result});
  if(state==="crash")process.exit(0);
  if(state==="silent")return;
  if(m.method==="initialize")reply({userAgent:state==="cli"?"conduit_scout/0.177.40":"conduit_scout/0.177.4"});
  if(m.method==="config/read")reply({config:state==="setup"?{...config,openai_base_url:"https://wrong.invalid"}:config});
  if(m.method==="mcpServerStatus/list")reply({data:[]});
  if(m.method==="skills/list")reply({data:[{skills:[],errors:[]}]});
  if(m.method==="hooks/list"){
    if(state==="mutateProfileEarly")mutateProfile();
    reply({data:[{hooks:[{source:"user",sourcePath:home+"/hooks.json",command:"printf '%s' '{\\"hookSpecificOutput\\":{\\"hookEventName\\":\\"PreToolUse\\",\\"permissionDecision\\":\\"deny\\",\\"permissionDecisionReason\\":\\"SCOUT_DENY\\"}}'",matcher:"*",async:false,enabled:true,trustStatus:"trusted",handlerType:"command",eventName:"preToolUse",currentHash:"sha256:"+"f".repeat(64)}],warnings:[],errors:[]}]});
  }
  if(m.method==="account/read"){
    if(state==="mutateAuth")writeFileSync(home+"/auth.json","{}");
    const result=state==="account"||state==="accountSlow"?{account:null}:{userId:state==="otherUser"?"second":"first",account:{type:"chatgpt",planType:"business"}};
    setTimeout(()=>reply(result),state==="accountSlow"?700:0);
  }
  if(m.method==="account/rateLimits/read"){
    if(state==="mutateProfile")mutateProfile();
    reply({accountId:"one"});
  }
  if(m.method==="thread/start")reply({thread:{id:"thread"},modelProvider:"openai"});
  if(m.method==="turn/start"){
    reply({turn:{id:"turn"}});
    const error=state==="limit"?{message:"Private text of the CLI",codexErrorInfo:"usageLimitExceeded"}:{message:"Private text of the CLI",codexErrorInfo:"other"};
    out({method:"turn/completed",params:{threadId:"thread",turn:{id:"turn",status:"failed",error}}});
  }
});
`;
}

let dir, plan, countFile, bin, profile, bridge = null, bridgeKey, device, pairPort, port, paired = false;
const spawns = () => existsSync(countFile) ? readFileSync(countFile,"utf8").split("\n").filter(Boolean).length : 0;
const setPlan = p => writeFileSync(plan,p);

async function startBridge(execArgv = [],extraEnv = {}) {
  const logs = { text:"" };
  const proc = spawn(process.execPath,[...execArgv,fileURLToPath(new URL("../../src/server.mjs",import.meta.url))],{
    env: {
      PATH:process.env.PATH, HOME:join(dir,"home"), BRIDGE_PORT:String(port), PAIR_PORT:String(pairPort),
      PAIR_PUBLIC_HOST:HOST, PAIR_OWNER_EMAIL:EMAIL, DB_DIR:join(dir,"db"), LOG_DIR:join(dir,"logs"),
      PASTE_DIR:join(dir,"paste"), CLAUDE_CWD:join(dir,"home"), CLAUDE_BIN:bin, CODEX_BIN:bin, OPENAI_API_KEY:"fixture",
      CONDUIT_SELFUPDATE:"0", CONDUIT_WARM:"0", BRIDGE_ALLOWED_HOSTS:`127.0.0.1,localhost,${HOST}`,
      CONDUIT_JOURNAL_DIR:join(dir,"journal"), TMPDIR:dir, ...profile, ...extraEnv,
    },
    stdio:["ignore","pipe","pipe"],
  });
  proc.stdout.on("data",d => { logs.text += d; });
  proc.stderr.on("data",d => { logs.text += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return { proc, logs }; } catch { /* starting */ }
    await sleep(100);
  }
  throw new Error("bridge did not start:\n" + logs.text);
}
async function stopBridge() {
  if (!bridge) return;
  const { proc } = bridge;
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise(r => proc.once("exit",r));
    proc.kill("SIGTERM");
    await exited;
  }
  bridge = null;
}

async function client({ pair = null, sid = null, legacy = false, clientDevice = device } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/e2e`,[SUBPROTOCOL],{ headers:{ host:HOST } });
  ws.binaryType = "arraybuffer";
  await new Promise((res,rej) => { ws.once("open",res); ws.once("error",rej); });
  const transport = { send:b => ws.send(b), close:() => ws.close(), get bufferedAmount() { return ws.bufferedAmount; },
    onMessage:cb => ws.on("message",d => cb(new Uint8Array(d))), onClose:cb => ws.on("close",cb) };
  const { session } = await connect({ transport, host:HOST, device:clientDevice, bridgeKey,
    hello: legacy ? { v:1, client:"web" } : { v:1, label:"t", scoutLocks:1 }, ...(pair ? { pair } : {}) });
  const call = async (method,path,body) => {
    const ch = await session.open(KIND.RPC,{ method, path, headers:body ? { "content-type":"application/json" } : {} });
    const parts = []; const done = new Promise(res => { ch.on("data",x => parts.push(Uint8Array.from(x))); ch.on("end",res); });
    if (body) await ch.write(Buffer.from(JSON.stringify(body)));
    await ch.end(); await done;
    const all = Buffer.concat(parts); const n = all.readUInt32BE(0);
    return { head:JSON.parse(all.subarray(4,4 + n)), body:JSON.parse(all.subarray(4 + n)) };
  };
  const chat = sid ? await session.open(KIND.CHAT,{ sid }) : null;
  const frames = [];
  const reader = new MessageReader({ maxBytes:1e6, onMessage:m => frames.push(JSON.parse(Buffer.from(m))) });
  chat?.on("data",x => reader.push(x));
  const send = obj => chat.write(encodeMessage(new TextEncoder().encode(JSON.stringify(obj))));
  const waitFor = async (pred,what,ms = 10_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const f = frames.find(pred); if (f) return f; await sleep(25); }
    throw new Error(`timed out waiting for ${what}; frames: ${JSON.stringify(frames).slice(0,1000)}`);
  };
  return { call, send, frames, waitFor, close:() => session.goaway() };
}
async function pairedClient(opts) {
  if (paired) return client(opts);
  const j = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`,{ method:"POST" })).json();
  const p = JSON.parse(Buffer.from(new URL(j.url).hash.slice(1),"base64url").toString());
  bridgeKey = Uint8Array.from(Buffer.from(p.k,"base64url"));
  device = await generateKeyPair();
  const c = await client({ ...opts, pair:{ codeId:Uint8Array.from(Buffer.from(p.i,"base64url")), psk:Uint8Array.from(Buffer.from(p.p,"base64url")) } });
  paired = true;
  return c;
}

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(),"conduit-reasons-"));
  mkdirSync(join(dir,"home"),{ recursive:true });
  plan = join(dir,"plan"); countFile = join(dir,"spawns"); bin = join(dir,"fake-codex.mjs");
  setPlan("business");
  writeFileSync(bin,fakeSource(plan,countFile),{ mode:0o700 });
  profile = scoutFixture(join(dir,"codex"));
  port = await freePort(); pairPort = await freePort();
});
after(async () => {
  if (!dir) return;
  await stopBridge();
  rmSync(dir,{ recursive:true, force:true, maxRetries:10, retryDelay:200 });
});

const reasonOf = async (c,sid) => { const b = (await c.call("GET","/api/scout/access?sid=" + sid)).body; return b; };

test("access refusal carries exactly one coarse reason, never with scoutLocks off or on success", { skip:!POSIX, timeout:90_000 }, async () => {
  bridge = await startBridge();
  const c = await pairedClient();
  try {
    // Success: no reason key at all.
    setPlan("business");
    const ok = uuid();
    assert.deepEqual((await reasonOf(c,ok)),{ ok:true, business:true });
    // The next query after the cause is fixed must succeed again.
    for (const [state,reason] of [["cli","cli"],["setup","setup"],["account","account"],["crash","timeout"]]) {
      setPlan(state);
      assert.deepEqual(await reasonOf(c,uuid()),{ ok:true, business:false, reason }, state);
      setPlan("business");
      assert.equal((await reasonOf(c,uuid())).business,true,"recovered after " + state);
    }
    // Chat not eligible: not a UUID, missing id, discarded draft, bound elsewhere.
    assert.deepEqual(await reasonOf(c,"not-a-uuid"),{ ok:true, business:false, reason:"chat" });
    assert.deepEqual(await reasonOf(c,""),{ ok:true, business:false, reason:"chat" });
    const gone = uuid();
    await c.call("DELETE","/api/sessions/" + gone);
    assert.deepEqual(await reasonOf(c,gone),{ ok:true, business:false, reason:"chat" });
    // A reserved chat checked under another account: account, not chat.
    setPlan("otherUser");
    assert.deepEqual(await reasonOf(c,ok),{ ok:true, business:false, reason:"account" });
    setPlan("business");
    assert.equal((await reasonOf(c,ok)).business,true);
    // No answer at all: refused only after the probe deadline.
    setPlan("silent");
    assert.deepEqual(await reasonOf(c,uuid()),{ ok:true, business:false, reason:"timeout" });
    setPlan("business");
    assert.equal((await reasonOf(c,uuid())).business,true);
    // A client without scoutLocks sees business:false and no reason.
    const old = await client({ legacy:true });
    try {
      assert.deepEqual((await old.call("GET","/api/scout/access?sid=" + uuid())).body,{ ok:true, business:false });
      setPlan("cli");
      assert.deepEqual((await old.call("GET","/api/scout/access?sid=" + uuid())).body,{ ok:true, business:false });
    } finally { await old.close(); setPlan("business"); }
  } finally { await c.close(); await stopBridge(); }
});

test("reason engine: Codex switched off by policy is refused without a probe", { skip:!POSIX, timeout:60_000 }, async () => {
  bridge = await startBridge([],{ CONDUIT_DISABLED_ENGINES:"codex" });
  const c = await pairedClient();
  try {
    const before = spawns();
    assert.deepEqual(await reasonOf(c,uuid()),{ ok:true, business:false, reason:"engine" });
    assert.equal(spawns(),before);
  } finally { await c.close(); await stopBridge(); }
});

test("concurrent access checks share one probe and one reason; a later probe never inherits it", { skip:!POSIX, timeout:60_000 }, async () => {
  bridge = await startBridge();
  const c = await pairedClient();
  try {
    setPlan("accountSlow");
    const before = spawns();
    const first = Promise.all(Array.from({ length:6 },() => reasonOf(c,uuid())));
    await sleep(250);
    // Joins the same in-flight probe while the plan already says otherwise.
    setPlan("cli");
    const joined = reasonOf(c,uuid());
    const all = [...await first,await joined];
    assert.deepEqual(all.map(b => b.reason),Array(7).fill("account"));
    assert.equal(spawns() - before,1);
    assert.equal((await reasonOf(c,uuid())).reason,"cli");
    setPlan("business");
    assert.equal((await reasonOf(c,uuid())).business,true);
  } finally { await c.close(); await stopBridge(); }
});

test("reason platform: a win32 host is refused before any CLI is spawned", { skip:!POSIX, timeout:60_000 }, async () => {
  // The preload only lies about the platform for this one bridge process.
  const preload = join(dir,"win32.mjs");
  writeFileSync(preload,'Object.defineProperty(process,"platform",{value:"win32"});\n');
  bridge = await startBridge(["--import",preload]);
  const c = await pairedClient();
  try {
    const before = spawns();
    assert.deepEqual(await reasonOf(c,uuid()),{ ok:true, business:false, reason:"platform" });
    assert.equal(spawns(),before);
  } finally { await c.close(); await stopBridge(); }
});

test("businessAvailable stays a boolean promise, reports reasons via callback, and fails closed on mid-probe changes", { skip:!POSIX, timeout:60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(),"scout-reasons-"));
  const env = scoutFixture(home);
  const probe = async state => {
    setPlan(state);
    let reason; let calls = 0;
    const ok = await businessAvailable(bin,home,env,() => true,r => { calls++; reason = r; });
    return { ok, reason, calls };
  };
  try {
    assert.deepEqual(await probe("business"),{ ok:true, reason:undefined, calls:0 });
    assert.equal(await businessAvailable(bin,home,env),true);
    for (const [state,reason] of [["cli","cli"],["setup","setup"],["account","account"],["otherUser","account"]]) {
      if (state === "otherUser") {
        setPlan(state);
        let r; const ok = await businessAvailable(bin,home,env,() => false,x => { r = x; });
        assert.deepEqual([ok,r],[false,"account"],"bind refused");
      } else assert.deepEqual(await probe(state),{ ok:false, reason, calls:1 },state);
    }
    assert.deepEqual(await probe("crash"),{ ok:false, reason:"timeout", calls:1 });
    // Login file replaced during the probe.
    assert.deepEqual(await probe("mutateAuth"),{ ok:false, reason:"account", calls:1 });
    writeFileSync(join(home,"auth.json"),"{}",{mode:0o600});
    // Profile changed during the probe, early and late.
    for (const state of ["mutateProfileEarly","mutateProfile"]) {
      assert.deepEqual(await probe(state),{ ok:false, reason:"setup", calls:1 },state);
      rmSync(join(home,"AGENTS.md"),{ force:true });
    }
    // Profile problem before spawn: no process, reason setup.
    const before = spawns();
    writeFileSync(join(home,"AGENTS.md"),"private");
    assert.deepEqual(await probe("business"),{ ok:false, reason:"setup", calls:1 });
    assert.equal(spawns(),before);
    rmSync(join(home,"AGENTS.md"));
    // win32 throws before spawn.
    const platform = Object.getOwnPropertyDescriptor(process,"platform");
    try {
      Object.defineProperty(process,"platform",{ value:"win32" });
      assert.deepEqual(await probe("business"),{ ok:false, reason:"platform", calls:1 });
      assert.equal(await businessAvailable(bin,home,env),false);
    } finally { Object.defineProperty(process,"platform",platform); }
    assert.equal(spawns(),before);
    // A throwing callback must not change the answer.
    setPlan("cli");
    assert.equal(await businessAvailable(bin,home,env,() => true,() => { throw Error("boom"); }),false);
  } finally { rmSync(home,{ recursive:true, force:true }); }
});

// ---- scout=later ----------------------------------------------------------

const LISTS = [
  ["/api/sessions","sessions",r => r.id],
  ["/api/search?q=needleword","hits",r => r.sessionId],
  ["/api/tasks","tasks",r => r.sessionId],
  ["/api/audit","events",r => r.sessionId],
];

function seed(sid,title,word) {
  const db = new DatabaseSync(join(dir,"db","db.sqlite"));
  try {
    const now = Date.now();
    db.prepare("INSERT INTO sessions (id,user_email,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(sid,EMAIL,title,now,now);
    db.prepare("INSERT INTO messages (id,session_id,role,content,ts) VALUES (?,?,?,?,?)").run(uuid(),sid,"user","ask " + word,now);
    db.prepare("INSERT INTO messages (id,session_id,role,content,ts,reply_to,turn_status) VALUES (?,?,?,?,?,?,?)").run(uuid(),sid,"assistant","needleword " + word,now + 1,null,"ok");
    db.prepare("INSERT INTO audit_log (id,session_id,assistant_id,ts,tool,summary,status) VALUES (?,?,?,?,?,?,?)").run(uuid(),sid,"a",now + 2,"fixture","step " + word,"done");
  } finally { db.close(); }
}
function getKv(key) {
  const db = new DatabaseSync(join(dir,"db","db.sqlite"));
  try { return db.prepare("SELECT value FROM bridge_kv WHERE key=?").get(key)?.value; } finally { db.close(); }
}
function setKv(key,value) {
  const db = new DatabaseSync(join(dir,"db","db.sqlite"));
  try { db.prepare("UPDATE bridge_kv SET value=? WHERE key=?").run(value,key); } finally { db.close(); }
}

test("scout=later answers at once from unmarked rows, flags only owned hidden Scout chats and starts no CLI", { skip:!POSIX, timeout:90_000 }, async () => {
  // Earlier tests left empty Scout reservations. Start from a world without any.
  const wipe = new DatabaseSync(join(dir,"db","db.sqlite"));
  try { wipe.exec("DELETE FROM bridge_kv WHERE key LIKE 'scout.%'"); } finally { wipe.close(); }
  bridge = await startBridge();
  const c = await pairedClient();
  const later = async path => (await c.call("GET",path + (path.includes("?") ? "&" : "?") + "scout=later")).body;
  const plain = async path => (await c.call("GET",path)).body;
  const normal = uuid(), scoutOwned = uuid(), scoutForeign = uuid();
  try {
    seed(normal,"Normal chat","normalword");
    // A silent CLI: any probe would wait for the 12 s deadline.
    setPlan("silent");
    let n = spawns();
    for (const [path,key,sidOf] of LISTS) {
      const body = await later(path);
      assert.equal(body.ok,true,path);
      assert.ok(body[key].some(r => sidOf(r) === normal),path);
      assert.equal("scoutPending" in body,false,"no Scout chats: " + path);
    }
    assert.equal(spawns(),n,"no CLI process without Scout chats");

    // Reserve two Scout chats through the real access path.
    setPlan("business");
    assert.equal((await reasonOf(c,scoutOwned)).business,true);
    assert.equal((await reasonOf(c,scoutForeign)).business,true);
    seed(scoutOwned,"Scout secret title","scoutword");
    seed(scoutForeign,"Foreign secret title","foreignword");
    // The second Scout chat belongs to another principal.
    setKv("scout.principal.v1:" + scoutForeign,"someone-else");
    // Sanity: with Business confirmed, normal mode shows the owned one.
    for (const [path,key,sidOf] of LISTS) assert.ok((await plain(path))[key].some(r => sidOf(r) === scoutOwned),"visible when confirmed: " + path);

    setPlan("silent");
    n = spawns();
    for (const [path,key,sidOf] of LISTS) {
      const body = await later(path);
      assert.equal(body.scoutPending,true,path);
      const text = JSON.stringify(body);
      for (const s of [scoutOwned,scoutForeign,"secret title","scoutword","foreignword"]) assert.ok(!text.includes(s),"leak " + s + " in " + path);
      assert.ok(body[key].some(r => sidOf(r) === normal),path);
      for (const extra of ["checkpoints","limited","truncated"]) if (extra in body) assert.ok(!JSON.stringify(body[extra]).includes(scoutOwned),extra);
    }
    assert.equal(spawns(),n,"no CLI process with scout=later");
    // Only foreign-principal Scout chats left in the set: nothing is pending.
    const ownedPrincipal = getKv("scout.principal.v1:" + scoutOwned);
    setKv("scout.principal.v1:" + scoutOwned,"someone-else");
    for (const [path] of LISTS) assert.equal("scoutPending" in await later(path),false,"foreign principal: " + path);
    setKv("scout.principal.v1:" + scoutOwned,ownedPrincipal);
    assert.equal(spawns(),n);

    // The flag depends on ownership alone, never on what the request matches.
    const future = Date.now() + 86_400_000;
    assert.deepEqual(await later("/api/search?q=scoutword"),await later("/api/search?q=nowhereatall"));
    assert.deepEqual(await later("/api/search?q=scoutword&limit=1"),await later("/api/search?q=nowhereatall&limit=1"));
    assert.deepEqual(await later("/api/search?q=x"),await later("/api/search?q=scoutword"),"short query");
    assert.equal((await later("/api/search?q=scoutword")).scoutPending,true);
    for (const path of ["/api/tasks","/api/audit"]) {
      const empty = await later(path + "?since=" + future);
      assert.equal(empty.scoutPending,true,path);
      assert.deepEqual(Object.values(empty).filter(Array.isArray),[[]],path + " is empty yet flagged");
    }
    assert.equal((await later("/api/sessions")).scoutPending,true);

    // Without the parameter nothing changes: a probe runs and Scout stays hidden.
    setPlan("account");
    n = spawns();
    for (const [path,key,sidOf] of LISTS) {
      const body = await plain(path);
      assert.equal("scoutPending" in body,false,path);
      assert.ok(!body[key].some(r => sidOf(r) === scoutOwned),path);
      assert.ok(spawns() > n,"normal mode probes: " + path);
      n = spawns();
    }
  } finally { await c.close(); await stopBridge(); }
});

test("scout=later never revokes a verified Scout client; a failing probe without it still does", { skip:!POSIX, timeout:90_000 }, async () => {
  bridge = await startBridge();
  const c = await pairedClient();
  const sid = uuid();
  try {
    setPlan("business");
    assert.equal((await reasonOf(c,sid)).business,true);
    seed(sid,"Scout title","scoutword");
    const watcher = await pairedClient({ sid });
    try {
      const barrier = async () => {
        const start = watcher.frames.length;
        await watcher.send({ type:"ping" });
        await watcher.waitFor(f => f.type === "pong" && watcher.frames.indexOf(f) >= start,"barrier");
      };
      await watcher.send({ type:"attach" });
      await barrier();
      assert.ok(!watcher.frames.some(f => f.type === "error"),"attach verified");
      const locked = () => watcher.frames.some(f => f.type === "scout_locked" || f.type === "scout_invalidated");
      setPlan("silent");
      for (const [path] of LISTS) await c.call("GET",path + (path.includes("?") ? "&" : "?") + "scout=later");
      await barrier();
      assert.equal(locked(),false,"no lock message from scout=later");
      // Control: the same client IS locked when a normal read fails the probe.
      setPlan("otherUser");
      await c.call("GET","/api/sessions");
      await watcher.waitFor(f => f.type === "scout_locked" || f.type === "scout_invalidated","control lock");
    } finally { await watcher.close(); }
  } finally { await c.close(); await stopBridge(); }
});

test("hidden Scout hits never use up the search limit, in messages and in steps", { skip:!POSIX, timeout:90_000 }, async () => {
  bridge = await startBridge();
  const c = await pairedClient();
  const old = await client({ legacy:true });
  const normal = uuid(), scout = uuid();
  const plant = (sid,title,ts) => {
    const db = new DatabaseSync(join(dir,"db","db.sqlite"));
    try {
      db.prepare("INSERT INTO sessions (id,user_email,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(sid,EMAIL,title,ts,ts);
      db.prepare("INSERT INTO messages (id,session_id,role,content,ts) VALUES (?,?,?,?,?)").run(uuid(),sid,"assistant","limitword in " + title,ts);
      db.prepare("INSERT INTO audit_log (id,session_id,assistant_id,ts,tool,summary,status) VALUES (?,?,?,?,?,?,?)").run(uuid(),sid,"a",ts,"fixture","limitword in " + title,"done");
    } finally { db.close(); }
  };
  const first = async (client,path) => { const b = (await client.call("GET",path)).body; return { hit:b.hits[0]?.sessionId, step:b.steps[0]?.sessionId, n:[b.hits.length,b.steps.length], body:b }; };
  try {
    setPlan("business");
    assert.equal((await reasonOf(c,scout)).business,true);
    const now = Date.now();
    plant(normal,"plain chat",now - 5000);
    plant(scout,"scout chat",now);
    const q = "/api/search?q=limitword&limit=1";
    // Confirmed account: the newer Scout hit is first.
    let r = await first(c,q);
    assert.deepEqual([r.hit,r.step],[scout,scout]);
    // scout=later, probe would hang: the plain hit must still come.
    setPlan("silent");
    r = await first(c,q + "&scout=later");
    assert.deepEqual([r.hit,r.step,r.n],[normal,normal,[1,1]]);
    assert.equal(r.body.scoutPending,true);
    // Refused account on the normal path.
    setPlan("account");
    r = await first(c,q);
    assert.deepEqual([r.hit,r.step,r.n],[normal,normal,[1,1]]);
    // A client without scoutLocks.
    r = await first(old,q);
    assert.deepEqual([r.hit,r.step,r.n],[normal,normal,[1,1]]);
    assert.equal("scoutPending" in r.body,false);
  } finally { await old.close(); await c.close(); await stopBridge(); }
});

test("a used-up allowance is named by one fixed sentence; the CLI's own error text never leaves", { skip:!POSIX, timeout:30_000 }, async () => {
  const run = state => new Promise(resolve => {
    setPlan(state);
    guardedScoutStart(bin,dir,profile,{ prompt:"x", sandbox:"read-only", bind:() => true,
      hooks:{ onLine() {}, onActivity() {}, onClose:() => resolve("closed"), onFailure:(message,lost) => resolve({ message, lost:!!lost }) } });
  });
  assert.deepEqual(await run("limit"),{ message:"Scout: Codex usage limit reached.", lost:false });
  assert.deepEqual(await run("otherFailure"),{ message:"Scout could not complete the Codex turn.", lost:false });
});

test("search probes independently of the query and allows older authorized Scout hits", { skip:!POSIX, timeout:90_000 }, async () => {
  bridge = await startBridge();
  const c = await pairedClient();
  const visible = uuid(), hidden = uuid();
  const get = async word => (await c.call("GET","/api/search?limit=1&q=" + word)).body;
  try {
    setPlan("business");
    assert.equal((await reasonOf(c,visible)).business,true);
    seed(visible,"titleword authorized","parityword");
    await sleep(5);
    setPlan("otherUser");
    assert.equal((await reasonOf(c,hidden)).business,true);
    seed(hidden,"titleword hiddenmatch","parityword hiddenmatch");
    setPlan("business");
    const result = await get("parityword");
    assert.equal(result.hits[0]?.sessionId,visible,"older authorized message");
    assert.equal(result.steps[0]?.sessionId,visible,"older authorized step");
    assert.equal((await get("titleword")).sessions[0]?.id,visible,"older authorized title");

    for (const word of ["hiddenmatch","notfoundanywhere"]) {
      // Re-establish the original Business owner and a live Scout subscriber
      // before each lookup so both requests face the same account transition.
      setPlan("business");
      assert.equal((await reasonOf(c,visible)).business,true);
      const watcher = await pairedClient({ sid:visible });
      try {
        await watcher.send({ type:"attach" });
        await watcher.waitFor(f => f.type === "idle","verified attach");
        assert.ok(!watcher.frames.some(f => f.type === "scout_locked" || f.type === "error"));
        setPlan("account");
        const before = spawns();
        const body = await get(word);
        assert.equal(spawns() - before,1,word);
        assert.deepEqual(body,{ ok:true, hits:[], sessions:[], steps:[], truncated:false });
        await watcher.waitFor(f => f.type === "scout_locked" || f.type === "scout_invalidated","lock after " + word);
      } finally { await watcher.close(); }
    }
  } finally { await c.close(); await stopBridge(); }
});

test("invisible Scout rows leave history results and limits unchanged in all three modes", { skip:!POSIX, timeout:90_000 }, async () => {
  bridge = await startBridge();
  const c = await pairedClient();
  const old = await client({ legacy:true });
  const normal = uuid(), hidden = uuid();
  try {
    const since = Date.now();
    seed(normal,"budgetword plain","budgetword");
    // Reserve without creating a row yet. In later mode this keeps the
    // request-independent scoutPending flag the same across both reads.
    setPlan("business");
    assert.equal((await reasonOf(c,hidden)).business,true);
    setPlan("account");
    const modes = [[c,""],[c,"&scout=later"],[old,""]];
    const paths = ["/api/search?limit=1&q=budgetword","/api/tasks?limit=2&since=" + since,"/api/audit?limit=1&since=" + since];
    const read = async ([client,suffix]) => {
      const result = [];
      for (const path of paths) result.push((await client.call("GET",path + suffix)).body);
      return result;
    };
    const baseline = [];
    for (const mode of modes) baseline.push(await read(mode));
    assert.equal(baseline[0][0].hits[0]?.sessionId,normal);
    assert.equal(baseline[0][1].tasks[0]?.sessionId,normal);
    assert.equal(baseline[0][1].limited,false);
    assert.equal(baseline[0][2].events[0]?.sessionId,normal);
    seed(hidden,"budgetword hidden","budgetword");
    const db = new DatabaseSync(join(dir,"db","db.sqlite"));
    try {
      const rows = "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 20001)";
      const ts = Date.now() + 1;
      db.prepare(rows + " INSERT INTO messages (id,session_id,role,content,ts,turn_status) SELECT 'budget-m-'||i,?,'assistant','budgetword',?+i,'ok' FROM n").run(hidden,ts);
      db.prepare(rows + " INSERT INTO audit_log (id,session_id,assistant_id,ts,tool,summary,status) SELECT 'budget-a-'||i,?,'budget-m-'||i,?+i,'fixture','budgetword','done' FROM n").run(hidden,ts);
    } finally { db.close(); }
    for (const [i,mode] of modes.entries()) assert.deepEqual(await read(mode),baseline[i],"mode " + i);
  } finally { await old.close(); await c.close(); await stopBridge(); }
});

test("only the configured owner may reserve and use Scout across paired accounts", { skip:!POSIX, timeout:60_000 }, async () => {
  const other = await generateKeyPair();
  const otherEmail = "other@example.com";
  setPlan("business");
  bridge = await startBridge([], { PAIR_OWNER_EMAIL:otherEmail });
  try {
    const link = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`,{ method:"POST" })).json();
    const p = JSON.parse(Buffer.from(new URL(link.url).hash.slice(1),"base64url").toString());
    bridgeKey = Uint8Array.from(Buffer.from(p.k,"base64url"));
    const pairedOther = await client({
      clientDevice:other,
      pair:{ codeId:Buffer.from(p.i,"base64url"), psk:Buffer.from(p.p,"base64url") },
    });
    await pairedOther.close();
  } finally { await stopBridge(); }

  const configPath = join(dir,"db","automations.json");
  writeFileSync(configPath, JSON.stringify({
    version:1, owner:EMAIL, tz:"Etc/UTC",
    automations:[{ id:"fixture", title:"Fixture", prompt:"Synthetic", schedule:{ time:"03:00", days:[(new Date().getUTCDay() + 3) % 7 + 1] }, windowHours:1 }],
    alerts:{ deliver:[bin] },
  }), { mode:0o600 });
  bridge = await startBridge();
  const sid = uuid(), fresh = uuid();
  const owner = await pairedClient({ sid });
  const denied = await client({ clientDevice:other, sid:fresh });
  const sendPrompt = (c,id) => c.send({
    type:"prompt", engine:"codex", scout:true, content:"Synthetic Scout prompt",
    userMessageId:uuid(), assistantMessageId:id,
  });
  const sessionPath = "/api/sessions/" + sid;
  try {
    const before = spawns();
    assert.equal((await reasonOf(denied,fresh)).business,false);
    assert.equal(getKv("scout.v1:" + fresh),undefined);
    const rejected = uuid();
    await sendPrompt(denied,rejected);
    await denied.waitFor(f => f.type === "error" && f.assistantMessageId === rejected,"rejected turn");
    assert.equal(spawns(),before);
    assert.equal((await reasonOf(owner,sid)).business,true);
    const accepted = uuid();
    await sendPrompt(owner,accepted);
    await owner.waitFor(f => f.type === "error" && f.assistantMessageId === accepted,"fixture turn ends");
    assert.ok((await owner.call("GET",sessionPath + "/messages")).body.messages.some(m => m.content === "Synthetic Scout prompt"));

    for (const [method,suffix,body] of [["GET","/messages"],["PATCH","",{ title:"foreign edit" }],["DELETE",""]]) {
      assert.equal((await denied.call(method,sessionPath + suffix,body)).head.status,403);
    }
    assert.equal((await owner.call("PATCH",sessionPath,{ title:"Owner edit" })).body.ok,true);
    assert.equal((await owner.call("POST","/api/scout/notify",{ enabled:true })).body.enabled,true);
    assert.deepEqual((await denied.call("POST","/api/scout/notify",{ enabled:false })).body,
      { ok:true, available:false, enabled:false, channel:null });
    assert.equal((await owner.call("GET","/api/scout/notify")).body.enabled,true);
  } finally {
    await denied.close(); await owner.close(); await stopBridge();
  }
  try {
    bridge = await startBridge([], { PAIR_OWNER_EMAIL:"" });
    const existing = await pairedClient();
    const foreign = await client({ clientDevice:other });
    try {
      assert.equal((await reasonOf(existing,sid)).business,true,"existing Scout binding");
      assert.ok((await existing.call("GET",sessionPath + "/messages")).body.messages.length);
      assert.equal((await existing.call("GET","/api/search?q=Synthetic")).body.hits[0]?.sessionId,sid);
      assert.equal((await existing.call("GET","/api/scout/notify")).body.enabled,true,"automation owner");
      const draft = uuid();
      const before = spawns();
      assert.equal((await reasonOf(foreign,draft)).business,false,"foreign first binding");
      assert.equal(spawns(),before);
      assert.equal(getKv("scout.v1:" + draft),undefined);
      assert.equal((await existing.call("DELETE",sessionPath)).body.deleted,1);
    } finally { await foreign.close(); await existing.close(); }
  } finally {
    await stopBridge();
    rmSync(configPath,{ force:true });
  }
});

test("emergency stop cancels a running Scout probe and prevents new probes", { skip:!POSIX, timeout:30_000 }, async () => {
  setPlan("silent");
  bridge = await startBridge();
  const c = await pairedClient();
  try {
    const before = spawns();
    const pending = reasonOf(c,uuid());
    for (let i = 0; i < 100 && spawns() === before; i++) await sleep(20);
    assert.equal(spawns(),before + 1);
    await c.call("POST","/api/emergency-stop");
    const result = await Promise.race([pending,sleep(1500).then(() => null)]);
    assert.equal(result?.business,false,"running probe must settle on stop");
    setPlan("business");
    assert.equal((await reasonOf(c,uuid())).business,false);
    assert.equal(spawns(),before + 1);
    await c.call("POST","/api/emergency-release");
    assert.equal((await reasonOf(c,uuid())).business,true);
  } finally { await c.close(); await stopBridge(); setPlan("business"); }
});
