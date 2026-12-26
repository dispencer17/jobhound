// Synced settings rows for the agent features (applications, engagement,
// confirmed skills, application preferences, applicant details).
//
// WHY NOT ON THE JOB
// normalizeJob() is an allowlist and Job Hound's search rewrites whole job
// payloads, so state that changes every few seconds while an agent works (an
// application's stage, a click counter) would be clobbered from both sides.
// These live in their own settings rows instead, each with a MERGE rule, so
// two devices editing different parts of the same row both win:
//   applications  per-role records, newest updatedAt wins per role
//   engagement    per-device counters (a grow-only counter per device), so a
//                 phone and a laptop never overwrite each other's clicks
//   skill_facts   per-fact, newest wins
//   people        per person, with their logs joined (people.js mergePeople)
//   suggestions   per role, the people a search found (wayin.js); newest wins,
//                 and what is older than 30 days is dropped by the merge
//   signals       per company, growth news a search found (signals.js); newest wins,
//                 dropped after 60 days, or a year when the user said no
//   apply_prefs / applicant   whole row, newest wins (edited rarely, by hand)
//
// Local-first like the rest of the app: localStorage is the source of truth for
// the UI, and sync.js pushes dirty rows (read-merge-write) and applies remote
// ones through applyRemoteKv().
import { emit, todayISO } from "./util.js";
import { mergePeople, normalizePerson } from "./people.js";

// No accounts, so no account suffix on the key (state.js says why).
const KEY = "jobdash_kv_v1";

const nowISO = () => new Date().toISOString();
const isObj = v => v && typeof v === "object" && !Array.isArray(v);

// A stamp that wins against `after`: now, or one millisecond past it when this
// device's clock is behind the one that wrote it. Job Hound keeps a row only
// when its stamp is strictly newer than the stored one.
function stampAfter(after) {
  const now = nowISO();
  const prev = Date.parse(after || "");
  if (!Number.isFinite(prev) || new Date(prev).toISOString() < now) return now;
  return new Date(prev + 1).toISOString();
}

// One random id per browser. Engagement counters are kept per device, so a
// phone and a laptop never overwrite each other's clicks. It says nothing
// about who follows an agent task: tasks belong to Job Hound, and any open
// window follows any of them.
export const DEVICE_ID = (() => {
  try {
    let d = localStorage.getItem("jobdash_device");
    if (!d) { d = "d" + Math.random().toString(36).slice(2, 10); localStorage.setItem("jobdash_device", d); }
    return d;
  } catch { return "d-anon"; }
})();

// ---------- merge rules ----------
function mergeItemsByStamp(a = {}, b = {}) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    if (!isObj(v)) continue;
    if (!out[k] || String(v.updatedAt || "") > String(out[k].updatedAt || "")) out[k] = v;
  }
  return out;
}

