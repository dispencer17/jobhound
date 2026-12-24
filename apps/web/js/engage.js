// Engagement — how much attention each role actually gets.
//
// The cleanup review (and the weekly search, which reads this row to learn
// which companies you care about) needs a faithful record of attention, so
// everything that shows interest — or a lack of it — is logged, always, from
// the moment the app first loads on a device. Per role, per device:
//   o    detail OPENS (expanding a card or a table row)
//   c    posting CLICKS (following the link out to the employer)
//   e    EDITS (status, notes, stars, any field)
//   s    SEARCH hits (it came up in a search you typed)
//   v    days SEEN (on screen for a second or more — at most once a day)
//   sec  seconds spent with its details open
//   t    last deliberate touch (open, click, edit) · vd  last day seen
// plus `_q`: the device's recent searches ({q, at, n}).
// Kept per device and merged by max, so a phone and a laptop never overwrite
// each other's counts (kv.js). Pushed lazily — at most every 30 s.
//
// `since` records when logging began, so "never opened" on a role older than
// that reads as "no data", not "no interest".
import { kvGet, kvUpdate, DEVICE_ID } from "./kv.js";

const nowISO = () => new Date().toISOString();
const today = () => nowISO().slice(0, 10);

function update(fn) {
  kvUpdate("engagement", v => {
    const devices = { ...(v.devices || {}) };
    const mine = { ...(devices[DEVICE_ID] || {}) };
    fn(mine);
    devices[DEVICE_ID] = mine;
    return { since: v.since || nowISO(), devices };
  }, { lazy: true, silent: true });
}

function bump(jobId, field, by = 1, { touch = true } = {}) {
  if (!jobId) return;
  update(mine => {
    const e = { ...(mine[jobId] || {}) };
    if (field) e[field] = (e[field] || 0) + by;
    if (touch) e.t = nowISO();
    mine[jobId] = e;
  });
}

/** Start the clock on this device the first time the app loads. */
export function initEngagement() {
  if (!kvGet("engagement").since) update(() => {});
  window.addEventListener("pagehide", flushDwell);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushDwell(); });
}

export const trackOpen = jobId => { bump(jobId, "o"); openedAt.set(jobId, Date.now()); };
export const trackClick = jobId => bump(jobId, "c");
/** A deliberate change (status, notes, stars, a field). */
export const trackEdit = jobId => bump(jobId, "e");
/** Kept for older call sites: an edit. */
export const trackTouch = trackEdit;

// ---------- time with the details open ----------
const openedAt = new Map();
export function trackClose(jobId) {
  const at = openedAt.get(jobId);
  openedAt.delete(jobId);
  if (!at) return;
  const sec = Math.min(900, Math.round((Date.now() - at) / 1000));   // cap: a card left open overnight isn't 8 hours of interest
  if (sec >= 2) bump(jobId, "sec", sec, { touch: false });
}
function flushDwell() { for (const id of [...openedAt.keys()]) { trackClose(id); openedAt.set(id, Date.now()); } }

// ---------- searches ----------
/** A search the user typed and the roles it turned up. Roles count as "searched for" only when the result is specific (≤ 25). */
export function trackSearch(q, jobIds) {
  q = String(q || "").trim().toLowerCase();
  if (q.length < 2) return;
  update(mine => {
    const list = Array.isArray(mine._q) ? mine._q : [];
    if (list[0]?.q === q && Date.now() - Date.parse(list[0].at) < 10 * 60000) return;  // same search, still typing / revisiting
    mine._q = [{ q, at: nowISO(), n: jobIds.length }, ...list].slice(0, 60);
    if (jobIds.length && jobIds.length <= 25) {
      for (const id of jobIds) mine[id] = { ...(mine[id] || {}), s: ((mine[id] || {}).s || 0) + 1 };
    }
  });
}

// ---------- seen on screen ----------
// A role that keeps scrolling past without being opened is a signal too.
const timers = new Map();
let observer = null;
function seenObserver() {
  return observer ||= new IntersectionObserver(entries => {
    for (const en of entries) {
      const id = en.target.dataset.id;
      if (!id) continue;
      if (en.isIntersecting) {
        if (!timers.has(id)) timers.set(id, setTimeout(() => { timers.delete(id); markSeen(id); }, 1000));
      } else { clearTimeout(timers.get(id)); timers.delete(id); }
    }
  }, { threshold: 0.5 });
}
export function watchImpressions(root) {
  if (!root || typeof IntersectionObserver === "undefined") return;
  const observeAll = () => root.querySelectorAll(".card[data-id], tr[data-id]").forEach(el => seenObserver().observe(el));
  observeAll();
  new MutationObserver(observeAll).observe(root, { childList: true, subtree: true });
}
function markSeen(jobId) {
  const day = today();
  const cur = kvGet("engagement").devices?.[DEVICE_ID]?.[jobId];
  if (cur?.vd === day) return;
  update(mine => { const e = { ...(mine[jobId] || {}) }; e.v = (e.v || 0) + 1; e.vd = day; mine[jobId] = e; });
}

// ---------- reading it back ----------
/** Totals across devices. */
export function engagementFor(jobId) {
  const out = { opens: 0, clicks: 0, edits: 0, searchHits: 0, daysSeen: 0, seconds: 0, last: "", lastSeen: "" };
  for (const jobs of Object.values(kvGet("engagement").devices || {})) {
    const e = jobs?.[jobId];
    if (!e) continue;
    out.opens += e.o || 0;
    out.clicks += e.c || 0;
    out.edits += e.e || 0;
    out.searchHits += e.s || 0;
    out.daysSeen += e.v || 0;
    out.seconds += e.sec || 0;
    if (String(e.t || "") > out.last) out.last = e.t;
    if (String(e.vd || "") > out.lastSeen) out.lastSeen = e.vd;
  }
  return out;
}

/** The user's recent searches across devices, newest first. */
export function recentSearches(limit = 20) {
  const all = [];
  for (const jobs of Object.values(kvGet("engagement").devices || {})) for (const q of jobs?._q || []) all.push(q);
  all.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const seen = new Set();
  return all.filter(q => !seen.has(q.q) && seen.add(q.q)).slice(0, limit);
}

export function trackingSince() {
  return kvGet("engagement").since || "";
}
