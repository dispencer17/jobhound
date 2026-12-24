// Who the real app trusts, over real HTTP: the browser on this computer, a
// paired phone, and everything else. Also that the helper programs' internal
// routes answer nobody but a local caller holding the task's key.
//
// Every request here arrives on the loopback socket, except a phone's, which
// comes through the phone door (h.phone) as it would over the network. What
// changes is what the caller says (Host, Origin, forwarding headers) and what
// it holds (a cookie, a key) — the part an attacker controls.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { boot, fakeRuntime } from "./helpers.mjs";

/** The session cookie a claim set, as a Cookie header. */
function cookieFrom(response) {
  const set = [].concat(response.headers["set-cookie"] || []);
  const line = set.find(c => /^jh_session=/.test(c));
  assert.ok(line, `no session cookie in ${JSON.stringify(set)}`);
  return line.split(";")[0];
}

/** Pair a "phone": start on the trusted computer, claim from the network (h.phone). → { cookie, device, phone(method, path, init) } */
async function pairPhone(h, name = "Test phone") {
  const start = await h.post("/api/pair/start", {});
  assert.equal(start.status, 200, start.text);
  assert.match(start.json.code, /\S/);
  const claim = await h.phone("POST", "/api/pair/claim", { json: { code: start.json.code, name } });
  assert.equal(claim.status, 200, claim.text);
  const cookie = cookieFrom(claim);
  const phone = (method, path, init = {}) => h.phone(method, path, { ...init, headers: { cookie, ...(init.headers || {}) } });
  return { cookie, device: claim.json.device, phone };
}

describe("the browser on this computer", () => {
  test("is trusted only with a loopback Host header: a foreign Host on the loopback socket is a stranger", async () => {
    const h = await boot();
    try {
      const local = await h.get("/api/jobs");
      assert.equal(local.status, 200);
      for (const host of [`evil.example:${h.port}`, "evil.example", `127.0.0.1.evil.example:${h.port}`]) {
        const r = await h.request("GET", "/api/jobs", { headers: { host } });
        assert.equal(r.status, 401, `${host} → ${r.status}`);
        const health = await h.request("GET", "/api/health", { headers: { host } });
        assert.deepEqual(health.json, { ok: true, app: "job-hound", api: 2, needsPairing: true }, host);
      }
      // A request that came through a proxy is not "this computer", whatever it says.
      const proxied = await h.request("GET", "/api/jobs", { headers: { "x-forwarded-for": "203.0.113.9" } });
      assert.equal(proxied.status, 401);
      // A page on another site cannot use the browser's trust.
      const crossSite = await h.request("POST", "/api/jobs", { headers: { origin: "https://evil.example" }, json: { rows: [] } });
      assert.equal(crossSite.status, 403);
      // Where the data lives is told to the computer only.
      assert.ok((await h.get("/api/health")).json.dataDir);
      // The app shows what only the computer may change by this flag.
      assert.equal((await h.get("/api/health")).json.trusted, true);
      assert.equal((await h.request("GET", "/api/health", { headers: { host: `localhost:${h.port}` } })).json.trusted, true);
    } finally { await h.cleanup(); }
  });
});

