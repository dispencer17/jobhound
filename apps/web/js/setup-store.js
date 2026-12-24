// The user's setup (the `setup` settings row) and everything derived from it:
// which built-in factors are on, the user's own factors, the housing they
// research, their own glossary terms and where the walk-through stands.
//
// The row is kept in this browser (its own storage key) so the first paint
// already has the user's factors, then the sync loop (sync.js) brings Job
// Hound's copy in on every connect and from the live feed. Unlike weights it
// is never pushed by the sync loop: only saveSetup writes it, through the
// server's own check, and only on the computer Job Hound runs on (a paired
// phone is refused).
//
// Nothing here fetches at import time.
import { api, getSettingRow, updateSetting } from "./api.js";
import { METHOD, METRIC_LABELS, GROUPS, setUserTerms } from "./glossary.js";
import { emit, inTurn } from "./util.js";
import { state } from "./state.js";

export const SETUP_STORAGE_KEY = "jobdash_setup_v1";

// ---------- the built-in factors ----------
// Keys and scopes are the server's (apps/server/src/domain/setup.mjs BUILT_IN),
// in its order. `group` is where the factor shows on screen (glossary.js GROUPS).
const SCOPE = { affordability: "metro", schools: "metro", airport: "metro" };
const SHOWN_IN = Object.fromEntries(GROUPS.flatMap(g => g.keys.map(k => [k, g.key])));
export const BUILT_IN = Object.freeze(
  ["comp", "rolefit", "affordability", "schools", "airport", "wlb", "turnover", "pace", "mobility", "raise", "springboard", "startup"]
    .map(key => Object.freeze({
      key, label: METRIC_LABELS[key], scope: SCOPE[key] || "role", group: SHOWN_IN[key],
      switchable: key !== "comp" && key !== "rolefit"
    })));
const BUILT_IN_BY_KEY = Object.fromEntries(BUILT_IN.map(b => [b.key, b]));

// The setup's limits, the same numbers the server checks. The
// reserved keys are the location record's own names and the sort menu's own
// sorts (render.js SORTS): a factor keyed "location" would sort by the role's
// city instead of its score.
export const LIMITS = Object.freeze({
  customFactors: 8, keyPattern: "^[a-z][a-z0-9_]{1,23}$",
  reservedKeys: Object.freeze(["col", "rent", "buy", "ls", "match", "salary", "company", "role", "location", "status", "deadline", "added"]),
  labelMax: 40, tipMax: 200, lookForMin: 3, lookForMax: 200, bandRows: 12, bandScoreMin: 1, bandScoreMax: 10, bandMilesMax: 5000,
  glossaryEntries: 150, termMax: 40, meansMax: 240, bedroomsMin: 1, bedroomsMax: 5
});
export const STEPS = Object.freeze(["welcome", "work", "where", "factors", "employers", "ai", "resume", "done"]);
const KEY_RE = new RegExp(LIMITS.keyPattern);
const PACK_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const REACHES = ["near", "town", "region"];
const MAX_PACKS = 40;

// ---------- reading a row: lenient ----------
// The same rules as the server's readSetup: whatever is stored (a damaged
// row, an older or newer shape) reads as a complete, valid setup. What is
// invalid is dropped or repaired, nothing throws.
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);
// Text on several lines (or with any control character) reads as one line;
// length is counted in characters, not UTF-16 units.
const BREAK_RUNS = /\s*[\u0000-\u001f\u007f-\u009f\u2028\u2029]+\s*/g;
const wellFormed = v => (typeof v.toWellFormed === "function" ? v.toWellFormed() : v);
const line = v => (typeof v === "string" ? wellFormed(v).replace(BREAK_RUNS, " ").trim() : "");
const cut = (s, n) => { const c = [...s]; return c.length > n ? c.slice(0, n).join("").trim() : s; };
const text = (v, n) => cut(line(v), n);
// One damaged part of a row must not cost the others: each is read on its own.
const safely = (read, fallback) => { try { return read(); } catch { return fallback; } };

/** A key the user may give a factor of their own. */
export function validCustomKey(key) {
  return typeof key === "string" && KEY_RE.test(key) && !BUILT_IN_BY_KEY[key]
    && !LIMITS.reservedKeys.includes(key) && !(key in Object.prototype);
}

function readBands(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > LIMITS.bandRows) return null;
  const out = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length !== 2) return null;
    const [miles, score] = r;
    if (typeof miles !== "number" || !Number.isFinite(miles) || miles <= 0 || miles > LIMITS.bandMilesMax) return null;
    if (!Number.isInteger(score) || score < LIMITS.bandScoreMin || score > LIMITS.bandScoreMax) return null;
    const prev = out[out.length - 1];
    if (prev && (miles <= prev[0] || score > prev[1])) return null;
    out.push([miles, score]);
  }
  return out;
}

