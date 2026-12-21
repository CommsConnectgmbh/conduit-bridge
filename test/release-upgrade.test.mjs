import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("3.10.5 upgrade preserves old rows and adds only run engine columns", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "conduit-upgrade-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dbDir = join(root, "db");
  const legacy = join(root, "legacy");
  mkdirSync(dbDir, { mode: 0o700 });
  mkdirSync(legacy);
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const source = execFileSync("git", ["archive", "2a635c3", "src"], { cwd: repo, maxBuffer: 8 * 1024 * 1024 });
  execFileSync("tar", ["xf", "-"], { cwd: legacy, input: source });
  const owner = "upgrade@example.test";
  writeFileSync(join(dbDir, "automations.json"), JSON.stringify({
    version: 1, owner, tz: "UTC", automations: [{ id: "briefing", title: "Test", schedule: { time: "07:00", days: [1] }, prompt: "Fictional" }],
  }), { mode: 0o600 });
  const run = (cwd, input) => execFileSync(process.execPath, ["--input-type=module", "-e", input], {
    cwd, env: { PATH: process.env.PATH, HOME: root, DB_DIR: dbDir }, encoding: "utf8",
  });
  const schema = `const schema = () => db.prepare("SELECT name, type, tbl_name, sql FROM sqlite_schema ORDER BY name").all();`;
  const oldSchema = JSON.parse(run(legacy, `
    import { db, createScheduleSession, insertAssistantPlaceholder, setTurnOrigin, appendAssistant } from "./src/db.mjs";
    import { ensureAutomationSchema } from "./src/automations.mjs";
    ${schema}
    ensureAutomationSchema(db);
    const insert = db.prepare("INSERT INTO automation_runs (id, automation_id, kind, tz, state, created_at, summary) VALUES (?, 'briefing', 'manual', 'UTC', ?, 1, ?)");
    for (const state of ["claimed", "collecting", "summarizing", "delivering", "done"]) insert.run(state, state, state === "done" ? "Fictional prior result" : null);
    createScheduleSession("historic", "${owner}", "Fictional briefing", "briefing");
    insertAssistantPlaceholder("historic", "answer", null, "opus", "ok", "claude");
    setTurnOrigin("historic", "answer", "schedule", "scheduled");
    appendAssistant("answer", "Fictional Claude answer", "historic");
    console.log(JSON.stringify(schema()));
  `));
  const currentSchema = JSON.parse(run(repo, `
    import assert from "node:assert/strict";
    import { db, listMessages } from "./src/db.mjs";
    import { createPhase4 } from "./src/phase4.mjs";
    ${schema}
    const phase = createPhase4({ db, dbDir: process.env.DB_DIR, log: () => {}, knownOwners: () => ["${owner}"], ownerEmail: () => "${owner}", activeTurns: () => 0, maxTurns: 1 });
    phase.automations.reload();
    phase.automations.sweep();
    const get = db.prepare("SELECT state, error_class, engine, local_model, summary FROM automation_runs WHERE id = ?");
    for (const state of ["claimed", "collecting", "summarizing", "delivering"]) {
      assert.deepEqual({ ...get.get(state) }, { state: "failed", error_class: "engine_unconfirmed", engine: null, local_model: null, summary: null });
    }
    assert.equal(db.prepare("SELECT count(*) AS n FROM automation_runs").get().n, 5);
    assert.equal(get.get("done").summary, "Fictional prior result");
    assert.equal(listMessages("historic", "${owner}").at(-1).content, "Fictional Claude answer");
    assert.equal(phase.mayCloud({ kind: "followup", automationId: "briefing", sid: "historic" }), true);
    console.log(JSON.stringify(schema()));
  `));
  const runs = currentSchema.find(({ name }) => name === "automation_runs");
  assert.ok(runs.sql.includes(", engine TEXT, local_model TEXT"));
  runs.sql = runs.sql.replace(", engine TEXT, local_model TEXT", "");
  assert.deepEqual(currentSchema, oldSchema);
});
