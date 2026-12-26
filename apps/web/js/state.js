import { SEED, SEED_VERSION, NEVER_EDITED_ISO } from "./seed.js";
import { STATUSES } from "./glossary.js";
import { genId, nowISO, todayISO, httpUrl, normalizeUrl, emit } from "./util.js";
import { activeFactors, scopeOf, setupRow, BUILT_IN } from "./setup-store.js";
import { DEFAULT_WEIGHT, weightOf } from "./scoring.js";
import { allPeople, importPeople, movePeopleRole } from "./kv.js";

// ---------- local storage keys ----------
// One person, one Job Hound: there are no accounts, so the keys carry no
// account suffix. Each address the app is opened at (localhost, 127.0.0.1, a
// phone's address) is its own browser storage; the server holds the truth and
// every one of them pulls it.
const KEY = "jobdash_v2";
const KEY_V1 = "jobdash_v1";
const KEY_UI = "jobdash_ui_v1";
const KEY_DIRTY = "jobdash_dirty_v1";

// ---------- normalization ----------
const str = (v, d = "") => (typeof v === "string" ? v : d);

// Payload schema version. Bump when normalizeJob gains fields the agent writes.
//   2 = provenance fields (salarySource/salaryQuote/flags/dataHistory)
//   3 = review lane (listing:"review", review{}, boardPresence, deadStrikes)
export const SCHEMA_VERSION = 3;

export const LISTINGS = ["active", "review", "deprecated"];

// Why a job is sitting in the review lane. The agent writes these codes; the UI
// turns them into a sentence. Keep in sync with the codes Job Hound's search
// writes (apps/server/src/domain/lanes.mjs) — an unknown code still renders,
// just generically.
export const REVIEW_REASONS = {
  "below-fit":        "Scored just under your match threshold",
  "comp-below-floor": "Pay is below your target range",
  "hard-requirement": "You may not meet a stated hard requirement",
  "unconfirmed":      "Only found on a job aggregator, not the employer's own board",
  "orphaned-posting": "Page still loads, but it's gone from the employer's board",
  "unverified-link":  "The posting couldn't be read automatically",
  "salary-conflict":  "Sources disagree about the pay range",
  "ambiguous-field":  "A stored detail may be wrong",
  "dead-1":           "One check said it's closed — confirming before removing",
  "location-outside": "Location isn't one you listed",
  "avoid-match":      "Matches something on your avoid list"
};

function normalizeReview(r) {
  const o = r && typeof r === "object" ? r : {};
  const dec = ["accepted", "dismissed", "deprecated"].includes(o.decision) ? o.decision : null;
  return {
    reasons: Array.isArray(o.reasons)
      ? o.reasons.filter(x => x && typeof x === "object").slice(0, 6).map(x => ({
          code: str(x.code, "unverified-link"),
          detail: str(x.detail),
          src: httpUrl(x.src)
        }))
      : [],
    since: /^\d{4}-\d{2}-\d{2}$/.test(str(o.since)) ? o.since : "",
    decision: dec,
    decidedAt: str(o.decidedAt),
    decidedBy: o.decidedBy === "agent" ? "agent" : (dec ? "user" : ""),
    note: str(o.note),
    // The reason codes the user settled with their decision. decideReview
    // clears `reasons` (a decided question is closed), so this is what tells a
    // search the user already answered "keep it" to that exact question.
    answered: Array.isArray(o.answered) ? o.answered.filter(c => typeof c === "string" && c).slice(0, 12) : [],
    // What the user told the agent about this role (from the feedback dialog).
    // tags are short machine codes (see review.js FEEDBACK_CHOICES); note is
    // free text. Mirrored into settings.decisions, which is what the search
    // actually reads — this copy is so the card can show "you said …".
    feedback: normalizeFeedback(o.feedback)
  };
}

function normalizeFeedback(f) {
  const o = f && typeof f === "object" ? f : {};
  return {
    tags: Array.isArray(o.tags) ? o.tags.filter(t => typeof t === "string" && t).slice(0, 8) : [],
    note: str(o.note).slice(0, 600),
    at: str(o.at)
  };
}

// A factor key in the data. Not an allowlist: a key the setup does not know
// may be a factor the user switched off or removed, or one from an import,
// and dropping it here would erase it from Job Hound on the next edit. Only
// what cannot be a key at all is left out (and a name every object already
// has, which would read back as a function).
const DATA_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const isDataKey = k => typeof k === "string" && DATA_KEY_RE.test(k) && !(k in Object.prototype);

// A number, or text that is one; anything else (null, "", true) is no value.
const numeric = v => (typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN));

function clampKeyed(raw, lo, hi) {
  const out = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (!isDataKey(k)) continue;
      const n = numeric(v);
      if (Number.isFinite(n)) out[k] = Math.max(lo, Math.min(hi, Math.round(n)));
    }
  }
  return out;
}
const clampScores = raw => clampKeyed(raw, 1, 10);

// The location text the research writes: the housing figures (col, rent,
// buy) and one line per factor scored per city (schools, airport, a place of
// the user's own). The ones every role had always exist; any other text key
// is kept as it came.
function normalizeLoc(L) {
  const out = { schools: "", col: "", rent: "", buy: "", airport: "" };
  for (const [k, v] of Object.entries(L)) {
    if (k !== "ls" && isDataKey(k) && typeof v === "string") out[k] = v;
  }
  out.ls = clampScores(L.ls);
  return out;
}

