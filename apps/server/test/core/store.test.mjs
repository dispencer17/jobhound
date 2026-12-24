import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore, canonicalTime, isFarFuture, FUTURE_SLACK_MS } from "../../src/core/store.mjs";

const T0 = "2026-12-08T10:00:00.000Z";
const at = (iso, plusMs = 0) => new Date(Date.parse(iso) + plusMs).toISOString();

// A store on a fresh in-memory database with a clock the test moves by hand.
function setup(start = T0) {
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(start) };
  const logged = [];
  const store = createStore(db, { now: () => new Date(clock.ms), log: line => logged.push(String(line)) });
  const seen = { job: [], setting: [] };
  store.on("job", row => seen.job.push(row));
  store.on("setting", row => seen.setting.push(row));
  return { db, store, clock, logged, seen, close: () => closeDb(db) };
}

describe("createStore", () => {
  test("the store is an EventEmitter", () => {
    const s = setup();
    try {
      assert.ok(s.store instanceof EventEmitter);
    } finally { s.close(); }
  });

  test("works without options (real clock)", () => {
    const db = openDb(":memory:");
    try {
      const store = createStore(db);
      const row = store.setSetting("weights", { a: 1 });
      assert.ok(Math.abs(Date.parse(row.updated_at) - Date.now()) < 5000);
    } finally { closeDb(db); }
  });
});

