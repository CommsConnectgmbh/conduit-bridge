// Scout's notices while the app is closed: what is due, when it may speak,
// and that nothing is said twice or leaks its text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createScoutNotify, duePoints, localStamp, noticeText, MAX_PER_DAY } from "../src/scout-notify.mjs";

const TZ = "Europe/Berlin", ME = "owner@example.com";
const at = (s) => Date.parse(s + ":00+01:00"); // December: CET
const todo = (id, text, done = false) => ({ id, text, done });

function rig({ todos = [], stuck = [], now = at("2026-12-18T10:00"), send } = {}) {
  const kv = new Map(), sent = [], w = { todos, stuck, now, kv, sent, held: false };
  const make = () => createScoutNotify({ kvGet: (k) => kv.get(k) ?? null, kvSet: (k, v) => kv.set(k, v),
    todos: () => w.todos, stuck: () => w.stuck, held: () => w.held, tz: () => TZ, now: () => w.now,
    send: send || (async (n) => { sent.push(n); return "sent"; }) });
  w.n = make(); w.restart = () => { w.n = make(); };
  return w;
}

test("a day is due at 08:00, a time at that time, done and undated never, older than yesterday is no news", () => {
  const ids = (now, ...t) => duePoints({ todos: t, now: at(now), tz: TZ }).map((p) => p.token);
  const day = todo("a", "2026-12-18 · X"), time = todo("b", "2026-12-18 14:30 · X");
  assert.deepEqual(ids("2026-12-18T07:59", day, time), []);
  assert.deepEqual(ids("2026-12-18T08:00", day, time), ["todo:a:2026-12-18 08:00"]);
  assert.deepEqual(ids("2026-12-18T14:30", time), ["todo:b:2026-12-18 14:30"]);
  assert.deepEqual(ids("2026-12-18T12:00", todo("c", "no date"), todo("d", "2026-12-18 · X", true), todo("e", "2026-12-16 · X"), todo("f", "2026-12-19 · X")), []);
  assert.equal(ids("2026-12-18T12:00", todo("g", "2026-12-17 · X")).length, 1);
  assert.deepEqual(localStamp(Date.parse("2026-12-17T23:30:00Z"), TZ), { day: "2026-12-18", time: "00:30" });
});

test("a stuck chat counts after five minutes and for a day", () => {
  const now = at("2026-12-18T12:00");
  const n = (age) => duePoints({ stuck: [{ id: "s", at: now - age }], now, tz: TZ }).length;
  assert.deepEqual([n(60_000), n(5 * 60_000), n(23 * 3600_000), n(25 * 3600_000)], [0, 1, 1, 0]);
});

test("several points make one notice without any of their text", async () => {
  const w = rig({ now: at("2026-12-18T07:00") });
  w.n.set(ME, true);
  w.todos = [todo("a", "2026-12-18 · Geheimer Text"), todo("b", "2026-12-18 · Noch einer")];
  w.stuck = [{ id: "s", at: at("2026-12-18T06:00") }];
  assert.equal(await w.n.tick(ME), "quiet");
  w.now = at("2026-12-18T08:00");
  assert.equal(await w.n.tick(ME), "sent");
  assert.deepEqual(w.sent.map(({ email, title, text }) => ({ email, title, text })),
    [{ email: ME, title: "Conduit Scout", text: "2 Aufgaben sind fällig, ein Projekt kommt nicht weiter." }]);
  assert.equal(await w.n.tick(ME), "idle");
  w.restart();
  assert.equal(await w.n.tick(ME), "idle", "remembered across a restart");
  assert.ok(![...w.kv.values()].join().includes("Geheim"));
  w.todos = [todo("a", "2026-12-18 09:00 · Geheimer Text")];
  w.now = at("2026-12-18T09:00");
  assert.equal(await w.n.tick(ME), "sent", "a new date is a new point");
  assert.equal(noticeText([{ kind: "stuck" }]), "Ein Projekt kommt nicht weiter.");
});

test("off by default, per account, silent about what was open when switched on, silent during the emergency stop", async () => {
  const w = rig({ todos: [todo("a", "2026-12-18 · X")] });
  assert.equal(w.n.enabled(ME), false);
  assert.equal(await w.n.tick(ME), "idle");
  w.n.set(ME, true);
  assert.equal(w.n.enabled("other@example.com"), false);
  assert.equal(await w.n.tick(ME), "idle");
  w.todos.push(todo("b", "2026-12-18 · Y"));
  w.held = true;
  assert.equal(await w.n.tick(ME), "idle");
  w.held = false;
  w.n.set(ME, false);
  assert.equal(await w.n.tick(ME), "idle");
  assert.equal(w.sent.length, 0);
  assert.equal(await w.n.tick(null), "idle");
});

test("nothing from 21 to 8, held back until morning; at most four a day", async () => {
  const w = rig({ now: at("2026-12-18T20:00") });
  w.n.set(ME, true);
  w.todos = [todo("n", "2026-12-18 21:00 · X")];
  w.now = at("2026-12-18T21:00");
  assert.equal(await w.n.tick(ME), "quiet");
  w.now = at("2026-12-19T07:59");
  assert.equal(await w.n.tick(ME), "quiet");
  for (let i = 0; i < MAX_PER_DAY; i++) {
    w.now = at(`2026-12-19T${String(8 + i).padStart(2, "0")}:00`);
    assert.equal(await w.n.tick(ME), "sent");
    w.todos.push(todo("m" + i, "2026-12-19 · X"));
  }
  w.now = at("2026-12-19T18:00");
  assert.equal(await w.n.tick(ME), "limit");
  w.now = at("2026-12-20T08:00");
  assert.equal(await w.n.tick(ME), "sent", "carried over to the next day");
});

test("only a definite non-delivery is retried and throwing preserves the reservation", async () => {
  let answer = "failed", calls = 0;
  const w = rig({ send: async () => { calls++; if (answer === "throw") throw Error("x"); return answer; } });
  w.n.set(ME, true);
  w.todos = [todo("a", "2026-12-18 · X")];
  assert.equal(await w.n.tick(ME), "failed");
  assert.equal(await w.n.tick(ME), "idle");
  w.now += 15 * 60_000; answer = "throw";
  assert.equal(await w.n.tick(ME), "unknown");
  w.restart();
  assert.equal(await w.n.tick(ME), "idle");
  assert.equal(calls, 2);
});

test("disabling a notice aborts its signal even if immediately re-enabled", async () => {
  const delivered = Promise.withResolvers();
  let signal;
  const w = rig({ send: async (n) => { signal = n.signal; return delivered.promise; } });
  w.n.set(ME, true);
  w.todos = [todo("a", "2026-12-18 · X")];
  const pending = w.n.tick(ME);
  w.n.set(ME, false);
  w.n.set(ME, true);
  delivered.resolve("failed");
  assert.equal(signal?.aborted, true);
  assert.equal(await pending, "unknown");
  assert.equal(await w.n.tick(ME), "idle");
});
