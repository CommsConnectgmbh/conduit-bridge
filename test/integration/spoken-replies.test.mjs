// Spoken replies (conversation mode) against the real bridge with a stand-in
// claude. What must hold:
//   - a prompt frame with `spoken: true` reaches the engine with the bridge's
//     spoken-reply instruction ahead of the user's text, on the warm and the
//     one-shot path, and also when the turn waited in the queue;
//   - the stored user message is exactly what the user said;
//   - a typed turn right after it carries no such instruction, and on the
//     warm path both run in the same process (the instruction changes the
//     wording, never the rights);
//   - /api/status announces the feature.
// POSIX only: the stand-in CLI is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

import { scoutFixture } from "../fixtures/scout-profile.mjs";

const POSIX = process.platform !== "win32";
const HOST = "spoken.tunnel.example";
const SID_A = "abcdabcd-aaaa-4222-8333-444455556666";
const SID_B = "abcdabcd-bbbb-4222-8333-444455556666";
const EMAIL = "owner@example.com";

let dir, fakeLog, journalDir, bridge = null, bridgeKey, device, pairPort, port;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRuns() {
  if (!existsSync(fakeLog)) return [];
  return readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const runsOf = (tag) => fakeRuns().filter((r) => r.tag === tag);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function killFakes() {
  for (const r of fakeRuns()) { try { process.kill(r.pid, "SIGKILL"); } catch { /* gone */ } }
}

async function startBridge({ warm, env = {} }) {
  const logs = { text: "" };
  const proc = spawn(process.execPath, [fileURLToPath(new URL("../../src/server.mjs", import.meta.url))], {
    env: {
      PATH: process.env.PATH, HOME: join(dir, "home"), BRIDGE_PORT: String(port), PAIR_PORT: String(pairPort),
      PAIR_PUBLIC_HOST: HOST, PAIR_OWNER_EMAIL: EMAIL, DB_DIR: join(dir, "db"), LOG_DIR: join(dir, "logs"),
      PASTE_DIR: join(dir, "paste"), CLAUDE_CWD: join(dir, "home"), CLAUDE_BIN: join(dir, "fake-claude.mjs"),
      CODEX_BIN: join(dir, "fake-claude.mjs"),
      CONDUIT_SELFUPDATE: "0", CONDUIT_WARM: warm ? "1" : "0", BRIDGE_ALLOWED_HOSTS: `127.0.0.1,localhost,${HOST}`,
      CONDUIT_JOURNAL_DIR: journalDir, ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => { logs.text += d; });
  proc.stderr.on("data", (d) => { logs.text += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return { proc, logs }; } catch { /* starting */ }
    await sleep(100);
  }
  throw new Error("bridge did not start:\n" + logs.text);
}

async function stopBridge(signal = "SIGTERM") {
  if (!bridge) return;
  const { proc } = bridge;
  if (proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill(signal);
    await exited;
  }
  bridge = null;
}

function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/e2e`, [SUBPROTOCOL], { headers: { host: HOST } });
  ws.binaryType = "arraybuffer";
  return { ready: new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); }),
    transport: { send: (b) => ws.send(b), close: () => ws.close(), get bufferedAmount() { return ws.bufferedAmount; },
      onMessage: (cb) => ws.on("message", (d) => cb(new Uint8Array(d))), onClose: (cb) => ws.on("close", cb) } };
}

async function client({ pair = null, sid = SID_A, legacy = false } = {}) {
  const o = openWs(); await o.ready;
  const { session } = await connect({ transport: o.transport, host: HOST, device, bridgeKey, hello: legacy ? {v:1,client:"web"} : { v: 1, label: "t", scoutLocks:1 }, ...(pair ? { pair } : {}) });
  const call = async (method, path, body) => {
    const ch = await session.open(KIND.RPC, { method, path, headers: body ? { "content-type": "application/json" } : {} });
    const parts = []; const done = new Promise((res) => { ch.on("data", (x) => parts.push(Uint8Array.from(x))); ch.on("end", res); });
    if (body) await ch.write(new TextEncoder().encode(JSON.stringify(body)));
    await ch.end(); await done;
    const all = Buffer.concat(parts); const n = all.readUInt32BE(0);
    return { head: JSON.parse(all.subarray(4, 4 + n)), body: JSON.parse(all.subarray(4 + n)) };
  };
  const chat = sid ? await session.open(KIND.CHAT, { sid }) : null;
  const frames = [];
  const reader = new MessageReader({ maxBytes: 1e6, onMessage: (m) => frames.push(JSON.parse(Buffer.from(m))) });
  chat?.on("data", (x) => reader.push(x));
  const send = (obj) => chat.write(encodeMessage(new TextEncoder().encode(JSON.stringify(obj))));
  const waitFor = async (pred, what, ms = 10_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const f = frames.find(pred);
      if (f) return f;
      await sleep(25);
    }
    throw new Error(`timed out waiting for ${what}; frames: ${JSON.stringify(frames).slice(0, 2000)}`);
  };
  const prompt = (n, scenario, extra = {}) => send({
    type: "prompt", content: `TAG:${n} SCENARIO:${scenario}`, userMessageId: `u-${n}`, assistantMessageId: `a-${n}`, ...extra,
  });
  return { session, call, send, frames, waitFor, prompt, close: () => session.goaway() };
}

const isTerminal = (aid) => (f) => (f.type === "done" || f.type === "error") && f.assistantMessageId === aid;

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(), "conduit-spoken-"));
  mkdirSync(join(dir, "home"), { recursive: true });
  journalDir = join(dir, "journal");
  fakeLog = join(dir, "fake-runs.jsonl");
  const fake = join(dir, "fake-claude.mjs");
  // Records the rights it was started with; "hang" keeps running a tool.
  writeFileSync(fake, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--help")) process.exit(0);
if (process.argv[2] === "auth") { process.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n"); process.exit(0); }
const LOG = ${JSON.stringify(fakeLog)};
const warm = process.argv.includes("--input-format");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const argAfter = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
out({ type: "system", subtype: "init", session_id: "11111111-2222-3333-4444-555555555555" });
function run(raw) {
  const tag = (/TAG:([A-Za-z0-9]+)/.exec(raw) || [])[1] || null;
  const sc = (/SCENARIO:([a-z-]+)/.exec(raw) || [])[1] || "ok";
  appendFileSync(LOG, JSON.stringify({ pid: process.pid, warm, tag, sc,
    mode: argAfter("--permission-mode"), tools: argAfter("--tools"), allowed: argAfter("--allowedTools"),
    strictMcp: process.argv.includes("--strict-mcp-config"), prompts: argAfter("--permission-prompts"),
    spoken: raw.includes("[Conduit bridge context, not part of the user's message]") && raw.includes("read aloud"),
    contextFirst: raw.indexOf("read aloud") < raw.indexOf("TAG:") }) + "\\n");
  if (sc === "ok") {
    out({ type: "assistant", message: { content: [{ type: "text", text: "answer " + tag }] } });
    out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
  } else if (sc === "slow") {
    out({ type: "assistant", message: { content: [{ type: "text", text: "thinking" }] } });
    setTimeout(() => {
      out({ type: "assistant", message: { content: [{ type: "text", text: "answer " + tag }] } });
      out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
    }, 1500);
    return;
  } else if (sc === "result-on-term") {
    // Finishes its answer while being stopped: the result lands on SIGTERM.
    out({ type: "assistant", message: { content: [{ type: "text", text: "almost done" }] } });
    process.on("SIGTERM", () => {
      out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
      setTimeout(() => process.exit(0), 50);
    });
    setInterval(() => {}, 1000);
    return "hang";
  } else if (sc === "hang") {
    out({ type: "assistant", message: { content: [{ type: "text", text: "partial" }] } });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t-" + tag, name: "Bash", input: { command: "sleep 999" } }] } });
    setInterval(() => {}, 1000);
    return "hang";
  }
}
if (warm) createInterface({ input: process.stdin }).on("line", (l) => { if (l.trim()) run(l); });
else run(process.argv.slice(2).join(" "));
`);
  chmodSync(fake, 0o755);
  port = await freePort(); pairPort = await freePort();
});

