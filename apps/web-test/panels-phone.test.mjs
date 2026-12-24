// "Phone access" (js/phone.js): the plain functions that turn the server's
// JSON into HTML and request bodies, the model that talks to the server
// through api.js (with a stubbed fetch), and wire() on a tiny fake DOM with
// fake timers. Run: node --test "apps/web-test/panels-*.test.mjs"
import test from "node:test";
import assert from "node:assert/strict";

import {
  LAN_WARNING, PHONE_ONLY, LEAD_COMPUTER, LEAD_PHONE, BINDS, remoteBody, phoneAddresses, qrSrc, formatCode,
  expiryText, lastSeenText, remoteControlsHTML, pairingHTML, devicesHTML, phoneBodyHTML, createPhoneModel,
  phoneSection, wirePhone, forgetThisBrowser, TICK_MS, REFRESH_MS, PAIR_POLL_EVERY
} from "../web/js/phone.js";
import { serverHealth, ApiError } from "../web/js/api.js";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const iso = ms => new Date(ms).toISOString();

const REMOTE_ON = {
  ok: true, enabled: true, bind: "tailscale",
  addresses: [
    { kind: "tailscale", address: "100.101.102.103", url: "http://100.101.102.103:8787" },
    { kind: "lan", address: "192.168.1.20", url: "http://192.168.1.20:8787" }
  ],
  listening: ["100.101.102.103"], message: "", paired: []
};
const REMOTE_OFF = { ...REMOTE_ON, enabled: false, listening: [] };
const DEVICES = [
  { id: "d1", name: "Work phone", created_at: iso(NOW - 3 * 86400000), last_seen_at: iso(NOW - 5 * 60000) },
  { id: "d2", name: "Tablet", created_at: iso(NOW - 86400000), last_seen_at: null }
];
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><path fill="#ffffff" d="M0 0h29v29H0z"/><path stroke="#000000" d="M4 4.5h7"/></svg>';
const PAIR = { ok: true, code: "042137", expiresAt: iso(NOW + 10 * 60000), urls: ["http://100.101.102.103:8787/pair?code=042137"], qrSvg: SVG, message: "" };

// ---------- a stubbed fetch for api.js ----------

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, blob: async () => null });
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    const method = init.method || "GET";
    calls.push({ method, path, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const r = routes[`${method} ${path}`];
    if (!r) return json(404, { ok: false, error: "There is nothing here." });
    const [status, body] = typeof r === "function" ? r(init) : r;
    return json(status, body);
  };
  return calls;
}

// ---------- a tiny fake DOM and fake timers ----------

