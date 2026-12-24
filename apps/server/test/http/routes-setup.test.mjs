// The setup row's own route (PUT /api/settings/setup) and the setup catalogue
// (GET /api/setup/catalog). The row is checked by domain/setup.mjs checkSetup
// and stored normalised; it may only be changed on the computer, and every
// other rule (stamps, the answer's shape) is the one every setting follows.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import { boot, T0 } from "./core-helpers.mjs";
import { BUILT_IN, LIMITS, REACH, STEPS, checkSetup } from "../../src/domain/setup.mjs";
import { BOARDS, PACKS } from "../../src/domain/config.mjs";

const EARLIER = "2026-12-01T08:00:00.000Z";

const gym = (extra = {}) => ({
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null, ...extra
});
const setupOf = (extra = {}) => ({
  v: 1, done: false, skipped: false, step: "factors",
  housing: { bedrooms: 3, tenure: "both" }, off: ["startup"], custom: [gym()], packs: [], glossary: [], ...extra
});
const justAfter = stamp => new Date(Date.parse(stamp) + 1).toISOString();

describe("PUT /api/settings/setup", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  test("this computer saves a setup; it is stored normalised and read back like any setting", async () => {
    const sent = setupOf({ custom: [gym({ label: "  Climbing gym ", site: " Climb.Example.ORG " })], off: ["startup", "startup"] });
    const res = await app.request("PUT", "/api/settings/setup", { json: { payload: sent } });
    assert.equal(res.status, 200, res.text);
    const stored = setupOf({ custom: [gym({ site: "climb.example.org" })] });
    assert.deepEqual(res.json, { ok: true, applied: true, row: { key: "setup", payload: stored, updated_at: T0 } });
    assert.deepEqual(app.store.getSetting("setup"), stored);
    assert.deepEqual((await app.request("GET", "/api/settings/setup")).json.row, res.json.row);
    assert.ok((await app.request("GET", "/api/settings")).json.rows.some(r => r.key === "setup"));
  });

  test("a paired phone reads the setup but cannot change it", async () => {
    const before = app.store.getSettingRow("setup");
    const read = await app.request("GET", "/api/settings/setup", { headers: { "x-who": "paired" } });
    assert.equal(read.status, 200);
    assert.deepEqual(read.json.row, before);

    for (const body of [{ payload: setupOf({ done: true }) }, { payload: "not a setup" }, {}]) {
      const res = await app.request("PUT", "/api/settings/setup", { headers: { "x-who": "paired" }, json: body });
      assert.equal(res.status, 403, JSON.stringify(body));
      assert.equal(res.json.ok, false);
      assert.match(res.json.error, /^The setup can only be changed on the computer Job Hound runs on\b.*\.$/);
    }
    // However the name is spelled in the address.
    const encoded = await app.request("PUT", "/api/settings/%73etup", { headers: { "x-who": "paired" }, json: { payload: setupOf({ done: true }) } });
    assert.equal(encoded.status, 403);
    assert.deepEqual(app.store.getSettingRow("setup"), before, "nothing was written");
  });

  test("an unpaired device is stopped at the gate", async () => {
    const res = await app.request("PUT", "/api/settings/setup", { headers: { "x-who": "stranger" }, json: { payload: setupOf() } });
    assert.equal(res.status, 401);
  });

  test("a setup that breaks a rule is a 400 with checkSetup's sentence, and nothing is written", async () => {
    const before = app.store.getSettingRow("setup");
    for (const payload of [
      setupOf({ housing: { bedrooms: 9 } }),
      setupOf({ off: ["comp"] }),
      setupOf({ custom: [gym({ key: "schools" })] }),
      setupOf({ custom: [gym({ look_for: "x" })] }),
      setupOf({ packs: ["no-such-pack"] }),
      setupOf({ extra: true }),
      "a setup", null, [1, 2]
    ]) {
      const res = await app.request("PUT", "/api/settings/setup", { json: { payload } });
      assert.equal(res.status, 400, JSON.stringify(payload));
      assert.equal(res.json.error, checkSetup(payload).error, JSON.stringify(payload));
    }
    // Spelled another way in the address, the same check applies.
    const encoded = await app.request("PUT", "/api/settings/%73etup", { json: { payload: setupOf({ housing: { bedrooms: 0 } }) } });
    assert.equal(encoded.status, 400);
    assert.deepEqual(app.store.getSettingRow("setup"), before, "nothing was written");
  });

  test("a body that is not a setting is refused the way every setting's is", async () => {
    for (const body of [{}, { updated_at: EARLIER }, [], [{ payload: 1 }]]) {
      const res = await app.request("PUT", "/api/settings/setup", { json: body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, /"payload"/);
    }
    for (const updated_at of [12, "soon"]) {
      const res = await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf(), updated_at } });
      assert.equal(res.status, 400, String(updated_at));
      assert.match(res.json.error, /not a timestamp/);
    }
    const broken = await app.request("PUT", "/api/settings/setup", { body: "{\"payload\": ", headers: { "content-type": "application/json" } });
    assert.equal(broken.status, 400);
  });
});

