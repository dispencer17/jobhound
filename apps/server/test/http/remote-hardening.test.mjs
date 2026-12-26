// Phone access, probed for the ways it could listen wider than the user chose
// or keep running after shutdown.
//
// Nothing here binds a real network address: every listener is either a
// recording fake or a real one moved onto 127.0.0.1 by the injected
// createServer, the same way remote-listener.test.mjs does it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";

import { createRemote, isTailscaleV6Address } from "../../src/http/remote.mjs";
import { setup, freePort, call, until, TAILNET } from "./auth-helpers.mjs";

const v4 = (address, extra = {}) => ({ address, family: "IPv4", internal: false, netmask: "255.255.255.0", ...extra });
const v6 = (address, extra = {}) => ({ address, family: "IPv6", internal: false, ...extra });

const TABLE = {
  "Wi-Fi": [v6("fe80::1234"), v4("192.168.1.23")],
  "Tailscale": [v6("fd7a:115c:a1e0::9"), v4(TAILNET, { netmask: "255.255.255.255" })]
};

/** Servers that only record what they were asked to do. `failFor` maps an address to an error code. */
function fakeServers({ failFor = {} } = {}) {
  const made = [];
  const createServer = () => {
    const s = new EventEmitter();
    s.listening = false;
    s.listen = (opts, cb) => {
      s.asked = { host: opts.host, port: opts.port };
      setImmediate(() => {
        const code = failFor[opts.host];
        if (code) return s.emit("error", Object.assign(new Error(`listen ${code}`), { code }));
        s.listening = true;
        cb();
      });
      return s;
    };
    s.close = cb => { s.listening = false; setImmediate(() => { s.emit("close"); cb?.(); }); return s; };
    s.closeAllConnections = () => { s.cut = true; };
    made.push(s);
    return s;
  };
  const open = () => made.filter(s => s.listening).map(s => s.asked.host);
  return { made, createServer, open };
}

function rig(t, { table = TABLE, port = 8787, servers = fakeServers(), ...extra } = {}) {
  const h = setup();
  const state = { table, reads: 0 };
  const remote = createRemote({
    store: h.store, port, log: h.log,
    handler: (req, res) => { res.writeHead(200); res.end("hello"); },
    networkInterfaces: () => { state.reads++; return state.table; },
    createServer: servers.createServer, recheckMs: 0, ...extra
  });
  t.after(async () => { await remote.close(); h.close(); });
  return { ...h, remote, servers, state };
}

