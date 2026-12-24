// The service worker (apps/web/sw.js), run in Node inside a vm context with a
// fake `self`, `caches` and `fetch`. No browser, no network.
//   · the precache list: same-origin only, names every file the app needs,
//     and every entry exists on disk (one missing file fails the whole
//     install in a real browser, because cache.addAll is all-or-nothing)
//   · the fetch handler leaves alone everything that must always come live
//     from Job Hound itself: other origins, /api, /internal, /pair, /open, and
//     any method but GET
//   · the app's own files: network first, cached copy when the computer is
//     unreachable, index.html for a navigation that has no copy of its own
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const SRC = readFileSync(join(WEB, "sw.js"), "utf8");
const ORIGIN = "http://localhost:8787";

// A response good enough for the worker's own code: ok, clone().
function res(body = "", { ok = true, status = 200 } = {}) {
  return { ok, status, body, clone() { return res(body, { ok, status }); } };
}

/** Load sw.js once into a fresh context. Returns the handlers and the fakes. */
function loadWorker({ origin = ORIGIN, network = async () => res("fresh"), stored = new Map(), oldCaches = [] } = {}) {
  const listeners = {};
  const fetched = [];
  const put = [];
  const added = [];
  const deleted = [];
  const location = new URL("/sw.js", origin);
  class Request {
    constructor(input, init = {}) {
      this.url = new URL(typeof input === "string" ? input : input.url, location).href;
      this.method = init.method || "GET";
      this.mode = init.mode || "cors";
      this.cache = init.cache || "default";
    }
  }
  const keyOf = r => {
    const u = new URL(typeof r === "string" ? r : r.url, location);
    return u.origin + u.pathname;
  };
  const cacheObj = {
    addAll: async reqs => { added.push(...reqs); },
    put: async (req, r) => { put.push({ url: req.url, r }); stored.set(keyOf(req), r); },
  };
  const ctx = {
    console, URL, Request, Promise, setTimeout, clearTimeout,
    location,
    Response: { error: () => ({ ok: false, type: "error" }) },
    fetch: async (req, init) => { fetched.push({ url: req.url, init }); return network(req); },
    caches: {
      open: async () => cacheObj,
      match: async req => stored.get(keyOf(req)),
      keys: async () => [...oldCaches],
      delete: async k => { deleted.push(k); return true; },
    },
    clients: { claim: async () => {} },
  };
  ctx.self = ctx;
  ctx.addEventListener = (type, fn) => { listeners[type] = fn; };
  ctx.skipWaiting = () => {};
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: "sw.js" });
  return { listeners, fetched, put, added, deleted, stored, ctx };
}

/** Fire a fetch event. Returns { responded, response } (response is awaited). */
async function fire(worker, url, { method = "GET", mode = "cors" } = {}) {
  let p = null;
  const ev = {
    request: { url: new URL(url, ORIGIN).href, method, mode },
    respondWith(x) { p = Promise.resolve(x); },
  };
  worker.listeners.fetch(ev);
  return { responded: p !== null, response: p ? await p : undefined };
}

async function precacheList() {
  const w = loadWorker();
  let done;
  w.listeners.install({ waitUntil(p) { done = p; } });
  await done;
  return w.added.map(r => r.url);
}

// "http://localhost:8787/js/app.js" → "js/app.js"; the root is index.html.
const fileFor = url => {
  const p = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, "");
  return p === "" ? "index.html" : p;
};