describe("job rows", () => {
  test("an empty store lists nothing", () => {
    const s = setup();
    try {
      assert.deepEqual(s.store.listJobRows(), []);
      assert.deepEqual(s.store.listJobs(), []);
      assert.equal(s.store.getJobRow("nope"), null);
    } finally { s.close(); }
  });

  test("new rows are applied and come back as plain objects with the payload parsed", () => {
    const s = setup();
    try {
      const res = s.store.upsertJobRows([
        { id: "a", payload: { company: "Acme", scores: { rolefit: 8 } }, updated_at: T0, deleted: false },
        { id: "b", payload: { company: "Beta" }, updated_at: at(T0, 1000), deleted: true }
      ]);
      assert.deepEqual(res.skipped, []);
      assert.deepEqual(res.applied, [
        { id: "a", payload: { company: "Acme", scores: { rolefit: 8 } }, updated_at: T0, deleted: false },
        { id: "b", payload: { company: "Beta" }, updated_at: at(T0, 1000), deleted: true }
      ]);
      assert.deepEqual(s.store.getJobRow("a"), res.applied[0]);
      assert.equal(Object.getPrototypeOf(s.store.getJobRow("a")), Object.prototype);
      assert.deepEqual(s.store.listJobRows().map(r => r.id), ["a", "b"]);
      assert.deepEqual(s.store.listJobRows({ includeDeleted: false }).map(r => r.id), ["a"]);
      assert.deepEqual(s.store.listJobRows({}).map(r => r.id), ["a", "b"]);
    } finally { s.close(); }
  });

  test("the payload is stored as JSON text", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { company: "Acme" }, updated_at: T0 }]);
      const raw = s.db.prepare("SELECT payload, deleted FROM jobs WHERE id = ?").get("a");
      assert.equal(typeof raw.payload, "string");
      assert.deepEqual(JSON.parse(raw.payload), { company: "Acme" });
      assert.equal(raw.deleted, 0);
    } finally { s.close(); }
  });

  test("last write wins: only a strictly newer updated_at replaces the stored row", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { v: 1 }, updated_at: T0 }]);

      const older = s.store.upsertJobRows([{ id: "a", payload: { v: "older" }, updated_at: at(T0, -1) }]);
      assert.deepEqual(older, { applied: [], skipped: ["a"] });

      const same = s.store.upsertJobRows([{ id: "a", payload: { v: "same" }, updated_at: T0 }]);
      assert.deepEqual(same, { applied: [], skipped: ["a"] });
      assert.deepEqual(s.store.getJobRow("a").payload, { v: 1 });

      const newer = s.store.upsertJobRows([{ id: "a", payload: { v: 2 }, updated_at: at(T0, 1), deleted: true }]);
      assert.deepEqual(newer.skipped, []);
      assert.deepEqual(s.store.getJobRow("a"), { id: "a", payload: { v: 2 }, updated_at: at(T0, 1), deleted: true });
    } finally { s.close(); }
  });

  test("force applies an equal or older row", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { v: 1 }, updated_at: T0 }]);
      const same = s.store.upsertJobRows([{ id: "a", payload: { v: "same" }, updated_at: T0 }], { force: true });
      assert.equal(same.applied.length, 1);
      const older = s.store.upsertJobRows([{ id: "a", payload: { v: "older" }, updated_at: at(T0, -5000) }], { force: true });
      assert.equal(older.applied.length, 1);
      assert.deepEqual(s.store.getJobRow("a"), { id: "a", payload: { v: "older" }, updated_at: at(T0, -5000), deleted: false });
    } finally { s.close(); }
  });

  test("a mixed batch reports each row, and later rows in the batch see earlier ones", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "old", payload: { v: 1 }, updated_at: T0 }]);
      const res = s.store.upsertJobRows([
        { id: "old", payload: { v: "stale" }, updated_at: at(T0, -10) },
        { id: "new", payload: { v: 1 }, updated_at: T0 },
        { id: "new", payload: { v: "same stamp" }, updated_at: T0 },
        { id: "new", payload: { v: 2 }, updated_at: at(T0, 10) }
      ]);
      assert.deepEqual(res.applied.map(r => [r.id, r.payload.v]), [["new", 1], ["new", 2]]);
      assert.deepEqual(res.skipped, ["old", "new"]);
      assert.deepEqual(s.store.getJobRow("new").payload, { v: 2 });
    } finally { s.close(); }
  });

  test("a missing updated_at is stamped with the clock", () => {
    const s = setup();
    try {
      const res = s.store.upsertJobRows([{ id: "a", payload: {} }, { id: "b", payload: {}, updated_at: null }, { id: "c", payload: {}, updated_at: "" }]);
      assert.deepEqual(res.applied.map(r => r.updated_at), [T0, T0, T0]);
      assert.deepEqual(res.applied.map(r => r.deleted), [false, false, false]);
    } finally { s.close(); }
  });

  test("timestamps are compared as instants and stored in one canonical form", () => {
    const s = setup();
    try {
      // What the old Supabase project returns: microseconds and a numeric offset.
      const res = s.store.upsertJobRows([{ id: "a", payload: { v: 1 }, updated_at: "2026-12-08T10:00:00.123456+00:00" }]);
      assert.equal(res.applied[0].updated_at, "2026-12-08T10:00:00.123Z");

      // 11:30 at +02:00 is 09:30 UTC: older, although the text sorts after the stored one.
      const earlier = s.store.upsertJobRows([{ id: "a", payload: { v: 2 }, updated_at: "2026-12-08T11:30:00+02:00" }]);
      assert.deepEqual(earlier.skipped, ["a"]);

      // The same instant written another way is still "equal", so it is skipped.
      const same = s.store.upsertJobRows([{ id: "a", payload: { v: 3 }, updated_at: "2026-12-08 12:00:00.123+02" }]);
      assert.deepEqual(same.skipped, ["a"]);

      const later = s.store.upsertJobRows([{ id: "a", payload: { v: 4 }, updated_at: "2026-12-08T05:00:01-05:00" }]);
      assert.equal(later.applied[0].updated_at, "2026-12-08T10:00:01.000Z");
    } finally { s.close(); }
  });

  test("canonicalTime understands the formats that turn up in exports", () => {
    assert.equal(canonicalTime("2026-03-04T00:00:00.000Z"), "2026-03-04T00:00:00.000Z");
    assert.equal(canonicalTime("2026-03-04T00:00:00Z"), "2026-03-04T00:00:00.000Z");
    assert.equal(canonicalTime("2026-03-04 02:00:00.5+02"), "2026-03-04T00:00:00.500Z");
    assert.equal(canonicalTime("2026-03-04T00:00:00.999999+00:00"), "2026-03-04T00:00:00.999Z");
    assert.equal(canonicalTime("2026-03-04T00:00:00"), "2026-03-04T00:00:00.000Z");   // no zone → UTC, never the machine's zone
    assert.equal(canonicalTime("2026-03-04"), "2026-03-04T00:00:00.000Z");
    assert.equal(canonicalTime(new Date("2026-03-04T00:00:00.000Z")), "2026-03-04T00:00:00.000Z");
    for (const bad of ["yesterday", "1", "2026-13-01T00:00:00Z", "03/04/2026", 12345, {}, true, new Date("nope")]) {
      assert.equal(canonicalTime(bad), null, `should refuse ${String(bad)}`);
    }
  });

  test("a bad row refuses the whole batch and writes nothing", () => {
    const s = setup();
    try {
      const good = { id: "good", payload: { v: 1 }, updated_at: T0 };
      const bad = [
        null, "text", { payload: {} }, { id: "", payload: {} }, { id: "x" }, { id: "x", payload: null },
        { id: "x", payload: [1] }, { id: "x", payload: "str" }, { id: "x", payload: {}, updated_at: "not a time" },
        { id: "x", payload: {}, updated_at: 5 }
      ];
      for (const row of bad) {
        assert.throws(() => s.store.upsertJobRows([good, row]), err => {
          assert.equal(err.status, 400);
          assert.equal(err.code, "INVALID_ROW");
          return true;
        }, `should refuse ${JSON.stringify(row)}`);
      }
      assert.throws(() => s.store.upsertJobRows("nope"), /array/i);
      assert.deepEqual(s.store.listJobRows(), []);
      assert.deepEqual(s.seen.job, []);
      assert.equal(s.db.isTransaction, false);
    } finally { s.close(); }
  });

  test("\"job\" is emitted once per applied row, with the written row, and never for a skipped one", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { v: 1 }, updated_at: T0 }, { id: "b", payload: { v: 1 }, updated_at: T0 }]);
      s.store.upsertJobRows([{ id: "a", payload: { v: 0 }, updated_at: at(T0, -1) }, { id: "b", payload: { v: 2 }, updated_at: at(T0, 1) }]);
      assert.deepEqual(s.seen.job, [
        { id: "a", payload: { v: 1 }, updated_at: T0, deleted: false },
        { id: "b", payload: { v: 1 }, updated_at: T0, deleted: false },
        { id: "b", payload: { v: 2 }, updated_at: at(T0, 1), deleted: false }
      ]);
    } finally { s.close(); }
  });

  test("events fire only after the write is committed (checked from a second connection)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
    const file = path.join(dir, "job-hound.db");
    const db = openDb(file);
    const other = openDb(file);
    try {
      const store = createStore(db, { now: () => new Date(T0) });
      const seenByOther = [];
      store.on("job", row => {
        assert.equal(db.isTransaction, false);
        seenByOther.push(other.prepare("SELECT id FROM jobs ORDER BY id").all().map(r => r.id).join(","));
        assert.equal(store.getJobRow(row.id).updated_at, row.updated_at);
      });
      store.on("setting", row => {
        seenByOther.push(other.prepare("SELECT payload FROM settings WHERE key = ?").get(row.key).payload);
      });
      store.upsertJobRows([{ id: "a", payload: {}, updated_at: T0 }, { id: "b", payload: {}, updated_at: T0 }]);
      store.setSetting("weights", { w: 1 });
      store.updateSetting("weights", w => ({ ...w, x: 2 }));
      assert.deepEqual(seenByOther, ["a,b", "a,b", "{\"w\":1}", "{\"w\":1,\"x\":2}"]);
    } finally {
      closeDb(other);
      closeDb(db);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(dir), false);
  });

  test("a listener that throws cannot undo the write, hide it from the caller, or starve later listeners", () => {
    const db = openDb(":memory:");
    try {
      const logged = [];
      const store = createStore(db, { now: () => new Date(T0), log: line => logged.push(String(line)) });
      const later = [];
      store.on("job", () => { throw new Error("listener blew up"); });
      store.on("job", row => later.push(row.id));
      const res = store.upsertJobRows([{ id: "a", payload: {}, updated_at: T0 }, { id: "b", payload: {}, updated_at: T0 }]);
      assert.equal(res.applied.length, 2);
      assert.deepEqual(later, ["a", "b"]);
      assert.equal(store.listJobRows().length, 2);
      assert.equal(logged.length, 2);
      assert.match(logged[0], /listener blew up/);
    } finally { closeDb(db); }
  });

  test("a corrupt payload row is skipped by the lists instead of crashing them", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { v: 1 }, updated_at: T0 }, { id: "c", payload: { v: 3 }, updated_at: T0 }]);
      s.db.prepare("INSERT INTO jobs (id, payload, updated_at, deleted) VALUES (?, ?, ?, 0)").run("broken", "{not json", T0);
      s.db.prepare("INSERT INTO jobs (id, payload, updated_at, deleted) VALUES (?, ?, ?, 0)").run("wrong-shape", "[1,2]", T0);
      assert.deepEqual(s.store.listJobRows().map(r => r.id), ["a", "c"]);
      assert.deepEqual(s.store.listJobs().map(j => j.id), ["a", "c"]);
      assert.equal(s.store.getJobRow("broken"), null);
      assert.ok(s.logged.some(line => /broken/.test(line)), "the skipped row should be mentioned in the log");

      // A newer write repairs the row through the normal rule.
      const res = s.store.upsertJobRows([{ id: "broken", payload: { fixed: true }, updated_at: at(T0, 1) }]);
      assert.equal(res.applied.length, 1);
      assert.deepEqual(s.store.getJobRow("broken").payload, { fixed: true });
    } finally { s.close(); }
  });
});