// Coerce anything (seed entries, imported JSON, remote rows, legacy saves)
// into a complete, safe job object. This is the single gate that prevents the
// old "imported job without loc_.ls crashes every sort" class of bug.
// What the server's city research last did for a role (enrich.mjs withRecord):
// `mark` names the setup it researched for, `month` how old its figures are,
// `tried` the day it last looked. It decides when the role is researched
// again, so it must survive this page's edits. Only valid parts are kept;
// a role with none has none.
function normalizeLocResearch(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return undefined;
  const out = {};
  if (typeof r.mark === "string" && /^[0-9a-f]{12}$/.test(r.mark)) out.mark = r.mark;
  if (typeof r.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(r.month)) out.month = r.month;
  if (typeof r.tried === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.tried)) out.tried = r.tried;
  return Object.keys(out).length ? out : undefined;
}

export function normalizeJob(raw) {
  const j = raw && typeof raw === "object" ? raw : {};
  const locResearch = normalizeLocResearch(j.locResearch);
  const L = j.loc_ && typeof j.loc_ === "object" ? j.loc_ : {};
  const isoDay = v => /^\d{4}-\d{2}-\d{2}$/.test(str(v)) ? v : "";
  // Backfill for jobs that predate addedDate: the agent's foundDate, else the
  // earliest status-history entry. Jobs older than both stay blank (sort last).
  const firstHistoryDate = Array.isArray(j.history)
    ? j.history.map(h => str(h?.date).slice(0, 10)).filter(d => isoDay(d)).sort()[0] || ""
    : "";
  return {
    id: str(j.id) || genId(),
    company: str(j.company, "—"),
    role: str(j.role, "—"),
    loc: str(j.loc, "—"),
    link: httpUrl(j.link),
    salary: str(j.salary, "TBD"),
    level: str(j.level),
    itar: !!j.itar,
    color: /^#[0-9a-fA-F]{3,8}$/.test(str(j.color)) ? j.color : "#3b5bdb",
    tech: Array.isArray(j.tech) ? j.tech.filter(t => typeof t === "string") : [],
    fit: str(j.fit),
    equity: str(j.equity),
    scores: clampScores(j.scores),
    // per-factor reasoning + source link (drives score tooltips); keyed by any
    // career/location factor key. Optional; agent and v5 migration populate it.
    why: (j.why && typeof j.why === "object")
      ? Object.fromEntries(Object.entries(j.why)
          .filter(([, v]) => v && typeof v === "object")
          .map(([k, v]) => [k, { note: str(v.note), src: httpUrl(v.src) }]))
      : {},
    net: Array.isArray(j.net)
      ? j.net.map(n => ({ name: str(n?.name, "link"), url: httpUrl(n?.url) })).filter(n => n.url)
      : [],
    loc_: normalizeLoc(L),
    status: STATUSES.includes(j.status) ? j.status : "Not applied",
    notes: str(j.notes),
    contacts: str(j.contacts),
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(str(j.deadline)) ? j.deadline : "",
    deadlineNote: str(j.deadlineNote),
    priority: Math.max(0, Math.min(5, Number(j.priority) || 0)),
    history: Array.isArray(j.history)
      ? j.history.filter(h => h && h.status && h.date)
          .map(h => ({ status: String(h.status), date: String(h.date) }))
      : [],
    // ---- agent fields (all optional; safe defaults keep manual/seed jobs valid) ----
    source: j.source === "agent" ? "agent" : "manual",
    // Three lanes, not two. "review" sits between active and deprecated: the
    // agent parks anything it cannot resolve on its own there, with reasons,
    // instead of guessing (which corrupts data) or dropping it (which loses
    // leads and hides the ambiguity in a chat summary nobody re-reads).
    listing: LISTINGS.includes(j.listing) ? j.listing : "active",
    lastVerified: /^\d{4}-\d{2}-\d{2}$/.test(str(j.lastVerified)) ? j.lastVerified : "",
    deprecatedReason: str(j.deprecatedReason),
    foundDate: /^\d{4}-\d{2}-\d{2}$/.test(str(j.foundDate)) ? j.foundDate : "",
    // When the job entered THIS tracker (foundDate is when the agent found the
    // posting; updated_at is last edit). Stamped by addJob() for new entries.
    addedDate: isoDay(j.addedDate) || isoDay(j.foundDate) || firstHistoryDate,
    sources: Array.isArray(j.sources)
      ? j.sources.map(s => ({ name: str(s?.name, "source"), url: httpUrl(s?.url) })).filter(s => s.url)
      : [],
    // ---- provenance fields ----
    // normalizeJob is an allowlist: anything not named here is dropped on load AND
    // erased from Job Hound's store on the next edit. Every field the server's
    // search, add-role and research steps write on a job must be named here
    // (apps/server/src/pipelines/search.mjs, addrole.mjs, enrich.mjs).
    // salarySource: "posted" only when salaryQuote holds the range copied verbatim
    // off the employer's own posting; otherwise "estimate".
    salarySource: (j.salarySource === "posted" && str(j.salaryQuote)) ? "posted"
      : (j.salarySource === "posted" || j.salarySource === "estimate") ? "estimate" : "",
    salaryQuote: str(j.salaryQuote),
    verifiedAt: /^\d{4}-\d{2}-\d{2}$/.test(str(j.verifiedAt)) ? j.verifiedAt
      : (/^\d{4}-\d{2}-\d{2}$/.test(str(j.lastVerified)) ? j.lastVerified : ""),
    httpStatus: (Number.isFinite(Number(j.httpStatus)) && j.httpStatus !== "") ? Number(j.httpStatus)
      : (j.httpStatus === "ambiguous" ? "ambiguous" : ""),
    flags: Array.isArray(j.flags) ? j.flags.filter(f => typeof f === "string").slice(0, 12) : [],
    // ---- review lane (schema v3) ----
    review: normalizeReview(j.review),
    // Two-signal liveness: an HTTP status describes whether a
    // PAGE exists, not whether a REQ is open. boardPresence is the second,
    // authoritative signal — membership in the employer's own ATS index.
    boardPresence: ["listed", "absent", "unknown"].includes(j.boardPresence) ? j.boardPresence : "unknown",
    deadStrikes: Math.max(0, Math.min(9, Number(j.deadStrikes) || 0)),
    // Consecutive runs the posting couldn't be read at all (JS shell, bot check,
    // timeout). One blip is noise; a persistent one is worth a human look, so
    // the agent escalates to the review lane rather than nagging every week.
    unreadableStrikes: Math.max(0, Math.min(9, Number(j.unreadableStrikes) || 0)),
    // When the last strike above was counted (an ISO time; "" once cleared).
    // A search counts a new strike only when the last one is old enough, so
    // dropping this would let one short outage count twice within the hour.
    lastStrikeAt: /^\d{4}-\d{2}-\d{2}T/.test(str(j.lastStrikeAt)) ? j.lastStrikeAt : "",
    dataHistory: Array.isArray(j.dataHistory)
      ? j.dataHistory.filter(h => h && h.field).map(h => ({
          date: str(h.date), field: str(h.field),
          from: str(h.from), to: str(h.to), reason: str(h.reason)
        })).slice(-40)
      : [],
    updated_at: str(j.updated_at) || NEVER_EDITED_ISO,
    deleted: !!j.deleted,
    ...(locResearch ? { locResearch } : {})
  };
}

