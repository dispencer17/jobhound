// The data folder's key, end to end: the real app, real auth, real HTTP.
//
// On a shared computer every account can reach 127.0.0.1. Job Hound trusts a
// caller there only when it proves it holds the data folder's key: a program
// with its short-lived header, a browser with the pass /open gave it (an
// HttpOnly cookie and a page token). These tests play the other side: another
// account's browser and programs, a page on another port, a proxy, a phone,
// a link that was used, and a clock that is not today.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { boot, request, openFeed, tempDir, removeDir, cleanEnv, until, T0 } from "./helpers.mjs";
import {
  readKeyFile, keyIdFor, cookieValueFor, pageTokenFor, headerValueFor, KEY_FILE
} from "../../src/core/local-key.mjs";
import { runIdFor, readRunFile } from "../../src/core/runfile.mjs";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
const HTML = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
const MONTH_S = 30 * 24 * 60 * 60;
const nowS = () => Math.floor(Date.now() / 1000);

/** A port nothing listens on right now. */
async function freePort() {
  const s = net.createServer();
  await new Promise(resolve => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise(resolve => s.close(resolve));
  return port;
}

/** Pair a phone through the routes: started by the computer, claimed from the network (h.phone). → { cookie } */
async function pairPhone(h, name = "Test phone") {
  const start = await h.post("/api/pair/start", {});
  assert.equal(start.status, 200, start.text);
  const claim = await h.phone("POST", "/api/pair/claim", { json: { code: start.json.code, name } });
  assert.equal(claim.status, 200, claim.text);
  return { cookie: [].concat(claim.headers["set-cookie"]).find(c => c.startsWith("jh_session=")).split(";")[0] };
}

describe("the data folder's key, over HTTP", () => {
  let h, key, cookieName;
  // Every value that lets someone in, collected as the tests make them: none
  // may show up in a log line or the environment (the last test).
  const secrets = new Set();
  const keep = (...values) => { for (const v of values) if (v) secrets.add(String(v)); return values[0]; };

  // Calls by kind of caller. `none`: proves nothing.
  const none = (method, pathname, init = {}) => h.request(method, pathname, { ...init, key: false });
  const withPass = (p, method, pathname, init = {}) => none(method, pathname, { ...init, headers: { ...p.headers, ...init.headers } });
  const pass = async () => { const p = await h.pass(); keep(p.cookie.split("=")[1], p.page); return p; };
  const halves = (born, { port = h.port, k = key } = {}) => ({
    cookie: `${cookieName}=${keep(cookieValueFor(k, port, born))}`,
    page: keep(pageTokenFor(k, port, born))
  });
  const header = ({ seconds = nowS(), port = h.port, run = h.files.runId(), k = key } = {}) => keep(headerValueFor(k, port, seconds, run));

  before(async () => {
    h = await boot({ env: {} });
    key = readKeyFile(h.root);
    keep(key.toString("hex"));
    cookieName = h.ctx.localKey.cookieName(h.port);
  });
  after(async () => { await h?.cleanup(); });

  test("the app runs on the integration clock; every check below reads the computer's own", () => {
    // Tickets, passes and headers are all made on the real clock in these
    // tests: that they work at all shows the checks never read the app's.
    assert.equal(h.ctx.now().toISOString(), T0);
  });

  test("another account's browser with nothing: the locked page, the published files, locked answers", async () => {
    const page = await none("GET", "/", { headers: HTML });
    assert.equal(page.status, 401);
    assert.match(page.text, /This browser isn't let in to this Job Hound/);
    for (const file of ["/js/app.js", "/sw.js", "/manifest.webmanifest"]) {
      assert.equal((await none("GET", file)).status, 200, file);
    }
    for (const [method, target, json] of [
      ["GET", "/api/jobs"], ["GET", "/api/events"],
      ["PUT", "/api/providers/alpha", { binaryPath: "C:\\Tools\\other\\other.exe" }],
      ["POST", "/api/import", { jobs: [] }], ["POST", "/api/pair/start", {}],
      ["PUT", "/api/remote", { enabled: true }], ["PUT", "/api/settings/setup", { payload: {} }]
    ]) {
      const res = await none(method, target, { json });
      assert.equal(res.status, 401, `${method} ${target}`);
      assert.deepEqual(res.json, { ok: false, error: LOCKED, locked: true });
    }
    assert.deepEqual((await none("GET", "/api/health")).json, { ok: true, app: "job-hound", api: 2, locked: true });
    const nonce = "0123456789abcdef".repeat(2);
    const proved = await none("GET", `/api/health?proof=${nonce}`);
    assert.deepEqual(proved.json, { ok: true, app: "job-hound", api: 2, locked: true, proof: h.files.prove(nonce) });
  });

  test("the pass's halves: each alone is locked, both let in; another port, key or month is locked", async () => {
    const p = await pass();
    // The cookie alone (a page on another port of 127.0.0.1 can make the browser send it).
    const cookieOnly = { cookie: p.cookie };
    assert.equal((await none("GET", "/", { headers: { ...HTML, ...cookieOnly } })).status, 200, "a page load gets the app");
    assert.equal((await none("GET", "/api/jobs", { headers: cookieOnly })).json.locked, true);
    assert.equal((await none("GET", "/api/events", { headers: cookieOnly })).json.locked, true);
    assert.equal((await none("GET", "/api/health", { headers: cookieOnly })).json.locked, true);
    // The page token alone.
    assert.equal((await none("GET", "/api/jobs", { headers: { "x-job-hound-page": p.page } })).json.locked, true);
    assert.equal((await none("GET", `/api/events?page=${encodeURIComponent(p.page)}`)).json.locked, true);
    // Both.
    assert.equal((await withPass(p, "GET", "/api/jobs")).status, 200);
    assert.equal((await withPass(p, "GET", "/api/health")).json.trusted, true);
    const feed = await openFeed(h.port, { headers: cookieOnly, pathname: `/api/events?page=${encodeURIComponent(p.page)}` });
    try { assert.equal(feed.status, 200); } finally { feed.close(); }
    // `page` counts on the live feed only.
    assert.equal((await none("GET", `/api/jobs?page=${encodeURIComponent(p.page)}`, { headers: cookieOnly })).json.locked, true);

    const other = randomBytes(32);
    for (const [what, half] of [
      ["another port", halves(nowS(), { port: h.port + 1 })],
      ["another key", halves(nowS(), { k: other })],
      ["more than 30 days ago", halves(nowS() - MONTH_S - 5)],
      ["more than 30 days ahead", halves(nowS() + MONTH_S + 5)]
    ]) {
      const good = halves(nowS());
      assert.equal((await none("GET", "/api/jobs", { headers: { cookie: half.cookie, "x-job-hound-page": good.page } })).status, 401, `cookie: ${what}`);
      assert.equal((await none("GET", "/api/jobs", { headers: { cookie: good.cookie, "x-job-hound-page": half.page } })).status, 401, `token: ${what}`);
    }
    const ahead = halves(nowS() + 29 * 24 * 60 * 60);
    assert.equal((await none("GET", "/api/jobs", { headers: { cookie: ahead.cookie, "x-job-hound-page": ahead.page } })).status, 200, "29 days ahead is within the window");

    // A token of another key's id is skipped; only the first four are read.
    const stranger = pageTokenFor(other, h.port, nowS());
    assert.notEqual(keyIdFor(other), h.ctx.localKey.id());
    assert.equal((await none("GET", "/api/jobs", { headers: { cookie: p.cookie, "x-job-hound-page": `${stranger} ${p.page}` } })).status, 200);
    assert.equal((await none("GET", "/api/jobs", { headers: { cookie: p.cookie, "x-job-hound-page": [stranger, stranger, stranger, stranger, p.page].join(" ") } })).status, 401);
  });

  test("a live feed opened with a pass ends once the pass runs out, while Job Hound keeps running", async () => {
    // A pass made 30 days ago less two seconds: good now, gone in two.
    const p = halves(nowS() - MONTH_S + 2);
    const feed = await openFeed(h.port, { headers: { cookie: p.cookie }, pathname: `/api/events?page=${encodeURIComponent(p.page)}` });
    try {
      assert.equal(feed.status, 200);
      await feed.next("hello");
      await until(() => feed.ended, "the feed to end once its pass ran out", 20_000);
      // And it cannot be opened again with the same pass.
      const again = await none("GET", `/api/events?page=${encodeURIComponent(p.page)}`, { headers: { cookie: p.cookie } });
      assert.equal(again.status, 401);
      assert.equal(again.json.locked, true);
    } finally { feed.close(); }
  });

  test("a hundred junk values under the cookie's name do not hide the real one", async () => {
    const p = await pass();
    const junk = Array.from({ length: 100 }, (_, i) => `${cookieName}=1.${nowS()}.${String(i).padStart(64, "0")}`).join("; ");
    assert.equal((await none("GET", "/api/jobs", { headers: { cookie: `${junk}; ${p.cookie}`, "x-job-hound-page": p.page } })).status, 200);
  });

  test("a ticket works once: then the link page without the cookie, a 303 with it, and never a second cookie", async () => {
    const t = keep(h.ticket());
    const first = await none("GET", `/open/${t}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}` } });
    assert.equal(first.status, 200);
    const token = keep(/<main[^>]* data-page="([^"]+)"/.exec(first.text)?.[1]);
    assert.ok(token);
    assert.match(first.headers["content-security-policy"], /script-src 'sha256-[A-Za-z0-9+/]+=*'$/);
    const cookie = keep(first.headers["set-cookie"][0].split(";")[0]);
    const again = await none("GET", `/open/${t}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}` } });
    assert.equal(again.status, 401);
    assert.match(again.text, /This link has already been used or has run out/);
    assert.equal(again.headers["set-cookie"], undefined);
    const back = await none("GET", `/open/${t}?to=%2Froles`, { headers: { ...HTML, host: `127.0.0.1:${h.port}`, cookie } });
    assert.equal(back.status, 303);
    assert.equal(back.headers.location, `http://127.0.0.1:${h.port}/roles`);
    assert.equal(back.headers["set-cookie"], undefined);
  });

  test("DNS rebinding: a stolen ticket at another name is a 404 and stays good; a header there is a stranger's", async () => {
    const t = keep(h.ticket());
    const rebound = await none("GET", `/open/${t}`, { headers: { ...HTML, host: `rebind.example:${h.port}` } });
    assert.equal(rebound.status, 404);
    assert.equal(rebound.headers["set-cookie"], undefined);
    assert.equal((await none("GET", `/open/${t}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}` } })).status, 200);
    const res = await none("GET", "/api/jobs", { headers: { host: `rebind.example:${h.port}`, "x-job-hound-local": header() } });
    assert.equal(res.status, 401);
    assert.equal(res.json.needsPairing, true);
  });

  test("a proxy on this computer: a pass or header it passes on counts for nothing", async () => {
    const p = await pass();
    for (const name of ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]) {
      const value = name === "x-forwarded-proto" ? "http" : name === "forwarded" ? "for=203.0.113.9" : "203.0.113.9";
      for (const proof of [{ "x-job-hound-local": header() }, p.headers]) {
        const res = await none("GET", "/api/jobs", { headers: { ...proof, [name]: value } });
        assert.equal(res.status, 401, name);
        assert.equal(res.json.needsPairing, true, name);
      }
    }
  });

  test("a phone's cookie is the phone's only from the phone; a claim from this computer is refused and counts no guess", async () => {
    const { cookie } = await pairPhone(h);
    assert.equal((await h.phone("GET", "/api/jobs", { headers: { cookie } })).status, 200, "the phone, from the tailnet");
    // The same cookie from this computer: another account that copied it gets nothing.
    assert.equal((await none("GET", "/", { headers: { ...HTML, cookie } })).status, 401);
    assert.equal((await none("GET", "/api/jobs", { headers: { cookie } })).json.locked, true);
    // Nor by saying it comes through a proxy, or by naming another host: the
    // connection is still from this computer.
    for (const disguise of [{ "x-forwarded-for": "100.64.0.9" }, { "x-real-ip": "1.2.3.4" }, { host: `evil.example:${h.port}` }, { host: `127.0.0.1.:${h.port}` }]) {
      const label = JSON.stringify(disguise);
      assert.equal((await none("GET", "/api/jobs", { headers: { cookie, ...disguise } })).status, 401, label);
      assert.equal((await none("GET", "/api/settings", { headers: { cookie, ...disguise } })).status, 401, label);
      assert.deepEqual((await none("GET", "/api/health", { headers: { cookie, ...disguise } })).json, { ok: true, app: "job-hound", api: 2, needsPairing: true }, label);
    }
    // Claiming from this computer: the same 403 with or without a code waiting.
    // The same answer with or without a code waiting, however the caller
    // dresses the request up: a forwarded header or a foreign Host changes the
    // sentence, never whether a code shows.
    const REFUSED = "Pairing is for phones and other computers. On this computer, open Job Hound from the Job Hound app or with npm run open.";
    const PROXIED = /^Job Hound doesn't pair devices through a proxy on this computer/;
    const dressed = [{}, { host: `evil.example:${h.port}` }, { host: `127.0.0.1.:${h.port}` }, { "x-forwarded-for": "100.64.0.9" }, { "x-real-ip": "1.2.3.4" }];
    const claimHere = (headers, code) => none("POST", "/api/pair/claim", { headers, json: { code, name: "Not a phone" } });
    const answers = [];
    for (const headers of dressed) answers.push([headers, await claimHere(headers, "123456")]);
    const start = await h.post("/api/pair/start", {});
    const wrong = String((Number(start.json.code) + 1) % 1e6).padStart(6, "0");
    for (const headers of dressed) {
      for (let i = 0; i < 6; i++) answers.push([headers, await claimHere(headers, wrong)]);
      answers.push([headers, await claimHere(headers, start.json.code)]);
    }
    answers.push([{}, await h.request("POST", "/api/pair/claim", { json: { code: start.json.code } })]);
    for (const [headers, res] of answers) {
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.equal(res.headers["set-cookie"], undefined);
      if (headers["x-forwarded-for"] || headers["x-real-ip"]) assert.match(res.json.error, PROXIED);
      else assert.deepEqual(res.json, { ok: false, error: REFUSED }, JSON.stringify(headers));
    }
    const phone = await h.phone("POST", "/api/pair/claim", { json: { code: start.json.code, name: "Second phone" } });
    assert.equal(phone.status, 200, "no guess was counted");
  });

  test("a paired phone is refused every route only the computer may use", async () => {
    const { cookie } = await pairPhone(h, "Third phone");
    const devices = (await h.get("/api/devices")).json.devices;
    const another = devices.find(d => d.name !== "Third phone");
    for (const [method, target, json] of [
      ["PUT", "/api/remote", { enabled: true }],
      ["POST", "/api/pair/start", {}],
      ["PUT", "/api/providers/alpha", { binaryPath: "C:\\Tools\\other\\other.exe" }],
      ["POST", "/api/import", { jobs: [] }],
      ["PUT", "/api/settings/setup", { payload: {} }],
      ["DELETE", `/api/devices/${encodeURIComponent(another.id)}`]
    ]) {
      const res = await h.phone(method, target, { headers: { cookie }, json });
      assert.equal(res.status, 403, `${method} ${target}: ${res.text}`);
    }
  });

  test("another site: an Origin is refused, and so is a subrequest it makes to /api or /open; the ticket survives", async () => {
    assert.equal((await h.request("GET", "/api/jobs", { headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await h.request("GET", "/api/jobs", { headers: { origin: "http://127.0.0.1:1" } })).status, 403, "another port is another site");
    const t = keep(h.ticket());
    for (const site of ["cross-site", "same-site"]) {
      for (const target of ["/api/jobs", `/open/${t}`, "/open"]) {
        const res = await h.request("GET", target, { headers: { ...HTML, host: `127.0.0.1:${h.port}`, "sec-fetch-site": site, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" } });
        assert.equal(res.status, 403, `${site} ${target}`);
      }
    }
    const res = await none("GET", `/open/${t}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers["set-cookie"][0], new RegExp(`^${cookieName}=1\\.\\d+\\.[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000$`));
    keep(res.headers["set-cookie"][0].split(";")[0].split("=")[1]);
  });

  test("the program header: too old, from the future, for another port, sent twice, or from elsewhere is not trusted", async () => {
    const trusted = v => none("GET", "/api/health", { headers: { "x-job-hound-local": v } }).then(r => r.json.trusted === true);
    assert.equal(await trusted(header()), true);
    assert.equal(await trusted(header({ seconds: nowS() - 121 })), false, "two minutes old");
    assert.equal(await trusted(header({ seconds: nowS() + 121 })), false, "from the future");
    assert.equal(await trusted(header({ port: h.port + 1 })), false, "another port");
    assert.equal(await trusted(header({ run: runIdFor("ab".repeat(32)) })), false, "another run");
    assert.equal(await trusted(header({ k: randomBytes(32) })), false, "another key");
    const twice = await none("GET", "/api/health", { headers: { "x-job-hound-local": [header(), header()] } });
    assert.equal(twice.json.locked, true, "sent twice");
    const elsewhere = await none("GET", "/api/health", { headers: { "x-job-hound-local": header(), host: `phone-side.example:${h.port}` } });
    assert.equal(elsewhere.json.needsPairing, true);
  });

  test("the place a ticket sends a browser to never leaves this server", async () => {
    const start = `http://127.0.0.1:${h.port}/`;
    const p = await pass();
    for (const to of [
      "//evil.example", "https://evil.example", "/\\evil.example", "%2F%2Fevil.example", "/.//evil.example",
      "/a/../..//evil.example", "/%2e//evil.example", "/x/..//evil.example?q=1", "/open/x", "/internal/x", "/api/jobs",
      "/a\u0001b", "/".padEnd(3000, "a")
    ]) {
      const fresh = await none("GET", `/open/${keep(h.ticket())}?to=${encodeURIComponent(to)}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}` } });
      assert.equal(fresh.status, 200, JSON.stringify(to));
      assert.equal(/<main[^>]* data-to="([^"]*)"/.exec(fresh.text)?.[1], start, JSON.stringify(to));
      assert.equal(/<a href="([^"]*)">Continue<\/a>/.exec(fresh.text)?.[1], start);
      const used = await none("GET", `/open/1.${Date.now() + 5000}.${"0".repeat(32)}.${"0".repeat(64)}?to=${encodeURIComponent(to)}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}`, cookie: p.cookie } });
      assert.equal(used.status, 303);
      assert.equal(used.headers.location, start, JSON.stringify(to));
    }
  });

  test("a prefetch, a preview or a HEAD uses no ticket; localhost is sent to 127.0.0.1 first; the bare /open goes to the app", async () => {
    const t = keep(h.ticket());
    const at = { ...HTML, host: `127.0.0.1:${h.port}` };
    for (const name of ["sec-purpose", "purpose", "x-purpose", "x-moz"]) {
      for (const token of ["prefetch", "preview"]) {
        assert.equal((await none("GET", `/open/${t}`, { headers: { ...at, [name]: token } })).status, 400, `${name}: ${token}`);
      }
    }
    assert.equal((await none("HEAD", `/open/${t}`, { headers: at })).status, 405);
    const moved = await none("GET", `/open/${t}`, { headers: { ...HTML, host: `localhost:${h.port}` } });
    assert.equal(moved.status, 307);
    assert.equal(moved.headers.location, `http://127.0.0.1:${h.port}/open/${t}`);
    assert.equal((await none("GET", `/open/${t}`, { headers: at })).status, 200, "still good where it was sent");
    const bare = await none("GET", "/open", { headers: at });
    assert.equal(bare.status, 303);
    assert.equal(bare.headers.location, `http://127.0.0.1:${h.port}/`);
  });

  test("localhost and [::1] page loads are moved to 127.0.0.1; an API call there is simply locked", async () => {
    for (const host of [`localhost:${h.port}`, `[::1]:${h.port}`]) {
      const res = await none("GET", "/", { headers: { ...HTML, host } });
      assert.equal(res.status, 307, host);
      assert.equal(res.headers.location, `http://127.0.0.1:${h.port}/`);
    }
    const api = await none("GET", "/api/jobs", { headers: { host: `localhost:${h.port}` } });
    assert.equal(api.status, 401);
    assert.equal(api.json.locked, true);
  });

  test("a service worker's script at any other address is one that removes itself; /sw.js is the real one", async () => {
    for (const target of ["/b.js", "/api/x.js", "/open/x.js"]) {
      const res = await none("GET", target, { headers: { "service-worker": "script" } });
      assert.equal(res.status, 200, target);
      assert.equal(res.headers["content-type"], "text/javascript; charset=utf-8");
      assert.match(res.text, /unregister\(\)/);
    }
    const real = await none("GET", "/sw.js", { headers: { "service-worker": "script" } });
    assert.equal(real.status, 200);
    assert.equal(real.text, fs.readFileSync(path.join(REPO, "apps", "web", "sw.js"), "utf8"));
  });

  test("the key file: made private, holding the key the server uses", () => {
    const file = path.join(h.root, KEY_FILE);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(keyIdFor(key), h.ctx.localKey.id());
    assert.ok(fs.statSync(file).size < 400);
  });

  test("nothing that lets someone in is in a log line or in the environment", () => {
    assert.ok(secrets.size > 20, `only ${secrets.size} values were collected`);
    const leaked = [];
    for (const line of h.logged) for (const s of secrets) if (line.includes(s)) leaked.push(line.slice(0, 120));
    assert.deepEqual(leaked, []);
    for (const [name, value] of Object.entries(process.env)) {
      for (const s of secrets) assert.ok(!String(value).includes(s), `${name} holds a key value`);
    }
  });
});