/** Two copies of one device's recent searches → one list, newest first, deduped. */
export function mergeQueries(a, b) {
  const all = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter(x => x && x.q && x.at);
  const seen = new Set();
  return all.sort((x, y) => String(y.at).localeCompare(String(x.at)))
    .filter(x => { const k = x.q + "|" + x.at; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 60);
}

// Dropped by the merge itself: were only one side to remove them, the next
// device to sync would put them back.
const SUGGESTION_MS = 30 * 86400000;   // the server's SUGGESTION_DAYS (pipelines/people.mjs)
const stillFresh = items => Object.fromEntries(Object.entries(items).filter(([, v]) => Date.now() - Date.parse(v?.at) < SUGGESTION_MS));
// A company turned down stays known for longer, so it is not found again.
const currentSignals = items => Object.fromEntries(Object.entries(items).filter(([, v]) => Date.now() - Date.parse(v?.at) < (v?.state === "dismissed" ? 365 : 60) * 86400000));

const RULES = {
  applications: {
    empty: () => ({ items: {} }),
    merge: (a, b) => ({ items: mergeItemsByStamp(a?.items, b?.items) })
  },
  // Every counter is grow-only per device, so max() is a lossless merge of
  // two copies of the same device's row; strings (timestamps, days) keep the
  // later one. "_q" is the device's recent-searches list, merged by time.
  engagement: {
    empty: () => ({ since: "", devices: {} }),
    merge: (a, b) => {
      const devices = { ...(a?.devices || {}) };
      for (const [dev, jobs] of Object.entries(b?.devices || {})) {
        const mine = { ...(devices[dev] || {}) };
        for (const [id, e] of Object.entries(jobs || {})) {
          if (id === "_q") { mine._q = mergeQueries(mine._q, e); continue; }
          const m = mine[id] || {};
          const out = { ...m };
          for (const [f, v] of Object.entries(e || {})) {
            if (typeof v === "number") out[f] = Math.max(Number(m[f]) || 0, v);
            else if (typeof v === "string") out[f] = String(m[f] || "") > v ? m[f] : v;
          }
          mine[id] = out;
        }
        devices[dev] = mine;
      }
      const since = [a?.since, b?.since].filter(Boolean).sort()[0] || "";
      return { since, devices };
    }
  },
  // "Add a role from its link" requests, per role, newest updatedAt wins —
  // queued on any device, looked up by Job Hound on the computer (addrole.js).
  lookups: {
    empty: () => ({ items: {} }),
    merge: (a, b) => ({ items: mergeItemsByStamp(a?.items, b?.items) })
  },
  skill_facts: {
    empty: () => ({ items: {} }),
    merge: (a, b) => ({ items: mergeItemsByStamp(a?.items, b?.items) })
  },
  people: {
    empty: () => ({ items: {} }),
    merge: (a, b) => ({ items: mergePeople(a?.items, b?.items) })
  },
  suggestions: {
    empty: () => ({ items: {} }),
    merge: (a, b) => ({ items: stillFresh(mergeItemsByStamp(a?.items, b?.items)) })
  },
  signals: {
    empty: () => ({ items: {} }),
    merge: (a, b) => ({ items: currentSignals(mergeItemsByStamp(a?.items, b?.items)) })
  },
  apply_prefs: { empty: () => ({}), merge: null },
  applicant: { empty: () => ({}), merge: null }
};
export const KV_KEYS = Object.keys(RULES);

// ---------- local cache ----------
// { [key]: { value, updatedAt, dirty } }
let cache = {};
try { cache = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { cache = {}; }
for (const k of KV_KEYS) if (!cache[k]) cache[k] = { value: RULES[k].empty(), updatedAt: "", dirty: false };

function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch { /* quota — UI still works from memory */ }
}

export function kvGet(key) { return cache[key]?.value ?? RULES[key]?.empty(); }

// Lazy rows (engagement counters) push at most every 30 s, and when the tab is
// hidden — not once per card click.
let lazyTimer = null;
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => { if (document.hidden && kvHasDirty()) emit("dirty"); });
}

// A whole row (apply_prefs, applicant) is kept only when its stamp is newer
// than the stored one, so its edit is stamped after the row it replaces —
// the last one this browser saved or received — even when the device that
// saved that row has a clock running ahead of this one.
const editedAt = key => (RULES[key]?.merge ? nowISO() : stampAfter(cache[key]?.updatedAt));
// Not earlier than `stamp` (the edit's), nor than now: what a whole row is
// saved under.
function notBefore(stamp) {
  const now = nowISO();
  const t = Date.parse(stamp || "");
  if (!Number.isFinite(t)) return now;
  const iso = new Date(t).toISOString();
  return iso > now ? iso : now;
}

/** Replace a row's value (local), mark it for push, notify the UI. */
export function kvSet(key, value, { silent = false, lazy = false } = {}) {
  cache[key] = { value, updatedAt: editedAt(key), dirty: true };
  persist();
  if (lazy) { if (!lazyTimer) lazyTimer = setTimeout(() => { lazyTimer = null; emit("dirty"); }, 30000); }
  else emit("dirty");
  if (!silent) emit("kv-change", key);
}

export function kvUpdate(key, fn, opts) { kvSet(key, fn(structuredClone(kvGet(key))), opts); }

export function kvHasDirty() { return KV_KEYS.some(k => cache[k]?.dirty); }