function fakeRoot() {
  const els = new Map();
  const root = { isConnected: true };
  const make = sel => ({
    sel, innerHTML: "", textContent: "", disabled: false, listeners: {},
    get isConnected() { return root.isConnected; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    querySelector: q => get(q)
  });
  const get = q => { if (!els.has(q)) els.set(q, make(q)); return els.get(q); };
  root.querySelector = get;
  return root;
}
const fire = (el, type, target) => { for (const fn of el.listeners[type] || []) fn({ target }); };
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
function fakeTimers() {
  let next = 1;
  const live = new Map();
  return {
    live,
    setInterval(fn, ms) { const id = next++; live.set(id, { fn, ms }); return id; },
    clearInterval(id) { live.delete(id); },
    byMs(ms) { return [...live.values()].filter(t => t.ms === ms); },
    async run(ms) { for (const t of this.byMs(ms)) await t.fn(); await settle(); }
  };
}

// ---------- plain functions ----------

test("the request body for phone access", () => {
  assert.deepEqual(remoteBody(true, "tailscale"), { enabled: true, bind: "tailscale" });
  assert.deepEqual(remoteBody(false, "lan"), { enabled: false, bind: "lan" });
  assert.deepEqual(remoteBody("yes", "anything"), { enabled: false, bind: "tailscale" }, "anything unclear is the safe choice");
});

test("the Wi-Fi choice carries a plain warning that it is not encrypted", () => {
  assert.match(LAN_WARNING, /Not encrypted/);
  assert.match(LAN_WARNING, /anyone else on the same Wi-Fi network could read/);
  assert.deepEqual(BINDS.map(b => b.label), ["Tailscale (recommended)", "This Wi-Fi network"]);

  const ts = remoteControlsHTML(REMOTE_ON);
  assert.match(ts, /<input type="radio" name="ph-bind" value="tailscale" data-ph="bind" checked>/);
  assert.match(ts, /This Wi-Fi network<\/b><span class="phbindhint warn">Not encrypted: anyone else/, "the warning sits under the choice");
  assert.doesNotMatch(ts, /class="agwarn"/);

  const lan = remoteControlsHTML({ ...REMOTE_ON, bind: "lan", listening: ["100.101.102.103", "192.168.1.20"] });
  assert.match(lan, /<input type="radio" name="ph-bind" value="lan" data-ph="bind" checked>/);
  assert.match(lan, /<p class="agwarn"><b>Not encrypted\.<\/b> Anyone on this Wi-Fi network could read/);
  assert.match(lan, /http:\/\/192\.168\.1\.20:8787<\/code> <span class="pvnote">on this Wi-Fi/);
});

test("on the computer: the switch, the addresses a phone can open, the server's sentence, Pair a phone", () => {
  const on = remoteControlsHTML(REMOTE_ON);
  assert.match(on, /Phone access is <span class="good">ON<\/span>/);
  assert.match(on, /id="ph-enabled" data-ph="enabled" aria-label="Phone access" checked>/);
  assert.match(on, /<code>http:\/\/100\.101\.102\.103:8787<\/code> <span class="pvnote">through Tailscale/);
  assert.doesNotMatch(on, /192\.168\.1\.20/, "an address nobody listens on is not offered");
  assert.match(on, /id="ph-pair" data-ph="pair">Pair a phone</);
  assert.deepEqual(phoneAddresses(REMOTE_ON).map(a => a.address), ["100.101.102.103"]);

  const off = remoteControlsHTML(REMOTE_OFF);
  assert.match(off, /Phone access is <span class="bad">OFF<\/span>/);
  assert.doesNotMatch(off, /id="ph-enabled"[^>]* checked/);
  assert.doesNotMatch(off, /Pair a phone/);
  assert.match(off, /Switch phone access on to pair a phone\./);

  const said = "Phone access is on, but Tailscale isn't running on this computer, so no phone can connect yet. <Start Tailscale>";
  const waiting = remoteControlsHTML({ ...REMOTE_ON, listening: [], message: said });
  assert.match(waiting, /isn&#39;t running on this computer, so no phone can connect yet\. &lt;Start Tailscale&gt;/);
  assert.doesNotMatch(waiting, /Pair a phone/);
});

test("the pairing code: readable, how long it works, and the QR as an <img> data URL, never as markup", () => {
  assert.equal(formatCode("042137"), "042 137");
  const html = pairingHTML(PAIR, NOW);
  assert.match(html, /<div class="phcode" aria-label="Pairing code">042 137<\/div>/);
  assert.match(html, /Works once, for the next 10 minutes\./);
  assert.match(html, /open <code>http:\/\/100\.101\.102\.103:8787\/pair<\/code> on the phone/);
  const src = /<img class="phqr" src="([^"]+)"/.exec(html)?.[1];
  assert.ok(src, "there is an <img>");
  assert.equal(src, `data:image/svg+xml,${encodeURIComponent(SVG)}`.replace(/'/g, "&#39;"));
  assert.doesNotMatch(html, /<svg|<path/, "the SVG is not inserted as markup");
  assert.match(html, /data-ph="pair-close">Close</);

  // Something that tries to break out of the attribute stays inside it.
  const evil = '<svg onload="alert(1)"></svg>"><script>alert(2)</script>';
  const bad = pairingHTML({ ...PAIR, qrSvg: evil }, NOW);
  assert.doesNotMatch(bad, /<script|onload="/);
  assert.equal(qrSrc("<script>alert(1)</script>"), "", "not an SVG: no picture");
  assert.equal(qrSrc(""), "");
  assert.equal(qrSrc(null), "");
  assert.doesNotMatch(pairingHTML({ ...PAIR, qrSvg: "" }, NOW), /<img/);
  assert.match(qrSrc('<?xml version="1.0"?>\n<svg></svg>'), /^data:image\/svg\+xml,/);
});

test("the pairing code counts down and then says it expired", () => {
  const exp = iso(NOW + 10 * 60000);
  assert.equal(expiryText(exp, NOW), "Works once, for the next 10 minutes.");
  assert.equal(expiryText(exp, NOW + 9 * 60000 + 1000), "Works once, for the next 59 seconds.");
  assert.equal(expiryText(exp, NOW + 9 * 60000 + 59000), "Works once, for the next 1 second.");
  assert.equal(expiryText(iso(NOW + 61000), NOW), "Works once, for the next 2 minutes.");
  assert.equal(expiryText(exp, NOW + 10 * 60000), "This code has expired.");
  const expired = pairingHTML(PAIR, NOW + 11 * 60000);
  assert.match(expired, /This code has expired\. Make a new one to pair a phone\./);
  assert.doesNotMatch(expired, /phcode|<img/);
  assert.match(expired, /data-ph="pair">New code</);
});

test("a pairing code with no address says why (the server's sentence)", () => {
  const html = pairingHTML({ ...PAIR, urls: [], qrSvg: "", message: "Phone access is off, so there is no address for a phone to open." }, NOW);
  assert.match(html, /<p class="agwarn">Phone access is off, so there is no address for a phone to open\.<\/p>/);
  assert.match(html, /Enter this code on the pairing page on your phone\./);
});

test("device rows are escaped: a device name is whatever the phone typed", () => {
  const evil = [{ id: 'x" onclick="alert(1)', name: '<img src=x onerror=alert(1)>', created_at: iso(NOW), last_seen_at: iso(NOW) }];
  const html = devicesHTML(evil, { onComputer: true, nowMs: NOW });
  assert.ok(!html.includes("<img"), html);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /data-id="x&quot; onclick=&quot;alert\(1\)"/);
  assert.doesNotMatch(html, /" onclick="/);
  const confirm = devicesHTML(evil, { onComputer: true, confirming: 'x" onclick="alert(1)', nowMs: NOW });
  assert.match(confirm, /Remove &lt;img src=x onerror=alert\(1\)&gt;\? It will need a new code to connect again\./);
  assert.ok(!confirm.includes("<img"));
});

test("on the computer every device can be removed; on a phone only its own row, as “Unpair this phone”", () => {
  const pc = devicesHTML(DEVICES, { onComputer: true, current: null, nowMs: NOW });
  assert.equal((pc.match(/data-ph="remove"/g) || []).length, 2);
  assert.doesNotMatch(pc, /Unpair this phone|this phone<\/span>/);
  assert.match(pc, /Last seen 5 minutes ago/);
  assert.match(pc, /Paired [A-Z][a-z]{2} \d+, 2026, not seen since/);

  const phone = devicesHTML(DEVICES, { onComputer: false, current: "d2", nowMs: NOW });
  assert.equal((phone.match(/data-ph="remove"/g) || []).length, 1);
  assert.match(phone, /data-ph="remove" data-id="d2">Unpair this phone</);
  assert.match(phone, /Tablet <span class="pill">this phone<\/span>/);

  const sure = devicesHTML(DEVICES, { onComputer: false, current: "d2", confirming: "d2", nowMs: NOW });
  assert.match(sure, /Unpair this phone\? You'll need a new code from the computer/);
  assert.match(sure, /forgets the copy of Job Hound it keeps/, "the user is told the phone's copy goes too");
  assert.match(sure, /data-ph="remove-yes" data-id="d2">Unpair</);
  assert.match(sure, /data-ph="remove-no">Keep</);

  assert.match(devicesHTML([], { onComputer: true }), /No phones are paired yet\./);
});

test("last seen in words", () => {
  assert.equal(lastSeenText({ last_seen_at: iso(NOW - 30000) }, NOW), "Last seen just now");
  assert.equal(lastSeenText({ last_seen_at: iso(NOW - 45 * 60000) }, NOW), "Last seen 45 minutes ago");
  assert.equal(lastSeenText({ last_seen_at: iso(NOW - 3600000) }, NOW), "Last seen 1 hour ago");
  assert.equal(lastSeenText({ last_seen_at: iso(NOW - 5 * 3600000) }, NOW), "Last seen 5 hours ago");
  assert.match(lastSeenText({ last_seen_at: iso(NOW - 4 * 86400000) }, NOW), /^Last seen [A-Z][a-z]{2} \d+, 2026$/);
  assert.equal(lastSeenText({}, NOW), "Not seen yet");
});

test("the whole body: computer controls vs one sentence on a phone", () => {
  const base = { loaded: true, devices: DEVICES, current: null, remote: REMOTE_ON };
  const pc = phoneBodyHTML({ ...base, onComputer: true }, NOW);
  assert.match(pc, /id="ph-enabled"/);
  assert.match(pc, /Pair a phone/);
  assert.match(pc, /Paired phones/);
  assert.doesNotMatch(pc, new RegExp(PHONE_ONLY.replace(/[.,]/g, "\\$&")));

  const phone = phoneBodyHTML({ ...base, onComputer: false, current: "d1" }, NOW);
  assert.doesNotMatch(phone, /id="ph-enabled"|Pair a phone|ph-bind|data-ph="pair"/);
  assert.match(phone, /Phone access is switched on and off, and new phones are paired, on the computer Job Hound runs on\./);
  assert.match(phone, /Unpair this phone/);

  const gone = phoneBodyHTML({ ...base, onComputer: false, unpairedSelf: true }, NOW);
  assert.match(gone, /This phone is no longer paired/);
  for (const words of [LEAD_COMPUTER, LEAD_PHONE, PHONE_ONLY, LAN_WARNING, pc, phone]) {
    assert.doesNotMatch(words, /bridge|Supabase|server|sync client|\bAPI\b/i);
  }
});

// ---------- the model, through api.js and a stubbed fetch ----------

test("in a window on the computer that Job Hound no longer lets in: it says so, not that this is a phone, and asks for nothing", async () => {
  const asked = [];
  const request = async path => { asked.push(path); return { ok: true, devices: DEVICES, current: null }; };
  let locked = true;
  const m = createPhoneModel({ request, isComputer: async () => false, isLocked: () => locked });
  await m.load();
  assert.equal(m.state.loaded, true);
  assert.equal(m.state.locked, true);
  assert.deepEqual(asked, [], "every request would only be refused");
  const html = phoneBodyHTML(m.state, NOW);
  assert.match(html, /This window isn't let in to Job Hound any more\./);
  assert.doesNotMatch(html, new RegExp(PHONE_ONLY.replace(/[.,]/g, "\\$&")));
  assert.doesNotMatch(html, /Paired (phones|devices)|Unpair|No devices/);
  assert.doesNotMatch(html, /bridge|Supabase|server|sync client|\bAPI\b/i);

  // Let in again: the next look is the computer's.
  locked = false;
  const pc = createPhoneModel({ request, isComputer: async () => true, isLocked: () => locked });
  await pc.load();
  assert.equal(pc.state.locked, false);
  assert.ok(asked.includes("/api/devices"));
});

test("on the computer vs on a phone is api.js onThisComputer()", async () => {
  const calls = stubFetch({
    "GET /api/health": [200, { ok: true, version: "x", capabilities: ["remote"], trusted: true }],
    "GET /api/remote": [200, REMOTE_ON],
    "GET /api/devices": [200, { ok: true, devices: DEVICES, current: null }]
  });
  await serverHealth(true);
  const pc = createPhoneModel();
  await pc.load();
  assert.equal(pc.state.onComputer, true);
  assert.equal(pc.state.remote.enabled, true);
  assert.ok(calls.some(c => c.path === "/api/remote"));

  const phoneCalls = stubFetch({
    "GET /api/health": [200, { ok: true, version: "x", capabilities: ["remote"], trusted: false }],
    "GET /api/devices": [200, { ok: true, devices: DEVICES, current: "d1" }]
  });
  await serverHealth(true);
  const phone = createPhoneModel();
  await phone.load();
  assert.equal(phone.state.onComputer, false);
  assert.equal(phone.state.current, "d1");
  assert.ok(!phoneCalls.some(c => c.path === "/api/remote"), "a phone does not ask for the computer's settings");
  assert.doesNotMatch(phoneBodyHTML(phone.state, NOW), /Pair a phone/);
});

test("switching on, and the network choice, send exactly { enabled, bind }", async () => {
  let stored = { ...REMOTE_OFF };
  const calls = stubFetch({
    "PUT /api/remote": init => { const b = JSON.parse(init.body); stored = { ...stored, ...b, listening: b.enabled ? ["100.101.102.103"] : [] }; return [200, stored]; }
  });
  const m = createPhoneModel({ isComputer: async () => true });
  m.state.loaded = true;
  m.state.onComputer = true;
  m.state.remote = stored;
  assert.equal(await m.setRemote({ enabled: true }), true);
  assert.equal(await m.setRemote({ bind: "lan" }), true);
  assert.equal(await m.setRemote({ enabled: false }), true);
  assert.deepEqual(calls.map(c => [c.method, c.path, c.body]), [
    ["PUT", "/api/remote", { enabled: true, bind: "tailscale" }],
    ["PUT", "/api/remote", { enabled: true, bind: "lan" }],
    ["PUT", "/api/remote", { enabled: false, bind: "lan" }]
  ]);
});

test("a refused change shows the server's sentence and the switch stays as saved", async () => {
  const sentence = "This can only be changed from the computer that runs Job Hound, not from a phone.";
  stubFetch({ "PUT /api/remote": [403, { ok: false, error: sentence }] });
  const m = createPhoneModel({ isComputer: async () => true });
  Object.assign(m.state, { loaded: true, onComputer: true, remote: REMOTE_OFF });
  assert.equal(await m.setRemote({ enabled: true }), false);
  assert.equal(m.state.remote, REMOTE_OFF);
  const html = phoneBodyHTML(m.state, NOW);
  assert.doesNotMatch(html, /id="ph-enabled"[^>]* checked/);
  assert.match(html, /<span class="pvmsg bad" id="ph-remote-msg" role="status">This can only be changed from the computer that runs Job Hound, not from a phone\.<\/span>/);
});

test("pairing: the code is asked for with POST, and a new device closes it", async () => {
  let devices = [DEVICES[0]];
  const calls = stubFetch({
    "POST /api/pair/start": [200, PAIR],
    "GET /api/devices": () => [200, { ok: true, devices, current: null }]
  });
  const m = createPhoneModel({ isComputer: async () => true });
  Object.assign(m.state, { loaded: true, onComputer: true, remote: REMOTE_ON, devices: [...devices] });
  assert.equal(await m.startPairing(), true);
  // Who is paired is read first, then the code is asked for.
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ["GET /api/devices", "POST /api/pair/start"]);
  assert.deepEqual(calls[1], { method: "POST", path: "/api/pair/start", body: {} });
  assert.equal(m.state.pair.code, "042137");
  assert.match(phoneBodyHTML(m.state, NOW), /042 137/);
  assert.doesNotMatch(phoneBodyHTML(m.state, NOW), /id="ph-pair" data-ph="pair"/, "no second button while a code shows");

  await m.pollDevices();
  assert.ok(m.state.pair, "nothing new yet");
  devices = [DEVICES[0], { id: "d9", name: "<b>New</b> phone", created_at: iso(NOW), last_seen_at: iso(NOW) }];
  await m.pollDevices();
  assert.equal(m.state.pair, null);
  const html = phoneBodyHTML(m.state, NOW);
  assert.match(html, /✓ &lt;b&gt;New&lt;\/b&gt; phone is paired\./);
});

test("removing a device sends DELETE for its id; a phone that unpairs itself says so", async () => {
  const calls = stubFetch({
    "DELETE /api/devices/d2": [200, { ok: true, revoked: true, id: "d2" }],
    "DELETE /api/devices/a%2Fb": [403, { ok: false, error: "A phone can only remove itself. Remove other devices on the computer that runs Job Hound." }],
    "GET /api/devices": [200, { ok: true, devices: [DEVICES[0]], current: null }]
  });
  const pc = createPhoneModel({ isComputer: async () => true });
  Object.assign(pc.state, { loaded: true, onComputer: true, remote: REMOTE_ON, devices: [...DEVICES] });
  assert.equal(await pc.removeDevice("d2"), true);
  assert.deepEqual(pc.state.devices.map(d => d.id), ["d1"]);

  assert.equal(await pc.removeDevice("a/b"), false);
  assert.match(phoneBodyHTML(pc.state, NOW), /A phone can only remove itself\./);
  assert.deepEqual(calls.filter(c => c.method === "DELETE").map(c => c.path), ["/api/devices/d2", "/api/devices/a%2Fb"]);

  stubFetch({ "DELETE /api/devices/d2": [200, { ok: true, revoked: true, id: "d2" }] });
  const phone = createPhoneModel({ isComputer: async () => false });
  Object.assign(phone.state, { loaded: true, onComputer: false, devices: [...DEVICES], current: "d2" });
  assert.equal(await phone.removeDevice("d2"), true);
  assert.equal(phone.state.unpairedSelf, true);
  assert.match(phoneBodyHTML(phone.state, NOW), /This phone is no longer paired/);
});

// ---------- the section and wire() ----------

test("the section's HTML: its own ids, the heading and what it is for", () => {
  const { html, wire } = phoneSection();
  assert.equal(typeof wire, "function");
  assert.match(html, /<h3>Phone access<\/h3>/);
  for (const id of html.match(/id="[^"]+"/g)) assert.match(id, /^id="ph-/);
  assert.match(LEAD_COMPUTER, /^Open Job Hound on your phone\. Tailscale is a free app that connects your own devices privately/);
});

test("wire(): pairing counts down, finds the new phone, and every timer stops once the panel is gone", async () => {
  const root = fakeRoot();
  const timers = fakeTimers();
  let now = NOW;
  let devices = [DEVICES[0]];
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (path === "/api/remote" && !init.method) return REMOTE_ON;
    if (path === "/api/devices") return { devices, current: null };
    if (path === "/api/pair/start") return PAIR;
    throw new ApiError("There is nothing here.", { status: 404 });
  };
  const handle = wirePhone(root, { request, isComputer: async () => true, now: () => now, timers, doc: null });
  await settle();
  const section = root.querySelector("#ph-section");
  assert.equal(root.querySelector("#ph-lead").textContent, LEAD_COMPUTER);
  assert.match(root.querySelector("#ph-body").innerHTML, /Pair a phone/);
  assert.equal(timers.byMs(REFRESH_MS).length, 1, "a slow refresh runs while the panel is open");
  assert.equal(timers.byMs(TICK_MS).length, 0, "no countdown without a code");

  fire(section, "click", { dataset: { ph: "pair" } });
  await settle();
  assert.ok(asked.includes("POST /api/pair/start"));
  assert.match(root.querySelector("#ph-body").innerHTML, /042 137/);
  assert.equal(timers.byMs(TICK_MS).length, 1, "the countdown runs");

  now += 9 * 60000 + 30000;
  await timers.run(TICK_MS);
  assert.equal(root.querySelector("#ph-expiry").textContent, "Works once, for the next 30 seconds.");

  devices = [DEVICES[0], { id: "d9", name: "New phone", created_at: iso(now), last_seen_at: iso(now) }];
  for (let i = 1; i < PAIR_POLL_EVERY; i++) await timers.run(TICK_MS);
  assert.match(root.querySelector("#ph-body").innerHTML, /✓ New phone is paired\./);
  assert.doesNotMatch(root.querySelector("#ph-body").innerHTML, /042 137/);
  assert.equal(timers.byMs(TICK_MS).length, 0, "the countdown stopped with the code");

  // A new code, then the panel is closed while it shows.
  fire(section, "click", { dataset: { ph: "pair" } });
  await settle();
  assert.equal(timers.byMs(TICK_MS).length, 1);
  root.isConnected = false;
  const before = asked.length;
  await timers.run(TICK_MS);
  await timers.run(REFRESH_MS);
  assert.equal(timers.live.size, 0, "no timer is left running");
  assert.equal(asked.length, before, "nothing more is asked");
  assert.equal(typeof handle.stop, "function");
});

test("wire(): a code that runs out says so and stops counting", async () => {
  const root = fakeRoot();
  const timers = fakeTimers();
  let now = NOW;
  const request = async (path, init = {}) => {
    if (path === "/api/remote") return REMOTE_ON;
    if (path === "/api/devices") return { devices: [], current: null };
    if (path === "/api/pair/start" && init.method === "POST") return PAIR;
    throw new Error(path);
  };
  wirePhone(root, { request, isComputer: async () => true, now: () => now, timers, doc: null });
  await settle();
  fire(root.querySelector("#ph-section"), "click", { dataset: { ph: "pair" } });
  await settle();
  now += 10 * 60000 + 1;
  await timers.run(TICK_MS);
  assert.match(root.querySelector("#ph-body").innerHTML, /This code has expired\. Make a new one to pair a phone\./);
  assert.equal(timers.byMs(TICK_MS).length, 0);
  fire(root.querySelector("#ph-section"), "click", { dataset: { ph: "pair-close" } });
  assert.doesNotMatch(root.querySelector("#ph-body").innerHTML, /expired/);
});

test("wire(): on a phone, its own row unpairs after a second tap; the switch is not offered", async () => {
  const root = fakeRoot();
  const timers = fakeTimers();
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (path === "/api/devices" && !init.method) return { devices: DEVICES, current: "d1" };
    if (path === "/api/devices/d1" && init.method === "DELETE") return { revoked: true, id: "d1" };
    throw new Error(path);
  };
  let forgot = 0;
  wirePhone(root, { request, isComputer: async () => false, now: () => NOW, timers, doc: null, forget: async () => { forgot++; } });
  await settle();
  const section = root.querySelector("#ph-section");
  assert.equal(root.querySelector("#ph-lead").textContent, LEAD_PHONE);
  const body = () => root.querySelector("#ph-body").innerHTML;
  assert.doesNotMatch(body(), /id="ph-enabled"|Pair a phone/);
  assert.ok(!asked.includes("GET /api/remote"));
  fire(section, "click", { dataset: { ph: "remove", id: "d1" } });
  assert.match(body(), /Unpair this phone\?/);
  assert.ok(!asked.some(a => a.startsWith("DELETE")), "nothing is removed on the first tap");
  fire(section, "click", { dataset: { ph: "remove-yes", id: "d1" } });
  await settle();
  assert.ok(asked.includes("DELETE /api/devices/d1"));
  assert.match(body(), /This phone is no longer paired/);
  assert.equal(forgot, 1, "and it forgets what it kept of Job Hound");
});

test("wire(): removing ANOTHER device, or an unpair that is refused, forgets nothing here", async () => {
  const root = fakeRoot();
  let forgot = 0;
  const request = async (path, init = {}) => {
    if (path === "/api/remote") return REMOTE_ON;
    if (path === "/api/devices" && !init.method) return { devices: DEVICES, current: null };
    if (path === "/api/devices/d2" && init.method === "DELETE") return { revoked: true, id: "d2" };
    throw new ApiError("Job Hound couldn't remove it.", { status: 500 });
  };
  wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers: fakeTimers(), doc: null, forget: async () => { forgot++; } });
  await settle();
  const section = root.querySelector("#ph-section");
  fire(section, "click", { dataset: { ph: "remove", id: "d2" } });
  fire(section, "click", { dataset: { ph: "remove-yes", id: "d2" } });
  await settle();
  fire(section, "click", { dataset: { ph: "remove", id: "d1" } });
  fire(section, "click", { dataset: { ph: "remove-yes", id: "d1" } });
  await settle();
  assert.equal(forgot, 0);
});

