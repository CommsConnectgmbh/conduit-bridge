// Scout's notices while the app is closed, against the real bridge: switched
// by the owner only, sent by the bridge's own clock with no app connected,
// never counting a protected Scout chat, a briefing chat or a stopped answer.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, appendFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { generateKeyPair } from "../../src/e2e-noise.mjs";
import { connect, KIND, SUBPROTOCOL } from "../../src/e2e.mjs";
import { encodeMessage, MessageReader } from "../../src/e2e-messages.mjs";

const POSIX = process.platform !== "win32";
const HOST = "reasons.tunnel.example";
const EMAIL = "owner@example.com";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0,"127.0.0.1",() => { const p = s.address().port; s.close(() => res(p)); }); });
const uuid = () => crypto.randomUUID();

let dir, bin, deliver, told, bridge = null, bridgeKey, device, pairPort, port, paired = false;

async function startBridge(execArgv = [],extraEnv = {}) {
  const logs = { text:"" };
  const proc = spawn(process.execPath,[...execArgv,fileURLToPath(new URL("../../src/server.mjs",import.meta.url))],{
    env: {
      PATH:process.env.PATH, HOME:join(dir,"home"), BRIDGE_PORT:String(port), PAIR_PORT:String(pairPort),
      PAIR_PUBLIC_HOST:HOST, PAIR_OWNER_EMAIL:EMAIL, DB_DIR:join(dir,"db"), LOG_DIR:join(dir,"logs"),
      PASTE_DIR:join(dir,"paste"), CLAUDE_CWD:join(dir,"home"), CLAUDE_BIN:bin, CODEX_BIN:bin,
      CONDUIT_SELFUPDATE:"0", CONDUIT_WARM:"0", BRIDGE_ALLOWED_HOSTS:`127.0.0.1,localhost,${HOST}`,
      CONDUIT_JOURNAL_DIR:join(dir,"journal"), ...extraEnv,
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

async function client({ pair = null, sid = null, legacy = false } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/e2e`,[SUBPROTOCOL],{ headers:{ host:HOST } });
  ws.binaryType = "arraybuffer";
  await new Promise((res,rej) => { ws.once("open",res); ws.once("error",rej); });
  const transport = { send:b => ws.send(b), close:() => ws.close(), get bufferedAmount() { return ws.bufferedAmount; },
    onMessage:cb => ws.on("message",d => cb(new Uint8Array(d))), onClose:cb => ws.on("close",cb) };
  const { session } = await connect({ transport, host:HOST, device, bridgeKey,
    hello: legacy ? { v:1, client:"web" } : { v:1, label:"t", scoutLocks:1 }, ...(pair ? { pair } : {}) });
  const call = async (method,path,body = null) => {
    const ch = await session.open(KIND.RPC,{ method, path, headers:body ? { "content-type":"application/json" } : {} });
    const parts = []; const done = new Promise(res => { ch.on("data",x => parts.push(Uint8Array.from(x))); ch.on("end",res); });
    if (body) await ch.write(new TextEncoder().encode(JSON.stringify(body)));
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


const notices = () => existsSync(told) ? readFileSync(told,"utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
function config(alerts) {
  // A zone where it is around noon now, so the night rest does not apply.
  const off = 12 - new Date().getUTCHours();
  const cfg = join(dir,"db","automations.json");
  mkdirSync(join(dir,"db"),{ recursive:true });
  writeFileSync(cfg,JSON.stringify({ version:1, owner:EMAIL, tz:off === 0 ? "Etc/GMT" : "Etc/GMT" + (off > 0 ? "-" : "+") + Math.abs(off),
    automations:[{ id:"briefing", title:"Briefing", schedule:{ time:"03:00", days:[(new Date().getUTCDay() + 3) % 7 + 1] }, prompt:"x", windowHours:1 }],
    ...(alerts ? { alerts:{ deliver:[deliver] } } : {}) }));
  chmodSync(cfg,0o600);
}
function seedFailed(title,{ kind = "agent_error", scout = false, origin = null } = {}) {
  const sid = uuid(), at = Date.now() - 10 * 60_000;
  const db = new DatabaseSync(join(dir,"db","db.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO sessions (id,user_email,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(sid,EMAIL,title,at,at);
    if (origin) db.prepare("UPDATE sessions SET origin=? WHERE id=?").run(origin,sid);
    db.prepare("INSERT INTO messages (id,session_id,role,content,ts,turn_status,turn_error,end_kind) VALUES (?,?,?,?,?,?,?,?)")
      .run(uuid(),sid,"assistant","",at,"error","Private error text",kind);
    if (scout) db.prepare("INSERT INTO bridge_kv (key,value) VALUES (?,?)").run("scout.v1:" + sid,"1");
  } finally { db.close(); }
}

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(),"conduit-notify-"));
  mkdirSync(join(dir,"home"),{ recursive:true });
  bin = join(dir,"fake-cli.mjs"); deliver = join(dir,"deliver.mjs"); told = join(dir,"told.jsonl");
  writeFileSync(bin,`#!${process.execPath}\nprocess.exit(1);\n`,{ mode:0o700 });
  writeFileSync(deliver,`#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nlet s=""; process.stdin.on("data",d=>{s+=d;}); process.stdin.on("end",()=>appendFileSync(${JSON.stringify(told)},JSON.stringify(JSON.parse(s))+"\\n"));\n`,{ mode:0o700 });
  port = await freePort(); pairPort = await freePort();
});
after(async () => {
  if (!dir) return;
  await stopBridge();
  rmSync(dir,{ recursive:true, force:true, maxRetries:10, retryDelay:200 });
});

test("no channel, no switch; a client without Scout locks is told nothing", { skip:!POSIX, timeout:60_000 }, async () => {
  config(false);
  bridge = await startBridge();
  const c = await pairedClient();
  try {
    assert.equal((await c.call("GET","/api/status")).body.features.scoutNotify,1);
    assert.deepEqual((await c.call("GET","/api/scout/notify")).body,{ ok:true, available:true, enabled:false, channel:null });
    const r = await c.call("POST","/api/scout/notify",{ enabled:true });
    assert.deepEqual([r.head.status,r.body.error],[409,"no_channel"]);
    assert.equal((await c.call("POST","/api/scout/notify",{ enabled:"yes" })).head.status,400);
    const old = await client({ legacy:true });
    try { assert.equal((await old.call("POST","/api/scout/notify",{ enabled:true })).body.available,false); } finally { await old.close(); }
    assert.equal((await c.call("GET","/api/scout/notify")).body.enabled,false);
  } finally { await c.close(); await stopBridge(); }
});

test("switched on and the app closed, the bridge sends one general notice for a stuck chat", { skip:!POSIX, timeout:180_000 }, async () => {
  config(true);
  bridge = await startBridge();
  const c = await pairedClient();
  assert.deepEqual((await c.call("POST","/api/scout/notify",{ enabled:true })).body,{ ok:true, available:true, enabled:true, channel:"message" });
  await c.close();
  seedFailed("Private project");
  seedFailed("Private Scout",{ scout:true });
  seedFailed("Stopped on purpose",{ kind:"stopped" });
  seedFailed("Briefing chat",{ origin:"schedule" });
  for (let i = 0; i < 700 && !notices().length; i++) await sleep(100);
  const [n] = notices();
  assert.ok(n,"no notice; log: " + bridge.logs.text.slice(-800));
  assert.deepEqual([n.kind,n.alert,n.title,n.summary],["alert","scout","Conduit Scout","Ein Projekt kommt nicht weiter."]);
  assert.ok(!/Private|Stopped|Briefing/.test(JSON.stringify(n)));
  await sleep(62_000);
  assert.equal(notices().length,1,"told once");
  await stopBridge();
});
