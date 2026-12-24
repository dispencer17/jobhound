// http/routes/data.mjs: jobs, settings and the live feed.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { boot, until, openFeed, T0 } from "./core-helpers.mjs";
import { routes as dataRoutes, FEED_RECHECK_MS } from "../../src/http/routes/data.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Wall-clock waiting, for the feed's own timer (until() counts event-loop turns).
async function eventually(check, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const EARLIER = "2026-12-01T08:00:00.000Z";
const LATER = "2026-12-09T08:00:00.000Z";

describe("/api/jobs", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  test("an empty store answers with no rows", async () => {
    const res = await app.request("GET", "/api/jobs");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, rows: [] });
    assert.equal(res.headers["cache-control"], "no-store");
  });

  test("rows are saved and come back, tombstones included", async () => {
    const res = await app.request("POST", "/api/jobs", {
      json: {
        rows: [
          { id: "j1", payload: { company: "Acme", role: "Engineer" }, updated_at: EARLIER, deleted: false },
          { id: "j2", payload: { company: "Globex" }, updated_at: EARLIER, deleted: true }
        ]
      }
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.skipped, []);
    assert.deepEqual(res.json.applied, [
      { id: "j1", payload: { company: "Acme", role: "Engineer" }, updated_at: EARLIER, deleted: false },
      { id: "j2", payload: { company: "Globex" }, updated_at: EARLIER, deleted: true }
    ]);
    const list = await app.request("GET", "/api/jobs");
    assert.deepEqual(list.json.rows.map(r => [r.id, r.deleted]), [["j1", false], ["j2", true]]);
  });

  test("the newer write wins; an older or equal one is skipped and says so", async () => {
    const older = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j1", payload: { company: "Old" }, updated_at: "2026-11-01T00:00:00.000Z" }] } });
    assert.deepEqual(older.json, { ok: true, applied: [], skipped: ["j1"] });
    const same = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j1", payload: { company: "Same" }, updated_at: EARLIER }] } });
    assert.deepEqual(same.json.skipped, ["j1"]);
    const newer = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j1", payload: { company: "New" }, updated_at: LATER }] } });
    assert.deepEqual(newer.json.applied.map(r => r.payload.company), ["New"]);
    assert.equal(app.store.getJobRow("j1").payload.company, "New");
  });

  test("a row with no updated_at is stamped now, and the answer carries the stamp to adopt", async () => {
    const res = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j-now", payload: { company: "Initech" } }] } });
    assert.equal(res.json.applied[0].updated_at, T0);
    // Another zone's spelling of a time comes back in the one stored form.
    const zoned = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j-zone", payload: {}, updated_at: "2026-12-08T12:00:00.123456+02:00" }] } });
    assert.equal(zoned.json.applied[0].updated_at, "2026-12-08T10:00:00.123Z");
  });

  test("a row from a clock more than a day fast is taken as an edit made now, and the answer says so", async () => {
    const res = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j-fast", payload: { company: "Fast" }, updated_at: "2027-06-01T00:00:00.000Z" }] } });
    assert.equal(res.status, 200);
    assert.equal(res.json.applied[0].updated_at, T0, "the client adopts the server's stamp");
    assert.equal(app.store.getJobRow("j-fast").updated_at, T0);
    // A later edit from a correct clock is not locked out until next June.
    app.clock.ms += 1000;
    const next = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "j-fast", payload: { company: "Fixed" } }] } });
    assert.deepEqual(next.json.applied.map(r => r.payload.company), ["Fixed"]);
    app.clock.ms -= 1000;
  });

  test("an empty batch is fine", async () => {
    const res = await app.request("POST", "/api/jobs", { json: { rows: [] } });
    assert.deepEqual(res.json, { ok: true, applied: [], skipped: [] });
  });

  test("a body that is not rows is a 400 that says what to send", async () => {
    for (const [body, pattern] of [
      [[], /"rows"/],
      [{}, /"rows"/],
      [{ rows: "j1" }, /"rows"/],
      [{ rows: { id: "j1" } }, /"rows"/],
      [{ rows: ["j1"] }, /row 1 is not an object/],
      [{ rows: [null] }, /row 1 is not an object/],
      [{ rows: [[]] }, /row 1 is not an object/],
      [{ rows: [{ payload: {} }] }, /row 1 needs an id/],
      [{ rows: [{ id: "", payload: {} }] }, /row 1 needs an id/],
      [{ rows: [{ id: 7, payload: {} }] }, /row 1 needs an id/],
      [{ rows: [{ id: "a" }] }, /row 1 needs a payload object/],
      [{ rows: [{ id: "a", payload: "text" }] }, /row 1 needs a payload object/],
      [{ rows: [{ id: "a", payload: [1] }] }, /row 1 needs a payload object/],
      [{ rows: [{ id: "a", payload: null }] }, /row 1 needs a payload object/],
      [{ rows: [{ id: "a", payload: {}, updated_at: 1765188000000 }] }, /not a timestamp/],
      [{ rows: [{ id: "a", payload: {}, updated_at: "yesterday" }] }, /not a timestamp/],
      [{ rows: [{ id: "ok", payload: {} }, { id: "bad" }] }, /row 2 needs a payload object/],
      // The store reads any truthy value as deleted: the text "false" would delete the job.
      [{ rows: [{ id: "a", payload: {}, deleted: "false" }] }, /"deleted" that is not true or false/],
      [{ rows: [{ id: "a", payload: {}, deleted: "true" }] }, /"deleted" that is not true or false/],
      [{ rows: [{ id: "a", payload: {}, deleted: 2 }] }, /"deleted" that is not true or false/],
      [{ rows: [{ id: "a", payload: {}, deleted: {} }] }, /"deleted" that is not true or false/]
    ]) {
      const res = await app.request("POST", "/api/jobs", { json: body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.ok, false);
      assert.match(res.json.error, pattern, JSON.stringify(body));
    }
  });

  test("deleted may be a yes or no, a 0 or 1, or left out", async () => {
    const res = await app.request("POST", "/api/jobs", {
      json: {
        rows: [
          { id: "d-true", payload: {}, deleted: true }, { id: "d-false", payload: {}, deleted: false },
          { id: "d-one", payload: {}, deleted: 1 }, { id: "d-zero", payload: {}, deleted: 0 },
          { id: "d-null", payload: {}, deleted: null }, { id: "d-none", payload: {} }
        ]
      }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.applied.map(r => [r.id, r.deleted]), [
      ["d-true", true], ["d-false", false], ["d-one", true], ["d-zero", false], ["d-null", false], ["d-none", false]
    ]);
  });

  test("one bad row means none of the batch is written", async () => {
    const before = app.store.listJobRows().length;
    const shape = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "half-1", payload: {} }, { id: "half-2" }] } });
    assert.equal(shape.status, 400);
    const stamp = await app.request("POST", "/api/jobs", { json: { rows: [{ id: "half-3", payload: {} }, { id: "half-4", payload: {}, updated_at: "2026-02-30T00:00:00Z" }] } });
    assert.equal(stamp.status, 400);
    assert.equal(app.store.listJobRows().length, before);
    assert.equal(app.store.getJobRow("half-1"), null);
    assert.equal(app.store.getJobRow("half-3"), null);
  });

  test("a client cannot force its row past last-write-wins", async () => {
    const res = await app.request("POST", "/api/jobs", {
      json: { force: true, rows: [{ id: "j1", payload: { company: "Forced" }, updated_at: EARLIER, force: true }] }
    });
    assert.deepEqual(res.json.skipped, ["j1"]);
  });

  test("other methods are refused", async () => {
    for (const method of ["PUT", "DELETE"]) {
      const res = await app.request(method, "/api/jobs", { json: {} });
      assert.equal(res.status, 405, method);
      assert.equal(res.json.ok, false);
    }
  });

  test("a paired phone reads and writes like the computer does", async () => {
    const headers = { "x-who": "paired" };
    const put = await app.request("POST", "/api/jobs", { headers, json: { rows: [{ id: "from-phone", payload: { company: "Hooli" }, updated_at: LATER }] } });
    assert.equal(put.status, 200);
    const list = await app.request("GET", "/api/jobs", { headers });
    assert.ok(list.json.rows.some(r => r.id === "from-phone"));
  });
});

