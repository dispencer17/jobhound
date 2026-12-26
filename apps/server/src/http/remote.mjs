// "Phones and other computers" (phone access, in this code's own words): find
// this computer's reachable addresses and, when the user switched it on, open
// extra listeners for paired devices. What is said of a phone in these
// comments holds for another computer too.
//
// The main listener stays on 127.0.0.1 and is never touched here. The extra
// ones are bound as narrowly as the user's choice allows:
//   * "tailscale" (the default): one listener, on the Tailscale address only,
//     so only devices in the user's own private Tailscale network can even
//     open a connection;
//   * "lan": one listener on each address this computer has on a private
//     network (and on Tailscale). That includes cafe and hotel Wi-Fi, so it
//     happens only when the setting says "lan" outright.
// "lan" is deliberately NOT one listener on 0.0.0.0. Linux refuses a wildcard
// listener on a port the main 127.0.0.1 listener already holds (EADDRINUSE,
// which would be blamed on "another program"), and the wildcard would also
// answer on public, link-local and mobile-carrier addresses nobody chose.
// If Tailscale was asked for and is not running, nothing is opened. Quietly
// listening wider than the user chose would be the one unforgivable outcome.
//
// Requests on the extra listeners go through the same handler. They arrive
// from a non-loopback address, so http/auth.mjs never treats them as trusted:
// they need a paired cookie. They are also the only way a phone gets in: a
// connection from this computer is never taken for a phone.
import http from "node:http";
import os from "node:os";

const RECHECK_MS = 30 * 1000;

// Network adapters that exist only inside this computer (virtual machines,
// containers). They have private addresses, but no phone can reach them, so
// they are listed last and never become the QR code's address.
const VIRTUAL_ADAPTER = /^(vEthernet|veth|virbr|vmnet|vboxnet|docker|br-)|WSL|Hyper-V|VirtualBox|VMware/i;

// Tailscale's adapter is called "Tailscale" on Windows and "tailscale0" on
// Linux. On macOS it is a "utunN" like every other VPN, but every Tailscale
// adapter also carries an IPv6 address from Tailscale's own range.
const TAILSCALE_NAME = /tailscale/i;
const TAILSCALE_V6 = /^fd7a:115c:a1e0:/i;

const STARTING = "Phones and other computers can connect once Job Hound itself has finished starting.";
const NO_TAILSCALE = "This is switched on, but Tailscale isn't running on this computer, so no phone or other computer can connect yet. " +
  "Start Tailscale and Job Hound will notice within a minute.";
const NO_NETWORK = "This is switched on, but this computer isn't connected to a network that a phone or another computer could use. " +
  "Connect it to your Wi-Fi or local network and Job Hound will notice within a minute.";

function octets(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(address ?? ""));
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every(n => n <= 255) ? parts : null;
}