// Weights are the ones the user chose, by key, 0–10; a factor with none
// weighs DEFAULT_WEIGHT (scoring.js weightOf). Unknown keys are kept like scores.
function normalizeWeights(raw) {
  return clampKeyed(raw, 0, 10);
}

// Weights stamped at or before NEVER_EDITED_ISO were never chosen in this
// browser: they are the defaults an older version filled in and pushed. A new
// install has none, and every factor weighs the same until the user chooses.
// But in data brought over from that older version, such a row is what the
// user has been ranking by all along, so a browser with no weights of its own
// takes it from Job Hound (applyRemoteWeights) and marks it `weightsFromOlder`:
// those count as chosen, and are kept when the page loads again.
export function weightsChosen() {
  if (!state) return false;
  if (typeof state.weightsUpdatedAt === "string" && state.weightsUpdatedAt > NEVER_EDITED_ISO) return true;
  return state.weightsFromOlder === true && Object.keys(state.weights || {}).length > 0;
}

// Every active factor's weight as it counts now: the chosen ones, and the
// equal default for the rest. Keys the setup does not show are kept too.
function effectiveWeights(base = state.weights) {
  const w = { ...base };
  for (const f of activeFactors()) if (!Object.hasOwn(w, f.key)) w[f.key] = DEFAULT_WEIGHT;
  return w;
}

// ---------- named weight presets ----------
// User-saved presets sit next to the built-in ones (glossary.js PRESETS). Each
// holds every factor's weight as it counted when saved; applying one is just
// setWeights(). Stored on
// state.presets and synced as ONE settings row (key "weight_presets") —
// last-write-wins on the whole list, same as weights, because presets change
// rarely and a per-row merge isn't worth the code.
export const MAX_PRESETS = 12;
const PRESET_NAME_MAX = 32;

export function normalizePresetName(name) {
  return str(name).replace(/\s+/g, " ").trim().slice(0, PRESET_NAME_MAX);
}