test("a phone that unpaired itself forgets its copy: Job Hound's storage, the offline copy of the app, then off to /pair", async () => {
  class Store {
    constructor(entries) { this.m = new Map(entries); }
    get length() { return this.m.size; }
    key(i) { return [...this.m.keys()][i] ?? null; }
    getItem(k) { return this.m.get(k) ?? null; }
    setItem(k, v) { this.m.set(k, String(v)); }
    removeItem(k) { this.m.delete(k); }
  }
  const storage = new Store([["jobdash_v2", "{\"jobs\":[]}"], ["jobdash_kv_v1", "{\"applicant\":{}}"], ["jobdash_dirty_v1", "{}"],
    ["jobdash_ui_v1", "{}"], ["jobdash_device", "d123"], ["someone_elses", "kept"]]);
  const session = new Store([["jobdash_seen_waiting", "[]"]]);
  const unregistered = [], deleted = [], went = [];
  let onHide = null;
  const order = [];
  await forgetThisBrowser({
    storage, session,
    serviceWorker: { getRegistrations: async () => [{ unregister: async () => { unregistered.push(1); order.push("worker"); return true; } }] },
    cacheStore: { keys: async () => ["jobdash-v0.4.0", "jobdash-v0.3.9", "other"], delete: async n => { deleted.push(n); order.push("cache"); return true; } },
    page: { addEventListener: (type, fn) => { if (type === "pagehide") onHide = fn; } },
    go: url => { went.push(url); order.push(`go ${url}`); }
  });
  assert.deepEqual([...storage.m.keys()], ["someone_elses"], "every jobdash key is gone: jobs, agent rows and applicant details, the queue, the device id");
  assert.equal(session.length, 0);
  assert.equal(unregistered.length, 1, "the service worker no longer serves the app offline");
  assert.deepEqual(deleted.sort(), ["jobdash-v0.3.9", "jobdash-v0.4.0"]);
  assert.deepEqual(went, ["/pair"]);
  assert.equal(order.at(-1), "go /pair", "it leaves only once the copy is gone");
  // A last write as the page goes (the app saving what was open) is wiped too.
  storage.setItem("jobdash_kv_v1", "{\"applicant\":{\"name\":\"x\"}}");
  onHide();
  assert.equal(storage.getItem("jobdash_kv_v1"), null);
  // Where the browser has none of these, it still clears what it can and goes.
  const bare = new Store([["jobdash_v2", "{}"]]);
  const went2 = [];
  await forgetThisBrowser({ storage: bare, session: undefined, serviceWorker: undefined, cacheStore: undefined, page: undefined, go: u => went2.push(u) });
  assert.equal(bare.length, 0);
  assert.deepEqual(went2, ["/pair"]);
});