/** 100.64.0.0/10: the range Tailscale hands its addresses out from. */
export function isTailscaleAddress(address) {
  const o = octets(address);
  return Boolean(o) && o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

/** fd7a:115c:a1e0::/48: the IPv6 range only Tailscale hands out. */
export const isTailscaleV6Address = address => typeof address === "string" && TAILSCALE_V6.test(address);

/** The private home and office ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16. */
export function isPrivateLanAddress(address) {
  const o = octets(address);
  if (!o) return false;
  return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
}

function failureSentence(err, target) {
  const code = err?.code || "";
  if (code === "EADDRINUSE") {
    return `Phones and other computers can't connect, because another program is already using port ${target.port}. ` +
      "Close that program, then switch this off and on again.";
  }
  if (code === "EADDRNOTAVAIL") {
    return "Phones and other computers can't connect, because this computer no longer has the address it was going to use. " +
      (target.kind === "tailscale"
        ? "Check that Tailscale is running; Job Hound will try again by itself."
        : "Check that this computer is still connected to the network; Job Hound will try again by itself.");
  }
  if (code === "EACCES") {
    return `Phones and other computers can't connect, because this computer didn't allow Job Hound to use port ${target.port}. ` +
      "Check your firewall or security software, then switch this off and on again.";
  }
  return `Phones and other computers can't connect (${code || err?.message || "unknown problem"}). Switch this off and on again to retry.`;
}

/**
 * @param {object} deps
 * @param {object} deps.store                     core/store.mjs (setting "remote", "setting" events)
 * @param {number | (() => number)} deps.port     the main listener's port; a function when it is only known after start
 * @param {(req, res) => void} deps.handler       the same request handler the main listener uses
 * @param {(line: string) => void} [deps.log]
 * @param {() => object} [deps.networkInterfaces]
 * @param {(handler) => import("node:http").Server} [deps.createServer]   how each phone listener is made; app.mjs passes
 *        createHttpServer so phone uploads get the same request and header timeouts as the main listener
 * @param {number} [deps.recheckMs]               how often to look again while phone access is on (0 = never)
 */
export function createRemote({
  store, port, handler, log = () => {}, networkInterfaces = os.networkInterfaces,
  createServer = http.createServer, recheckMs = RECHECK_MS
} = {}) {
  if (!store) throw new TypeError("createRemote needs the store.");
  if (typeof handler !== "function") throw new TypeError("createRemote needs the request handler.");

  // The extra listeners now open: address → { server, port }. At most one
  // under "tailscale"; one per address under "lan".
  const listeners = new Map();
  let message = "";         // why phone access is on but not (fully) working, as a sentence
  // What the log last said. It starts as "off" because the start-up banner
  // already says whether phone access is on: a second line saying "off" at
  // every start is noise. Switching it off later is still logged.
  let lastLogged = "off";
  let timer = null;
  let closed = false;
  let queue = Promise.resolve();

  const portNow = () => {
    const p = Number(typeof port === "function" ? port() : port);
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : 0;
  };

  function wanted() {
    let payload = null;
    try { payload = store.getSetting("remote", null); }
    catch (err) { log(`remote: couldn't read the setting for phones and other computers: ${err?.message || err}`); }
    const p = payload && typeof payload === "object" ? payload : {};
    // Anything that is not exactly `true` / "lan" means the safer choice.
    return { enabled: p.enabled === true, bind: p.bind === "lan" ? "lan" : "tailscale" };
  }

  function addresses() {
    let table = {};
    try { table = networkInterfaces() || {}; }
    catch (err) { log(`remote: couldn't read this computer's network addresses: ${err?.message || err}`); }
    const p = portNow();
    const seen = new Set();
    const groups = { tailscaleNamed: [], tailscale: [], lan: [], lanVirtual: [] };
    for (const [name, raw] of Object.entries(table || {})) {
      const entries = Array.isArray(raw) ? raw : [];
      // 100.64.0.0/10 is not Tailscale's alone: mobile carriers hand it out
      // and other VPNs (Cloudflare WARP, Netbird) use it too. Listening there
      // would open Job Hound to a carrier's network, so an address in that
      // range counts only on an adapter that is clearly Tailscale's.
      const named = TAILSCALE_NAME.test(name);
      const tailscaleAdapter = named || entries.some(e => e && !e.internal && isTailscaleV6Address(e.address));
      for (const entry of entries) {
        if (!entry || entry.internal || !(entry.family === "IPv4" || entry.family === 4)) continue;
        const address = String(entry.address || "");
        if (seen.has(address)) continue;
        if (isTailscaleAddress(address)) {
          if (!tailscaleAdapter) continue;
          seen.add(address);
          (named ? groups.tailscaleNamed : groups.tailscale).push({ kind: "tailscale", address });
        } else if (isPrivateLanAddress(address)) {
          seen.add(address);
          (VIRTUAL_ADAPTER.test(name) ? groups.lanVirtual : groups.lan).push({ kind: "lan", address });
        }
      }
    }
    return [...groups.tailscaleNamed, ...groups.tailscale, ...groups.lan, ...groups.lanVirtual]
      .map(a => ({ ...a, url: p ? `http://${a.address}:${p}` : "" }));
  }

  function listen(target) {
    return new Promise((resolve, reject) => {
      const s = createServer((req, res) => handler(req, res));
      const failed = err => reject(err);
      s.once("error", failed);
      s.listen({ host: target.address, port: target.port }, () => {
        s.off("error", failed);
        // After it is up, an error must not become an uncaught exception.
        s.on("error", err => log(`remote: the listener for phones and other computers on ${target.address} reported a problem: ${err?.message || err}`));
        // If it ever stops by itself, forget it so the next re-check opens a new one.
        s.on("close", () => { if (listeners.get(target.address)?.server === s) listeners.delete(target.address); });
        listeners.set(target.address, { server: s, port: target.port });
        resolve();
      });
    });
  }

  function unlisten(address) {
    const open = listeners.get(address);
    listeners.delete(address);
    if (!open) return Promise.resolve();
    return new Promise(resolve => {
      open.server.close(() => resolve());
      // close() alone waits for every open connection, and a phone's live
      // event stream never ends. Switching phone access off must cut it now.
      if (typeof open.server.closeAllConnections === "function") open.server.closeAllConnections();
    });
  }

  const unlistenAll = () => Promise.all([...listeners.keys()].map(unlisten)).then(() => {});

  function setTimer(on) {
    if (on && !closed && !timer && recheckMs > 0) {
      // Tailscale often starts after Job Hound at sign-in, addresses change,
      // and a laptop moves between networks. Looking again now and then lets
      // phone access follow by itself.
      // unref: this timer must never keep the process alive.
      timer = setInterval(() => { apply(); }, recheckMs);
      timer.unref?.();
    } else if ((!on || closed) && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  // The open listeners in the order addresses() gives (Tailscale first), so
  // the first pairing link is the best one whatever order they opened in.
  function served() {
    if (!listeners.size) return [];
    const found = addresses();
    const known = found.filter(a => listeners.has(a.address));
    const gone = [...listeners.keys()].filter(address => !known.some(a => a.address === address))
      .map(address => ({ kind: isTailscaleAddress(address) ? "tailscale" : "lan", address }));
    return [...known, ...gone].map(a => ({ ...a, url: `http://${a.address}:${listeners.get(a.address).port}` }));
  }

  async function sync() {
    if (closed) return;
    const want = wanted();
    const p = portNow();
    let targets = [];         // [{ kind, address, port }] that should be open
    let problem = "";
    if (want.enabled) {
      if (!p) {
        problem = STARTING;
      } else if (want.bind === "lan") {
        targets = addresses().map(a => ({ kind: a.kind, address: a.address, port: p }));
        if (!targets.length) problem = NO_NETWORK;
      } else {
        const tailscale = addresses().find(a => a.kind === "tailscale");
        if (tailscale) targets = [{ kind: "tailscale", address: tailscale.address, port: p }];
        else problem = NO_TAILSCALE;
      }
    }
    // The reason is known before anything closes. unlisten() forgets an
    // address at once but its server closes later, so status() read in
    // between must already say why phone access stopped.
    if (problem) message = problem;
    // Close first: nothing stays open that the setting no longer allows.
    for (const [address, open] of [...listeners]) {
      if (!targets.some(t => t.address === address && t.port === open.port)) await unlisten(address);
    }
    const failures = [];
    for (const target of targets) {
      if (closed) break;      // close() was called while an earlier one was opening
      if (listeners.has(target.address)) continue;
      try { await listen(target); }
      catch (err) { failures.push(failureSentence(err, target)); }
    }
    message = problem || failures[0] || "";
    setTimer(want.enabled);
    // The re-check runs every 30 seconds; only say something when it changed.
    const open = [...listeners].map(([address, l]) => `${address}:${l.port}`);
    const summary = !want.enabled ? "off"
      : open.length ? `listening on ${open.join(", ")}${message ? ` (${message})` : ""}` : message;
    if (summary !== lastLogged) {
      lastLogged = summary;
      log(`remote: phones and other computers: ${summary}`);
    }
  }

  /** Open or close the extra listeners to match setting "remote". Never rejects. */
  function apply() {
    // One at a time, in order: a second change while a listener is still
    // opening must see the finished result of the first.
    const run = () => sync().catch(err => {
      message = `Job Hound couldn't change how phones and other computers connect (${err?.message || err}).`;
      log(`remote: ${message}`);
    });
    queue = queue.then(run, run);
    return queue;
  }

  function status() {
    const want = wanted();
    return { enabled: want.enabled, bind: want.bind, listening: served().map(a => a.address), message: want.enabled ? message : "" };
  }

  /** The addresses a phone can really open right now (what a pairing link or QR code should point at). */
  const reachable = () => served();

  const onSetting = row => { if (row?.key === "remote") apply(); };
  if (typeof store.on === "function") store.on("setting", onSetting);

  /** For shutdown: stop following the setting and close the extra listeners. */
  function close() {
    closed = true;
    if (typeof store.off === "function") store.off("setting", onSetting);
    setTimer(false);
    queue = queue.then(unlistenAll, unlistenAll);
    return queue;
  }

  return { addresses, apply, status, reachable, close };
}
