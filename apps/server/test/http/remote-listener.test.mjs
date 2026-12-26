// Address discovery and the one extra listener for phones.
//
// No test here binds anything but 127.0.0.1. Where the code under test would
// bind a Tailscale address, the injected createServer points the real
// listener at 127.0.0.1 instead; elsewhere a recording fake stands in, so the
// test machine never listens on a real network.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";

import { createRemote, isTailscaleAddress, isPrivateLanAddress } from "../../src/http/remote.mjs";
import { setup, freePort, call, until, closeServer, TAILNET } from "./auth-helpers.mjs";

const v4 = (address, extra = {}) => ({ address, family: "IPv4", internal: false, netmask: "255.255.255.0", ...extra });
const v6 = (address, extra = {}) => ({ address, family: "IPv6", internal: false, ...extra });

const TABLE = {
  "Loopback Pseudo-Interface 1": [v6("::1", { internal: true }), v4("127.0.0.1", { internal: true })],
  "Wi-Fi": [v6("fe80::1234"), v4("192.168.1.23")],
  "Tailscale": [v6("fd7a:115c:a1e0::9"), v4(TAILNET, { netmask: "255.255.255.255" })]
};

/** A real server whose listener always lands on 127.0.0.1, whatever host was asked for. */
function loopbackServers() {
  const asked = [];
  const servers = [];
  const createServer = handler => {
    const s = http.createServer(handler);
    const listen = s.listen.bind(s);
    s.listen = (opts, cb) => { asked.push({ host: opts.host, port: opts.port }); return listen({ ...opts, host: "127.0.0.1" }, cb); };
    servers.push(s);
    return s;
  };
  return { asked, servers, createServer };
}

/** Servers that only record what they were asked to do. */
function fakeServers({ failWith } = {}) {
  const made = [];
  const createServer = () => {
    const s = new EventEmitter();
    s.listening = false;
    s.closed = false;
    s.listen = (opts, cb) => {
      s.asked = { host: opts.host, port: opts.port };
      setImmediate(() => {
        if (failWith) return s.emit("error", Object.assign(new Error(`listen ${failWith}`), { code: failWith }));
        s.listening = true;
        cb();
      });
      return s;
    };
    s.close = cb => { s.listening = false; s.closed = true; setImmediate(() => { s.emit("close"); cb?.(); }); return s; };
    s.closeAllConnections = () => { s.cut = true; };
    made.push(s);
    return s;
  };
  return { made, createServer, open: () => made.filter(s => s.listening) };
}

const hello = (req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end(`hello ${req.url}`); };

function rig(t, { table = TABLE, port = 8787, servers = fakeServers(), handler = hello, ...extra } = {}) {
  const h = setup();
  const state = { table };
  const remote = createRemote({
    store: h.store, port, handler, log: h.log, networkInterfaces: () => state.table,
    createServer: servers.createServer, recheckMs: 0, ...extra
  });
  t.after(async () => { await remote.close(); h.close(); });
  return { ...h, remote, servers, state };
}