// ---------- sync hooks (called by sync.js) ----------
/** Merge a remote settings row into the cache. Returns true if the local value changed. */
export function applyRemoteKv(row) {
  const key = row?.key;
  const rule = RULES[key];
  if (!rule) return false;
  const local = cache[key];
  const remote = row.payload || rule.empty();
  let next, dirty, updatedAt;
  if (rule.merge) {
    // Mergeable rows: union the two; push again only if we hold something
    // the remote row doesn't (our own echo merges to exactly the remote).
    next = rule.merge(local.value, remote);
    dirty = JSON.stringify(next) !== JSON.stringify(remote);
    updatedAt = local.updatedAt || row.updated_at;
  } else if (String(row.updated_at || "") > String(local.updatedAt || "")) {
    next = remote; dirty = false; updatedAt = row.updated_at;          // theirs is newer
  } else {
    next = local.value; updatedAt = local.updatedAt;                    // ours is newer
    dirty = local.dirty || JSON.stringify(local.value) !== JSON.stringify(remote);
  }
  const changed = JSON.stringify(next) !== JSON.stringify(local.value);
  cache[key] = { value: next, updatedAt, dirty };
  persist();
  if (changed) emit("kv-change", key);
  // Saved from here, but the stored row lacks it: another device saved over it
  // in the same moment. Send it again now, not at the next edit. (A row that
  // was already waiting has its own push on the way.)
  if (rule.merge && dirty && !local.dirty) emit("dirty");
  return changed;
}

/**
 * Another tab of the app on this address saved its copy of these rows to the
 * browser's storage (a "storage" event with KEY's new text). Each tab keeps
 * its own rows in memory and writes all of them back, so without this, the
 * next write here would put this tab's older rows over the other tab's edit
 * — lost for good if that tab closes before it saves. Mergeable rows are
 * merged; a whole row is taken when its stamp is newer. A row the other tab
 * had yet to save is saved from here too (merging the same row twice changes
 * nothing). Returns true if anything here changed.
 */
export function kvFromOtherTab(key, text) {
  if (key !== KEY || typeof text !== "string") return false;
  let other;
  try { other = JSON.parse(text); } catch { return false; }
  if (!isObj(other)) return false;
  const changedKeys = [];
  for (const k of KV_KEYS) {
    const theirs = other[k];
    if (!isObj(theirs) || !("value" in theirs)) continue;
    const local = cache[k];
    const rule = RULES[k];
    let next;
    if (rule.merge) {
      const value = rule.merge(local.value, theirs.value ?? rule.empty());
      if (JSON.stringify(value) === JSON.stringify(local.value)) continue;
      next = { value, updatedAt: local.updatedAt, dirty: local.dirty || theirs.dirty === true };
    } else {
      if (!(String(theirs.updatedAt || "") > String(local.updatedAt || ""))) continue;
      next = { value: theirs.value ?? rule.empty(), updatedAt: String(theirs.updatedAt), dirty: theirs.dirty === true };
    }
    cache[k] = next;
    changedKeys.push(k);
  }
  if (!changedKeys.length) return false;
  persist();
  if (changedKeys.some(k => cache[k].dirty)) emit("dirty");
  for (const k of changedKeys) emit("kv-change", k);
  return true;
}

/** After a full pull: rows that don't exist remotely but hold data locally need pushing. */
export function kvReconcile(remoteKeys) {
  let any = false;
  for (const k of KV_KEYS) {
    if (remoteKeys.has(k)) continue;
    if (JSON.stringify(cache[k].value) !== JSON.stringify(RULES[k].empty())) { cache[k].dirty = true; any = true; }
  }
  if (any) { persist(); emit("dirty"); }
}

/**
 * Push dirty rows: read the remote row, merge ours in, write the result.
 * `sb` is the sync client (local-client.js); its calls resolve { error } and
 * a save also returns `applied` and the `row` Job Hound stored.
 * - A row Job Hound refuses as malformed (400) leaves the queue with a line
 *   in the console; retrying it could never succeed and would hold up the
 *   rows behind it.
 * - A save Job Hound skips (it already holds a row at least as new): a
 *   mergeable row folds the stored one in and is saved once more (and stays
 *   queued if that is skipped too); a whole row takes the stored one, which
 *   is the newer.
 * - An edit made while a save was on its way is kept and stays queued.
 * Anything else (Job Hound unreachable, a phone not paired) throws, and the
 * whole push is retried.
 */
