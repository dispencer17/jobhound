// The `setup` settings row: what a user chose about how Job Hound scores and
// searches for them. Which built-in factors are off, their own factors,
// housing, employer starter packs, their own glossary terms, and where the
// first-launch walk-through stands.
//
// It is its own row, not part of `profile`, because three writers replace the
// whole profile and the web app needs the factor list at first paint.
//
// Two ways to read it:
//   checkSetup(raw)  strict, for writes (the setup route, a setup file): a
//                    value that breaks a rule is refused with one sentence
//                    the person can act on.
//   readSetup(raw)   lenient, for every reader: keeps what is good, repairs or
//                    drops the rest, and never throws, so a damaged row
//                    degrades to defaults instead of stopping a search.
// Both return the same normalised shape, so what is stored is what is read.
//
// Pure: no files, no environment, no network, nothing worked out at import
// beyond the frozen tables below. Nothing here names a model or a provider.
// User text in a setup becomes prompt text (a place's label and what to look
// for), which is why every piece of it is checked here and capped.
import { createHash } from "node:crypto";
import { PACKS } from "./config.mjs";

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
// Missing and null both mean "not given": the field takes its default.
const given = v => v !== undefined && v !== null;

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** The settings key the setup is kept under, in the store and in imported files. */
export const SETUP_KEY = "setup";

/** The walk-through's steps, in order. `step` is one of these or "". */
export const STEPS = Object.freeze(["welcome", "work", "where", "factors", "employers", "ai", "resume", "done"]);

/**
 * The built-in factors. `scope` says where a score lives: "role" in
 * job.scores, "metro" in job.loc_.ls (with its text in job.loc_[key]).
 * `group` says where the score comes from: the role itself ("career"), the
 * employer's research ("company"), or the city's ("location"). comp and
 * rolefit cannot be switched off: the review lane, cleanup, the apply gate and
 * the decisions log read them. They can still be weighed at 0.
 */
export const BUILT_IN = deepFreeze([
  { key: "comp", scope: "role", group: "career", switchable: false, label: "Compensation" },
  { key: "rolefit", scope: "role", group: "career", switchable: false, label: "Role fit" },
  { key: "affordability", scope: "metro", group: "location", switchable: true, label: "Affordability" },
  { key: "schools", scope: "metro", group: "location", switchable: true, label: "Schools" },
  { key: "airport", scope: "metro", group: "location", switchable: true, label: "Airport" },
  { key: "wlb", scope: "role", group: "company", switchable: true, label: "Work-life balance" },
  { key: "turnover", scope: "role", group: "company", switchable: true, label: "Stability (low turnover)" },
  { key: "pace", scope: "role", group: "company", switchable: true, label: "Pace (non-bureaucratic)" },
  { key: "mobility", scope: "role", group: "company", switchable: true, label: "Upward mobility" },
  { key: "raise", scope: "role", group: "company", switchable: true, label: "Raise by year 3" },
  { key: "springboard", scope: "role", group: "company", switchable: true, label: "Springboard" },
  { key: "startup", scope: "role", group: "company", switchable: true, label: "Startup potential" }
]);

/**
 * The caps the server holds a setup to. JSON-safe on purpose: the catalogue
 * route sends them to the app as they are, so the app's forms and the
 * server's check cannot disagree.
 */
export const LIMITS = deepFreeze({
  customFactors: 8,
  keyPattern: "^[a-z][a-z0-9_]{1,23}$",
  // Names a job's location record already uses for itself (loc_.col, .rent,
  // .buy hold the housing figures; loc_.ls holds the scores), then the app's
  // own sorts: a factor's sort uses its key as its value, so a factor keyed
  // "location" would share the Location sort's value and could never be
  // sorted by.
  reservedKeys: ["col", "rent", "buy", "ls", "match", "salary", "company", "role", "location", "status", "deadline", "added"],
  labelMax: 40,
  tipMax: 200,
  lookForMin: 3,
  lookForMax: 200,
  siteMax: 253,
  bandRows: 12,
  bandMilesMax: 5000,
  bandScoreMin: 1,
  bandScoreMax: 10,
  glossaryEntries: 150,
  termMax: 40,
  meansMax: 240,
  bedroomsMin: 1,
  bedroomsMax: 5
});

