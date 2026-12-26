// Shared by panels-setup.test.mjs and data-walkthrough.test.mjs: a small page
// and a fake Job Hound, enough to drive the Setup panel (js/setup.js) and the
// walk-through (js/onboarding.js) without a browser. Not a test file itself
// (no .test.mjs), so node --test skips it. Import it before any app module:
// it puts its stand-ins on globalThis.
//
// THE PAGE
// document.getElementById finds an element the way a browser would: the
// page's own elements (added with page.add), or an element whose id="…" is in
// the HTML some element holds. An element found in HTML starts with what that
// HTML says: an input's value and whether it is checked or disabled, a
// textarea's text, a select's selected option. Setting an element's innerHTML
// forgets the elements that came from its old HTML, as a browser replaces
// them, so a step drawn again starts from its own HTML, not from what a test
// typed into the last one.
//
// JOB HOUND
// The settings routes with the store's stamp rules, the setup route with the
// server's own check (domain/setup.mjs checkSetup: a refusal is a 400 with its
// sentence; a phone gets the route's 403), the catalogue the server builds
// (routes/setup.mjs catalog()), health, providers (with their switches, and
// what the Install and Sign in buttons start: one job per program, as
// jh.setup holds it, never shown to a phone), models and documents.
// Everything else is a 404.
import { checkSetup } from "../server/src/domain/setup.mjs";
import { catalog, PHONE_REFUSAL } from "../server/src/http/routes/setup.mjs";

// ---------- storage ----------
class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
  key(i) { return [...this.m.keys()][i] ?? null; }
  get length() { return this.m.size; }
}
globalThis.localStorage = new MemStorage();

// ---------- the page ----------
const unesc = s => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

// The tag that carries id="…" in some HTML, read the way the browser would.
function tagIn(html, id) {
  const m = new RegExp(`<(\\w+)((?:[^>"]|"[^"]*")*?\\sid="${escRe(id)}"(?:[^>"]|"[^"]*")*)>`).exec(html);
  if (!m) return null;
  const [whole, tag, attrs] = m;
  const attr = name => { const a = new RegExp(`\\s${name}="([^"]*)"`).exec(attrs); return a ? unesc(a[1]) : undefined; };
  const flag = name => new RegExp(`\\s${name}(?=[\\s>/]|$)`).test(attrs);
  const dataset = {};
  for (const d of attrs.matchAll(/\sdata-([\w-]+)="([^"]*)"/g)) dataset[d[1].replace(/-(\w)/g, (_, c) => c.toUpperCase())] = unesc(d[2]);
  let value = attr("value") ?? "";
  const after = html.slice(m.index + whole.length);
  if (tag === "textarea") value = unesc(after.slice(0, after.indexOf("</textarea>")));
  if (tag === "select") {
    const inner = after.slice(0, after.indexOf("</select>"));
    const sel = /<option value="([^"]*)"[^>]*\sselected/.exec(inner) || /<option value="([^"]*)"/.exec(inner);
    value = sel ? unesc(sel[1]) : "";
  }
  return { tag, type: attr("type") || "", name: attr("name") || "", value, checked: flag("checked"), disabled: flag("disabled"), dataset, maxLength: attr("maxlength") };
}

