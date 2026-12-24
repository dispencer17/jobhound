// Who counts as trusted, who counts as paired, and which pages may act.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAuth, hashToken, viaHttps, clearSessionCookie, SESSION_COOKIE, DEVICE_IDLE_MS } from "../../src/http/auth.mjs";
import { createLocalKey, cookieValueFor, pageTokenFor } from "../../src/core/local-key.mjs";
import { setup, fakeReq, phoneReq, pairDevice, TAILNET, RUN } from "./auth-helpers.mjs";

const LOOPBACK_SOCKETS = ["127.0.0.1", "127.0.0.5", "::1", "::ffff:127.0.0.1"];
const REMOTE_SOCKETS = ["100.90.80.70", "192.168.1.20", "::ffff:192.168.1.20", "fd7a:115c:a1e0::1", "8.8.8.8", "", null];   // null: a socket that is already gone
const LOOPBACK_HOSTS = ["localhost", "localhost:8787", "LOCALHOST:8787", "127.0.0.1", "127.0.0.1:8787", "[::1]", "[::1]:8787"];
const OTHER_HOSTS = [
  "evil.example", "evil.example:8787", "my-pc.tail1234.ts.net", `${TAILNET}:8787`, "192.168.1.5:8787",
  "localhost.evil.example", "127.0.0.1.evil.example:8787", "evil.example:localhost", "localhost@evil.example",
  "127.0.0.2:8787", "", null
];