describe("the key across a restart", () => {
  test("tickets die with the run, a pass outlives it; a header of the old run does not work", async () => {
    const dataDir = tempDir();
    const port = await freePort();
    let h = await boot({ dataDir, port, env: {} });
    try {
      const used = h.ticket();
      const unused = h.ticket();
      assert.equal((await h.request("GET", `/open/${used}`, { headers: { ...HTML, host: `127.0.0.1:${port}` }, key: false })).status, 200);
      const p = await h.pass();
      const old = headerValueFor(readKeyFile(dataDir), port, nowS(), h.files.runId());
      await h.stop();
      h = await boot({ dataDir, port, env: {} });
      for (const t of [used, unused]) {
        const res = await h.request("GET", `/open/${t}`, { headers: { ...HTML, host: `127.0.0.1:${port}` }, key: false });
        assert.equal(res.status, 401, "made with the old run's secret");
      }
      assert.equal(h.ctx.localKey.made, "read");
      assert.equal((await h.request("GET", "/api/jobs", { headers: p.headers, key: false })).status, 200, "the key was kept, so the pass still works");
      assert.equal((await h.request("GET", "/api/health", { headers: { "x-job-hound-local": old }, key: false })).json.locked, true);
      assert.equal((await h.get("/api/health")).json.trusted, true, "a header for this run works");
    } finally {
      await h.cleanup();
      removeDir(dataDir);
    }
  });

  test("a damaged key file is replaced and a deleted one made again: browsers and phones are let in again from the start", async () => {
    const dataDir = tempDir();
    const port = await freePort();
    let h = await boot({ dataDir, port, env: {} });
    try {
      const p = await h.pass();
      const { cookie } = await pairPhone(h);
      assert.equal((await h.phone("GET", "/api/jobs", { headers: { cookie } })).status, 200, "the phone, before");
      const firstId = h.ctx.localKey.id();
      await h.stop();
      fs.writeFileSync(path.join(dataDir, KEY_FILE), "{ not json");
      h = await boot({ dataDir, port, env: {} });
      assert.equal(h.ctx.localKey.made, "replaced");
      assert.ok(h.logged.some(l => l.startsWith("local-key.json was damaged, so Job Hound made a new key.")), h.logged.join("\n"));
      assert.ok(h.logged.includes("1 paired device(s) must be paired again: Job Hound made a new key for this data folder."), h.logged.join("\n"));
      assert.notEqual(h.ctx.localKey.id(), firstId);
      assert.equal((await h.request("GET", "/api/jobs", { headers: p.headers, key: false })).status, 401, "the old pass is gone");
      assert.equal((await h.phone("GET", "/api/jobs", { headers: { cookie } })).status, 401, "the phone is unpaired");

      // Paired again, then the owner deletes the key file.
      const again = await pairPhone(h, "Phone again");
      assert.equal((await h.phone("GET", "/api/jobs", { headers: { cookie: again.cookie } })).status, 200, "paired again");
      await h.stop();
      fs.rmSync(path.join(dataDir, KEY_FILE));
      h = await boot({ dataDir, port, env: {} });
      assert.equal(h.ctx.localKey.made, "new");
      assert.equal((await h.phone("GET", "/api/jobs", { headers: { cookie: again.cookie } })).status, 401);
    } finally {
      await h.cleanup();
      removeDir(dataDir);
    }
  });

  test("a key file that cannot be read stops the start with a sentence", async () => {
    const dataDir = tempDir();
    try {
      fs.mkdirSync(path.join(dataDir, KEY_FILE));
      await assert.rejects(boot({ dataDir, env: {} }), /Job Hound could not read its key file .*\(EISDIR\)/);
    } finally { removeDir(dataDir); }
  });
});