describe("jobs in the app's shape", () => {
  test("listJobs flattens the payload, leaves tombstones out, and the row's own columns win", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([
        { id: "a", payload: { company: "Acme", role: "Engineer", id: "payload-id", updated_at: "1999-01-01T00:00:00.000Z", deleted: true }, updated_at: T0 },
        { id: "gone", payload: { company: "Gone" }, updated_at: T0, deleted: true }
      ]);
      const jobs = s.store.listJobs();
      assert.deepEqual(jobs, [{ id: "a", updated_at: T0, deleted: false, company: "Acme", role: "Engineer" }]);
      assert.deepEqual(Object.keys(jobs[0]).slice(0, 3), ["id", "updated_at", "deleted"]);
    } finally { s.close(); }
  });

  test("upsertJobs splits id/updated_at/deleted off the payload, stamps now and force-applies", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { company: "Old" }, updated_at: at(T0, -60000) }]);
      const res = s.store.upsertJobs([
        { id: "a", company: "Acme", updated_at: "2001-01-01T00:00:00.000Z", deleted: false, scores: { rolefit: 7 } },
        { id: "b", company: "Beta", deleted: true }
      ]);
      assert.deepEqual(res.skipped, []);
      assert.deepEqual(s.store.getJobRow("a"), { id: "a", payload: { company: "Acme", scores: { rolefit: 7 } }, updated_at: T0, deleted: false });
      assert.deepEqual(s.store.getJobRow("b"), { id: "b", payload: { company: "Beta" }, updated_at: T0, deleted: true });
      assert.deepEqual(s.seen.job.map(r => r.id), ["a", "a", "b"]);
      assert.deepEqual(s.store.listJobs().map(j => j.id), ["a"]);
    } finally { s.close(); }
  });

  test("upsertJobs round-trips what listJobs returns", () => {
    const s = setup();
    try {
      s.store.upsertJobs([{ id: "a", company: "Acme", listing: "active" }]);
      s.clock.ms += 1000;
      const [job] = s.store.listJobs();
      s.store.upsertJobs([{ ...job, listing: "review" }]);
      assert.deepEqual(s.store.getJobRow("a"), { id: "a", payload: { company: "Acme", listing: "review" }, updated_at: at(T0, 1000), deleted: false });
    } finally { s.close(); }
  });

  test("a server-side write always lands strictly after the stored stamp, so clients' last-write-wins accepts it", () => {
    const s = setup();
    try {
      // A phone whose clock runs five minutes fast wrote this row.
      const ahead = at(T0, 5 * 60 * 1000);
      s.store.upsertJobRows([{ id: "a", payload: { v: "phone" }, updated_at: ahead }]);
      s.store.upsertJobs([{ id: "a", v: "server" }]);
      assert.deepEqual(s.store.getJobRow("a"), { id: "a", payload: { v: "server" }, updated_at: at(ahead, 1), deleted: false });

      // Two writes inside the same millisecond still get distinct, increasing stamps.
      s.store.upsertJobs([{ id: "n", v: 1 }]);
      s.store.upsertJobs([{ id: "n", v: 2 }]);
      assert.equal(s.store.getJobRow("n").updated_at, at(T0, 1));
    } finally { s.close(); }
  });

  test("upsertJobs refuses a job without an id and writes nothing", () => {
    const s = setup();
    try {
      assert.throws(() => s.store.upsertJobs([{ id: "ok", company: "A" }, { company: "No id" }]), /id/i);
      assert.throws(() => s.store.upsertJobs([null]), /job/i);
      assert.deepEqual(s.store.listJobRows(), []);
    } finally { s.close(); }
  });
});