test("wire(): the switch that is refused goes back and says why", async () => {
  const root = fakeRoot();
  const request = async (path, init = {}) => {
    if (path === "/api/remote" && !init.method) return REMOTE_OFF;
    if (path === "/api/devices") return { devices: [], current: null };
    if (path === "/api/remote" && init.method === "PUT") throw new ApiError("Phone access can go through Tailscale or through your local network. Choose one of those.", { status: 400 });
    throw new Error(path);
  };
  wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers: fakeTimers(), doc: null });
  await settle();
  fire(root.querySelector("#ph-section"), "change", { dataset: { ph: "enabled" }, checked: true });
  await settle();
  const html = root.querySelector("#ph-body").innerHTML;
  assert.doesNotMatch(html, /id="ph-enabled"[^>]* checked/);
  assert.match(html, /Phone access can go through Tailscale or through your local network\. Choose one of those\./);
});

test("wire() on a panel without the section does nothing", () => {
  assert.equal(wirePhone({ querySelector: () => null }), null);
  assert.equal(wirePhone(undefined), null);
});

// ---------- second pass: what the first version got wrong ----------

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test("pairing compares against the devices paired when the code was made, not a list that was never loaded", async () => {
  const devices = [DEVICES[0]];
  stubFetch({
    "POST /api/pair/start": [200, PAIR],
    "GET /api/devices": () => [200, { ok: true, devices, current: null }]
  });
  const m = createPhoneModel({ isComputer: async () => true });
  // The first load of the list failed, so the section knows of no device.
  Object.assign(m.state, { loaded: true, onComputer: true, remote: REMOTE_ON, devices: [], devicesError: "Can't reach Job Hound." });
  await m.startPairing();
  await m.pollDevices();
  assert.ok(m.state.pair, "the phone paired long ago is not taken for a new one");
  assert.doesNotMatch(phoneBodyHTML(m.state, NOW), /is paired\./);
});