describe("classify: the trust matrix", () => {
  test("socket × Host × phone cookie: local only for a loopback socket with a loopback Host; a device only for a live cookie from another address; no one is trusted without proof", t => {
    const h = setup();
    t.after(h.close);
    const live = pairDevice(h, "Live phone");
    const gone = pairDevice(h, "Revoked phone");
    assert.equal(h.auth.revokeDevice(gone.device.id), true);

    const cookies = [
      { label: "no cookie", cookie: undefined, device: null },
      { label: "live cookie", cookie: live.cookie, device: { id: live.device.id, name: "Live phone" } },
      { label: "revoked cookie", cookie: gone.cookie, device: null }
    ];
    let cases = 0;
    for (const socket of [...LOOPBACK_SOCKETS, ...REMOTE_SOCKETS]) {
      for (const host of [...LOOPBACK_HOSTS, ...OTHER_HOSTS]) {
        for (const c of cookies) {
          const who = h.auth.classify(fakeReq({ socket, host, cookie: c.cookie }));
          const local = LOOPBACK_SOCKETS.includes(socket) && LOOPBACK_HOSTS.includes(host);
          const label = `socket ${socket} · Host ${host} · ${c.label}`;
          assert.equal(who.local, local, `local — ${label}`);
          // Another account on this computer passes the same tests: being on
          // this computer is not enough any more.
          assert.equal(who.trusted, false, `trusted — ${label}`);
          assert.equal(who.pageOk, false, `pageOk — ${label}`);
          // A connection from this computer is never a paired phone, whatever
          // Host it names: the caller writes Host, not the address it came from.
          assert.deepEqual(who.device, LOOPBACK_SOCKETS.includes(socket) ? null : c.device, `device — ${label}`);
          assert.equal(who.originOk, true, `no Origin header is fine — ${label}`);
          cases++;
        }
      }
    }
    assert.equal(cases, 11 * 19 * 3);
  });

  test("socket × Host with a valid program header: the computer exactly when local; from anywhere else the header counts for nothing", t => {
    const h = setup();
    t.after(h.close);
    for (const socket of [...LOOPBACK_SOCKETS, ...REMOTE_SOCKETS]) {
      for (const host of [...LOOPBACK_HOSTS, ...OTHER_HOSTS]) {
        const who = h.auth.classify(fakeReq({ socket, host, headers: { "x-job-hound-local": h.header(8787) } }));
        const local = LOOPBACK_SOCKETS.includes(socket) && LOOPBACK_HOSTS.includes(host);
        assert.equal(who.trusted, local, `socket ${socket} · Host ${host}`);
        assert.equal(who.pageOk, local, `socket ${socket} · Host ${host}`);
      }
    }
  });

  test("the key dimension, for a caller on this computer: what each proof makes it", t => {
    const h = setup();
    t.after(h.close);
    const other = setup();
    t.after(other.close);
    const pass = h.pass(8787);
    const passOtherPort = h.pass(8788);
    const passOtherKey = other.pass(8787);
    const phone = pairDevice(h, "Pixel");
    const name = h.localKey.cookieName(8787);
    const old = Math.floor(Date.now() / 1000) - 30 * 86_400 - 5;
    const expired = { cookie: `${name}=${cookieValueFor(h.keyBytes, 8787, old)}`, page: pageTokenFor(h.keyBytes, 8787, old) };
    const LOCKED = { local: true, trusted: false, pageOk: false, device: null, originOk: true, proof: null };
    const COOKIE_ONLY = { ...LOCKED, pageOk: true };
    // A program's header and a browser's pass both make it the computer; the
    // verdict says which, because only a pass runs out while Job Hound runs.
    const PROGRAM = { ...LOCKED, trusted: true, pageOk: true, proof: "header" };
    const COMPUTER = { ...LOCKED, trusted: true, pageOk: true, proof: "pass" };
    const page = token => ({ "x-job-hound-page": token });
    const cases = [
      ["nothing", {}, LOCKED],
      ["a program header", { headers: { "x-job-hound-local": h.header(8787) } }, PROGRAM],
      ["a program header and a pass", { cookie: pass.cookie, headers: { "x-job-hound-local": h.header(8787), ...page(pass.page) } }, PROGRAM],
      ["a program header that does not hold, and a pass", { cookie: pass.cookie, headers: { "x-job-hound-local": h.header(8788), ...page(pass.page) } }, COMPUTER],
      ["a cookie only", { cookie: pass.cookie }, COOKIE_ONLY],
      ["a page token only", { headers: page(pass.page) }, LOCKED],
      ["a pass (cookie and page token)", { cookie: pass.cookie, headers: page(pass.page) }, COMPUTER],
      ["a pass whose halves were born at different times", { cookie: pass.cookie, headers: page(h.pass(8787).page) }, COMPUTER],
      ["a pass made for another port", { cookie: `${name}=${passOtherPort.cookie.split("=")[1]}`, headers: page(passOtherPort.page) }, LOCKED],
      ["the other port's own cookie name", { cookie: passOtherPort.cookie, headers: page(passOtherPort.page) }, LOCKED],
      ["a pass from another key", { cookie: passOtherKey.cookie, headers: page(passOtherKey.page) }, LOCKED],
      ["another key's values under this key's cookie name", { cookie: `${name}=${passOtherKey.cookie.split("=")[1]}`, headers: page(passOtherKey.page) }, LOCKED],
      ["an expired pass", { cookie: expired.cookie, headers: page(expired.page) }, LOCKED],
      ["an expired cookie with a good page token", { cookie: expired.cookie, headers: page(pass.page) }, LOCKED],
      ["a good cookie with an expired page token", { cookie: pass.cookie, headers: page(expired.page) }, COOKIE_ONLY],
      ["a paired phone's session cookie", { cookie: phone.cookie }, LOCKED],
      ["a header for another port", { headers: { "x-job-hound-local": h.header(8788) } }, LOCKED],
      ["a header for another run", { headers: { "x-job-hound-local": h.header(8787, RUN.replace(/^./, c => (c === "0" ? "1" : "0"))) } }, LOCKED],
      ["a header from another key", { headers: { "x-job-hound-local": other.header(8787) } }, LOCKED]
    ];
    for (const [label, opts, expected] of cases) {
      assert.deepEqual(h.auth.classify(fakeReq({ host: "127.0.0.1:8787", ...opts })), expected, label);
    }
    // The same phone cookie from the phone itself: the device, as before.
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: phone.cookie })),
      { local: false, trusted: false, pageOk: false, device: { id: phone.device.id, name: "Pixel" }, originOk: true, proof: null });
    // A pass or header passed on by a proxy, or sent to a foreign Host, counts for nothing.
    for (const extra of [{ headers: { "x-forwarded-for": "203.0.113.9", "x-job-hound-local": h.header(8787) } }, { host: "rebind.example:8787", cookie: pass.cookie, headers: page(pass.page) }]) {
      const who = h.auth.classify(fakeReq({ host: "127.0.0.1:8787", ...extra, headers: { ...extra.headers } }));
      assert.equal(who.trusted, false, JSON.stringify(extra));
      assert.equal(who.local, false);
      assert.equal(who.pageOk, false);
    }
  });

  test("the port is the one the request arrived on, never the one the Host header names", t => {
    const h = setup();
    t.after(h.close);
    const pass = h.pass(8787);
    const headers = { "x-job-hound-page": pass.page };
    assert.equal(h.auth.classify(fakeReq({ host: "127.0.0.1:8787", localPort: 8787, cookie: pass.cookie, headers })).trusted, true);
    assert.equal(h.auth.classify(fakeReq({ host: "127.0.0.1:8787", localPort: 9000, cookie: pass.cookie, headers })).trusted, false);
    assert.equal(h.auth.classify(fakeReq({ host: "127.0.0.1:9000", localPort: 8787, cookie: pass.cookie, headers })).trusted, true);
    assert.equal(h.auth.classify(fakeReq({ host: "127.0.0.1:8787", localPort: 9000, headers: { "x-job-hound-local": h.header(8787) } })).trusted, false);
  });

  test("the program header: exactly one, and a server without a run id takes none", t => {
    const h = setup();
    t.after(h.close);
    const value = h.header(8787);
    const twice = fakeReq({ host: "127.0.0.1:8787" });
    twice.headers["x-job-hound-local"] = `${value}, ${value}`;
    twice.headersDistinct["x-job-hound-local"] = [value, value];
    assert.equal(h.auth.classify(twice).trusted, false, "two headers");
    const none = setup({ runId: null });
    t.after(none.close);
    assert.equal(none.auth.classify(fakeReq({ host: "127.0.0.1:8787", headers: { "x-job-hound-local": none.header(8787, RUN) } })).trusted, false);
  });

  test("page tokens: from one X-Job-Hound-Page header, the first four only; on GET /api/events from the one `page` value", t => {
    const h = setup();
    t.after(h.close);
    const other = setup();
    t.after(other.close);
    const pass = h.pass(8787);
    const junk = other.pass(8787).page;
    const at = (url, opts = {}) => h.auth.classify(fakeReq({ host: "127.0.0.1:8787", cookie: pass.cookie, url, ...opts })).trusted;
    assert.equal(at("/api/jobs", { headers: { "x-job-hound-page": `${junk} ${junk} ${junk} ${pass.page}` } }), true, "fourth of four");
    assert.equal(at("/api/jobs", { headers: { "x-job-hound-page": `${junk} ${junk} ${junk} ${junk} ${pass.page}` } }), false, "fifth of five is not read");
    const two = fakeReq({ host: "127.0.0.1:8787", cookie: pass.cookie, url: "/api/jobs" });
    two.headersDistinct["x-job-hound-page"] = [pass.page, pass.page];
    assert.equal(h.auth.classify(two).trusted, false, "two page headers: none is read");
    const q = encodeURIComponent(pass.page);
    assert.equal(at(`/api/events?page=${q}`), true);
    assert.equal(at(`/api/events?page=${encodeURIComponent(`${junk} ${pass.page}`)}`), true);
    assert.equal(at(`/api/events?page=${q}&page=${q}`), false, "two page values");
    assert.equal(at(`/api/events?page=${q}`, { method: "HEAD" }), false, "GET only");
    for (const url of [`/api/jobs?page=${q}`, `/api/events/x?page=${q}`, `/?page=${q}`, `/api/health?page=${q}`]) {
      assert.equal(at(url), false, `the page value counts only on /api/events: ${url}`);
    }
    // With a header present the query is not read.
    assert.equal(at(`/api/events?page=${q}`, { headers: { "x-job-hound-page": junk } }), false);
  });

  test("DNS rebinding: a request from this machine whose Host names another site is not trusted", t => {
    const h = setup();
    t.after(h.close);
    // The hostile page's own name resolves to 127.0.0.1, so the browser sees
    // one site and the Origin check passes. Host is what gives it away.
    const who = h.auth.classify(fakeReq({ socket: "127.0.0.1", host: "evil.example:8787", origin: "http://evil.example:8787" }));
    assert.deepEqual(who, { local: false, trusted: false, pageOk: false, device: null, originOk: true, proof: null });
  });

  test("a rebinding page gets no device either: the cookie it would need belongs to another host name", t => {
    const h = setup();
    t.after(h.close);
    pairDevice(h);
    const who = h.auth.classify(fakeReq({ socket: "127.0.0.1", host: "evil.example:8787", cookie: "jh_session=" + "0".repeat(64) }));
    assert.equal(who.trusted, false);
    assert.equal(who.device, null);
  });

  test("a phone's cookie from this machine is nobody's, whatever Host or forwarded headers come with it (a proxy here, such as tailscale serve, looks the same)", t => {
    const h = setup();
    t.after(h.close);
    const phone = pairDevice(h, "Pixel");
    for (const socket of LOOPBACK_SOCKETS) {
      for (const extra of [
        { host: "my-pc.tail1234.ts.net", proto: "https", headers: { "x-forwarded-for": "100.90.80.70" } },
        { host: "127.0.0.1:8787", headers: { "x-forwarded-for": "100.64.0.9" } },
        { host: "127.0.0.1:8787", headers: { "x-real-ip": "1.2.3.4" } },
        { host: "127.0.0.1:8787", headers: { forwarded: "for=192.0.2.4" } },
        { host: "127.0.0.1:8787", headers: { "x-forwarded-host": "evil.example" } },
        { host: "evil.example:18777" }, { host: "127.0.0.1.:18777" }, { host: `${TAILNET}:8787` }, { host: "127.0.0.1:8787" }
      ]) {
        const who = h.auth.classify(fakeReq({ socket, cookie: phone.cookie, ...extra }));
        assert.equal(who.trusted, false, `${socket} ${JSON.stringify(extra)}`);
        assert.equal(who.device, null, `${socket} ${JSON.stringify(extra)}`);
      }
    }
    // The same cookie from the phone's own address is the phone.
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: phone.cookie })).device, { id: phone.device.id, name: "Pixel" });
  });

  test("a local reverse proxy that rewrites Host to 127.0.0.1 does not make outside traffic trusted, whatever proof it passes on", t => {
    const h = setup();
    t.after(h.close);
    const pass = h.pass(8787);
    for (const name of ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded"]) {
      for (const proof of [{ "x-job-hound-local": h.header(8787) }, { cookie: pass.cookie, "x-job-hound-page": pass.page }]) {
        const who = h.auth.classify(fakeReq({ socket: "127.0.0.1", host: "127.0.0.1:8787", headers: { [name]: "203.0.113.9", ...proof } }));
        assert.equal(who.trusted, false, `${name} present → passed on by a proxy`);
        assert.equal(who.local, false, name);
        assert.equal(who.pageOk, false, name);
      }
    }
    assert.equal(h.auth.classify(fakeReq({ socket: "127.0.0.1", host: "127.0.0.1:8787", headers: { "x-job-hound-local": h.header(8787) } })).trusted, true);
  });

  test("a request with no socket or no headers is simply nobody", t => {
    const h = setup();
    t.after(h.close);
    const nobody = { local: false, trusted: false, pageOk: false, device: null, originOk: true, proof: null };
    assert.deepEqual(h.auth.classify({ headers: {} }), nobody);
    assert.deepEqual(h.auth.classify({ socket: { remoteAddress: "127.0.0.1" } }), nobody);
    assert.deepEqual(h.auth.classify(undefined), nobody);
  });
});