function normalizePresets(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  raw.forEach(p => {
    if (!p || typeof p !== "object") return;
    const name = normalizePresetName(p.name);
    if (!name || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    out.push({
      id: str(p.id) || genId(),
      name,
      weights: normalizeWeights(p.weights),
      createdAt: str(p.createdAt)
    });
  });
  return out.slice(0, MAX_PRESETS);
}

// ---------- load / migrate / seed-merge ----------
export let state = null;
export let ui = null;

function freshState() {
  return {
    schemaVersion: 2,
    seedVersion: SEED_VERSION,
    jobs: SEED.map(normalizeJob),
    weights: {},
    weightsUpdatedAt: NEVER_EDITED_ISO,
    presets: [],
    presetsUpdatedAt: NEVER_EDITED_ISO
  };
}

function migrateV1(v1) {
  // v1 free-text deadline becomes deadlineNote; edits get a fresh timestamp
  // so they win over the untouched seed during the first sync.
  const jobs = (v1.jobs || []).map(j =>
    normalizeJob({ ...j, deadlineNote: j.deadline, deadline: "", updated_at: nowISO() }));
  return {
    schemaVersion: 2,
    seedVersion: SEED_VERSION,
    jobs,
    weights: normalizeWeights(v1.weights),
    weightsUpdatedAt: nowISO(),
    presets: [],
    presetsUpdatedAt: NEVER_EDITED_ISO
  };
}

function mergeSeed(s) {
  if ((s.seedVersion || 0) >= SEED_VERSION) return;
  const have = new Set(s.jobs.map(j => j.id)); // includes tombstones — deletions stay deleted
  SEED.forEach(raw => {
    if (!have.has(raw.id)) s.jobs.push(normalizeJob({ ...raw, updated_at: NEVER_EDITED_ISO }));
  });
  s.seedVersion = SEED_VERSION;
}

export function loadState() {
  // What storage holds now, not what an earlier load left in memory.
  state = null;
  try {
    const r = JSON.parse(localStorage.getItem(KEY));
    if (r && Array.isArray(r.jobs)) {
      const weightsUpdatedAt = str(r.weightsUpdatedAt) || NEVER_EDITED_ISO;
      const weightsFromOlder = r.weightsFromOlder === true;
      state = {
        schemaVersion: 2,
        seedVersion: r.seedVersion || 0,
        jobs: r.jobs.map(normalizeJob),
        // A kept copy of the old defaults nobody chose is not the user's,
        // unless it came from Job Hound's own row (see weightsChosen).
        weights: weightsUpdatedAt > NEVER_EDITED_ISO || weightsFromOlder ? normalizeWeights(r.weights) : {},
        weightsUpdatedAt,
        ...(weightsFromOlder ? { weightsFromOlder } : {}),
        presets: normalizePresets(r.presets),
        presetsUpdatedAt: str(r.presetsUpdatedAt) || NEVER_EDITED_ISO
      };
    }
  } catch (e) { /* corrupted save — fall through */ }

  if (!state) {
    try {
      const v1 = JSON.parse(localStorage.getItem(KEY_V1));
      if (v1 && Array.isArray(v1.jobs) && v1.jobs.length) state = migrateV1(v1);
    } catch (e) { /* ignore */ }
  }
  if (!state) state = freshState();
  mergeSeed(state);
  dedupeJobs();  // collapse any same-posting duplicates (e.g. from id changes across versions)

  try { ui = JSON.parse(localStorage.getItem(KEY_UI)) || {}; } catch (e) { ui = {}; }
  if (typeof ui.open !== "object" || !ui.open) ui.open = {};
  if (!Array.isArray(ui.compare)) ui.compare = [];

  saveLocal();
}

// ---------- persistence ----------
export function saveLocal() {
  localStorage.setItem(KEY, JSON.stringify(state));
}
export function saveUI() { localStorage.setItem(KEY_UI, JSON.stringify(ui)); }

// ---------- dirty queue (sync.js reads current state at flush) ----------
// Every tab of the app on one address shares this queue (it lives in
// localStorage), but each tab saves its OWN copy of a row. So a mark records
// the stamp of the edit it stands for, and is cleared only by a save of that
// edit or a newer one: a tab whose copy is older (it has not heard of another
// tab's edit yet) saves what it has, and leaves the mark for the tab that has
// the edit. A mark is a stamp, or `true` where no stamp is known (an older
// queue). getDirty() still answers ids and true/false.
const isObjLike = v => !!v && typeof v === "object" && !Array.isArray(v);
function rawDirty() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY_DIRTY)) || {};
    return { jobs: isObjLike(d.jobs) ? d.jobs : {}, weights: d.weights || false, presets: d.presets || false };
  } catch (e) { return { jobs: {}, weights: false, presets: false }; }
}
function writeDirty(d) { localStorage.setItem(KEY_DIRTY, JSON.stringify(d)); }
// The later of two marks: a stamp over `true`, the newer of two stamps.
function laterMark(a, b) {
  if (typeof a === "string" && typeof b === "string") return a > b ? a : b;
  if (typeof a === "string" && a) return a;
  if (typeof b === "string" && b) return b;
  return true;
}
// Whether a save of the row stamped `sent` settles `mark`. With no stamp to
// compare (an older mark, a save whose stamp isn't known) it does.
const settles = (mark, sent) => !(typeof mark === "string" && typeof sent === "string" && mark > sent);

export function markJobDirty(id) { const d = rawDirty(); d.jobs[id] = laterMark(d.jobs[id], getJob(id)?.updated_at); writeDirty(d); emit("dirty"); }
export function markWeightsDirty() { const d = rawDirty(); d.weights = laterMark(d.weights, state?.weightsUpdatedAt); writeDirty(d); emit("dirty"); }
export function markPresetsDirty() { const d = rawDirty(); d.presets = laterMark(d.presets, state?.presetsUpdatedAt); writeDirty(d); emit("dirty"); }
export function getDirty() {
  const d = rawDirty();
  return { jobs: Object.fromEntries(Object.keys(d.jobs).map(id => [id, true])), weights: !!d.weights, presets: !!d.presets };
}
/** Take a row out of the queue — unless `sent` (the stamp of what was saved)
 *  is older than the edit the mark stands for. → whether it was taken out. */
export function clearDirtyJob(id, sent) {
  const d = rawDirty();
  if (!(id in d.jobs)) return true;
  if (!settles(d.jobs[id], sent)) return false;
  delete d.jobs[id]; writeDirty(d); return true;
}
export function clearDirtyWeights(sent) {
  const d = rawDirty();
  if (!settles(d.weights, sent)) return false;
  d.weights = false; writeDirty(d); return true;
}
export function clearDirtyPresets(sent) {
  const d = rawDirty();
  if (!settles(d.presets, sent)) return false;
  d.presets = false; writeDirty(d); return true;
}