/**
 * The default distance tables for a "place I want nearby", picked by its
 * `reach`. Rows are [maxMiles, score]: the first row whose miles the distance
 * does not exceed gives the score, and past the last row the score is 1 (the
 * rule the research's other tables use). Each keeps a score of 6 or more out
 * to the distance its name promises, and falls away after it:
 *   near    minutes away: 6 or more within 5 miles, nothing past 25
 *   town    the same town: 6 or more within 15 miles, nothing past 60
 *   region  a day trip: 6 or more within 100 miles, nothing past 300
 * A factor's own `bands` replace these.
 */
export const REACH = deepFreeze({
  near: [[1, 10], [2, 9], [3, 8], [4, 7], [5, 6], [7, 5], [10, 4], [15, 3], [25, 2]],
  town: [[3, 10], [5, 9], [8, 8], [11, 7], [15, 6], [20, 5], [30, 4], [45, 3], [60, 2]],
  region: [[15, 10], [30, 9], [45, 8], [65, 7], [100, 6], [130, 5], [170, 4], [220, 3], [300, 2]]
});

/**
 * What the 3-bedroom housing tables are multiplied by for another size. The
 * tables are written for three bedrooms, the default setup's size, so three
 * keeps them exactly as they are (a ratio of 1). These are approximations of
 * typical U.S. differences between sizes, not measurements: a four-bedroom
 * costs about a quarter more than a three-bedroom, a two-bedroom about
 * three-quarters, a one-bedroom about five-eighths, five or more about
 * one and a half times as much. Rents spread less than sale prices between
 * sizes; one ratio per size sits between them.
 */
export const HOUSING_RATIO = Object.freeze({ 1: 0.625, 2: 0.75, 3: 1, 4: 1.25, 5: 1.5625 });

/** A setup with nothing chosen: what a missing row means. */
export const DEFAULT_SETUP = deepFreeze({
  v: 1, done: false, skipped: false, step: "",
  housing: { bedrooms: 3, tenure: "both" },
  off: [], custom: [], packs: [], glossary: []
});

const TENURES = ["rent", "buy", "both"];
const KINDS = ["place", "manual"];
const KEY = new RegExp(LIMITS.keyPattern);
// A host name with at least one dot, ending in a name of two or more letters:
// example.org, www.climb.example.org. No scheme, port, path or IP address.
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
// Control characters, tabs and line breaks: a value that holds one is not on one line.
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const BREAK_RUNS = /\s*[\u0000-\u001f\u007f-\u009f\u2028\u2029]+\s*/g;

const TOP_FIELDS = ["v", "done", "skipped", "step", "housing", "off", "custom", "packs", "glossary"];
const FACTOR_FIELDS = ["key", "kind", "scope", "label", "tip", "look_for", "site", "reach", "bands", "also"];
const ALSO_FIELDS = ["label", "look_for", "reach", "bands"];

// Lengths are counted in characters, not UTF-16 units: "é" or an emoji is one.
const lengthOf = s => [...s].length;
const cut = (s, n) => [...s].slice(0, n).join("");
const builtIn = key => BUILT_IN.find(b => b.key === key) || null;
const packIds = () => PACKS.map(p => p.id);

// A key is a plain name that is not taken: not a built-in factor, not a name
// the location record uses itself, and not a name every object already
// answers to (job.scores.constructor would read as a function, not a score).
const keyProblem = key => {
  if (typeof key !== "string" || !key) return "missing";
  if (!KEY.test(key)) return "shape";
  if (key in Object.prototype) return "object";
  if (builtIn(key)) return "builtin";
  if (LIMITS.reservedKeys.includes(key)) return "reserved";
  return "";
};