describe("classify: Origin rules", () => {
  const ok = (h, opts) => h.auth.classify(fakeReq(opts)).originOk;

  test("no Origin header → allowed (curl, scripts, plain page loads)", t => {
    const h = setup();
    t.after(h.close);
    assert.equal(ok(h, { host: "localhost:8787" }), true);
    assert.equal(ok(h, { socket: "100.90.80.70", host: `${TAILNET}:8787` }), true);
  });

  test("the page's own address → allowed", t => {
    const h = setup();
    t.after(h.close);
    assert.equal(ok(h, { host: "localhost:8787", origin: "http://localhost:8787" }), true);
    assert.equal(ok(h, { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" }), true);
    assert.equal(ok(h, { host: "[::1]:8787", origin: "http://[::1]:8787" }), true);
    assert.equal(ok(h, { socket: "100.90.80.70", host: `${TAILNET}:8787`, origin: `http://${TAILNET}:8787` }), true);
    assert.equal(ok(h, { host: "LocalHost:8787", origin: "HTTP://LOCALHOST:8787" }), true, "names and schemes are not case-sensitive");
  });

  test("the usual port may be written or left out on either side", t => {
    const h = setup();
    t.after(h.close);
    assert.equal(ok(h, { host: "my-pc.lan", origin: "http://my-pc.lan" }), true);
    assert.equal(ok(h, { host: "my-pc.lan:80", origin: "http://my-pc.lan" }), true);
    assert.equal(ok(h, { host: "my-pc.lan", origin: "http://my-pc.lan:80" }), true);
    assert.equal(ok(h, { host: "my-pc.lan", origin: "http://my-pc.lan:8787" }), false);
  });

  test("another site calling this server → refused, even from this machine", t => {
    const h = setup();
    t.after(h.close);
    for (const origin of ["https://evil.example", "http://evil.example:8787", "https://job-tracker.example.net", "http://localhost.evil.example:8787"]) {
      const who = h.auth.classify(fakeReq({ socket: "127.0.0.1", host: "localhost:8787", origin, headers: { "x-job-hound-local": h.header(8787) } }));
      assert.equal(who.originOk, false, origin);
      assert.equal(who.trusted, true, "the caller is still the computer; the server refuses on originOk");
    }
  });

  test("a different port or a different local name is a different site", t => {
    const h = setup();
    t.after(h.close);
    assert.equal(ok(h, { host: "localhost:8787", origin: "http://localhost:3000" }), false);
    assert.equal(ok(h, { host: "localhost:8787", origin: "http://localhost" }), false);
    assert.equal(ok(h, { host: "localhost:8787", origin: "http://127.0.0.1:8787" }), false);
    assert.equal(ok(h, { host: "127.0.0.1:8787", origin: "http://localhost:8787" }), false);
  });

  test("\"null\" origin (a local file, a sandboxed frame) → refused", t => {
    const h = setup();
    t.after(h.close);
    assert.equal(ok(h, { host: "localhost:8787", origin: "null" }), false);
  });

  test("anything that is not exactly scheme://host[:port] → refused", t => {
    const h = setup();
    t.after(h.close);
    for (const origin of [
      "", " ", "localhost:8787", "//localhost:8787", "file://", "file:///C:/page.html", "chrome-extension://abcdef",
      "ftp://localhost:8787", "http://localhost:8787/", "http://localhost:8787/path", "http://user@localhost:8787",
      "http://localhost:8787?x=1", "http://localhost:8787#x", "http://localhost:8787, http://localhost:8787",
      "http://", "http://[::1"
    ]) {
      assert.equal(ok(h, { host: "localhost:8787", origin }), false, JSON.stringify(origin));
    }
    assert.equal(h.auth.classify(fakeReq({ host: "localhost:8787", headers: { origin: ["http://localhost:8787", "http://evil.example"] } })).originOk, false);
  });

  test("no Host header → an Origin can never match", t => {
    const h = setup();
    t.after(h.close);
    assert.equal(ok(h, { host: null, origin: "http://localhost:8787" }), false);
    assert.equal(ok(h, { host: "", origin: "http://localhost:8787" }), false);
  });

  test("an https page is ours only behind a proxy that says the request came over HTTPS", t => {
    const h = setup();
    t.after(h.close);
    const host = "my-pc.tail1234.ts.net";
    assert.equal(ok(h, { host, origin: `https://${host}` }), false, "no X-Forwarded-Proto: this server only speaks http");
    assert.equal(ok(h, { host, origin: `https://${host}`, proto: "https" }), true);
    assert.equal(ok(h, { host, origin: `https://${host}`, proto: "HTTPS" }), true);
    assert.equal(ok(h, { host, origin: `https://${host}`, proto: "https, http" }), true, "first entry is the browser's side");
    assert.equal(ok(h, { host, origin: `https://${host}`, proto: "http" }), false);
    assert.equal(ok(h, { host: `${host}:443`, origin: `https://${host}`, proto: "https" }), true);
    assert.equal(ok(h, { host: `${host}:8443`, origin: `https://${host}:8443`, proto: "https" }), true);
    assert.equal(ok(h, { host, origin: `https://${host}:8443`, proto: "https" }), false);
    assert.equal(ok(h, { host, origin: "https://evil.example", proto: "https" }), false);
    assert.equal(ok(h, { host, origin: `http://${host}`, proto: "https" }), false, "an http page is not the https site");
  });
});

describe("classify: the session cookie", () => {
  test("the cookie is found among others, and only an exact 64-hex value is even looked up", t => {
    const h = setup();
    t.after(h.close);
    const phone = pairDevice(h, "Pixel");
    let lookups = 0;
    const find = h.store.findDeviceByHash;
    h.store.findDeviceByHash = hash => { lookups++; return find(hash); };

    assert.deepEqual(h.auth.classify(phoneReq({ cookie: `theme=dark; ${phone.cookie}; other=1` })).device, { id: phone.device.id, name: "Pixel" });
    assert.equal(lookups, 1);

    for (const cookie of [
      "jh_session=", "jh_session=abc", `jh_session=${phone.token.toUpperCase()}`, `jh_session=${phone.token}0`,
      `jh_session=${phone.token.slice(1)}`, `JH_SESSION=${phone.token}`, `jh_session =%zz`, "other=1", ""
    ]) {
      assert.equal(h.auth.classify(phoneReq({ cookie })).device, null, cookie);
    }
    assert.equal(lookups, 1, "malformed values never reach the database");

    assert.equal(h.auth.classify(phoneReq({ cookie: `jh_session=${"a".repeat(64)}` })).device, null, "well-formed but unknown");
    assert.equal(lookups, 2);
  });

  test("only the SHA-256 of the cookie is stored, never the cookie", t => {
    const h = setup();
    t.after(h.close);
    const phone = pairDevice(h);
    const rows = h.db.prepare("SELECT * FROM devices").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].token_hash, createHash("sha256").update(phone.token).digest("hex"));
    assert.equal(rows[0].token_hash, hashToken(phone.token));
    assert.ok(!JSON.stringify(rows).includes(phone.token));
    assert.ok(!JSON.stringify(h.auth.listDevices()).includes(rows[0].token_hash));
    assert.ok(!JSON.stringify(phone.device).includes(rows[0].token_hash));
  });

  test("revoking takes effect on the very next request", t => {
    const h = setup();
    t.after(h.close);
    const a = pairDevice(h, "A");
    const b = pairDevice(h, "B");
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: a.cookie })).device, { id: a.device.id, name: "A" });

    assert.equal(h.auth.revokeDevice(a.device.id), true);
    assert.equal(h.auth.classify(phoneReq({ cookie: a.cookie })).device, null);
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: b.cookie })).device, { id: b.device.id, name: "B" }, "the other phone is untouched");
    assert.deepEqual(h.auth.listDevices().map(d => d.name), ["B"]);

    assert.equal(h.auth.revokeDevice(a.device.id), false, "already revoked");
    assert.equal(h.auth.revokeDevice("no-such-device"), false);
    assert.equal(h.auth.revokeDevice(""), false);
    assert.equal(h.auth.revokeDevice(undefined), false);
    assert.equal(h.auth.revokeDevice({ id: b.device.id }), false);
    assert.equal(h.auth.listDevices().length, 1);
  });

  test("a revoked device is refused even if the store were to hand it back", t => {
    const h = setup();
    t.after(h.close);
    const phone = pairDevice(h);
    h.store.findDeviceByHash = () => ({ id: phone.device.id, name: "x", revoked: true });
    assert.equal(h.auth.classify(phoneReq({ cookie: phone.cookie })).device, null);
  });

  test("last seen is recorded at most once a minute per device", t => {
    const h = setup();
    t.after(h.close);
    const a = pairDevice(h, "A");
    const b = pairDevice(h, "B");
    const touches = [];
    const touch = h.store.touchDevice;
    h.store.touchDevice = id => { touches.push(id); return touch(id); };

    for (let i = 0; i < 20; i++) h.auth.classify(phoneReq({ cookie: a.cookie }));
    assert.deepEqual(touches, [a.device.id]);
    assert.equal(h.auth.listDevices()[0].last_seen_at, "2026-12-08T10:00:00.000Z");

    h.clock.ms += 59_999;
    h.auth.classify(phoneReq({ cookie: a.cookie }));
    assert.equal(touches.length, 1, "59.999 s later: still inside the minute");

    h.auth.classify(phoneReq({ cookie: b.cookie }));
    assert.deepEqual(touches, [a.device.id, b.device.id], "each device has its own minute");

    h.clock.ms += 1;
    h.auth.classify(phoneReq({ cookie: a.cookie }));
    assert.deepEqual(touches, [a.device.id, b.device.id, a.device.id]);
    assert.equal(h.auth.listDevices()[0].last_seen_at, "2026-12-08T10:01:00.000Z");

    h.clock.ms -= 5 * 60_000;       // the computer's clock was set back
    h.auth.classify(phoneReq({ cookie: a.cookie }));
    assert.equal(touches.length, 4, "a clock that went backwards does not freeze last seen");
  });

  test("a device not seen for a year counts as removed: its cookie stops working and it leaves the list", t => {
    const h = setup();
    t.after(h.close);
    const DAY = 24 * 60 * 60 * 1000;
    assert.equal(DEVICE_IDLE_MS, 365 * DAY);
    const used = pairDevice(h, "Used");
    const idle = pairDevice(h, "Never used");      // paired at T0 and never seen since
    // 364 days on, the first phone is used again; the other still is not.
    h.clock.ms += 364 * DAY;
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: used.cookie })).device, { id: used.device.id, name: "Used" });
    // Exactly a year after pairing the idle one still works: the year is the limit, not part of it.
    h.clock.ms += DAY;
    assert.deepEqual(h.auth.listDevices().map(d => d.name), ["Used", "Never used"]);
    h.clock.ms += 1;
    assert.equal(h.auth.classify(phoneReq({ cookie: idle.cookie })).device, null, "a year and a moment after it was last seen");
    assert.deepEqual(h.auth.listDevices().map(d => d.name), ["Used"]);
    // The used one counts its year from when it was last seen (day 364), not
    // from when it was paired, so it still works now; and this use starts its year again.
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: used.cookie })).device, { id: used.device.id, name: "Used" });
    h.clock.ms += 365 * DAY + 1;
    assert.equal(h.auth.classify(phoneReq({ cookie: used.cookie })).device, null);
    assert.deepEqual(h.auth.listDevices(), []);
  });

  test("a database that cannot answer means nobody is recognised, and classify does not throw", t => {
    const h = setup();
    t.after(h.close);
    const phone = pairDevice(h);
    h.store.findDeviceByHash = () => { throw new Error("database is locked"); };
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: phone.cookie })), { local: false, trusted: false, pageOk: false, device: null, originOk: true, proof: null });
    assert.ok(h.logged.some(line => /database is locked/.test(line)));
  });

  test("failing to record last seen does not sign the phone out", t => {
    const h = setup();
    t.after(h.close);
    const phone = pairDevice(h, "Pixel");
    h.store.touchDevice = () => { throw new Error("disk full"); };
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: phone.cookie })).device, { id: phone.device.id, name: "Pixel" });
  });
});