// ---------- accessors / mutators ----------
export function liveJobs() { return state.jobs.filter(j => !j.deleted); }
export function getJob(id) { return state.jobs.find(j => j.id === id); }

// One-shot cleanup: collapse jobs that are the same posting (same normalized
// URL, or same company+role when no URL) down to a single entry. Keeps the
// richest copy (in the current seed / has factor reasoning / agent-found /
// newest) and carries the user's tracking (status, notes, priority, deadline,
// history) over from any copy being removed. Losers are tombstoned (dirty, so
// the cleanup syncs to the other devices). Returns the number removed.
export function dedupeJobs() {
  const seedIds = new Set(SEED.map(s => s.id));
  const groups = new Map();
  liveJobs().forEach(j => {
    const key = normalizeUrl(j.link) || ("cr:" + (j.company + "|" + j.role).toLowerCase().trim());
    if (!key || key === "cr:|" || key === "cr:—|—") return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(j);
  });

  const score = j => (seedIds.has(j.id) ? 1000 : 0)
    + (j.why && Object.keys(j.why).length ? 100 : 0)
    + (j.source === "agent" ? 10 : 0);

  let removed = 0;
  groups.forEach(list => {
    if (list.length < 2) return;
    list.sort((a, b) => score(b) - score(a) || (b.updated_at || "").localeCompare(a.updated_at || ""));
    const keep = list[0];
    let touched = false;
    list.slice(1).forEach(loser => {
      // preserve the user's tracking if the keeper is still pristine
      if ((!keep.status || keep.status === "Not applied") && loser.status && loser.status !== "Not applied") { keep.status = loser.status; touched = true; }
      if (!keep.notes && loser.notes) { keep.notes = loser.notes; touched = true; }
      if (!keep.priority && loser.priority) { keep.priority = loser.priority; touched = true; }
      if (!keep.deadline && loser.deadline) { keep.deadline = loser.deadline; touched = true; }
      if ((!keep.history || !keep.history.length) && loser.history && loser.history.length) { keep.history = loser.history; touched = true; }
      loser.deleted = true; loser.updated_at = editStamp(loser.updated_at); markJobDirty(loser.id); removed++;
      movePeopleRole(loser.id, keep.id);
    });
    if (touched) { keep.updated_at = editStamp(keep.updated_at); markJobDirty(keep.id); }
  });
  if (removed) saveLocal();
  return removed;
}

// Find an existing (non-deleted) job whose posting URL matches `url`, ignoring
// trivial differences (protocol, www, trailing slash, tracking params).
// Includes deprecated listings so a re-add of something you archived is caught.
// `exceptId` skips a specific job (e.g. when editing that job's own link).
export function findByUrl(url, exceptId) {
  const n = normalizeUrl(url);
  if (!n) return null;
  return state.jobs.find(j => !j.deleted && j.id !== exceptId && normalizeUrl(j.link) === n) || null;
}

// An edit's stamp: now, but always after the one the job had. Two edits in the
// same millisecond would otherwise share a stamp, and Job Hound keeps a row
// only when its stamp is newer than the one it holds, so the second edit would
// never be saved (and sync.js could not tell it apart from the first). The
// same goes for a device whose clock is a little behind the one that stamped
// the job last (Job Hound's own, after a search): its edit must still win.
// Every change to an existing job (updates, scores, removals) is stamped so.
function editStamp(prev) {
  const now = nowISO();
  const t = Date.parse(prev || "");
  if (!Number.isFinite(t) || prev < now) return now;
  const next = new Date(t + 1).toISOString();
  return next.length === 24 ? next : now;
}

export function updateJob(id, patch) {
  const j = getJob(id);
  if (!j) return null;
  Object.assign(j, patch);
  j.updated_at = editStamp(j.updated_at);
  saveLocal();
  markJobDirty(id);
  return j;
}

// Set one 1–10 sub-score on a job (inline "Edit scores"), a first one or a
// new one. The setup says where a factor's score is kept: per city on
// j.loc_.ls, per role on j.scores. A key it does not know stays where the
// job has it (per role when it has none). value is clamped 1–10; an empty
// box sets nothing.
export function setJobScore(id, key, value) {
  const j = getJob(id);
  if (!j || !isDataKey(key)) return null;
  const n = numeric(value);
  if (!Number.isFinite(n)) return null;
  const v = Math.max(1, Math.min(10, Math.round(n)));
  const ls = j.loc_.ls || {}, scores = j.scores || {};
  const scope = scopeOf(key) || (Object.hasOwn(ls, key) ? "metro" : "role");
  // A score kept in the other place (the factor's scope changed) would hide
  // or shadow this one: allScores lets the city's score win.
  const without = (o) => { const c = { ...o }; delete c[key]; return c; };
  if (scope === "metro") { j.loc_.ls = { ...ls, [key]: v }; if (Object.hasOwn(scores, key)) j.scores = without(scores); }
  else { j.scores = { ...scores, [key]: v }; if (Object.hasOwn(ls, key)) j.loc_.ls = without(ls); }
  // A score with no source is one the user set, and research leaves it alone
  // from then on. The note stays (it is still the reasoning that was given).
  if (j.why?.[key]) j.why = { ...j.why, [key]: { ...j.why[key], src: "" } };
  j.updated_at = editStamp(j.updated_at);
  saveLocal();
  markJobDirty(id);
  return j;
}

