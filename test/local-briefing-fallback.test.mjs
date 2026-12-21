import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnections } from "../src/connections.mjs";
import { MAX_ATTEMPTS } from "../src/automations.mjs";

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
  const { db, kvGet, kvSet, createScheduleSession, insertAssistantPlaceholder, setTurnOrigin, appendAssistant,
    ensureSession, latestSessionEmail } = await import("../src/db.mjs");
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

  let phase;
  const connections = createConnections({ db, deps: {
    connectorsEnabled: true, claudeBin: connector, connectorConfigDir: dir, ghBin: gitHub, workDir: dir, tz: () => "UTC", mayCloud: (request) => phase?.mayCloud(request),
  } });
  const gmail = await connections.add({ kind: "gmail" });
  assert.equal(gmail.ok, true);
  assert.equal((await connections.add({ kind: "github" })).ok, true);
  const due = new Date(Date.now() - 60_000).toISOString().slice(11, 16);
  assert.equal(connections.setBriefing({ enabled: true, time: due, days: [1, 2, 3, 4, 5, 6, 7], prompt: "Invented" }).ok, true);

  const file = join(dir, "automations.json");
  const make = () => (phase = createPhase4({ dbDir: dir, db, emergency: { active: false }, log: () => {},
    claudeBin: model, knownOwners: () => [owner], activeTurns: () => 0, maxTurns: 1,
    connections, ownerEmail: () => owner, send: async () => ({ status: 201 }) }));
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

  await t.test("a local assistant message alone leaves a durable marker", async () => {
    createScheduleSession("historic", owner, "Fictional briefing", "briefing");
    insertAssistantPlaceholder("historic", "local-answer", null, "invented:1b", "ok", "local");
    appendAssistant("local-answer", "Fictional answer", "historic");
    assert.equal(kvGet("automation.local.history"), null);
    await checkBlocked("not_configured");
    assert.equal((await connections.check(gmail.connection.id)).result.status, "error");
    db.prepare("DELETE FROM messages WHERE session_id = ?").run("historic");
    db.prepare("DELETE FROM sessions WHERE id = ?").run("historic");
    await checkBlocked("not_configured");
    assert.equal((await connections.check(gmail.connection.id)).result.status, "error");
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { db, kvGet } from ${JSON.stringify(new URL("../src/db.mjs", import.meta.url).href)};
      import { createPhase4 } from ${JSON.stringify(new URL("../src/phase4.mjs", import.meta.url).href)};
      import { createConnections } from ${JSON.stringify(new URL("../src/connections.mjs", import.meta.url).href)};
      const owner = ${JSON.stringify(owner)};
      const connections = createConnections({ db, deps: {
        connectorsEnabled: true, claudeBin: ${JSON.stringify(connector)}, mayCloud: (request) => p.mayCloud(request),
      } });
      const p = createPhase4({ db, dbDir: process.env.DB_DIR, emergency: { active: false }, log: () => {},
        claudeBin: ${JSON.stringify(model)}, connections, ownerEmail: () => owner, knownOwners: () => [owner] });
      assert.equal(kvGet("automation.local.history"), "1");
      p.reload();
      assert.equal(p.automations.runNow("briefing").error, "disabled");
      assert.equal((await connections.check(${JSON.stringify(gmail.connection.id)})).result.status, "error");
    `], { env: { PATH: process.env.PATH, HOME: dir, DB_DIR: dir } });
    assert.equal(existsSync(connectorMarker), false);
    assert.equal(existsSync(modelMarker), false);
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
  const local = { engine: "local", localModel: "invented:1b" };
  const entry = { id: "briefing", title: "Test", schedule: { time: due, days: [1, 2, 3, 4, 5, 6, 7] }, prompt: "Invented" };
  const config = (change = {}, fileOwner = owner) => JSON.stringify({ version: 1, owner: fileOwner, tz: "UTC", automations: [{ ...entry, ...change }] });
  const put = (content) => writeFileSync(file, content, { mode: 0o600 });
  const oldChat = "historic-claude";
  createScheduleSession(oldChat, owner, "Fictional briefing", "briefing");
  insertAssistantPlaceholder(oldChat, "claude-answer", null, "opus", "ok", "claude");
  setTurnOrigin(oldChat, "claude-answer", "schedule", "scheduled");
  appendAssistant("claude-answer", "Fictional answer", oldChat);
  await t.test("all Claude entry points use the fresh file and the durable marker", () => {
    const otherOwner = "other@example.test";
    const p = createPhase4({ dbDir: dir, db, emergency: { active: false }, log: () => {}, knownOwners: () => [owner, otherOwner], ownerEmail: () => owner });
    const run = { engine: "claude" };
    const requests = [
      { kind: "summary", automationId: "briefing", run, sid: oldChat },
      { kind: "connector", automationId: "briefing", run },
      { kind: "check" },
      { kind: "followup", automationId: "briefing", sid: oldChat },
    ];
    for (const [label, prepare, allowed] of [
      ["Claude", () => put(config()), true],
      ["local", () => put(config(local)), false],
      ["automation missing", () => put(JSON.stringify({ version: 1, owner, automations: [] })), false],
      ["invalid JSON", () => put("{ broken"), false],
      ["unreadable file", () => { put(config()); chmodSync(file, 0); }, false],
      ["dangling link", () => symlinkSync(join(dir, "missing"), file), false],
      ["wrong owner", () => put(config({}, otherOwner)), false],
      ["missing without history", () => {}, true],
      ["missing with history", () => kvSet("automation.local.history", "1"), false],
    ]) {
      rmSync(file, { force: true });
      db.exec("DELETE FROM bridge_kv WHERE key = 'automation.local.history'");
      prepare();
      for (const request of requests) assert.equal(p.mayCloud(request), allowed, `${label}: ${request.kind}`);
      if (label === "local") assert.equal(kvGet("automation.local.history"), "1");
    }
    put(config({ id: "another" }));
    for (const request of requests.filter(({ kind }) => kind !== "check")) {
      assert.equal(p.mayCloud(request), false, "valid file with another automation");
    }
  });

  await t.test("a loaded Claude briefing keeps its owner when another account chats", async () => {
    const otherOwner = "other@example.test";
    put(config());
    const p = createPhase4({ dbDir: dir, db, emergency: { active: false }, log: () => {},
      claudeBin: model, knownOwners: () => [latestSessionEmail()].filter(Boolean), activeTurns: () => 0, maxTurns: 1 });
    assert.equal(latestSessionEmail(), owner);
    assert.equal(p.reload().source, "file");
    ensureSession("other-chat", otherOwner, "Fictional chat");
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now() + 60_000, "other-chat");
    assert.equal(latestSessionEmail(), otherOwner);
    const followup = { kind: "followup", automationId: "briefing", sid: oldChat };
    assert.equal(p.mayCloud(followup), true);
    await p.automations.tick();
    const run = p.automations.status().automations[0].lastRun;
    assert.equal(run.state, "done");
    assert.equal(db.prepare("SELECT user_email FROM sessions WHERE id = ?").get(run.sessionId).user_email, owner);
    assert.equal(existsSync(modelMarker), true);
    const preflight = { kind: "summary", automationId: "briefing", run: { engine: "claude" } };
    put(config(local));
    assert.equal(p.mayCloud(preflight), false);
    assert.equal(p.mayCloud(followup), false);
    put(config({}, otherOwner));
    assert.equal(p.mayCloud(followup), false);
    rmSync(modelMarker);
    db.exec("DELETE FROM automation_runs");
  });

  await t.test("invalid JSON at the slot retries and sends the final Claude failure notice", async () => {
    const deliver = join(dir, "failure-deliver");
    const delivered = join(dir, "failure-delivered");
    writeFileSync(deliver, `#!/bin/sh\ncat > "${delivered}"\n`, { mode: 0o700 });
    put(config({ deliver: [deliver] }));
    make().reload();
    put("{ broken");
    const advanceRetry = db.prepare("UPDATE automation_runs SET next_attempt_at = 0 WHERE id = ?");
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await phase.automations.tick();
      const run = phase.automations.status().automations[0].lastRun;
      assert.equal(run.errorClass, "summarize_failed");
      assert.equal(run.attempts, attempt);
      assert.equal(run.state, attempt < MAX_ATTEMPTS ? "claimed" : "failed");
      assert.equal(existsSync(modelMarker), false);
      assert.equal(existsSync(connectorMarker), false);
      assert.equal(existsSync(delivered), attempt === MAX_ATTEMPTS);
      advanceRetry.run(run.id);
    }
    assert.equal(JSON.parse(readFileSync(delivered, "utf8")).errorClass, "summarize_failed");
    db.exec("DELETE FROM automation_runs");
  });

  await t.test("a local edit without reload blocks Claude in manual, scheduled and retry runs", async () => {
    put(config());
    make().reload();
    put(config(local));
    const retry = db.prepare(`INSERT INTO automation_runs
      (id, automation_id, kind, tz, state, attempts, next_attempt_at, created_at, engine)
      VALUES ('retry', 'briefing', 'manual', 'UTC', 'claimed', 1, ?, ?, 'claude')`);
    const manual = phase.automations.runNow("briefing");
    assert.equal(manual.ok, true);
    for (let i = 0; i < 100 && !phase.automations._get(manual.runId).errorClass; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    retry.run(Date.now() - 10_000, Date.now() - 3_600_000);
    await phase.automations.tick();
    const scheduled = db.prepare("SELECT id FROM automation_runs WHERE kind = 'schedule' AND state <> 'skipped'").get();
    for (const id of [manual.runId, "retry", scheduled.id]) {
      assert.equal(phase.automations._get(id).errorClass, "summarize_failed", id);
    }
    assert.equal(existsSync(modelMarker), false);
    assert.equal(existsSync(connectorMarker), false);
    db.exec("DELETE FROM automation_runs");
  });

  await t.test("an edit while the collector waits blocks both Claude entry points", async () => {
    const collector = join(dir, "collector");
    const ready = join(dir, "collector-ready");
    const proceed = join(dir, "collector-proceed");
    writeFileSync(collector, `#!/bin/sh
touch "${ready}"
while [ ! -f "${proceed}" ]; do sleep 0.02; done
echo '{"version":1,"sources":[{"id":"test","title":"Fictional","status":"ok","count":1,"fetchedAt":"2026-12-18T06:00:00Z","text":"Fictional"}]}'
`, { mode: 0o700 });
    put(config({ collect: [collector] }));
    make().reload();
    const running = phase.automations.tick();
    try {
      for (let i = 0; i < 100 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(existsSync(ready), true);
      put(config(local));
    } finally {
      writeFileSync(proceed, "");
      await running;
    }
    assert.equal(existsSync(connectorMarker), false);
    assert.equal(existsSync(modelMarker), false);
    assert.equal(phase.automations.status().automations[0].lastRun.errorClass, "summarize_failed");
    db.exec("DELETE FROM automation_runs");
  });

  await t.test("editing the file during connector auth blocks generation and the next connector", async () => {
    await connections.add({ kind: "outlook_mail" });
    const edited = join(dir, "local.json");
    writeFileSync(edited, config(local), { mode: 0o600 });
    writeFileSync(connector, `#!/bin/sh
echo "$1" >> "${connectorMarker}"
cp "${edited}" "${file}"
echo '{"loggedIn":true}'
`);
    for (const trigger of [
      () => connections.extraSources({ automationId: "briefing", run: { engine: "claude" } }),
      () => connections.check(gmail.connection.id),
    ]) {
      put(config());
      make().reload();
      await trigger();
      assert.equal(readFileSync(connectorMarker, "utf8"), "auth\n");
      rmSync(connectorMarker);
    }
    assert.equal(existsSync(modelMarker), false);
  });
  await t.test("first local delivery waits for the original owner after a foreign reload", async () => {
    const otherOwner = "other@example.test";
    const deliver = join(dir, "first-deliver");
    const delivered = join(dir, "first-delivered");
    writeFileSync(deliver, `#!/bin/sh\ncat >> "${delivered}"\n`, { mode: 0o700 });
    const localConfig = { ...local, deliver: [deliver] };
    put(config(localConfig));
    const p = createPhase4({ dbDir: dir, db, emergency: { active: false }, log: () => {},
      knownOwners: () => [owner, otherOwner], activeTurns: () => 0, maxTurns: 1, localEnabled: true,
      runLocal: async () => {
        const result = { ok: true, text: "Fictional summary." };
        put(config(localConfig, otherOwner));
        p.reload();
        return result;
      } });
    p.reload();
    await p.automations.tick();
    const run = p.automations.status().automations[0].lastRun;
    assert.equal(p.owner(), otherOwner);
    assert.equal(run.state, "delivering");
    assert.equal(run.summary, "Fictional summary.");
    assert.equal(db.prepare("SELECT user_email FROM sessions WHERE id = ?").get(run.sessionId).user_email, owner);
    assert.equal(p.automations._get(run.id).deliveryStarted, false);
    assert.equal(existsSync(delivered), false);
    db.prepare("UPDATE automation_runs SET slot_at = slot_at - ? WHERE id = ?").run(3 * 3_600_000, run.id);
    await p.automations.tick();
    assert.equal(p.automations._get(run.id).state, "delivering");
    assert.equal(p.automations._get(run.id).deliveryStarted, false);
    assert.equal(existsSync(delivered), false);
    put(config(localConfig));
    p.reload();
    await p.automations.tick();
    assert.equal(p.automations._get(run.id).state, "done");
    assert.equal(JSON.parse(readFileSync(delivered, "utf8")).summary, run.summary);
    db.exec("DELETE FROM automation_runs");
  });
  await t.test("local redelivery and restart delivery require the current chat owner", async () => {
    const deliver = join(dir, "deliver");
    const delivered = join(dir, "delivered");
    writeFileSync(deliver, `#!/bin/sh
cat >> "${delivered}"
`, { mode: 0o700 });
    createScheduleSession("local-chat", owner, "Fictional local briefing", "briefing", "local");
    const insert = db.prepare(`INSERT INTO automation_runs
      (id, automation_id, kind, tz, state, created_at, engine, session_id, summary)
      VALUES (?, 'briefing', 'manual', 'UTC', ?, ?, 'local', 'local-chat', 'Fictional')`);
    insert.run("resend", "done", Date.now());
    insert.run("resume", "delivering", Date.now());
    insert.run("expired", "delivering", Date.now() - 13 * 3_600_000);
    const original = config({ ...local, deliver: [deliver], schedule: { ...entry.schedule, time: new Date(Date.now() - 13 * 3_600_000).toISOString().slice(11, 16) } });
    put(original);
    const p = make();
    p.reload();
    p.automations.sweep();
    put(config(local, "other@example.test"));
    assert.deepEqual(p.automations.redeliver("resend"), { ok: false, error: "not_deliverable" });
    await p.automations.tick();
    assert.equal(p.automations._get("resume").state, "delivering");
    assert.equal(p.automations._get("expired").state, "done");
    assert.equal(p.automations._get("expired").errorClass, "expired");
    assert.equal(existsSync(delivered), false);
    put(original);
    await p.automations.tick();
    assert.equal(p.automations._get("resume").state, "done");
    assert.deepEqual(p.automations.redeliver("resend"), { ok: true });
    for (let i = 0; i < 100 && p.automations.activeCount(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(p.automations._get("resend").delivery.telegram, "sent");
  });
  db.close();
});
