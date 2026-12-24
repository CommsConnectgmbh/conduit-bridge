import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Scout reservation requires a configured or locally paired owner", async () => {
  const dir = mkdtempSync(join(tmpdir(),"scout-reservation-"));
  process.env.DB_DIR = dir;
  try {
    const { addE2eDevice, kvGet, reserveScoutSession } = await import("../src/db.mjs");
    const ownerEmail = "owner@example.test";
    const email = "other@example.test";
    assert.equal(reserveScoutSession("draft","principal","account",{ email, ownerEmail }),false);
    assert.equal(reserveScoutSession("draft","principal","account",{ email }),false);
    for (const prefix of ["scout.v1:","scout.owner.v1:","scout.principal.v1:"]) {
      assert.equal(kvGet(prefix + "draft"),null);
    }
    assert.equal(reserveScoutSession("draft","principal","account",{ email:ownerEmail, ownerEmail }),true);
    assert.equal(kvGet("scout.owner.v1:draft"),"account");

    const pair = (k,email,pairedVia) => addE2eDevice({
      pubkey:k.repeat(64),deviceId:k.repeat(16),email,pairedVia,
    });
    pair("a",ownerEmail,"localhost");
    pair("b",email,"device:" + "b".repeat(16));
    assert.equal(reserveScoutSession("foreign","foreign-principal","account",{ email }),false);
    assert.equal(kvGet("scout.v1:foreign"),null);
    assert.equal(reserveScoutSession("local","local-principal","account",{ email:ownerEmail }),true);
    pair("a",ownerEmail,"device:" + "a".repeat(16));
    assert.equal(reserveScoutSession("repaired","local-principal","account",{ email:ownerEmail }),true);
    pair("c",email,"localhost");
    assert.equal(reserveScoutSession("ambiguous","local-principal","account",{ email:ownerEmail }),false);
    assert.equal(kvGet("scout.v1:ambiguous"),null);
  } finally {
    // Windows keeps the open database file locked until the process ends.
    try { rmSync(dir,{ recursive:true, force:true, maxRetries:10, retryDelay:200 }); } catch {}
  }
});
