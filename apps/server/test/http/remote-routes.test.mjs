// The phone access routes over real HTTP on 127.0.0.1, with the real auth
// rules and a stand-in for the remote listener.
//
// "This computer" is a request whose Host is localhost and that carries the
// key's program header; "locked" is the same request without it (another
// account on this computer, say); "a phone" comes through a door that shows
// the routes the socket a phone's request has (phone-door.mjs): from another
// address on the network, asking for this computer's Tailscale address.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import QRCode from "qrcode";

import { routes } from "../../src/http/routes/remote.mjs";
import { sendError } from "../../src/http/util.mjs";
import { setup, call, closeServer, wrongCodeFor, TAILNET } from "./auth-helpers.mjs";
import { phoneDoor } from "./phone-door.mjs";

const PHONE_HOST = `${TAILNET}:8787`;
const ADDRESSES = [
  { kind: "tailscale", address: TAILNET, url: `http://${TAILNET}:8787` },
  { kind: "lan", address: "192.168.1.23", url: "http://192.168.1.23:8787" }
];

function fakeRemote(h) {
  const remote = {
    applied: 0,
    served: [ADDRESSES[0]],
    problem: "",
    addresses: () => ADDRESSES,
    reachable: () => remote.served,
    status() {
      const s = h.store.getSetting("remote", {}) || {};
      return { enabled: s.enabled === true, bind: s.bind === "lan" ? "lan" : "tailscale", listening: remote.served.map(a => a.address), message: remote.problem };
    },
    async apply() { remote.applied++; }
  };
  return remote;
}

async function rig(t, { remote: givenRemote } = {}) {
  const h = setup();
  const remote = givenRemote || fakeRemote(h);
  const ctx = { auth: h.auth, remote, store: h.store, log: h.log };
  const route = routes(ctx);
  const unhandled = [];
  // The same order http/server.mjs uses: classify, then the route, then errors → JSON.
  const handler = async (req, res) => {
    const url = new URL(req.url, "http://job-hound.invalid");
    try {
      const handled = await route(req, res, url, h.auth.classify(req));
      if (!handled) { unhandled.push(`${req.method} ${url.pathname}`); sendError(res, 404, "Not found."); }
    } catch (err) {
      sendError(res, err.status || 500, err.message);
    }
  };
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const port = server.address().port;
  const door = await phoneDoor(handler);
  t.after(async () => { await closeServer(server); await door.close(); h.close(); });

  const local = (method, path, opts = {}) => call(port, method, path, { host: `localhost:${port}`, ...opts, headers: { "X-Job-Hound-Local": h.header(port), ...opts.headers } });
  const locked = (method, path, opts = {}) => call(port, method, path, { host: `localhost:${port}`, ...opts });
  // From this computer, but saying it is something else: a proxy, or another name.
  const disguised = (method, path, opts = {}) => call(port, method, path, opts);
  const phone = (method, path, opts = {}) => call(door.port, method, path, { host: PHONE_HOST, ...opts });

  /** Pair a phone through the routes themselves. → { cookie, device } */
  async function pair(name = "Pixel") {
    const started = await local("POST", "/api/pair/start");
    const claimed = await phone("POST", "/api/pair/claim", { body: { code: started.json.code, name } });
    assert.equal(claimed.status, 200);
    return { cookie: claimed.headers["set-cookie"][0].split(";")[0], device: claimed.json.device };
  }

  return { ...h, ctx, remote, port, local, locked, disguised, phone, pair, unhandled };
}