// Weights and presets are stamped like a job's edits (editStamp): after the
// stamp they replace, so a change made here wins even when the device that
// saved last has a clock running ahead of this one.
export function setWeight(key, value) {
  state.weights[key] = value;
  state.weightsUpdatedAt = editStamp(state.weightsUpdatedAt);
  saveLocal();
  markWeightsDirty();
}

// Apply a whole preset/object of weights at once (Priorities presets).
export function setWeights(obj) {
  state.weights = normalizeWeights({ ...state.weights, ...obj });
  state.weightsUpdatedAt = editStamp(state.weightsUpdatedAt);
  saveLocal();
  markWeightsDirty();
}

// Put back a whole set of weights as it was, keys and all (the walk-through's
// "Keep the weights I have" after a template was tried). setWeights would
// keep the template's values for any key the old set didn't name.
export function replaceWeights(obj) {
  state.weights = normalizeWeights(obj);
  state.weightsUpdatedAt = editStamp(state.weightsUpdatedAt);
  saveLocal();
  markWeightsDirty();
}

// ---------- named presets ----------
export function listPresets() { return state.presets || []; }

// Save the CURRENT weights under `name`: every active factor's, the equal
// default for one never chosen, so the preset brings back exactly what was
// on screen. Same name (case-insensitive) replaces that preset in place —
// that is how "update my preset" works. Returns the preset, or null if the
// name is empty / the cap is hit for a new name.
export function savePreset(name, weights = effectiveWeights()) {
  const clean = normalizePresetName(name);
  if (!clean) return null;
  const list = state.presets || [];
  const i = list.findIndex(p => p.name.toLowerCase() === clean.toLowerCase());
  const now = nowISO();
  let p;
  if (i >= 0) {
    p = { ...list[i], name: clean, weights: normalizeWeights(weights) };
    list[i] = p;
  } else {
    if (list.length >= MAX_PRESETS) return null;
    p = { id: genId(), name: clean, weights: normalizeWeights(weights), createdAt: now };
    list.push(p);
  }
  state.presets = list;
  state.presetsUpdatedAt = editStamp(state.presetsUpdatedAt);
  saveLocal();
  markPresetsDirty();
  return p;
}

export function deletePreset(id) {
  const before = (state.presets || []).length;
  state.presets = (state.presets || []).filter(p => p.id !== id);
  if (state.presets.length === before) return false;
  state.presetsUpdatedAt = editStamp(state.presetsUpdatedAt);
  saveLocal();
  markPresetsDirty();
  return true;
}

// Which saved preset (if any) the current weights exactly equal over the
// factors that are on — drives the "active" highlight in the preset row.
// The built-in templates name only built-in factors, so they are compared
// over those.
export function matchingPreset(builtins = {}) {
  const keys = activeFactors().map(f => f.key);
  const now = k => weightOf(state.weights, k);
  const custom = (state.presets || []).find(p => keys.every(k => weightOf(p.weights, k) === now(k)));
  if (custom) return { kind: "custom", id: custom.id, name: custom.name };
  const builtIn = new Set(BUILT_IN.map(b => b.key));
  const bkeys = keys.filter(k => builtIn.has(k));
  const b = Object.keys(builtins).find(id => bkeys.every(k => weightOf(builtins[id], k) === now(k)));
  return b ? { kind: "builtin", id: b } : null;
}

export function addJob(raw) {
  // addedDate defaults to today but yields to an explicit one (JSON re-imports).
  const j = normalizeJob({ addedDate: todayISO(), ...raw, updated_at: nowISO() });
  state.jobs.push(j);
  saveLocal();
  markJobDirty(j.id);
  return j;
}

export function removeJob(id) {
  // Tombstone, never hard-delete: a hard delete would be resurrected by the
  // other device's reconciliation push.
  return updateJob(id, { deleted: true });
}

// ---------- listing lanes ----------
// Three lanes. activeJobs() drives the cards, table, KPIs and filters, so
// review-lane roles stay OUT of it — the whole point is that they are not yet
// decided and shouldn't dilute the scored list.
export function activeJobs() { return liveJobs().filter(j => j.listing === "active"); }
export function reviewJobs() { return liveJobs().filter(j => j.listing === "review"); }
export function deprecatedJobs() { return liveJobs().filter(j => j.listing === "deprecated"); }

// Move a job out of review. `decision` is recorded on the job AND returned so
// the caller can log it to settings.decisions (which is what teaches the agent).
export function decideReview(id, decision, note = "") {
  const j = liveJobs().find(x => x.id === id);
  if (!j || j.listing !== "review") return null;
  const today = new Date().toISOString().slice(0, 10);
  // Built BEFORE the update: it records the reasons the agent gave, and
  // updateJob changes this same object.
  const entry = decisionEntry(j, decision, today);
  const listing = decision === "accepted" ? "active" : "deprecated";
  const patch = {
    listing,
    // A decided question is closed: its reasons go, so a later question on the
    // same role doesn't carry them back in. The
    // codes the user settled are kept as `answered`.
    review: { ...j.review, reasons: [], answered: entry.reasons, decision, decidedAt: today, decidedBy: "user", note }
  };
  if (decision === "dismissed") patch.deprecatedReason = "you dismissed it from review";
  updateJob(id, patch);
  return entry;
}

