// The trust and pairing rules under attack: many guesses at once,
// two phones racing for one code, a caller on the network spoofing proxy
// headers, and names chosen to pass for another device.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { routes } from "../../src/http/routes/remote.mjs";
import { sendError } from "../../src/http/util.mjs";
import { setup, fakeReq, phoneReq, call, wrongCodeFor, TAILNET } from "./auth-helpers.mjs";
import { phoneDoor } from "./phone-door.mjs";

const PHONE_HOST = `${TAILNET}:8787`;

/** The real routes and auth behind a real HTTP server, reached the way a phone reaches it (phone-door.mjs). */
async function rig(t) {
  const h = setup();
  const remote = {
    addresses: () => [], reachable: () => [],
    status: () => ({ enabled: false, bind: "tailscale", listening: [], message: "" }),
    apply: async () => {}
  };
  const route = routes({ auth: h.auth, remote, store: h.store, log: h.log });
  const handler = async (req, res) => {
    const url = new URL(req.url, "http://job-hound.invalid");
    try {
      if (!(await route(req, res, url, h.auth.classify(req)))) sendError(res, 404, "Not found.");
    } catch (err) {
      sendError(res, err.status || 500, err.message);
    }
  };
  const door = await phoneDoor(handler);
  t.after(async () => { await door.close(); h.close(); });
  const claim = (body, opts = {}) => call(door.port, "POST", "/api/pair/claim", { host: PHONE_HOST, body, ...opts });
  return { ...h, port: door.port, claim };
}

describe("guessing the code", () => {
  test("twenty wrong guesses sent at once: exactly four are told to try again, the rest find the code dead", async t => {
    const r = await rig(t);
    const { code } = r.auth.startPairing();
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      r.claim({ code: String((Number(code) + 1 + i) % 1_000_000).padStart(6, "0"), name: `guess ${i}` })));
    const statuses = answers.map(a => a.status).sort();
    assert.deepEqual(statuses, [...Array(4).fill(403), ...Array(16).fill(429)]);
    assert.equal((await r.claim({ code })).status, 429, "the right code no longer works either");
    assert.deepEqual(r.auth.listDevices(), []);
  });

  test("four wrong guesses racing the right one: the right one still works, whatever order they land in", async t => {
    const r = await rig(t);
    const { code } = r.auth.startPairing();
    const wrong = Array.from({ length: 4 }, () => r.claim({ code: wrongCodeFor(code) }));
    const right = r.claim({ code, name: "Mine" });
    const answers = await Promise.all([...wrong, right]);
    assert.equal(answers.at(-1).status, 200, "four wrong guesses leave the code alive, in any order");
    assert.deepEqual(r.auth.listDevices().map(d => d.name), ["Mine"]);
  });

  test("two phones with the right code at the same moment: one device, one cookie", async t => {
    const r = await rig(t);
    const { code } = r.auth.startPairing();
    const answers = await Promise.all([r.claim({ code, name: "A" }), r.claim({ code, name: "B" }), r.claim({ code, name: "C" })]);
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 410, 410]);
    assert.equal(answers.filter(a => a.headers["set-cookie"]).length, 1);
    assert.equal(r.auth.listDevices().length, 1);
  });

  test("an expired code that nobody claimed stays dead, however long the server runs", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    for (const later of [10 * 60_000, 60 * 60_000, 30 * 24 * 60 * 60_000]) {
      h.clock.ms = Date.parse("2026-12-08T10:00:00.000Z") + later;
      assert.equal(h.auth.claimPairing(code, "x", phoneReq()).status, 410);
    }
  });
});

describe("a caller on the network spoofing what a proxy would say", () => {
  test("loopback-looking headers from a remote socket never make it trusted", t => {
    const h = setup();
    t.after(h.close);
    for (const headers of [
      { "x-forwarded-for": "127.0.0.1" }, { "x-real-ip": "127.0.0.1" }, { forwarded: "for=127.0.0.1;host=localhost" },
      { "x-forwarded-host": "localhost:8787" }, { "x-forwarded-proto": "https" }, {}
    ]) {
      for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) {
        const who = h.auth.classify(fakeReq({ socket: "192.168.1.66", host, headers }));
        assert.equal(who.trusted, false, `${host} ${JSON.stringify(headers)}`);
      }
    }
  });

  test("Secure follows the browser's side of the proxy chain: none over plain HTTP, always behind an HTTPS proxy", async t => {
    const r = await rig(t);
    const plain = await r.claim({ code: r.auth.startPairing().code }, { headers: { "X-Forwarded-Proto": "http" } });
    assert.ok(!/Secure/.test(plain.headers["set-cookie"][0]));
    const viaProxy = await r.claim({ code: r.auth.startPairing().code }, { host: "my-pc.tail1234.ts.net", headers: { "X-Forwarded-Proto": "https" } });
    assert.match(viaProxy.headers["set-cookie"][0], /; Secure$/);
    const proxyChain = await r.claim({ code: r.auth.startPairing().code }, { host: "my-pc.tail1234.ts.net", headers: { "X-Forwarded-Proto": "https, http" } });
    assert.match(proxyChain.headers["set-cookie"][0], /; Secure$/, "the browser's side of the chain decides");
  });

  test("an https page is only same-site when the proxy says so; a remote caller saying so gains nothing it did not have", t => {
    const h = setup();
    t.after(h.close);
    const who = h.auth.classify(fakeReq({ socket: "192.168.1.66", host: `${TAILNET}:8787`, origin: `https://${TAILNET}:8787`, proto: "https" }));
    assert.equal(who.originOk, true);
    assert.equal(who.trusted, false);
    assert.equal(who.device, null);
  });
});

describe("names chosen to fool the device list", () => {
  test("invisible and direction-flipping characters are removed, so a name reads the way it is stored", t => {
    const h = setup();
    t.after(h.close);
    const nameFor = name => h.auth.claimPairing(h.auth.startPairing().code, name, phoneReq()).device.name;
    assert.equal(nameFor("enohP s\u202eyrraM"), "enohP s yrraM", "right-to-left override");
    assert.equal(nameFor("Mar\u200by’s\u00a0iPhone"), "Mar y’s iPhone", "zero-width space becomes a space; a real apostrophe stays");
    assert.equal(nameFor("a\u2066b\u2069c\u200ed\u200ff"), "a b c d f");
    assert.equal(nameFor("x\u0085y\u009fz\u2028w\u2029v\ufeffu"), "x y z w v u", "C1 controls, line and paragraph separators, BOM");
    assert.equal(nameFor("\u202e\u200b\ufeff"), "Device", "nothing visible left → the default");
    assert.equal(nameFor("Zoë's Pixel 9 — 日本語 😀"), "Zoë's Pixel 9 — 日本語 😀", "ordinary letters, accents and emoji are kept");
  });
});