test("no sentence calls every paired device a phone, or names the section by its old name", async () => {
  // Read from the source, outside comments: the sentences for people are
  // spread over several files, and some are shown only when something fails.
  const { readdirSync, readFileSync } = await import("node:fs");
  const src = new URL("../../src/", import.meta.url);
  const OLD = /phone access|pair a phone|pair(?:ing is for)? phones\b(?! and)|paired phone|phone paired|from a phone\b|no phone can|a phone can\b|for a phone\b/i;
  const hits = [];
  for (const file of readdirSync(src, { recursive: true }).map(String).filter(f => /\.(mjs|html)$/.test(f))) {
    readFileSync(new URL(file.replaceAll("\\", "/"), src), "utf8").split("\n").forEach((line, i) => {
      const code = /^\s*(--|\/\/|\*|\/\*)/.test(line) ? "" : line.replace(/(^|\s)\/\/.*$/, "$1");
      if (OLD.test(code)) hits.push(`${file}:${i + 1} ${code.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

describe("POST /api/pair/start", () => {
  test("from this computer: a code, when it expires, a link per reachable address and a QR code of the first", async t => {
    const r = await rig(t);
    const res = await r.local("POST", "/api/pair/start");
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    const { ok, code, expiresAt, urls, qrSvg, message } = res.json;
    assert.equal(ok, true);
    assert.match(code, /^\d{6}$/);
    assert.equal(expiresAt, "2026-12-08T10:10:00.000Z");
    assert.deepEqual(urls, [`http://${TAILNET}:8787/pair?code=${code}`]);
    assert.match(qrSvg, /^<svg[^>]* xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.ok(qrSvg.trimEnd().endsWith("</svg>"));
    assert.ok(!/<script|href=|<image|<foreignObject/i.test(qrSvg), "the picture is shapes only");
    assert.equal(message, "");
  });

  test("with the whole local network served, every address gets a link and the first one the QR code", async t => {
    const r = await rig(t);
    r.remote.served = ADDRESSES;
    const { code, urls, qrSvg } = (await r.local("POST", "/api/pair/start")).json;
    assert.deepEqual(urls, [`http://${TAILNET}:8787/pair?code=${code}`, `http://192.168.1.23:8787/pair?code=${code}`]);
    assert.match(qrSvg, /^<svg/);
  });

  test("the QR code is exactly the first link, code included: scanning it opens the pairing page with the code filled in", async t => {
    const r = await rig(t);
    r.remote.served = ADDRESSES;
    const { code, urls, qrSvg } = (await r.local("POST", "/api/pair/start")).json;
    // The same rendering the route asks for. A fresh options object each
    // time, because the qrcode package writes into the one it is given.
    const draw = text => QRCode.toString(text, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
    assert.equal(qrSvg, await draw(urls[0]));
    assert.notEqual(qrSvg, await draw(urls[1]), "not the second address");
    assert.notEqual(qrSvg, await draw(`http://${TAILNET}:8787/pair`), "not the link without its code");
    assert.notEqual(qrSvg, await draw(code), "not the bare code");
  });

  test("no reachable address → still a code, no links, an empty QR code and a sentence saying why", async t => {
    const r = await rig(t);
    r.remote.served = [];
    const off = (await r.local("POST", "/api/pair/start")).json;
    assert.match(off.code, /^\d{6}$/);
    assert.deepEqual(off.urls, []);
    assert.equal(off.qrSvg, "");
    assert.match(off.message, /this is switched off/);

    r.store.setSetting("remote", { enabled: true });
    r.remote.problem = "This is switched on, but Tailscale isn't running on this computer, so no phone or other computer can connect yet.";
    const stuck = (await r.local("POST", "/api/pair/start")).json;
    assert.deepEqual(stuck.urls, []);
    assert.equal(stuck.qrSvg, "");
    assert.equal(stuck.message, r.remote.problem);
  });

  test("a remote object without reachable() falls back to addresses()", async t => {
    const r = await rig(t, { remote: { addresses: () => ADDRESSES, status: () => ({ enabled: true, bind: "lan", listening: ["0.0.0.0"] }), apply: async () => {} } });
    const { urls } = (await r.local("POST", "/api/pair/start")).json;
    assert.equal(urls.length, 2);
  });

  test("a paired phone cannot make a code; neither can an unpaired one", async t => {
    const r = await rig(t);
    const paired = await r.pair();
    for (const res of [await r.phone("POST", "/api/pair/start", { cookie: paired.cookie }), await r.phone("POST", "/api/pair/start")]) {
      assert.equal(res.status, 403);
      assert.equal(res.json.ok, false);
      assert.match(res.json.error, /on the computer that runs Job Hound/);
      assert.equal(res.json.code, undefined);
    }
  });

  test("each call replaces the code before it", async t => {
    const r = await rig(t);
    const first = (await r.local("POST", "/api/pair/start")).json.code;
    let second = (await r.local("POST", "/api/pair/start")).json.code;
    while (second === first) second = (await r.local("POST", "/api/pair/start")).json.code;
    assert.equal((await r.phone("POST", "/api/pair/claim", { body: { code: first } })).status, 403);
    assert.equal((await r.phone("POST", "/api/pair/claim", { body: { code: second } })).status, 200);
  });
});

describe("POST /api/pair/claim", () => {
  test("the right code from a phone sets the session cookie, and the cookie then opens the paired routes", async t => {
    const r = await rig(t);
    assert.equal((await r.phone("GET", "/api/devices")).status, 401, "before pairing");

    const { code } = (await r.local("POST", "/api/pair/start")).json;
    const res = await r.phone("POST", "/api/pair/claim", { body: { code, name: "  Kitchen iPad " }, origin: `http://${PHONE_HOST}` });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.device.name, "Kitchen iPad");
    assert.deepEqual(Object.keys(res.json).sort(), ["device", "ok"], "the token travels only in the cookie header");
    assert.equal(res.headers["set-cookie"].length, 1);
    assert.match(res.headers["set-cookie"][0], /^jh_session=[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000$/);
    assert.equal(res.headers["cache-control"], "no-store");
    const token = /=([0-9a-f]{64})/.exec(res.headers["set-cookie"][0])[1];
    assert.ok(!res.text.includes(token));

    const devices = await r.phone("GET", "/api/devices", { cookie: `jh_session=${token}` });
    assert.equal(devices.status, 200);
    assert.deepEqual(devices.json.devices.map(d => d.name), ["Kitchen iPad"]);
    assert.equal(devices.json.current, res.json.device.id);
  });

  test("behind an HTTPS proxy the cookie is marked Secure", async t => {
    const r = await rig(t);
    const { code } = (await r.local("POST", "/api/pair/start")).json;
    // A proxy on another machine, in front of the phone listener.
    const res = await r.phone("POST", "/api/pair/claim", { host: "my-pc.tail1234.ts.net", headers: { "X-Forwarded-Proto": "https" }, body: { code } });
    assert.equal(res.status, 200);
    assert.match(res.headers["set-cookie"][0], /; Max-Age=31536000; Secure$/);
    assert.equal(res.json.device.name, "Device");
  });

  test("a wrong code → 403 with a sentence and no cookie; five wrong → 429 and the code is dead", async t => {
    const r = await rig(t);
    const { code } = (await r.local("POST", "/api/pair/start")).json;
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      const res = await r.phone("POST", "/api/pair/claim", { body: { code: wrongCodeFor(code), name: "x" } });
      statuses.push(res.status);
      assert.equal(res.json.ok, false);
      assert.equal(res.headers["set-cookie"], undefined);
      assert.match(res.json.error, i < 4 ? /isn't right/ : /new code on the computer/);
    }
    assert.deepEqual(statuses, [403, 403, 403, 403, 429]);
    const right = await r.phone("POST", "/api/pair/claim", { body: { code } });
    assert.equal(right.status, 429);
    assert.equal(right.headers["set-cookie"], undefined);
    assert.deepEqual(r.auth.listDevices(), []);
  });

  test("expired → 410; used → 410; no code at all → 410; not six digits → 400; not JSON → 400", async t => {
    const r = await rig(t);
    assert.equal((await r.phone("POST", "/api/pair/claim", { body: { code: "123456" } })).status, 410);

    const a = (await r.local("POST", "/api/pair/start")).json.code;
    assert.equal((await r.phone("POST", "/api/pair/claim", { body: { code: a } })).status, 200);
    assert.equal((await r.phone("POST", "/api/pair/claim", { body: { code: a } })).status, 410);

    const b = (await r.local("POST", "/api/pair/start")).json.code;
    r.clock.ms += 10 * 60 * 1000;
    const late = await r.phone("POST", "/api/pair/claim", { body: { code: b } });
    assert.equal(late.status, 410);
    assert.match(late.json.error, /expired/);

    for (const body of [{}, { code: "12" }, { name: "x" }, "[]", "null", "123456", '"123456"']) {
      const res = await r.phone("POST", "/api/pair/claim", { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, /6-digit code/);
    }
    assert.equal((await r.phone("POST", "/api/pair/claim")).status, 400, "no body");
    const garbage = await r.phone("POST", "/api/pair/claim", { body: "{code:" });
    assert.equal(garbage.status, 400);
    assert.match(garbage.json.error, /valid JSON/);
  });

  test("a caller on this computer is refused before any code is looked at, and no guess is counted", async t => {
    // A phone cookie is worth nothing from this computer, so claiming here
    // would only let another account learn when a code waits, and spend its guesses.
    const r = await rig(t);
    const REFUSED = "Pairing is for phones and other computers. On this computer, open Job Hound from the Job Hound app or with npm run open.";
    const answers = [];
    for (const who of ["local", "locked"]) {
      // No code waiting.
      answers.push(await r[who]("POST", "/api/pair/claim", { body: { code: "123456", name: "x" } }));
    }
    const { code } = (await r.local("POST", "/api/pair/start")).json;
    for (const who of ["local", "locked"]) {
      for (let i = 0; i < 6; i++) answers.push(await r[who]("POST", "/api/pair/claim", { body: { code: wrongCodeFor(code), name: "x" } }));
      answers.push(await r[who]("POST", "/api/pair/claim", { body: { code } }));
      answers.push(await r[who]("POST", "/api/pair/claim", { body: "{not json" }));
    }
    for (const res of answers) {
      assert.equal(res.status, 403);
      assert.deepEqual(res.json, { ok: false, error: REFUSED });
      assert.equal(res.headers["set-cookie"], undefined);
    }
    assert.deepEqual(r.auth.listDevices(), []);
    // The phone's claim with the right code still works: nothing above was a guess.
    const phone = await r.phone("POST", "/api/pair/claim", { body: { code, name: "Pixel" } });
    assert.equal(phone.status, 200);
  });

  test("a caller on this computer that says it is a proxy or names another host is refused the same way, whether a code waits or not", async t => {
    // Host and the forwarded headers are written by the caller; the address
    // its connection came from is not. Another account here could otherwise
    // send one header to look like a phone, learn when a code waits and
    // spend its guesses.
    const r = await rig(t);
    const REFUSED = "Pairing is for phones and other computers. On this computer, open Job Hound from the Job Hound app or with npm run open.";
    const PROXIED = /^Job Hound doesn't pair devices through a proxy on this computer/;
    const disguises = [
      { headers: { "X-Forwarded-For": "100.64.0.9" }, proxied: true },
      { headers: { "X-Real-IP": "192.0.2.4" }, proxied: true },
      { headers: { Forwarded: "for=192.0.2.4" }, proxied: true },
      { headers: { "X-Forwarded-Host": "evil.example" }, proxied: true },
      { headers: { "X-Forwarded-Proto": "https" }, host: "my-pc.tail1234.ts.net", proxied: true },
      { host: "evil.example:18777" },
      { host: "127.0.0.1.:18777" },
      { host: PHONE_HOST }
    ];
    const ask = async (d, body) => r.disguised("POST", "/api/pair/claim", { host: d.host ?? `127.0.0.1:${r.port}`, headers: d.headers, body });
    const answers = [];
    for (const d of disguises) answers.push([d, await ask(d, { code: "000000" })]);
    const { code } = (await r.local("POST", "/api/pair/start")).json;
    for (const d of disguises) {
      answers.push([d, await ask(d, { code: wrongCodeFor(code) })]);
      answers.push([d, await ask(d, { code, name: "Not a phone" })]);
    }
    for (const [d, res] of answers) {
      assert.equal(res.status, 403, JSON.stringify(d));
      assert.equal(res.headers["set-cookie"], undefined);
      if (d.proxied) assert.match(res.json.error, PROXIED, JSON.stringify(d));
      else assert.deepEqual(res.json, { ok: false, error: REFUSED }, JSON.stringify(d));
    }
    assert.deepEqual(r.auth.listDevices(), []);
    const phone = await r.phone("POST", "/api/pair/claim", { body: { code, name: "Pixel" } });
    assert.equal(phone.status, 200, "none of the above counted as a guess");
  });

  test("a phone's session cookie counts only from the phone: from this computer, whatever it says, it is nobody's", async t => {
    const r = await rig(t);
    const paired = await r.pair("Pixel");
    assert.equal((await r.phone("GET", "/api/devices", { cookie: paired.cookie })).status, 200);
    for (const d of [{ headers: { "X-Forwarded-For": "100.64.0.9" } }, { headers: { "X-Real-IP": "1.2.3.4" } }, { host: "evil.example:18777" }, { host: PHONE_HOST }, {}]) {
      const res = await r.disguised("GET", "/api/devices", { host: d.host ?? `127.0.0.1:${r.port}`, headers: d.headers, cookie: paired.cookie });
      assert.equal(res.status, 401, JSON.stringify(d));
    }
  });

  test("an oversized body is refused, even with the right code in it", async t => {
    const r = await rig(t);
    const { code } = (await r.local("POST", "/api/pair/start")).json;
    // readBody stops reading past the limit. Depending on how much of the
    // body had arrived, the client sees the 413 or a dropped connection.
    const res = await r.phone("POST", "/api/pair/claim", { body: { code, name: "x".repeat(8000) } }).catch(err => ({ status: 0, code: err.code }));
    assert.ok(res.status === 413 || (res.status === 0 && /ECONNRESET|EPIPE|ECONNABORTED/.test(res.code)), JSON.stringify(res.status));
    assert.deepEqual(r.auth.listDevices(), []);
    assert.equal((await r.phone("POST", "/api/pair/claim", { body: { code } })).status, 200, "and it did not count as a guess");
  });
});

describe("GET and PUT /api/remote", () => {
  test("GET: the setting, every address found, what is being served, and the paired devices", async t => {
    const r = await rig(t);
    const paired = await r.pair("Pixel");
    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    for (const res of [await r.local("GET", "/api/remote"), await r.phone("GET", "/api/remote", { cookie: paired.cookie })]) {
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, {
        ok: true, enabled: true, bind: "tailscale", addresses: ADDRESSES, listening: [TAILNET], message: "",
        paired: [{ id: paired.device.id, name: "Pixel", created_at: paired.device.created_at, last_seen_at: res.json.paired[0].last_seen_at }]
      });
    }
  });

  test("GET from an unpaired device → 401, with nothing about the network in the answer", async t => {
    const r = await rig(t);
    const res = await r.phone("GET", "/api/remote");
    assert.equal(res.status, 401);
    assert.deepEqual(Object.keys(res.json).sort(), ["error", "ok"]);
    assert.match(res.json.error, /isn't paired/);
    assert.ok(!res.text.includes("192.168"));
  });

  test("PUT from this computer stores the setting, applies it, and answers with the new state", async t => {
    const r = await rig(t);
    const res = await r.local("PUT", "/api/remote", { body: { enabled: true }, origin: `http://localhost:${r.port}` });
    assert.equal(res.status, 200);
    assert.equal(res.json.enabled, true);
    assert.equal(res.json.bind, "tailscale", "the default is the narrow choice");
    assert.deepEqual(r.store.getSetting("remote"), { enabled: true, bind: "tailscale" });
    assert.equal(r.remote.applied, 1);

    const lan = await r.local("PUT", "/api/remote", { body: { enabled: true, bind: "lan" } });
    assert.equal(lan.json.bind, "lan");
    assert.deepEqual(r.store.getSetting("remote"), { enabled: true, bind: "lan" });

    const off = await r.local("PUT", "/api/remote", { body: { enabled: false } });
    assert.equal(off.json.enabled, false);
    assert.deepEqual(r.store.getSetting("remote"), { enabled: false, bind: "lan" }, "leaving bind out keeps the earlier choice");
    assert.equal(r.remote.applied, 3);
  });

  test("PUT keeps other fields a later version may have added to the setting", async t => {
    const r = await rig(t);
    r.store.setSetting("remote", { enabled: false, bind: "tailscale", note: "kept" });
    await r.local("PUT", "/api/remote", { body: { enabled: true } });
    assert.deepEqual(r.store.getSetting("remote"), { enabled: true, bind: "tailscale", note: "kept" });
  });

  test("PUT over a damaged setting repairs it rather than failing or widening", async t => {
    const r = await rig(t);
    for (const damaged of ["on", [true], { enabled: true, bind: "everything" }, null]) {
      r.store.setSetting("remote", damaged);
      const res = await r.local("PUT", "/api/remote", { body: { enabled: true } });
      assert.equal(res.status, 200, JSON.stringify(damaged));
      assert.equal(r.store.getSetting("remote").bind, "tailscale", JSON.stringify(damaged));
      assert.equal(r.store.getSetting("remote").enabled, true);
    }
  });

  test("PUT from a phone → 403, paired or not, and nothing changes", async t => {
    const r = await rig(t);
    const paired = await r.pair();
    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    for (const opts of [{ cookie: paired.cookie }, {}]) {
      const res = await r.phone("PUT", "/api/remote", { ...opts, body: { enabled: true, bind: "lan" } });
      assert.equal(res.status, 403);
      assert.match(res.json.error, /on the computer that runs Job Hound/);
    }
    assert.deepEqual(r.store.getSetting("remote"), { enabled: true, bind: "tailscale" });
    assert.equal(r.remote.applied, 0);
  });

  test("PUT with a body that does not say on or off, or names an unknown choice → 400 and nothing changes", async t => {
    const r = await rig(t);
    for (const body of [{}, { enabled: "true" }, { enabled: 1 }, { bind: "lan" }, "[]", "null", "true", { enabled: true, bind: "wan" },
      { enabled: true, bind: "0.0.0.0" }, { enabled: true, bind: null }, { enabled: true, bind: "" }, { enabled: true, bind: "LAN" }]) {
      const res = await r.local("PUT", "/api/remote", { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, /^[A-Z].*\.$/);
    }
    assert.equal(r.store.getSetting("remote"), null);
    assert.equal(r.remote.applied, 0);
  });
});

describe("GET /api/devices and DELETE /api/devices/:id", () => {
  test("the list never carries a token or its hash", async t => {
    const r = await rig(t);
    const a = await r.pair("A");
    await r.pair("B");
    const res = await r.local("GET", "/api/devices");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.devices.map(d => Object.keys(d)), [["id", "name", "created_at", "last_seen_at"], ["id", "name", "created_at", "last_seen_at"]]);
    assert.deepEqual(res.json.devices.map(d => d.name), ["A", "B"]);
    assert.equal(res.json.current, null, "this computer is not a paired device");
    const hashes = r.db.prepare("SELECT token_hash FROM devices").all().map(row => row.token_hash);
    for (const secret of [...hashes, a.cookie.split("=")[1]]) assert.ok(!res.text.includes(secret));
  });

  test("removing a device from the computer: its cookie stops working on the next request", async t => {
    const r = await rig(t);
    const a = await r.pair("A");
    const b = await r.pair("B");
    assert.equal((await r.phone("GET", "/api/devices", { cookie: a.cookie })).status, 200);

    const res = await r.local("DELETE", `/api/devices/${a.device.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, revoked: true, id: a.device.id });
    assert.equal(res.headers["set-cookie"], undefined);

    assert.equal((await r.phone("GET", "/api/devices", { cookie: a.cookie })).status, 401);
    assert.equal((await r.phone("GET", "/api/remote", { cookie: a.cookie })).status, 401);
    const left = await r.phone("GET", "/api/devices", { cookie: b.cookie });
    assert.deepEqual(left.json.devices.map(d => d.name), ["B"]);

    const again = await r.local("DELETE", `/api/devices/${a.device.id}`);
    assert.equal(again.status, 404);
    assert.match(again.json.error, /isn't paired any more/);
    assert.equal((await r.local("DELETE", "/api/devices/no-such-id")).status, 404);
    assert.equal((await r.local("DELETE", "/api/devices/%E0%A4%A")).status, 404, "a badly encoded id is just an unknown one");
  });

  test("a phone that removes itself is told to drop its cookie", async t => {
    const r = await rig(t);
    const a = await r.pair("A");
    const res = await r.phone("DELETE", `/api/devices/${a.device.id}`, { cookie: a.cookie });
    assert.equal(res.status, 200);
    assert.deepEqual(res.headers["set-cookie"], ["jh_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"]);
    assert.equal((await r.phone("GET", "/api/devices", { cookie: a.cookie })).status, 401);
  });

  test("a paired phone may remove only itself: removing another device is for the computer", async t => {
    const r = await rig(t);
    const a = await r.pair("A");
    const b = await r.pair("B");
    const res = await r.phone("DELETE", `/api/devices/${b.device.id}`, { cookie: a.cookie });
    assert.equal(res.status, 403);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /^[A-Z][^\n]*\.$/);
    assert.match(res.json.error, /computer/);
    assert.equal(res.headers["set-cookie"], undefined);
    // B still works, and so does A.
    assert.equal((await r.phone("GET", "/api/devices", { cookie: b.cookie })).status, 200);
    assert.deepEqual(r.auth.listDevices().map(d => d.name), ["A", "B"]);
    // An id that is not a device at all is refused the same way: a phone
    // cannot learn which ids exist by trying them.
    assert.equal((await r.phone("DELETE", "/api/devices/no-such-id", { cookie: a.cookie })).status, 403);
    // The computer may still remove either.
    assert.equal((await r.local("DELETE", `/api/devices/${b.device.id}`)).status, 200);
  });

  test("an unpaired device can neither list nor remove", async t => {
    const r = await rig(t);
    const a = await r.pair("A");
    assert.equal((await r.phone("GET", "/api/devices")).status, 401);
    assert.equal((await r.phone("DELETE", `/api/devices/${a.device.id}`)).status, 401);
    assert.equal((await r.phone("DELETE", `/api/devices/${a.device.id}`, { cookie: `jh_session=${"f".repeat(64)}` })).status, 401);
    assert.equal(r.auth.listDevices().length, 1);
  });
});

describe("GET /pair", () => {
  test("an unpaired phone gets the pairing page, under both names, with headers that keep the code private", async t => {
    const r = await rig(t);
    for (const path of ["/pair", "/pair.html", "/pair?code=123456"]) {
      const res = await r.phone("GET", path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(res.headers["cache-control"], "no-store");
      assert.equal(res.headers["referrer-policy"], "no-referrer");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["x-frame-options"], "DENY");
      assert.match(res.headers["content-security-policy"], /^default-src 'none'; /);
      assert.equal(Number(res.headers["content-length"]), Buffer.byteLength(res.text));
      assert.match(res.text, /^<!doctype html>/);
      assert.match(res.text, /<form id="pair-form"/);
      assert.ok(!res.text.includes("123456"), "the code in the address is never written into the page by the server");
      assert.equal(res.headers["set-cookie"], undefined);
    }
  });
});

describe("what the routes leave alone", () => {
  test("other paths and other methods are not handled here", async t => {
    const r = await rig(t);
    for (const [method, path] of [["GET", "/"], ["GET", "/api/health"], ["GET", "/api/pair/claim"], ["GET", "/api/pair/start"], ["POST", "/api/remote"],
      ["DELETE", "/api/devices"], ["DELETE", "/api/devices/a/b"], ["POST", "/pair"], ["GET", "/pair/"], ["GET", "/api/devices/x"], ["PUT", "/api/devices/x"]]) {
      assert.equal((await r.local(method, path)).status, 404, `${method} ${path}`);
    }
    assert.equal(r.unhandled.length, 11);
  });

  test("ctx.auth and ctx.remote may be added after the routes are built", async t => {
    const h = setup();
    t.after(h.close);
    const ctx = { store: h.store };
    const route = routes(ctx);
    ctx.auth = h.auth;
    ctx.remote = fakeRemote(h);
    const sent = {};
    const res = { writeHead(status, headers) { sent.status = status; sent.headers = headers; }, end(text) { sent.body = JSON.parse(text); } };
    const handled = await route({ method: "GET", headers: {} }, res, new URL("http://x/api/remote"), { trusted: true, device: null });
    assert.equal(handled, true);
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body.addresses, ADDRESSES);
  });
});