describe("settings", () => {
  test("put, get and list a setting row", () => {
    const s = setup();
    try {
      assert.equal(s.store.getSettingRow("weights"), null);
      const res = s.store.putSettingRow({ key: "weights", payload: { rolefit: 3 }, updated_at: T0 });
      assert.deepEqual(res, { applied: true, row: { key: "weights", payload: { rolefit: 3 }, updated_at: T0 } });
      assert.deepEqual(s.store.getSettingRow("weights"), res.row);
      s.store.putSettingRow({ key: "agent_log", payload: [{ run: 1 }] });
      s.store.putSettingRow({ key: "schema_version", payload: 7 });
      assert.deepEqual(s.store.listSettingRows(), [
        { key: "weights", payload: { rolefit: 3 }, updated_at: T0 },
        { key: "agent_log", payload: [{ run: 1 }], updated_at: T0 },
        { key: "schema_version", payload: 7, updated_at: T0 }
      ]);
      assert.deepEqual(s.seen.setting.map(r => r.key), ["weights", "agent_log", "schema_version"]);
    } finally { s.close(); }
  });

  test("last write wins for settings too, and a skipped write hands back the stored row", () => {
    const s = setup();
    try {
      s.store.putSettingRow({ key: "profile", payload: { v: 1 }, updated_at: T0 });
      const stored = { key: "profile", payload: { v: 1 }, updated_at: T0 };

      assert.deepEqual(s.store.putSettingRow({ key: "profile", payload: { v: "older" }, updated_at: at(T0, -1) }), { applied: false, row: stored });
      assert.deepEqual(s.store.putSettingRow({ key: "profile", payload: { v: "same" }, updated_at: T0 }), { applied: false, row: stored });
      assert.equal(s.seen.setting.length, 1);

      const forced = s.store.putSettingRow({ key: "profile", payload: { v: "forced" }, updated_at: T0 }, { force: true });
      assert.deepEqual(forced, { applied: true, row: { key: "profile", payload: { v: "forced" }, updated_at: T0 } });

      const newer = s.store.putSettingRow({ key: "profile", payload: { v: 2 }, updated_at: "2026-12-08T10:00:00.001+00:00" });
      assert.deepEqual(newer, { applied: true, row: { key: "profile", payload: { v: 2 }, updated_at: at(T0, 1) } });
      assert.equal(s.seen.setting.length, 3);
    } finally { s.close(); }
  });

  test("a bad setting row is refused", () => {
    const s = setup();
    try {
      for (const row of [null, {}, { key: "", payload: 1 }, { key: "k" }, { key: "k", payload: 1, updated_at: "soon" }, { key: 5, payload: 1 }]) {
        assert.throws(() => s.store.putSettingRow(row), err => err.status === 400 && err.code === "INVALID_ROW", JSON.stringify(row));
      }
      assert.deepEqual(s.store.listSettingRows(), []);
    } finally { s.close(); }
  });

  test("getSetting returns the payload, or the fallback when the row is absent, null or corrupt", () => {
    const s = setup();
    try {
      assert.equal(s.store.getSetting("profile"), null);
      assert.deepEqual(s.store.getSetting("profile", { titles: [] }), { titles: [] });
      s.store.setSetting("profile", { titles: ["Engineer"] });
      assert.deepEqual(s.store.getSetting("profile", {}), { titles: ["Engineer"] });
      s.store.setSetting("flag", false);
      assert.equal(s.store.getSetting("flag", true), false);
      s.store.setSetting("nothing", null);
      assert.equal(s.store.getSetting("nothing", "fallback"), "fallback");

      s.db.prepare("INSERT INTO settings (key, payload, updated_at) VALUES (?, ?, ?)").run("broken", "{oops", T0);
      assert.deepEqual(s.store.getSetting("broken", { ok: 1 }), { ok: 1 });
      assert.equal(s.store.getSettingRow("broken"), null);
      assert.deepEqual(s.store.listSettingRows().map(r => r.key), ["profile", "flag", "nothing"]);
    } finally { s.close(); }
  });

  test("setSetting stamps now, overwrites whatever is there and emits", () => {
    const s = setup();
    try {
      s.store.putSettingRow({ key: "agent", payload: { enabled: false }, updated_at: at(T0, 60000) });
      const row = s.store.setSetting("agent", { enabled: true });
      // Stored stamp was a minute ahead of the clock: the server write still lands after it.
      assert.deepEqual(row, { key: "agent", payload: { enabled: true }, updated_at: at(T0, 60001) });
      assert.deepEqual(s.store.getSettingRow("agent"), row);
      assert.deepEqual(s.seen.setting.at(-1), row);

      const fresh = s.store.setSetting("remote", { enabled: false, bind: "tailscale" });
      assert.equal(fresh.updated_at, T0);
      assert.throws(() => s.store.setSetting("x", undefined), /payload/i);
      assert.throws(() => s.store.setSetting("", {}), /key/i);
    } finally { s.close(); }
  });

  test("updateSetting reads, changes and writes in one step", () => {
    const s = setup();
    try {
      // Absent row: fn gets the fallback.
      const first = s.store.updateSetting("decisions", cur => ({ ...cur, items: [...(cur.items || []), "a"] }));
      assert.deepEqual(first, { key: "decisions", payload: { items: ["a"] }, updated_at: T0 });

      s.clock.ms += 5;
      const second = s.store.updateSetting("decisions", cur => ({ ...cur, items: [...cur.items, "b"] }));
      assert.deepEqual(second, { key: "decisions", payload: { items: ["a", "b"] }, updated_at: at(T0, 5) });
      assert.deepEqual(s.store.getSetting("decisions"), { items: ["a", "b"] });
      assert.deepEqual(s.seen.setting, [first, second]);
    } finally { s.close(); }
  });

  test("updateSetting accepts a function that edits in place and returns nothing", () => {
    const s = setup();
    try {
      s.store.setSetting("agent", { enabled: true });
      s.store.updateSetting("agent", agent => { agent.last_run = "2026-12-08"; });
      assert.deepEqual(s.store.getSetting("agent"), { enabled: true, last_run: "2026-12-08" });
    } finally { s.close(); }
  });

  test("updateSetting never hands out the caller's fallback object to be mutated", () => {
    const s = setup();
    try {
      const fallback = { items: [] };
      s.store.updateSetting("corrections", cur => { cur.items.push("x"); }, fallback);
      assert.deepEqual(fallback, { items: [] });
      assert.deepEqual(s.store.getSetting("corrections"), { items: ["x"] });
      s.store.updateSetting("agent_log", log => [{ run: 1 }, ...log], []);
      assert.deepEqual(s.store.getSetting("agent_log"), [{ run: 1 }]);
    } finally { s.close(); }
  });

  test("updateSetting rolls back and emits nothing when the function throws", () => {
    const s = setup();
    try {
      s.store.setSetting("agent", { enabled: true });
      assert.throws(() => s.store.updateSetting("agent", agent => {
        agent.enabled = false;
        s.store.setSetting("side_effect", { written: true });     // joins the same transaction
        throw new Error("changed my mind");
      }), /changed my mind/);
      assert.deepEqual(s.store.getSetting("agent"), { enabled: true });
      assert.equal(s.store.getSettingRow("side_effect"), null);
      assert.deepEqual(s.seen.setting.map(r => r.key), ["agent"]);
      assert.equal(s.db.isTransaction, false);
      // The store still works afterwards.
      s.store.setSetting("agent", { enabled: false });
      assert.deepEqual(s.store.getSetting("agent"), { enabled: false });
    } finally { s.close(); }
  });

  test("updateSetting refuses an async function, because a transaction cannot wait", () => {
    const s = setup();
    try {
      s.store.setSetting("agent", { enabled: true });
      assert.throws(() => s.store.updateSetting("agent", async agent => ({ ...agent, enabled: false })), /async|promise/i);
      assert.throws(() => s.store.updateSetting("agent", "not a function"), /function/i);
      assert.deepEqual(s.store.getSetting("agent"), { enabled: true });
      assert.equal(s.db.isTransaction, false);
    } finally { s.close(); }
  });

  test("store writes made inside updateSetting join its transaction and are announced after it commits, in order", () => {
    const s = setup();
    try {
      const order = [];
      s.store.on("setting", row => order.push(`setting:${row.key}:${s.db.isTransaction}`));
      s.store.on("job", row => order.push(`job:${row.id}:${s.db.isTransaction}`));
      s.store.updateSetting("agent", agent => {
        assert.equal(s.db.isTransaction, true);
        s.store.upsertJobs([{ id: "a", company: "Acme" }]);
        s.store.setSetting("agent_log", [{ run: 1 }]);
        assert.deepEqual(order, []);
        return { ...agent, last_run: T0 };
      });
      assert.deepEqual(order, ["job:a:false", "setting:agent_log:false", "setting:agent:false"]);
      assert.deepEqual(s.store.getSetting("agent"), { last_run: T0 });
    } finally { s.close(); }
  });

  test("a failed inner write that the function catches leaves no trace, and the rest still commits", () => {
    const s = setup();
    try {
      s.store.updateSetting("agent", agent => {
        try { s.store.upsertJobRows([{ id: "a", payload: {}, updated_at: T0 }, { id: "", payload: {} }]); } catch { /* expected */ }
        s.store.upsertJobs([{ id: "b" }]);
        return { ...agent, ok: true };
      });
      assert.deepEqual(s.store.listJobRows().map(r => r.id), ["b"]);
      assert.deepEqual(s.seen.job.map(r => r.id), ["b"]);
      assert.deepEqual(s.store.getSetting("agent"), { ok: true });
    } finally { s.close(); }
  });

  test("updateSetting takes the write lock before it reads (BEGIN IMMEDIATE), so two writers cannot both read the old value", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
    const file = path.join(dir, "job-hound.db");
    const db = openDb(file);
    const other = openDb(file);
    try {
      other.exec("PRAGMA busy_timeout = 0");
      const store = createStore(db, { now: () => new Date(T0) });
      store.setSetting("decisions", { items: [] });
      let lockedOut = false;
      store.updateSetting("decisions", cur => {
        try { other.exec("BEGIN IMMEDIATE"); other.exec("ROLLBACK"); }
        catch (err) { lockedOut = /locked|busy/i.test(err.message); }
        return { items: [...cur.items, "mine"] };
      });
      assert.equal(lockedOut, true, "a second writer must be locked out while updateSetting runs");
      other.exec("BEGIN IMMEDIATE");
      other.exec("ROLLBACK");
      assert.deepEqual(store.getSetting("decisions"), { items: ["mine"] });
    } finally {
      closeDb(other);
      closeDb(db);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(dir), false);
  });
});