describe("address ranges", () => {
  test("Tailscale is 100.64.0.0/10 and nothing else", () => {
    for (const a of ["100.64.0.0", "100.64.0.1", "100.100.100.100", "100.127.255.255", TAILNET]) assert.equal(isTailscaleAddress(a), true, a);
    for (const a of ["100.63.255.255", "100.128.0.0", "100.0.0.1", "10.64.0.1", "101.64.0.1", "192.168.1.1", "1100.64.0.1",
      "100.64.0", "100.64.0.1.5", "100.64.0.256", "100.64.0.x", " 100.64.0.1", "", null, undefined, 100, "fd7a:115c:a1e0::1"]) {
      assert.equal(isTailscaleAddress(a), false, String(a));
    }
  });

  test("private networks are 10/8, 172.16/12 and 192.168/16", () => {
    for (const a of ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255"]) assert.equal(isPrivateLanAddress(a), true, a);
    for (const a of ["9.255.255.255", "11.0.0.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "192.169.1.1", "169.254.10.10",
      "127.0.0.1", "100.64.0.1", "8.8.8.8", "203.0.113.7", "0.0.0.0", "255.255.255.255", "", null, "::1", "10.0.0"]) {
      assert.equal(isPrivateLanAddress(a), false, String(a));
    }
  });
});

describe("addresses()", () => {
  test("Tailscale first, then the local network; loopback, IPv6 and everything else left out", t => {
    const r = rig(t);
    assert.deepEqual(r.remote.addresses(), [
      { kind: "tailscale", address: TAILNET, url: `http://${TAILNET}:8787` },
      { kind: "lan", address: "192.168.1.23", url: "http://192.168.1.23:8787" }
    ]);
  });

  test("link-local, public, carrier and internal addresses are never offered", t => {
    const r = rig(t, {
      table: {
        lo: [v4("127.0.0.1", { internal: true }), v4("10.9.9.9", { internal: true })],
        eth0: [v4("169.254.7.7"), v4("203.0.113.7"), v4("8.8.8.8"), v6("2001:db8::1"), v4("100.128.0.1"), v4("172.32.0.1")],
        eth1: [v4("10.0.0.5")],
        broken: null,
        odd: [null, {}, { family: "IPv4" }, { address: "not-an-ip", family: "IPv4", internal: false }]
      }
    });
    assert.deepEqual(r.remote.addresses(), [{ kind: "lan", address: "10.0.0.5", url: "http://10.0.0.5:8787" }]);
  });

  test("older Node reports family as the number 4", t => {
    const r = rig(t, { table: { tailscale0: [{ address: "100.70.1.2", family: 4, internal: false }], eth0: [{ address: "fe80::1", family: 6, internal: false }] } });
    assert.deepEqual(r.remote.addresses().map(a => a.address), ["100.70.1.2"]);
  });

  test("each address once; virtual adapters last; the adapter named Tailscale first; a carrier's 100.64 address left out", t => {
    const r = rig(t, {
      table: {
        "vEthernet (WSL (Hyper-V firewall))": [v4("172.18.208.1")],
        "docker0": [v4("172.17.0.1")],
        "Cellular": [v4("100.80.1.1")],
        "utun5": [v6("fd7a:115c:a1e0::5"), v4("100.72.9.9")],
        "Ethernet": [v4("10.0.0.5"), v4("10.0.0.5")],
        "Tailscale": [v4(TAILNET)],
        "Wi-Fi": [v4("192.168.1.23")]
      }
    });
    assert.deepEqual(r.remote.addresses().map(a => `${a.kind} ${a.address}`), [
      `tailscale ${TAILNET}`, "tailscale 100.72.9.9", "lan 10.0.0.5", "lan 192.168.1.23", "lan 172.18.208.1", "lan 172.17.0.1"
    ]);
  });

  test("nothing found → an empty list; a failing lookup is logged, not thrown", t => {
    const r = rig(t, { table: {} });
    assert.deepEqual(r.remote.addresses(), []);
    r.state.table = null;
    assert.deepEqual(r.remote.addresses(), []);

    const h = setup();
    const remote = createRemote({ store: h.store, port: 8787, handler: hello, log: h.log, networkInterfaces: () => { throw new Error("uv_interface_addresses failed"); }, recheckMs: 0 });
    t.after(async () => { await remote.close(); h.close(); });
    assert.deepEqual(remote.addresses(), []);
    assert.ok(h.logged.some(line => /uv_interface_addresses failed/.test(line)));
  });

  test("the port may be a function, for a server whose port is only known after it starts", t => {
    let port = 0;
    const r = rig(t, { port: () => port });
    assert.deepEqual(r.remote.addresses().map(a => a.url), ["", ""], "no port yet → no link to hand out");
    port = 51234;
    assert.deepEqual(r.remote.addresses().map(a => a.url), [`http://${TAILNET}:51234`, "http://192.168.1.23:51234"]);
  });

  test("createRemote needs the store and the handler", () => {
    assert.throws(() => createRemote({ handler: hello }), /store/);
    assert.throws(() => createRemote({ store: new EventEmitter() }), /handler/);
  });
});

describe("apply(): which listener is open", () => {
  test("phone access off (or never set) → nothing is opened", async t => {
    const r = rig(t);
    await r.remote.apply();
    assert.equal(r.servers.made.length, 0);
    assert.deepEqual(r.remote.status(), { enabled: false, bind: "tailscale", listening: [], message: "" });
    assert.deepEqual(r.remote.reachable(), []);

    r.store.setSetting("remote", { enabled: false, bind: "lan" });
    await r.remote.apply();
    assert.equal(r.servers.made.length, 0);
    assert.deepEqual(r.remote.status(), { enabled: false, bind: "lan", listening: [], message: "" });
  });

  test("on with Tailscale → one listener, bound to the Tailscale address only", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    await r.remote.apply();
    assert.deepEqual(r.servers.made.map(s => s.asked), [{ host: TAILNET, port: 8787 }]);
    assert.deepEqual(r.remote.status(), { enabled: true, bind: "tailscale", listening: [TAILNET], message: "" });
    assert.deepEqual(r.remote.reachable(), [{ kind: "tailscale", address: TAILNET, url: `http://${TAILNET}:8787` }],
      "the local-network address is not served, so it is not offered for pairing");

    await r.remote.apply();
    await r.remote.apply();
    assert.equal(r.servers.made.length, 1, "applying again changes nothing");
  });

  test("the default is Tailscale: only the exact value \"lan\" opens wider", async t => {
    for (const payload of [{ enabled: true }, { enabled: true, bind: "LAN" }, { enabled: true, bind: "all" }, { enabled: true, bind: true },
      { enabled: true, bind: "0.0.0.0" }, { enabled: true, bind: null }, { enabled: true, bind: ["lan"] }]) {
      const r = rig(t);
      r.store.setSetting("remote", payload);
      await r.remote.apply();
      assert.deepEqual(r.servers.made.map(s => s.asked.host), [TAILNET], JSON.stringify(payload));
      assert.equal(r.remote.status().bind, "tailscale");
    }
  });

  test("only the exact value true switches it on", async t => {
    for (const payload of [{ enabled: "true" }, { enabled: 1 }, { enabled: "yes", bind: "lan" }, { bind: "lan" }, null, "on", [true], 1]) {
      const r = rig(t);
      r.store.setSetting("remote", payload);
      await r.remote.apply();
      assert.equal(r.servers.made.length, 0, JSON.stringify(payload));
      assert.equal(r.remote.status().enabled, false);
    }
  });

  test("on, but Tailscale is not running → nothing is opened and status says so; it never falls back to the whole network", async t => {
    const r = rig(t, { table: { "Wi-Fi": [v4("192.168.1.23")], "Ethernet": [v4("10.0.0.5")] } });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.equal(r.servers.made.length, 0);
    const status = r.remote.status();
    assert.deepEqual({ enabled: status.enabled, bind: status.bind, listening: status.listening }, { enabled: true, bind: "tailscale", listening: [] });
    assert.match(status.message, /Tailscale isn't running/);
    assert.match(status.message, /^[A-Z].*\.$/);
    assert.deepEqual(r.remote.reachable(), []);
  });

  test("\"lan\", chosen explicitly → a listener on each address found (never 0.0.0.0), and every one is reachable", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.deepEqual(r.servers.made.map(s => s.asked), [{ host: TAILNET, port: 8787 }, { host: "192.168.1.23", port: 8787 }]);
    assert.deepEqual(r.remote.status(), { enabled: true, bind: "lan", listening: [TAILNET, "192.168.1.23"], message: "" });
    assert.deepEqual(r.remote.reachable().map(a => a.address), [TAILNET, "192.168.1.23"]);
  });

  test("\"lan\" works without Tailscale", async t => {
    const r = rig(t, { table: { "Wi-Fi": [v4("192.168.1.23")] } });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.deepEqual(r.remote.status().listening, ["192.168.1.23"]);
    assert.equal(r.remote.status().message, "");
  });

  test("changing the choice closes what is no longer allowed, and keeps open only what the new choice allows", async t => {
    const r = rig(t);
    const state = () => r.servers.made.map(s => [s.asked.host, s.listening]);
    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    await r.remote.apply();
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.deepEqual(state(), [[TAILNET, true], ["192.168.1.23", true]], "the Tailscale listener is kept, the local network added");

    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    await r.remote.apply();
    assert.deepEqual(state(), [[TAILNET, true], ["192.168.1.23", false]]);
    assert.equal(r.servers.made[1].cut, true, "open connections on the closed listener are cut");
    assert.equal(r.servers.open().length, 1);

    r.store.setSetting("remote", { enabled: false, bind: "tailscale" });
    await r.remote.apply();
    assert.equal(r.servers.open().length, 0);
    assert.equal(r.servers.made[0].cut, true);
    assert.deepEqual(r.remote.status().listening, []);
  });

  test("it follows the setting by itself: no apply() call needed after a change", async t => {
    const r = rig(t);
    await r.remote.apply();
    r.store.setSetting("remote", { enabled: true });
    await until(() => r.remote.status().listening.length === 1, "the listener to open after the setting changed");
    r.store.setSetting("weights", { career: 3 });
    r.store.setSetting("remote", { enabled: false });
    await until(() => r.remote.status().listening.length === 0, "the listener to close after the setting changed");
    assert.equal(r.servers.made.length, 1, "another setting changing does not disturb it");
  });

  test("a client's row write (the app's own save path) is followed too", async t => {
    const r = rig(t);
    r.store.putSettingRow({ key: "remote", payload: { enabled: true }, updated_at: "2026-12-08T11:00:00.000Z" });
    await until(() => r.remote.status().listening.length === 1, "the listener to open");
  });

  test("several changes in a row end in the last one's state", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    r.store.setSetting("remote", { enabled: false });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.equal(r.servers.open().length, 2);
    assert.deepEqual(r.remote.status().listening, [TAILNET, "192.168.1.23"]);
  });

  test("Tailscale starting later is picked up by the re-check", async t => {
    const r = rig(t, { table: { "Wi-Fi": [v4("192.168.1.23")] }, recheckMs: 15 });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.deepEqual(r.remote.status().listening, []);
    r.state.table = TABLE;
    await until(() => r.remote.status().listening.length === 1, "the re-check to find Tailscale");
    assert.equal(r.remote.status().message, "");

    r.state.table = { "Wi-Fi": [v4("192.168.1.23")] };
    await until(() => r.remote.status().listening.length === 0, "the listener to close once Tailscale is gone");
    assert.match(r.remote.status().message, /Tailscale isn't running/);
  });

  test("while a listener is still closing, the status already says why", async t => {
    // Servers whose close finishes only when the test says so: the moment
    // between "forgotten" and "closed" is what a phone's panel can read.
    const servers = fakeServers();
    const held = [];
    const make = servers.createServer;
    servers.createServer = handler => {
      const s = make(handler);
      s.close = cb => { s.listening = false; s.closed = true; held.push(() => { s.emit("close"); cb?.(); }); return s; };
      return s;
    };
    const r = rig(t, { servers });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.deepEqual(r.remote.status().listening, [TAILNET]);

    r.state.table = { "Wi-Fi": [v4("192.168.1.23")] };
    const applied = r.remote.apply();
    try {
      await until(() => held.length === 1, "the listener to start closing");
      assert.deepEqual(r.remote.status().listening, []);
      assert.match(r.remote.status().message, /Tailscale isn't running/);
    } finally {
      // Always let the close finish, or a failure here would hang shutdown.
      held.splice(0).forEach(finish => finish());
    }
    await applied;
    assert.deepEqual(r.remote.status().listening, []);
    assert.match(r.remote.status().message, /Tailscale isn't running/);
  });

  test("a new Tailscale address moves the listener", async t => {
    const r = rig(t, { recheckMs: 15 });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    r.state.table = { Tailscale: [v4("100.99.98.97")] };
    await until(() => r.remote.status().listening[0] === "100.99.98.97", "the listener to move");
    assert.equal(r.servers.open().length, 1);
  });

  test("the main server's port is not known yet → nothing opens (never a random port), and status says why", async t => {
    let port = 0;
    const r = rig(t, { port: () => port });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.equal(r.servers.made.length, 0);
    assert.match(r.remote.status().message, /finished starting/);
    port = 8787;
    await r.remote.apply();
    assert.deepEqual(r.servers.made.map(s => s.asked), [{ host: TAILNET, port: 8787 }, { host: "192.168.1.23", port: 8787 }]);
    assert.equal(r.remote.status().message, "");
  });

  test("a setting that cannot be read counts as off", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.equal(r.servers.open().length, 1);
    r.store.getSetting = () => { throw new Error("database is closed"); };
    await r.remote.apply();
    assert.equal(r.servers.open().length, 0);
    assert.equal(r.remote.status().enabled, false);
  });

  for (const [code, pattern] of [["EADDRINUSE", /another program is already using port 8787/], ["EADDRNOTAVAIL", /no longer has the address/],
    ["EACCES", /didn't allow Job Hound to use port 8787/], ["EWHATEVER", /can't connect \(EWHATEVER\)/]]) {
    test(`${code} is reported in status, never thrown`, async t => {
      const r = rig(t, { servers: fakeServers({ failWith: code }) });
      r.store.setSetting("remote", { enabled: true });
      await assert.doesNotReject(r.remote.apply());
      const status = r.remote.status();
      assert.deepEqual(status.listening, []);
      assert.match(status.message, pattern);
      assert.match(status.message, /^Phones and other computers can't connect/);
      assert.deepEqual(r.remote.reachable(), []);
    });
  }

  test("the problem sentence goes away when phone access is switched off", async t => {
    const r = rig(t, { servers: fakeServers({ failWith: "EADDRINUSE" }) });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.notEqual(r.remote.status().message, "");
    r.store.setSetting("remote", { enabled: false });
    await r.remote.apply();
    assert.equal(r.remote.status().message, "");
  });

  test("with phone access off from the start nothing is logged (the start-up banner already says so); switching it off is", async t => {
    const r = rig(t);
    await r.remote.apply();
    await r.remote.apply();
    assert.deepEqual(r.logged.filter(line => /^remote:/.test(line)), [], r.logged.join("\n"));

    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    r.store.setSetting("remote", { enabled: false });
    await r.remote.apply();
    const lines = r.logged.filter(line => /^remote:/.test(line));
    assert.equal(lines.length, 2, lines.join("\n"));
    assert.match(lines[0], /listening on/);
    assert.equal(lines[1], "remote: phones and other computers: off");
  });

  test("the log says what changed once, not on every re-check", async t => {
    const r = rig(t, { table: {}, recheckMs: 5 });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    for (let i = 0; i < 6; i++) await r.remote.apply();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(r.logged.filter(line => /Tailscale isn't running/.test(line)).length, 1);
  });
});

describe("apply(): a real listener on 127.0.0.1", () => {
  test("opens on the main port with the same handler, and closes when phone access is switched off", async t => {
    const port = await freePort();
    const servers = loopbackServers();
    const seen = [];
    const handler = (req, res) => { seen.push(req.url); hello(req, res); };
    const r = rig(t, { port, servers, handler });

    await assert.rejects(call(port, "GET", "/before"), /ECONNREFUSED/);

    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.deepEqual(servers.asked, [{ host: TAILNET, port }], "asked for the Tailscale address, not for every network");
    assert.deepEqual(r.remote.status(), { enabled: true, bind: "tailscale", listening: [TAILNET], message: "" });
    assert.equal(servers.servers[0].address().address, "127.0.0.1");
    assert.equal(servers.servers[0].address().port, port);

    const answer = await call(port, "GET", "/api/health");
    assert.equal(answer.status, 200);
    assert.equal(answer.text, "hello /api/health");
    assert.deepEqual(seen, ["/api/health"]);

    r.store.setSetting("remote", { enabled: false });
    await r.remote.apply();
    assert.equal(servers.servers[0].listening, false);
    await assert.rejects(call(port, "GET", "/after"), /ECONNREFUSED/);
    assert.deepEqual(r.remote.status(), { enabled: false, bind: "tailscale", listening: [], message: "" });

    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.equal((await call(port, "GET", "/again")).text, "hello /again", "and it can be switched on again");
  });

  test("a port that is already taken (EADDRINUSE) is reported in a sentence; apply() does not throw", async t => {
    const squatter = http.createServer((req, res) => res.end("someone else"));
    await new Promise(resolve => squatter.listen({ host: "127.0.0.1", port: 0 }, resolve));
    t.after(() => closeServer(squatter));
    const port = squatter.address().port;

    const r = rig(t, { port, servers: loopbackServers() });
    r.store.setSetting("remote", { enabled: true });
    await assert.doesNotReject(r.remote.apply());
    const status = r.remote.status();
    assert.deepEqual(status.listening, []);
    assert.match(status.message, new RegExp(`another program is already using port ${port}`));
    assert.equal((await call(port, "GET", "/")).text, "someone else", "the other program is left alone");

    // Once the port is free, the next apply opens it.
    await closeServer(squatter);
    await r.remote.apply();
    assert.deepEqual(r.remote.status().listening, [TAILNET]);
    assert.equal(r.remote.status().message, "");
  });

  // The timeout turns a regression (close() waiting for ever on the open
  // stream) into a quick failure instead of a hung test run.
  test("switching off cuts connections that are still open (a phone's live event stream)", { timeout: 5000 }, async t => {
    // Registered before the rig's own cleanup, so it runs first: if the
    // listener failed to cut the stream, the test's own end of it is closed
    // here and cannot keep the test process alive.
    let client = null;
    t.after(() => client?.destroy());
    const port = await freePort();
    const servers = loopbackServers();
    // A response that never ends, like the SSE feed.
    const handler = (req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": hello\n\n"); };
    const r = rig(t, { port, servers, handler });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();

    const ended = new Promise(resolve => {
      const req = client = http.get({ host: "127.0.0.1", port, path: "/api/events", agent: false }, res => {
        res.on("data", () => {});
        res.on("close", () => resolve("closed"));
        res.on("error", () => resolve("closed"));
      });
      req.on("error", () => resolve("closed"));
    });
    await until(() => new Promise(resolve => servers.servers[0].getConnections((err, n) => resolve(n === 1))), "the stream to connect");

    r.store.setSetting("remote", { enabled: false });
    await r.remote.apply();
    assert.equal(await ended, "closed");
    assert.equal(servers.servers[0].listening, false);
  });

  test("close() shuts the listener, stops following the setting, and can be called twice", async t => {
    const port = await freePort();
    const servers = loopbackServers();
    const r = rig(t, { port, servers, recheckMs: 10 });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.equal((await call(port, "GET", "/")).status, 200);

    await r.remote.close();
    await assert.rejects(call(port, "GET", "/"), /ECONNREFUSED/);
    assert.deepEqual(r.remote.status().listening, []);
    assert.equal(r.store.listenerCount("setting"), 0);

    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(servers.servers.length, 1, "nothing is opened after close()");
    await assert.rejects(call(port, "GET", "/"), /ECONNREFUSED/);
    await r.remote.close();
  });

  test("close() while a listener is still opening leaves nothing open", async t => {
    const port = await freePort();
    const servers = loopbackServers();
    const r = rig(t, { port, servers });
    r.store.setSetting("remote", { enabled: true });
    const applying = r.remote.apply();
    // A few promise turns: enough for the listener to be asked for, not for it to be up.
    for (let i = 0; i < 3; i++) await Promise.resolve();
    assert.equal(servers.servers.length, 1, "the listener was already being opened");
    const closing = r.remote.close();
    await Promise.all([applying, closing]);
    assert.ok(servers.servers.every(s => !s.listening));
    await assert.rejects(call(port, "GET", "/"), /ECONNREFUSED/);
  });

  test("close() before the first apply() has run opens nothing at all", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true });
    const applying = r.remote.apply();
    const closing = r.remote.close();
    await Promise.all([applying, closing]);
    assert.equal(r.servers.open().length, 0);
  });
});