test("when the list can't be read as the code is made, the first look that works only notes who is there", async () => {
  let fail = true;
  const devices = [DEVICES[0]];
  stubFetch({
    "POST /api/pair/start": [200, PAIR],
    "GET /api/devices": () => (fail ? [500, { ok: false, error: "Something went wrong." }] : [200, { ok: true, devices, current: null }])
  });
  const m = createPhoneModel({ isComputer: async () => true });
  Object.assign(m.state, { loaded: true, onComputer: true, remote: REMOTE_ON, devices: [] });
  await m.startPairing();
  assert.ok(m.state.pair);
  fail = false;
  await m.pollDevices();
  assert.ok(m.state.pair, "nothing is claimed on the first look");
  devices.push({ id: "d9", name: "New phone", created_at: iso(NOW), last_seen_at: iso(NOW) });
  await m.pollDevices();
  assert.equal(m.state.pair, null);
  assert.match(phoneBodyHTML(m.state, NOW), /✓ New phone is paired\./);
});

test("while the switch or the network choice is being saved they stay where they were put", async () => {
  const root = fakeRoot();
  const gate = deferred();
  const request = async (path, init = {}) => {
    if (path === "/api/remote" && !init.method) return REMOTE_OFF;
    if (path === "/api/devices") return { devices: [], current: null };
    if (path === "/api/remote" && init.method === "PUT") { await gate.promise; return { ...REMOTE_OFF, ...init.body }; }
    throw new Error(path);
  };
  wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers: fakeTimers(), doc: null });
  await settle();
  const section = root.querySelector("#ph-section");
  const body = () => root.querySelector("#ph-body").innerHTML;
  fire(section, "change", { dataset: { ph: "enabled" }, checked: true });
  await settle();
  assert.match(body(), /id="ph-enabled"[^>]* checked>/, "the switch does not flick back while saving");
  assert.match(body(), /Saving…/);
  gate.resolve();
  await settle();
  assert.match(body(), /id="ph-enabled"[^>]* checked>/);
  assert.match(body(), /Phone access is <span class="good">ON<\/span>/);

  const gate2 = deferred();
  const root2 = fakeRoot();
  wirePhone(root2, {
    request: async (path, init = {}) => {
      if (path === "/api/remote" && !init.method) return REMOTE_ON;
      if (path === "/api/devices") return { devices: [], current: null };
      if (path === "/api/remote" && init.method === "PUT") { await gate2.promise; throw new ApiError("Not now.", { status: 400 }); }
      throw new Error(path);
    }, isComputer: async () => true, now: () => NOW, timers: fakeTimers(), doc: null
  });
  await settle();
  fire(root2.querySelector("#ph-section"), "change", { dataset: { ph: "bind" }, value: "lan" });
  await settle();
  assert.match(root2.querySelector("#ph-body").innerHTML, /value="lan" data-ph="bind" checked>/);
  gate2.resolve();
  await settle();
  assert.match(root2.querySelector("#ph-body").innerHTML, /value="tailscale" data-ph="bind" checked>/, "refused: back to the saved choice");
  assert.match(root2.querySelector("#ph-body").innerHTML, /Not now\./);
});