describe("a paired phone", () => {
  test("pairing: start on the computer, claim with the code, and the cookie reads the jobs", async () => {
    const h = await boot();
    try {
      await h.post("/api/jobs", { rows: [{ id: "j1", payload: { company: "Acme" }, updated_at: "2026-12-08T09:00:00.000Z" }] });
      const { phone, device, cookie } = await pairPhone(h);
      assert.equal(device.name, "Test phone");

      // Before the cookie: nothing.
      assert.equal((await h.phone("GET", "/api/jobs")).status, 401);
      // With it: the jobs, and health without the folder layout.
      const jobs = await phone("GET", "/api/jobs");
      assert.equal(jobs.status, 200);
      assert.deepEqual(jobs.json.rows.map(r => r.id), ["j1"]);
      const health = await phone("GET", "/api/health");
      assert.equal(health.status, 200);
      assert.equal(health.json.dataDir, undefined);
      // A real false, so the app hides phone access on/off and pairing.
      assert.equal(health.json.trusted, false);
      // From this computer the phone's cookie is nobody's: not "the computer",
      // and not the phone either, whatever the request says about itself.
      for (const headers of [{ cookie, "x-forwarded-for": "203.0.113.9" }, { cookie, host: `evil.example:${h.port}` }, { cookie }]) {
        const seen = await h.request("GET", "/api/health", { headers, key: false });
        assert.notEqual(seen.json.trusted, true, JSON.stringify(headers));
        assert.equal(seen.json.dataDir, undefined);
        assert.equal(seen.json.version, undefined, JSON.stringify(headers));
        assert.equal((await h.request("GET", "/api/jobs", { headers, key: false })).status, 401, JSON.stringify(headers));
      }
      // A phone can read the provider list, but not where a provider's program is installed.
      const providers = await phone("GET", "/api/providers");
      assert.equal(providers.status, 200);
      assert.ok(!JSON.stringify(providers.json).includes("alpha.exe"), "a provider's program path reached the phone");

      // A task the phone can see carries no copy of the user's profile, documents or preferences.
      await h.put("/api/settings/profile", { payload: { target_titles: ["Process Engineer"], notes: "private note" } });
      await h.put("/api/settings/apply_prefs", { payload: { sources: { resume: "Alex Resume.docx" } } });
      const taskId = await h.startTask({ kind: "cleanup", roles: [] });
      await h.finished(taskId);
      const seen = await phone("GET", `/api/tasks/${taskId}`);
      assert.equal(seen.status, 200);
      for (const key of ["profile", "applicant", "prefs", "docs", "skillFacts", "roles"]) {
        assert.equal(seen.json.task.options[key], undefined, key);
      }
      assert.ok(!seen.text.includes("private note"));

      // A code works once.
      const start = await h.post("/api/pair/start", {});
      assert.equal((await h.phone("POST", "/api/pair/claim", { json: { code: start.json.code, name: "A" } })).status, 200);
      assert.notEqual((await h.phone("POST", "/api/pair/claim", { json: { code: start.json.code, name: "B" } })).status, 200);
      // And only the computer can make one.
      assert.equal((await phone("POST", "/api/pair/start", { json: {} })).status, 403);
    } finally { await h.cleanup(); }
  });

  test("a device removed on the computer is refused on its very next request", async () => {
    const h = await boot({ runtime: fakeRuntime() });
    try {
      const { phone, device } = await pairPhone(h);
      assert.equal((await phone("GET", "/api/jobs")).status, 200);
      const removed = await h.request("DELETE", `/api/devices/${encodeURIComponent(device.id)}`);
      assert.equal(removed.status, 200, removed.text);
      assert.equal((await phone("GET", "/api/jobs")).status, 401);
      assert.equal((await phone("GET", "/api/health")).json.needsPairing, true);
    } finally { await h.cleanup(); }
  });

  test("cannot reach the helpers' internal routes, even holding a task's key", async () => {
    const h = await boot();
    try {
      const { phone } = await pairPhone(h);
      const token = h.ctx.internal.tokenFor("apply-test-abcdef");
      h.ctx.internal.registerTool("apply-test-abcdef", async () => "answered");
      const auth = { authorization: `Bearer ${token}` };
      // The same key from this computer works…
      assert.equal((await h.request("GET", "/internal/tasks/apply-test-abcdef/approved", { headers: auth })).status, 200);
      // …from the phone it is as if the route did not exist.
      for (const [method, path, json] of [
        ["GET", "/internal/tasks/apply-test-abcdef/approved"],
        ["POST", "/internal/tasks/apply-test-abcdef/tool", { name: "ask_user", args: { question: "?" } }]
      ]) {
        const r = await phone(method, path, { headers: auth, json });
        assert.equal(r.status, 404, `${method} ${path} → ${r.status}`);
      }
      // And from this computer without the key, the same 404: nothing tells a caller the route is there.
      assert.equal((await h.request("GET", "/internal/tasks/apply-test-abcdef/approved")).status, 404);
      assert.equal((await h.request("GET", "/internal/tasks/apply-test-abcdef/approved", { headers: { authorization: "Bearer nope" } })).status, 404);
      // A stranger with a foreign Host and the key: 404 as well.
      assert.equal((await h.request("GET", "/internal/tasks/apply-test-abcdef/approved", { headers: { ...auth, host: `evil.example:${h.port}` } })).status, 404);
    } finally { await h.cleanup(); }
  });
});