describe("isPublic: what works without pairing", () => {
  test("exactly the pairing page, the claim, and health", t => {
    const h = setup();
    t.after(h.close);
    for (const [method, path] of [["GET", "/pair"], ["GET", "/pair.html"], ["POST", "/api/pair/claim"], ["GET", "/api/health"], ["get", "/pair"]]) {
      assert.equal(h.auth.isPublic(method, path), true, `${method} ${path}`);
    }
  });

  test("nothing else", t => {
    const h = setup();
    t.after(h.close);
    for (const [method, path] of [
      ["GET", "/"], ["GET", "/index.html"], ["GET", "/js/app.js"], ["GET", "/favicon.ico"], ["GET", "/manifest.webmanifest"],
      ["POST", "/pair"], ["PUT", "/pair"], ["HEAD", "/pair"], ["OPTIONS", "/api/pair/claim"],
      ["GET", "/pair/"], ["GET", "/pair/x"], ["GET", "/Pair"], ["GET", "/pairing"], ["GET", "/pair.html/"], ["GET", "//pair"],
      ["GET", "/api/pair/claim"], ["PUT", "/api/pair/claim"], ["POST", "/api/pair/claim/"], ["POST", "/api/pair/start"],
      ["POST", "/api/health"], ["GET", "/api/health/"], ["GET", "/api/health/full"],
      ["GET", "/api/jobs"], ["GET", "/api/settings"], ["GET", "/api/events"], ["GET", "/api/devices"], ["GET", "/api/remote"],
      ["DELETE", "/api/devices/x"], ["POST", "/internal/tasks/x/tool"], ["GET", "/api/documents/Resume.docx"],
      ["GET", ""], ["GET", undefined], [undefined, "/pair"], ["", "/pair"], ["GET /pair", ""], ["GET", "/pair?code=123456"]
    ]) {
      assert.equal(h.auth.isPublic(method, path), false, `${method} ${path}`);
    }
  });
});