test("wire() twice on the same panel wires it once: one refresh timer, one request per tap", async () => {
  const root = fakeRoot();
  const timers = fakeTimers();
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (path === "/api/remote") return REMOTE_ON;
    if (path === "/api/devices") return { devices: [], current: null };
    if (path === "/api/pair/start") return PAIR;
    throw new Error(path);
  };
  const a = wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers, doc: null });
  const b = wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers, doc: null });
  await settle();
  assert.equal(b, a);
  assert.equal(timers.byMs(REFRESH_MS).length, 1);
  fire(root.querySelector("#ph-section"), "click", { dataset: { ph: "pair" } });
  await settle();
  assert.equal(asked.filter(x => x === "POST /api/pair/start").length, 1);
});

test("phone access changed elsewhere ('remote-setting' on the app bus) is read again at once; the 30-second look stays as a fallback", async () => {
  const { emit } = await import("../web/js/util.js");
  const root = fakeRoot();
  const timers = fakeTimers();
  let remote = REMOTE_ON;
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (path === "/api/remote") return remote;
    if (path === "/api/devices") return { devices: DEVICES, current: null };
    throw new Error(path);
  };
  wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers, doc: null });
  await settle();
  const body = () => root.querySelector("#ph-body").innerHTML;
  assert.match(body(), /data-ph="enabled" aria-label="Phone access" checked>/);
  assert.equal(timers.byMs(REFRESH_MS).length, 1, "the fallback look is still there");

  // Switched off in another window on the computer: no 30 s wait.
  remote = REMOTE_OFF;
  const before = asked.length;
  emit("remote-setting", { enabled: false, bind: "tailscale" });
  await settle();
  assert.deepEqual(asked.slice(before).sort(), ["GET /api/devices", "GET /api/remote"]);
  assert.match(body(), /data-ph="enabled" aria-label="Phone access">/);

  // Once the panel is gone, the event asks nothing.
  root.isConnected = false;
  const after = asked.length;
  emit("remote-setting", { enabled: true, bind: "tailscale" });
  await settle();
  emit("remote-setting", { enabled: true, bind: "tailscale" });
  await settle();
  assert.equal(asked.length, after);
});