describe("Tailscale's address range is shared: only Tailscale's own adapter counts", () => {
  test("a mobile carrier's 100.64.0.0/10 address is not Tailscale: nothing opens, and status says Tailscale is missing", async t => {
    const r = rig(t, { table: { "Wi-Fi": [v4("192.168.1.23")], "Cellular": [v4("100.72.9.9", { netmask: "255.192.0.0" })] } });
    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    await r.remote.apply();
    assert.deepEqual(r.servers.made.map(s => s.asked), [], "never the carrier's network");
    assert.match(r.remote.status().message, /Tailscale isn't running/);
    assert.ok(!r.remote.addresses().some(a => a.address === "100.72.9.9"), "not offered as a Tailscale address either");
  });

  test("other VPNs in the same range (WARP, Netbird) are not Tailscale", async t => {
    const r = rig(t, { table: { "CloudflareWARP": [v4("100.96.0.5", { netmask: "255.255.255.255" })], "wt0": [v4("100.88.1.2")], "utun4": [v4("100.70.0.9")] } });
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.deepEqual(r.servers.made.length, 0);
    assert.deepEqual(r.remote.addresses(), []);
  });

  test("Tailscale's adapter is known by its name or by Tailscale's own IPv6 address beside it (macOS calls it utunN)", async t => {
    const r = rig(t, {
      table: {
        "utun3": [v6("fe80::1"), v4("100.70.0.9")],                        // some other VPN
        "utun7": [v6("fd7a:115c:a1e0:ab12:4843:cd96:6258:b240"), v4("100.101.7.7", { netmask: "255.255.255.255" })],
        "Wi-Fi": [v4("192.168.1.23")]
      }
    });
    assert.deepEqual(r.remote.addresses().map(a => `${a.kind} ${a.address}`), ["tailscale 100.101.7.7", "lan 192.168.1.23"]);
    r.store.setSetting("remote", { enabled: true });
    await r.remote.apply();
    assert.deepEqual(r.servers.open(), ["100.101.7.7"]);
  });

  test("Linux and Windows names count whatever their case: tailscale0, Tailscale", t => {
    const r = rig(t, { table: { tailscale0: [v4("100.70.1.2")], "Tailscale 2": [v4("100.70.1.3")] } });
    assert.deepEqual(r.remote.addresses().map(a => a.address), ["100.70.1.2", "100.70.1.3"]);
  });

  test("isTailscaleV6Address is exactly fd7a:115c:a1e0::/48", () => {
    for (const a of ["fd7a:115c:a1e0::9", "FD7A:115C:A1E0::1", "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240", "fd7a:115c:a1e0::"]) assert.equal(isTailscaleV6Address(a), true, a);
    for (const a of ["fd7a:115c:a1e1::9", "fd7a:115c::9", "fe80::1", "fd7a:115c:a1e00::1", "xfd7a:115c:a1e0::1", "", null, undefined, 100]) assert.equal(isTailscaleV6Address(a), false, String(a));
  });
});

describe("\"lan\": one listener per address found, never the wildcard", () => {
  test("each Tailscale and local-network address gets its own listener on the main port; 0.0.0.0 is never asked for", async t => {
    const r = rig(t, {
      table: {
        ...TABLE,
        "Ethernet": [v4("10.0.0.5"), v4("203.0.113.7"), v4("169.254.7.7")],
        "Cellular": [v4("100.72.9.9")]
      }
    });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    // Why not 0.0.0.0: Linux refuses a wildcard listener on a port the main
    // 127.0.0.1 listener already holds, and the wildcard would also answer on
    // public, link-local and carrier addresses nobody chose.
    assert.deepEqual(r.servers.made.map(s => s.asked), [
      { host: TAILNET, port: 8787 }, { host: "192.168.1.23", port: 8787 }, { host: "10.0.0.5", port: 8787 }
    ]);
    assert.deepEqual(r.remote.status(), { enabled: true, bind: "lan", listening: [TAILNET, "192.168.1.23", "10.0.0.5"], message: "" });
    assert.deepEqual(r.remote.reachable().map(a => a.url), [`http://${TAILNET}:8787`, "http://192.168.1.23:8787", "http://10.0.0.5:8787"]);
  });

  test("no local network at all → nothing opens, and status says what to do", async t => {
    const r = rig(t, { table: {} });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.equal(r.servers.made.length, 0);
    assert.match(r.remote.status().message, /^This is switched on, but .*network.*\.$/);
  });

  test("joining a network, changing it and leaving it is followed by the re-check", async t => {
    const r = rig(t, { table: {}, recheckMs: 10 });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    r.state.table = { "Wi-Fi": [v4("192.168.1.23")] };
    await until(() => r.remote.status().listening.join() === "192.168.1.23", "the new network to be served");
    assert.equal(r.remote.status().message, "");
    r.state.table = { "Wi-Fi": [v4("10.1.1.4")] };
    await until(() => r.remote.status().listening.join() === "10.1.1.4", "the listener to follow the new address");
    assert.deepEqual(r.servers.open(), ["10.1.1.4"], "the old address is no longer served");
    r.state.table = {};
    await until(() => r.remote.status().listening.length === 0, "the listener to close when the network is gone");
    assert.deepEqual(r.servers.open(), []);
  });

  test("switching between the two choices leaves open exactly what the new choice allows", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.deepEqual(r.servers.open(), [TAILNET, "192.168.1.23"]);

    r.store.setSetting("remote", { enabled: true, bind: "tailscale" });
    await r.remote.apply();
    assert.deepEqual(r.servers.open(), [TAILNET], "the local network is closed at once");
    assert.equal(r.servers.made.find(s => s.asked.host === "192.168.1.23").cut, true, "and its open connections cut");

    r.store.setSetting("remote", { enabled: false, bind: "lan" });
    await r.remote.apply();
    assert.deepEqual(r.servers.open(), []);
  });

  test("one address that cannot be used does not stop the others; status says why", async t => {
    const r = rig(t, { servers: fakeServers({ failFor: { "192.168.1.23": "EADDRINUSE" } }) });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await assert.doesNotReject(r.remote.apply());
    assert.deepEqual(r.remote.status().listening, [TAILNET]);
    assert.match(r.remote.status().message, /another program is already using port 8787/);
    assert.deepEqual(r.remote.reachable().map(a => a.address), [TAILNET], "only what is really served goes into a pairing link");
  });

  test("an address that has gone away is reported as a network problem, not a Tailscale one", async t => {
    const r = rig(t, { table: { "Wi-Fi": [v4("192.168.1.23")] }, servers: fakeServers({ failFor: { "192.168.1.23": "EADDRNOTAVAIL" } }) });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    const { message } = r.remote.status();
    assert.match(message, /no longer has the address/);
    assert.ok(!/Tailscale/.test(message), message);
  });

  test("a pairing link follows Tailscale first even when its listener opened after the local network's", async t => {
    const r = rig(t, { table: { "Wi-Fi": [v4("192.168.1.23")] }, recheckMs: 10 });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    r.state.table = TABLE;
    await until(() => r.remote.status().listening.length === 2, "Tailscale to be served too");
    assert.equal(r.remote.reachable()[0].address, TAILNET);
    assert.deepEqual(r.remote.status().listening, [TAILNET, "192.168.1.23"]);
  });
});

