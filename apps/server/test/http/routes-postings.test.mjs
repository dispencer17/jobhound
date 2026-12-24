// http/routes/postings.mjs: the free details of a pasted link, looked up by
// Job Hound for the app's add-role box, so the job board hears from Job Hound
// and never from the browser or a paired phone. The network is a recorder.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import { boot } from "./core-helpers.mjs";
import { USER_AGENT } from "../../src/domain/net.mjs";

const GH = "https://job-boards.greenhouse.io/acme/jobs/4000012345";
const GH_API = "https://boards-api.greenhouse.io/v1/boards/acme/jobs/4000012345?pay_transparency=true";

describe("POST /api/postings/peek", () => {
  let app;
  const asked = [];
  before(async () => {
    app = await boot({
      extra: {
        fetch: async (url, init = {}) => {
          asked.push({ url: String(url), ua: new Headers(init.headers || {}).get("user-agent") });
          if (String(url) === GH_API) {
            return new Response(JSON.stringify({ title: "Quality Engineer", location: { name: "Tulsa, OK" }, content: "" }),
              { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return new Response("not found", { status: 404 });
        }
      }
    });
  });
  after(() => app.close());

  test("this computer gets the title and location, read under Job Hound's own User-Agent", async () => {
    asked.length = 0;
    const res = await app.request("POST", "/api/postings/peek", { json: { url: GH } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, role: "Quality Engineer", loc: "Tulsa, OK" });
    assert.deepEqual(asked, [{ url: GH_API, ua: USER_AGENT }]);
  });

  test("a paired phone may ask too: the board still hears only from Job Hound", async () => {
    asked.length = 0;
    const res = await app.request("POST", "/api/postings/peek", { json: { url: GH }, headers: { "x-who": "paired" } });
    assert.equal(res.status, 200);
    assert.equal(res.json.role, "Quality Engineer");
    assert.deepEqual(asked.map(a => a.ua), [USER_AGENT]);
  });

  test("a device that is not paired is refused, and nothing is asked", async () => {
    asked.length = 0;
    const res = await app.request("POST", "/api/postings/peek", { json: { url: GH }, headers: { "x-who": "stranger" } });
    assert.equal(res.status, 401);
    assert.deepEqual(asked, []);
  });

  test("a link that gives nothing away is an empty answer, not an error", async () => {
    asked.length = 0;
    const res = await app.request("POST", "/api/postings/peek", { json: { url: "https://careers.vandelay.example/jobs/77" } });
    assert.deepEqual([res.status, res.json], [200, { ok: true }]);
    assert.deepEqual(asked, []);
  });

  test("no link, or not a text, is a 400; another method is a 405", async () => {
    for (const body of [{}, { url: "" }, { url: 7 }, { url: "x".repeat(3000) }]) {
      const res = await app.request("POST", "/api/postings/peek", { json: body });
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal((await app.request("GET", "/api/postings/peek")).status, 405);
  });
});
