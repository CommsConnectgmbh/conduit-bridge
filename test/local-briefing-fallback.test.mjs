import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnections } from "../src/connections.mjs";

test("the app's scheduled Claude pipeline requires a device without local briefing history", { skip: process.platform === "win32" }, async (t) => {
  const owner = "owner@example.test";
  const dir = mkdtempSync(join(tmpdir(), "conduit-briefing-fallback-"));
  const oldDbDir = process.env.DB_DIR;
  const oldSwitch = process.env.CONDUIT_LOCAL_BRIEFING;
  process.env.DB_DIR = dir;
  delete process.env.CONDUIT_LOCAL_BRIEFING;
  t.after(() => {
    if (oldDbDir === undefined) delete process.env.DB_DIR; else process.env.DB_DIR = oldDbDir;
    if (oldSwitch === undefined) delete process.env.CONDUIT_LOCAL_BRIEFING; else process.env.CONDUIT_LOCAL_BRIEFING = oldSwitch;
    rmSync(dir, { recursive: true, force: true });
  });
  const { db, kvSet, createScheduleSession } = await import("../src/db.mjs");
  const { createPhase4 } = await import("../src/phase4.mjs");
  const modelMarker = join(dir, "model-started");
  const connectorMarker = join(dir, "connector-started");
  const model = join(dir, "model");
  const connector = join(dir, "connector");
  const gitHub = join(dir, "github");
  writeFileSync(model, `#!/bin/sh
touch "${modelMarker}"
cat >/dev/null
echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"slash_commands":[],"permissionMode":"dontAsk"}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Invented briefing answer"}]}}'
echo '{"type":"result","subtype":"success","is_error":false}'
`, { mode: 0o700 });
  writeFileSync(connector, `#!/bin/sh
touch "${connectorMarker}"
echo '{"loggedIn":false}'
`, { mode: 0o700 });
  writeFileSync(gitHub, "#!/bin/sh\necho '[]'\n", { mode: 0o700 });

  const connections = createConnections({ db, deps: {
    connectorsEnabled: true, claudeBin: connector, connectorConfigDir: dir, ghBin: gitHub, workDir: dir, tz: () => "UTC",
  } });
  assert.equal((await connections.add({ kind: "gmail" })).ok, true);
  assert.equal((await connections.add({ kind: "github" })).ok, true);
  const due = new Date(Date.now() - 60_000).toISOString().slice(11, 16);
  assert.equal(connections.setBriefing({ enabled: true, time: due, days: [1, 2, 3, 4, 5, 6, 7], prompt: "Invented" }).ok, true);

  const file = join(dir, "automations.json");
  const make = () => createPhase4({ dbDir: dir, db, emergency: { active: false }, log: () => {},
    claudeBin: model, knownOwners: () => [owner], activeTurns: () => 0, maxTurns: 1,
    connections, ownerEmail: () => owner, send: async () => ({ status: 201 }) });
  async function checkBlocked(reason) {
    const phase = make();
    phase.reload();
    await phase.automations.tick();
    assert.equal(phase.automations.status().reason, reason);
    assert.deepEqual(phase.automations.runNow("briefing"), { ok: false, error: "disabled" });
    assert.equal(db.prepare("SELECT count(*) AS n FROM automation_runs").get().n, 0);
    assert.equal(existsSync(connectorMarker), false);
    assert.equal(existsSync(modelMarker), false);
  }

  await t.test("a device without local history runs the due app briefing with Claude", async () => {
    const phase = make();
    phase.reload();
    assert.equal(phase.automations.status().source, "app");
    await phase.automations.tick();
    const run = phase.automations.status().automations[0].lastRun;
    assert.equal(run.kind, "schedule");
    assert.equal(run.state, "done");
    assert.equal(existsSync(connectorMarker), true);
    assert.equal(existsSync(modelMarker), true);
    rmSync(connectorMarker);
    rmSync(modelMarker);
    db.exec("DELETE FROM automation_runs");
  });

  await t.test("the switch blocks the builtin briefing even when the file is absent", async () => {
    for (const setting of ["1", "0"]) {
      process.env.CONDUIT_LOCAL_BRIEFING = setting;
      await checkBlocked("not_configured");
      delete process.env.CONDUIT_LOCAL_BRIEFING;
      await checkBlocked("not_configured");
      db.exec("DELETE FROM bridge_kv WHERE key = 'automation.local.history'");
    }
  });

  await t.test("a remembered local model blocks the pipeline for missing and unusable files", async () => {
    kvSet(`automation.local.owner:${JSON.stringify([owner, "briefing"])}`, "invented:1b");
    await checkBlocked("not_configured");
    writeFileSync(file, "{ broken", { mode: 0o600 });
    await checkBlocked("invalid_config");
    rmSync(file);
    symlinkSync(join(dir, "missing.json"), file);
    await checkBlocked("invalid_config");
    rmSync(file);
    db.exec("DELETE FROM bridge_kv WHERE key GLOB 'automation.local.*'");
  });

  await t.test("a local chat from an earlier build remains evidence after it is removed", async () => {
    createScheduleSession("historic", owner, "Fictional briefing", "briefing", "local", "invented:1b");
    await checkBlocked("not_configured");
    db.prepare("DELETE FROM sessions WHERE id = ?").run("historic");
    await checkBlocked("not_configured");
  });
  await t.test("loading a local file records the choice before a run is created", async () => {
    db.exec("DELETE FROM bridge_kv WHERE key GLOB 'automation.local.*'");
    writeFileSync(file, JSON.stringify({
      version: 1, owner, tz: "UTC", automations: [{
        id: "briefing", title: "Test", schedule: { time: due, days: [1] }, prompt: "Invented",
        engine: "local", localModel: "invented:1b",
      }],
    }), { mode: 0o600 });
    const phase = make();
    phase.reload();
    assert.equal(phase.automations.status().source, "file");
    rmSync(file);
    await checkBlocked("not_configured");
  });
  db.close();
});