describe("transaction", () => {
  test("several writes are saved together and announced together afterwards", () => {
    const s = setup();
    try {
      const result = s.store.transaction(() => {
        s.store.upsertJobs([{ id: "a", company: "Acme" }]);
        s.store.setSetting("agent_log", [{ run: 1 }]);
        s.store.updateSetting("agent", agent => ({ ...agent, last_run: T0 }));
        assert.deepEqual(s.seen.job, []);
        assert.deepEqual(s.seen.setting, []);
        return "done";
      });
      assert.equal(result, "done");
      assert.deepEqual(s.seen.job.map(r => r.id), ["a"]);
      assert.deepEqual(s.seen.setting.map(r => r.key), ["agent_log", "agent"]);
    } finally { s.close(); }
  });

  test("a failure undoes all of it and announces none of it", () => {
    const s = setup();
    try {
      s.store.setSetting("agent", { enabled: true });
      assert.throws(() => s.store.transaction(() => {
        s.store.upsertJobs([{ id: "a", company: "Acme" }]);
        s.store.setSetting("agent", { enabled: false });
        s.store.saveTask("search-1", { kind: "search", state: "running", json: {} });
        s.store.putCache("metros", "richmond-va", { affordability: 6 });
        throw new Error("step 3 failed");
      }), /step 3 failed/);
      assert.deepEqual(s.store.listJobRows(), []);
      assert.deepEqual(s.store.getSetting("agent"), { enabled: true });
      assert.deepEqual(s.store.loadTasks(), []);
      assert.equal(s.store.getCache("metros", "richmond-va"), null);
      assert.deepEqual(s.seen.job, []);
      assert.deepEqual(s.seen.setting.map(r => r.key), ["agent"]);
      assert.throws(() => s.store.transaction(async () => {}), /async|promise/i);
      assert.throws(() => s.store.transaction(null), /function/i);
      assert.equal(s.db.isTransaction, false);
    } finally { s.close(); }
  });

  test("a store write inside a transaction someone else opened on the connection joins it instead of failing", () => {
    const s = setup();
    try {
      s.db.exec("BEGIN");
      s.store.setSetting("weights", { a: 1 });
      assert.equal(s.db.isTransaction, true, "the outer transaction is still the caller's to finish");
      s.db.exec("ROLLBACK");
      assert.equal(s.store.getSettingRow("weights"), null);
    } finally { s.close(); }
  });
});

describe("caches", () => {
  test("metros and companies are stored with the time they were researched", () => {
    const s = setup();
    try {
      assert.equal(s.store.getCache("metros", "richmond-va"), null);
      const put = s.store.putCache("metros", "richmond-va", { affordability: 6, sources: ["https://example.test"] });
      assert.deepEqual(put, { payload: { affordability: 6, sources: ["https://example.test"] }, researched_at: T0 });
      assert.deepEqual(s.store.getCache("metros", "richmond-va"), put);
      assert.equal(s.store.getCache("companies", "richmond-va"), null);

      s.clock.ms += 1000;
      s.store.putCache("metros", "richmond-va", { affordability: 7 });
      assert.deepEqual(s.store.getCache("metros", "richmond-va"), { payload: { affordability: 7 }, researched_at: at(T0, 1000) });

      s.store.putCache("companies", "acme", { wlb: 7 });
      assert.deepEqual(s.store.getCache("companies", "acme"), { payload: { wlb: 7 }, researched_at: at(T0, 1000) });
    } finally { s.close(); }
  });

  test("only the two cache tables can be named, and a corrupt entry reads as a miss", () => {
    const s = setup();
    try {
      for (const table of ["jobs", "devices", "metros; DROP TABLE jobs", "", undefined]) {
        assert.throws(() => s.store.getCache(table, "k"), /cache/i);
        assert.throws(() => s.store.putCache(table, "k", {}), /cache/i);
      }
      assert.throws(() => s.store.putCache("metros", "", {}), /key/i);
      s.db.prepare("INSERT INTO companies (key, payload, researched_at) VALUES (?, ?, ?)").run("bad", "nope{", T0);
      assert.equal(s.store.getCache("companies", "bad"), null);
    } finally { s.close(); }
  });
});

