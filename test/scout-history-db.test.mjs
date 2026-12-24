import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const email = "owner@example.test";

test("Scout visibility precedes title, message, step, task and audit limits", async t => {
  const dir = mkdtempSync(join(tmpdir(),"scout-history-"));
  process.env.DB_DIR = dir;
  const { db, searchHistory, listTasks, listAudit, kvSet } = await import("../src/db.mjs");
  t.after(() => { db.close(); rmSync(dir,{ recursive:true, force:true }); });
  const session = db.prepare("INSERT INTO sessions (id,user_email,title,created_at,updated_at) VALUES (?,?,?,?,?)");
  const message = db.prepare("INSERT INTO messages (id,session_id,role,content,ts,turn_status) VALUES (?,?,'assistant','needle',?,'ok')");
  const step = db.prepare("INSERT INTO audit_log (id,session_id,assistant_id,ts,tool,summary,status) VALUES (?,?,?,?,'fixture','needle','done')");
  const add = (id, ts, owner = email) => {
    session.run(id,owner,"needle " + id,ts,ts);
    message.run("m-" + id,id,ts);
    step.run("a-" + id,id,"m-" + id,ts);
  };
  add("plain",1);
  add("allowed-scout",2);
  kvSet("scout.v1:allowed-scout","1");

  const read = visibleScoutIds => ({
    search:searchHistory(email,"needle",{ limit:2, maxScan:2, visibleScoutIds }),
    tasks:listTasks(email,{ limit:3, visibleScoutIds }),
    audit:listAudit(email,{ limit:2, visibleScoutIds }),
  });
  const readModes = () => [read(["allowed-scout"]),read([]),read([])];
  const baseline = readModes();
  for (const [i,expected] of [["allowed-scout","plain"],["plain"],["plain"]].entries()) {
    const { search, tasks, audit } = baseline[i];
    assert.deepEqual(search.sessions.map(r => r.id),expected);
    assert.deepEqual(search.hits.map(r => r.sessionId),expected);
    assert.deepEqual(search.steps.map(r => r.sessionId),expected);
    assert.equal(search.truncated,false);
    assert.deepEqual(tasks.tasks.map(r => r.sessionId),expected);
    assert.equal(tasks.limited,false);
    assert.deepEqual(audit.map(r => r.session_id),expected);
  }
  for (let i = 0; i < 501; i++) {
    const id = "hidden-" + i;
    add(id,i + 3);
    kvSet("scout.v1:" + id,"1");
  }
  add("different-account",1000,"other@example.test");
  assert.deepEqual(readModes(),baseline);
});
