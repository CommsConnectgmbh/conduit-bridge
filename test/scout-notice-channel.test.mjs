// Where a notice from Scout goes: the owner's push devices first, the owner's
// alert command only if no device took it, never both, nothing during the
// emergency stop. The real phase 4 and database, with a stand-in push sender.
// POSIX only: the alert command is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const POSIX = process.platform !== "win32";
const ME = "owner@example.com", NOTE = { title: "Conduit Scout", text: "Eine Aufgabe ist fällig." };
let dir, dbm, createPhase4, told;
const emergency = { active: false };
const pushes = [];
let status = 201, p4 = null;

const alerts = () => existsSync(told) ? readFileSync(told, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
function start({ push = true, deliver = true } = {}) {
  p4?.automations.stopAll();
  rmSync(told, { force: true }); pushes.length = 0; status = 201; emergency.active = false;
  writeFileSync(join(dir, "automations.json"), JSON.stringify({ version: 1, owner: ME, tz: "UTC",
    ...(push ? { push: { contact: "mailto:owner@example.com" } } : {}), ...(deliver ? { alerts: { deliver: [join(dir, "deliver.mjs")] } } : {}),
    automations: [{ id: "briefing", title: "Briefing", schedule: { time: "03:00", days: [(new Date().getUTCDay() + 3) % 7 + 1] }, prompt: "x", windowHours: 1 }] }), { mode: 0o600 });
  p4 = createPhase4({ dbDir: dir, db: dbm.db, emergency, log: () => {}, claudeBin: "/nonexistent", claudeModel: null,
    knownOwners: () => [ME], activeTurns: () => 0, maxTurns: 1, vapidEnvKey: null,
    send: async (o) => { pushes.push(o); if (status === "throw") throw new Error("offline"); return { status }; } });
  p4.start();
  assert.equal(p4.owner(), ME);
  return p4;
}
const subscribe = (device = "d1") => {
  dbm.db.prepare("INSERT INTO e2e_devices (pubkey,device_id,email,label,platform,paired_via,created_at,last_seen) VALUES (?,?,?,?,?,?,1,1)").run("k-" + device, device, ME, "t", "web", "t");
  assert.ok(dbm.savePushSubscription(device, ME, { endpoint: "https://fcm.googleapis.com/fcm/send/" + device, p256dh: "k", auth: "a" }));
};

before(async () => {
  if (!POSIX) return;
  dir = mkdtempSync(join(tmpdir(), "conduit-channel-"));
  process.env.DB_DIR = dir;
  told = join(dir, "told.jsonl");
  writeFileSync(join(dir, "deliver.mjs"), `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nlet s=""; process.stdin.on("data",d=>{s+=d;}); process.stdin.on("end",()=>appendFileSync(${JSON.stringify(told)},JSON.stringify(JSON.parse(s))+"\\n"));\n`, { mode: 0o700 });
  dbm = await import("../src/db.mjs");
  ({ createPhase4 } = await import("../src/phase4.mjs"));
});
after(() => { p4?.automations.stopAll(); if (dir) rmSync(dir, { recursive: true, force: true }); });

test("no device: the alert command, once; without one there is no channel", { skip: !POSIX }, async () => {
  assert.equal(start().scoutChannel(), "message");
  assert.equal(await p4.scoutNotice(NOTE), "sent");
  assert.equal(pushes.length, 0);
  assert.deepEqual(alerts().map((a) => [a.kind, a.alert, a.title, a.summary]), [["alert", "scout", NOTE.title, NOTE.text]]);
  assert.equal(start({ deliver: false }).scoutChannel(), null);
  assert.equal(await p4.scoutNotice(NOTE), "off");
});

test("a device takes it: one push per device that opens Scout, no alert command", { skip: !POSIX }, async () => {
  start(); subscribe("d1"); subscribe("d2");
  assert.equal(p4.scoutChannel(), "push");
  assert.equal(await p4.scoutNotice(NOTE), "sent");
  assert.equal(pushes.length, 2);
  for (const p of pushes) assert.deepEqual(p.payload, { t: "scout", title: NOTE.title, body: NOTE.text });
  assert.equal(alerts().length, 0);
  // One service refuses: the other device has it, so no second way.
  dbm.db.prepare("UPDATE e2e_devices SET revoked_at = 2 WHERE device_id = 'd2'").run();
  pushes.length = 0;
  assert.equal(await p4.scoutNotice(NOTE), "sent");
  assert.equal(pushes.length, 1, "an unpaired device gets nothing");
});

test("the push service refuses or is away: the alert command takes over, once", { skip: !POSIX }, async () => {
  for (const s of [500, 403, "throw"]) {
    start(); status = s;
    assert.equal(await p4.scoutNotice(NOTE), "sent", String(s));
    assert.equal(alerts().length, 1, String(s));
  }
  start({ deliver: false }); status = 500;
  assert.equal(await p4.scoutNotice(NOTE), "failed", "nobody took it: to be tried again");
});

test("nothing leaves during the emergency stop", { skip: !POSIX }, async () => {
  start(); emergency.active = true;
  assert.equal(await p4.scoutNotice(NOTE), "off");
  assert.equal(pushes.length + alerts().length, 0);
});