// A band table → its rows, or null when it breaks a rule. `why` says which
// rule, for the strict check's sentence.
function bandRows(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.bandRows) return { why: "size" };
  const rows = [];
  for (const row of value) {
    const ok = Array.isArray(row) && row.length === 2 &&
      typeof row[0] === "number" && Number.isFinite(row[0]) && row[0] > 0 && row[0] <= LIMITS.bandMilesMax &&
      Number.isInteger(row[1]) && row[1] >= LIMITS.bandScoreMin && row[1] <= LIMITS.bandScoreMax;
    if (!ok) return { why: "row" };
    rows.push([row[0], row[1]]);
  }
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] <= rows[i - 1][0] || rows[i][1] > rows[i - 1][1]) return { why: "order" };
  }
  return { rows };
}

const copyRows = rows => rows.map(([miles, score]) => [miles, score]);
const fresh = () => structuredClone(DEFAULT_SETUP);

// ── The strict check ─────────────────────────────────────────────────────────

class Refusal extends Error {}
const refuse = message => { throw new Refusal(message); };

// A value quoted in a sentence: short, and on one line whatever it holds.
function quote(value) {
  if (typeof value === "string") return JSON.stringify(cut(value, 40));
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "That entry";
}

function onlyFields(obj, allowed, where) {
  for (const field of Object.keys(obj)) {
    if (!allowed.includes(field)) refuse(`${quote(field)} is not part of ${where}.`);
  }
}

// Text a person typed → trimmed, or null when it is not text of the right
// length on one line.
function lineOf(value, min, max) {
  if (typeof value !== "string") return null;
  const text = value.toWellFormed().trim();
  if (BREAKS.test(text)) return null;
  const n = lengthOf(text);
  return n >= min && n <= max ? text : null;
}

function strictBoolean(value, name) {
  if (!given(value)) return false;
  if (typeof value !== "boolean") refuse(`"${name}" must be true or false.`);
  return value;
}

function strictHousing(value) {
  const out = { ...DEFAULT_SETUP.housing };
  if (!given(value)) return out;
  if (!isObject(value)) refuse("Housing must be an object with bedrooms and tenure.");
  onlyFields(value, ["bedrooms", "tenure"], "the housing choice");
  if (given(value.bedrooms)) {
    const n = value.bedrooms;
    if (!Number.isInteger(n) || n < LIMITS.bedroomsMin || n > LIMITS.bedroomsMax) {
      refuse(`Bedrooms must be a whole number from ${LIMITS.bedroomsMin} to ${LIMITS.bedroomsMax} (5 means five or more).`);
    }
    out.bedrooms = n;
  }
  if (given(value.tenure)) {
    if (!TENURES.includes(value.tenure)) refuse("Housing must be \"rent\", \"buy\" or \"both\".");
    out.tenure = value.tenure;
  }
  return out;
}

function strictOff(value) {
  if (!given(value)) return [];
  if (!Array.isArray(value)) refuse("\"off\" must be a list of built-in factors to switch off.");
  const off = new Set();
  for (const key of value) {
    const factor = typeof key === "string" ? builtIn(key) : null;
    if (factor && !factor.switchable) refuse(`"${key}" cannot be switched off, but it can be weighed at 0.`);
    if (!factor) refuse(`${quote(key)} is not a built-in factor that can be switched off.`);
    off.add(key);
  }
  return BUILT_IN.filter(b => off.has(b.key)).map(b => b.key);
}

function strictKey(key) {
  const problem = keyProblem(key);
  const shape = `use 2 to 24 lower-case letters, digits or underscores, starting with a letter`;
  if (problem === "missing") refuse(`Each of your factors needs a key: ${shape}.`);
  if (problem === "shape") refuse(`${quote(key)} can't be a factor's key: ${shape}.`);
  if (problem === "object") refuse(`"${key}" can't be a factor's key, because Job Hound uses that word itself; choose another.`);
  if (problem === "builtin") refuse(`"${key}" is already a built-in factor, so give yours another key.`);
  if (problem === "reserved") refuse(`"${key}" is used by Job Hound for its own figures or sorts, so give your factor another key.`);
  return key;
}

function strictLabel(value, who) {
  const label = lineOf(value, 1, LIMITS.labelMax);
  if (label === null) refuse(`${who} needs a name of 1 to ${LIMITS.labelMax} characters, on one line.`);
  return label;
}

