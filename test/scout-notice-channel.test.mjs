// Where a notice from Scout goes: the owner's push devices first, the owner's
// alert command only if no device took it, never both, nothing during the
// emergency stop. The real phase 4 and database, with a stand-in push sender.
// POSIX only: the alert command is a shebang script.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, rmSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createScoutNotify, MAX_PER_DAY } from "../src/scout-notify.mjs";

const POSIX = process.platform !== "win32";
const ME = "owner@example.com", OTHER = "other@example.com", NOTE = { email: ME, title: "Conduit Scout", text: "Eine Aufgabe ist fällig." };
let dir, dbm, createPhase4, told, slow;
const emergency = { active: false };
const pushes = [];
let status = 201, p4 = null, delayed = null;

const alerts = () => existsSync(told) ? readFileSync(told, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
function start({ push = true, deliver = true } = {}) {
  p4?.automations.stopAll();
  rmSync(told, { force: true }); pushes.length = 0; status = 201; emergency.active = false; delayed = null;
  writeFileSync(join(dir, "automations.json"), JSON.stringify({ version: 1, owner: ME, tz: "UTC",
    ...(push ? { push: { contact: "mailto:owner@example.com" } } : {}), ...(deliver ? { alerts: { deliver: [join(dir, "deliver.mjs")] } } : {}),
    automations: [{ id: "briefing", title: "Briefing", schedule: { time: "03:00", days: [(new Date().getUTCDay() + 3) % 7 + 1] }, prompt: "x", windowHours: 1 }] }), { mode: 0o600 });
  p4 = createPhase4({ dbDir: dir, db: dbm.db, emergency, log: () => {}, claudeBin: "/nonexistent", claudeModel: null,
    knownOwners: () => [ME, OTHER], activeTurns: () => 0, maxTurns: 1, vapidEnvKey: null,
    send: async (o) => { pushes.push(o); if (delayed) return delayed.promise; if (typeof status === "function") return status(o); if (status === "throw") throw new Error("offline"); return { status }; } });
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
  dir = mkdtempSync(join(import.meta.dirname, ".conduit-channel-"));
  process.env.DB_DIR = dir;
  told = join(dir, "told.jsonl");
  slow = join(dir, "slow");
  writeFileSync(join(dir, "deliver.mjs"), `#!${process.execPath}\nimport { appendFileSync, existsSync } from "node:fs";\nlet s=""; process.stdin.on("data",d=>{s+=d;}); process.stdin.on("end",()=>{appendFileSync(${JSON.stringify(told)},JSON.stringify(JSON.parse(s))+"\\n"); if (existsSync(${JSON.stringify(slow)})) setInterval(()=>{},1000);});\n`, { mode: 0o700 });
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

test("only explicit push rejections permit the alert command", { skip: !POSIX }, async () => {
  for (const s of [400, 403]) {
    start(); status = s;
    assert.equal(await p4.scoutNotice(NOTE), "sent", String(s));
    assert.equal(alerts().length, 1, String(s));
  }
  start({ deliver: false }); status = 403;
  assert.equal(await p4.scoutNotice(NOTE), "failed", "nobody took it: to be tried again");
});

test("nothing leaves during the emergency stop", { skip: !POSIX }, async () => {
  start(); emergency.active = true;
  assert.equal(await p4.scoutNotice(NOTE), "off");
  assert.equal(pushes.length + alerts().length, 0);
});

test("a lost acknowledgement or a mixed rejection and unknown never starts the alert command", { skip: !POSIX }, async () => {
  start();
  subscribe("mixed");
  for (const result of ["throw", 500, ({ subscription }) => {
    if (subscription.endpoint.endsWith("/mixed")) throw new Error("response lost");
    return { status: 403 };
  }]) {
    status = result;
    assert.equal(await p4.scoutNotice(NOTE), "unknown");
    assert.equal(alerts().length, 0);
  }
  status = ({ subscription }) => ({ status: subscription.endpoint.endsWith("/mixed") ? 201 : 403 });
  assert.equal(await p4.scoutNotice(NOTE), "sent");
  assert.equal(alerts().length, 0);
});

test("in-flight pushes are aborted on owner change, disable, brief emergency, and shutdown", { skip: !POSIX }, async () => {
  const cfgPath = join(dir, "automations.json");
  for (const change of [
    () => {
      const cfg = JSON.parse(readFileSync(cfgPath));
      writeFileSync(cfgPath, JSON.stringify({ ...cfg, owner: OTHER }));
      p4.reload();
    },
    () => { unlinkSync(cfgPath); p4.reload(); },
    () => { emergency.active = true; p4.stopAll(); emergency.active = false; },
    () => p4.killAllNow(),
  ]) {
    start();
    delayed = Promise.withResolvers();
    const notice = p4.scoutNotice(NOTE);
    assert.ok(pushes.length > 0);
    change();
    delayed.resolve({ status: 403 });
    assert.ok(pushes.every(push => push.signal?.aborted));
    assert.equal(await notice, "unknown");
    assert.equal(alerts().length, 0);
  }
});

for (const push of [true, false]) {
  test(`restart while ${push ? "push" : "the alert command"} awaits acknowledgement keeps its daily slot`, { skip: !POSIX }, async () => {
    start({ push });
    const todos = [];
    let now = Date.parse("2026-12-18T10:00:00Z");
    dbm.kvSet("scout.notify.v1:" + ME, "{}");
    const newNotifier = (phase4) => createScoutNotify({
      kvGet: dbm.kvGet, kvSet: dbm.kvSet, todos: () => todos, stuck: () => [], now: () => now,
      tz: () => "UTC", send: phase4.scoutNotice,
    });
    const owner = newNotifier(p4);
    owner.set(ME, true);
    for (let i = 0; i < MAX_PER_DAY - 1; i++) {
      todos.push({ id: "a" + i, text: "2026-12-18 · X" });
      assert.equal(await owner.tick(ME), "sent");
    }
    if (push) delayed = Promise.withResolvers();
    else writeFileSync(slow, "");
    todos.push({ id: "pending", text: "2026-12-18 · X" });
    const notice = owner.tick(ME);
    try {
      if (push) assert.ok(pushes.length >= MAX_PER_DAY);
      else {
        for (let i = 0; i < 100 && alerts().length < MAX_PER_DAY; i++) await sleep(20);
        assert.equal(alerts().length, MAX_PER_DAY);
      }
    } finally {
      p4.killAllNow();
      delayed?.resolve({ status: 403 });
      rmSync(slow, { force: true });
    }
    const restarted = newNotifier(start({ push }));
    todos.push({ id: "fresh", text: "2026-12-18 · X" });
    assert.equal(await restarted.tick(ME), "limit");
    assert.equal(await notice, "unknown");
    now += 86_400_000;
    assert.equal(await restarted.tick(ME), "sent");
    const body = push ? pushes[0].payload.body : alerts()[0].summary;
    assert.equal(body, "Eine Aufgabe ist fällig.", "the unacknowledged point is never resent");
  });
}