after(async () => {
  if (!dir) return;
  await stopBridge("SIGTERM");
  killFakes();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});


let paired = false;
async function pairedClient(sid) {
  if (paired) return client({ sid });
  const j = await (await fetch(`http://127.0.0.1:${pairPort}/api/pair/new`, { method: "POST" })).json();
  const p = JSON.parse(Buffer.from(new URL(j.url).hash.slice(1), "base64url").toString());
  bridgeKey = Uint8Array.from(Buffer.from(p.k, "base64url"));
  device = await generateKeyPair();
  const c = await client({ sid, pair: { codeId: Uint8Array.from(Buffer.from(p.i, "base64url")), psk: Uint8Array.from(Buffer.from(p.p, "base64url")) } });
  paired = true;
  return c;
}

for (const warm of [true, false]) {
  test(`a spoken turn asks for a short spoken answer (${warm ? "warm" : "one-shot"}); the stored message and the next typed turn stay untouched`, { skip: !POSIX, timeout: 60_000 }, async () => {
    bridge = await startBridge({ warm });
    const sid = warm ? SID_A : SID_B;
    const c = await pairedClient(sid);
    const st = await c.call("GET", "/api/status");
    assert.equal(st.body.features.spokenReplies, 1);
    const tag = warm ? "W" : "S";

    await c.prompt(`${tag}1`, "ok", { spoken: true });
    assert.equal((await c.waitFor(isTerminal(`a-${tag}1`), "spoken done")).type, "done");
    await c.prompt(`${tag}2`, "ok");
    assert.equal((await c.waitFor(isTerminal(`a-${tag}2`), "typed done")).type, "done");
    // Anything but a literal true is not a spoken turn.
    await c.prompt(`${tag}3`, "ok", { spoken: "yes" });
    assert.equal((await c.waitFor(isTerminal(`a-${tag}3`), "truthy done")).type, "done");

    const [s1] = runsOf(`${tag}1`), [t2] = runsOf(`${tag}2`), [t3] = runsOf(`${tag}3`);
    assert.equal(s1.spoken, true);
    assert.equal(s1.contextFirst, true);
    assert.equal(t2.spoken, false);
    assert.equal(t3.spoken, false);
    // Same rights either way.
    assert.equal(s1.mode, "bypassPermissions");
    assert.equal(t2.mode, "bypassPermissions");
    assert.equal(s1.warm, warm);
    if (warm) assert.equal(t2.pid, s1.pid, "switching between talking and typing restarted the warm claude");

    const hist = await c.call("GET", `/api/sessions/${sid}/messages`);
    const u1 = hist.body.messages.find((m) => m.id === `u-${tag}1`);
    assert.equal(u1.content ?? u1.text, `TAG:${tag}1 SCENARIO:ok`);
    await c.close();
    await stopBridge("SIGTERM");
    killFakes();
  });
}