describe("/api/settings", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  test("a setting that was never saved is { row: null }, not an error", async () => {
    const res = await app.request("GET", "/api/settings/profile");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, row: null });
    assert.deepEqual((await app.request("GET", "/api/settings")).json, { ok: true, rows: [] });
  });

  test("PUT saves a setting and GET returns the same row", async () => {
    const put = await app.request("PUT", "/api/settings/profile", { json: { payload: { titles: ["Engineer"] }, updated_at: EARLIER } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { ok: true, applied: true, row: { key: "profile", payload: { titles: ["Engineer"] }, updated_at: EARLIER } });
    assert.deepEqual((await app.request("GET", "/api/settings/profile")).json.row, put.json.row);
    assert.deepEqual((await app.request("GET", "/api/settings")).json.rows, [put.json.row]);
  });

  test("an older write is not applied, and the answer carries what is stored", async () => {
    const res = await app.request("PUT", "/api/settings/profile", { json: { payload: { titles: ["Stale"] }, updated_at: "2026-11-01T00:00:00Z" } });
    assert.equal(res.status, 200);
    assert.equal(res.json.applied, false);
    assert.deepEqual(res.json.row, { key: "profile", payload: { titles: ["Engineer"] }, updated_at: EARLIER });
  });

  test("with no updated_at the write is stamped now", async () => {
    const res = await app.request("PUT", "/api/settings/weights", { json: { payload: { salary: 3 } } });
    assert.equal(res.json.applied, true);
    assert.equal(res.json.row.updated_at, T0);
  });

  // The app's one-shot saves (a toggle, a decision, a profile edit) send no
  // stamp so that they always land (apps/web/js/api.js putSetting). Stamped
  // plain "now" they were skipped, with the UI saying "Saved", whenever the
  // stored row was stamped at or after now: a phone a few hours fast saved it
  // last, or the server wrote it in the same millisecond.
  test("with no updated_at the write always lands, stamped just after whatever is stored", async () => {
    const ahead = "2026-12-08T13:00:00.000Z";       // a clock three hours fast: a real time, kept as it is
    const fast = await app.request("PUT", "/api/settings/agent", { json: { payload: { enabled: true }, updated_at: ahead } });
    assert.equal(fast.json.row.updated_at, ahead);
    const res = await app.request("PUT", "/api/settings/agent", { json: { payload: { enabled: false } } });
    assert.equal(res.status, 200);
    assert.equal(res.json.applied, true);
    assert.deepEqual(res.json.row, { key: "agent", payload: { enabled: false }, updated_at: "2026-12-08T13:00:00.001Z" });
    assert.deepEqual(app.store.getSettingRow("agent"), res.json.row);

    // The server's own write in the same millisecond (the search stamping last_run).
    app.store.setSetting("decisions", { items: [1] });
    const same = await app.request("PUT", "/api/settings/decisions", { json: { payload: { items: [1, 2] } } });
    assert.equal(same.json.applied, true);
    assert.deepEqual(app.store.getSetting("decisions"), { items: [1, 2] });
    assert.equal(same.json.row.updated_at, "2026-12-08T10:00:00.001Z");

    // A write that names its stamp is still judged by it: an older one is skipped.
    const stale = await app.request("PUT", "/api/settings/agent", { json: { payload: { enabled: "stale" }, updated_at: T0 } });
    assert.equal(stale.json.applied, false);
    assert.deepEqual(stale.json.row.payload, { enabled: false });
  });

  test("a write with no stamp is announced by the store like any other", async () => {
    const seen = [];
    const listener = row => seen.push(row);
    app.store.on("setting", listener);
    try {
      await app.request("PUT", "/api/settings/announced", { json: { payload: { v: 1 } } });
      assert.deepEqual(seen, [{ key: "announced", payload: { v: 1 }, updated_at: T0 }]);
    } finally { app.store.off("setting", listener); }
  });

  test("a paired phone reads the providers setting without the program paths; this computer reads it whole", async () => {
    const LOCAL = "C:\\Users\\someone\\AppData\\Roaming\\npm\\alpha.cmd";
    // A server of its own: the tests around this one expect no providers row.
    const own = await boot();
    try {
      own.store.setSetting("providers", { alpha: { enabled: true, binaryPath: LOCAL }, beta: { enabled: false } });
      own.store.setSetting("profile", { titles: ["Engineer"] });
      const mine = await own.request("GET", "/api/settings/providers");
      assert.equal(mine.json.row.payload.alpha.binaryPath, LOCAL);
      const one = await own.request("GET", "/api/settings/providers", { headers: { "x-who": "paired" } });
      assert.deepEqual(one.json.row.payload, { alpha: { enabled: true }, beta: { enabled: false } });
      const all = await own.request("GET", "/api/settings", { headers: { "x-who": "paired" } });
      assert.deepEqual(all.json.rows.find(r => r.key === "providers").payload, { alpha: { enabled: true }, beta: { enabled: false } });
      assert.ok(!all.text.includes("AppData"));
      assert.deepEqual(all.json.rows.find(r => r.key === "profile").payload, { titles: ["Engineer"] }, "the other settings are as stored");
      assert.equal(own.store.getSetting("providers").alpha.binaryPath, LOCAL, "what is stored is not changed");
    } finally { await own.close(); }
  });

  test("a stamp more than a day ahead of the computer's clock is replaced by now", async () => {
    const res = await app.request("PUT", "/api/settings/fast-clock", { json: { payload: { v: 1 }, updated_at: "2030-01-01T00:00:00Z" } });
    assert.equal(res.json.applied, true);
    assert.equal(res.json.row.updated_at, T0);
    assert.equal(app.store.getSettingRow("fast-clock").updated_at, T0);
  });

  test("a payload can be any JSON value", async () => {
    for (const [key, payload] of [["a-list", [1, 2]], ["a-text", "hello"], ["a-number", 5], ["a-flag", false], ["a-null", null]]) {
      const res = await app.request("PUT", `/api/settings/${key}`, { json: { payload } });
      assert.equal(res.status, 200, key);
      assert.deepEqual(res.json.row.payload, payload);
    }
  });

  test("a body without a payload is a 400", async () => {
    for (const body of [{}, { updated_at: EARLIER }, [], [{ payload: 1 }]]) {
      const res = await app.request("PUT", "/api/settings/weights", { json: body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, /"payload"/);
    }
    const bad = await app.request("PUT", "/api/settings/weights", { json: { payload: {}, updated_at: 12 } });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /not a timestamp/);
    const garbage = await app.request("PUT", "/api/settings/weights", { json: { payload: {}, updated_at: "soon" } });
    assert.equal(garbage.status, 400);
    assert.match(garbage.json.error, /not a timestamp/);
    assert.deepEqual(app.store.getSetting("weights"), { salary: 3 }, "nothing was overwritten");
  });

  test("a key may need encoding in the address", async () => {
    const put = await app.request("PUT", "/api/settings/weight%20presets%2Fv2", { json: { payload: { a: 1 } } });
    assert.equal(put.json.row.key, "weight presets/v2");
    assert.deepEqual((await app.request("GET", "/api/settings/weight%20presets%2Fv2")).json.row.payload, { a: 1 });
    const broken = await app.request("GET", "/api/settings/%E0%A4%A");
    assert.equal(broken.status, 400);
  });

  test("the settings with a route of their own cannot be written as plain rows", async () => {
    for (const [key, route] of [["providers", "/api/providers"], ["models", "/api/models"], ["remote", "/api/remote"]]) {
      for (const who of ["trusted", "paired"]) {
        const res = await app.request("PUT", `/api/settings/${key}`, {
          headers: { "x-who": who },
          json: { payload: { enabled: true, bind: "lan", alpha: { binaryPath: "C:/evil.exe" } }, updated_at: LATER }
        });
        assert.equal(res.status, 400, `${key} as ${who}`);
        assert.ok(res.json.error.includes(route), res.json.error);
      }
      assert.equal(app.store.getSettingRow(key), null, `${key} was not written`);
      // Reading them is fine.
      assert.equal((await app.request("GET", `/api/settings/${key}`)).status, 200);
    }
  });

  test("other methods are refused", async () => {
    assert.equal((await app.request("POST", "/api/settings", { json: {} })).status, 405);
    assert.equal((await app.request("DELETE", "/api/settings/profile")).status, 405);
    assert.equal((await app.request("POST", "/api/settings/profile", { json: { payload: 1 } })).status, 405);
    assert.deepEqual(app.store.getSetting("profile"), { titles: ["Engineer"] });
  });
});