export const page = (() => {
  const fixed = new Map();      // the page's own elements
  const found = new Map();      // id → element made from some element's HTML
  const doc = {
    activeElement: null, hidden: false, listeners: {},
    getElementById(id) {
      if (fixed.has(id)) return fixed.get(id);
      if (found.has(id)) return found.get(id);
      for (const holder of [...fixed.values(), ...found.values()]) {
        const t = tagIn(holder.innerHTML, id);
        if (!t) continue;
        const el = makeEl(id, { ...t, from: holder });
        found.set(id, el);
        return el;
      }
      return null;
    },
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener(type, fn, capture) { (this.listeners[type] ||= []).push({ fn, capture: capture === true || capture?.capture === true }); },
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(l => l.fn !== fn); },
    createElement: () => makeEl(""),
    body: null
  };
  // Forget the elements that came from this holder's HTML (and from theirs).
  function forget(holder) {
    for (const [id, el] of [...found]) {
      if (el.from === holder) { found.delete(id); el.isConnected = false; forget(el); }
    }
  }
  function makeEl(id, init = {}) {
    const classes = new Set();
    let html = "";
    let checked = !!init.checked;
    const el = {
      id, tagName: (init.tag || "div").toUpperCase(), type: init.type || "", name: init.name || "", from: init.from || null,
      value: init.value ?? "", disabled: !!init.disabled, hidden: false,
      // A radio button checked unchecks the others of its group, as in a
      // browser: those already looked up, and those still only in the HTML.
      get checked() { return checked; },
      set checked(v) {
        checked = !!v;
        if (!checked || el.type !== "radio" || !el.name) return;
        const sameName = new RegExp(`\\sname="${escRe(el.name)}"`);
        for (const m of (el.from ? el.from.innerHTML : "").matchAll(/<input\b[^>]*>/g)) {
          const id = sameName.test(m[0]) ? (/\sid="([^"]+)"/.exec(m[0]) || [])[1] : "";
          if (id && id !== el.id) { const other = doc.getElementById(id); if (other) other.checked = false; }
        }
        for (const other of found.values()) if (other !== el && other.type === "radio" && other.name === el.name) other.checked = false;
      },
      dataset: { ...(init.dataset || {}) }, maxLength: init.maxLength === undefined ? -1 : Number(init.maxLength),
      textContent: "", className: "", style: {}, listeners: {}, files: null, attrs: {}, isConnected: true,
      get innerHTML() { return html; },
      set innerHTML(v) { forget(el); html = String(v); },
      classList: {
        add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
        toggle: (c, on) => { const want = on === undefined ? !classes.has(c) : !!on; if (want) classes.add(c); else classes.delete(c); return want; }
      },
      addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
      removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter(x => x !== f); },
      fire(t, e = {}) {
        const ev = { type: t, target: el, preventDefault() {}, stopPropagation() {}, ...e };
        for (const f of [...(this.listeners[t] || [])]) f(ev);
        return ev;
      },
      click() { this.fire("click"); },
      focus() { doc.activeElement = el; },
      blur() { if (doc.activeElement === el) doc.activeElement = null; },
      querySelector: () => null, querySelectorAll: () => [], closest: () => null, contains: () => true,
      setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; },
      scrollIntoView() {}, insertAdjacentHTML(_w, h) { html += h; }, remove() {}
    };
    return el;
  }
  return {
    doc,
    add(id) {
      if (fixed.has(id)) forget(fixed.get(id));
      const el = makeEl(id);
      fixed.set(id, el);
      return el;
    },
    reset() { fixed.clear(); found.clear(); doc.activeElement = null; doc.listeners = {}; },
    /** Fire a document-level event the way a browser does: capturing listeners first, then the rest. */
    fireDoc(type, e = {}) {
      let stopped = false;
      const ev = { type, preventDefault() {}, stopPropagation() { stopped = true; }, ...e };
      const all = doc.listeners[type] || [];
      for (const l of all.filter(x => x.capture)) { if (!stopped) l.fn(ev); }
      for (const l of all.filter(x => !x.capture)) { if (!stopped) l.fn(ev); }
      return { stopped };
    }
  };
})();
globalThis.document = page.doc;
globalThis.MutationObserver = class { observe() {} disconnect() {} };

/** The page's own elements the walk-through and the panels use. */
export function freshPage() {
  page.reset();
  for (const id of ["overlay", "modalbox", "setupbar", "emptystate", "wbtn", "wpanel", "wgrid", "presetrow", "sort", "kpis", "cards", "reviewwrap", "deprecatedwrap", "tbody", "tableWrap", "countText", "lastedited", "comparebar", "comparecount", "methodfactors", "verline", "verfoot", "fCompany", "fStatus", "search", "savechip"]) page.add(id);
  return page;
}

/** A click on an element inside a container that listens for clicks (event delegation). */
export function clickIn(container, dataset) {
  const btn = { dataset, disabled: false };
  return container.fire("click", { target: { closest: () => btn, dataset } });
}

export const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

// ---------- Job Hound ----------
const after = stamp => {
  const now = new Date().toISOString();
  return !stamp || stamp < now ? now : new Date(Date.parse(stamp) + 1).toISOString();
};
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, blob: async () => null });

export const jh = {
  rows: new Map(), calls: [], trusted: true, reachable: true,
  // A window on the computer that Job Hound does not let in (any more).
  locked: false,
  providers: [], setup: {}, documents: [], catalogDown: false,
  reset() {
    this.rows = new Map(); this.calls = []; this.trusted = true; this.reachable = true; this.locked = false;
    this.providers = []; this.setup = {}; this.documents = []; this.catalogDown = false;
  },
  set(key, payload, updated_at = "2026-12-10T00:00:00.000Z") { this.rows.set(key, { key, payload, updated_at }); },
  payload(key) { return this.rows.get(key)?.payload ?? null; },
  puts(key) { return this.calls.filter(c => c.method === "PUT" && (!key || c.path === `/api/settings/${key}`)); }
};