describe("shutdown", () => {
  test("close() while apply() is still opening leaves no re-check timer behind", async t => {
    // The timer is unref'd, so a leak would not hang the process; it would
    // fire for ever after shutdown. Watch the timers themselves.
    const made = new Set();
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = (...args) => { const id = realSet(...args); made.add(id); return id; };
    globalThis.clearInterval = id => { made.delete(id); return realClear(id); };
    t.after(() => { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; for (const id of made) realClear(id); });

    const r = rig(t, { recheckMs: 5 });
    r.store.setSetting("remote", { enabled: true });
    const applying = r.remote.apply();
    await Promise.resolve();
    const closing = r.remote.close();
    await Promise.all([applying, closing]);
    assert.deepEqual(r.servers.open(), []);
    assert.equal(made.size, 0, "every re-check timer was cleared");
    const reads = r.state.reads;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(r.state.reads, reads, "nothing looks at the network after close()");
  });

  test("close() while the first of several listeners is opening: the rest are never opened at all", async t => {
    const r = rig(t);
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    const applying = r.remote.apply();
    for (let i = 0; i < 3; i++) await Promise.resolve();
    assert.equal(r.servers.made.length, 1, "the first listener was already being opened");
    await Promise.all([applying, r.remote.close()]);
    assert.equal(r.servers.made.length, 1, "nothing new is opened once shutdown has begun");
    assert.deepEqual(r.servers.open(), []);
  });

  test("a real listener per address, all closed by close()", async t => {
    const port = await freePort();
    // Two addresses, two real listeners: one on 127.0.0.1, one recorded only
    // (a second real one could not share 127.0.0.1:port).
    const servers = fakeServers();
    const real = [];
    const createServer = handler => {
      if (real.length) return servers.createServer(handler);
      const s = http.createServer(handler);
      const listen = s.listen.bind(s);
      s.listen = (opts, cb) => listen({ ...opts, host: "127.0.0.1" }, cb);
      real.push(s);
      return s;
    };
    const r = rig(t, { port, servers: { createServer } });
    r.store.setSetting("remote", { enabled: true, bind: "lan" });
    await r.remote.apply();
    assert.equal(r.remote.status().listening.length, 2);
    assert.equal((await call(port, "GET", "/")).text, "hello");
    await r.remote.close();
    await assert.rejects(call(port, "GET", "/"), /ECONNREFUSED/);
    assert.deepEqual(servers.open(), []);
    assert.deepEqual(r.remote.status().listening, []);
  });
});