const readReach = v => (REACHES.includes(v) ? v : "town");

function readAlso(raw) {
  if (!isObj(raw)) return null;
  const label = text(own(raw, "label"), LIMITS.labelMax);
  const look_for = text(own(raw, "look_for"), LIMITS.lookForMax);
  if (!label || [...look_for].length < LIMITS.lookForMin) return null;
  return { label, look_for, reach: readReach(own(raw, "reach")), bands: readBands(own(raw, "bands")) };
}

function readFactor(raw) {
  if (!isObj(raw)) return null;
  const key = own(raw, "key");
  if (!validCustomKey(key)) return null;
  const kind = own(raw, "kind");
  const label = text(own(raw, "label"), LIMITS.labelMax) || key;
  const tip = text(own(raw, "tip"), LIMITS.tipMax);
  if (kind === "manual") {
    const scope = own(raw, "scope") === "metro" ? "metro" : "role";
    return { key, kind, scope, label, tip };
  }
  if (kind !== "place") return null;
  const look_for = text(own(raw, "look_for"), LIMITS.lookForMax);
  if ([...look_for].length < LIMITS.lookForMin) return null;
  const siteRaw = own(raw, "site");
  // Kept without "www.", as Job Hound keeps it: a source's address is matched without it.
  const site = typeof siteRaw === "string" ? siteRaw.trim().toLowerCase().replace(/^www\./, "") : "";
  return {
    key, kind, scope: "metro", label, tip, look_for,
    site: HOST_RE.test(site) ? site : "",
    reach: readReach(own(raw, "reach")),
    bands: readBands(own(raw, "bands")),
    also: safely(() => readAlso(own(raw, "also")), null)
  };
}

function readBedrooms(v) {
  const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN);
  if (!Number.isFinite(n)) return 3;
  return Math.max(LIMITS.bedroomsMin, Math.min(LIMITS.bedroomsMax, Math.round(n)));
}

const defaults = () => ({
  v: 1, done: false, skipped: false, step: "",
  housing: { bedrooms: 3, tenure: "both" },
  off: [], custom: [], packs: [], glossary: []
});

function readHousing(h) {
  const out = { bedrooms: 3, tenure: "both" };
  if (!isObj(h)) return out;
  out.bedrooms = readBedrooms(own(h, "bedrooms"));
  const tenure = own(h, "tenure");
  if (["rent", "buy", "both"].includes(tenure)) out.tenure = tenure;
  return out;
}

function readCustom(custom) {
  if (!Array.isArray(custom)) return [];
  const out = [], seen = new Set();
  for (const c of custom) {
    if (out.length >= LIMITS.customFactors) break;
    // The first factor with a key keeps it; a later one with the same key is dropped.
    const f = safely(() => readFactor(c), null);
    if (!f || seen.has(f.key)) continue;
    seen.add(f.key);
    out.push(f);
  }
  return out;
}