test("a second tap on Pair or Remove while the first is still going asks once", async () => {
  const root = fakeRoot();
  const gate = deferred();
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (path === "/api/remote") return REMOTE_ON;
    if (path === "/api/devices" && !init.method) return { devices: DEVICES, current: null };
    if (path === "/api/pair/start") { await gate.promise; return PAIR; }
    if (init.method === "DELETE") { await gate.promise; return { revoked: true }; }
    throw new Error(path);
  };
  wirePhone(root, { request, isComputer: async () => true, now: () => NOW, timers: fakeTimers(), doc: null });
  await settle();
  const section = root.querySelector("#ph-section");
  const button = { dataset: { ph: "pair" }, disabled: false };
  fire(section, "click", button);
  assert.equal(button.disabled, true, "disabled at once, not after the queue gets to it");
  fire(section, "click", button);
  const yes = { dataset: { ph: "remove-yes", id: "d2" }, disabled: false };
  fire(section, "click", yes);
  fire(section, "click", yes);
  gate.resolve();
  await settle();
  assert.equal(asked.filter(x => x === "POST /api/pair/start").length, 1);
  assert.equal(asked.filter(x => x.startsWith("DELETE")).length, 1);
});

test("hostile text anywhere the server or a phone sends it stays text: addresses, the server's sentence, links, names, ids", () => {
  const X = '"><img src=x onerror=alert(1)>';
  const remote = {
    enabled: true, bind: "lan",
    addresses: [{ kind: `lan${X}`, address: `10.0.0.5${X}`, url: `http://10.0.0.5:8787/${X}` }],
    listening: [`10.0.0.5${X}`], message: `Careful${X}`
  };
  const state = {
    loaded: true, onComputer: true, remote, remoteMsg: { text: `Refused${X}`, kind: `bad${X}` },
    devices: [{ id: `d${X}`, name: `Phone${X}`, created_at: `x${X}`, last_seen_at: `y${X}` }], current: null,
    confirming: `d${X}`, deviceMsg: { text: `Gone${X}`, kind: "bad" }, pairMsg: { text: `No code${X}`, kind: "bad" },
    pair: { code: `12${X}`, expiresAt: iso(NOW + 60000), urls: [`http://10.0.0.5:8787/pair${X}?code=1`], qrSvg: `<svg>${X}</svg>`, message: `Msg${X}` }
  };
  const html = phoneBodyHTML(state, NOW);
  assert.doesNotMatch(html, /<img(?! class="phqr")|<script|" ?onerror=/i, "only the QR picture is an <img>");
  assert.equal((html.match(/<img /g) || []).length, 1);
  assert.match(html, /<img class="phqr" src="data:image\/svg\+xml,[^"<>]*"/, "the QR is a data URL with nothing that ends the attribute");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  // On a phone too.
  const phone = phoneBodyHTML({ ...state, onComputer: false, current: `d${X}`, confirming: null }, NOW);
  assert.doesNotMatch(phone, /<img|<script|" ?onerror=/i);
});

test("a look that started before a change does not bring the old state back when it ends after it", async () => {
  const slowRemote = deferred();
  const slowDevices = deferred();
  const removed = new Set();
  const request = async (path, init = {}) => {
    if (path === "/api/remote" && !init.method) { await slowRemote.promise; return REMOTE_OFF; }
    if (path === "/api/remote" && init.method === "PUT") return { ...REMOTE_ON, ...init.body };
    if (path === "/api/devices" && !init.method) {
      // What the server holds when the request arrives; the first one is answered late.
      const now = DEVICES.filter(d => !removed.has(d.id));
      if (!removed.size) await slowDevices.promise;
      return { devices: now, current: null };
    }
    if (init.method === "DELETE") { removed.add(decodeURIComponent(path.split("/").pop())); return { revoked: true }; }
    throw new Error(path);
  };
  const m = createPhoneModel({ request, isComputer: async () => true });
  Object.assign(m.state, { loaded: true, onComputer: true, remote: REMOTE_OFF, devices: [...DEVICES] });
  const lookRemote = m.loadRemote();
  const lookDevices = m.loadDevices();
  await settle();
  assert.equal(await m.setRemote({ enabled: true }), true);
  slowRemote.resolve();
  await lookRemote;
  assert.equal(m.state.remote.enabled, true, "phone access stays on as saved");

  assert.equal(await m.removeDevice("d2"), true);
  assert.deepEqual(m.state.devices.map(d => d.id), ["d1"]);
  slowDevices.resolve();
  await lookDevices;
  assert.deepEqual(m.state.devices.map(d => d.id), ["d1"], "the removed phone does not come back");
});

test("the keyboard focus comes back to the same switch or choice after a redraw", async () => {
  const { holdFocus } = await import("../web/js/phone.js");
  const mk = attrs => ({ dataset: {}, ...attrs, focused: false, focus() { doc.activeElement = this; this.focused = true; } });
  const body = { tagName: "BODY" };
  const doc = { body, activeElement: body };
  const draw = () => [mk({ tagName: "INPUT", type: "radio", value: "tailscale", dataset: { ph: "bind" } }), mk({ tagName: "INPUT", type: "radio", value: "lan", dataset: { ph: "bind" } })];
  let controls = draw();
  const section = { contains: el => controls.includes(el), querySelectorAll: () => controls };
  doc.activeElement = controls[1];
  holdFocus(section, doc, () => { controls = draw(); doc.activeElement = body; });
  assert.equal(controls[1].focused, true, "the same radio (by its value), not the first one");
  assert.equal(controls[0].focused, false);
});