// The compact record that goes to settings.decisions (what the agent reads).
// `link` is how a search recognises a dismissed role when it turns up again.
function decisionEntry(j, decision, day) {
  return {
    id: j.id, link: j.link || "", company: j.company, role: j.role, loc: j.loc,
    decision,
    reasons: (j.review?.reasons || []).map(r => r.code),
    salary: j.salary, salaryQuote: j.salaryQuote,
    rolefit: j.scores?.rolefit ?? null, comp: j.scores?.comp ?? null,
    decidedAt: day,
    tags: j.review?.feedback?.tags || [],
    note: j.review?.feedback?.note || ""
  };
}

// Attach feedback (tags + note) to a job's review block — after a decision, or
// on a role still sitting in review ("Tell agent"). Returns a decision-style
// entry for settings.decisions, or null if the job is unknown.
export function setReviewFeedback(id, { tags = [], note = "" } = {}) {
  const j = liveJobs().find(x => x.id === id);
  if (!j) return null;
  const today = new Date().toISOString().slice(0, 10);
  const feedback = normalizeFeedback({ tags, note, at: today });
  updateJob(id, { review: { ...j.review, feedback } });
  return decisionEntry(j, j.review?.decision || null, today);
}

// Archive = the USER sets a role aside (Archive button, cleanup, "not for me"
// after a fit check). It goes to the deprecated lane like a closed posting, but
// with review.decision "dismissed" by the user — which is what tells a search
// not to re-check it and put it back (apps/server/src/domain/lanes.mjs shouldRecheck).
export function archiveJob(id, reason = "archived by you") {
  const j = getJob(id);
  if (!j) return null;
  return updateJob(id, {
    listing: "deprecated", deprecatedReason: reason,
    review: { ...j.review, decision: "dismissed", decidedBy: "user", decidedAt: todayISO() }
  });
}

// Restore = back into the active list, and the dismissal forgotten (so the
// runner checks it again like any other role).
export function restoreJob(id) {
  const j = getJob(id);
  if (!j) return null;
  return updateJob(id, {
    listing: "active", deprecatedReason: "",
    review: { ...j.review, decision: null, decidedBy: "", decidedAt: "" }
  });
}

// Bulk-tombstone every deprecated listing (the "Clear all" action). Returns count.
export function clearDeprecated() {
  let n = 0;
  deprecatedJobs().forEach(j => {
    j.deleted = true; j.updated_at = editStamp(j.updated_at); markJobDirty(j.id); n++;
  });
  if (n) saveLocal();
  return n;
}

export function restoreOriginals() {
  const now = nowISO();
  const seedIds = new Set(SEED.map(s => s.id));
  state.jobs.forEach(j => {
    if (!seedIds.has(j.id)) { j.deleted = true; j.updated_at = editStamp(j.updated_at); markJobDirty(j.id); }
  });
  SEED.forEach(raw => {
    const i = state.jobs.findIndex(j => j.id === raw.id);
    const fresh = normalizeJob({ ...raw, updated_at: i >= 0 ? editStamp(state.jobs[i].updated_at) : now });
    if (i >= 0) state.jobs[i] = fresh; else state.jobs.push(fresh);
    markJobDirty(raw.id);
  });
  // Back to equal weights, as a choice: stamped and saved like any other.
  state.weights = {};
  state.weightsUpdatedAt = editStamp(state.weightsUpdatedAt);
  markWeightsDirty();
  ui.open = {}; ui.compare = [];
  saveUI();
  saveLocal();
}

// ---------- import / export ----------
// The file carries the setup as Job Hound stored it (null when there is
// none). Importing it sends it back through Job Hound's check (events.js).
export function exportBlob() {
  const { schemaVersion, seedVersion, jobs, weights, presets } = state;
  const setup = setupRow()?.payload ?? null;
  return JSON.stringify({ schemaVersion, seedVersion, jobs, weights, presets, setup, people: allPeople() }, null, 2);
}

// Accepts a full export ({jobs:[...],weights:{...}}), a v1 export, or a bare
// array of job objects (append/overwrite by id). Returns count imported.
export function applyImport(data) {
  const now = nowISO();
  const roleIds = new Map();   // a role saved here under another id, for the people linked to it
  const upsert = raw => {
    const j = normalizeJob({ ...raw, updated_at: now });
    if (!raw || typeof raw !== "object" || !raw.id) j.id = genId();
    if (!raw.status) j.status = "Saved";
    let i = state.jobs.findIndex(x => x.id === j.id);
    if (i < 0) {
      // No id match — if the posting URL already exists, merge onto that job
      // instead of creating a duplicate.
      const dup = findByUrl(j.link);
      if (dup) { roleIds.set(j.id, dup.id); j.id = dup.id; i = state.jobs.findIndex(x => x.id === dup.id); }
    }
    if (i >= 0) state.jobs[i] = j; else state.jobs.push(j);
    markJobDirty(j.id);
  };
  let count = 0;
  if (Array.isArray(data)) {
    data.forEach(raw => { upsert(raw); count++; });
  } else if (data && Array.isArray(data.jobs)) {
    data.jobs.forEach(raw => { upsert(raw); count++; });
    if (data.weights) {
      state.weights = normalizeWeights(data.weights);
      state.weightsUpdatedAt = editStamp(state.weightsUpdatedAt);
      markWeightsDirty();
    }
    if (Array.isArray(data.presets)) {
      // merge by name: imported presets add to / replace the local ones
      const merged = [...(state.presets || [])];
      normalizePresets(data.presets).forEach(p => {
        const i = merged.findIndex(x => x.name.toLowerCase() === p.name.toLowerCase());
        if (i >= 0) merged[i] = { ...merged[i], weights: p.weights }; else merged.push(p);
      });
      state.presets = merged.slice(0, MAX_PRESETS);
      state.presetsUpdatedAt = editStamp(state.presetsUpdatedAt);
      markPresetsDirty();
    }
    importPeople(data.people, roleIds);
  } else {
    throw new Error("unrecognized format");
  }
  saveLocal();
  return count;
}