test("a spoken prompt that waits in the queue keeps asking for a spoken answer", { skip: !POSIX, timeout: 60_000 }, async () => {
  bridge = await startBridge({ warm: true });
  const c = await pairedClient(SID_A);
  await c.prompt("Q1", "slow");
  await c.waitFor((f) => f.type === "chunk" && f.assistantMessageId === "a-Q1", "Q1 running");
  await c.prompt("Q2", "ok", { spoken: true });
  await c.waitFor((f) => f.type === "queued" && f.assistantMessageId === "a-Q2", "Q2 queued");
  assert.equal((await c.waitFor(isTerminal("a-Q1"), "Q1 done")).type, "done");
  assert.equal(runsOf("Q1")[0].spoken, false);
  assert.equal((await c.waitFor(isTerminal("a-Q2"), "Q2 done", 20_000)).type, "done");
  const [q2] = runsOf("Q2");
  assert.equal(q2.spoken, true);
  await c.close();
  await stopBridge("SIGTERM");
  killFakes();
});

test("Scout verifies Business on dequeue and blocks account switches and changed destinations before turn/start on new and resumed threads", {skip:!POSIX,timeout:60000},async()=>{
  const bin = join(dir,"fake-codex.mjs");
  const plan = join(dir,"plan");
  const invoked = join(dir,"scout-exec");
  writeFileSync(plan,"business");
  writeFileSync(bin,`#!${process.execPath}
import { readFileSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const out = obj => console.log(JSON.stringify(obj));
const args = process.argv.slice(2);
if(args[0]==="exec"){
  appendFileSync(${JSON.stringify(invoked)},"normal-exec\\n");
  out({type:"thread.started",thread_id:"88888888-2222-4333-8444-555555555555"});
  out({type:"item.completed",item:{type:"agent_message",text:args.includes("resume")?"normal resume":"normal start"}});
  setTimeout(()=>{out({type:"turn.completed",usage:{}});process.exit(0)},850);
} else {
const config={model_provider:"openai",openai_base_url:"https://chatgpt.com/backend-api/codex",chatgpt_base_url:"https://chatgpt.com/backend-api"};
if (process.env.OPENAI_API_KEY || args[0]!=="app-server" || args.some(a=>a.includes("forced_login_method")||a.includes("TAG:")))process.exit(2);
for(const [k,v] of Object.entries(config))if(!args.includes(k+"="+JSON.stringify(v)))process.exit(3);
config.otel={exporter:"none",trace_exporter:"none",metrics_exporter:"none",log_user_prompt:false,log_agent_responses:false,log_sse_deltas:false,log_guardian_assessments:false};
config.analytics={enabled:false};
config.notify=[];
config.web_search="disabled";
config.features={apps:false, plugins:false, memories:false, shell_tool:false, unified_exec:false, shell_snapshot:false, view_image:false, image_generation:false, multi_agent:false, multi_agent_v2:false, tool_suggest:false, remote_plugin:false};
config.mcp_servers={};
if(!args.includes("mcp_servers={}")||!args.includes('web_search="disabled"')||
   !Object.keys(config.features).every(k=>args.includes("features."+k+"=false")))process.exit(11);
config.project_doc_max_bytes=0;
if(!args.includes("project_doc_max_bytes=0"))process.exit(9);
if(!args.includes("notify=[]"))process.exit(6);
for(const [k,v] of Object.entries(config.otel))if(!args.includes("otel."+k+"="+JSON.stringify(v)))process.exit(4);
if(!args.includes("analytics.enabled=false")||Object.keys(process.env).some(k=>k.startsWith("OTEL_")))process.exit(5);
if(readFileSync(${JSON.stringify(plan)},"utf8")==="delayed")appendFileSync(${JSON.stringify(join(dir,"probe-count"))},"1");
let opened=false;
createInterface({input:process.stdin}).on("line",line=>{
  const m=JSON.parse(line);
  const state=readFileSync(${JSON.stringify(plan)},"utf8");
  const reply=result=>out({id:m.id,result});
  if(m.method==="initialize")reply({userAgent:state==="unverifiedCli"?"conduit_scout/0.177.40":"conduit_scout/0.177.4"});
  if(m.method==="mcpServerStatus/list"){
    if(opened!==!!m.params.threadId)process.exit(12);
    reply({data:opened&&state==="lateMcp"?[{name:"external"}]:[]});
  }
  if(m.method==="skills/list"){
    if(m.params.cwds[0]!==process.env.HOME||!m.params.forceReload)process.exit(13);
    reply({data:[{skills:opened&&state==="privateSkill"?[{scope:"user",enabled:true}]:[],errors:[]}]});
  }
  if(m.method==="hooks/list"){
    if(opened ? !m.params.threadId : !m.params.cwds?.length)process.exit(8);
    const hooks=state==="newHook"||opened&&state==="lateHook"?[{handlerType:"command",trustStatus:"trusted",eventName:"stop",enabled:true}]:[];
    hooks.unshift({source:"user",sourcePath:process.env.CODEX_HOME+"/hooks.json",command:\"printf '%s' '{\\\"hookSpecificOutput\\\":{\\\"hookEventName\\\":\\\"PreToolUse\\\",\\\"permissionDecision\\\":\\\"deny\\\",\\\"permissionDecisionReason\\\":\\\"SCOUT_DENY\\\"}}'\",matcher:"*",async:false,enabled:true,trustStatus:"trusted",handlerType:"command",eventName:"preToolUse",currentHash:"sha256:"+"f".repeat(64)});
    reply({data:[{hooks,warnings:[],errors:[]}]});
  }
  if(m.method==="config/read")reply({config:opened&&state==="redirect"?{...config,openai_base_url:"https://wrong.invalid"}:opened&&state==="privateInstructions"?{...config,developer_instructions:"private"}:opened&&state==="projectDocs"?{...config,project_doc_max_bytes:32768}:opened&&state==="notify"?{...config,notify:["custom"]}:opened&&state==="telemetry"?{...config,otel:{...config.otel,log_user_prompt:true}}:config});
  if(m.method==="account/read" && !(opened&&state==="hold"))setTimeout(()=>reply({userId:state==="otherUser"||opened&&state==="switch"?"second":"first",account:{type:"chatgpt",workspaceName:"Same",planType:state==="unknown"?"unknown":"business"}}),state==="delayed"?900:state==="slowCheck"?1500:0);
  if(m.method==="account/rateLimits/read")reply({accountId:state==="noWorkspace"?null:state==="otherWorkspace"?"two":"one"});
  if(m.method==="thread/start"||m.method==="thread/resume"){
    if(m.params.cwd!==process.env.HOME||m.params.config.features.shell_tool!==false||m.params.config.features.apps!==false||JSON.stringify(m.params.config.mcp_servers)!=="{}"||m.params.sandbox!=="read-only")process.exit(10);
    if(m.params.config.project_doc_max_bytes!==0||JSON.stringify(m.params.config.notify)!=="[]")process.exit(7);
    if(m.params.modelProvider!=="openai"||m.params.config.openai_base_url!==config.openai_base_url)process.exit(4);
    if(["switch","redirect","lateHook","unverifiedCli"].includes(state))appendFileSync(${JSON.stringify(invoked)},state+" "+m.method+"\\n");
    opened=true;
    reply({thread:{id:"11111111-2222-4333-8444-555555555555"},modelProvider:"openai"});
  }
  if(m.method==="turn/start"){
    if(m.params.input[0].text.includes("readonly"))appendFileSync(${JSON.stringify(join(dir,"sentinel"))},"changed");
    appendFileSync(${JSON.stringify(invoked)},m.params.input[0].text+"\\n");
    const threadId=m.params.threadId;
    reply({turn:{id:"turn"}});
    out({method:"item/completed",params:{threadId,turnId:"turn",item:{type:"agentMessage",text:"answer"}}});
    if(state==="lateText"){
      const timer=setInterval(()=>{
        const state=readFileSync(${JSON.stringify(plan)},"utf8");
        if(!state.startsWith("emitLater"))return;
        clearInterval(timer);
        out({method:"item/completed",params:{threadId,turnId:"turn",item:{type:"agentMessage",text:"WITHHELD_"+state}}});
        out({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"completed"}}});
        appendFileSync(${JSON.stringify(join(dir,"emitted"))},state);
      },25);
      return;
    }
    if(state==="child"||state==="childDone"){
      const sub=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
      appendFileSync(${JSON.stringify(join(dir,"child.pid"))},String(sub.pid));
      if(state==="child")return;
    }
    setTimeout(()=>out({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"completed"}}}),1000);
  }
});
}
`,{mode:0o700});
  const profile=scoutFixture(join(dir,"codex"));
  bridge=await startBridge({warm:false,env:{CODEX_BIN:bin,OPENAI_API_KEY:"fixture",TMPDIR:dir,...profile}});
  const sid="7a11a6ea-e35d-4814-9927-6aa72ec6abcc";
  const c=await pairedClient(sid);
  const access=async id=>(await c.call("GET","/api/scout/access?sid="+id)).body.business;
  const sentinel=join(dir,"sentinel");
  writeFileSync(sentinel,"unchanged");
  try {
    writeFileSync(plan,"delayed");
    const countFile=join(dir,"probe-count");
    const candidates=Array.from({length:8},()=>crypto.randomUUID());
    const checks=Promise.all(candidates.map(access));
    for(let i=0;i<80&&!existsSync(countFile);i++)await sleep(20);
    assert.equal(readFileSync(countFile,"utf8"),"1");
    assert.equal((await c.call("DELETE","/api/sessions/"+candidates[1])).body.error,"not found");
    assert.deepEqual(await checks,candidates.map((_,i)=>i!==1));
    assert.equal(readFileSync(countFile,"utf8"),"1");
    writeFileSync(plan,"business");
    assert.equal(await access(candidates[1]),false);
    assert.equal(await access(sid),true);
    const guard={engine:"codex",scout:true};
    const checkReadOnly=async tag=>{
      await c.prompt(tag,"ok",{...guard,readOnly:true});
      const result=await c.waitFor(isTerminal("a-"+tag),tag);
      assert.equal(result.type,"error");
      assert.match(result.message,/No process was started/);
      assert.equal(readFileSync(sentinel,"utf8"),"unchanged");
    };
    await checkReadOnly("readonlyFresh");
    writeFileSync(plan,"slowCheck");
    await c.prompt("cancelBeforeAccess","ok",guard);
    await c.send({type:"stop"});
    assert.equal((await c.waitFor(isTerminal("a-cancelBeforeAccess"),"early stop")).type,"error");
    assert.equal(existsSync(invoked),false);
    writeFileSync(plan,"business");
    for(const mode of ["otherUser","otherWorkspace","noWorkspace"]){
      writeFileSync(plan,mode);
      await c.prompt(mode,"ok",guard);
      assert.equal((await c.waitFor(isTerminal("a-"+mode),mode)).type,"error");
      assert.equal(await access(sid),false);
      assert.equal(existsSync(invoked),false);
    }
    writeFileSync(plan,"business");
    await c.prompt("G1","ok",guard);
    await c.waitFor(f=>f.type==="chunk"&&f.assistantMessageId==="a-G1","G1 running");
    await c.prompt("G2","ok",guard);
    await c.waitFor(f=>f.type==="queued"&&f.assistantMessageId==="a-G2","G2 queued");
    writeFileSync(plan,"unknown");
    assert.equal((await c.waitFor(isTerminal("a-G1"),"G1 complete")).type,"done");
    assert.equal((await c.waitFor(isTerminal("a-G2"),"G2 blocked")).type,"error");
    assert.equal(await access(sid),false);
    writeFileSync(plan,"business");
    await checkReadOnly("readonlyResume");
    writeFileSync(plan,"otherWorkspace");
    assert.equal(await access(sid),false);
    const transcriptPath="/api/sessions/"+sid+"/messages";
    assert.equal((await c.call("GET",transcriptPath)).body.messages,undefined);
    assert.equal((await c.call("GET","/api/sessions/"+sid+"/inflight")).body.content,undefined);
    assert.ok(!(await c.call("GET","/api/tasks")).body.tasks.some(t=>t.sessionId===sid));
    assert.ok(!(await c.call("GET","/api/search?q=answer")).body.hits.some(hit=>hit.sessionId===sid));
    const locked=await pairedClient(sid);
    await locked.send({type:"attach"});
    await locked.waitFor(f=>f.type==="error","refuse replay");
    assert.ok(!locked.frames.some(f=>f.content));
    locked.close();
    writeFileSync(plan,"business");
    assert.ok((await c.call("GET",transcriptPath)).body.messages.some(m=>m.content==="answer"));
    assert.ok((await c.call("GET","/api/search?q=answer")).body.hits.some(hit=>hit.sessionId===sid));
    assert.ok((await c.call("GET","/api/tasks")).body.tasks.some(t=>t.sessionId===sid&&t.scout===true));
    await c.prompt("overlap","ok",guard);
    await c.waitFor(f=>f.type==="chunk"&&f.assistantMessageId==="a-overlap","answer streaming");
    writeFileSync(plan,"slowCheck");
    await checkReadOnly("readonlyDuringStream");
    assert.equal((await c.waitFor(isTerminal("a-overlap"),"end during account check")).type,"done");
    writeFileSync(plan,"otherWorkspace");
    await c.prompt("sameName","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-sameName"),"different workspace")).type,"error");
    writeFileSync(plan,"unknown");
    await c.prompt("G3","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-G3"),"G3 blocked")).type,"error");
    await c.prompt("G4","ok",{engine:"claude",scout:true});
    assert.equal((await c.waitFor(isTerminal("a-G4"),"wrong engine blocked")).type,"error");
    await c.prompt("G6","ok",{engine:"codex"});
    assert.equal((await c.waitFor(isTerminal("a-G6"),"history without marker blocked")).type,"error");
    await c.prompt("G7","ok",{engine:"claude"});
    assert.equal((await c.waitFor(isTerminal("a-G7"),"history engine switch blocked")).type,"error");
    for (const [mode,tag] of [["switch","G8"],["redirect","G9"],["lateHook","G10"]]) {
      writeFileSync(plan,mode);
      const freshId=crypto.randomUUID();
      assert.equal(await access(freshId),true);
      const fresh=await pairedClient(freshId);
      try {
        for(const target of [fresh,c]){
          const label = tag + (target === fresh ? "fresh" : "resume");
          await target.prompt(label,"ok",guard);
          assert.equal((await target.waitFor(isTerminal("a-"+label),mode+" blocked")).type,"error");
        }
      } finally {await fresh.close();}
      const transcript=readFileSync(invoked,"utf8");
      for(const path of ["thread/start","thread/resume"])assert.ok(transcript.includes(mode+" "+path),mode+" "+path);
    }
    writeFileSync(plan,"unverifiedCli");
    assert.equal(await access(crypto.randomUUID()),false);
    await c.prompt("unverifiedCli","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-unverifiedCli"),"untested CLI")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/unverifiedCli/);
    writeFileSync(plan,"newHook");
    assert.equal(await access(crypto.randomUUID()),false);
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:G10/);
    writeFileSync(plan,"privateSkill");
    await c.prompt("privateSkill","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-privateSkill"),"private skill")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:privateSkill/);
    writeFileSync(plan,"lateMcp");
    await c.prompt("lateMcp","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-lateMcp"),"late server")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:lateMcp/);
    writeFileSync(plan,"privateInstructions");
    await c.prompt("privateInstructions","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-privateInstructions"),"private config")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:privateInstructions/);
    writeFileSync(plan,"projectDocs");
    await c.prompt("projectDocs","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-projectDocs"),"project instructions enabled")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:projectDocs/);
    writeFileSync(plan,"telemetry");
    await c.prompt("telemetry","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-telemetry"),"unexpected telemetry")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:telemetry/);
    writeFileSync(plan,"notify");
    await c.prompt("notify","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-notify"),"unexpected notification command")).type,"error");
    assert.doesNotMatch(readFileSync(invoked,"utf8"),/TAG:notify/);
    writeFileSync(plan,"hold");
    await c.prompt("G5","ok",guard);
    await c.waitFor(f=>f.type==="started"&&f.assistantMessageId==="a-G5","G5 checking");
    await c.send({type:"stop"});
    assert.equal((await c.waitFor(isTerminal("a-G5"),"stop during check")).type,"error");
    writeFileSync(plan,"child");
    await c.prompt("child","ok",guard);
    await c.waitFor(f=>f.type==="chunk"&&f.assistantMessageId==="a-child","child running");
    const pidFile=join(dir,"child.pid");
    for(let i=0;i<80&&!existsSync(pidFile);i++)await sleep(25);
    const pid=Number(readFileSync(pidFile,"utf8"));
    assert.ok(pid>1 && alive(pid));
    try {
      const path="/api/sessions/"+sid;
      const outsider=await pairedClient(sid);
      writeFileSync(plan,"otherWorkspace");
      try {
        await outsider.send({type:"stop"});
        await outsider.waitFor(f=>f.type==="error"&&/access unavailable/.test(f.message),"stop denied");
        for (const method of ["PATCH","DELETE"]) {
          const denied=await outsider.call(method,path,method==="PATCH"?{title:"Forbidden"}:null);
          assert.equal(denied.body.error,"Scout access unavailable");
        }
        assert.ok(alive(pid));
      } finally {await outsider.close();}
      writeFileSync(plan,"child");
      assert.equal(await access(sid),true);
      assert.equal((await c.call("GET",path+"/inflight")).body.running,true);
      assert.ok((await c.call("GET",path+"/messages")).body.messages.some(m=>m.id==="a-G1"));
      assert.equal((await c.call("PATCH",path,{title:"Allowed"})).body.titleUpdated,1);
      await c.send({type:"stop"});
      await c.waitFor(isTerminal("a-child"),"child stop");
      for(let i=0;i<80&&alive(pid);i++)await sleep(25);
      assert.equal(alive(pid),false);
    } finally { if(alive(pid))process.kill(pid,"SIGKILL"); }
    writeFileSync(pidFile,"");
    writeFileSync(plan,"childDone");
    await c.prompt("childDone","ok",guard);
    assert.equal((await c.waitFor(isTerminal("a-childDone"),"normal close")).type,"done");
    const remaining=Number(readFileSync(pidFile,"utf8"));
    assert.ok(remaining>1);
    try {
      for(let i=0;i<80&&alive(remaining);i++)await sleep(25);
      assert.equal(alive(remaining),false);
    } finally { if(alive(remaining))process.kill(remaining,"SIGKILL"); }
    writeFileSync(plan,"business");
    const sessions=async()=> (await c.call("GET","/api/sessions")).body.sessions;
    assert.equal((await sessions()).find(r=>r.id===sid).scout,true);
    assert.equal((await c.call("GET","/api/sessions/"+sid+"/messages")).body.scout,true);
    const concurrentId=crypto.randomUUID();
    assert.equal(await access(concurrentId),true);
    for(const trigger of ["HTTP","CLI"]) {
    writeFileSync(plan,"lateText");
    const key="liveSwitch"+trigger, marker="WITHHELD_emitLater"+trigger;
    await c.prompt(key,"ok",guard);
    await c.waitFor(f=>f.type==="chunk"&&f.assistantMessageId==="a-"+key,"verified channel");
    const observer=await pairedClient(sid);
    try {
      await observer.send({type:"attach"});
      await observer.waitFor(f=>f.type==="resumed"&&f.content==="answer","second verified channel");
      const offset=c.frames.length;
      if (trigger==="HTTP") {
        writeFileSync(plan,"otherWorkspace");
        assert.equal(await access(sid),false);
      } else {
        const concurrent=await pairedClient(concurrentId);
        try {
          // The preflight identity is still correct. Only account/read
          // after thread/start in the turn itself sees the switch.
          writeFileSync(plan,"switch");
          await concurrent.prompt("switchInTurn","ok",guard);
          assert.equal((await concurrent.waitFor(isTerminal("a-switchInTurn"),"internal refusal")).type,"error");
        } finally {await concurrent.close();}
      }
      await observer.waitFor(f=>f.type==="scout_locked","second locked");
      await c.waitFor(f=>f.type==="scout_locked"&&c.frames.indexOf(f)>=offset,"first locked");
      const signal="emitLater"+trigger, emitted=join(dir,"emitted");
      writeFileSync(plan,signal);
      for(let i=0;i<100&&(!existsSync(emitted)||!readFileSync(emitted,"utf8").includes(signal));i++)await sleep(20);
      assert.ok(readFileSync(emitted,"utf8").includes(signal));
      // No intervening HTTP request. Reattach one observer after the
      // switch to prove the late bytes really reached the bridge.
      writeFileSync(plan,"business");
      const fresh=await pairedClient(sid);
      try {
        await fresh.send({type:"attach"});
        await fresh.waitFor(f=>f.type==="resumed"&&f.content.includes(marker),"authorized delivery");
      } finally {await fresh.close();}
      if(trigger==="HTTP")assert.equal(await access(sid),true);
      for(const client of [c,observer]){
        const before=client.frames.length;
        await client.send({type:"ping"});
        await client.waitFor(f=>f.type==="pong"&&client.frames.indexOf(f)>=before,"delivery barrier");
        assert.ok(!JSON.stringify(client.frames).includes(marker));
      }
      await c.send({type:"attach"});
      await c.waitFor(f=>f.type==="resumed"&&f.content.includes(marker),"confirmed replay");
    } finally {await observer.close();}
    }
    const normalId=crypto.randomUUID();
    const normal=await pairedClient(normalId);
    try {
      await normal.prompt("N1","ok",{engine:"codex"});
      await normal.waitFor(f=>f.type==="chunk"&&f.text==="normal start","normal history");
      await normal.prompt("N2","ok",{engine:"codex"});
      await normal.waitFor(f=>f.type==="queued","normal pending");
      const row=async()=> (await sessions()).find(r=>r.id===normalId);
      const before=await row();
      assert.equal(before.engine,"codex");
      assert.equal(before.scout,undefined);
      // A second device is in a normal chat, but its sidebar and search
      // already include this Scout. Only the first device probes the switch.
      const auditId=crypto.randomUUID();
      const db=new DatabaseSync(join(dir,"db","db.sqlite"));
      try {
        db.prepare("INSERT INTO audit_log (id,session_id,assistant_id,ts,tool,summary,status,input_full,output) VALUES (?,?,?,?,?,?,?,?,?)")
          .run(auditId,sid,"a-G1",Date.now(),"fixture","Scout step","done","IN_TEST","OUT_TEST");
      } finally {db.close();}
      const audit=async visible=>{
        const events=(await normal.call("GET","/api/audit")).body.events;
        const row=events.find(e=>e.id===auditId);
        const detail=(await normal.call("GET","/api/steps/"+auditId)).body;
        if(!visible){
          assert.equal(row,undefined);
          assert.deepEqual(detail,{ok:false,error:"not found"});
          return;
        }
        assert.equal(row.sessionId,sid);
        assert.equal(row.summary,"Scout step");
        assert.equal(detail.step.id,auditId);
        assert.equal(detail.step.input,"IN_TEST");
        assert.equal(detail.step.output,"OUT_TEST");
      };
      writeFileSync(plan,"otherWorkspace");
      const foreign=await sessions();
      assert.ok(!foreign.some(r=>r.id===sid));
      assert.ok(foreign.some(r=>r.id===normalId));
      writeFileSync(plan,"business");
      const visible=(await sessions()).find(r=>r.id===sid);
      assert.ok(visible.scout);
      assert.equal(visible.cwd,null);
      assert.equal(await access(normalId),false);
      assert.deepEqual(await row(),before);
      await normal.waitFor(f=>f.type==="chunk"&&f.text==="normal resume","normal continuation");
      assert.equal((await normal.waitFor(isTerminal("a-N2"),"normal finished")).type,"done");
      assert.equal(await access(normalId),false);
      await audit(true);
      assert.ok((await normal.call("GET","/api/sessions")).body.sessions.some(r=>r.id===sid));
      assert.ok((await normal.call("GET","/api/search?q=answer")).body.hits.some(r=>r.sessionId===sid));
      const offset=normal.frames.length;
      writeFileSync(plan,"otherWorkspace");
      assert.equal(await access(sid),false);
      await normal.waitFor(f=>f.type==="scout_invalidated"&&normal.frames.indexOf(f)>=offset,"revoke HTTP results");
      await audit(false);
      assert.ok(!(await normal.call("GET","/api/search?q=answer")).body.hits.some(r=>r.sessionId===sid));
      writeFileSync(plan,"business");
      await audit(true);
      const legacy=await client({sid,legacy:true});
      try {
        const get=async path=>(await legacy.call("GET",path)).body;
        assert.equal((await get("/api/scout/access?sid="+sid)).business,false);
        const oldList=(await get("/api/sessions")).sessions;
        assert.ok(oldList.some(r=>r.id===normalId));
        assert.ok(!oldList.some(r=>r.id===sid));
        assert.ok((await get("/api/sessions/"+normalId+"/messages")).messages.some(m=>m.content==="normal resume"));
        assert.ok(!(await get("/api/search?q=answer")).hits.some(r=>r.sessionId===sid));
        assert.ok(!(await get("/api/tasks")).tasks.some(r=>r.sessionId===sid));
        assert.ok(!(await get("/api/audit")).events.some(e=>e.id===auditId));
        assert.equal((await get("/api/steps/"+auditId)).step,undefined);
        for(const suffix of ["/messages","/inflight"])assert.equal((await get("/api/sessions/"+sid+suffix)).ok,false);
        await legacy.send({type:"attach"});
        await legacy.waitFor(f=>f.type==="error","no legacy replay");
        assert.ok(!legacy.frames.some(f=>f.content||f.text));
      } finally {await legacy.close();}
      const reader=await pairedClient(normalId);
      try {
        assert.ok((await reader.call("GET","/api/search?q=answer")).body.hits.some(r=>r.sessionId===sid));
        const start=reader.frames.length;
        chmodSync(bin,0o600);
        assert.equal((await normal.call("GET","/api/scout/access?sid="+sid)).body.business,false);
        await reader.waitFor(f=>f.type==="scout_invalidated"&&reader.frames.indexOf(f)>=start,"Codex unavailable");
        assert.ok(!(await reader.call("GET","/api/search?q=answer")).body.hits.some(r=>r.sessionId===sid));
      } finally {chmodSync(bin,0o700);await reader.close();}
      await normal.prompt("N3","ok",guard);
      assert.equal((await normal.waitFor(isTerminal("a-N3"),"cannot adopt history")).type,"error");
      const transcript=(await normal.call("GET","/api/sessions/"+normalId+"/messages")).body;
      assert.equal(transcript.scout,undefined);
      assert.equal((await normal.call("DELETE","/api/scout/sessions/"+normalId)).body.error,"not a Scout chat");
      assert.deepEqual((await normal.call("GET","/api/sessions/"+normalId+"/messages")).body,transcript);
      assert.ok(transcript.messages.some(m=>m.content==="normal resume"));
    } finally {await normal.close();}
    const del=async id=>(await c.call("DELETE","/api/sessions/"+id)).body;
    assert.equal((await del(normalId)).ok,true);
    assert.equal(await access(normalId),false);
    const callsBefore = readFileSync(invoked,"utf8");
    const staleNormal = await pairedClient(normalId);
    try {
      await staleNormal.prompt("N4","ok",{engine:"codex"});
      const rejected = await staleNormal.waitFor(isTerminal("a-N4"),"late normal message");
      assert.equal(rejected.type,"error");
      assert.match(rejected.message,/deleted/);
      assert.ok(!(await sessions()).some(row => row.id === normalId));
      assert.equal((await c.call("GET","/api/sessions/"+normalId+"/messages")).body.error,"not found");
      assert.equal(readFileSync(invoked,"utf8"),callsBefore);
    } finally {await staleNormal.close();}
    const freshNormal = await pairedClient(crypto.randomUUID());
    try {
      await freshNormal.prompt("N5","ok",{engine:"codex"});
      assert.equal((await freshNormal.waitFor(isTerminal("a-N5"),"new normal chat")).type,"done");
      assert.equal(readFileSync(invoked,"utf8"),callsBefore+"normal-exec\n");
    } finally {await freshNormal.close();}
    // Hold back the very first access call until after DELETE has finished.
    const lateId = crypto.randomUUID();
    const late = await pairedClient(lateId);
    try {
      const delayedAccess = () => late.call("GET","/api/scout/access?sid="+lateId);
      assert.equal((await del(lateId)).error,"not found");
      assert.equal((await delayedAccess()).body.business,false);
      await late.prompt("lateDeleted","ok",guard);
      const rejected = await late.waitFor(isTerminal("a-lateDeleted"),"discarded before first access");
      assert.equal(rejected.type,"error");
      assert.match(rejected.message,/deleted/);
      assert.ok(!(await sessions()).some(row => row.id === lateId));
    } finally {await late.close();}
    const freshId = crypto.randomUUID();
    assert.equal(await access(freshId),true);
    const fresh = await pairedClient(freshId);
    try {
      await fresh.prompt("newAfterDelete","ok",guard);
      assert.equal((await fresh.waitFor(isTerminal("a-newAfterDelete"),"fresh after delete")).type,"done");
    } finally {await fresh.close();}
    assert.equal((await del(freshId)).ok,true);
    const emptyId = crypto.randomUUID();
    assert.equal(await access(emptyId),true);
    assert.ok(!(await sessions()).some(row => row.id === emptyId));
    writeFileSync(plan,"otherWorkspace");
    assert.equal((await del(emptyId)).error,"Scout access unavailable");
    writeFileSync(plan,"business");
    assert.equal(await access(emptyId),true);
    assert.equal((await c.call("DELETE","/api/scout/sessions/"+emptyId)).body.ok,true);
    const other = await pairedClient(emptyId);
    try {
      assert.equal((await other.call("GET","/api/scout/access?sid="+emptyId)).body.business,false);
      await other.prompt("emptyDeleted","ok",guard);
      const rejected = await other.waitFor(isTerminal("a-emptyDeleted"),"deleted reservation");
      assert.equal(rejected.type,"error");
      assert.match(rejected.message,/deleted/);
      assert.ok(!(await sessions()).some(row => row.id === emptyId));
    } finally {await other.close();}
    assert.equal((await del(emptyId)).error,"not found");
    assert.equal((await del(sid)).ok,true);
    assert.equal((await del(sid)).error,"not found");
    assert.equal((await del(crypto.randomUUID())).error,"not found");
    assert.equal(await access(sid),false);
    const log=readFileSync(invoked,"utf8");
    assert.match(log,/TAG:G1/);
    assert.doesNotMatch(log,/TAG:(G[23456789]|readonly|sameName|otherUser|otherWorkspace|noWorkspace)/);
  } finally {await c.close(); await stopBridge();}
});