describe("a flood of bad links", () => {
  test("is one log line a minute", async () => {
    const h = await boot({ env: {} });
    try {
      for (let i = 0; i < 60; i++) {
        await h.request("GET", `/open/1.${Date.now() + 5000}.${randomBytes(16).toString("hex")}.${"0".repeat(64)}`, { headers: { ...HTML, host: `127.0.0.1:${h.port}` }, key: false });
      }
      assert.equal(h.logged.filter(l => l.startsWith("open: ")).length, 1, h.logged.join("\n"));
    } finally { await h.cleanup(); }
  });
});

// npm run open, through the root package.json, as the user runs it.
const NPM_CLI = [process.env.npm_execpath, path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]
  .find(f => typeof f === "string" && /npm-cli\.js$/.test(f) && fs.existsSync(f));

function npmRunOpen(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [NPM_CLI, "run", "--silent", "open", "--", ...args], { cwd: REPO, env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", d => { out += d; });
    child.stderr.setEncoding("utf8").on("data", d => { err += d; });
    child.on("exit", code => resolve({ code, out, err }));
  });
}

describe("npm run open", { skip: !NPM_CLI && "npm's own script (npm-cli.js) was not found beside node" }, () => {
  test("with --print it gives a link that lets a browser in once", async () => {
    const h = await boot({ env: {} });
    try {
      const r = await npmRunOpen(["--print", "--data-dir", h.root], {});
      assert.equal(r.code, 0, r.err);
      const link = r.out.trim().split(/\r?\n/).at(-1);
      assert.match(link, new RegExp(`^http://127\\.0\\.0\\.1:${h.port}/open/1\\.\\d{13}\\.[0-9a-f]{32}\\.[0-9a-f]{64}$`));
      const target = link.slice(`http://127.0.0.1:${h.port}`.length);
      const first = await h.request("GET", target, { headers: { ...HTML, host: `127.0.0.1:${h.port}` }, key: false });
      assert.equal(first.status, 200);
      assert.ok(first.headers["set-cookie"]);
      const second = await h.request("GET", target, { headers: { ...HTML, host: `127.0.0.1:${h.port}` }, key: false });
      assert.equal(second.status, 401);
    } finally { await h.cleanup(); }
  });

  test("with no server on the data folder it says so and exits 1", async () => {
    const dataDir = tempDir();
    try {
      const r = await npmRunOpen(["--print"], { JOB_HOUND_DATA_DIR: dataDir });
      assert.equal(r.code, 1);
      assert.match(r.err, new RegExp(`Job Hound is not running on this data folder \\(${dataDir.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\)\\. Start it with npm start or the Job Hound app\\.`));
      assert.equal(readRunFile(dataDir), null);
    } finally { removeDir(dataDir); }
  });
});