function readGlossary(gl) {
  if (!Array.isArray(gl)) return [];
  const out = [], seen = new Set();
  for (const g of gl) {
    if (out.length >= LIMITS.glossaryEntries) break;
    if (!isObj(g)) continue;
    const term = safely(() => text(own(g, "term"), LIMITS.termMax), "");
    const means = safely(() => text(own(g, "means"), LIMITS.meansMax), "");
    if (!term || !means || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    out.push({ term, means });
  }
  return out;
}

/** Any stored value → a complete, valid setup (a fresh object each time). */
export function readSetup(raw) {
  try {
    const s = defaults();
    if (!isObj(raw)) return s;
    s.done = safely(() => own(raw, "done") === true, false);
    s.skipped = safely(() => own(raw, "skipped") === true, false);
    s.step = safely(() => (STEPS.includes(own(raw, "step")) ? own(raw, "step") : ""), "");
    s.housing = safely(() => readHousing(own(raw, "housing")), s.housing);
    s.off = safely(() => {
      const off = own(raw, "off");
      return Array.isArray(off) ? BUILT_IN.filter(b => b.switchable && off.includes(b.key)).map(b => b.key) : [];
    }, []);
    s.custom = safely(() => readCustom(own(raw, "custom")), []);
    // Job Hound knows which packs exist (GET /api/setup/catalog); this only
    // keeps what could be a pack's id, once each.
    s.packs = safely(() => {
      const packs = own(raw, "packs");
      return Array.isArray(packs) ? [...new Set(packs.filter(p => typeof p === "string" && PACK_RE.test(p)))].slice(0, MAX_PACKS) : [];
    }, []);
    s.glossary = safely(() => readGlossary(own(raw, "glossary")), []);
    return s;
  } catch {
    return defaults();
  }
}

// ---------- the cached row ----------
// row: { key, payload, updated_at } as Job Hound stored it, or null when
// there is none. Everything below is derived from it and rebuilt on change.
let row = null;
let current = readSetup(null);
let factors = null;
let generation = 0;

const validRow = r => isObj(r) && typeof r.updated_at === "string" && !!r.updated_at;

function persist() {
  try { localStorage.setItem(SETUP_STORAGE_KEY, JSON.stringify({ row })); } catch { /* storage full or off: memory still has it */ }
}

// Take a row (or null) as the current one. Tells the glossary and the bus.
function take(next, { save = true } = {}) {
  row = next ? { key: "setup", payload: next.payload ?? null, updated_at: next.updated_at } : null;
  current = readSetup(row ? row.payload : null);
  factors = null;
  generation++;
  setUserTerms(current.glossary);
  if (save) persist();
  emit("setup", getSetup());
}

// The first paint uses what this browser kept from last time.
try {
  const kept = JSON.parse(localStorage.getItem(SETUP_STORAGE_KEY));
  if (kept && validRow(kept.row)) {
    row = { key: "setup", payload: kept.row.payload ?? null, updated_at: kept.row.updated_at };
    current = readSetup(row.payload);
  }
} catch { /* nothing kept, or damaged: the defaults */ }
setUserTerms(current.glossary);

/** The setup in use: a complete, valid copy. */
export function getSetup() { return structuredClone(current); }
/** The row as Job Hound stored it ({ key, payload, updated_at }), or null. */
export function setupRow() { return row ? structuredClone(row) : null; }
/** Whether Job Hound has a setup row for this user at all (a new install has none). */
export function hasSetupRow() { return row !== null; }

/** Take a row from Job Hound (the live feed, a pull) when it is newer than the one kept. */
export function applyRemoteSetup(r) {
  if (!validRow(r)) return false;
  if (row && r.updated_at <= row.updated_at) return false;
  take(r);
  return true;
}

/** A token that changes whenever the setup does; a pull compares it to know
 *  whether something newer arrived while it was waiting for Job Hound. */
export function setupMark() { return generation; }

/**
 * What a full pull found: the row, or null when Job Hound has none (a fresh
 * data folder). A missing row forgets the kept one, unless the setup changed
 * while the pull was on its way (`mark` from setupMark() before it started).
 * → true when anything changed.
 */
export function applyPulledSetup(r, mark) {
  if (validRow(r)) return applyRemoteSetup(r);
  if (row === null || mark !== generation) return false;
  take(null);
  return true;
}

/** Another tab of the app saved a newer row to this browser's storage. */
export function setupFromOtherTab(key, textValue) {
  if (key !== SETUP_STORAGE_KEY || typeof textValue !== "string") return false;
  let other;
  try { other = JSON.parse(textValue); } catch { return false; }
  if (!other || !validRow(other.row)) return false;
  if (row && other.row.updated_at <= row.updated_at) return false;
  take(other.row, { save: false });
  return true;
}

// One save: Job Hound checks it (and refuses a paired phone), then it is kept
// here and the bus hears "setup". Callers hold the "setup" turn.
async function put(next) {
  const res = await api("/api/settings/setup", { method: "PUT", body: { payload: next } });
  const stored = validRow(res && res.row) ? res.row : await getSettingRow("setup");
  // Sent with no stamp, so Job Hound stamped it after every row it held: it
  // is newer than the one kept, unless the live feed already brought it (the
  // same stamp) or a newer one saved elsewhere since.
  applyRemoteSetup(stored);
  return getSetup();
}

/**
 * Save a whole new setup (what getSetup() returns, changed). A field left
 * out is the default, as Job Hound reads it. Nothing changes before Job Hound
 * has it. Rejects with Job Hound's sentence (an ApiError with a status: 400
 * for a setup it refuses, 403 on a paired phone). → the setup as stored.
 */
export function saveSetup(next) {
  return inTurn("setup", () => put(next));
}

// The packs Job Hound has (its catalogue), once this page has read it; null
// before. A pack it no longer has makes its check refuse the whole setup, so
// a change saved here drops such a pack rather than send it back.
let knownPacks = null;

/** What the catalogue says Job Hound's packs are (setup.js loadCatalog tells it). */
export function setKnownPacks(ids) {
  knownPacks = Array.isArray(ids) && ids.length ? new Set(ids.filter(id => typeof id === "string")) : null;
}

const withKnownPacks = s => (knownPacks && Array.isArray(s.packs) ? { ...s, packs: s.packs.filter(id => knownPacks.has(id)) } : s);

/**
 * Change some of the setup's top-level fields ({ step: "where" },
 * { housing: {...} }) and keep the rest. `patch` may also be a function of
 * the setup as Job Hound holds it now → the fields to change (or undefined to
 * change nothing).
 *
 * The change is made on the row Job Hound holds, not on this page's copy: the
 * import command, another window or the live feed may have saved a newer one
 * since this page last read it, and a save from the old copy would undo it.
 * So it is a compare-and-swap (api.js updateSetting): read the row, change it,
 * save it only if nothing was written in between, else change it again on
 * the newer one. Changes made here one after another wait their turn.
 * → the setup as stored. Rejects with Job Hound's sentence when it refuses.
 */
export function updateSetup(patch) {
  return inTurn("setup", async () => {
    await updateSetting("setup", stored => {
      const cur = readSetup(stored);
      const p = typeof patch === "function" ? patch(structuredClone(cur)) : patch;
      if (p === undefined) return undefined;
      return withKnownPacks({ ...cur, ...(isObj(p) ? p : {}) });
    });
    // updateSetting answers with the payload only; the row (and its stamp) is what is kept here.
    applyRemoteSetup(await getSettingRow("setup"));
    return getSetup();
  });
}

/** Read the row from Job Hound now (onboarding, the Setup panel). → the setup. */
export async function refreshSetup() {
  const mark = generation;
  const r = await getSettingRow("setup");
  applyPulledSetup(r, mark);
  return getSetup();
}

// ---------- the factors ----------
const placeTip = f => `Distance to ${f.look_for}${f.also ? ` or ${f.also.look_for}` : ""}.`;

/**
 * The factors on, in display order: each group of glossary.js GROUPS with its
 * built-in factors (those not switched off), the user's per-city factors in
 * "Location & home" and their per-role ones in "Yours".
 * → frozen [{ key, label, tip, scope, group, custom, kind }].
 */
export function activeFactors() {
  if (factors) return factors;
  const off = new Set(current.off);
  const out = [];
  for (const g of GROUPS) {
    for (const k of g.keys) {
      if (!BUILT_IN_BY_KEY[k] || off.has(k)) continue;
      const b = BUILT_IN_BY_KEY[k];
      out.push({ key: k, label: b.label, tip: METHOD[k] || "", scope: b.scope, group: g.key, custom: false, kind: "builtin" });
    }
    for (const c of current.custom) {
      const group = c.scope === "metro" ? "location" : "yours";
      if (group !== g.key) continue;
      const tip = c.tip || (c.kind === "place" ? placeTip(c) : "You score this yourself.");
      out.push({ key: c.key, label: c.label, tip, scope: c.scope, group, custom: true, kind: c.kind });
    }
  }
  factors = Object.freeze(out.map(f => Object.freeze(f)));
  return factors;
}

/** One active factor by key, or null (off, or not a factor). */
export function factorOf(key) { return activeFactors().find(f => f.key === key) || null; }

/** Every factor key the setup knows, on or off: the built-ins and the user's own. */
export function knownKeys() { return [...BUILT_IN.map(b => b.key), ...current.custom.map(c => c.key)]; }

/** Where a factor's score is kept: "role" (job.scores) or "metro" (job.loc_.ls); null if unknown. */
export function scopeOf(key) {
  if (BUILT_IN_BY_KEY[key]) return BUILT_IN_BY_KEY[key].scope;
  const c = current.custom.find(x => x.key === key);
  return c ? c.scope : null;
}

/** The housing the research is for: { bedrooms, tenure }. */
export function housing() { return { ...current.housing }; }

/** The user's own glossary terms: [{ term, means }]. */
export function glossaryTerms() { return current.glossary.map(g => ({ ...g })); }

// The text fields on job.loc_ that are not factors (the housing figures).
const LOC_TEXT_FIELDS = ["col", "rent", "buy"];

/**
 * Factor keys the data carries that the setup does not know (a factor that
 * was removed, or came in an import): scores, location scores and text,
 * weights and saved presets. Such data is kept, never dropped; the Setup
 * panel can offer to name them. → sorted keys.
 */
export function unknownKeysInData() {
  const known = new Set(knownKeys());
  const found = new Set();
  const add = k => { if (!known.has(k)) found.add(k); };
  const s = state;
  if (!s) return [];
  for (const j of s.jobs || []) {
    if (j.deleted) continue;
    Object.keys(j.scores || {}).forEach(add);
    const L = j.loc_ || {};
    Object.keys(L.ls || {}).forEach(add);
    for (const [k, v] of Object.entries(L)) {
      if (k === "ls" || LOC_TEXT_FIELDS.includes(k) || typeof v !== "string" || !v) continue;
      add(k);
    }
  }
  Object.keys(s.weights || {}).forEach(add);
  for (const p of s.presets || []) Object.keys(p.weights || {}).forEach(add);
  return [...found].sort();
}