export async function kvFlush(sb) {
  for (const k of KV_KEYS) {
    const c = cache[k];
    if (!c?.dirty) continue;
    const rule = RULES[k];
    let value = c.value;
    let after = "";
    if (rule.merge) {
      const { data, error } = await sb.from("settings").select("payload").eq("key", k).maybeSingle();
      if (error) throw error;
      if (data?.payload) value = rule.merge(data.payload, c.value);
      after = data?.updated_at || "";
    }
    let res, updated_at;
    for (let tries = 0; ; tries++) {
      updated_at = rule.merge ? stampAfter(after) : notBefore(c.updatedAt);
      res = await sb.from("settings").upsert({ key: k, payload: value, updated_at }, { onConflict: "key" });
      // Another device saved between our read and our save: fold its row in
      // and save once more.
      if (rule.merge && tries === 0 && !res.error && res.applied === false && res.row) {
        value = rule.merge(res.row.payload || rule.empty(), value);
        after = res.row.updated_at || "";
        continue;
      }
      break;
    }
    if (res.error) {
      if (res.error.status === 400) {
        console.warn(`Job Hound refused the "${k}" setting, so it was left out of saving: ${res.error.message}`);
        if (cache[k] === c) { cache[k] = { ...c, dirty: false }; persist(); }
        continue;
      }
      throw res.error;
    }
    // The entry may have been replaced while the save was on its way: by an
    // edit, or only by the live feed's echo of this very save (Job Hound
    // announces a write before it answers the request) or a pull.
    const now = cache[k];
    const edited = now !== c;
    const stored = res.row && typeof res.row === "object" ? res.row : null;
    let next;
    if (res.applied === false && stored) {
      if (rule.merge) next = { value: rule.merge(stored.payload || rule.empty(), now.value), updatedAt: now.updatedAt || stored.updated_at, dirty: true };
      else next = edited ? now : { value: stored.payload ?? rule.empty(), updatedAt: stored.updated_at, dirty: false };
    } else {
      const stamp = stored?.updated_at || updated_at;
      if (!edited) next = { value, updatedAt: stamp, dirty: false };
      else if (rule.merge) {
        // Only what the entry holds beyond the row just saved still needs
        // saving; an echo holds nothing more, and must not keep it queued.
        const merged = rule.merge(value, now.value);
        const more = JSON.stringify(merged) !== JSON.stringify(rule.merge(value, value));
        next = more ? { value: merged, updatedAt: now.updatedAt, dirty: true } : { value: merged, updatedAt: stamp, dirty: false };
      }
      else if (JSON.stringify(now.value) === JSON.stringify(value)) next = { value, updatedAt: stamp, dirty: false };
      else next = now;                              // the newer local edit goes on the next push
    }
    const changed = JSON.stringify(next.value) !== JSON.stringify(now.value);
    cache[k] = next;
    persist();
    if (changed) emit("kv-change", k);
    if (rule.merge && next.dirty) emit("dirty");     // something arrived meanwhile: one more push
  }
}

// ---------- typed helpers ----------
// Applications: one record per job id.
// ---------- lookups ("add a role from its link") ----------
export function getLookup(jobId) {
  const r = kvGet("lookups").items?.[jobId];
  return r && !r.deleted ? r : null;
}
export function allLookups() {
  return Object.values(kvGet("lookups").items || {}).filter(r => r && !r.deleted);
}
export function putLookup(jobId, patch) {
  let out;
  kvUpdate("lookups", v => {
    const cur = v.items?.[jobId] && !v.items[jobId].deleted ? v.items[jobId] : { jobId, createdAt: nowISO() };
    out = { ...cur, ...patch, jobId, updatedAt: nowISO() };
    return { items: { ...(v.items || {}), [jobId]: out } };
  });
  return out;
}

export function getApplication(jobId) {
  const r = kvGet("applications").items?.[jobId];
  return r && !r.deleted ? r : null;
}
export function allApplications() {
  return Object.values(kvGet("applications").items || {}).filter(r => r && !r.deleted);
}
export function putApplication(jobId, patch) {
  let out;
  kvUpdate("applications", v => {
    const cur = v.items?.[jobId] && !v.items[jobId].deleted ? v.items[jobId] : { jobId, createdAt: nowISO() };
    out = { ...cur, ...patch, jobId, updatedAt: nowISO() };
    return { items: { ...(v.items || {}), [jobId]: out } };
  });
  return out;
}
export function removeApplication(jobId) {
  kvUpdate("applications", v => ({ items: { ...(v.items || {}), [jobId]: { jobId, deleted: true, updatedAt: nowISO() } } }));
}