function strictLookFor(value, label) {
  const text = lineOf(value, LIMITS.lookForMin, LIMITS.lookForMax);
  if (text === null) {
    refuse(`Say what Job Hound should look for as ${quote(label)}, in ${LIMITS.lookForMin} to ${LIMITS.lookForMax} characters, on one line.`);
  }
  return text;
}

// "www." is the same site, and research compares a page's host without it
// (pipelines/enrich.mjs onSite): a site kept with it would match no page.
const bareSite = site => site.replace(/^www\./, "");

function strictSite(value, label) {
  if (!given(value) || value === "") return "";
  const site = typeof value === "string" ? value.trim().toLowerCase() : null;
  if (site === "") return "";
  if (site === null || !HOST.test(site) || !HOST.test(bareSite(site))) {
    refuse(`The site for ${quote(label)} must be a bare host name like example.org, with no https:// and no path.`);
  }
  return bareSite(site);
}

function strictReach(value, label) {
  if (!given(value)) return "town";
  if (typeof value !== "string" || !Object.hasOwn(REACH, value)) {
    refuse(`How close counts as close for ${quote(label)} must be "near", "town" or "region".`);
  }
  return value;
}

function strictBands(value, label) {
  if (!given(value)) return null;
  const { rows, why } = bandRows(value);
  if (why === "size") refuse(`The distance bands for ${quote(label)} must be null or 1 to ${LIMITS.bandRows} rows of [miles, score].`);
  if (why === "row") {
    refuse(`Each distance band for ${quote(label)} must be [miles, score], with miles above 0 and up to ${LIMITS.bandMilesMax} ` +
      `and a whole score from ${LIMITS.bandScoreMin} to ${LIMITS.bandScoreMax}.`);
  }
  if (why === "order") refuse(`The distance bands for ${quote(label)} must go up in miles, and their scores must never go up.`);
  return rows;
}

function strictAlso(value, label) {
  if (!given(value)) return null;
  if (!isObject(value)) refuse(`The second place for ${quote(label)} must be null or an object with a name and what to look for.`);
  onlyFields(value, ALSO_FIELDS, "a second place");
  const name = strictLabel(value.label, `The second place for ${quote(label)}`);
  return {
    label: name,
    look_for: strictLookFor(value.look_for, name),
    reach: strictReach(value.reach, name),
    bands: strictBands(value.bands, name)
  };
}

function strictFactor(entry, i) {
  if (!isObject(entry)) refuse(`Your factor ${i + 1} is not an object with a key, a kind and a name.`);
  onlyFields(entry, FACTOR_FIELDS, "a factor of your own");
  const key = strictKey(entry.key);
  if (!KINDS.includes(entry.kind)) refuse(`Your factor "${key}" must be a "place" or a "manual" factor.`);
  const label = strictLabel(entry.label, `Your factor "${key}"`);
  let tip = "";
  if (given(entry.tip)) {
    tip = lineOf(entry.tip, 0, LIMITS.tipMax);
    if (tip === null) refuse(`The note on ${quote(label)} can be at most ${LIMITS.tipMax} characters, on one line.`);
  }
  // A manual factor is scored by hand and never researched: whatever a form
  // sent for a place (where to look, how close) has no meaning for it.
  if (entry.kind === "manual") {
    if (entry.scope !== "role" && entry.scope !== "metro") {
      refuse(`Say whether ${quote(label)} is scored per role or per city: its scope must be "role" or "metro".`);
    }
    return { key, kind: "manual", scope: entry.scope, label, tip };
  }
  if (given(entry.scope) && entry.scope !== "metro") {
    refuse(`${quote(label)} is a place, so it is scored per city: its scope must be "metro".`);
  }
  return {
    key, kind: "place", scope: "metro", label, tip,
    look_for: strictLookFor(entry.look_for, label),
    site: strictSite(entry.site, label),
    reach: strictReach(entry.reach, label),
    bands: strictBands(entry.bands, label),
    also: strictAlso(entry.also, label)
  };
}

