// http/routes/import.mjs: bringing in an old export or a row dump. The shapes
// themselves are import/legacy.mjs's business; here a fake importer records
// what it was handed.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import { boot } from "./core-helpers.mjs";
import { HttpError } from "../../src/http/util.mjs";

describe("POST /api/import", () => {
  let app;
  const calls = [];
  let answer = () => ({ jobs: 2, settings: 1, skipped: 0, format: "export" });

  before(async () => {
    app = await boot({
      importLegacy: async (data, ctx) => {
        calls.push({ data, ctx });
        return answer(data);
      }
    });
  });
  after(() => app.close());

  test("this computer can import an export file, and gets the importer's counts", async () => {
    const file = { jobs: [{ id: "j1", company: "Acme" }, { id: "j2", company: "Globex" }], weights: { salary: 3 } };
    const res = await app.request("POST", "/api/import", { json: file });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, jobs: 2, settings: 1, skipped: 0, format: "export" });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].data, file);
    assert.equal(calls[0].ctx, app.ctx, "the importer gets the app's ctx");
  });

  test("a bare list of jobs is passed on as it is", async () => {
    const res = await app.request("POST", "/api/import", { json: [{ company: "Initech" }] });
    assert.equal(res.status, 200);
    assert.deepEqual(calls.at(-1).data, [{ company: "Initech" }]);
  });

  test("the importer's own ok flag cannot turn the answer into anything but a success", async () => {
    answer = () => ({ ok: false, jobs: 0, settings: 0 });
    const res = await app.request("POST", "/api/import", { json: { jobs: [], settings: [] } });
    assert.deepEqual(res.json, { ok: true, jobs: 0, settings: 0 });
    answer = () => undefined;
    assert.deepEqual((await app.request("POST", "/api/import", { json: { jobs: [] } })).json, { ok: true });
    answer = () => ({ jobs: 2, settings: 1, skipped: 0, format: "export" });
  });

  test("an empty or wrong-shaped file is a 400 and the importer is not called", async () => {
    const before = calls.length;
    for (const body of [{}, [], "a string", 5, null, true]) {
      const res = await app.request("POST", "/api/import", { json: body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, /nothing to import/);
    }
    const empty = await app.request("POST", "/api/import");
    assert.equal(empty.status, 400);
    const broken = await app.request("POST", "/api/import", { body: "{\"jobs\": [", headers: { "content-type": "application/json" } });
    assert.equal(broken.status, 400);
    assert.match(broken.json.error, /isn't valid JSON/);
    assert.equal(calls.length, before);
  });

  test("an importer that refuses the file is answered with its status and sentence", async () => {
    answer = () => { throw new HttpError(400, "That file is not a Job Hound export."); };
    const refused = await app.request("POST", "/api/import", { json: { something: 1 } });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.json, { ok: false, error: "That file is not a Job Hound export." });
    // The store's own refusal carries status 400 the same way.
    answer = () => { throw Object.assign(new Error("Job row 3 has an updated_at that is not a time."), { code: "INVALID_ROW", status: 400 }); };
    assert.equal((await app.request("POST", "/api/import", { json: { jobs: [{}] } })).status, 400);
    answer = () => { throw new Error("The importer broke."); };
    const broke = await app.request("POST", "/api/import", { json: { jobs: [{}] } });
    assert.equal(broke.status, 500);
    assert.deepEqual(broke.json, { ok: false, error: "The importer broke." });
    answer = () => ({ jobs: 2, settings: 1, skipped: 0, format: "export" });
  });

  test("a paired phone may not import, and an unpaired device is stopped at the gate", async () => {
    const before = calls.length;
    const phone = await app.request("POST", "/api/import", { json: { jobs: [{ id: "x" }] }, headers: { "x-who": "paired" } });
    assert.equal(phone.status, 403);
    assert.match(phone.json.error, /only possible on the computer/);
    const stranger = await app.request("POST", "/api/import", { json: { jobs: [{ id: "x" }] }, headers: { "x-who": "stranger" } });
    assert.equal(stranger.status, 401);
    assert.equal(calls.length, before);
  });

  test("an import is sent with POST", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await app.request(method, "/api/import", { json: method === "GET" ? undefined : { jobs: [] } });
      assert.equal(res.status, 405, method);
    }
  });
});

describe("POST /api/import without an importer", () => {
  test("is a 501 with a sentence", async () => {
    const app = await boot();
    try {
      const res = await app.request("POST", "/api/import", { json: { jobs: [{ id: "j1" }] } });
      assert.equal(res.status, 501);
      assert.deepEqual(res.json, { ok: false, error: "This copy of Job Hound cannot import files." });
    } finally { await app.close(); }
  });
});