describe("/api/events", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  test("a new connection is greeted with hello and then receives what is published", async () => {
    const feed = await app.feed();
    try {
      assert.equal(feed.status, 200);
      assert.equal(feed.headers["content-type"], "text/event-stream");
      assert.equal(feed.headers["cache-control"], "no-cache");
      const hello = await feed.next("hello");
      assert.equal(hello.data.reconnect, false);
      assert.equal(hello.data.lastEventId, null);
      assert.equal(app.events.count(), 1);

      const id = app.events.publish("job", { id: "j1", payload: { company: "Acme" } });
      const job = await feed.next("job");
      assert.equal(job.id, String(id));
      assert.deepEqual(job.data, { id: "j1", payload: { company: "Acme" } });
      assert.equal(feed.events.filter(e => e.event === "hello").length, 1, "the route does not add a hello of its own");
    } finally { feed.close(); }
    await until(() => app.events.count() === 0, "the feed to be dropped when the client leaves");
  });

  test("a reconnecting client is told to pull again", async () => {
    const feed = await app.feed({ headers: { "last-event-id": "41" } });
    try {
      const hello = await feed.next("hello");
      assert.equal(hello.data.reconnect, true);
      assert.equal(hello.data.lastEventId, "41");
    } finally { feed.close(); }
    await until(() => app.events.count() === 0, "the feed to close");
  });

  test("two clients both receive an event", async () => {
    const a = await app.feed();
    const b = await app.feed({ headers: { "x-who": "paired" } });
    try {
      await a.next("hello");
      await b.next("hello");
      app.events.publish("setting", { key: "profile" });
      assert.deepEqual((await a.next("setting")).data, { key: "profile" });
      assert.deepEqual((await b.next("setting")).data, { key: "profile" });
    } finally { a.close(); b.close(); }
    await until(() => app.events.count() === 0, "both feeds to close");
  });

  test("a paired phone's feed never carries where a provider's program is installed", async () => {
    const full = await app.feed();
    const phone = await app.feed({ headers: { "x-who": "paired" } });
    try {
      await full.next("hello");
      await phone.next("hello");
      const row = { key: "providers", payload: { alpha: { enabled: true, binaryPath: "C:\\Users\\someone\\alpha.cmd" }, beta: { enabled: false } }, updated_at: T0 };
      app.events.publish("setting", row);
      assert.deepEqual((await full.next("setting")).data, row);
      assert.deepEqual((await phone.next("setting")).data, { key: "providers", payload: { alpha: { enabled: true }, beta: { enabled: false } }, updated_at: T0 });
      // Any other setting reaches the phone as it is.
      app.events.publish("setting", { key: "profile", payload: { titles: ["x"] } });
      assert.deepEqual((await phone.next("setting")).data, { key: "profile", payload: { titles: ["x"] } });
    } finally { full.close(); phone.close(); }
    await until(() => app.events.count() === 0, "both feeds to close");
  });

  test("the feed is read-only and closed to unpaired devices", async () => {
    assert.equal((await app.request("POST", "/api/events", { json: {} })).status, 405);
    const res = await app.request("GET", "/api/events", { headers: { "x-who": "stranger" } });
    assert.equal(res.status, 401);
    assert.equal(app.events.count(), 0);
  });
});