function strictCustom(value) {
  if (!given(value)) return [];
  if (!Array.isArray(value)) refuse("\"custom\" must be a list of your own factors.");
  if (value.length > LIMITS.customFactors) refuse(`You can have at most ${LIMITS.customFactors} factors of your own, so remove one first.`);
  const keys = new Set();
  return value.map((entry, i) => {
    const factor = strictFactor(entry, i);
    if (keys.has(factor.key)) refuse(`Two of your factors share the key "${factor.key}", so give one of them another.`);
    keys.add(factor.key);
    return factor;
  });
}

function strictPacks(value) {
  if (!given(value)) return [];
  if (!Array.isArray(value)) refuse("\"packs\" must be a list of starter pack ids.");
  const ids = packIds();
  const chosen = new Set();
  for (const id of value) {
    if (typeof id !== "string" || !ids.includes(id)) refuse(`${quote(id)} is not one of Job Hound's starter packs.`);
    chosen.add(id);
  }
  return ids.filter(id => chosen.has(id));
}

function strictGlossary(value) {
  if (!given(value)) return [];
  if (!Array.isArray(value)) refuse("The glossary must be a list of terms and what they mean.");
  if (value.length > LIMITS.glossaryEntries) refuse(`The glossary can have at most ${LIMITS.glossaryEntries} terms.`);
  const seen = new Set();
  return value.map((entry, i) => {
    if (!isObject(entry)) refuse(`Glossary entry ${i + 1} is not a term with its meaning.`);
    onlyFields(entry, ["term", "means"], "a glossary entry");
    const term = lineOf(entry.term, 1, LIMITS.termMax);
    if (term === null) refuse(`Each glossary term needs 1 to ${LIMITS.termMax} characters, on one line.`);
    const means = lineOf(entry.means, 1, LIMITS.meansMax);
    if (means === null) refuse(`The meaning of ${quote(term)} needs 1 to ${LIMITS.meansMax} characters, on one line.`);
    if (seen.has(term.toLowerCase())) refuse(`The glossary has ${quote(term)} twice, so keep one of them.`);
    seen.add(term.toLowerCase());
    return { term, means };
  });
}

function strictSetup(raw) {
  if (!isObject(raw)) refuse("That is not a setup: a setup is an object holding your choices.");
  onlyFields(raw, TOP_FIELDS, "a setup");
  if (given(raw.v) && raw.v !== 1) {
    refuse(typeof raw.v === "number" && raw.v > 1
      ? "This setup was made by a newer version of Job Hound, so this copy cannot use it."
      : "The setup's version must be 1.");
  }
  const done = strictBoolean(raw.done, "done");
  const skipped = strictBoolean(raw.skipped, "skipped");
  let step = "";
  if (given(raw.step)) {
    if (typeof raw.step !== "string" || (raw.step !== "" && !STEPS.includes(raw.step))) {
      refuse(`${quote(raw.step)} is not a step of the walk-through, so leave it empty or use one of ${STEPS.join(", ")}.`);
    }
    step = raw.step;
  }
  return {
    v: 1, done, skipped, step,
    housing: strictHousing(raw.housing),
    off: strictOff(raw.off),
    custom: strictCustom(raw.custom),
    packs: strictPacks(raw.packs),
    glossary: strictGlossary(raw.glossary)
  };
}

/**
 * The strict check, for a write. → { ok: true, setup } with the setup
 * normalised (trimmed, defaults filled in, lists in a fixed order), or
 * { ok: false, error } with one plain sentence saying what to change.
 * Never throws.
 */
export function checkSetup(raw) {
  try {
    return { ok: true, setup: strictSetup(raw) };
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, error: err.message };
    return { ok: false, error: "That setup could not be read, so it cannot be used." };
  }
}

// ── The lenient read ─────────────────────────────────────────────────────────

// Text as stored → one line, cut to length. Not text → "".
function tidy(value, max) {
  if (typeof value !== "string") return "";
  return cut(value.toWellFormed().replace(BREAK_RUNS, " ").trim(), max).trim();
}

// One part of a damaged row must not cost the others: each is read on its own.
function safely(read, fallback) {
  try { return read(); } catch { return fallback; }
}

