// "Phones and other computers" — the Agent panel section that opens Job Hound
// to the user's own other devices, pairs one, and lists the paired ones. In
// this code, in the routes and in the comments a paired device is mostly "a
// phone": it was one for a long time, and nothing here treats a computer
// differently, except that the pairing box says where to type the code there.
//
//   GET    /api/remote        → { enabled, bind, addresses:[{kind,address,url}], listening:[address], message, paired }
//   PUT    /api/remote        { enabled, bind }  → the same shape      (only on the computer)
//   POST   /api/pair/start    → { code, expiresAt, urls, qrSvg, message } (only on the computer)
//   GET    /api/devices       → { devices:[{id,name,created_at,last_seen_at}], current }
//   DELETE /api/devices/:id   → { revoked, id }   (a phone may remove only itself)
//
// phoneSection() → { html, wire(rootEl) }. On the computer it shows the
// switch, the network choice, the addresses and "Pair a device"; on a phone
// one sentence says those are changed on the computer. Both list the paired
// devices. The HTML and the request bodies come from plain functions (tested
// in Node without a DOM); wire() only attaches listeners and timers, and its
// timers stop once the panel has left the page. Nothing runs at import time.
import { api, onThisComputer, connectionState, NOT_LET_IN_HERE } from "./api.js";
import { esc, bus, copyText, COPY_UNAVAILABLE } from "./util.js";

const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const arr = v => (Array.isArray(v) ? v : []);
const text = v => (typeof v === "string" ? v.trim() : "");
const errText = err => text(err?.message) || String(err || "Something went wrong.");

const NAME = "Phones and other computers";
const ACCESS = "Access from phones and other computers";
export const LEAD_COMPUTER = "Open this Job Hound on your phone or on another computer. Tailscale is a free app that connects your own devices privately: " +
  "install it on this computer and on the other device, sign in to both with the same account, then switch this on.";
export const LEAD_PHONE = "The devices that can open this Job Hound.";
export const PHONE_ONLY = "This is switched on and off, and new devices are paired, on the computer Job Hound runs on.";
export const KEEP_ON = "This computer must be on, awake and running Job Hound. “Start when I sign in”, in the menu of Job Hound's icon by the clock, starts it for you.";
export const ALLOW_NETWORK = "Windows may ask once whether to allow Job Hound on the network. Allow it.";
export const LAN_WARNING = "Not encrypted: anyone else on the same Wi-Fi network could read what passes between the other device " +
  "and Job Hound, your resume included. Use it only on a network you trust, such as your home Wi-Fi.";

/** The two ways another device can reach the computer, as the user picks them. */
export const BINDS = Object.freeze([
  Object.freeze({ value: "tailscale", label: "Tailscale (recommended)", hint: "Private and encrypted. Only your own devices, signed in to your Tailscale account, can reach Job Hound." }),
  Object.freeze({ value: "lan", label: "This Wi-Fi network", hint: LAN_WARNING })
]);

const bindOf = remote => (remote?.bind === "lan" ? "lan" : "tailscale");

/** The body for PUT /api/remote. */
export function remoteBody(enabled, bind) {
  return { enabled: enabled === true, bind: bind === "lan" ? "lan" : "tailscale" };
}

/** The addresses a phone can open right now: found AND being listened on. */
export function phoneAddresses(remote) {
  const listening = new Set(arr(remote?.listening).map(String));
  return arr(remote?.addresses).filter(a => isObj(a) && text(a.url) && listening.has(String(a.address)));
}

/** A pairing link's address as the desktop program's Address box takes it:
 *  host:port, always with the port. "" when the link is not one the server makes. */
