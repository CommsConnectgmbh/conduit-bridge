// Exercise the real updater and startup recovery without external services.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAndStage } from "../src/selfupdate.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const owner = "upgrade@example.test";
const date = "2030-01-07";
const now = Date.parse(date + "T07:15:00Z");
const slot = Date.parse(date + "T07:00:00Z");
const oldCommit = "1890b5a";

test("3.10.4 upgrade and signed forward repair preserve chat and run bindings", {
  skip: process.platform === "win32", timeout: 30_000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "conduit-upgrade-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dbDir = join(root, "data");
  const home = join(root, "home");
  const installDir = join(root, "installed");
  for (const dir of [dbDir, home, installDir]) mkdirSync(dir, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, DB_DIR: dbDir, COPYFILE_DISABLE: "1" };
  const exec = (program, args, options = {}) => execFileSync(program, args, { cwd: repo, env, ...options });
  const oldArchive = exec("git", ["archive", "--format=tar", "--prefix=bridge/", oldCommit, "src", "package.json", "package-lock.json"], { maxBuffer: 8 * 1024 * 1024 });
  exec("tar", ["xf", "-", "--strip-components", "1", "-C", installDir], { input: oldArchive });
  assert.equal(JSON.parse(readFileSync(join(installDir, "package.json"))).version, "3.10.4");

  const run = (source, extraEnv = {}) => exec(process.execPath, ["--input-type=module", "-e", source], {
    cwd: installDir, env: { ...env, ...extraEnv }, encoding: "utf8",
  });
  const configs = ["manual-wait", "manual-crash", "schedule-wait", "schedule-crash", "delivery", "local"];
  const file = join(dbDir, "automations.json");
  const shell = join(home, "claude-standin");
  writeFileSync(shell, `#!${process.execPath}
process.stdin.resume();
process.stdin.on("end", () => {
  const out = (x) => console.log(JSON.stringify(x));
  out({ type: "system", subtype: "init", permissionMode: "dontAsk", tools: [], mcp_servers: [], slash_commands: [] });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Fictional answer." }] } });
  out({ type: "result", subtype: "success", is_error: false, usage: { input_tokens: 3, output_tokens: 2 } });
});
`, { mode: 0o700 });
  const settings = { version: 1, owner, tz: "UTC", automations: configs.map((id) => ({
    id, title: id, schedule: { time: id.startsWith("schedule-") ? "07:00" : "15:00", days: [1, 2, 3, 4, 5, 6, 7] }, prompt: "Invented briefing",
    ...(id === "local" ? { engine: "local", localModel: "synthetic:1b" } : {}),
  })) };
  writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });

  const base = `
import assert from "node:assert/strict";
import * as dbm from "./src/db.mjs";
const { db } = dbm;
const owner = ${JSON.stringify(owner)};
const now = ${now};
const slot = ${slot};
Date.now = () => now;
`;
  run(base + `
const { ensureAutomationSchema } = await import("./src/automations.mjs");
ensureAutomationSchema(db);
assert.equal(db.prepare("SELECT name FROM pragma_table_info('automation_runs') WHERE name = 'engine'").get(), undefined);
const insert = db.prepare(` + JSON.stringify(`INSERT INTO automation_runs
  (id, automation_id, kind, slot_date, slot_at, tz, state, attempts, next_attempt_at, created_at, delivery_started, delivery, summary)
  VALUES (?, ?, ?, ?, ?, 'UTC', ?, ?, ?, ?, ?, ?, ?)`) + `);
for (const [id, kind, state, attempts] of [
  ["manual-wait", "manual", "claimed", 0], ["manual-crash", "manual", "collecting", 1],
  ["schedule-wait", "schedule", "claimed", 0], ["schedule-crash", "schedule", "summarizing", 1],
  ["delivery", "manual", "delivering", 1],
]) {
  const scheduled = kind === "schedule";
  const delivering = state === "delivering";
  insert.run(id, id, kind, scheduled ? "${date}" : null, scheduled ? slot : null,
    state, attempts, now - 1, now - 180000, Number(delivering),
    JSON.stringify({ telegram: delivering ? "pending" : "off", push: delivering ? "sent" : "off" }),
    delivering ? "Fictional summary." : null);
}
for (const id of ["old-claude", "old-unknown"]) {
  dbm.createScheduleSession(id, owner, id, "manual-wait");
  dbm.insertUserMessage(id, id + "-user", "Fictional question.");
}
dbm.insertAssistantPlaceholder("old-claude", "old-answer", "old-claude-user", "opus", "done", "claude");
dbm.setTurnOrigin("old-claude", "old-answer", "schedule", "scheduled");
dbm.appendAssistant("old-answer", "Fictional historical Claude answer.", "old-claude");
db.close();
`);

  const out = join(root, "artifacts");
  exec(process.execPath, ["scripts/build-release.mjs", "--out", out]);
  const candidate = readFileSync(join(out, "bridge/v3/bridge.tar.gz"));
  const stoppedRollout = exec("gzip", ["-n", "-c"], { input: oldArchive, maxBuffer: 8 * 1024 * 1024 });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const updateUrl = "https://updates.example.test/bridge.tar.gz";
  async function stage(bytes) {
    t.mock.method(globalThis, "fetch", async (url) => {
      if (url === updateUrl) return new Response(bytes);
      assert.equal(url, updateUrl + ".sig");
      return new Response(sign(null, bytes, privateKey).toString("base64"));
    });
    try {
      return await checkAndStage({
        url: updateUrl, installDir, verifyKey: publicKey,
        installDepsImpl: async (dir) => mkdirSync(join(dir, "node_modules"), { recursive: true }),
      });
    } finally { t.mock.restoreAll(); }
  }
  const unchanged = await stage(stoppedRollout);
  assert.equal(unchanged.updated, false);
  assert.equal(unchanged.reason, "up-to-date");
  assert.equal((await stage(candidate)).to, "3.12.0");
  assert.equal(JSON.parse(readFileSync(join(installDir, "package.json"))).version, "3.12.0");

  const phase4 = `
const { createPhase4 } = await import("./src/phase4.mjs");
const collected = [];
const app = createPhase4({ dbDir: process.env.DB_DIR, db, emergency: { active: false },
  log: () => {}, claudeBin: ${JSON.stringify(shell)}, claudeModel: "opus", knownOwners: () => [owner],
  activeTurns: () => 0, maxTurns: 1, ownerEmail: () => owner, vapidEnvKey: null,
  connections: { builtinConfig: () => null, extraSources: async () => { collected.push(true); return []; } },
  runLocal: async () => { throw new Error("local model must not be called"); },
});
const wait = async (id) => {
  for (let i = 0; i < 250; i++) {
    const row = db.prepare("SELECT * FROM automation_runs WHERE id = ?").get(id);
    if (row && ["done", "failed"].includes(row.state)) return row;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Run did not reach a final state: " + id);
};
app.start();
`;
  run(base + phase4 + `
assert.ok(db.prepare("SELECT name FROM pragma_table_info('sessions') WHERE name = 'schedule_local_model'").get());
for (const id of ["manual-wait", "manual-crash", "schedule-wait", "schedule-crash"]) {
  const row = await wait(id);
  assert.equal(row.state, "failed");
  assert.equal(row.error_class, "engine_unconfirmed");
  assert.equal(row.engine, null);
  const api = app.automations.status().automations.find((a) => a.id === id);
  assert.equal(api.lastRun.state, "failed");
  assert.equal(api.lastRun.errorClass, "engine_unconfirmed");
}
const delivery = await wait("delivery");
assert.equal(delivery.state, "done");
assert.deepEqual(JSON.parse(delivery.delivery), { telegram: "unknown", push: "sent" });
assert.deepEqual(collected, []);
assert.equal(app.followUp("old-claude", "manual-wait").engine, "claude");
assert.equal(app.followUp("old-unknown", "manual-wait").engine, null);
assert.match(dbm.listMessages("old-claude", owner).at(-1).content, /historical Claude answer/);
for (const id of ["manual-wait", "manual-crash", "schedule-wait", "schedule-crash"]) {
  const fresh = app.automations.runNow(id);
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const result = await wait(fresh.runId);
  assert.equal(result.state, "done", JSON.stringify(result));
  assert.equal(result.engine, "claude");
  assert.equal(result.summary, "Fictional answer.");
}
assert.equal(collected.length, 4);
dbm.createScheduleSession("bound-local", owner, "Fictional local chat", "local", "local", "synthetic:1b");
dbm.insertUserMessage("bound-local", "local-user", "Fictional local question.");
const insert = db.prepare(\`INSERT INTO automation_runs
  (id, automation_id, kind, tz, state, attempts, next_attempt_at, created_at, engine, local_model, session_id)
  VALUES (?, 'local', 'manual', 'UTC', 'claimed', 0, ?, ?, ?, ?, ?)\`);
insert.run("local-pending", now, now - 180000, "local", "synthetic:1b", "bound-local");
insert.run("unknown-pending", now, now - 180000, null, null, null);
app.automations.stop();
db.close();
`);

  // A reversion of the update feed stops the rollout to users of the old
  // version and cannot downgrade an installation that already updated.
  const reverted = await stage(stoppedRollout);
  assert.equal(reverted.updated, false);
  assert.equal(reverted.reason, "up-to-date");

  const repairTree = join(root, "repair");
  mkdirSync(join(repairTree, "bridge"), { recursive: true });
  for (const name of ["src", "package.json", "package-lock.json"]) {
    cpSync(join(installDir, name), join(repairTree, "bridge", name), { recursive: true });
  }
  for (const name of ["package.json", "package-lock.json"]) {
    const path = join(repairTree, "bridge", name);
    const data = JSON.parse(readFileSync(path));
    data.version = "3.12.1";
    if (data.packages) data.packages[""].version = data.version;
    writeFileSync(path, JSON.stringify(data));
  }
  const repair = exec("tar", ["czf", "-", "-C", repairTree, "bridge"], { maxBuffer: 8 * 1024 * 1024 });
  const updated = await stage(repair);
  assert.equal(updated.updated, true, JSON.stringify(updated));
  assert.equal(updated.from, "3.12.0");
  assert.equal(updated.to, "3.12.1");

  run(base + phase4 + `
assert.equal(dbm.scheduleLocalModel("bound-local"), "synthetic:1b");
assert.equal(dbm.listMessages("bound-local", owner)[0].content, "Fictional local question.");
assert.equal(app.followUp("bound-local", "local").engine, null);
assert.equal(app.followUp("old-unknown", "manual-wait").engine, null);
assert.equal(app.followUp("old-claude", "manual-wait").engine, "claude");
const local = await wait("local-pending");
assert.equal(local.error_class, "local_disabled");
assert.equal(local.notice_due, 0, "no notice stays owed for a switched-off engine");
assert.equal(local.local_model, "synthetic:1b");
assert.equal(local.session_id, "bound-local");
assert.equal((await wait("unknown-pending")).error_class, "engine_unconfirmed");
assert.deepEqual(collected, []);
assert.deepEqual(JSON.parse((await wait("delivery")).delivery), { telegram: "unknown", push: "sent" });
app.automations.stop();
db.close();
`, { CONDUIT_LOCAL_BRIEFING: "0" });
});