describe("devices", () => {
  test("add, find by hash, list, touch and revoke", () => {
    const s = setup();
    try {
      assert.deepEqual(s.store.listDevices(), []);
      assert.equal(s.store.findDeviceByHash("hash-1"), null);

      const phone = s.store.addDevice({ id: "d1", name: "Phone", token_hash: "hash-1" });
      assert.deepEqual(phone, { id: "d1", name: "Phone", created_at: T0, last_seen_at: null, revoked: false });
      s.clock.ms += 1000;
      s.store.addDevice({ id: "d2", name: "Tablet", token_hash: "hash-2" });

      assert.deepEqual(s.store.findDeviceByHash("hash-1"), phone);
      assert.deepEqual(s.store.listDevices().map(d => d.id), ["d1", "d2"]);
      assert.ok(s.store.listDevices().every(d => !("token_hash" in d)), "a list never hands out token hashes");

      s.clock.ms += 1000;
      assert.equal(s.store.touchDevice("d1"), true);
      assert.equal(s.store.touchDevice("missing"), false);
      assert.equal(s.store.findDeviceByHash("hash-1").last_seen_at, at(T0, 2000));

      assert.equal(s.store.revokeDevice("d1"), true);
      assert.equal(s.store.revokeDevice("d1"), false);
      assert.equal(s.store.revokeDevice("missing"), false);
      // A revoked device stops being found at once — the cookie check fails closed.
      assert.equal(s.store.findDeviceByHash("hash-1"), null);
      assert.deepEqual(s.store.listDevices().map(d => d.id), ["d2"]);
      assert.deepEqual(s.store.listDevices({ includeRevoked: true }).map(d => [d.id, d.revoked]), [["d1", true], ["d2", false]]);
    } finally { s.close(); }
  });

  test("a device needs an id and a token hash, and a hash cannot be reused", () => {
    const s = setup();
    try {
      assert.throws(() => s.store.addDevice({ name: "x", token_hash: "h" }), /id/i);
      assert.throws(() => s.store.addDevice({ id: "d", name: "x" }), /token/i);
      assert.throws(() => s.store.addDevice(null), /device/i);
      s.store.addDevice({ id: "d1", name: "Phone", token_hash: "h" });
      assert.throws(() => s.store.addDevice({ id: "d2", name: "Other", token_hash: "h" }));
      assert.equal(s.store.findDeviceByHash(""), null);
      assert.equal(s.store.findDeviceByHash(undefined), null);
    } finally { s.close(); }
  });
});