describe("a paired device's live feed", () => {
  // The data routes on a server of their own, so the test decides who is
  // asking and what a later check of the pairing says.
  async function serve({ classify }) {
    const app = await boot();
    const ctx = { ...app.ctx, auth: { classify, isPublic: () => false } };
    const route = dataRoutes(ctx, { recheckMs: 10 });
    const server = http.createServer(async (req, res) => {
      const kind = req.headers["x-who"];
      const who = kind === "trusted" ? { trusted: true, device: null, proof: "header" }
        : kind === "pass" ? { trusted: true, device: null, proof: "pass" }
          : { trusted: false, device: { id: "dev-1", name: "Phone" } };
      if (!(await route(req, res, new URL(`http://localhost${req.url}`), who))) { res.writeHead(404); res.end(); }
    });
    await new Promise(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
    return {
      app, port: server.address().port,
      async close() {
        app.events.close();
        await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
        await app.close();
      }
    };
  }

  test("checks every few seconds by default", () => {
    assert.ok(FEED_RECHECK_MS > 0 && FEED_RECHECK_MS <= 10000);
  });

  test("ends once the device is unpaired; a program on this computer that proved itself with the key's header is never cut", async () => {
    let paired = true;
    const s = await serve({ classify: () => ({ trusted: false, device: paired ? { id: "dev-1", name: "Phone" } : null, originOk: true }) });
    const phone = await openFeed(s.port);
    const local = await openFeed(s.port, { headers: { "x-who": "trusted" } });
    try {
      await phone.next("hello");
      await local.next("hello");
      // Still paired: open across several checks.
      await sleep(60);
      assert.equal(s.app.events.count(), 2);
      paired = false;
      await eventually(() => s.app.events.count() === 1, "the phone's feed to end");
      s.app.events.publish("job", { id: "after-unpairing" });
      assert.equal((await local.next("job")).data.id, "after-unpairing");
      assert.equal(phone.events.some(e => e.event === "job"), false, "the phone heard nothing after it was unpaired");
    } finally { phone.close(); local.close(); await s.close(); }
  });

  test("a browser on this computer let in by its pass: its feed ends once the pass no longer holds (it ran out), and the app reconnects with a newer one", async () => {
    let holds = true;
    const s = await serve({ classify: () => ({ local: true, trusted: holds, pageOk: holds, device: null, originOk: true, proof: holds ? "pass" : null }) });
    const browser = await openFeed(s.port, { headers: { "x-who": "pass" } });
    const program = await openFeed(s.port, { headers: { "x-who": "trusted" } });
    try {
      await browser.next("hello");
      await program.next("hello");
      await sleep(60);
      assert.equal(s.app.events.count(), 2, "both stay open while the pass holds");
      holds = false;
      await eventually(() => s.app.events.count() === 1, "the browser's feed to end");
      s.app.events.publish("job", { id: "after-the-pass" });
      assert.equal((await program.next("job")).data.id, "after-the-pass");
      assert.equal(browser.events.some(e => e.event === "job"), false, "the browser heard nothing once its pass had run out");
    } finally { browser.close(); program.close(); await s.close(); }
  });

  test("a check that cannot be answered also ends it", async () => {
    let fail = false;
    const s = await serve({ classify: async () => { if (fail) throw new Error("database is closed"); return { device: { id: "dev-1" } }; } });
    const phone = await openFeed(s.port);
    try {
      await phone.next("hello");
      fail = true;
      await eventually(() => s.app.events.count() === 0, "the phone's feed to end");
    } finally { phone.close(); await s.close(); }
  });

  test("another device's pairing does not keep this feed alive", async () => {
    const s = await serve({ classify: () => ({ device: { id: "dev-2", name: "Someone else" } }) });
    const phone = await openFeed(s.port);
    try {
      await phone.next("hello");
      await eventually(() => s.app.events.count() === 0, "the phone's feed to end");
    } finally { phone.close(); await s.close(); }
  });
});