// ---------- remote application (called by sync.js) ----------
// Last-write-wins by updated_at. Returns true if local state changed.
export function applyRemoteJob(row) {
  const incoming = normalizeJob({ ...row.payload, id: row.id, updated_at: row.updated_at, deleted: row.deleted });
  const i = state.jobs.findIndex(j => j.id === incoming.id);
  if (i >= 0) {
    if (incoming.updated_at <= state.jobs[i].updated_at) return false; // own echo or stale
    state.jobs[i] = incoming;
  } else {
    state.jobs.push(incoming);
  }
  saveLocal();
  return true;
}

export function applyRemoteWeights(row) {
  if (row.updated_at <= state.weightsUpdatedAt) {
    // A row an older version saved with the never-edited stamp (see weightsChosen): taken
    // by a browser that has no weights of its own. Nothing is pushed back:
    // its stamp stays the row's, so the sync loop sees nothing newer here.
    const older = normalizeWeights(row.payload?.weights);
    if (weightsChosen() || Object.keys(state.weights).length || !Object.keys(older).length) return false;
    state.weights = older;
    state.weightsUpdatedAt = row.updated_at;
    state.weightsFromOlder = true;
    saveLocal(false);
    return true;
  }
  state.weights = normalizeWeights(row.payload?.weights);
  state.weightsUpdatedAt = row.updated_at;
  saveLocal();
  return true;
}

export function applyRemotePresets(row) {
  if (row.updated_at <= state.presetsUpdatedAt) return false;
  state.presets = normalizePresets(row.payload?.presets);
  state.presetsUpdatedAt = row.updated_at;
  saveLocal();
  return true;
}

// ---------- another tab of the app on this address (called by sync.js) ----------
/**
 * Another tab saved its copy of the data to this browser's storage (a
 * "storage" event with the KEY's new text). Take from it every job, and the
 * weights and presets, that are newer there — by stamp, as a remote row is
 * taken — so this tab saves the newest copy too, and its own next save to
 * storage does not write an older one over the other tab's edit.
 * → true when anything here changed.
 */
export function mergeFromOtherTab(key, text) {
  if (key !== KEY || typeof text !== "string" || !state) return false;
  let other;
  try { other = JSON.parse(text); } catch { return false; }
  if (!other || !Array.isArray(other.jobs)) return false;
  let changed = false;
  for (const raw of other.jobs) {
    if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.updated_at !== "string") continue;
    const i = state.jobs.findIndex(j => j.id === raw.id);
    if (i >= 0 && raw.updated_at <= state.jobs[i].updated_at) continue;
    const incoming = normalizeJob(raw);
    if (i >= 0) state.jobs[i] = incoming; else state.jobs.push(incoming);
    changed = true;
  }
  if (typeof other.weightsUpdatedAt === "string" && other.weightsUpdatedAt > state.weightsUpdatedAt) {
    state.weights = normalizeWeights(other.weights);
    state.weightsUpdatedAt = other.weightsUpdatedAt;
    changed = true;
  }
  if (typeof other.presetsUpdatedAt === "string" && other.presetsUpdatedAt > state.presetsUpdatedAt) {
    state.presets = normalizePresets(other.presets);
    state.presetsUpdatedAt = other.presetsUpdatedAt;
    changed = true;
  }
  if (changed) saveLocal(false);
  return changed;
}

// ---------- what the server stored (called by sync.js after a push) ----------
// The server may store a row under another stamp than the one sent (a stamp
// more than a day ahead of its clock is replaced by its own "now"), or keep
// the row it has because that one is at least as new. Either way its row is
// the truth, and keeping a stamp it did not store would push the row again on
// every reconnect.

/** Take the stamp the server stored a job under, unless the job changed again since it was sent. */
export function adoptJobStamp(id, sent, stored) {
  const j = getJob(id);
  if (!j || j.updated_at !== sent || typeof stored !== "string" || !stored || stored === sent) return false;
  j.updated_at = stored;
  saveLocal(false);
  return true;
}

/** Take the server's weights row as it is. Returns true if the weights themselves changed. */
export function adoptWeightsRow(row) {
  if (!row || typeof row.updated_at !== "string") return false;
  const next = normalizeWeights(row.payload?.weights);
  const changed = JSON.stringify(next) !== JSON.stringify(state.weights);
  state.weights = next;
  state.weightsUpdatedAt = row.updated_at;
  saveLocal(false);
  return changed;
}

/** Take the server's presets row as it is. Returns true if the presets themselves changed. */
export function adoptPresetsRow(row) {
  if (!row || typeof row.updated_at !== "string") return false;
  const next = normalizePresets(row.payload?.presets);
  const changed = JSON.stringify(next) !== JSON.stringify(state.presets);
  state.presets = next;
  state.presetsUpdatedAt = row.updated_at;
  saveLocal(false);
  return changed;
}
