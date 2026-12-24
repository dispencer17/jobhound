// http/server.mjs: the order of the pipeline (origin → service-worker scripts
// → internal → /open → gate → API → static), how errors leave the server, the
// headers on every answer, the locked page, and the static file server.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import { boot, fakeAuth, request, tempDir } from "./core-helpers.mjs";
import { createHandler, typeOf } from "../../src/http/server.mjs";
import { HttpError, sendOk } from "../../src/http/util.mjs";

// Bytes written straight to a socket, for requests an HTTP client would not
// send (a body that never finishes). → { text, ms } once the server has answered.
function rawExchange(port, text) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const socket = net.connect(port, "127.0.0.1");
    let out = "";
    const done = () => { clearTimeout(timer); socket.destroy(); resolve({ text: out, ms: Date.now() - t0 }); };
    // A kept-alive connection stays open after its answer: stop once the answer is in.
    socket.on("data", chunk => { out += chunk; if (/\r\n\r\n[\s\S]*\}$/.test(out)) done(); });
    socket.on("close", done);
    socket.on("error", done);
    const timer = setTimeout(done, 3000);
    socket.write(text);
  });
}

const assertNoCors = res => {
  for (const name of Object.keys(res.headers)) {
    assert.ok(!name.startsWith("access-control-"), `unexpected CORS header ${name}`);
  }
};
const assertSecurityHeaders = res => {
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
  // Another website must not frame the (trusted) app and borrow a click.
  assert.equal(res.headers["x-frame-options"], "SAMEORIGIN");
  assertNoCors(res);
};