globalThis.fetch = async (url, init = {}) => {
  const method = init.method || "GET";
  const u = new URL(String(url), "http://localhost");
  const path = u.pathname;
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  jh.calls.push({ method, path, query: u.search, body });
  if (!jh.reachable) throw new TypeError("Failed to fetch");
  if (jh.locked) {
    return path === "/api/health"
      ? reply(200, { ok: true, app: "job-hound", api: 2, locked: true })
      : reply(401, { ok: false, error: "Job Hound on this computer only answers browsers and programs it let in.", locked: true });
  }
  if (path === "/api/health") return reply(200, { ok: true, version: "0.1.0", trusted: jh.trusted, models: null, capabilities: ["tasks", "search"] });
  if (path === "/api/setup/catalog") {
    if (jh.catalogDown) return reply(500, { ok: false, error: "Job Hound could not build the catalogue." });
    return reply(200, { ok: true, ...JSON.parse(JSON.stringify(catalog())) });
  }
  if (path === "/api/providers") return reply(200, { ok: true, providers: structuredClone(jh.providers), models: [], fetchedAt: "2026-12-17T10:00:00.000Z", config: {}, ...(jh.trusted ? { setup: structuredClone(jh.setup) } : {}) });
  const job = /^\/api\/providers\/([\w-]+)\/setup(\/code)?$/.exec(path);
  if (job) {
    const [, id, code] = job;
    if (!jh.trusted) return reply(403, { ok: false, error: "A program can only be installed or signed in to on the computer Job Hound runs on." });
    if (code) return jh.setup[id]?.state === "running" ? reply(200, { ok: true, id }) : reply(409, { ok: false, error: "Nothing is waiting for a code." });
    if (method === "DELETE") { delete jh.setup[id]; return reply(200, { ok: true, id, setup: null }); }
    if (jh.setup[id]?.state === "running") return reply(409, { ok: false, error: "That is already running." });
    jh.setup[id] = { action: body.action, state: "running", startedAt: new Date().toISOString(), url: "", takesCode: false, message: "", detail: "" };
    return reply(202, { ok: true, id, setup: structuredClone(jh.setup[id]) });
  }
  const pm = /^\/api\/providers\/([\w-]+)$/.exec(path);
  if (pm && method === "PUT") {
    const p = jh.providers.find(x => x.id === pm[1]);
    if (p && typeof body.enabled === "boolean") { p.enabled = body.enabled; if (!body.enabled) p.status = "disabled"; }
    return reply(200, { ok: true, id: pm[1], config: Object.fromEntries(jh.providers.map(x => [x.id, { enabled: x.enabled !== false }])) });
  }
  if (path === "/api/models") return reply(200, { ok: true, models: { primary: null, stages: {} } });
  if (path === "/api/documents" && method === "GET") return reply(200, { ok: true, files: structuredClone(jh.documents) });
  if (path.startsWith("/api/documents/") && method === "PUT") {
    const name = decodeURIComponent(path.slice("/api/documents/".length));
    jh.documents = [{ name, path: name, size: 2048, updated_at: new Date().toISOString(), isDir: false }, ...jh.documents.filter(d => d.name !== name)];
    return reply(200, { ok: true });
  }
  const sm = /^\/api\/settings\/([\w%-]+)$/.exec(path);
  if (sm) {
    const key = decodeURIComponent(sm[1]);
    if (method === "GET") return reply(200, { ok: true, row: jh.rows.get(key) || null });
    if (method === "PUT") {
      let payload = body.payload;
      if (key === "setup") {
        if (!jh.trusted) return reply(403, { ok: false, error: PHONE_REFUSAL });
        const checked = checkSetup(payload);
        if (!checked.ok) return reply(400, { ok: false, error: checked.error });
        payload = checked.setup;
      }
      const stored = jh.rows.get(key);
      if (body.updated_at && stored && !(Date.parse(body.updated_at) > Date.parse(stored.updated_at))) return reply(200, { ok: true, applied: false, row: stored });
      const row = { key, payload, updated_at: body.updated_at || after(stored?.updated_at) };
      jh.rows.set(key, row);
      return reply(200, { ok: true, applied: true, row });
    }
  }
  return reply(404, { ok: false, error: "There is nothing at that address." });
};