// Confirmed skills ("facts") — what the candidate has told the agent.
// A new fact's id is derived from its topic (FNV-1a, 32 bit, base 36), so two
// windows finishing the same task write the same item and the per-item merge
// keeps one fact, not two. A hash, not a slug: "C++", "C#" and "C" must stay
// apart. The "f-" prefix cannot clash with the older random "f…" ids, which
// are kept as they are.
function factIdFor(topicKey) {
  let h = 2166136261;
  for (const ch of topicKey) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return "f-" + h.toString(36);
}
export function allFacts() {
  return Object.values(kvGet("skill_facts").items || {}).filter(f => f && !f.deleted)
    .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
}
export function addFacts(list) {
  if (!list?.length) return;
  kvUpdate("skill_facts", v => {
    const items = { ...(v.items || {}) };
    for (const f of list) {
      // One entry per topic: a newer answer about the same skill replaces the old.
      const topicKey = String(f.topic || "").toLowerCase().trim();
      const existing = Object.values(items).find(x => !x.deleted && String(x.topic || "").toLowerCase().trim() === topicKey);
      const id = existing?.id || factIdFor(topicKey);
      items[id] = { id, topic: f.topic, answer: f.answer, detail: f.detail || "", question: f.question || "",
        company: f.company || "", at: todayISO(), updatedAt: nowISO() };
    }
    return { items };
  });
}
export function removeFact(id) {
  kvUpdate("skill_facts", v => ({ items: { ...(v.items || {}), [id]: { id, deleted: true, updatedAt: nowISO() } } }));
}