describe("the request pipeline", () => {
  let app;
  const seen = [];

  // Stands in for another part's routes file. It answers a few made-up
  // addresses so the tests can watch what reaches a route and what a thrown
  // error turns into.
  async function extraRoutes(req, res, url, who) {
    seen.push({ method: req.method, pathname: url.pathname, who });
    if (url.pathname === "/api/remote") { sendOk(res, { from: "remote routes", who }); return true; }
    if (url.pathname === "/api/boom/http") throw new HttpError(418, "The teapot is empty.");
    if (url.pathname === "/api/boom/status") throw Object.assign(new Error("That row is in use."), { status: 409 });
    if (url.pathname === "/api/boom/plain") throw new Error("The widget would not turn.\n    at secretFunction (C:\\Users\\someone\\private.mjs:1:1)");
    if (url.pathname === "/api/boom/system") {
      throw Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\Users\\someone\\AppData\\data.db'"), {
        code: "ENOENT", syscall: "open", path: "C:\\Users\\someone\\AppData\\data.db"
      });
    }
    if (url.pathname === "/api/boom/odd-status") throw Object.assign(new Error("Odd."), { status: 200 });
    if (url.pathname === "/api/boom/nothing") throw null;
    if (url.pathname === "/api/boom/late") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("partial");
      throw new Error("failed after the answer began");
    }
    return false;
  }

  before(async () => { app = await boot({ remoteRoutes: extraRoutes }); });
  after(() => app.close());

  test("every answer carries the two security headers and no CORS header", async () => {
    for (const [method, target, headers] of [
      ["GET", "/api/health", {}],
      ["GET", "/api/jobs", { origin: "http://127.0.0.1" }],
      ["GET", "/api/nothing-here", {}],
      ["GET", "/", {}],
      ["GET", "/missing.js", {}],
      ["GET", "/api/jobs", { "x-who": "elsewhere", origin: "https://other.example" }],
      ["GET", "/api/jobs", { "x-who": "stranger" }],
      ["OPTIONS", "/api/jobs", { origin: "https://other.example", "access-control-request-method": "POST" }],
      ["GET", "/api/boom/plain", {}],
      ["GET", "/internal/tasks/none/approved", {}]
    ]) {
      const res = await app.request(method, target, { headers });
      assertSecurityHeaders(res);
    }
  });

  test("the live feed carries the security headers too", async () => {
    const feed = await app.feed();
    try {
      assert.equal(feed.status, 200);
      assert.equal(feed.headers["x-content-type-options"], "nosniff");
      assert.equal(feed.headers["referrer-policy"], "no-referrer");
    } finally { feed.close(); }
  });

  test("a request from another website is refused with 403 before anything else runs", async () => {
    const before = seen.length;
    const res = await app.request("GET", "/api/remote", { headers: { "x-who": "elsewhere" } });
    assert.equal(res.status, 403);
    assert.deepEqual(res.json, { ok: false, error: "Requests from other websites are not allowed." });
    assert.equal(seen.length, before, "no route saw the request");
    assertNoCors(res);
  });

  test("the origin check comes before the internal routes", async () => {
    const token = app.internal.tokenFor("task-origin");
    const res = await app.request("GET", "/internal/tasks/task-origin/approved", {
      headers: { "x-who": "elsewhere", authorization: `Bearer ${token}` }
    });
    assert.equal(res.status, 403);
    app.internal.release("task-origin");
  });

  test("internal routes are answered before the pairing gate", async () => {
    // The helper programs carry a token, not a session cookie: to auth they
    // look like any unpaired caller.
    const token = app.internal.tokenFor("task-gate");
    const res = await app.request("GET", "/internal/tasks/task-gate/approved", {
      headers: { "x-who": "stranger", authorization: `Bearer ${token}` }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, approved: false });
    app.internal.release("task-gate");
  });

  test("an internal address is never handed on to the API routes or the static files", async () => {
    const before = seen.length;
    for (const target of ["/internal", "/internal/", "/internal/anything", "/internal/tasks/x/tool"]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 404, target);
      assert.equal(res.json.ok, false);
    }
    assert.equal(seen.length, before);
  });

  test("an unpaired device gets 401 with needsPairing, and no route runs", async () => {
    const before = seen.length;
    for (const [method, target] of [["GET", "/api/jobs"], ["POST", "/api/tasks"], ["GET", "/api/remote"], ["PUT", "/api/documents/a.txt"], ["GET", "/app.js"]]) {
      const res = await app.request(method, target, { headers: { "x-who": "stranger" } });
      assert.equal(res.status, 401, `${method} ${target}`);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.needsPairing, true);
      assert.match(res.json.error, /not paired/);
    }
    assert.equal(seen.length, before);
  });

  test("an unpaired device still reaches what auth calls public", async () => {
    const res = await app.request("GET", "/api/health", { headers: { "x-who": "stranger" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, app: "job-hound", api: 2, needsPairing: true });
  });

  test("an unpaired browser opening the app is sent to the pairing page", async () => {
    const res = await app.request("GET", "/", { headers: { "x-who": "stranger", accept: "text/html,application/xhtml+xml" } });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, "/pair");
    assertSecurityHeaders(res);
    // Something that is not a page load (a script fetching a file) gets the plain refusal.
    const script = await app.request("GET", "/", { headers: { "x-who": "stranger", accept: "*/*" } });
    assert.equal(script.status, 401);
    // An API address is never redirected, whatever it says it accepts.
    const api = await app.request("GET", "/api/jobs", { headers: { "x-who": "stranger", accept: "text/html" } });
    assert.equal(api.status, 401);
  });

  test("there is no redirect loop when the pairing page itself is not public", async () => {
    const closed = await boot({ auth: fakeAuth({ isPublic: () => false }) });
    try {
      const res = await closed.request("GET", "/", { headers: { "x-who": "stranger", accept: "text/html" } });
      assert.equal(res.status, 401);
      const pair = await closed.request("GET", "/pair", { headers: { "x-who": "stranger", accept: "text/html" } });
      assert.equal(pair.status, 401);
    } finally { await closed.close(); }
  });

  test("a paired device and this computer both pass the gate, and the route is told who is asking", async () => {
    const paired = await app.request("GET", "/api/remote", { headers: { "x-who": "paired" } });
    assert.equal(paired.status, 200);
    assert.deepEqual(paired.json.who, { trusted: false, device: { id: "dev-1", name: "Test phone" }, local: false, proof: null });
    const local = await app.request("GET", "/api/remote");
    assert.deepEqual(local.json.who, { trusted: true, device: null, local: true, proof: null });
  });

  test("an auth layer that does not say the origin is fine is read as \"not fine\"", async () => {
    for (const verdict of [{ trusted: true, device: null }, { trusted: true, device: null, originOk: "yes" }, null]) {
      const sloppy = await boot({ auth: { classify: () => verdict, isPublic: () => true } });
      try {
        for (const target of ["/api/health", "/internal/tasks/x/approved", "/"]) {
          const res = await sloppy.request("GET", target);
          assert.equal(res.status, 403, `${JSON.stringify(verdict)} ${target}`);
        }
      } finally { await sloppy.close(); }
    }
  });

  test("a request another site's page made (Sec-Fetch-Site: cross-site or same-site) reaches no /api route and no /open, even from this computer", async () => {
    const before = seen.length;
    // An <img>, <script> or <iframe> on another site can send a request with
    // no Origin header; the browser still says where it came from. A page on
    // another port of 127.0.0.1 is another program's (perhaps another
    // account's), and the browser calls it the same site.
    for (const site of ["cross-site", "same-site"]) {
      for (const [mode, dest] of [["no-cors", "image"], ["no-cors", "script"], ["cors", "empty"], ["navigate", "iframe"], ["no-cors", "empty"], ["navigate", undefined]]) {
        for (const [target, who] of [["/api/remote", undefined], ["/api/remote", "paired"], ["/api/health", "stranger"], ["/open", "locked"], ["/open/1.2.3", undefined]]) {
          const headers = { "sec-fetch-site": site, "sec-fetch-mode": mode };
          if (dest) headers["sec-fetch-dest"] = dest;
          if (who) headers["x-who"] = who;
          const res = await app.request("GET", target, { headers });
          assert.equal(res.status, 403, `${site} ${mode} ${dest} ${target} ${who}`);
          assert.deepEqual(res.json, { ok: false, error: "Requests from other websites are not allowed." });
          assertNoCors(res);
        }
      }
    }
    // Spelled in another case it is the same header value.
    assert.equal((await app.request("GET", "/api/remote", { headers: { "sec-fetch-site": "Cross-Site", "sec-fetch-mode": "no-cors" } })).status, 403);
    assert.equal((await app.request("GET", "/api/remote", { headers: { "sec-fetch-site": "Same-Site", "sec-fetch-mode": "cors" } })).status, 403);
    assert.equal(seen.length, before, "no route saw any of them");
  });

  test("the app's own requests, a page the user opens, and callers that send no Sec-Fetch-Site all pass as before", async () => {
    for (const headers of [
      { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      // A link on another site the user clicks: a top-level page load, judged as today.
      { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
      {}
    ]) {
      const res = await app.request("GET", "/api/remote", { headers });
      assert.equal(res.status, 200, JSON.stringify(headers));
    }
    // Only /api and /open are covered: the app's files and the pairing page are no secret.
    for (const site of ["cross-site", "same-site"]) {
      const page = await app.request("GET", "/", { headers: { "sec-fetch-site": site, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" } });
      assert.equal(page.status, 200, site);
    }
    // The pairing page's own claim, sent by the page itself.
    const claim = await app.request("POST", "/api/pair/claim", { headers: { "x-who": "stranger", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }, json: {} });
    assert.notEqual(claim.status, 403);
  });

  test("only a real `true` from auth counts as trusted", async () => {
    const sloppy = await boot({
      auth: { classify: () => ({ trusted: "yes", device: null, originOk: true }), isPublic: () => false }
    });
    try {
      const res = await sloppy.request("GET", "/api/jobs");
      assert.equal(res.status, 401);
    } finally { await sloppy.close(); }
  });

  test("an unknown /api address is a 404 in JSON", async () => {
    for (const target of ["/api", "/api/", "/api/nothing-here", "/api/jobs/extra", "/api/settings/a/b"]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 404, target);
      assert.deepEqual(res.json, { ok: false, error: "There is nothing at that address." });
      assert.match(res.headers["content-type"], /^application\/json/);
    }
  });

  test("a thrown HttpError keeps its status and sentence", async () => {
    const res = await app.request("GET", "/api/boom/http");
    assert.equal(res.status, 418);
    assert.deepEqual(res.json, { ok: false, error: "The teapot is empty." });
  });

  test("any error carrying a 4xx/5xx status is answered with it", async () => {
    const res = await app.request("GET", "/api/boom/status");
    assert.equal(res.status, 409);
    assert.deepEqual(res.json, { ok: false, error: "That row is in use." });
    const odd = await app.request("GET", "/api/boom/odd-status");
    assert.equal(odd.status, 500, "a status that is not an error status is not trusted");
  });

  test("an unexpected error is a 500 with its first line only — never a stack", async () => {
    const res = await app.request("GET", "/api/boom/plain");
    assert.equal(res.status, 500);
    assert.deepEqual(res.json, { ok: false, error: "The widget would not turn." });
    assert.ok(!res.text.includes("secretFunction"));
    assert.ok(!res.text.includes("private.mjs"));
    // The stack is not lost: it is in the local log.
    assert.ok(app.logged.some(line => line.includes("/api/boom/plain") && line.includes("secretFunction")));
  });

  test("an operating-system error never shows the client a path on this computer", async () => {
    const res = await app.request("GET", "/api/boom/system");
    assert.equal(res.status, 500);
    assert.equal(res.json.ok, false);
    assert.ok(!res.text.includes("AppData"));
    assert.ok(!res.text.includes("someone"));
    assert.match(res.json.error, /\(ENOENT\)/);
    assert.match(res.json.error, /^Something went wrong/);
  });

  test("something thrown that is not an error is still a JSON 500", async () => {
    const res = await app.request("GET", "/api/boom/nothing");
    assert.equal(res.status, 500);
    assert.equal(res.json.ok, false);
    assert.equal(typeof res.json.error, "string");
    assert.ok(res.json.error.length > 10);
  });

  test("an error after the answer has begun cuts the connection instead of pretending", async () => {
    await assert.rejects(app.request("GET", "/api/boom/late"));
    // The server is still fine afterwards.
    const res = await app.request("GET", "/api/health");
    assert.equal(res.status, 200);
  });

  test("an address that cannot be decoded is a 400, and odd ones never crash the server", async () => {
    const bad = await app.request("GET", "/%E0%A4%A");
    assert.equal(bad.status, 400);
    assert.equal(bad.json.ok, false);
    const doubled = await app.request("GET", "//other.example/api/jobs");
    assert.equal(doubled.status, 404, "a doubled slash is a path here, not another host");
    const res = await app.request("GET", "/api/health");
    assert.equal(res.status, 200);
  });

  test("a body that is not JSON is a 400 with a sentence", async () => {
    const res = await app.request("POST", "/api/jobs", { body: "{not json", headers: { "content-type": "application/json" } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json, { ok: false, error: "The request body isn't valid JSON." });
  });

  test("the built-in routes are asked before the extra ones, and the extra ones do answer", async () => {
    const res = await app.request("GET", "/api/remote");
    assert.equal(res.json.from, "remote routes");
    const before = seen.length;
    await app.request("GET", "/api/health");
    assert.equal(seen.length, before, "health was answered without asking the extra routes");
  });

  test("while the server is closing every new request is a 503, internal ones too, and no route runs", async () => {
    let closing = false;
    const handler = createHandler(app.ctx, { auth: fakeAuth(), remoteRoutes: extraRoutes, closing: () => closing });
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const port = server.address().port;
    try {
      assert.equal((await request(port, "GET", "/api/health")).status, 200);
      closing = true;
      const token = app.internal.tokenFor("task-closing");
      app.internal.setApproved("task-closing", true);
      const before = seen.length;
      const starts = app.engine.list().length;
      for (const [method, target, headers] of [
        ["GET", "/api/health", {}],
        ["POST", "/api/tasks", {}],
        ["GET", "/api/remote", {}],
        ["GET", "/", {}],
        ["GET", "/internal/tasks/task-closing/approved", { authorization: `Bearer ${token}` }]
      ]) {
        const res = await request(port, method, target, { headers, json: method === "POST" ? { kind: "tailor" } : undefined });
        assert.equal(res.status, 503, `${method} ${target}`);
        assert.equal(res.json.ok, false);
        assert.match(res.json.error, /closing/);
        assert.equal(res.headers.connection, "close");
        assertSecurityHeaders(res);
      }
      assert.equal(seen.length, before, "no route saw a request");
      assert.equal(app.engine.list().length, starts, "no task was started");
      assert.ok(!app.logged.some(line => /failed: .*closing/.test(line)), "a refusal while closing is not logged as a failure");
    } finally {
      app.internal.release("task-closing");
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
  });

  test("a refusal sent before the body has arrived closes the connection instead of reading the rest", async () => {
    const head = text => text.split("\r\n").filter(l => /^HTTP|^Connection:/i.test(l));
    // Unpaired, announcing a huge body and sending almost none of it.
    const stranger = await rawExchange(app.port, "POST /api/jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nx-who: stranger\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\n\r\n{\"rows\":[");
    assert.deepEqual(head(stranger.text), ["HTTP/1.1 401 Unauthorized", "Connection: close"]);
    assert.ok(stranger.ms < 1000, `answered in ${stranger.ms} ms`);
    // Trusted, but declaring more than any route takes: refused on the declared size, at once.
    const huge = await rawExchange(app.port, "POST /api/jobs HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\n\r\n{\"rows\":[");
    assert.deepEqual(head(huge.text), ["HTTP/1.1 413 Payload Too Large", "Connection: close"]);
    assert.match(huge.text, /That upload is too large\./);
    // An ordinary request keeps its connection.
    const plain = await rawExchange(app.port, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    assert.deepEqual(head(plain.text), ["HTTP/1.1 200 OK", "Connection: keep-alive"]);
  });

  test("a failure under /open is logged without the address, which holds a ticket; a query is never logged", async () => {
    const broken = await boot({
      auth: {
        classify(req) { if (/^\/(open|api\/events)/.test(req.url)) throw new Error("auth fell over"); return { local: true, trusted: true, pageOk: true, device: null, originOk: true }; },
        isPublic: () => false
      }
    });
    try {
      const ticket = `1.${Date.now() + 60_000}.${"ab".repeat(16)}.${"cd".repeat(32)}`;
      assert.equal((await broken.request("GET", `/open/${ticket}?to=%2Fx`)).status, 500);
      assert.equal((await broken.request("GET", "/open")).status, 500);
      assert.equal((await broken.request("GET", `/api/events?page=1.abcdef12.1797508800.${"ef".repeat(32)}`)).status, 500);
      const lines = broken.logged.filter(l => l.startsWith("http: "));
      assert.equal(lines.length, 3, lines.join("\n"));
      assert.match(lines[0], /^http: GET \/open\/… failed: /);
      assert.match(lines[1], /^http: GET \/open\/… failed: /);
      assert.match(lines[2], /^http: GET \/api\/events failed: /);
      for (const line of lines) assert.ok(!line.includes("abab") && !line.includes("cdcd") && !line.includes("efef"), line);
    } finally { await broken.close(); }
  });

  test("a failure on an address that only reaches /open once its dot segments are folded is logged without the ticket too", async () => {
    // Parsing folds "." and ".." (and their %2e spellings), so each of these
    // is a request for /open/<ticket>; what was sent does not start with /open.
    const broken = await boot({
      auth: {
        classify(req) { if (/open/i.test(req.url)) throw new Error("auth fell over"); return { local: true, trusted: true, pageOk: true, device: null, originOk: true }; },
        isPublic: () => false
      }
    });
    try {
      const ticket = `1.${Date.now() + 60_000}.${"ab".repeat(16)}.${"cd".repeat(32)}`;
      const sent = [`/./open/${ticket}`, `/x/../open/${ticket}`, `/api/../open/${ticket}`, `/%2e/open/${ticket}`, `/x/%2E%2E/open/${ticket}?to=%2Fy`, `//open/${ticket}`];
      for (const target of sent) assert.equal((await broken.request("GET", target)).status, 500, target);
      const lines = broken.logged.filter(l => l.startsWith("http: "));
      assert.equal(lines.length, sent.length, lines.join("\n"));
      for (const line of lines) {
        assert.match(line, /^http: GET \/{1,2}open\/… failed: /, line);
        assert.ok(!line.includes("abab") && !line.includes("cdcd"), line);
      }
    } finally { await broken.close(); }
  });

  test("createHandler refuses to be built without auth", () => {
    assert.throws(() => createHandler(app.ctx, {}), /needs auth/);
    assert.throws(() => createHandler(app.ctx, { auth: { classify() {} } }), /needs auth/);
    assert.throws(() => createHandler(null, { auth: fakeAuth() }), /app context/);
  });
});

describe("static files", () => {
  let app, outer, web;

  before(async () => {
    // <outer>/secret.txt sits beside the web folder: every traversal attempt
    // below is aimed at it.
    outer = tempDir();
    web = path.join(outer, "web");
    fs.mkdirSync(path.join(web, "sub"), { recursive: true });
    fs.mkdirSync(path.join(web, "empty-folder"));
    fs.mkdirSync(path.join(web, ".git"));
    fs.writeFileSync(path.join(outer, "secret.txt"), "TOP SECRET");
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>app</title>");
    fs.writeFileSync(path.join(web, "app.js"), "console.log('app');");
    fs.writeFileSync(path.join(web, "sw.js"), "// worker");
    fs.writeFileSync(path.join(web, "style.css"), "body{}");
    fs.writeFileSync(path.join(web, "manifest.webmanifest"), "{}");
    fs.writeFileSync(path.join(web, "data.json"), "{}");
    fs.writeFileSync(path.join(web, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(web, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    fs.writeFileSync(path.join(web, "blob.xyz"), "?");
    fs.writeFileSync(path.join(web, "empty.txt"), "");
    fs.writeFileSync(path.join(web, "about.html"), "<p>about</p>");
    fs.writeFileSync(path.join(web, "sub", "index.html"), "<p>sub</p>");
    fs.writeFileSync(path.join(web, "sub", "page.js"), "1");
    fs.writeFileSync(path.join(web, ".env"), "KEY=1");
    fs.writeFileSync(path.join(web, ".git", "config"), "[core]");
    app = await boot({ webRoot: web });
  });
  after(async () => {
    await app.close();
    fs.rmSync(outer, { recursive: true, force: true });
  });

  test("files are served with the right content type", async () => {
    for (const [target, type, body] of [
      ["/index.html", "text/html; charset=utf-8", "<!doctype html><title>app</title>"],
      ["/app.js", "text/javascript; charset=utf-8", "console.log('app');"],
      ["/style.css", "text/css; charset=utf-8", "body{}"],
      ["/manifest.webmanifest", "application/manifest+json; charset=utf-8", "{}"],
      ["/data.json", "application/json; charset=utf-8", "{}"],
      ["/icon.png", "image/png", null],
      ["/logo.svg", "image/svg+xml", null],
      ["/blob.xyz", "application/octet-stream", "?"],
      ["/sub/page.js", "text/javascript; charset=utf-8", "1"]
    ]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 200, target);
      assert.equal(res.headers["content-type"], type, target);
      assert.equal(Number(res.headers["content-length"]), res.buffer.length, target);
      if (body !== null) assert.equal(res.text, body, target);
      assertSecurityHeaders(res);
    }
  });

  test("typeOf does not mistake an object's built-in property for a file type", () => {
    assert.equal(typeOf("constructor"), "application/octet-stream");
    assert.equal(typeOf("x.__proto__"), "application/octet-stream");
    assert.equal(typeOf("APP.JS"), "text/javascript; charset=utf-8");
  });

  test("\"/\" is index.html, and so is a folder asked for with or without its slash", async () => {
    assert.equal((await app.request("GET", "/")).text, "<!doctype html><title>app</title>");
    assert.equal((await app.request("GET", "/sub/")).text, "<p>sub</p>");
    assert.equal((await app.request("GET", "/sub")).text, "<p>sub</p>");
    assert.equal((await app.request("GET", "/?source=pwa")).text, "<!doctype html><title>app</title>");
  });

  test("a page can be asked for without its .html", async () => {
    const res = await app.request("GET", "/about");
    assert.equal(res.status, 200);
    assert.equal(res.text, "<p>about</p>");
    assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
  });

  test("a folder is never listed", async () => {
    for (const target of ["/empty-folder", "/empty-folder/"]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 404, target);
      assert.equal(res.json.ok, false);
    }
  });

  test("html, js and css are sent with Cache-Control: no-cache", async () => {
    for (const target of ["/", "/index.html", "/app.js", "/sw.js", "/style.css"]) {
      const res = await app.request("GET", target);
      assert.equal(res.headers["cache-control"], "no-cache", target);
    }
  });

  test("an unchanged file is answered with 304 when the browser shows its ETag", async () => {
    const first = await app.request("GET", "/app.js");
    assert.ok(first.headers.etag);
    const again = await app.request("GET", "/app.js", { headers: { "if-none-match": first.headers.etag } });
    assert.equal(again.status, 304);
    assert.equal(again.buffer.length, 0);
    assert.equal(again.headers["cache-control"], "no-cache");
    assertSecurityHeaders(again);
    const other = await app.request("GET", "/app.js", { headers: { "if-none-match": "\"something-else\"" } });
    assert.equal(other.status, 200);
  });

  test("HEAD answers with the headers and no body", async () => {
    const res = await app.request("HEAD", "/app.js");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-length"], String("console.log('app');".length));
    assert.equal(res.buffer.length, 0);
  });

  test("an empty file is served as an empty answer", async () => {
    const res = await app.request("GET", "/empty.txt");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-length"], "0");
    assert.equal(res.text, "");
  });

  test("no spelling of \"..\" reaches a file outside the web folder", async () => {
    for (const target of [
      "/../secret.txt",
      "/sub/../../secret.txt",
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/..%2Fsecret.txt",
      "/sub/..%2f..%2fsecret.txt",
      "/..%5csecret.txt",
      "/sub%5c..%5c..%5csecret.txt",
      "/%2e%2e%2fsecret.txt",
      "/....//secret.txt",
      "/sub/%2e%2e%2f%2e%2e%2fsecret.txt",
      "/.%2e/secret.txt",
      "/%252e%252e/secret.txt",
      "/%2E./secret.txt",
      "/%2e%2e%5csecret.txt",
      "/sub/..%5c..%5csecret.txt",
      "/index.html/..%2f..%2fsecret.txt",
      "/%EF%BC%8E%EF%BC%8E/secret.txt",
      "/..%c0%afsecret.txt",
      "/%5c%5c%3f%5cC:%5cWindows%5cwin.ini"
    ]) {
      const res = await app.request("GET", target);
      assert.ok(res.status === 404 || res.status === 400, `${target} → ${res.status}`);
      assert.ok(!res.text.includes("TOP SECRET"), target);
      assert.equal(res.json?.ok, false, target);
    }
    // Request lines no HTTP client would send, written straight to the socket.
    for (const target of ["/../secret.txt", "/sub/../../secret.txt", "\\..\\secret.txt", "/..\\secret.txt", "http://elsewhere/../secret.txt"]) {
      const { text } = await rawExchange(app.port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
      assert.match(text, /^HTTP\/1\.1 40[04] /, target);
      assert.ok(!text.includes("TOP SECRET"), target);
    }
  });

  test("an absolute path, a drive letter or a NUL in the address finds nothing", async () => {
    const abs = path.join(outer, "secret.txt").replace(/\\/g, "/");
    for (const target of [
      `/${encodeURIComponent(abs)}`,
      `/${abs.replace(/^\//, "")}`,
      "/C:/Windows/win.ini",
      "/C%3A%5CWindows%5Cwin.ini",
      "/index.html%00.png",
      "/app.js%00",
      "/%00"
    ]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 404, target);
      assert.ok(!res.text.includes("TOP SECRET"), target);
    }
  });

  test("hidden files, device names and Windows name tricks are not served", async () => {
    for (const target of [
      "/.env", "/.git/config", "/.git/", "/sub/.hidden",
      "/con", "/nul", "/nul.txt", "/aux.js", "/com1", "/sub/prn",
      "/app.js.", "/app.js%20", "/index.html::$DATA", "/app.js:stream"
    ]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 404, target);
      assert.equal(res.json.ok, false, target);
    }
  });

  test("a link inside the web folder that points outside it is not followed", async t => {
    const link = path.join(web, "escape");
    try { fs.symlinkSync(outer, link, "junction"); }
    catch { return t.skip("this machine does not allow creating links"); }
    try {
      const res = await app.request("GET", "/escape/secret.txt");
      assert.equal(res.status, 404);
      assert.ok(!res.text.includes("TOP SECRET"));
    } finally { fs.rmSync(link, { recursive: false, force: true }); }
  });

  test("only GET and HEAD reach the static files", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await app.request(method, "/app.js", { body: "x" });
      assert.equal(res.status, 405, method);
      assert.equal(res.json.ok, false);
    }
    assert.equal(fs.readFileSync(path.join(web, "app.js"), "utf8"), "console.log('app');");
  });

  test("a missing file is a 404 in JSON, not the app page", async () => {
    const res = await app.request("GET", "/nope.js");
    assert.equal(res.status, 404);
    assert.deepEqual(res.json, { ok: false, error: "There is nothing at that address." });
  });
});

describe("callers on this computer that hold no key", () => {
  let app, web;
  const seen = [];
  async function recordRoutes(req, res, url, who) {
    seen.push({ method: req.method, pathname: url.pathname, who });
    if (url.pathname === "/api/remote") { sendOk(res, { who }); return true; }
    return false;
  }
  const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
  const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const html = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

  before(async () => {
    web = tempDir();
    fs.mkdirSync(path.join(web, "js"));
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>app</title>");
    fs.writeFileSync(path.join(web, "js", "app.js"), "console.log('app');");
    fs.writeFileSync(path.join(web, "sw.js"), "// the real worker");
    fs.writeFileSync(path.join(web, "manifest.webmanifest"), "{}");
    app = await boot({ webRoot: web, remoteRoutes: recordRoutes });
  });
  after(async () => {
    await app.close();
    fs.rmSync(web, { recursive: true, force: true });
  });

  test("every /api request behind the gate is a 401 that says locked, and no route runs", async () => {
    const before = seen.length;
    for (const who of ["locked", "cookie-only"]) {
      for (const [method, target] of [["GET", "/api/jobs"], ["GET", "/api/events"], ["POST", "/api/tasks"], ["PUT", "/api/remote"], ["GET", "/api/remote"], ["POST", "/api/pair/start"], ["GET", "/api/nothing-here"]]) {
        const res = await app.request(method, target, { headers: { "x-who": who, ...html } });
        assert.equal(res.status, 401, `${who} ${method} ${target}`);
        assert.deepEqual(res.json, { ok: false, error: LOCKED, locked: true });
        assertSecurityHeaders(res);
      }
    }
    assert.equal(seen.length, before, "no route saw any of them");
  });

  test("a page load without the pass's cookie gets the locked page, which runs nothing", async () => {
    for (const target of ["/", "/index.html", "/some/page?x=1"]) {
      const res = await app.request("GET", target, { headers: { "x-who": "locked", ...html } });
      assert.equal(res.status, 401, target);
      assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(res.headers["cache-control"], "no-store");
      assert.equal(res.headers["content-security-policy"], PAGE_POLICY);
      assertSecurityHeaders(res);
      assert.match(res.text, /<h1>This browser isn't let in to this Job Hound<\/h1>/);
      assert.match(res.text, /Job Hound only opens in a browser or window that Job Hound itself opened\./);
      assert.match(res.text, /That keeps other people who use this computer, under their own accounts, out of it\./);
      assert.match(res.text, /Open in browser/);
      assert.match(res.text, /npm run open/);
      assert.match(res.text, /If it isn't yours, it belongs to another account on this computer\. Use Job Hound under your own account\./);
      assert.equal(res.text.match(/<a href="\/open">Try again<\/a>/g)?.length, 2, "both Try again links go to the bare /open");
      assert.ok(!/<script/i.test(res.text), "the locked page has no script");
      assert.ok(!res.text.includes("app</title>"), "it is not the app");
    }
    const head = await app.request("HEAD", "/", { headers: { "x-who": "locked", ...html } });
    assert.equal(head.status, 401);
    assert.equal(head.text, "");
  });

  test("the app's files are served to a caller on this computer without the key: they are published", async () => {
    for (const who of ["locked", "cookie-only"]) {
      for (const [target, body] of [["/js/app.js", "console.log('app');"], ["/sw.js", "// the real worker"], ["/manifest.webmanifest", "{}"]]) {
        const res = await app.request("GET", target, { headers: { "x-who": who } });
        assert.equal(res.status, 200, `${who} ${target}`);
        assert.equal(res.text, body);
      }
      // A script that fetches "/" (Node's fetch says Accept: */*) gets index.html, a published file.
      const page = await app.request("GET", "/", { headers: { "x-who": who, accept: "*/*" } });
      assert.equal(page.status, 200);
      assert.equal(page.text, "<!doctype html><title>app</title>");
    }
  });

  test("a page load with the pass's cookie gets the app; its /api requests still need the page token", async () => {
    const res = await app.request("GET", "/", { headers: { "x-who": "cookie-only", ...html } });
    assert.equal(res.status, 200);
    assert.equal(res.text, "<!doctype html><title>app</title>");
    const api = await app.request("GET", "/api/jobs", { headers: { "x-who": "cookie-only" } });
    assert.equal(api.status, 401);
    assert.equal(api.json.locked, true);
  });

  test("a page load at localhost or [::1] is sent to the same address at 127.0.0.1, where the pass lives", async () => {
    for (const who of ["locked", "cookie-only"]) {
      for (const host of [`localhost:${app.port}`, `LOCALHOST:${app.port}`, `[::1]:${app.port}`, "localhost"]) {
        for (const target of ["/", "/some/page?x=1&y=two", "/index.html"]) {
          for (const method of ["GET", "HEAD"]) {
            const res = await app.request(method, target, { headers: { "x-who": who, host, ...html } });
            assert.equal(res.status, 307, `${who} ${host} ${method} ${target}`);
            // The port the request arrived on, never the one the Host header names.
            assert.equal(res.headers.location, `http://127.0.0.1:${app.port}${target}`);
            assert.equal(res.headers["cache-control"], "no-store");
            assertSecurityHeaders(res);
          }
        }
      }
    }
    // An /api request is never redirected: it gets the locked answer.
    const api = await app.request("GET", "/api/jobs", { headers: { "x-who": "locked", host: `localhost:${app.port}`, ...html } });
    assert.equal(api.status, 401);
    assert.equal(api.json.locked, true);
    // A file that is not a page load is served where it was asked for.
    const file = await app.request("GET", "/js/app.js", { headers: { "x-who": "locked", host: `localhost:${app.port}` } });
    assert.equal(file.status, 200);
    // The computer itself is let in at any of its names.
    const trusted = await app.request("GET", "/", { headers: { host: `localhost:${app.port}`, ...html } });
    assert.equal(trusted.status, 200);
    // A caller that is not on this computer is judged as before: sent to pair.
    const stranger = await app.request("GET", "/", { headers: { "x-who": "stranger", host: `localhost:${app.port}`, ...html } });
    assert.equal(stranger.status, 302);
    assert.equal(stranger.headers.location, "/pair");
  });

  test("the health check and the pairing page are public to a locked caller as to anyone", async () => {
    const health = await app.request("GET", "/api/health", { headers: { "x-who": "locked" } });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, app: "job-hound", api: 2, locked: true });
  });

  test("routes are told whether the caller is on this computer", async () => {
    const res = await app.request("GET", "/api/remote");
    assert.deepEqual(res.json.who, { trusted: true, device: null, local: true, proof: null });
  });

  test("a service worker's script asked for at any address but /sw.js is a worker that removes itself, for every caller", async () => {
    for (const who of ["stranger", "locked", "cookie-only", "paired", "trusted"]) {
      for (const target of ["/b.js", "/api/x.js", "/open/x.js", "/internal/x.js", "/js/app.js", "/sw.js/", "/nothing"]) {
        const res = await app.request("GET", target, { headers: { "x-who": who, "service-worker": "script" } });
        assert.equal(res.status, 200, `${who} ${target}`);
        assert.equal(res.headers["content-type"], "text/javascript; charset=utf-8");
        assert.equal(res.headers["cache-control"], "no-store");
        assertSecurityHeaders(res);
        assert.match(res.text, /self\.addEventListener\("install", \(\) => self\.skipWaiting\(\)\);/);
        assert.match(res.text, /self\.registration\.unregister\(\)/);
        assert.match(res.text, /c\.navigate\(c\.url\)/);
      }
    }
    // The real worker keeps its real answer.
    for (const who of ["locked", "trusted"]) {
      const real = await app.request("GET", "/sw.js", { headers: { "x-who": who, "service-worker": "script" } });
      assert.equal(real.status, 200);
      assert.equal(real.text, "// the real worker");
    }
    // Only that exact header value, and only a GET.
    assert.equal((await app.request("GET", "/js/app.js", { headers: { "x-who": "locked", "service-worker": "scripts" } })).text, "console.log('app');");
    assert.equal((await app.request("POST", "/b.js", { headers: { "x-who": "locked", "service-worker": "script" } })).status, 405);
    // Another website is still refused first.
    assert.equal((await app.request("GET", "/b.js", { headers: { "x-who": "elsewhere", "service-worker": "script" } })).status, 403);
  });

  test("/open is for this computer only, answered before the gate, and never reaches another route", async () => {
    const before = seen.length;
    for (const who of ["stranger", "paired"]) {
      for (const target of ["/open", "/open/", "/open/1.2.3", "/open/x?to=/"]) {
        const res = await app.request("GET", target, { headers: { "x-who": who, ...html } });
        assert.equal(res.status, 404, `${who} ${target}`);
        assert.deepEqual(res.json, { ok: false, error: "There is nothing at that address." });
      }
    }
    for (const who of ["locked", "cookie-only", "trusted"]) {
      const bare = await app.request("GET", "/open", { headers: { "x-who": who, ...html } });
      assert.equal(bare.status, 303, who);
      assert.equal(bare.headers.location, `http://127.0.0.1:${app.port}/`);
      assert.equal(bare.headers["cache-control"], "no-store");
    }
    // This test app was built without a ticket book: no ticket is ever good.
    const ticket = `1.${Date.now() + 60_000}.${"0".repeat(32)}.${"a".repeat(64)}`;
    const none = await app.request("GET", `/open/${ticket}`, { headers: { "x-who": "locked", ...html } });
    assert.equal(none.status, 404);
    assert.equal(seen.length, before);
    // "/openx" is not under /open: it is an ordinary address, which the routes see.
    assert.equal((await app.request("GET", "/openx", { headers: { "x-who": "locked", accept: "*/*" } })).status, 404);
    assert.equal(seen.length, before + 1);
  });
});

describe("without an app to serve", () => {
  test("\"/\" shows a small status page when there is no web folder", async () => {
    const app = await boot();
    try {
      for (const target of ["/", "/index.html"]) {
        const res = await app.request("GET", target);
        assert.equal(res.status, 200);
        assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
        assert.match(res.text, /Job Hound 9\.9\.9 is running/);
        assert.match(res.text, /without a web folder/);
        assert.ok(!res.text.includes("<script"), "the status page runs nothing");
        assert.match(res.headers["content-security-policy"], /default-src 'none'/);
        assert.ok(!res.text.includes(app.paths.root), "it does not show the data folder");
        assertSecurityHeaders(res);
      }
      assert.equal((await app.request("GET", "/app.js")).status, 404);
      assert.equal((await app.request("GET", "/sub/")).status, 404);
    } finally { await app.close(); }
  });

  test("a web folder with no index.html says so instead of failing", async () => {
    const web = tempDir();
    const app = await boot({ webRoot: web });
    try {
      const res = await app.request("GET", "/");
      assert.equal(res.status, 200);
      assert.match(res.text, /has no index\.html/);
    } finally {
      await app.close();
      fs.rmSync(web, { recursive: true, force: true });
    }
  });

  test("a web folder that does not exist behaves like none at all", async () => {
    const app = await boot({ webRoot: path.join(tempDirOnce(), "not-there") });
    try {
      assert.equal((await app.request("GET", "/")).status, 200);
      assert.equal((await app.request("GET", "/app.js")).status, 404);
    } finally { await app.close(); }
  });
});

// A temp folder that is removed when the test run ends.
const made = [];
function tempDirOnce() {
  const dir = tempDir();
  made.push(dir);
  return dir;
}
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