describe("small pieces", () => {
  test("viaHttps reads the browser-facing entry of X-Forwarded-Proto", () => {
    assert.equal(viaHttps(fakeReq({ proto: "https" })), true);
    assert.equal(viaHttps(fakeReq({ proto: " Https " })), true);
    assert.equal(viaHttps(fakeReq({ proto: "https,http" })), true);
    assert.equal(viaHttps(fakeReq({ proto: "http, https" })), false);
    assert.equal(viaHttps(fakeReq({ proto: "http" })), false);
    assert.equal(viaHttps(fakeReq({})), false);
    assert.equal(viaHttps(undefined), false);
  });

  test("clearSessionCookie expires the cookie with the same attributes", () => {
    assert.equal(clearSessionCookie(fakeReq({})), "jh_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    assert.equal(clearSessionCookie(fakeReq({ proto: "https" })), "jh_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure");
    assert.equal(SESSION_COOKIE, "jh_session");
  });

  test("createAuth needs a store and the key object local-key.mjs made; a hand-made one that says yes to everything is refused", t => {
    const h = setup();
    t.after(h.close);
    assert.throws(() => createAuth({ localKey: h.localKey }), /store/);
    assert.throws(() => createAuth(), /store/);
    const sentence = /^TypeError: createAuth needs the key local-key\.mjs made: without it a caller on this computer cannot be told from another account's\.$/;
    const yes = () => true;
    const handMade = { made: "read", id: () => "00000000", cookieName: () => "x", passFor: () => ({}), cookieOk: yes, tokenOk: yes, headerOk: yes };
    for (const localKey of [undefined, null, handMade, { ...h.localKey }, Object.create(h.localKey)]) {
      assert.throws(() => createAuth({ store: h.store, localKey }), sentence, String(localKey));
    }
    // With the real thing, and no run id: it works, and no header is ever taken.
    const auth = createAuth({ store: h.store, localKey: h.localKey });
    assert.match(auth.startPairing().code, /^\d{6}$/);
    assert.equal(auth.classify(fakeReq({ host: "127.0.0.1:8787", headers: { "x-job-hound-local": h.header(8787, RUN) } })).trusted, false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-auth-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    assert.doesNotThrow(() => createAuth({ store: h.store, localKey: createLocalKey({ root: dir }), runId: RUN }));
  });
});