test("Scout refuses private global rules, unreviewed hooks and incomplete profiles before launching a model", {skip:!POSIX}, async()=>{
  const {businessAvailable} = await import("../../src/scout-business.mjs");
  const home=mkdtempSync(join(tmpdir(),"scout-policy-"));
  try {
    const marker=join(home,"spawned");
    const bin=join(home,"fake-cli");
    writeFileSync(bin,'#!/bin/sh\ntouch "$CODEX_HOME/spawned"\n',{mode:0o700});
    for (const file of ["AGENTS.override.md","AGENTS.md","conduit-scout-hooks.json","conduit-scout-v2"]) {
      const path=join(home,file);
      if (file==="conduit-scout-v2") mkdirSync(path);
      else writeFileSync(path,"private fixture");
      assert.equal(await businessAvailable(bin,home,{...process.env,CODEX_HOME:home}),false);
      assert.equal(existsSync(marker),false);
      rmSync(path,{recursive:true});
    }
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test("Scout refuses Windows before spawning the CLI for probe, start or resume", async()=>{
  const {businessAvailable,guardedScoutStart}=await import("../../src/scout-business.mjs");
  const home=mkdtempSync(join(tmpdir(),"scout-platform-"));
  const platform=Object.getOwnPropertyDescriptor(process,"platform");
  const env={...process.env,CODEX_HOME:home};
  try {
    Object.defineProperty(process,"platform",{value:"win32"});
    assert.equal(await businessAvailable(process.execPath,home,env),false);
    for(const resumeId of [undefined,"test"]) {
      assert.throws(()=>guardedScoutStart(process.execPath,home,env,{resumeId}),/POSIX process groups/);
    }
  } finally {
    Object.defineProperty(process,"platform",platform);
    rmSync(home,{recursive:true,force:true});
  }
});