export function plainAddress(url) {
  return /^http:\/\/([\w.-]+:\d{1,5})(?=[/?#]|$)/.exec(String(url ?? ""))?.[1] || "";
}

/** "data:image/svg+xml,…" for an <img>, or "" when it is not an SVG. The
 *  server's SVG is never put into the page as markup. */
export function qrSrc(svg) {
  const s = typeof svg === "string" ? svg.trim() : "";
  if (!/^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(s)) return "";
  return `data:image/svg+xml,${encodeURIComponent(s)}`;
}

/** "123456" → "123 456" (easier to read off a screen). */
export function formatCode(code) {
  const c = String(code ?? "");
  return /^\d{6}$/.test(c) ? `${c.slice(0, 3)} ${c.slice(3)}` : c;
}

/** Milliseconds left on a pairing code (0 once it has run out; Infinity when the time is unknown). */
export function msLeft(expiresAt, nowMs = Date.now()) {
  const t = Date.parse(expiresAt || "");
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : Infinity;
}

/** How long the pairing code still works, in words. */
export function expiryText(expiresAt, nowMs = Date.now()) {
  const left = msLeft(expiresAt, nowMs);
  if (left === Infinity) return "Works once.";
  if (left <= 0) return "This code has expired.";
  if (left >= 60000) {
    const m = Math.ceil(left / 60000);
    return `Works once, for the next ${m} minute${m === 1 ? "" : "s"}.`;
  }
  const s = Math.ceil(left / 1000);
  return `Works once, for the next ${s} second${s === 1 ? "" : "s"}.`;
}

/** "Last seen 5 minutes ago" and the like. */
export function lastSeenText(device, nowMs = Date.now()) {
  const seen = Date.parse(device?.last_seen_at || "");
  if (!Number.isFinite(seen)) {
    const paired = Date.parse(device?.created_at || "");
    return Number.isFinite(paired) ? `Paired ${dayText(paired)}, not seen since` : "Not seen yet";
  }
  const ago = Math.max(0, nowMs - seen);
  if (ago < 2 * 60000) return "Last seen just now";
  if (ago < 60 * 60000) return `Last seen ${Math.floor(ago / 60000)} minutes ago`;
  if (ago < 24 * 3600000) { const h = Math.floor(ago / 3600000); return `Last seen ${h} hour${h === 1 ? "" : "s"} ago`; }
  return `Last seen ${dayText(seen)}`;
}

function dayText(ms) {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function msgHTML(msg, id = "") {
  if (!msg || !text(msg.text)) return "";
  return `<span class="pvmsg ${esc(msg.kind || "")}"${id ? ` id="${esc(id)}"` : ""} role="status">${esc(msg.text)}</span>`;
}

/** The switch, the network choice, the addresses and "Pair a device" (the computer only). */
export function remoteControlsHTML(remote, { msg = null, pairing = false, pending = null } = {}) {
  const on = remote?.enabled === true;
  const bind = bindOf(remote);
  // While a change is being saved, the switch and the choice stay where the
  // user put them; the line above and the rest still say what is saved.
  const switchOn = typeof pending?.enabled === "boolean" ? pending.enabled : on;
  const bindShown = pending?.bind === "lan" || pending?.bind === "tailscale" ? pending.bind : bind;
  const addrs = phoneAddresses(remote);
  const message = text(remote?.message);
  const radios = BINDS.map(b => `<label class="check phbind">
      <input type="radio" name="ph-bind" value="${b.value}" data-ph="bind"${b.value === bindShown ? " checked" : ""}>
      <span><b>${esc(b.label)}</b><span class="phbindhint${b.value === "lan" ? " warn" : ""}">${esc(b.hint)}</span></span>
    </label>`).join("");
  const list = addrs.length
    ? `<div class="phaddrs"><div class="pvlead">Your other devices can open Job Hound at:</div>
        <ul class="phaddr">${addrs.map(a => `<li><code>${esc(a.url)}</code> <span class="pvnote">${a.kind === "tailscale" ? "through Tailscale" : "on this Wi-Fi"}</span></li>`).join("")}</ul></div>`
    : "";
  let pairRow;
  if (!on) pairRow = `<span class="pvnote">Switch this on to pair a device.</span>`;
  else if (!addrs.length) pairRow = message ? "" : `<span class="pvnote">This is switched on, but no address is ready yet.</span>`;
  else pairRow = pairing ? "" : `<button class="btn" id="ph-pair" data-ph="pair">Pair a device</button>`;
  return `<div class="agtoggle">
      <div><div class="phstate">${ACCESS} is ${on ? '<span class="good">ON</span>' : '<span class="bad">OFF</span>'}</div></div>
      <label class="switch" title="${switchOn ? "Switch this off" : "Switch this on"}"><input type="checkbox" id="ph-enabled" data-ph="enabled" aria-label="${ACCESS}"${switchOn ? " checked" : ""}><span class="track"></span></label>
    </div>
    ${msgHTML(msg, "ph-remote-msg")}
    <div class="pvnote">${esc(KEEP_ON)}</div>
    <div class="pvnote">${esc(ALLOW_NETWORK)}</div>
    <fieldset class="phbinds"><legend>How other devices reach this computer</legend>${radios}</fieldset>
    ${on && bind === "lan" ? `<p class="agwarn"><b>Not encrypted.</b> Anyone on this Wi-Fi network could read what passes between the other device and Job Hound. Switch to Tailscale when you can.</p>` : ""}
    ${on && message ? `<div class="agnote warn phmessage">${esc(message)}</div>` : ""}
    ${list}
    ${pairRow ? `<div class="agrow">${pairRow}</div>` : ""}`;
}

// The two things to type on another computer: the program's own page there
// has the same two boxes. Each is a field, so it can also be selected.
const COPIES = Object.freeze([
  Object.freeze({ id: "addr", field: "ph-addr", label: "Address", what: "the address" }),
  Object.freeze({ id: "code", field: "ph-codebox", label: "Code", what: "the code" })
]);
const copyLabel = done => (done ? "Copied" : "Copy");
const copyName = (c, done) => (done ? `Copied ${c.what}` : `Copy ${c.what}`);

function computerHTML(pair, address) {
  const values = { addr: address, code: formatCode(pair.code) };
  const rows = COPIES.map(c => `<div class="phcopy"><label for="${c.field}">${c.label}</label><input class="edit" id="${c.field}" readonly value="${esc(values[c.id])}"><button class="btn tiny" type="button" id="ph-copy-${c.id}" data-ph="copy" data-id="${c.id}" aria-label="${copyName(c, pair.copied === c.id)}">${copyLabel(pair.copied === c.id)}</button></div>`).join("");
  return `<div class="phother"><div class="pvh">On another computer</div>
      <div class="pvlead">In Job Hound there, choose “I already use Job Hound on another computer” in the first set-up, or “Connect to another computer…” in the menu of its icon by the clock. Then type these:</div>
      ${rows}
      <span class="pvmsg warn" id="ph-copynote" role="status">${esc(pair.copyNote || "")}</span></div>`;
}

/** The pairing code, its QR picture, what to type on another computer, and how long it works; or that it ran out. */
export function pairingHTML(pair, nowMs = Date.now()) {
  if (!isObj(pair)) return "";
  const close = `<button class="btn tiny ghost" data-ph="pair-close">Close</button>`;
  if (msLeft(pair.expiresAt, nowMs) <= 0) {
    return `<div class="phpair" id="ph-pairbox">
        <div class="pvgone" id="ph-expiry">This code has expired. Make a new one to pair a device.</div>
        <div class="agrow"><button class="btn tiny" data-ph="pair">New code</button>${close}</div>
      </div>`;
  }
  const src = qrSrc(pair.qrSvg);
  const url = text(arr(pair.urls)[0]);
  const page = url.replace(/[?#].*$/, "");
  const address = plainAddress(url);
  const steps = src && page
    ? `Scan this with your phone's camera, or open <code>${esc(page)}</code> on the phone, then enter the code.`
    : page
      ? `On your phone, open <code>${esc(page)}</code> and enter this code.`
      : "Enter this code on the pairing page on the other device.";
  return `<div class="phpair" id="ph-pairbox">
      ${text(pair.message) ? `<p class="agwarn">${esc(pair.message)}</p>` : ""}
      ${address ? `<div class="pvh">On a phone</div>` : ""}
      <div class="pvlead">${steps}</div>
      <div class="phpairgrid">
        ${src ? `<img class="phqr" src="${esc(src)}" alt="QR code that opens the pairing page on your phone" width="176" height="176">` : ""}
        <div>
          <div class="phcode" aria-label="Pairing code">${esc(formatCode(pair.code))}</div>
          <div class="pvnote" id="ph-expiry">${esc(expiryText(pair.expiresAt, nowMs))}</div>
        </div>
      </div>
      ${address ? computerHTML(pair, address) : ""}
      <div class="agrow">${close}</div>
    </div>`;
}

/** The paired devices. On a phone only its own row can be removed. */
export function devicesHTML(devices, { onComputer = false, current = null, confirming = null, removing = null, nowMs = Date.now() } = {}) {
  const list = arr(devices).filter(isObj);
  if (!list.length) return `<span class="pvnote">${onComputer ? "No devices are paired yet." : "No devices are paired."}</span>`;
  const rows = list.map(d => {
    const id = String(d.id ?? "");
    const name = text(d.name) || "Device";
    const mine = !onComputer && current != null && id === String(current);
    const canRemove = onComputer || mine;
    let action = "";
    if (canRemove && removing != null && removing === id) {
      // No button while it is being removed: a second tap would ask twice.
      action = `<span class="fmeta">${mine ? "Unpairing…" : "Removing…"}</span>`;
    } else if (canRemove && confirming === id) {
      action = `<span class="phconfirm">${mine
        ? "Unpair this device? You'll need a new code from the computer Job Hound runs on to use it here again, and this device forgets the copy of Job Hound it keeps."
        : `Remove ${esc(name)}? It will need a new code to connect again.`}
        <button class="btn tiny danger" data-ph="remove-yes" data-id="${esc(id)}">${mine ? "Unpair" : "Remove"}</button>
        <button class="btn tiny ghost" data-ph="remove-no">Keep</button></span>`;
    } else if (canRemove) {
      action = `<button class="btn tiny ghost danger" data-ph="remove" data-id="${esc(id)}">${mine ? "Unpair this device" : "Remove"}</button>`;
    }
    return `<div class="filerow phdev">
        <span class="fn">${esc(name)}${mine ? ' <span class="pill">this device</span>' : ""}</span>
        <span class="fmeta">${esc(lastSeenText(d, nowMs))}</span>
        ${action}
      </div>`;
  }).join("");
  return `<div class="filelist">${rows}</div>`;
}

/** Everything under the heading, from the section's state. */
export function phoneBodyHTML(state, nowMs = Date.now()) {
  if (!state.loaded) return `<span class="pvmsg">Loading…</span>`;
  if (state.unpairedSelf) {
    return `<div class="agnote warn">This device is no longer paired, and is forgetting what it kept of Job Hound. To use Job Hound here again, pair it from the computer Job Hound runs on.</div>`;
  }
  // A window on the computer that Job Hound no longer lets in: not a phone,
  // and nothing here can be read until it is let in again.
  if (state.locked) return `<div class="agnote warn">${NOT_LET_IN_HERE}</div>`;
  let top;
  if (state.onComputer) {
    top = state.remote
      ? remoteControlsHTML(state.remote, { msg: state.remoteMsg, pairing: !!state.pair || !!state.startingPair, pending: state.pending })
      : `<div class="agnote bad"><b>Couldn't load this section.</b> ${esc(state.remoteError || "")}</div>`;
    top += msgHTML(state.pairMsg, "ph-pair-msg");
    top += `<div id="ph-pair-slot">${pairingHTML(state.pair, nowMs)}</div>`;
  } else {
    top = `<div class="pvnote phonly">${esc(PHONE_ONLY)}</div>`;
  }
  const devices = state.devicesError
    ? `<div class="pvmsg bad">${esc(state.devicesError)}</div>`
    : devicesHTML(state.devices, { onComputer: state.onComputer, current: state.current, confirming: state.confirming, removing: state.removing, nowMs });
  return `${top}
    <div class="phdevices">
      <div class="pvh">Paired devices</div>
      ${msgHTML(state.deviceMsg, "ph-device-msg")}
      ${devices}
    </div>`;
}

// ---------- state and the requests that change it ----------

/**
 * The section's data and the calls that change it. Every call resolves (a
 * refusal becomes a message in `state`) and leaves `state` showing what the
 * server has saved.
 */
export function createPhoneModel({ request = api, isComputer = onThisComputer, isLocked = () => connectionState() === "locked" } = {}) {
  const state = {
    loaded: false, onComputer: false, locked: false,
    remote: null, remoteError: "", remoteMsg: null,
    devices: [], current: null, devicesError: "", deviceMsg: null, confirming: null,
    pair: null, pairMsg: null, justPaired: "", unpairedSelf: false,
    // What is being changed right now: { enabled?, bind? } while phone access
    // is saved, the id of a device being removed, and whether a code is coming.
    pending: null, removing: null, startingPair: false
  };

  // A look that started before a change (or before a newer look) and answers
  // after it is older than what is shown, so it is dropped: the 30-second
  // refresh must not bring back a phone just removed or a switch just flipped.
  let remoteChanges = 0, deviceChanges = 0, deviceReads = 0, devicesShown = 0;

  async function loadDevices() {
    const seq = ++deviceReads, at = deviceChanges;
    try {
      const res = await request("/api/devices");
      if (seq < devicesShown || at !== deviceChanges) return true;
      devicesShown = seq;
      state.devices = arr(res?.devices).filter(isObj);
      state.current = res?.current ?? null;
      state.devicesError = "";
      return true;
    } catch (err) {
      if (seq < devicesShown || at !== deviceChanges) return false;
      state.devicesError = errText(err);
      return false;
    }
  }

  async function loadRemote() {
    const at = remoteChanges;
    try {
      const res = await request("/api/remote");
      if (at !== remoteChanges) return;
      state.remote = res;
      state.remoteError = "";
    } catch (err) {
      if (at === remoteChanges) state.remoteError = errText(err);
    }
  }

  async function load() {
    try { state.onComputer = !!(await isComputer()); } catch { state.onComputer = false; }
    // Not let in: every request would only be refused.
    state.locked = !state.onComputer && !!isLocked();
    if (!state.locked) await Promise.all([state.onComputer ? loadRemote() : null, loadDevices()]);
    state.loaded = true;
  }

  /**
   * Switch on/off or change the network; whatever is not given keeps its saved
   * value. Marks the change as pending before its first await, so a caller that
   * draws right after calling shows the controls where the user put them.
   */
  async function setRemote({ enabled, bind } = {}) {
    const saved = state.remote || {};
    const body = remoteBody(enabled ?? saved.enabled === true, bind ?? bindOf(saved));
    state.pending = { ...(typeof enabled === "boolean" ? { enabled } : {}), ...(bind ? { bind: body.bind } : {}) };
    try {
      state.remote = await request("/api/remote", { method: "PUT", body });
      remoteChanges += 1;
      state.remoteMsg = { text: "Saved", kind: "good" };
      return true;
    } catch (err) {
      state.remoteMsg = { text: errText(err), kind: "bad" };
      return false;
    } finally {
      state.pending = null;
    }
  }

  const ids = () => state.devices.map(d => String(d.id));

  async function startPairing() {
    state.startingPair = true;
    try {
      // Who is paired right now, read fresh: a phone that shows up after this
      // is the one that used the code. A list that was never loaded (or is old)
      // would make a phone paired long ago look new. If it can't be read now,
      // the first look that works sets it (see pollDevices).
      const known = (await loadDevices()) ? ids() : null;
      const res = await request("/api/pair/start", { method: "POST", body: {} });
      state.pair = {
        code: String(res?.code ?? ""), expiresAt: text(res?.expiresAt), urls: arr(res?.urls).map(String),
        qrSvg: typeof res?.qrSvg === "string" ? res.qrSvg : "", message: text(res?.message),
        known
      };
      state.pairMsg = null;
      state.justPaired = "";
      return true;
    } catch (err) {
      state.pairMsg = { text: errText(err), kind: "bad" };
      return false;
    } finally {
      state.startingPair = false;
    }
  }

  function closePairing() { state.pair = null; }

  /** Look at the devices again; while a code is showing, a new one means it worked. */
  async function pollDevices() {
    const ok = await loadDevices();
    if (ok && state.pair && !Array.isArray(state.pair.known)) {
      state.pair.known = ids();               // the list could not be read when the code was made
      return ok;
    }
    if (ok && state.pair) {
      const fresh = state.devices.find(d => !state.pair.known.includes(String(d.id)));
      if (fresh) {
        state.justPaired = text(fresh.name) || "Device";
        state.pair = null;
        state.deviceMsg = { text: `${state.justPaired} is paired.`, kind: "good" };
      }
    }
    return ok;
  }

  async function removeDevice(id) {
    const mine = !state.onComputer && state.current != null && String(state.current) === String(id);
    state.removing = String(id);
    try {
      await request(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
      deviceChanges += 1;
      state.confirming = null;
      if (mine) { state.unpairedSelf = true; return true; }
      state.devices = state.devices.filter(d => String(d.id) !== String(id));
      state.deviceMsg = { text: "Removed", kind: "good" };
      await loadDevices();
      return true;
    } catch (err) {
      state.confirming = null;
      state.deviceMsg = { text: errText(err), kind: "bad" };
      return false;
    } finally {
      state.removing = null;
    }
  }

  return { state, load, loadRemote, loadDevices, setRemote, startPairing, closePairing, pollDevices, removeDevice };
}

// ---------- a phone that unpaired itself ----------

/**
 * Forget everything this browser kept of Job Hound, then go to the pairing
 * page. Called once a phone has unpaired itself: without this the tracker —
 * roles, notes, the applicant details with their EEO answers, skill facts —
 * would stay in the phone's storage, and the service worker would still open
 * the app from its offline copy whenever the computer can't be reached. Every
 * "jobdash…" key in local and session storage goes, the service worker is
 * unregistered and its caches deleted. The page may still write once on its
 * way out (a last save of what was open), so the storage is wiped again then.
 * Whatever the browser lacks is skipped; nothing here throws.
 */
export async function forgetThisBrowser({
  storage = globalThis.localStorage, session = globalThis.sessionStorage,
  serviceWorker = globalThis.navigator?.serviceWorker, cacheStore = globalThis.caches,
  page = globalThis.window, go = url => globalThis.location?.replace?.(url)
} = {}) {
  const ours = k => typeof k === "string" && k.startsWith("jobdash");
  const wipe = () => {
    for (const s of [storage, session]) {
      try {
        const keys = [];
        for (let i = 0; i < s.length; i++) keys.push(s.key(i));
        for (const k of keys) if (ours(k)) s.removeItem(k);
      } catch { /* no such storage here */ }
    }
  };
  try { await Promise.all(arr(await serviceWorker?.getRegistrations?.()).map(r => r?.unregister?.())); } catch { /* no service worker */ }
  try { await Promise.all(arr(await cacheStore?.keys?.()).filter(ours).map(n => cacheStore.delete(n))); } catch { /* no caches */ }
  wipe();
  try { page?.addEventListener?.("pagehide", wipe, { once: true }); } catch { /* not a page */ }
  try { go("/pair"); } catch { /* nowhere to go */ }
}

// ---------- the section ----------

const SECTION_HTML = `<div class="agsection phsection" id="ph-section">
    <h3>${NAME}</h3>
    <div class="pvlead" id="ph-lead">Use this Job Hound on your phone or on another computer too.</div>
    <div id="ph-body"><span class="pvmsg">Loading…</span></div>
  </div>`;

/** { html, wire(rootEl) } — the contract with agent.js. */
export function phoneSection() {
  return { html: SECTION_HTML, wire: rootEl => { wirePhone(rootEl); } };
}


// ---------- keeping the keyboard focus across a redraw ----------

// Drawing the section again replaces its controls, and the browser then drops
// the keyboard focus on the page itself. (The same few lines as in
// providers.js: each section loads on its own, so neither imports the other.)
const focusKey = el => [
  el?.id || "", el?.tagName || "", el?.dataset?.pv ?? el?.dataset?.ph ?? "", el?.dataset?.id ?? "",
  el?.dataset?.slot ?? "", el?.dataset?.field ?? "", el?.type === "radio" ? el.value : ""
].join("\u0001");

/** draw(), then give the focus back to the control that had it, if draw() replaced it. */
export function holdFocus(section, doc, draw) {
  const had = doc?.activeElement;
  const mark = had && had !== doc.body && section?.contains?.(had) ? focusKey(had) : null;
  draw();
  if (!mark) return;
  const now = doc.activeElement;
  if (now && now !== doc.body && section.contains?.(now)) return;      // it was not replaced
  const again = [...(section.querySelectorAll?.("input,select,button,summary,textarea") || [])].find(el => focusKey(el) === mark);
  again?.focus?.({ preventScroll: true });
}

// ---------- wiring ----------

export const TICK_MS = 1000;            // the pairing countdown
export const PAIR_POLL_EVERY = 3;       // ticks between looks for the newly paired phone
export const REFRESH_MS = 30000;        // addresses, the server's message, "last seen" (a fallback:
                                        // a change to phone access itself arrives as "remote-setting")

// Sections already wired, so wire() called twice does not attach everything twice.
const wired = new WeakMap();

/**
 * Attach the section inside rootEl and load it. The dependencies are there for
 * the tests; the page uses the defaults. Returns { model, stop } (or null when
 * the section is not in rootEl); calling it again for the same section returns
 * the same handle and attaches nothing more. Every timer, and the listener for
 * "remote-setting" on the app bus, stops by itself once the panel has left the
 * page.
 */
export function wirePhone(rootEl, {
  request = api, isComputer = onThisComputer, isLocked = () => connectionState() === "locked", now = () => Date.now(),
  timers = { setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: id => clearInterval(id) },
  doc = globalThis.document, events = bus, forget = forgetThisBrowser, copy = copyText
} = {}) {
  const section = rootEl?.querySelector?.("#ph-section");
  if (!section) return null;
  if (wired.has(section)) return wired.get(section);
  const model = createPhoneModel({ request, isComputer, isLocked });
  const { state } = model;
  const find = sel => section.querySelector(sel);
  const alive = () => section.isConnected !== false && rootEl.isConnected !== false;
  let ticker = null, refresher = null, ticks = 0, polling = false;

  // Phone access changed (in another window, or on the computer while this is
  // a phone): sync.js passes the feed's change on as "remote-setting". Read it
  // again now rather than at the next 30-second look.
  const onRemoteSetting = () => {
    if (!state.loaded) return;               // the first load is on its way and will show it
    refresh().catch(err => { console.warn(`${NAME}:`, err); });
  };
  events?.addEventListener?.("remote-setting", onRemoteSetting);

  function stop() {
    if (ticker !== null) { timers.clearInterval(ticker); ticker = null; }
    if (refresher !== null) { timers.clearInterval(refresher); refresher = null; }
    events?.removeEventListener?.("remote-setting", onRemoteSetting);
  }
  const handle = { model, stop };
  wired.set(section, handle);

  function render() {
    if (!alive()) { stop(); return; }
    holdFocus(section, doc, () => {
      const lead = find("#ph-lead");
      if (lead && state.loaded) lead.textContent = state.onComputer ? LEAD_COMPUTER : LEAD_PHONE;
      const body = find("#ph-body");
      if (body) body.innerHTML = phoneBodyHTML(state, now());
    });
    syncTicker();
  }

  // The countdown runs only while a live code is showing.
  function syncTicker() {
    const live = !!state.pair && msLeft(state.pair.expiresAt, now()) > 0;
    if (live && ticker === null) { ticks = 0; ticker = timers.setInterval(tick, TICK_MS); }
    else if (!live && ticker !== null) { timers.clearInterval(ticker); ticker = null; }
  }

  async function tick() {
    if (!alive()) { stop(); return; }
    if (!state.pair) { syncTicker(); return; }
    if (msLeft(state.pair.expiresAt, now()) <= 0) { render(); return; }   // shows "expired", stops the countdown
    const el = find("#ph-expiry");
    if (el) el.textContent = expiryText(state.pair.expiresAt, now());
    ticks += 1;
    if (ticks % PAIR_POLL_EVERY === 0 && !polling) {
      polling = true;
      const before = state.pair;
      try { await model.pollDevices(); } finally { polling = false; }
      if (before !== state.pair) render();      // the phone has paired
    }
  }

  async function refresh() {
    if (!alive()) { stop(); return; }
    if (doc && doc.hidden) return;
    if (state.unpairedSelf) return;
    // Not let in when it last looked: look again from the start (it may be now).
    if (state.locked) { await model.load(); render(); return; }
    await Promise.all([state.onComputer ? model.loadRemote() : null, model.loadDevices()]);
    // Not while the user is in the middle of confirming a removal.
    if (!state.confirming) render();
  }

  // Copy the address or the code. The buttons and the note change in place:
  // drawing the section again would take away the selection that is left for
  // the user to copy by hand when the browser won't.
  async function copyFrom(id) {
    const pair = state.pair;
    const field = find(`#${COPIES.find(c => c.id === id)?.field}`);
    if (!pair || !field) return;
    const done = await copy(field.value, { field });
    if (state.pair !== pair) return;               // closed, used, or a new code meanwhile
    pair.copied = done ? id : "";                  // the clipboard holds the last one only
    pair.copyNote = done ? "" : COPY_UNAVAILABLE;
    for (const c of COPIES) {
      const btn = find(`#ph-copy-${c.id}`);
      if (!btn) continue;
      btn.textContent = copyLabel(pair.copied === c.id);
      btn.setAttribute?.("aria-label", copyName(c, pair.copied === c.id));
    }
    const note = find("#ph-copynote");
    if (note) note.textContent = pair.copyNote;
  }

  // Changes run one after another, each from what is saved by then.
  let queue = Promise.resolve();
  const serial = fn => (queue = queue.then(fn, fn).catch(err => { console.warn(`${NAME}:`, err); }));

  section.addEventListener("change", e => {
    const t = e.target;
    const kind = t?.dataset?.ph;
    if (kind === "enabled") {
      const enabled = !!t.checked;
      serial(async () => {
        state.remoteMsg = { text: "Saving…", kind: "" };
        const saving = model.setRemote({ enabled });
        render();
        await saving;
        if (!state.remote?.enabled) model.closePairing();
        render();
      });
    } else if (kind === "bind") {
      const bind = t.value === "lan" ? "lan" : "tailscale";
      serial(async () => {
        if (bindOf(state.remote) === bind) { render(); return; }
        state.remoteMsg = { text: "Saving…", kind: "" };
        const saving = model.setRemote({ bind });
        render();
        await saving;
        render();
      });
    }
  });

  section.addEventListener("click", e => {
    const t = e.target?.closest ? e.target.closest("[data-ph]") : e.target;
    const kind = t?.dataset?.ph;
    if (kind === "pair") {
      // Marked at once, not when the queue gets to it: a second tap meanwhile
      // would make a second code and cancel the first.
      if (t.disabled || state.startingPair) return;
      t.disabled = true;
      state.startingPair = true;
      serial(async () => {
        if (!alive()) return;
        state.deviceMsg = null;
        await model.startPairing();
        render();
      });
    } else if (kind === "copy") {
      copyFrom(String(t.dataset.id ?? "")).catch(err => { console.warn(`${NAME}:`, err); });
    } else if (kind === "pair-close") {
      model.closePairing();
      render();
    } else if (kind === "remove") {
      if (state.removing != null) return;
      state.confirming = String(t.dataset.id ?? "");
      state.deviceMsg = null;
      render();
    } else if (kind === "remove-no") {
      state.confirming = null;
      render();
    } else if (kind === "remove-yes") {
      if (t.disabled || state.removing != null) return;
      const id = String(t.dataset.id ?? "");
      t.disabled = true;
      state.removing = id;
      state.deviceMsg = null;
      render();
      serial(async () => {
        await model.removeDevice(id);
        render();
        // This phone unpaired itself: it forgets what it kept, and leaves.
        if (state.unpairedSelf) await forget();
      });
    }
  });

  (async () => {
    await model.load();
    render();
    if (alive() && refresher === null) refresher = timers.setInterval(refresh, REFRESH_MS);
  })();

  return handle;
}