// People (people.js has the rules). Records are read through normalizePerson,
// so what another device or a file held is always safe to show.
const newId = prefix => prefix + Math.random().toString(36).slice(2, 10);
let peopleFrom = null, peopleList = [];
export function allPeople() {
  const items = kvGet("people").items || {};
  if (items !== peopleFrom) {
    peopleFrom = items;
    peopleList = Object.values(items).filter(p => p && !p.deleted).map(normalizePerson).filter(p => p.id && p.name)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  return peopleList;
}
export function getPerson(id) { return allPeople().find(p => p.id === id) || null; }

// Change one person. Null when they are gone: an edit never brings back
// someone deleted on another device.
function changePerson(id, fn) {
  const cur = kvGet("people").items?.[id];
  if (!cur || cur.deleted) return null;
  kvUpdate("people", v => ({ items: { ...v.items, [id]: { ...v.items[id], ...fn(v.items[id]), id, updatedAt: stampAfter(cur.updatedAt) } } }));
  return getPerson(id);
}
/** Save a person: a new one when `id` is null. The log is changed only through logPerson and unlogPerson. */
export function putPerson(id, patch) {
  const { log: _log, id: _id, updatedAt: _at, deleted: _del, ...fields } = patch;
  if (id) return changePerson(id, () => fields);
  const made = newId("p");
  const { id: _none, ...clean } = normalizePerson({ ...fields, id: made });
  kvUpdate("people", v => ({ items: { ...(v.items || {}), [made]: { id: made, ...clean, createdAt: nowISO(), updatedAt: nowISO() } } }));
  return getPerson(made);
}
/** Add to a person's log: dir "out" (you wrote), "in" (they did) or "met". */
export function logPerson(id, { dir, text = "", at = nowISO() }) {
  return changePerson(id, p => ({
    log: [...(p.log || []), { id: newId("e"), at, dir, text }],
    ...(dir === "met" && (p.warmth || "stranger") === "stranger" ? { warmth: "met" } : {})
  }));
}
export function unlogPerson(id, entry) {
  return changePerson(id, p => ({ log: (p.log || []).map(x => (x?.id === entry ? { id: entry, gone: true } : x)) }));
}
const gone = (id, was) => ({ id, deleted: true, updatedAt: stampAfter(was?.updatedAt) });
export function removePerson(id) {
  kvUpdate("people", v => ({ items: { ...(v.items || {}), [id]: gone(id, v.items?.[id]) } }));
}
export function removeAllPeople() {
  kvUpdate("people", v => ({ items: Object.fromEntries(Object.entries(v.items || {}).map(([id, p]) => [id, p?.deleted ? p : gone(id, p)])) }));
}
/** Two copies of a role became one: links to `from` go to `to`. */
export function movePeopleRole(from, to) {
  for (const p of allPeople()) if (p.roles.includes(from)) putPerson(p.id, { roles: [...new Set(p.roles.map(r => (r === from ? to : r)))] });
}
/**
 * People from an export file. One already here takes the file's fields and
 * keeps both logs; one deleted here comes back under a new id, unless that has
 * already been done. `roleIds` maps the file's role ids to the ones used here.
 */
export function importPeople(list, roleIds = new Map()) {
  let n = 0;
  for (const raw of Array.isArray(list) ? list : []) {
    const p = normalizePerson(raw);
    if (!p.name) continue;
    p.roles = p.roles.map(r => roleIds.get(r) || r);
    const items = kvGet("people").items || {};
    const same = x => x.name.toLowerCase() === p.name.toLowerCase() && x.company.toLowerCase() === p.company.toLowerCase();
    const cur = items[p.id] && !items[p.id].deleted ? items[p.id] : items[allPeople().find(same)?.id];
    const id = cur?.id || (p.id && !Object.hasOwn(items, p.id) ? p.id : newId("p"));
    const mine = { ...p, id, updatedAt: stampAfter(cur?.updatedAt) };
    kvUpdate("people", v => ({ items: { ...(v.items || {}), ...mergePeople(cur ? { [id]: cur } : {}, { [id]: mine }) } }));
    n++;
  }
  return n;
}

// People a search found for a role, waiting for Keep or Not for me.
const word = v => (typeof v === "string" ? v : "");
/** → { at, people, found, dropped, looked } for a role, or null when nothing was looked for lately. */
export function suggestionsFor(jobId) {
  const row = stillFresh(kvGet("suggestions").items || {})[jobId];
  if (!row) return null;
  const people = (Array.isArray(row.people) ? row.people : []).filter(p => isObj(p) && p.id && word(p.name))
    .map(p => ({ ...Object.fromEntries(["id", "name", "title", "kind", "why", "email", "url", "seen", "date"].map(k => [k, word(p[k])])), own: p.own === true }));
  return { at: row.at, people, found: people.length > 0 || row.acted === true, dropped: Number(row.dropped) || 0, looked: (Array.isArray(row.looked) ? row.looked : []).map(word).filter(Boolean) };
}
/** Take one off the list; `refused` also keeps them from being found again for this role. */
export function dropSuggestion(jobId, id, refused = false) {
  const cur = kvGet("suggestions").items?.[jobId], p = cur?.people?.find(x => x?.id === id);
  if (!p) return;
  kvUpdate("suggestions", v => ({ items: { ...v.items, [jobId]: { ...cur, people: cur.people.filter(x => x?.id !== id), acted: true,
    refused: refused ? [...(cur.refused || []), p.name].slice(-50) : cur.refused || [], updatedAt: stampAfter(cur.updatedAt) } } }));
}

// ---------- signals ("Hiring soon") ----------
const SIGNAL_TEXT = ["id", "company", "kind", "place", "role", "quote", "why", "who", "whoTitle", "url", "posting", "date", "state", "at"];
export function allSignals() {
  return Object.values(currentSignals(kvGet("signals").items || {})).filter(s => isObj(s) && s.id !== "_last" && word(s.company))
    .map(s => ({ ...Object.fromEntries(SIGNAL_TEXT.map(k => [k, word(s[k])])), pasted: s.pasted === true }));
}
/** How the last look went, or null before the first. */
export function lastLook() {
  const x = kvGet("signals").items?._last;
  return x && word(x.at) ? { at: x.at, found: Number(x.found) || 0, dropped: Number(x.dropped) || 0, looked: (Array.isArray(x.looked) ? x.looked : []).map(word).filter(Boolean) } : null;
}
export function setSignal(id, patch) {
  const cur = kvGet("signals").items?.[id];
  if (cur) kvUpdate("signals", v => ({ items: { ...v.items, [id]: { ...cur, ...patch, updatedAt: stampAfter(cur.updatedAt) } } }));
}

// Preferences for applying (choices the user can make default).
export const DEFAULT_PREFS = {
  docs: "ask",          // ask | tailored | original
  reviewDocs: "ask",    // ask | yes | no
  reviewApp: "yes",     // ask | yes | no — review before submit is ON unless changed
  cover: "ask",         // ask | yes | no
  includeCv: "no",      // ask | yes | no — tailor the CV too
  lowFitThreshold: 5,   // the agent pushes back below this fit score
  askQuestions: true,   // let the agent ask about skills before editing
  sources: { resume: "", cv: "" },
  browser: "chrome"     // chrome | msedge — the browser Job Hound fills applications in
};
export function getPrefs() {
  const p = kvGet("apply_prefs") || {};
  return { ...DEFAULT_PREFS, ...p, sources: { ...DEFAULT_PREFS.sources, ...(p.sources || {}) } };
}
export function setPrefs(patch) {
  kvSet("apply_prefs", { ...getPrefs(), ...patch });
}

export function getApplicant() { return kvGet("applicant") || {}; }
export function setApplicant(v) { kvSet("applicant", v); }