describe("PUT /api/settings/setup: the stamp rules every setting follows", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  test("a stamped write is last-write-wins: an older one is skipped and answered with what is stored", async () => {
    const first = await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf(), updated_at: EARLIER } });
    assert.deepEqual([first.json.applied, first.json.row.updated_at], [true, EARLIER]);
    const older = await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf({ done: true }), updated_at: "2026-11-01T00:00:00.000Z" } });
    assert.equal(older.status, 200);
    assert.equal(older.json.applied, false);
    assert.deepEqual(older.json.row, first.json.row);
  });

  test("with no stamp the write always lands, stamped just after whatever is stored", async () => {
    const ahead = "2026-12-08T13:00:00.000Z";       // a clock three hours fast: a real time, kept as it is
    await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf({ step: "where" }), updated_at: ahead } });
    const res = await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf({ step: "employers" }) } });
    assert.equal(res.json.applied, true);
    assert.equal(res.json.row.updated_at, "2026-12-08T13:00:00.001Z");
    assert.equal(app.store.getSetting("setup").step, "employers");
  });

  // apps/web/js/api.js updateSetting: read, change, save with "stored stamp
  // + 1 ms". It lands only if nothing was written in between.
  test("the app's compare-and-swap works on it: one ms after the stored stamp wins, a stale one does not", async () => {
    const read = (await app.request("GET", "/api/settings/setup")).json.row;
    const cas = await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf({ step: "ai" }), updated_at: justAfter(read.updated_at) } });
    assert.equal(cas.json.applied, true);
    assert.equal(cas.json.row.updated_at, justAfter(read.updated_at));
    // A second writer that read the same old row: refused, and told what is stored now.
    const stale = await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf({ step: "resume" }), updated_at: justAfter(read.updated_at) } });
    assert.equal(stale.json.applied, false);
    assert.equal(stale.json.row.payload.step, "ai");
  });

  test("a stamp more than a day ahead of the computer's clock is replaced by now", async () => {
    const own = await boot();
    try {
      const res = await own.request("PUT", "/api/settings/setup", { json: { payload: setupOf(), updated_at: "2030-01-01T00:00:00Z" } });
      assert.equal(res.json.applied, true);
      assert.equal(res.json.row.updated_at, T0);
    } finally { await own.close(); }
  });

  test("the store announces the write with the stored, normalised payload", async () => {
    const seen = [];
    const listener = row => seen.push(row);
    app.store.on("setting", listener);
    try {
      await app.request("PUT", "/api/settings/setup", { json: { payload: setupOf({ custom: [gym({ label: " Climbing gym " })], step: "done", done: true }) } });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].key, "setup");
      assert.deepEqual(seen[0].payload, setupOf({ step: "done", done: true }));
    } finally { app.store.off("setting", listener); }
  });

  test("other settings are still stored as sent", async () => {
    const res = await app.request("PUT", "/api/settings/profile", { json: { payload: { anything: ["goes", 1] } } });
    assert.equal(res.status, 200);
    assert.deepEqual(app.store.getSetting("profile"), { anything: ["goes", 1] });
  });
});

describe("GET /api/setup/catalog", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  const expected = () => ({
    ok: true,
    factors: JSON.parse(JSON.stringify(BUILT_IN)),
    limits: JSON.parse(JSON.stringify(LIMITS)),
    reach: Object.keys(REACH),
    steps: [...STEPS],
    packs: PACKS.map(p => ({ id: p.id, label: p.label, employers: BOARDS.filter(b => b.pack === p.id).map(b => b.name) }))
  });

  test("this computer gets the built-in factors, the limits, the reach names, the steps and the packs", async () => {
    const res = await app.request("GET", "/api/setup/catalog");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, expected());
    assert.equal(res.headers["cache-control"], "no-store");
    // Every built-in employer is in exactly one pack.
    assert.equal(res.json.packs.flatMap(p => p.employers).length, BOARDS.length);
  });

  test("a paired phone gets the same; an unpaired device is stopped at the gate", async () => {
    const phone = await app.request("GET", "/api/setup/catalog", { headers: { "x-who": "paired" } });
    assert.equal(phone.status, 200);
    assert.deepEqual(phone.json, expected());
    const stranger = await app.request("GET", "/api/setup/catalog", { headers: { "x-who": "stranger" } });
    assert.equal(stranger.status, 401);
  });

  test("it can only be read", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await app.request(method, "/api/setup/catalog", { json: {} });
      assert.equal(res.status, 405, method);
      assert.equal(res.json.ok, false);
    }
  });

  test("nothing else lives under /api/setup", async () => {
    assert.equal((await app.request("GET", "/api/setup")).status, 404);
    assert.equal((await app.request("GET", "/api/setup/catalog/extra")).status, 404);
  });
});