function lenientHousing(value) {
  const out = { ...DEFAULT_SETUP.housing };
  if (!isObject(value)) return out;
  const b = value.bedrooms;
  const n = typeof b === "number" ? b : typeof b === "string" && b.trim() !== "" ? Number(b) : NaN;
  // "5 means five or more", so a larger count reads as 5.
  if (Number.isFinite(n)) out.bedrooms = Math.min(LIMITS.bedroomsMax, Math.max(LIMITS.bedroomsMin, Math.round(n)));
  if (TENURES.includes(value.tenure)) out.tenure = value.tenure;
  return out;
}

function lenientOff(value) {
  if (!Array.isArray(value)) return [];
  const off = new Set(value.filter(k => typeof k === "string" && builtIn(k)?.switchable));
  return BUILT_IN.filter(b => off.has(b.key)).map(b => b.key);
}

const lenientReach = value => (typeof value === "string" && Object.hasOwn(REACH, value) ? value : "town");
const lenientBands = value => (Array.isArray(value) ? bandRows(value).rows || null : null);

function lenientSite(value) {
  const site = typeof value === "string" ? bareSite(value.trim().toLowerCase()) : "";
  return HOST.test(site) ? site : "";
}

function lenientAlso(value) {
  if (!isObject(value)) return null;
  const label = tidy(value.label, LIMITS.labelMax);
  const look_for = tidy(value.look_for, LIMITS.lookForMax);
  if (!label || lengthOf(look_for) < LIMITS.lookForMin) return null;
  return { label, look_for, reach: lenientReach(value.reach), bands: lenientBands(value.bands) };
}

// One stored factor → the factor, or null when it cannot be used: no usable
// key or kind, or a place with nothing to look for.
function lenientFactor(entry) {
  if (!isObject(entry) || keyProblem(entry.key) || !KINDS.includes(entry.kind)) return null;
  const key = entry.key;
  const label = tidy(entry.label, LIMITS.labelMax) || key;
  const tip = tidy(entry.tip, LIMITS.tipMax);
  if (entry.kind === "manual") return { key, kind: "manual", scope: entry.scope === "metro" ? "metro" : "role", label, tip };
  const look_for = tidy(entry.look_for, LIMITS.lookForMax);
  if (lengthOf(look_for) < LIMITS.lookForMin) return null;
  return {
    key, kind: "place", scope: "metro", label, tip, look_for,
    site: lenientSite(entry.site),
    reach: lenientReach(entry.reach),
    bands: lenientBands(entry.bands),
    also: safely(() => lenientAlso(entry.also), null)
  };
}

function lenientCustom(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const keys = new Set();
  for (const entry of value) {
    if (out.length >= LIMITS.customFactors) break;
    const factor = safely(() => lenientFactor(entry), null);
    // The first factor with a key keeps it; a later one with the same key is dropped.
    if (!factor || keys.has(factor.key)) continue;
    keys.add(factor.key);
    out.push(factor);
  }
  return out;
}

function lenientPacks(value) {
  if (!Array.isArray(value)) return [];
  const chosen = new Set(value.filter(id => typeof id === "string"));
  return packIds().filter(id => chosen.has(id));
}

function lenientGlossary(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of value) {
    if (out.length >= LIMITS.glossaryEntries) break;
    if (!isObject(entry)) continue;
    const term = safely(() => tidy(entry.term, LIMITS.termMax), "");
    const means = safely(() => tidy(entry.means, LIMITS.meansMax), "");
    if (!term || !means || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    out.push({ term, means });
  }
  return out;
}

/**
 * The lenient read, for every reader: a complete, valid setup from whatever
 * is stored. What breaks a rule is repaired (a label cut to length, a
 * bedroom count of 7 read as 5) or dropped (a factor with no usable key, an
 * unknown pack). Nothing stored, or something that is not a setup, is the
 * defaults. Never throws; each answer is a new object.
 */
