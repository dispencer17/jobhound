// Shared helpers — no dependencies.

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

export function escRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

export function genId() {
  return "j" + Math.random().toString(36).slice(2, 9);
}

export function nowISO() {
  return new Date().toISOString();
}

export function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// Accepts only http(s) URLs; everything else becomes "".
export function httpUrl(u) {
  if (typeof u !== "string") return "";
  const s = u.trim();
  return /^https?:\/\//i.test(s) ? s : "";
}

// Canonical form of a posting URL for duplicate detection: lowercased, no
// protocol, no leading "www.", no trailing slash, hash dropped, and common
// tracking query params stripped. Returns "" for non-URLs.
const TRACKING_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gh_src", "src", "ref", "referrer"];
export function normalizeUrl(u) {
  if (typeof u !== "string") return "";
  const s = u.trim();
  if (!s) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s);
    const host = url.host.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.replace(/\/+$/, "");
    const params = new URLSearchParams(url.search);
    TRACKING_PARAMS.forEach(p => params.delete(p));
    params.sort();
    const q = params.toString();
    return host + path + (q ? "?" + q : "");
  } catch (e) {
    return s.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "").split("#")[0];
  }
}

export function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso.length === 10 ? iso + "T12:00:00" : iso);
  return isNaN(d) ? "—" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Run async work that shares a name one piece after another, in the order it
// was asked for. A read-modify-write of one setting started while another is
// still on its way would read the row from before it, and its save would undo
// the first one's change. Returns what fn() returns (or its rejection).
const turns = new Map();
export function inTurn(name, fn) {
  const before = turns.get(name) || Promise.resolve();
  const run = before.then(() => fn());
  const done = run.then(() => {}, () => {});
  turns.set(name, done);
  done.then(() => { if (turns.get(name) === done) turns.delete(name); });
  return run;
}

// Tiny app-wide event bus (state changes, sync events).
export const bus = new EventTarget();
export function emit(type, detail) { bus.dispatchEvent(new CustomEvent(type, { detail })); }
export function on(type, fn) { bus.addEventListener(type, fn); }
export function off(type, fn) { bus.removeEventListener(type, fn); }
