// http/routes/open.mjs: GET /open and GET /open/<ticket>, the one way a
// browser on this computer is let in. Who is asking comes from the stand-in
// auth (x-who); the ticket book and the key are the real ones.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";

import { boot, tempDir } from "./core-helpers.mjs";
import { createLocalKey } from "../../src/core/local-key.mjs";
import { createTicketBook, openTicketFor } from "../../src/core/runfile.mjs";
import { createOpenRoute, openTarget, OPEN_SCRIPT, prefetching } from "../../src/http/routes/open.mjs";

const SECRET = "4c4b4a494847464544434241403f3e3d3c3b3a393837363534333231302f2e2d";
const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const html = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };
const mac = (expires, nonce) => openTicketFor(SECRET, expires, nonce)?.split(".")[3] ?? null;
const ticket = (lifeMs = 60_000) => openTicketFor(SECRET, Date.now() + lifeMs, randomBytes(16).toString("hex"));

// What the open page hands the browser: the token in data-page, the target in data-to.
const dataOf = (text, name) => text.match(new RegExp(`<main[^>]* ${name}="([^"]*)"`))?.[1];
const continueOf = text => text.match(/<a href="([^"]*)">Continue<\/a>/)?.[1];

describe("GET /open/<ticket>", () => {
  let app, keyDir, localKey, base;
  const as = (who, target, extra = {}) => app.request("GET", target, { headers: { "x-who": who, ...html, host: `127.0.0.1:${app.port}`, ...extra } });

  before(async () => {
    keyDir = tempDir();
    localKey = createLocalKey({ root: keyDir });
    app = await boot({ extra: { localKey, tickets: createTicketBook({ mac }) } });
    base = `http://127.0.0.1:${app.port}`;
  });
  after(async () => {
    await app.close();
    fs.rmSync(keyDir, { recursive: true, force: true });
  });

  test("a good ticket gives this browser its pass: the cookie, and a page that keeps the token and moves on", async () => {
    const t0 = Math.floor(Date.now() / 1000);
    const res = await as("locked", `/open/${ticket()}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(res.headers["cache-control"], "no-store");
    // The cookie, exactly: HttpOnly, Strict, the whole site, thirty days, and
    // no Domain or Secure (it lives on plain http://127.0.0.1 only).
    const cookies = res.headers["set-cookie"];
    assert.equal(cookies.length, 1);
    const m = /^(jh_local_(\d+)_([0-9a-f]{8}))=(1\.(\d+)\.[0-9a-f]{64}); HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/.exec(cookies[0]);
    assert.ok(m, cookies[0]);
    assert.equal(m[1], localKey.cookieName(app.port));
    assert.equal(Number(m[2]), app.port);
    assert.equal(m[3], localKey.id());
    assert.ok(Math.abs(Number(m[5]) - t0) <= 5);
    assert.equal(localKey.cookieOk(`${m[1]}=${m[4]}`, app.port), true);
    // The token rides in the page, which runs one fixed script named by its hash.
    const page = dataOf(res.text, "data-page");
    assert.match(page, new RegExp(`^1\\.${localKey.id()}\\.\\d+\\.[0-9a-f]{64}$`));
    assert.equal(localKey.tokenOk([page], app.port), true);
    assert.equal(dataOf(res.text, "data-to"), `${base}/`);
    assert.equal(continueOf(res.text), `${base}/`);
    const scripts = [...res.text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(x => x[1]);
    assert.deepEqual(scripts, [OPEN_SCRIPT]);
    const hash = createHash("sha256").update(OPEN_SCRIPT, "utf8").digest("base64");
    assert.equal(res.headers["content-security-policy"], `${PAGE_POLICY}; script-src 'sha256-${hash}'`);
    assert.match(res.text, /This browser didn't let Job Hound keep what it needs for this page\. Allow site data for 127\.0\.0\.1 in the browser's settings, then open Job Hound again\./);
  });

  test("a ticket works once: again without the cookie is the link page, with it a 303 to the app; neither sets a cookie", async () => {
    const t = ticket();
    assert.equal((await as("locked", `/open/${t}?to=${encodeURIComponent("/roles?id=7")}`)).status, 200);
    const again = await as("locked", `/open/${t}?to=${encodeURIComponent("/roles?id=7")}`);
    assert.equal(again.status, 401);
    assert.equal(again.headers["set-cookie"], undefined);
    assert.equal(again.headers["cache-control"], "no-store");
    assert.equal(again.headers["content-security-policy"], PAGE_POLICY);
    assert.match(again.text, /<h1>This link has already been used or has run out<\/h1>/);
    assert.match(again.text, /A link that opens Job Hound works once, and only for a short time\./);
    assert.match(again.text, /If this is your Job Hound/);
    assert.match(again.text, /<a href="\/open">Try again<\/a>/);
    assert.ok(!/<script/i.test(again.text));
    const back = await as("cookie-only", `/open/${t}?to=${encodeURIComponent("/roles?id=7")}`);
    assert.equal(back.status, 303);
    assert.equal(back.headers.location, `${base}/roles?id=7`);
    assert.equal(back.headers["set-cookie"], undefined);
    assert.equal(back.headers["cache-control"], "no-store");
  });

  test("an expired, forged, changed or malformed ticket gets the link page", async () => {
    const good = ticket();
    const [v, expires, nonce, sig] = good.split(".");
    for (const bad of [
      openTicketFor(SECRET, Date.now() - 1, randomBytes(16).toString("hex")),
      openTicketFor("00".repeat(32), Date.now() + 60_000, randomBytes(16).toString("hex")),
      [v, Number(expires) + 1, nonce, sig].join("."),
      [v, expires, nonce, sig.replace(/^./, c => (c === "0" ? "1" : "0"))].join("."),
      openTicketFor(SECRET, Date.now() + 700_000, randomBytes(16).toString("hex")),
      "", "x", "1.2.3", good.toUpperCase(), `${good}.`, `${good}/x`, `2${good.slice(1)}`
    ]) {
      const res = await as("locked", `/open/${bad}`);
      assert.equal(res.status, 401, bad);
      assert.match(res.text, /This link has already been used or has run out/);
      assert.equal(res.headers["set-cookie"], undefined);
    }
    // None of those used the good one.
    assert.equal((await as("locked", `/open/${good}`)).status, 200);
  });

  test("a caller that is not on this computer learns nothing and uses nothing", async () => {
    const t = ticket();
    for (const who of ["stranger", "paired"]) {
      const res = await as(who, `/open/${t}`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.json, { ok: false, error: "There is nothing at that address." });
    }
    assert.equal((await as("locked", `/open/${t}`)).status, 200);
  });

  test("only GET: HEAD and the rest are 405 and use nothing", async () => {
    const t = ticket();
    for (const method of ["HEAD", "POST", "PUT", "DELETE", "OPTIONS"]) {
      const res = await app.request(method, `/open/${t}`, { headers: { "x-who": "locked", ...html } });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers["set-cookie"], undefined);
    }
    assert.equal((await as("locked", `/open/${t}`)).status, 200);
  });

  test("a browser's prefetch or preview of the link uses nothing", async () => {
    const t = ticket();
    for (const name of ["sec-purpose", "purpose", "x-purpose", "x-moz"]) {
      for (const value of ["prefetch", "preview", "Prefetch", "PREVIEW", "prefetch;prerender", "prefetch; anonymous-client-ip", "foo, prefetch", "anything preview"]) {
        const res = await as("locked", `/open/${t}`, { [name]: value });
        assert.equal(res.status, 400, `${name}: ${value}`);
        assert.equal(res.headers["set-cookie"], undefined);
      }
    }
    // A token that only holds the word is not it.
    assert.equal(prefetching({ headers: { "sec-purpose": "prefetching" } }), false);
    assert.equal(prefetching({ headers: { purpose: "nopreview" } }), false);
    assert.equal(prefetching({ headers: {} }), false);
    assert.equal((await as("locked", `/open/${t}`)).status, 200);
  });

  test("at any other name for this computer the link is sent to 127.0.0.1 first, unused", async () => {
    const t = ticket();
    for (const host of [`localhost:${app.port}`, `[::1]:${app.port}`, "127.0.0.1", `127.0.0.1:${app.port + 1}`, `127.0.0.1:${app.port}.`, `LOCALHOST:${app.port}`]) {
      const plain = await as("locked", `/open/${t}`, { host });
      assert.equal(plain.status, 307, host);
      assert.equal(plain.headers.location, `${base}/open/${t}`);
      assert.equal(plain.headers["cache-control"], "no-store");
      assert.equal(plain.headers["set-cookie"], undefined);
      const deep = await as("locked", `/open/${t}?to=${encodeURIComponent("/roles?id=7&x=a b")}`, { host });
      assert.equal(deep.status, 307);
      assert.equal(deep.headers.location, `${base}/open/${t}?to=${encodeURIComponent("/roles?id=7&x=a%20b")}`);
    }
    assert.equal((await as("locked", `/open/${t}`)).status, 200);
  });

  test("the bare /open sends a browser on to the app", async () => {
    for (const who of ["locked", "cookie-only", "trusted"]) {
      const res = await as(who, "/open");
      assert.equal(res.status, 303);
      assert.equal(res.headers.location, `${base}/`);
    }
  });

  test("the target never leaves this server, whatever `to` says", async () => {
    const evil = [
      "//evil.example", "https://evil.example", "/\\evil.example", "%2F%2Fevil.example", "/.//evil.example",
      "/a/../..//evil.example", "/%2e//evil.example", "/x/..//evil.example?q=1", "/open/x", "/open", "/internal/x",
      "/internal", "/api/jobs", "/api", "/api/", "/a\u0000b", "/a\nb", "/a\u007fb", `/${"a".repeat(3000)}`,
      "", "relative", "\\\\evil.example", " /x"
    ];
    for (const to of evil) {
      // A good ticket: the page's target and its Continue link.
      const res = await as("locked", `/open/${ticket()}?to=${encodeURIComponent(to)}`);
      assert.equal(res.status, 200, JSON.stringify(to));
      assert.equal(dataOf(res.text, "data-to"), `${base}/`, JSON.stringify(to));
      assert.equal(continueOf(res.text), `${base}/`);
      // A used one with the cookie: the 303.
      const used = await as("cookie-only", `/open/${"1".repeat(1)}.${Date.now() + 1000}.${"0".repeat(32)}.${"0".repeat(64)}?to=${encodeURIComponent(to)}`);
      assert.equal(used.status, 303);
      assert.equal(used.headers.location, `${base}/`, JSON.stringify(to));
    }
    // The same `to` sent twice is not trusted either.
    const twice = await as("locked", `/open/${ticket()}?to=%2Froles&to=%2Fother`);
    assert.equal(dataOf(twice.text, "data-to"), `${base}/`);
    // A good one is kept, query and all, and its quotes cannot break the attribute.
    const kept = await as("locked", `/open/${ticket()}?to=${encodeURIComponent("/roles/7?tab=notes&q=\"x\"")}`);
    assert.equal(dataOf(kept.text, "data-to"), `${base}/roles/7?tab=notes&amp;q=%22x%22`);
    assert.equal(continueOf(kept.text), `${base}/roles/7?tab=notes&amp;q=%22x%22`);
    assert.equal(openTarget("/roles/7?tab=notes", 4321), "http://127.0.0.1:4321/roles/7?tab=notes");
    assert.equal(openTarget("/a/b/../c", 4321), "http://127.0.0.1:4321/a/c");
    for (const to of evil) assert.equal(openTarget(to, 4321), "http://127.0.0.1:4321/", JSON.stringify(to));
    assert.equal(openTarget(undefined, 4321), "http://127.0.0.1:4321/");
    assert.equal(openTarget(null, 4321), "http://127.0.0.1:4321/");
  });

  test("a flood of bad tickets writes one log line, which names no ticket", async () => {
    // An app of its own, so that no refusal from another test has used up the minute.
    const own = await boot({ extra: { localKey, tickets: createTicketBook({ mac }) } });
    try {
      const go = target => own.request("GET", target, { headers: { "x-who": "locked", ...html, host: `127.0.0.1:${own.port}` } });
      const before = own.logged.length;
      const used = ticket();
      assert.equal((await go(`/open/${used}`)).status, 200);
      for (let i = 0; i < 40; i++) await go(`/open/1.${Date.now() + 1000}.${randomBytes(16).toString("hex")}.${"0".repeat(64)}`);
      await go(`/open/${used}`);
      const lines = own.logged.slice(before);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0], /^open: /);
      assert.ok(!/[0-9a-f]{32}/.test(lines[0]), lines[0]);
      assert.ok(!lines[0].includes(used));
    } finally { await own.close(); }
  });
});

describe("the open route on its own", () => {
  // A request and an answer small enough to call the route directly.
  function exchange({ url = "/open/x", host = "127.0.0.1:4321", local = true, pageOk = false, headers = {} } = {}) {
    const req = { method: "GET", url, headers: { host, ...headers }, socket: { localPort: 4321 }, complete: true };
    const res = {
      status: 0, headers: {}, body: "", headersSent: false,
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      writeHead(status, headers = {}) { this.status = status; for (const [k, v] of Object.entries(headers)) this.setHeader(k, v); this.headersSent = true; return this; },
      end(body) { if (body) this.body += String(body); }
    };
    return { req, res, url: new URL(`http://localhost${url}`), verdict: { local, pageOk, trusted: false, device: null, originOk: true } };
  }

  test("refusals are logged at most once a minute, counted by reason", async () => {
    const logged = [];
    let now = Date.parse("2026-12-18T09:00:00Z");
    const book = { redeem: text => ({ ok: false, why: text.endsWith("0") ? "used" : "bad" }) };
    const route = createOpenRoute({ log: l => logged.push(l), tickets: book, localKey: {} }, { clock: () => now });
    const t = n => `/open/1.${now + 1000}.${"a".repeat(32)}.${"b".repeat(63)}${n}`;
    const run = async u => { const x = exchange({ url: u }); await route(x.req, x.res, x.url, x.verdict); return x.res; };
    assert.equal((await run(t(0))).status, 401);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /used/);
    for (let i = 0; i < 5; i++) await run(t(1));
    await run(t(0));
    await run("/open/rubbish");
    assert.equal(logged.length, 1, "nothing more within the minute");
    now += 60_000;
    await run(t(1));
    assert.equal(logged.length, 2);
    // Since the last line: seven bad (five, the rubbish, and this one) and one used.
    assert.match(logged[1], /bad 7/);
    assert.match(logged[1], /used 1/);
    for (const line of logged) assert.ok(!line.includes("aaaa") && !line.includes("bbbb"), line);
  });

  test("anything that goes wrong inside is the link page with a 500, and one log line without the address", async () => {
    const logged = [];
    const book = { redeem() { throw new Error("the book fell over"); } };
    const route = createOpenRoute({ log: l => logged.push(l), tickets: book, localKey: {} });
    const secret = `1.${Date.now() + 1000}.${"c".repeat(32)}.${"d".repeat(64)}`;
    const x = exchange({ url: `/open/${secret}` });
    await route(x.req, x.res, x.url, x.verdict);
    assert.equal(x.res.status, 500);
    assert.match(x.res.body, /This link has already been used or has run out/);
    assert.equal(logged.length, 1);
    assert.ok(!logged[0].includes(secret) && !logged[0].includes("cccc") && !logged[0].includes("/open/1"), logged[0]);
    // A key that cannot make a pass fails the same way.
    const broken = createOpenRoute({ log: l => logged.push(l), tickets: { redeem: () => ({ ok: true }) }, localKey: { passFor() { throw new Error("no"); } } });
    const y = exchange({ url: `/open/${secret}` });
    await broken(y.req, y.res, y.url, y.verdict);
    assert.equal(y.res.status, 500);
    assert.equal(y.res.headers["set-cookie"], undefined);
  });

  test("the page's script keeps at most four tokens, newest first, one per key, and stops if storage is refused", () => {
    function runScript(stored, token, { throws = false } = {}) {
      const store = new Map(stored === null ? [] : [["jh-page", stored]]);
      const shown = { hidden: true };
      const moved = [];
      const sandbox = {
        document: {
          querySelector: sel => (sel === "main" ? { getAttribute: name => ({ "data-page": token, "data-to": "http://127.0.0.1:4321/x" })[name] } : null),
          getElementById: () => shown
        },
        localStorage: {
          getItem: k => { if (throws) throw new Error("denied"); return store.has(k) ? store.get(k) : null; },
          setItem: (k, v) => { if (throws) throw new Error("denied"); store.set(k, String(v)); }
        },
        location: { replace: u => moved.push(u) }
      };
      vm.runInNewContext(OPEN_SCRIPT, sandbox);
      return { value: store.get("jh-page"), moved, shown: !shown.hidden };
    }
    const tok = (id, born) => `1.${id}.${born}.${"e".repeat(64)}`;
    const fresh = runScript(null, tok("aaaaaaaa", 9));
    assert.equal(fresh.value, tok("aaaaaaaa", 9));
    assert.deepEqual(fresh.moved, ["http://127.0.0.1:4321/x"]);
    const list = [tok("bbbbbbbb", 1), tok("aaaaaaaa", 2), tok("cccccccc", 3), tok("dddddddd", 4), tok("ffffffff", 5)].join(" ");
    const next = runScript(list, tok("aaaaaaaa", 9));
    assert.equal(next.value, [tok("aaaaaaaa", 9), tok("bbbbbbbb", 1), tok("cccccccc", 3), tok("dddddddd", 4)].join(" "));
    const refused = runScript(null, tok("aaaaaaaa", 9), { throws: true });
    assert.deepEqual(refused.moved, [], "it does not move on without the token");
    assert.equal(refused.shown, true, "it says what to do instead");
  });
});