export function readSetup(raw) {
  try {
    const out = fresh();
    if (!isObject(raw)) return out;
    out.done = safely(() => raw.done === true, false);
    out.skipped = safely(() => raw.skipped === true, false);
    out.step = safely(() => (STEPS.includes(raw.step) ? raw.step : ""), "");
    out.housing = safely(() => lenientHousing(raw.housing), out.housing);
    out.off = safely(() => lenientOff(raw.off), []);
    out.custom = safely(() => lenientCustom(raw.custom), []);
    out.packs = safely(() => lenientPacks(raw.packs), []);
    out.glossary = safely(() => lenientGlossary(raw.glossary), []);
    return out;
  } catch {
    return fresh();
  }
}

// ── What the setup means for scoring and research ────────────────────────────

function placeOf(f) {
  return {
    key: f.key, kind: "place", label: f.label, tip: f.tip, look_for: f.look_for, site: f.site, reach: f.reach,
    // The table to score with: the factor's own, else its reach's. A copy,
    // so a caller that changes it changes nothing here.
    bands: copyRows(f.bands || REACH[f.reach]),
    also: f.also
      ? { label: f.also.label, look_for: f.also.look_for, reach: f.also.reach, bands: copyRows(f.also.bands || REACH[f.also.reach]) }
      : null
  };
}

/**
 * The factors that are on, by where their score lives, read leniently.
 * → {
 *     role:  [key…]  scored per role (job.scores): the built-in ones not off, then
 *                    the user's manual factors scored per role;
 *     metro: [{ key, kind: "builtin" | "place" | "manual", label, … }…]  scored per city
 *                    (job.loc_.ls): the built-in location factors not off, then the
 *                    user's places (with tip, look_for, site, reach, the bands to
 *                    score with, and `also`) and manual factors scored per city (with tip);
 *     known: [key…]  every key a stored score may carry, on or off — what a
 *                    reset clears and what is never shown as unknown
 *   }
 * Never throws.
 */
export function factorsOf(raw) {
  const setup = readSetup(raw);
  const off = new Set(setup.off);
  const on = BUILT_IN.filter(b => !off.has(b.key));
  return {
    role: [
      ...on.filter(b => b.scope === "role").map(b => b.key),
      ...setup.custom.filter(f => f.kind === "manual" && f.scope === "role").map(f => f.key)
    ],
    metro: [
      ...on.filter(b => b.scope === "metro").map(b => ({ key: b.key, kind: "builtin", label: b.label })),
      ...setup.custom.filter(f => f.scope === "metro").map(f => (f.kind === "place"
        ? placeOf(f)
        : { key: f.key, kind: "manual", label: f.label, tip: f.tip }))
    ],
    known: [...BUILT_IN.map(b => b.key), ...setup.custom.map(f => f.key)]
  };
}

// Raised when what basisOf describes changes meaning, so that every cached
// city is researched again rather than reused under a basis it no longer has.
const BASIS_VERSION = 1;

const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);

/**
 * What a city's research was done for, as a short string to keep beside it in
 * the city cache: the location factors that are on, the housing asked for
 * (only while affordability is on, the one factor that uses it), and each
 * place's definition (its key, label, what to look for, its site, and its
 * second place). Two setups that would research a city the same way give the
 * same string, whatever order their keys or lists were written in. Bands,
 * reach and tips only score or explain, so they do not change it: a cached
 * city is scored again with them instead of being researched again. Manual
 * factors are never researched and do not appear. Never throws.
 */
export function basisOf(raw) {
  const setup = readSetup(raw);
  const off = new Set(setup.off);
  const on = BUILT_IN.filter(b => b.scope === "metro" && !off.has(b.key)).map(b => b.key);
  const parts = [`v${BASIS_VERSION}`];
  if (on.includes("affordability")) parts.push(`housing=${setup.housing.bedrooms}/${setup.housing.tenure}`);
  parts.push(`on=${on.join(",")}`);
  const places = setup.custom.filter(f => f.kind === "place").sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const p of places) {
    parts.push(`${p.key}=${fingerprint([p.label, p.look_for, p.site, p.also ? [p.also.label, p.also.look_for] : null])}`);
  }
  return parts.join(";");
}