describe("task rows", () => {
  test("save, load, overwrite and delete", () => {
    const s = setup();
    try {
      assert.deepEqual(s.store.loadTasks(), []);
      s.store.saveTask("tailor-1", {
        kind: "tailor", state: "running", job_id: "a", json: { id: "tailor-1", progress: [{ line: "start" }] },
        created_at: at(T0, 2000), updated_at: at(T0, 2000)
      });
      s.store.saveTask("search-1", { kind: "search", state: "done", json: "{\"id\":\"search-1\"}", created_at: T0, updated_at: T0 });
      assert.deepEqual(s.store.loadTasks(), [
        { id: "search-1", kind: "search", state: "done", job_id: null, json: { id: "search-1" }, created_at: T0, updated_at: T0 },
        { id: "tailor-1", kind: "tailor", state: "running", job_id: "a", json: { id: "tailor-1", progress: [{ line: "start" }] },
          created_at: at(T0, 2000), updated_at: at(T0, 2000) }
      ]);

      s.store.saveTask("tailor-1", { kind: "tailor", state: "done", job_id: "a", json: { id: "tailor-1", result: 1 }, created_at: at(T0, 2000), updated_at: at(T0, 9000) });
      const saved = s.store.loadTasks().find(t => t.id === "tailor-1");
      assert.equal(saved.state, "done");
      assert.deepEqual(saved.json, { id: "tailor-1", result: 1 });
      assert.equal(saved.updated_at, at(T0, 9000));
      assert.equal(s.store.loadTasks().length, 2);

      assert.equal(s.store.deleteTask("search-1"), true);
      assert.equal(s.store.deleteTask("search-1"), false);
      assert.deepEqual(s.store.loadTasks().map(t => t.id), ["tailor-1"]);
    } finally { s.close(); }
  });

  test("missing times default to now, and a corrupt task row is skipped on load", () => {
    const s = setup();
    try {
      s.store.saveTask("apply-1", { kind: "apply", state: "queued", json: {} });
      assert.deepEqual(s.store.loadTasks(), [
        { id: "apply-1", kind: "apply", state: "queued", job_id: null, json: {}, created_at: T0, updated_at: T0 }
      ]);
      s.db.prepare("INSERT INTO tasks (id, kind, state, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("bad", "apply", "done", "{{{", T0, T0);
      assert.deepEqual(s.store.loadTasks().map(t => t.id), ["apply-1"]);
      assert.throws(() => s.store.saveTask("", { kind: "apply", state: "queued", json: {} }), /id/i);
      assert.throws(() => s.store.saveTask("x", { state: "queued", json: {} }), /kind/i);
      assert.throws(() => s.store.saveTask("x", { kind: "apply", state: "queued" }), /json/i);
      assert.throws(() => s.store.saveTask("x", { kind: "apply", state: "queued", json: "{not json" }), /json/i);
    } finally { s.close(); }
  });
});

describe("meta", () => {
  test("get and set string values", () => {
    const s = setup();
    try {
      assert.equal(s.store.getMeta("cookie_secret"), null);
      s.store.setMeta("cookie_secret", "abc");
      s.store.setMeta("cookie_secret", "def");
      s.store.setMeta("count", 3);
      assert.equal(s.store.getMeta("cookie_secret"), "def");
      assert.equal(s.store.getMeta("count"), "3");
      assert.throws(() => s.store.setMeta("", "x"), /key/i);
      assert.throws(() => s.store.setMeta("k", undefined), /value/i);
    } finally { s.close(); }
  });
});

// Probes: each one is a way the
// store used to (or could) go quietly wrong.
describe("hardening", () => {
  test("a payload key called __proto__ stays data: it never becomes the job's prototype", () => {
    const s = setup();
    try {
      // JSON.parse makes "__proto__" an ordinary own key — which is how it arrives over HTTP.
      const payload = JSON.parse("{\"company\":\"Acme\",\"__proto__\":{\"listing\":\"active\"}}");
      s.store.upsertJobRows([{ id: "a", payload, updated_at: T0 }]);
      const [job] = s.store.listJobs();
      assert.equal(Object.getPrototypeOf(job), Object.prototype);
      assert.equal(job.listing, undefined, "a value smuggled in through the prototype must not read as a field");
      assert.ok(Object.hasOwn(job, "__proto__"));

      // And it survives the round trip through the app's flat shape unchanged.
      s.clock.ms += 1000;
      s.store.upsertJobs([job]);
      const stored = s.db.prepare("SELECT payload FROM jobs WHERE id = ?").get("a").payload;
      assert.equal(stored, "{\"company\":\"Acme\",\"__proto__\":{\"listing\":\"active\"}}");
    } finally { s.close(); }
  });

  test("a payload that would be stored as something other than a JSON object is refused, not written unreadable", () => {
    const s = setup();
    try {
      const notObjects = [new Date(0), { toJSON: () => [1, 2] }, { toJSON: () => "text" }, { toJSON: () => null }];
      for (const payload of notObjects) {
        assert.throws(() => s.store.upsertJobRows([{ id: "x", payload, updated_at: T0 }]), { code: "INVALID_ROW" });
      }
      assert.throws(() => s.store.upsertJobs([{ id: "x", toJSON: () => [1] }]), { code: "INVALID_ROW" });
      assert.deepEqual(s.store.listJobRows(), []);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM jobs").get().n, 0);
      assert.deepEqual(s.logged, []);
    } finally { s.close(); }
  });

  test("a stored stamp that is not a timestamp loses to any incoming row", () => {
    const s = setup();
    try {
      s.db.prepare("INSERT INTO jobs (id, payload, updated_at, deleted) VALUES (?, ?, ?, 0)").run("a", "{\"v\":\"old\"}", "last tuesday");
      const res = s.store.upsertJobRows([{ id: "a", payload: { v: "new" }, updated_at: "2001-01-01T00:00:00Z" }]);
      assert.equal(res.applied.length, 1);
      assert.equal(s.store.getJobRow("a").updated_at, "2001-01-01T00:00:00.000Z");
    } finally { s.close(); }
  });

  test("a row with no updated_at is stamped now and then judged like any other: it loses to a stored row from a faster clock", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { v: "phone" }, updated_at: at(T0, 60000) }]);
      assert.deepEqual(s.store.upsertJobRows([{ id: "a", payload: { v: "unstamped" } }]), { applied: [], skipped: ["a"] });
      assert.equal(s.seen.job.length, 1);
      // Same instant as the clock: equal, so skipped too.
      s.clock.ms += 60000;
      assert.deepEqual(s.store.upsertJobRows([{ id: "a", payload: { v: "unstamped" } }]).skipped, ["a"]);
      s.clock.ms += 1;
      assert.equal(s.store.upsertJobRows([{ id: "a", payload: { v: "unstamped" } }]).applied.length, 1);
    } finally { s.close(); }
  });

  test("a job row stamped more than a day ahead of the server's clock is stamped now instead, and says so in what comes back", () => {
    const s = setup();
    try {
      s.store.upsertJobRows([{ id: "a", payload: { v: "old" }, updated_at: at(T0, -60000) }]);
      const far = at(T0, 30 * 24 * 3600 * 1000);
      const res = s.store.upsertJobRows([{ id: "a", payload: { v: "fast clock" }, updated_at: far }, { id: "b", payload: { v: "new" }, updated_at: far }]);
      assert.deepEqual(res.applied.map(r => [r.id, r.updated_at]), [["a", T0], ["b", T0]], "the client adopts the stamp it is handed back");
      assert.equal(s.store.getJobRow("a").updated_at, T0);
      assert.deepEqual(s.store.getJobRow("a").payload, { v: "fast clock" });
      assert.deepEqual(s.seen.job.at(-1), { id: "b", payload: { v: "new" }, updated_at: T0, deleted: false }, "the event carries the stored stamp");
      // The point of it: an ordinary edit a minute later is not locked out for a month.
      s.clock.ms += 60000;
      assert.equal(s.store.upsertJobRows([{ id: "a", payload: { v: "next edit" }, updated_at: at(T0, 60000) }]).applied.length, 1);
      assert.deepEqual(s.store.getJobRow("a").payload, { v: "next edit" });
    } finally { s.close(); }
  });

  test("a stamp up to a day ahead is a real time (a clock or zone a few hours out) and is kept as it is", () => {
    const s = setup();
    try {
      const day = 24 * 3600 * 1000;
      for (const [id, stamp] of [["a", at(T0, 3 * 3600 * 1000)], ["b", at(T0, day)]]) {
        assert.equal(s.store.upsertJobRows([{ id, payload: {}, updated_at: stamp }]).applied[0].updated_at, stamp, id);
        assert.equal(s.store.putSettingRow({ key: id, payload: 1, updated_at: stamp }).row.updated_at, stamp, id);
      }
      assert.equal(s.store.upsertJobRows([{ id: "c", payload: {}, updated_at: at(T0, day + 1) }]).applied[0].updated_at, T0);
    } finally { s.close(); }
  });

  test("a setting row from the future is stamped now too, applied or not", () => {
    const s = setup();
    try {
      const far = at(T0, 365 * 24 * 3600 * 1000);
      const first = s.store.putSettingRow({ key: "weights", payload: { a: 1 }, updated_at: far });
      assert.deepEqual(first, { applied: true, row: { key: "weights", payload: { a: 1 }, updated_at: T0 } });
      assert.equal(s.seen.setting.at(-1).updated_at, T0);
      // The same instant again is not newer, so it is skipped and the stored row comes back.
      const again = s.store.putSettingRow({ key: "weights", payload: { a: 2 }, updated_at: far });
      assert.equal(again.applied, false);
      assert.deepEqual(again.row.payload, { a: 1 });
      s.clock.ms += 1;
      assert.deepEqual(s.store.putSettingRow({ key: "weights", payload: { a: 3 }, updated_at: far }).row, { key: "weights", payload: { a: 3 }, updated_at: at(T0, 1) });
      // force (an import's choice) still goes through the same rule.
      assert.equal(s.store.putSettingRow({ key: "weights", payload: { a: 4 }, updated_at: far }, { force: true }).row.updated_at, at(T0, 1));
      assert.equal(s.store.upsertJobRows([{ id: "x", payload: {}, updated_at: far }], { force: true }).applied[0].updated_at, at(T0, 1));
    } finally { s.close(); }
  });

  test("isFarFuture is the one rule for how far ahead a stamp may be", () => {
    const now = new Date(T0);
    assert.equal(FUTURE_SLACK_MS, 24 * 3600 * 1000);
    assert.equal(isFarFuture(at(T0, FUTURE_SLACK_MS), now), false);
    assert.equal(isFarFuture(at(T0, FUTURE_SLACK_MS + 1), now), true);
    assert.equal(isFarFuture("2026-12-20T10:00:00+00:00", now), true, "any stamp form is read");
    assert.equal(isFarFuture(at(T0, -1e12), now), false);
    for (const notATime of [null, undefined, "", "soon", 5]) assert.equal(isFarFuture(notATime, now), false, String(notATime));
    assert.equal(isFarFuture(at(T0, FUTURE_SLACK_MS + 1), Date.parse(T0)), true, "the clock may be given in milliseconds");
  });

  test("canonicalTime refuses dates that are not on the calendar instead of rolling them into the next month", () => {
    for (const bad of ["2026-02-30T00:00:00Z", "2026-02-29T00:00:00Z", "2026-04-31", "2026-06-31T12:00:00+02:00", "2100-02-29T00:00:00Z"]) {
      assert.equal(canonicalTime(bad), null, `should refuse ${bad}`);
    }
    assert.equal(canonicalTime("2028-02-29T00:00:00Z"), "2028-02-29T00:00:00.000Z");
    assert.equal(canonicalTime("2000-02-29"), "2000-02-29T00:00:00.000Z");
    assert.equal(canonicalTime("2026-12-31T23:59:59.999Z"), "2026-12-31T23:59:59.999Z");
    // 23:30 on the 31st at -05:00 is the 1st in UTC: a real instant, so it is kept.
    assert.equal(canonicalTime("2026-01-31T23:30:00-05:00"), "2026-02-01T04:30:00.000Z");
  });

  test("a server write over a stamp at the very end of the calendar still stores a canonical stamp", () => {
    const s = setup();
    try {
      const last = "9999-12-31T23:59:59.999Z";
      // Written straight into the tables, as a database from before the
      // future-stamp rule may hold them: the client path would clamp them now.
      s.db.prepare("INSERT INTO jobs (id, payload, updated_at, deleted) VALUES (?, ?, ?, 0)").run("a", JSON.stringify({ v: 1 }), last);
      s.db.prepare("INSERT INTO settings (key, payload, updated_at) VALUES (?, ?, ?)").run("agent", JSON.stringify({ v: 1 }), last);
      const job = s.store.upsertJobs([{ id: "a", v: 2 }]).applied[0];
      const setting = s.store.setSetting("agent", { v: 2 });
      const updated = s.store.updateSetting("agent", cur => ({ ...cur, v: 3 }));
      for (const stamp of [job.updated_at, setting.updated_at, updated.updated_at]) {
        // "+010000-01-01…" would sort before every real stamp as text and never parse again.
        assert.equal(stamp, last);
        assert.equal(canonicalTime(stamp), stamp);
      }
      assert.deepEqual(s.store.getJobRow("a").payload, { v: 2 });
      assert.deepEqual(s.store.getSetting("agent"), { v: 3 });
    } finally { s.close(); }
  });

  test("saving a task again without created_at keeps the time it was first created", () => {
    const s = setup();
    try {
      s.store.saveTask("tailor-1", { kind: "tailor", state: "queued", json: { step: 0 } });
      s.clock.ms += 5000;
      s.store.saveTask("tailor-1", { kind: "tailor", state: "running", json: { step: 1 } });
      s.clock.ms += 5000;
      s.store.saveTask("tailor-2", { kind: "tailor", state: "queued", json: {} });
      s.store.saveTask("tailor-1", { kind: "tailor", state: "done", json: { step: 2 }, updated_at: at(T0, 10000) });
      const tasks = s.store.loadTasks();
      // Oldest first: tailor-1 must not jump behind tailor-2 because it was saved again.
      assert.deepEqual(tasks.map(t => [t.id, t.created_at, t.updated_at]), [
        ["tailor-1", T0, at(T0, 10000)],
        ["tailor-2", at(T0, 10000), at(T0, 10000)]
      ]);
      // An explicit created_at still wins (a restore, an import).
      s.store.saveTask("tailor-1", { kind: "tailor", state: "done", json: {}, created_at: at(T0, -1000) });
      assert.equal(s.store.loadTasks().find(t => t.id === "tailor-1").created_at, at(T0, -1000));
    } finally { s.close(); }
  });

  test("a batch that fails validation announces nothing, even when earlier rows in it were fine", () => {
    const s = setup();
    try {
      assert.throws(() => s.store.upsertJobs([{ id: "a", v: 1 }, { id: "b", v: 2 }, { v: "no id" }]), { code: "INVALID_ROW" });
      assert.throws(() => s.store.upsertJobRows([{ id: "a", payload: {} }, { id: "b", payload: {}, updated_at: "garbage" }]), { code: "INVALID_ROW" });
      assert.deepEqual(s.seen.job, []);
      assert.deepEqual(s.store.listJobRows(), []);
    } finally { s.close(); }
  });

  test("a listener that writes from inside its own event does not lose or reorder the remaining events", () => {
    const s = setup();
    try {
      const order = [];
      s.store.on("job", row => {
        order.push(`job:${row.id}`);
        if (row.id === "a") s.store.setSetting("agent_log", [{ saw: "a" }]);
      });
      s.store.on("setting", row => order.push(`setting:${row.key}`));
      s.store.upsertJobRows([{ id: "a", payload: {}, updated_at: T0 }, { id: "b", payload: {}, updated_at: T0 }]);
      assert.deepEqual(order, ["job:a", "setting:agent_log", "job:b"]);
      assert.equal(s.db.isTransaction, false);
    } finally { s.close(); }
  });
});