test("the precache list is same-origin only: no CDN, no other host", async () => {
  const urls = await precacheList();
  assert.ok(urls.length > 10, `only ${urls.length} entries`);
  const foreign = urls.filter(u => new URL(u).origin !== ORIGIN);
  assert.deepEqual(foreign, [], "entries from another origin");
  // Code only: a "//" comment starts at a line's start or after a space, which
  // an address ("https://…", the "//" after a colon) never does.
  const code = SRC.split("\n").map(l => l.replace(/(^|\s)\/\/.*$/, "")).join("\n");
  assert.ok(!/https?:\/\//i.test(code), "sw.js code names an address");
});

test("the precache list names the new modules and no longer the Supabase config", async () => {
  const files = (await precacheList()).map(fileFor);
  for (const f of ["index.html", "manifest.webmanifest", "css/app.css", "css/panels.css",
    "js/app.js", "js/api.js", "js/local-client.js", "js/providers.js", "js/phone.js", "js/version.js", "js/sync.js"]) {
    assert.ok(files.includes(f), `${f} is not precached`);
  }
  assert.ok(!files.includes("js/config.js"), "js/config.js is still precached");
});

// RED until the other owners have created their files: js/local-client.js
// (DATA), js/providers.js, js/phone.js and css/panels.css (PANELS).
test("every file in the precache list exists (one missing file fails the whole install)", async () => {
  const missing = [...new Set((await precacheList()).map(fileFor))].filter(f => !existsSync(join(WEB, f)));
  assert.deepEqual(missing, [], `precached but missing from apps/web: ${missing.join(", ")}`);
});

// RED while js/config.js still exists (DATA deletes it).
test("every script, stylesheet and icon the app ships is precached (so it works offline)", async () => {
  const files = new Set((await precacheList()).map(fileFor));
  const shipped = [
    ...readdirSync(join(WEB, "js")).filter(f => f.endsWith(".js")).map(f => "js/" + f),
    ...readdirSync(join(WEB, "css")).filter(f => f.endsWith(".css")).map(f => "css/" + f),
    ...readdirSync(join(WEB, "icons")).filter(f => f.endsWith(".png")).map(f => "icons/" + f),
  ];
  const notCached = shipped.filter(f => !files.has(f));
  assert.deepEqual(notCached, [], `shipped but not precached: ${notCached.join(", ")}`);
});

test("live routes are never answered by the worker: /api, /internal, /pair, /open", async () => {
  const w = loadWorker();
  // A ticket address lets a browser in once; a copy kept by the worker would
  // hold a page token and answer a link that must reach Job Hound itself.
  const ticket = `1.1797508860000.${"0123456789abcdef".repeat(2)}.${"ab".repeat(32)}`;
  for (const url of [
    "/api", "/api/", "/api/events", "/api/events?page=1.2f438455.1797508800.abc", "/api/health", "/api/jobs", "/api/settings/agent",
    "/api/documents/Resume.docx", "/api/documents/tailored/x/Resume.docx?download=Resume.docx",
    "/api/tasks/abc123", "/api/tasks/abc123/files/changes.json",
    "/internal", "/internal/tasks/abc/approved",
    "/pair", "/pair?code=123456", "/pair.html", "/pair/anything",
    "/open", "/open/", `/open/${ticket}`, `/open/${ticket}?to=%2F%3Fjob%3Dx`, "/open?x=1",
  ]) {
    for (const mode of ["cors", "navigate", "same-origin"]) {
      const r = await fire(w, url, { mode });
      assert.equal(r.responded, false, `${url} (${mode}) went through the worker`);
    }
  }
  assert.equal(w.fetched.length, 0, "the worker fetched a live route itself");
  assert.equal(w.put.length, 0, "the worker cached a live route");
});

test("nothing from another origin goes through the worker", async () => {
  const w = loadWorker();
  for (const url of [
    "https://boards-api.greenhouse.io/v1/boards/acme/jobs/1",
    "https://cdn.jsdelivr.net/npm/x@1/+esm",
    "http://127.0.0.1:8787/js/app.js",        // the same server under another name is another origin
    "http://localhost:9999/js/app.js",
  ]) {
    const r = await fire(w, url);
    assert.equal(r.responded, false, `${url} went through the worker`);
  }
});

test("only GET is handled; every other method goes straight to the server", async () => {
  const w = loadWorker();
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "PATCH"]) {
    const r = await fire(w, "/js/app.js", { method });
    assert.equal(r.responded, false, method);
  }
});

test("the bypass matches whole path segments: a file merely named like a route is still the app's", async () => {
  const w = loadWorker();
  for (const url of ["/apiary.js", "/pairing.html", "/internals.css", "/opener.js", "/openings.html", "/js/api.js", "/js/phone.js"]) {
    const r = await fire(w, url);
    assert.equal(r.responded, true, `${url} was not handled`);
  }
});

test("the app's own files are fetched fresh and a copy is kept", async () => {
  const w = loadWorker();
  for (const url of ["/", "/index.html", "/js/app.js", "/css/app.css", "/manifest.webmanifest"]) {
    const r = await fire(w, url, { mode: url === "/" ? "navigate" : "cors" });
    assert.equal(r.responded, true, url);
    assert.equal(r.response.body, "fresh", url);
  }
  assert.equal(w.fetched.length, 5);
  assert.ok(w.fetched.every(f => f.init && f.init.cache === "no-cache"), "not revalidated with the server");
  await new Promise(r => setTimeout(r, 0));
  assert.equal(w.put.length, 5, "copies kept");
});

test("a refusal is passed on but never kept (an unpaired phone's 401 must not be cached)", async () => {
  const w = loadWorker({ network: async () => res("no", { ok: false, status: 401 }) });
  const r = await fire(w, "/js/app.js");
  assert.equal(r.response.status, 401);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(w.put.length, 0);
});

test("when the computer can't be reached, the kept copy is served, and a page falls back to index.html", async () => {
  const stored = new Map([
    [ORIGIN + "/js/app.js", res("cached app.js")],
    [ORIGIN + "/index.html", res("cached index")],
  ]);
  const w = loadWorker({ stored, network: async () => { throw new TypeError("Failed to fetch"); } });
  assert.equal((await fire(w, "/js/app.js")).response.body, "cached app.js");
  assert.equal((await fire(w, "/?from=homescreen", { mode: "navigate" })).response.body, "cached index");
  const miss = await fire(w, "/js/never-cached.js");
  assert.equal(miss.response.ok, false, "a script with no copy is an error, not index.html");
});

test("activating removes the caches of older versions and keeps its own", async () => {
  const current = vm.runInContext("CACHE", loadWorker().ctx);
  const w = loadWorker({ oldCaches: ["jobdash-v1", "jobdash-v22", current] });
  let done;
  w.listeners.activate({ waitUntil(p) { done = p; } });
  await done;
  assert.ok(!w.deleted.includes(current), "deleted its own cache");
  assert.deepEqual(w.deleted.sort(), ["jobdash-v1", "jobdash-v22"].filter(k => k !== current).sort());
});
