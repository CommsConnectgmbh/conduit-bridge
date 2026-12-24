import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const scout of [false, true]) test("atomic session retirement survives process exit: " + (scout ? "Scout" : "normal"), () => {
  const dir = mkdtempSync(join(tmpdir(), "conduit-retirement-"));
  const run = runner(dir,scout);
  try {
    run(`
      ensureSession(sid,owner);
      insertUserMessage(sid,"first","original");
      if (scout) kvSet(key,"1");
      assert.equal(deleteSession(sid,"other@example.test").changes,0);
      intact();
      // The trigger fires only after both session and message are gone,
      // immediately before SQLite attempts the tombstone write.
      db.function("exit_here",()=>process.exit(79));
      db.exec("CREATE TEMP TRIGGER crash BEFORE INSERT ON bridge_kv WHEN NOT EXISTS (SELECT 1 FROM sessions) AND NOT EXISTS (SELECT 1 FROM messages) BEGIN SELECT exit_here(); END");
      deleteSession(sid,owner);
    `,79);
    run(`
      intact();
      db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON bridge_kv BEGIN SELECT RAISE(ABORT,'write failure'); END");
      assert.throws(()=>deleteSession(sid,owner),/write failure/);
      intact();
      db.exec("DROP TRIGGER fail");
      assert.equal(deleteSession(sid,owner).changes,1);
    `);
    run(`
      assert.equal(listMessages(sid,owner),null);
      assert.equal(kvGet(key),scout ? "deleted" : "retired");
    `);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

function runner(dir, scout) {
  return function run(code, expected = 0) {
    const prelude = `
      import assert from "node:assert/strict";
      import { db, ensureSession, insertUserMessage, listMessages, kvGet, kvSet, deleteSession, reserveScoutSession }
        from "${new URL("../../src/db.mjs", import.meta.url).href}";
      const sid = "10000000-0000-4000-8000-000000000001", owner = "owner@example.test";
      const key = "scout.v1:" + sid;
      const scout = ${scout};
      const intact = () => {
        assert.equal(listMessages(sid, owner)[0].content, "original");
        assert.equal(kvGet(key), scout ? "1" : null);
      };
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", prelude + code],
      { env: { ...process.env, DB_DIR:dir }, encoding:"utf8", timeout:10000 });
    assert.equal(result.status, expected, result.stderr);
  }
}

test("atomic Scout reservation survives process exit before marker", () => {
  const dir = mkdtempSync(join(tmpdir(),"conduit-reserve-"));
  const run = runner(dir,true);
  try {
    run(`
      db.function("exit_here",()=>process.exit(79));
      db.exec("CREATE TEMP TRIGGER crash BEFORE INSERT ON bridge_kv WHEN NEW.key LIKE 'scout.v1:%' AND (SELECT count(*) FROM bridge_kv WHERE key LIKE 'scout.%')=2 BEGIN SELECT exit_here(); END");
      reserveScoutSession(sid,"first","business",{ email:owner, ownerEmail:owner });
    `,79);
    run(`
      assert.equal(kvGet(key),null);
      assert.equal(kvGet("scout.principal.v1:"+sid),null);
      assert.equal(kvGet("scout.owner.v1:"+sid),null);
      assert.equal(reserveScoutSession(sid,"first","business",{ email:owner, ownerEmail:owner }),true);
    `);
    run(`
      assert.equal(reserveScoutSession(sid,"second","other",{ email:owner, ownerEmail:owner }),false);
      assert.equal(kvGet(key),"1");
      assert.equal(kvGet("scout.principal.v1:"+sid),"first");
      assert.equal(kvGet("scout.owner.v1:"+sid),"business");
    `);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
