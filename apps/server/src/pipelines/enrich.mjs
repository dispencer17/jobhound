// Culture and location factors for a role, and the corrections inbox.
//
// WHY THIS EXISTS
// An earlier version of Job Hound scored two factors in code (pay and role
// fit). The other eleven — seven about the employer, four about the place —
// were only ever filled in by a model following a long page of written
// instructions. Its
// failures were all one failure: prose in, prose out. One entry once read
// "broadly mid-market for a metro of its size" in the field two cities are
// supposed to be ranked by.
//
// So the split here is the one comp.mjs makes for pay: THE MODEL READS, THE
// CODE SCORES.
//   * A model looks one employer up, or one city, and copies figures with the
//     page each came from (enrich-prompts.mjs). "Unknown" is an answer it is
//     allowed to give.
//   * This file turns the figures into scores with fixed bands, composes the
//     location strings itself in the fixed shape Gate G asks for
//     (validate-jobs.mjs lists the gates), and writes nothing it cannot cite. A
//     figure that is missing produces NO score: the app leaves a missing
//     factor out of the match percentage, which is honest; a guessed one is
//     wrong data nobody goes back to check.
//   * Work-life balance and upward mobility are scored in code from the
//     employer's review sub-ratings (Glassdoor's "Work/Life Balance" and
//     "Career Opportunities", as the app's glossary promises). The other five
//     employer factors have no published number behind them (turnover, pace,
//     raise, springboard, startup), and the first two have none when no
//     sub-rating exists. For those the model proposes a 1–10 and must name the
//     fact and the page; without both, there is no score.
//
// Research is shared: once per employer (kept 90 days) and once per city (kept
// 180 days), so two roles in one city can never disagree about its rent.
//
// WHAT IS RESEARCHED IS THE USER'S (their `setup` row, domain/setup.mjs):
// which location and culture factors are on, the bedroom count and tenure of
// the housing they want, places of their own to live near (each scored from
// its distance through its own bands), and the city they live in now
// (profile.based_in) for the cost-of-living comparison, when they gave one.
// Every function below that needs it is handed the setup; nothing is held in
// a module constant, and a damaged setup reads as the defaults.
//
// Nothing here throws at its caller. A search that has found ten good roles
// must not lose them because a review site was slow.
import { createHash } from "node:crypto";
import { toMs, utcDay } from "../domain/clock.mjs";
import { hostOf, salaryFields } from "../domain/comp.mjs";
import { fetchPosting } from "../domain/posting.mjs";
import { blockedHostReason } from "../domain/net.mjs";
import { withReviewReason } from "../domain/lanes.mjs";
import { checkJob, gateErrors, parseMetro, homeMetro, metrosIn, bedroomsLabel } from "../domain/validate-jobs.mjs";
import { boardByName } from "../domain/boards.mjs";
import { SCHEMA_VERSION } from "../domain/config.mjs";
import { SETUP_KEY, HOUSING_RATIO, LIMITS, readSetup, factorsOf, basisOf } from "../domain/setup.mjs";
import {
  CULTURE_FACTORS, LOCATION_FACTORS, FACTOR_LABELS, NICHE_GRADES, POSTING_FIELDS,
  CULTURE_SYSTEM, CULTURE_SCHEMA, buildCulturePrompt,
  metroSystem, metroSchema, buildMetroPrompt,
  CORRECTION_SYSTEM, correctionSchema, buildCorrectionPrompt
} from "./enrich-prompts.mjs";

// The reading of a place is the gate's own (validate-jobs.mjs), so that the
// research and Gate G agree on whether the user has a home city at all.
export { parseMetro };

const DAY = 86400000;

/** How long research is reused before it is done again. */
export const COMPANY_TTL_DAYS = 90;
export const METRO_TTL_DAYS = 180;
// A lookup that found nothing at all is retried much sooner: it is as likely
// to have been a bad day for the search as a place with nothing published, and
// kept for the full term it would hide a whole city for half a year.
export const EMPTY_TTL_DAYS = 14;
// A sub-rating from a handful of reviews is three people's mood, not a measure.
export const MIN_REVIEWS = 10;
// Bump when the shape of what is cached changes; older entries are re-researched.
// (What a city was researched FOR is kept beside it instead — its basis — so a
// change of setup re-researches only the cities it is next needed for.)
const CACHE_VERSION = 1;

// ---------- what the setup asks for ----------

/**
 * Everything the research needs to know about one setup, read leniently
 * (never throws; anything at all is a setup).
 *   on       the researched location factors that are on: built-in keys, then place keys
 *   every    every researched location key this setup knows, on or off — what a
 *            move clears (switched off is not the same as unknown)
 *   fieldsOf factor → the loc_ strings research writes for it now (housing by tenure)
 *   culture  the employer factors that are on
 *   basis    what a city lookup is asked (domain/setup.mjs basisOf): the cache's key
 *   mark     what a role's location figures are researched AND scored for (markOf)
 */
function planOf(raw) {
  const setup = readSetup(raw);
  const { metro, role } = factorsOf(setup);
  const builtIn = new Set(metro.filter(f => f.kind === "builtin").map(f => f.key));
  const places = metro.filter(f => f.kind === "place");
  const { bedrooms, tenure } = setup.housing;
  const housing = builtIn.has("affordability")
    ? [...(tenure !== "buy" ? ["rent"] : []), ...(tenure !== "rent" ? ["buy"] : [])]
    : [];
  const fieldsOf = {
    affordability: ["col", ...housing], schools: ["schools"], airport: ["airport"],
    ...Object.fromEntries(places.map(p => [p.key, [p.key]]))
  };
  const basis = basisOf(setup);
  return {
    setup, bedrooms, tenure, housing, places,
    on: [...LOCATION_FACTORS.filter(f => builtIn.has(f)), ...places.map(p => p.key)],
    every: [...LOCATION_FACTORS, ...places.map(p => p.key)],
    fieldsOf,
    culture: CULTURE_FACTORS.filter(f => role.includes(f)),
    basis,
    mark: markOf(basis, places),
    placeOf: key => places.find(p => p.key === key) || null
  };
}

// A short, stable name for what a role's location figures were made for: the
// question the city was asked (the basis) and how each place is scored from
// the answer (its reach and bands, which the basis leaves out because they
// cost no lookup). A role records it (`locResearch.mark`); when the setup's
// mark is another, the role is due, and the city cache answers again for free
// when only the scoring changed.
function markOf(basis, places) {
  const scoring = [...places].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(p => [p.key, p.reach, p.bands, p.also ? [p.also.reach, p.also.bands] : null]);
  return createHash("sha256").update(JSON.stringify([basis, scoring])).digest("hex").slice(0, 12);
}

/** What a role's location research is recorded as made for, under this setup (locationStale compares it). */
export const researchMark = setup => planOf(setup).mark;

// Every loc_ string a location key may have written, whether or not the
// setup asks for it now: a move clears the old city's figures, all of them.
const stringsOf = key => (key === "affordability" ? ["col", "rent", "buy"] : [key]);

// The city the user lives in, for the cost-of-living comparison: a U.S. city
// or none at all. There is no fallback: with none, nothing is compared. Read
// the way Gate G reads it (homeMetro: "omaha, ne" is shown as Omaha), or the
// gate would refuse every line the research writes.
const homeOf = profile => homeMetro(profile?.based_in);

// The setup a call was handed, or else the stored one. `undefined` means "not
// handed one"; anything else given (null included) is what is used.
function setupFor(ctx, given) {
  if (given !== undefined) return given;
  try { return ctx?.store?.getSetting?.(SETUP_KEY, null) ?? null; } catch { return null; }
}

// ---------- small helpers ----------

const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);

// Text that came from a model or a web page, made safe to store in a field:
// one line, no control characters, never longer than the field has room for.
const text = (v, max = 200) => (typeof v === "string"
  ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
  : "");
const within = (v, min, max) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null);
// A distance, a drive time or a count of flights. Zero is how a model writes
// "I don't know" into a number field, and it would score a perfect 10: no
// place is 0 miles from a city's centre, no airport 0 minutes.
const positive = (v, max) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= max ? v : null);
// A public web page, or nothing. A private address (127.0.0.1, localhost,
// a bare intranet name, a tailnet name) is no source: the app opens a `src`
// when it is clicked, and the corrections inbox fetches a role's link. The
// rule is the server's one rule for that (domain/net.mjs), plus no address
// written as a number at all: a source is a named site.
// A model that read two pages may write both addresses into one field (a city
// and the baseline city it is compared with). The first is the page the figure
// is from; the two together would be a link that opens nothing.
const webUrl = v => {
  const s = text(v, 1200).split(/[\s,;|]+(?=https?:\/\/)/i)[0].slice(0, 600);
  let u;
  try { u = new URL(s); } catch { return ""; }
  if (!/^https?:$/.test(u.protocol)) return "";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "";
  return blockedHostReason(host) === null ? s : "";
};
const isScore = v => typeof v !== "boolean" && v !== "" && v != null && Number.isFinite(Number(v)) && Number(v) >= 1 && Number(v) <= 10;

// Every note this file writes ends by naming the score it explains ("… which
// is 7/10 on Job Hound's fixed scale." / "… Scored 6/10 on that evidence."),
// so that a number changed later can be told from the one the note was for.
const SCORED = /\b(10|[1-9])\/10 on (?:Job Hound's fixed scale|that evidence)\b/g;
const notedScore = note => {
  const all = [...text(note, 2000).matchAll(SCORED)];
  return all.length ? Number(all.at(-1)[1]) : null;
};

// The user's own score is never replaced. It is recognised two ways:
//   * a score with no source beside it — everything this file writes carries
//     the page it came from, so one without was typed in by hand;
//   * a score that is not the one its note gives. The web app's score editor
//     (apps/web/js/state.js setJobScore) keeps the note and clears the
//     source, which the first rule catches; the older app changed only the
//     number and left the note and its source, and rows it edited are still
//     in people's data, so this is what such a typed-over score looks like.
const handSet = (score, why) => {
  if (!isScore(score)) return false;
  if (!text(why?.src, 600)) return true;
  const noted = notedScore(why?.note);
  return noted != null && noted !== Math.round(Number(score));
};

const say = (task, line) => { try { task?.log?.(line); } catch { /* a progress line must never break the work */ } };
const stopped = task => !!task?.signal?.aborted;
// A runtime error's message is already a sentence written for the user;
// anything else is ours, and stays out of what they read.
const because = err => (err?.name === "RuntimeError" && err.message ? ` (${text(err.message, 160)})` : "");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthOf = v => (/^20\d\d-(0[1-9]|1[0-2])$/.test(text(v, 7)) ? text(v, 7) : "");
const monthLabel = ym => (monthOf(ym) ? `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}` : "");

const tidy = n => (Number.isInteger(n) ? String(n) : n.toFixed(1));           // 91.8 · 148
const dollars = n => "$" + Math.round(n).toLocaleString("en-US");              // $2,780
const price = n => (n >= 999500 ? `$${Number((n / 1e6).toFixed(2))}M` : `$${Math.round(n / 1000)}K`);   // $535K · $1.25M
const miles = n => (Number.isInteger(n) || n >= 10 ? String(Math.round(n)) : n.toFixed(1));

// ---------- whose research is whose ----------

const LEGAL_TAIL = /\s+(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|plc|gmbh|lp)$/;

/**
 * One employer, however its name was typed: "Acme, Inc.", "ACME" and "Acme
 * Co., Ltd." are the same cache entry. Only a leading "The" and legal
 * suffixes are dropped — "Acme" and "Acme Foods" are different companies and
 * stay different.
 */
export function companyKey(name) {
  const plain = text(name, 120).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  let key = plain.replace(/^the\s+(?=\S)/, "");
  for (let was = ""; key !== was;) { was = key; key = key.replace(LEGAL_TAIL, "").trim(); }
  return key || plain;
}

/**
 * A role that can be done from anywhere has no place to score. A "hybrid" role
 * still has an office to live near, whatever else its location line says, and
 * "not remote" is not remote.
 */
export const isRemote = job => {
  const loc = text(job?.loc, 200).replace(/\b(not|non|no)[\s-]+remote\b/gi, " ");
  return job?.remote === true || (/\bremote\b/i.test(loc) && !/\bhybrid\b/i.test(loc));
};

// ---------- the bands: figures → 1–10 ----------
//
// What each location factor MEASURES is fixed (Gate G), and higher is always
// better; but nothing said how a figure becomes a score, so every run made
// one up and two runs disagreed. These tables are that missing rule,
// fixed, so the same figure always gets the same score. They are data:
// change a row and every role re-scores the same way the next time its
// research is read.
//
// A place of the user's own is scored from its distance through its own bands
// (or its reach's, domain/setup.mjs REACH), not from a table here; only when
// no distance was found does the drive time stand in, through `placeMinutes`.
//
// `upTo` rows are [limit, score]: the first limit the value does not exceed.
// `atLeast` rows are [floor, score]: the first floor the value reaches.
// Past the last row the score is 1.
export const BANDS = Object.freeze({
  // Composite cost-of-living index, U.S. average = 100.
  colIndex: { upTo: [[90, 10], [100, 9], [110, 8], [120, 7], [130, 6], [140, 5], [155, 4], [170, 3], [190, 2]] },
  // 3-bedroom median price, dollars. Other bedroom counts scale these limits
  // by HOUSING_RATIO (housingBands).
  buy3br: { upTo: [[280000, 10], [360000, 9], [440000, 8], [520000, 7], [600000, 6], [720000, 5], [880000, 4], [1120000, 3], [1440000, 2]] },
  // 3-bedroom rent, dollars a month.
  rent3br: { upTo: [[1440, 10], [1760, 9], [2080, 8], [2400, 7], [2800, 6], [3360, 5], [4000, 4], [4800, 3], [6000, 2]] },
  // The drive to a place of the user's own, in minutes, when its distance in
  // miles was not found. One table for every place: a drive time says how
  // near a thing is whatever the thing is.
  placeMinutes: { upTo: [[5, 10], [8, 9], [12, 8], [18, 7], [25, 6], [35, 5], [45, 4], [60, 3], [90, 2]] },
  // Nearest major airport: the drive, and how many places it flies to nonstop.
  airportMinutes: { upTo: [[15, 10], [25, 9], [35, 8], [45, 7], [60, 6], [75, 5], [90, 4], [120, 3], [150, 2]] },
  airportMiles: { upTo: [[10, 10], [18, 9], [25, 8], [35, 7], [45, 6], [60, 5], [80, 4], [110, 3], [150, 2]] },
  nonstops: { atLeast: [[150, 10], [100, 9], [70, 8], [50, 7], [35, 6], [25, 5], [15, 4], [8, 3], [3, 2]] },
  // An employee-review sub-rating out of 5. Real employers sit between about
  // 2.5 and 4.5, so the bands are spread across that range rather than
  // doubling the number (which would score nearly everyone 6–8).
  rating5: { atLeast: [[4.6, 10], [4.3, 9], [4.0, 8], [3.7, 7], [3.4, 6], [3.1, 5], [2.8, 4], [2.5, 3], [2.0, 2]] }
});

/**
 * "Up to" rows applied to one figure: the score of the first limit the value
 * does not exceed, 1 past the last row. null in, null out: no figure, no
 * score — and no usable rows, no score either.
 */
export function bandIn(rows, value) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Array.isArray(rows) || !rows.length) return null;
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[0] !== "number" || typeof row[1] !== "number") return null;
    if (value <= row[0]) return row[1];
  }
  return 1;
}

/** One band table applied to one figure. null in, null out: no figure, no score. */
export function bandOf(table, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const t = BANDS[table];
  if (t.upTo) return bandIn(t.upTo, value);
  for (const [floor, score] of t.atLeast) if (value >= floor) return score;
  return 1;
}

const known = xs => xs.filter(x => x != null);
const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

/** A step per Niche grade: A+ is 10, C- is 2, any D or F is 1. */
export const scoreNicheGrade = grade => (NICHE_GRADES.includes(grade) ? Math.max(1, 10 - NICHE_GRADES.indexOf(grade)) : null);

/**
 * The housing bands for a bedroom count: the 3-bedroom tables with every
 * limit scaled by HOUSING_RATIO (a 4-bedroom home is expected to cost 1.25
 * times a 3-bedroom one), rounded to whole dollars. Three bedrooms, the
 * default setup's size, is the tables as they are.
 * @returns {{buy: number[][], rent: number[][]}}
 */
export function housingBands(bedrooms = 3) {
  const ratio = HOUSING_RATIO[bedrooms] ?? 1;
  const scale = rows => rows.map(([limit, score]) => [Math.round(limit * ratio), score]);
  return { buy: scale(BANDS.buy3br.upTo), rent: scale(BANDS.rent3br.upTo) };
}

/**
 * Affordability: the cost-of-living band, averaged with the housing band
 * when a housing figure is known (buying and renting averaged when both are).
 * Without the index there is no score — it is the measurement the factor is
 * defined by (the app's factor glossary).
 * @param {{colIndex?: number, buy?: number, rent?: number, bedrooms?: number}} a
 *        bedrooms — what the buy and rent figures are for (1–5, 5 meaning five
 *        or more); the 3-bedroom tables when not given
 */
export function scoreAffordability({ colIndex = null, buy = null, rent = null, bedrooms = 3 } = {}) {
  const col = bandOf("colIndex", colIndex);
  if (col == null) return null;
  const bands = housingBands(bedrooms);
  const housing = known([bandIn(bands.buy, buy), bandIn(bands.rent, rent)]);
  return Math.round(housing.length ? (col + mean(housing)) / 2 : col);
}

/**
 * A place of the user's own: the band of its distance (its drive time, through
 * the one minutes table, when the distance is not known), averaged with the
 * band of the second place's distance when the factor has one and it is known.
 * Rounded, as every location score is. No distance and no drive time, no score.
 * @param {{miles?: number, minutes?: number, alsoMiles?: number}} figures
 * @param {{bands: number[][], also?: {bands: number[][]}|null}} place  as factorsOf() gives it
 */
export function scorePlace({ miles: mi = null, minutes = null, alsoMiles = null } = {}, place = {}) {
  const near = bandIn(place?.bands, mi) ?? bandOf("placeMinutes", minutes);
  if (near == null) return null;
  const second = place?.also ? bandIn(place.also.bands, alsoMiles) : null;
  return Math.round(mean(known([near, second])));
}

/** Schools: the district's Niche grade and its GreatSchools rating (already out of 10), averaged when both are known. */
export function scoreSchools({ nicheGrade = "", greatSchools = null } = {}) {
  const gs = typeof greatSchools === "number" && Number.isFinite(greatSchools) ? Math.min(10, Math.max(1, Math.round(greatSchools))) : null;
  const parts = known([scoreNicheGrade(nicheGrade), gs]);
  return parts.length ? Math.round(mean(parts)) : null;
}

/** Airport: the drive (minutes if known, else miles), averaged with the nonstop count when that is known. */
export function scoreAirport({ miles: mi = null, minutes = null, nonstops = null } = {}) {
  const drive = bandOf("airportMinutes", minutes) ?? bandOf("airportMiles", mi);
  if (drive == null) return null;
  return Math.round(mean(known([drive, bandOf("nonstops", nonstops)])));
}

/** An employee-review sub-rating out of 5 → 1–10. */
export const scoreRating = rating => (within(rating, 1, 5) == null ? null : bandOf("rating5", rating));

// ---------- what came back from the research, cleaned ----------
// The runtime checks a model's answer against the schema. This is the second
// lock: figures outside any plausible range become "unknown", addresses that
// are not web addresses become "no source", and text is cut to what a field
// can hold — so nothing from a page reaches a job except as a checked value.

const noCulture = () => ({
  found: false, employer: "",
  workLife: { rating: null, reviews: null, source: "", url: "" },
  careerOpportunities: { rating: null, reviews: null, source: "", url: "" },
  ...Object.fromEntries(CULTURE_FACTORS.map(f => [f, { score: null, evidence: "", url: "" }]))
});

function cleanCulture(data) {
  if (!isObj(data) || data.found === false) return noCulture();
  const rated = r => ({ rating: within(r?.rating, 1, 5), reviews: within(r?.reviews, 0, 1e7), source: text(r?.source, 24), url: webUrl(r?.url) });
  const judged = j => ({ score: within(j?.score, 1, 10) == null ? null : Math.round(j.score), evidence: text(j?.evidence, 320), url: webUrl(j?.url) });
  return {
    found: true, employer: text(data.employer, 80),
    workLife: rated(data.workLife), careerOpportunities: rated(data.careerOpportunities),
    ...Object.fromEntries(CULTURE_FACTORS.map(f => [f, judged(data[f])]))
  };
}

// The bedroom counts a housing figure may be said to cover ("5" is five or more).
const BEDROOMS = ["1", "2", "3", "4", "5", "all", "other"];
// A key of the model's answer, only when the answer itself has it: a place's
// key is a name the user chose, and must never read anything an object inherits.
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);

/**
 * A city's answer, checked. Every block is cleaned whether or not it was
 * asked for (a block that was not is simply empty), and a place is read under
 * the keys of the places this setup has.
 */
function cleanMetro(data, plan = planOf(null)) {
  const d = isObj(data) && data.found !== false ? data : {};
  const cited = o => ({ source: text(o?.source, 24), url: webUrl(o?.url), asOf: monthOf(o?.asOf) });
  const pick = (v, allowed) => (allowed.includes(v) ? v : "");
  const iata = text(d.airport?.iata, 3).toUpperCase();
  // A place's distance is kept as far as its bands may reach (the setup's own
  // limit): a "day trip" place 550 miles away is scored by the user's bands,
  // not dropped and then judged on a table of drive minutes.
  const place = o => ({
    name: text(own(o, "name"), 40), miles: positive(own(o, "miles"), LIMITS.bandMilesMax), minutes: positive(own(o, "minutes"), 600), url: webUrl(own(o, "url")),
    also: { name: text(own(own(o, "also"), "name"), 50), miles: positive(own(own(o, "also"), "miles"), LIMITS.bandMilesMax) }
  });
  return {
    found: isObj(data) && data.found !== false,
    col: { index: within(d.col?.index, 30, 399), baselineIndex: within(d.col?.baselineIndex, 30, 399), ...cited(d.col) },
    rent: {
      amount: within(d.rent?.amount, 300, 30000), bedrooms: pick(d.rent?.bedrooms, BEDROOMS),
      statistic: pick(d.rent?.statistic, ["median", "average"]), area: text(d.rent?.area, 28), ...cited(d.rent)
    },
    buy: {
      amount: within(d.buy?.amount, 50000, 20000000), bedrooms: pick(d.buy?.bedrooms, BEDROOMS),
      kind: pick(d.buy?.kind, ["sale", "listing"]), listings: within(d.buy?.listings, 0, 1e6), ...cited(d.buy)
    },
    places: Object.fromEntries(plan.places.map(p => [p.key, place(own(d.places, p.key))])),
    schools: {
      district: text(d.schools?.district, 44), nicheGrade: pick(d.schools?.nicheGrade, NICHE_GRADES),
      greatSchools: within(d.schools?.greatSchools, 1, 10), otherOptions: text(d.schools?.otherOptions, 200), url: webUrl(d.schools?.url)
    },
    airport: {
      iata: /^[A-Z]{3}$/.test(iata) ? iata : "", name: text(d.airport?.name, 60), miles: positive(d.airport?.miles, 500),
      minutes: positive(d.airport?.minutes, 600), nonstops: positive(d.airport?.nonstops, 600), hub: text(d.airport?.hub, 28), url: webUrl(d.airport?.url)
    }
  };
}

// ---------- figures → scores, notes and sources ----------

// Which review sub-rating settles which factor, when the employer has one.
const RATED = { wlb: ["workLife", "work-life balance"], mobility: ["careerOpportunities", "career opportunities"] };
const MIN_EVIDENCE = 15;   // characters: shorter than this is a label, not a fact

function cultureFinding(factor, facts) {
  const [key, what] = RATED[factor] || [];
  const r = key ? facts[key] : null;
  const score = r && r.url && (r.reviews == null || r.reviews >= MIN_REVIEWS) ? scoreRating(r.rating) : null;
  if (score != null) {
    const site = r.source || hostOf(r.url);
    return {
      score, src: r.url, name: `${site} — ${what}`,
      note: `${site} reviewers rate ${what} here ${r.rating.toFixed(1)} out of 5${r.reviews ? ` (${r.reviews.toLocaleString("en-US")} reviews)` : ""}, which is ${score}/10 on Job Hound's fixed scale.`
    };
  }
  // No usable rating: the model's own reading stands only with the fact it
  // rests on AND the page that fact is on.
  const j = facts[factor];
  if (!j || j.score == null || j.evidence.length < MIN_EVIDENCE || !j.url) return null;
  return {
    score: j.score, src: j.url, name: `${hostOf(j.url)} — ${FACTOR_LABELS[factor]}`,
    note: `${j.evidence.replace(/[.\s]+$/, "")}. Scored ${j.score}/10 on that evidence.`
  };
}

/**
 * An employer's researched facts as scores with their reasons. The facts are
 * checked again here (the same checks as fresh research), so a kept entry
 * this code did not write cannot carry a figure past them.
 * @param {object} raw
 * @param {{company?: string}} [about]  the employer, as the role names it: each
 *        page is cited "<site> — <factor>, <Company>", so research for one
 *        employer can be told from another's once the role's company changes
 *        (cultureStale), the way a city's pages end ", <City, ST>"
 * @returns {{scores: object, why: object, sources: object}}  each keyed by factor; a factor with no evidence is absent
 */
export function describeCulture(raw, { company = "" } = {}) {
  const out = { scores: {}, why: {}, sources: {} };
  if (!isObj(raw)) return out;
  const facts = cleanCulture(raw);
  const whose = text(company, 80);
  for (const f of CULTURE_FACTORS) {
    const got = cultureFinding(f, facts);
    if (!got) continue;
    out.scores[f] = got.score;
    out.why[f] = { note: got.note, src: got.src };
    out.sources[f] = [{ name: whose ? `${got.name}, ${whose}` : got.name, url: got.src }];
  }
  return out;
}

// Every label a culture page is cited under (describeCulture): a review
// site's sub-rating, or the factor the page was evidence for.
const CULTURE_LABELS = [...new Set([...Object.values(RATED).map(r => r[1]), ...CULTURE_FACTORS.map(f => FACTOR_LABELS[f])])];

/**
 * The employer a role's culture scores were researched for, as it was named
 * then — or "" when no culture page on it names one (nothing researched, or
 * research from before pages named their employer).
 */
function researchedFor(job) {
  const sources = Array.isArray(job?.sources) ? job.sources : [];
  for (const f of CULTURE_FACTORS) {
    const src = text(job.why?.[f]?.src, 600);
    if (!src) continue;
    const name = sources.find(s => s?.url === src && typeof s.name === "string")?.name || "";
    for (const label of CULTURE_LABELS) {
      const at = name.indexOf(` — ${label}, `);
      if (at >= 0) return name.slice(at + label.length + 5).trim();
    }
  }
  return "";
}

// The employer a role's culture research is for, when its company now names
// another one. An emptied company name may still be the same employer, so
// it moves nothing (as a location line naming no city moves nothing).
function cultureMovedFrom(job) {
  const was = researchedFor(job);
  if (!was) return "";
  const now = companyKey(job.company);
  return now && now !== companyKey(was) ? was : "";
}

/**
 * Is a tracked role's culture research for another employer than the one it
 * now names (its company was edited in the app)? A search calls enrichJob()
 * on the roles this returns true for, which clears the old employer's scores
 * and looks the new one up.
 * @param {object} job
 */
export function cultureStale(job) {
  return isObj(job) && !!cultureMovedFrom(job);
}

// → the job without the culture research for an employer it no longer names
// (the same object when it has none). The user's own scores stay, and the
// clearing goes on the record.
function cultureLeftBehind(job, env) {
  const was = cultureMovedFrom(job);
  if (!was) return job;
  const scores = { ...(isObj(job.scores) ? job.scores : {}) };
  const why = { ...(isObj(job.why) ? job.why : {}) };
  const gone = [];
  for (const f of CULTURE_FACTORS) {
    if (handSet(scores[f], why[f])) continue;
    if (f in scores || f in why) gone.push(f);
    delete scores[f];
    delete why[f];
  }
  const sources = Array.isArray(job.sources)
    ? job.sources.filter(s => !(typeof s?.name === "string" && CULTURE_LABELS.some(l => s.name.endsWith(` — ${l}, ${was}`))))
    : job.sources;
  if (!gone.length && sources === job.sources) return job;
  return {
    ...job, scores, why, sources,
    dataHistory: [...(Array.isArray(job.dataHistory) ? job.dataHistory : []), {
      date: utcDay(env.ctx.now), field: "scores", from: gone.map(f => FACTOR_LABELS[f]).join(", "), to: "",
      reason: `The role's employer is now ${quoted(job.company, 60)}, not ${quoted(was, 60)}, so the culture research for ${text(was, 60)} was cleared`
    }].slice(-40)
  };
}

// Which Gate G strings belong to which factor (planOf fieldsOf). Schools,
// airport and place scores are only ever written together with their own
// string: "no figure, no write" (Gate G). Affordability is the one exception:
// its score rests on the cost-of-living index against the U.S. average, which
// can be known and sourced while the comparison the `col` string must also
// carry (against the city the user lives in) cannot — that comparison is for
// the reader, not the score.

// The real gate decides whether a string is fit to write, not a copy of its
// rules kept here: whatever validate-jobs.mjs would refuse is never produced.
// It is asked with the same setup and home city the research was done for,
// so it checks exactly what was asked for.
// → "clean" (nothing to say), "warn" (loose wording, over 80 characters) or
// "error" (refused).
const gateGVerdict = (field, value, gate) => {
  if (!value) return "error";
  const found = checkJob({ loc_: { [field]: value } }, gate).filter(f => f.gate === "G");
  return found.some(f => f.level === "error") ? "error" : found.length ? "warn" : "clean";
};

// The site a place may be read on: the one the user named, or any of its
// subdomains. "www." is the same site, on the page and in the setup (the
// setup's check now stores it without, but a row stored before may have it).
const bareHost = url => hostOf(url).toLowerCase().replace(/^www\./, "");
const onSite = (url, site) => {
  const want = String(site || "").toLowerCase().replace(/^www\./, "");
  const h = bareHost(url);
  return !want || h === want || h.endsWith(`.${want}`);
};

// "3BR", and "5+BR" for five, which means five or more; "3-bedroom" in a sentence.
const brOf = n => `${bedroomsLabel(n)}BR`;
const bedroomWords = n => (n >= 5 ? "5-or-more-bedroom" : `${n}-bedroom`);
// The bedroom count a stored housing string was written for ("3BR" → 3,
// "5+BR" → 5), or null when it names none.
const bedroomsIn = s => {
  const m = /\b([1-9])\+?\s*-?\s*(?:BR|bed|bedroom)/i.exec(text(s, 400));
  return m ? Math.min(5, Number(m[1])) : null;
};

/**
 * A city's researched facts as Gate G strings, location scores, and the
 * reason for each — for what the setup asks: the factors that are on, the
 * housing its tenure asks for at its bedroom count, and its places.
 * @param {object} raw     the research (the cache entry's `facts`); checked again here, like fresh research
 * @param {{metro: object, home?: object|null, month?: string, setup?: object}} about
 *        home — the city the user lives in (parseMetro of profile.based_in), or
 *        null: with none, the cost of living carries no comparison.
 *        month — when the research was done (YYYY-MM): the stamp a figure
 *        carries when its page does not date it, or dates it in a month that
 *        has not happened yet. Housing figures go stale in a quarter, so an
 *        undated one is still dated — by when it was read.
 *        setup — the user's setup row (read leniently; the defaults when not given)
 * @returns {{fields: object, scores: object, why: object, sources: object}}
 */
export function describeMetro(raw, { metro, home = null, month = "", setup } = {}) {
  const out = { fields: {}, scores: {}, why: {}, sources: {} };
  if (!isObj(raw) || !metro) return out;
  const plan = planOf(setup);
  const facts = cleanMetro(raw, plan);
  const on = new Set(plan.on);
  const gate = { setup: plan.setup, home };
  const where = metro.name;
  const read = monthOf(month);
  // A future month is a misread; it would also keep the figure from ever
  // looking old enough to refresh (locationStale).
  const stamp = o => monthLabel(o.asOf && (!read || o.asOf <= read) ? o.asOf : read);
  const site = o => o.source || hostOf(o.url);
  // The first form (fullest first) the gate has nothing to say about; failing
  // that, the first it only warns about — a hedge word that came in with a
  // page's own wording, or a string over the card's 80 characters. Never one
  // it refuses.
  const keep = (field, ...forms) => {
    const verdicts = forms.map(s => gateGVerdict(field, s, gate));
    const at = verdicts.indexOf("clean") >= 0 ? verdicts.indexOf("clean") : verdicts.indexOf("warn");
    if (at >= 0) out.fields[field] = forms[at];
    return at >= 0;
  };
  // A page's name ends ", <City, ST>": that ending is how a role's figures
  // are later matched to the city they were for (researchedIn), so a long
  // site and label are cut, never the city (names are kept to 120 characters).
  const cite = (factor, name, url) => {
    (out.sources[factor] ||= []).push({ name: `${text(name, Math.max(20, 118 - where.length))}, ${where}`, url });
  };
  const { col, rent, buy, schools, airport } = facts;
  const far = o => [o.miles != null ? `${miles(o.miles)} mi` : "", o.minutes != null ? `${Math.round(o.minutes)} min` : ""].filter(Boolean).join(" / ");

  if (on.has("affordability")) {
    // rent and buy: the figure for the user's bedroom count or nothing. An
    // all-homes value index is real, sourced and dated, and measures the
    // wrong thing — and research brings one back more often than not.
    const n = String(plan.bedrooms), br = brOf(plan.bedrooms), words = bedroomWords(plan.bedrooms);
    if (plan.housing.includes("rent") && rent.amount != null && rent.bedrooms === n && rent.url) {
      const tail = `${site(rent)} ${stamp(rent)}`;
      const head = `${br} ${rent.statistic === "average" ? "avg" : "median"} ${dollars(rent.amount)}/mo`;
      if (keep("rent", `${head} — ${rent.area ? `${rent.area}, ` : ""}${tail}`, `${head} — ${tail}`)) cite("affordability", `${site(rent)} — ${words} rent`, rent.url);
    }
    // A page with 0 matching listings still prints a median. It is not usable.
    if (plan.housing.includes("buy") && buy.amount != null && buy.bedrooms === n && buy.url && buy.listings !== 0) {
      const head = `${br} median ${buy.kind === "listing" ? "listing " : ""}${price(buy.amount)}`;
      const tail = `${site(buy)} ${stamp(buy)}`;
      if (keep("buy", `${head}${buy.listings ? ` (n=${buy.listings})` : ""} — ${tail}`, `${head} — ${tail}`)) cite("affordability", `${site(buy)} — ${words} home prices`, buy.url);
    }

    // col: the index, and — when the user lives somewhere the research can
    // compare with — the comparison with it: with a home city, a line without
    // it is a number with nothing to rank it against, and Gate G refuses it.
    // The score needs only the index.
    if (col.index != null && col.url) {
      const atHome = !!home && metro.key === home.key;
      const base = !home ? null : atHome ? col.index : col.baselineIndex;
      const pct = base ? Math.round((col.index / base - 1) * 100) : null;
      const versus = !home ? "" : atHome ? `the ${home.city} baseline` : pct == null ? "" : `${pct < 0 ? "-" : "+"}${Math.abs(pct)}% vs ${home.city} ${tidy(base)}`;
      if (!home) keep("col", `COL ${tidy(col.index)} (US=100) — ${site(col)} ${stamp(col)}`);
      else if (versus) keep("col", `COL ${tidy(col.index)} (US=100); ${versus} — ${site(col)} ${stamp(col)}`);
      // The index is known but its line could not be written: a stored line
      // that gives a DIFFERENT index is out of date, and would contradict the
      // score written beside it (withLocation clears it).
      if (!out.fields.col) out.stale = { col: tidy(col.index) };
      cite("affordability", `${site(col)} — cost of living`, col.url);
      const buyKnown = out.fields.buy ? buy.amount : null, rentKnown = out.fields.rent ? rent.amount : null;
      const score = scoreAffordability({ colIndex: col.index, buy: buyKnown, rent: rentKnown, bedrooms: plan.bedrooms });
      const bands = housingBands(plan.bedrooms);
      const housing = known([bandIn(bands.buy, buyKnown), bandIn(bands.rent, rentKnown)]);
      const compare = !home || atHome || pct == null ? "" : pct === 0 ? `, the same as ${home.city}'s`
        : `, ${Math.abs(pct)}% ${pct < 0 ? "below" : "above"} ${home.city}'s ${tidy(base)}`;
      const homes = known([buyKnown != null ? `${price(buyKnown)} to buy${buy.kind === "listing" ? " (asking price)" : ""}` : null,
        rentKnown != null ? `${dollars(rentKnown)} a month to rent` : null]);
      out.scores.affordability = score;
      out.why.affordability = {
        src: col.url,
        note: `Cost-of-living index ${tidy(col.index)} against a U.S. average of 100${compare} (${site(col)}). ` +
          (homes.length ? `A ${words} home is ${homes.join(", ")}. ` : `No ${words} housing figure was found, so this rests on the index alone. `) +
          `That is ${score}/10 on Job Hound's fixed scale (cost of living ${bandOf("colIndex", col.index)}/10` +
          `${housing.length ? `, housing ${tidy(mean(housing))}/10` : ""}).`
      };
    }
  }

  // The user's own places. Read on the site they named, when they named one
  // (a page anywhere else is not where they said the place is kept up to
  // date); otherwise on any public page, which the string then names.
  for (const p of plan.places) {
    const got = facts.places[p.key];
    if (!got?.name || !far(got) || !got.url || !onSite(got.url, p.site)) continue;
    const host = bareHost(got.url);
    const head = `${got.name}, ${far(got)}`;
    const also = p.also && got.also.miles != null ? `; ${p.also.label} ${miles(got.also.miles)} mi` : "";
    // A name that already carries " — " would read as if its tail were the site.
    const tail = / — /.test(head) ? "" : ` — ${host}`;
    if (!keep(p.key, `${head}${also}${tail}`, `${head}${also}`, head)) continue;
    const score = scorePlace({ miles: got.miles, minutes: got.minutes, alsoMiles: got.also.miles }, p);
    cite(p.key, `${host} — ${p.label}`, got.url);
    out.scores[p.key] = score;
    out.why[p.key] = {
      src: got.url,
      note: `${got.name} (${p.label}) is ${far(got)} from the centre of ${metro.city}. ` +
        (also ? `${got.also.name ? `${got.also.name} (${p.also.label})` : `The nearest ${p.also.label}`} is ${miles(got.also.miles)} miles away. ` : "") +
        `That is ${score}/10 on Job Hound's fixed scale.`
    };
  }

  if (on.has("schools") && schools.district && schools.url && (schools.nicheGrade || schools.greatSchools != null)) {
    const gs = schools.greatSchools != null ? `GreatSchools ${tidy(schools.greatSchools)}/10` : "";
    const rating = [schools.nicheGrade ? `Niche ${schools.nicheGrade}` : "", gs].filter(Boolean).join(" / ");
    // A letter grade alone has no digit in it, and the gate reads a location
    // string with no digit as prose. The month it was read makes it a dated
    // measurement, which is what it is.
    if (keep("schools", `${schools.district} — ${rating}${gs ? "" : ` (${monthLabel(month)})`}`)) {
      const score = scoreSchools(schools);
      cite("schools", "School district rating", schools.url);
      out.scores.schools = score;
      out.why.schools = {
        src: schools.url,
        note: `${schools.district} is rated ${[schools.nicheGrade ? `${schools.nicheGrade} by Niche` : "", schools.greatSchools != null ? `${tidy(schools.greatSchools)} out of 10 by GreatSchools` : ""].filter(Boolean).join(" and ")}. ` +
          (schools.otherOptions ? `${schools.otherOptions.replace(/[.\s]+$/, "")}. ` : "") + `That is ${score}/10 on Job Hound's fixed scale.`
      };
    }
  }

  if (on.has("airport") && airport.iata && far(airport) && airport.url) {
    const head = `${airport.iata} ${far(airport)}`;
    const flights = airport.nonstops != null ? `; ~${airport.nonstops} nonstop destinations` : "";
    const hub = airport.hub ? `; ${airport.hub}` : "";
    if (keep("airport", `${head}${flights}${hub}`, `${head}${flights}`, head)) {
      const score = scoreAirport(airport);
      cite("airport", `${airport.iata} airport`, airport.url);
      out.scores.airport = score;
      out.why.airport = {
        src: airport.url,
        note: `${airport.name || airport.iata} (${airport.iata}) is ${far(airport)} from the centre of ${metro.city}` +
          (airport.nonstops != null ? `, with about ${airport.nonstops} nonstop destinations` : "") +
          (airport.hub ? ` (${airport.hub})` : "") + `. That is ${score}/10 on Job Hound's fixed scale.`
      };
    }
  }
  return out;
}

// ---------- the research itself: one model call, then kept ----------

async function ask({ ctx, task }, { step, system, prompt, schema, webSearch }) {
  const r = await ctx.llm.structured({
    stage: "discover", step, system, prompt, schema, webSearch,
    signal: task?.signal, override: task?.options?.model
  });
  if (task && Number.isFinite(r?.costUsd)) task.costUsd = (Number(task.costUsd) || 0) + r.costUsd;
  if (!isObj(r?.data)) throw new Error("the research came back empty");
  return r.data;
}

// Research under way, per store: two roles at one employer found in the same
// search share ONE lookup rather than racing to two answers that could
// disagree. Nothing is read or started when this module loads.
const underWay = new WeakMap();

/**
 * The kept research for `key`, or fresh research when there is none, it is
 * too old, or `force` says the user disputes it.
 * `asks` tells apart lookups that share a cache row but not a question (one
 * city against two home cities); they never share a flight.
 */
async function remembered(env, table, key, { ttlDays, usable, matches = () => true, force = false, asks = "" }, research) {
  const { store } = env.ctx;
  if (!force) {
    const hit = store.getCache(table, key);
    const kept = hit?.payload;
    if (isObj(kept) && kept.v === CACHE_VERSION && isObj(kept.facts) && matches(kept)) {
      const age = toMs(env.ctx.now) - Date.parse(hit.researched_at);
      if (Number.isFinite(age) && age < (usable(kept) ? ttlDays : EMPTY_TTL_DAYS) * DAY) return kept;
    }
  }
  let mine = underWay.get(store);
  if (!mine) underWay.set(store, mine = new Map());
  const id = `${table}:${key}|${asks}`;
  const joined = mine.get(id);
  if (joined) {
    try { return await joined.answer; }
    catch (err) {
      // That lookup was stopped because ITS task was cancelled. This task was
      // not: it does its own (below) rather than fail on someone else's stop.
      if (!joined.signal?.aborted || stopped(env.task)) throw err;
    }
  }
  if (mine.has(id)) return mine.get(id).answer;     // another caller got there first
  const answer = (async () => {
    const payload = await research();
    store.putCache(table, key, payload);
    return payload;
  })();
  const flight = { answer, signal: env.task?.signal };
  mine.set(id, flight);
  const done = () => { if (mine.get(id) === flight) mine.delete(id); };
  answer.then(done, done);
  return answer;
}

function cultureFor(job, env, { force = false } = {}) {
  const company = text(job.company, 120);
  return remembered(env, "companies", companyKey(company), {
    ttlDays: COMPANY_TTL_DAYS, force,
    usable: kept => Object.keys(describeCulture(kept.facts).scores).length > 0
  }, async () => ({
    v: CACHE_VERSION, company,
    facts: cleanCulture(await ask(env, { step: "company",
      system: CULTURE_SYSTEM, schema: CULTURE_SCHEMA, webSearch: true,
      prompt: buildCulturePrompt({ company, link: webUrl(job.link) })
    }))
  }));
}

// What one city lookup is asked for (enrich-prompts.mjs), from the plan and
// the home city it is compared with. The user's words for a place go in as
// they are; the prompt quotes and caps them.
const briefOf = (plan, home) => {
  const on = new Set(plan.on);
  return {
    bedrooms: plan.bedrooms,
    col: on.has("affordability"), rent: plan.housing.includes("rent"), buy: plan.housing.includes("buy"),
    schools: on.has("schools"), airport: on.has("airport"), home: on.has("affordability") && !!home,
    places: plan.places.map(p => ({
      key: p.key, label: p.label, look_for: p.look_for, site: p.site,
      also: p.also ? { label: p.also.label, look_for: p.also.look_for } : null
    }))
  };
};

function metroFor(metro, env, { force = false } = {}) {
  const { plan } = env;
  // The home city matters only to the cost-of-living comparison: with
  // affordability off, research is the same wherever the user lives.
  const home = plan.on.includes("affordability") ? env.home : null;
  const brief = briefOf(plan, home);
  return remembered(env, "metros", metro.key, {
    ttlDays: METRO_TTL_DAYS, force, asks: `${plan.basis}|${home?.key || ""}`,
    // A city researched for another setup, or compared with a different home
    // city, answered a different question. Rows kept before setups existed
    // carry no basis, and are researched again when next needed. Home cities
    // are compared as places, so "san jose, ca" is San José.
    matches: kept => kept.basis === plan.basis && (parseMetro(kept.baseline)?.key || "") === (home?.key || ""),
    usable: kept => Object.keys(describeMetro(kept.facts, { metro, home, month: kept.month, setup: plan.setup }).fields).length > 0
  }, async () => ({
    v: CACHE_VERSION, metro: metro.name, baseline: home?.name || "", basis: plan.basis, month: utcDay(env.ctx.now).slice(0, 7),
    facts: cleanMetro(await ask(env, { step: "place",
      system: metroSystem(brief), schema: metroSchema(brief), webSearch: true,
      prompt: buildMetroPrompt({ metro: metro.name, baseline: home?.name || "", places: brief.places })
    }), plan)
  }));
}

// ---------- putting it on the job ----------

const sameWhy = (a, b) => text(a?.note, 2000) === b.note && text(a?.src, 600) === b.src;

// Gate C (validate-jobs.mjs) takes the first source NAMED like a posting to
// be the posting a "posted" salary came from. A review site or a city page
// that a model called "Indeed job postings" must never become that, so the
// pages this file adds are never named so.
const sourceName = name => text(name, 120).replace(/posting/gi, "listing");

function addSources(existing, extra) {
  const list = Array.isArray(existing) ? existing : [];
  const have = new Set(list.map(s => s?.url));
  const fresh = [];
  for (const s of extra) if (s?.url && !have.has(s.url)) { have.add(s.url); fresh.push({ ...s, name: sourceName(s.name) }); }
  return fresh.length ? [...list, ...fresh] : existing;
}

/**
 * → a new job with the employer's scores, or the SAME object when nothing
 * changed. Only the factors that are on: one the user switched off is not
 * written (what is already there stays as it is).
 */
function withCulture(job, found, plan) {
  const scores = { ...(isObj(job.scores) ? job.scores : {}) };
  const why = { ...(isObj(job.why) ? job.why : {}) };
  const used = [];
  let touched = false;
  for (const f of plan.culture) {
    if (found.scores[f] == null || handSet(scores[f], why[f])) continue;
    used.push(...found.sources[f]);
    if (Number(scores[f]) === found.scores[f] && sameWhy(why[f], found.why[f])) continue;
    scores[f] = found.scores[f];
    why[f] = found.why[f];
    touched = true;
  }
  const sources = addSources(job.sources, used);
  return touched || sources !== job.sources ? { ...job, scores, why, sources } : job;
}

/**
 * → a new job with the city's strings and scores, or the SAME object when
 * nothing changed. A factor the user scored by hand is left alone entirely,
 * strings included. `reset` first clears what an earlier lookup wrote: the
 * role turned out to be somewhere else (`left`, the place it is not in), and
 * figures for the wrong city are the defect, not a value worth keeping — nor
 * are the pages they came from.
 *
 * What is written is what the setup asks for (`plan`): the factors that are
 * on. A reset clears every researched location factor the setup knows, on or
 * off, and any other location score whose page is the old city's (a place
 * the user has since removed from their setup, or one from before setups).
 */
function withLocation(job, found, { metro, today, reset = false, reason = "", left = null, plan } = {}) {
  const before = isObj(job.loc_) ? job.loc_ : {};
  const loc_ = { ...before, ls: { ...(isObj(before.ls) ? before.ls : {}) } };
  const why = { ...(isObj(job.why) ? job.why : {}) };
  const used = [];
  const moved = [];      // each string that changed: { k, from, to }
  let touched = false;
  let kept = job.sources;
  const leftPages = new Set();
  if (reset && left && Array.isArray(job.sources)) {
    // Every page a city lookup cites is named "…, <City, ST>" (describeMetro).
    const fromThere = s => typeof s?.name === "string" && s.name.endsWith(`, ${left.name}`);
    for (const s of job.sources) if (fromThere(s) && typeof s.url === "string") leftPages.add(s.url);
    const elsewhere = job.sources.filter(s => !fromThere(s));
    if (elsewhere.length !== job.sources.length) { kept = elsewhere; touched = true; }
  }
  const keys = !reset ? plan.on : [...new Set([
    ...plan.every,
    ...Object.keys(loc_.ls).filter(k => leftPages.has(text(why[k]?.src, 600)))
  ])];
  for (const f of keys) {
    if (handSet(loc_.ls[f], why[f])) continue;
    if (reset) {
      if (f in loc_.ls || f in why) touched = true;
      delete loc_.ls[f];
      delete why[f];
      for (const k of stringsOf(f)) if (text(loc_[k], 400)) { moved.push({ k, from: text(loc_[k], 400), to: "" }); loc_[k] = ""; }
    }
    for (const k of plan.fieldsOf[f] || []) {
      const next = found.fields[k];
      const old = text(loc_[k], 400);
      const index = found.stale?.[k];
      if (!next && index && old && !new RegExp(`\\bCOL ${index.replace(".", "\\.")}(?![\\d.])`).test(old)) {
        moved.push({ k, from: old, to: "" });
        loc_[k] = "";
        continue;
      }
      // A housing figure for another bedroom count than the user now wants
      // answers a question they no longer ask; with no figure for theirs
      // found, it goes rather than standing in for one.
      if (!next && old && (k === "rent" || k === "buy") && bedroomsIn(old) != null && bedroomsIn(old) !== plan.bedrooms) {
        moved.push({ k, from: old, to: "" });
        loc_[k] = "";
        continue;
      }
      if (!next || next === loc_[k]) continue;
      const last = moved.find(m => m.k === k);
      if (last) last.to = next; else moved.push({ k, from: text(loc_[k], 400), to: next });
      loc_[k] = next;
    }
    if (found.scores[f] == null) continue;
    used.push(...(found.sources[f] || []));
    if (Number(loc_.ls[f]) === found.scores[f] && sameWhy(why[f], found.why[f])) continue;
    loc_.ls[f] = found.scores[f];
    why[f] = found.why[f];
    touched = true;
  }
  const sources = addSources(kept, used);
  if (!touched && !moved.some(m => m.from !== m.to) && sources === job.sources) return job;
  const next = { ...job, loc_, why, sources };
  // On the record whenever a figure that was there is replaced, so the user
  // can see what changed and why, or when the caller has a reason of its own.
  const replaced = moved.filter(m => m.from && m.from !== m.to);
  const told = replaced[0] || (reason ? moved[0] : null);
  if (told) {
    const sites = [...new Set(used.map(s => hostOf(s.url)).filter(Boolean))].slice(0, 4).join(", ");
    next.dataHistory = [...(Array.isArray(job.dataHistory) ? job.dataHistory : []), {
      date: today, field: "loc_", from: told.from, to: told.to,
      reason: `${reason || "Location figures re-read"}${metro ? ` for ${metro.name}` : ""}${sites ? ` — source: ${sites}` : ""}`
    }].slice(-40);
  }
  return next;
}

async function addCulture(job, env, opts) {
  if (!companyKey(job.company)) return job;
  // Every factor the user kept on is their own score, or they switched them
  // all off: nothing could be written, so nothing is looked up.
  if (env.plan.culture.every(f => handSet(job.scores?.[f], job.why?.[f]))) return job;
  const kept = await cultureFor(job, env, opts);
  const found = describeCulture(kept.facts, { company: job.company });
  if (!env.plan.culture.some(f => found.scores[f] != null)) {
    say(env.task, `Found no public information on what ${text(job.company, 80)} is like to work for, so its culture factors are left out of its match score.`);
  }
  return withCulture(job, found, env.plan);
}

/**
 * The U.S. city a role's location figures were looked up for, or null. Every
 * page a city lookup cites is named "\u2026, <City, ST>" (describeMetro), and each
 * factor's reason links one of them \u2014 the job carries no other record of it
 * (normalizeJob keeps only note and src). Figures from before this file name
 * no place, and give null. Every location score on the role is read, not only
 * the factors the setup has on: a factor switched off still holds the city
 * its figures were for.
 */
function researchedIn(job) {
  const sources = Array.isArray(job.sources) ? job.sources : [];
  const ls = isObj(job.loc_?.ls) ? job.loc_.ls : {};
  for (const f of new Set([...LOCATION_FACTORS, ...Object.keys(ls)])) {
    const src = text(job.why?.[f]?.src, 600);
    if (!src) continue;
    const named = sources.find(s => s?.url === src && typeof s.name === "string");
    const m = named && /,\s*([^,]+),\s*([A-Z]{2})$/.exec(named.name);
    const place = m && parseMetro(`${m[1]}, ${m[2]}`);
    if (place) return place;
  }
  return null;
}

// The place a role's figures are for, when its location now says it is
// somewhere else: another U.S. city, or remote. The user edits `loc` in the
// app and nothing else; the old city's figures would then be scored as the
// new city's. A line that names no recognisable city ("Polaris Business
// Park") may still be the same place, so it moves nothing.
function movedFrom(job) {
  const was = researchedIn(job);
  if (!was) return null;
  if (isRemote(job)) return was;
  const now = parseMetro(job.loc);
  return now && now.key !== was.key ? was : null;
}

// \u2192 the job without the figures for a place it is no longer in (the same
// object when it has none). The user's own scores stay.
function leftBehind(job, env) {
  const was = movedFrom(job);
  if (!was) return job;
  return withLocation(job, { fields: {}, scores: {}, why: {}, sources: {} }, {
    today: utcDay(env.ctx.now), reset: true, left: was, plan: env.plan,
    reason: `The role's location is now ${quoted(job.loc, 60)}, not ${quoted(was.name, 60)}, so the figures for ${was.name} were cleared`
  });
}

// \u2192 { job, found, metro }. `found` is null when no lookup was made: a remote
// role, a place that is not a U.S. city, no researched location factor on in
// the setup, or scores that are all the user's own.
async function locate(job, env, opts = {}) {
  const { plan } = env;
  if (plan.on.every(f => handSet(job.loc_?.ls?.[f], job.why?.[f]))) return { job, found: null, metro: null };
  job = leftBehind(job, env);
  const none = { job, found: null, metro: null };
  if (isRemote(job)) return none;
  const metro = parseMetro(job.loc);
  if (!metro) {
    const loc = text(job.loc, 60);
    if (loc && !/^[\u2014-]+$/.test(loc)) say(env.task, `Couldn't tell which U.S. city "${loc}" is, so ${text(job.company, 80) || "this role"} has no location scores.`);
    return none;
  }
  const kept = await metroFor(metro, env, opts);
  const found = describeMetro(kept.facts, { metro, home: env.home, month: kept.month, setup: plan.setup });
  const any = Object.keys(found.fields).length > 0 || Object.keys(found.scores).length > 0;
  if (!any) {
    say(env.task, `Found no sourced figures for ${metro.name}, so its location factors are left out of the match score.`);
  }
  const today = utcDay(env.ctx.now);
  const placed = withLocation(job, found, { metro, today, reason: opts.reason, plan });
  return { job: withRecord(placed, { plan, month: any ? monthOf(kept.month) || today.slice(0, 7) : "", today }), found, metro };
}

// What a role's location research was made for, kept on the role:
//   locResearch: { mark, month, tried }
//     mark   the setup's mark (markOf) the figures were researched and scored for
//     month  when the city research behind them was done (YYYY-MM)
//     tried  the day a search last looked the city up for this role (YYYY-MM-DD)
// locationStale reads mark and month, so a setup that asks something new, or
// research that has aged, is due even when no string carries a stamp; the
// search takes the roles tried longest ago first, so roles that are due on
// every run take turns. A lookup that found nothing keeps the mark and month
// it had (none: the role stays due), and stamps only `tried`.
function withRecord(job, { plan, month, today }) {
  const was = isObj(job.locResearch) ? job.locResearch : {};
  const keep = recordOf(job);
  const next = month
    ? { mark: plan.mark, month, tried: today }
    : { ...(keep ? { mark: keep.mark, month: keep.month } : {}), tried: today };
  const same = Object.keys(next).length === Object.keys(was).length && Object.entries(next).every(([k, v]) => was[k] === v);
  return same ? job : { ...job, locResearch: next };
}

// A role's record when it is a whole one (a mark and a month), else null:
// research from before roles kept one, or a lookup that never found anything.
function recordOf(job) {
  const r = isObj(job?.locResearch) ? job.locResearch : null;
  return r && typeof r.mark === "string" && /^[0-9a-f]{12}$/.test(r.mark) && monthOf(r.month) ? r : null;
}

const addLocation = async (job, env, opts) => (await locate(job, env, opts)).job;

const MONTH_AT = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// The period a Gate G string is stamped with, as [first instant, first instant after it].
function stampedPeriod(value) {
  const s = text(value, 400);
  const span = (year, month, months) => [Date.UTC(year, month, 1), Date.UTC(year, month + months, 1)];
  let m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(20\d\d)\b/i.exec(s);
  if (m) return span(Number(m[2]), MONTH_AT[m[1].toLowerCase()], 1);
  m = /\b(20\d\d)-(0[1-9]|1[0-2])\b/.exec(s);
  if (m) return span(Number(m[1]), Number(m[2]) - 1, 1);
  m = /\bQ([1-4])\s*(20\d\d)\b/i.exec(s);
  if (m) return span(Number(m[2]), (Number(m[1]) - 1) * 3, 3);
  return null;
}

/**
 * The month a Gate G string is stamped with — "Jun 2026", "June 2026",
 * "2026-06" or "Q2 2026", the forms validate-jobs.mjs accepts — as the instant
 * that month (or quarter) began. null when it carries no stamp.
 */
export const stampedMonth = value => stampedPeriod(value)?.[0] ?? null;

/**
 * Are a tracked role's location figures due a refresh?
 * With no researched location factor on in the setup, never. Otherwise:
 *   * figures read for another city than the one the role now names (its
 *     location was edited) are due, remote or not;
 *   * with every factor that is on scored by the user, never (research would
 *     write nothing); remote roles and places that are not a U.S. city, never;
 *   * while affordability is on and not scored by hand, the month stamped
 *     into the strings the setup asks for (`col`, and `rent`/`buy` by tenure)
 *     is read — Gate G puts it there so that their age needs no lookup — and
 *     they are due when one is missing, carries no stamp, or is older than
 *     the metro research is kept (180 days); a figure for June is current
 *     until June ends, so its age counts from then. A housing string for
 *     another bedroom count than the setup's is due too;
 *   * a role with nothing at all for the factors that are on (one added by
 *     link, say) is due;
 *   * a role that records what its research was for (withRecord) is due when
 *     the setup's mark is another (a factor switched on, a place added, a
 *     place's bands or reach changed) or when that research's month is more
 *     than 180 days gone, the same rule as a stamped string;
 *   * a role from before that record is due when a factor that is on has
 *     nothing for it (no string, no score), and, when no string of it carries
 *     a stamp to age by (affordability off or scored by hand), once, so that
 *     its research gets dated.
 * A search calls enrichJob() on the roles this returns true for; the metro
 * cache makes the second role in a city free, and a change that only scores
 * differently (bands, reach) costs no lookup at all.
 * @param {object} job
 * @param {{now?: Date|number|(() => Date), setup?: object}} [opts]  setup — the user's setup row
 */
export function locationStale(job, { now, setup } = {}) {
  if (!isObj(job)) return false;
  const plan = planOf(setup);
  if (!plan.on.length) return false;
  // Figures for a place the role is no longer in are due now, whatever their age.
  if (movedFrom(job)) return true;
  const loc_ = isObj(job.loc_) ? job.loc_ : {};
  const ls = isObj(loc_.ls) ? loc_.ls : {};
  const mine = f => handSet(ls[f], job.why?.[f]);
  if (plan.on.every(mine)) return false;
  if (isRemote(job) || !parseMetro(job.loc)) return false;
  const oldest = toMs(now) - METRO_TTL_DAYS * DAY;
  const dated = plan.on.includes("affordability") && !mine("affordability");
  if (dated) {
    if (plan.fieldsOf.affordability.some(k => { const period = stampedPeriod(loc_[k]); return !period || period[1] < oldest; })) return true;
    if (plan.housing.some(k => { const n = bedroomsIn(loc_[k]); return n != null && n !== plan.bedrooms; })) return true;
  }
  const has = f => mine(f) || (plan.fieldsOf[f] || []).some(k => text(loc_[k], 400)) || isScore(ls[f]);
  if (!plan.on.some(has)) return true;
  const rec = recordOf(job);
  if (rec) {
    if (rec.mark !== plan.mark) return true;
    const y = Number(rec.month.slice(0, 4)), m = Number(rec.month.slice(5));
    return Date.UTC(y, m, 1) < oldest;
  }
  return !plan.on.every(has) || !dated;
}

/**
 * Are a role's location figures for another place than the one it now names
 * (its location was edited in the app)? The search brings such roles up to
 * date before any other.
 */
export function locationMoved(job) {
  try { return isObj(job) && !!movedFrom(job); } catch { return false; }
}

// What a city lookup was for, in a sentence: "the cost of living, schools and travel".
const LOOKED_UP = { affordability: "the cost of living", schools: "schools", airport: "travel" };
const inWords = xs => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const lookedUp = plan => inWords(plan.on.map(f => LOOKED_UP[f] || plan.placeOf(f)?.label || f));

// What one call works from: the setup it was handed (or the stored one), read
// once, and the home city from the profile.
function envOf({ ctx, task, profile, setup }) {
  const raw = setupFor(ctx, setup);
  return { ctx, task, profile, plan: planOf(raw), home: homeOf(profile) };
}

/**
 * Add what is publicly known about the employer and the place to a role, for
 * what the user's setup asks: the culture scores that are on (job.scores) and
 * the location scores that are on (job.loc_.ls), each with its reason and
 * source in job.why, the Gate G location strings, and the pages used in
 * job.sources. No employer lookup when every culture factor is off, and no
 * city lookup when every researched location factor is.
 *
 * Never throws. The two halves are independent: a half that cannot be done
 * leaves its part of the job exactly as it was, and whatever failed is told in
 * ONE sentence on the task. If neither half can be done, the job comes back
 * unchanged (the same object). A cancelled task stops quietly.
 *
 * @param {object} job   in the app's shape (apps/web/js/state.js normalizeJob)
 * @param {{ctx: object, task?: object, profile?: object, setup?: object}} env
 *        profile — only `based_in` is read, as the city the cost of living is
 *        compared against (none, when it is not a U.S. city).
 *        setup — the user's setup row, read once per run by the caller; when
 *        not given, the stored one is read
 * @returns {Promise<object>}
 */
export async function enrichJob(job, { ctx, task, profile, setup } = {}) {
  if (!isObj(job)) return job;
  let env;
  try { env = envOf({ ctx, task, profile, setup }); } catch { return job; }
  let out = job;
  const missed = [];
  let reason = "";
  let cleared = false;
  try {
    // Before the lookup, so a lookup that fails still leaves no old
    // employer's scores standing in for the new one's.
    const left = cultureLeftBehind(out, env);
    cleared = left !== out;
    out = left;
    out = await addCulture(out, env);
  } catch (err) {
    missed.push({ what: `research ${text(job.company, 80) || "the employer"} as a place to work`, scores: "culture", cleared, now: "has no culture scores for its new employer yet" });
    reason ||= because(err);
  }
  if (stopped(task)) return out;
  cleared = false;
  try {
    // Before the lookup, so a lookup that fails still leaves no old city's
    // figures standing in for the new one's.
    const left = leftBehind(out, env);
    cleared = left !== out;
    out = left;
    out = await addLocation(out, env);
  } catch (err) {
    missed.push({ what: `look up ${lookedUp(env.plan) || "the location"} for ${text(job.loc, 60) || "the role's city"}`, scores: "location", cleared, now: "has no location scores for its new place yet" });
    reason ||= because(err);
  }
  if (missed.length && !stopped(task)) {
    const kept = missed.filter(m => !m.cleared).map(m => m.scores);
    const after = [kept.length ? `keeps its ${kept.join(" and ")} scores as they were` : "",
      ...missed.filter(m => m.cleared).map(m => m.now)].filter(Boolean).join(" and ");
    say(task, `Couldn't ${missed.map(m => m.what).join(" or ")} this time, so ${text(job.role, 80) || "this role"} ${after}${reason}.`);
  }
  return out;
}

// ---------- the corrections inbox ----------
//
// The user presses "Flag something wrong" on a role and the app files
// { id, field, note, filed, applied: null } in the `corrections` setting
// (apps/web/js/review.js). It is the only way a person's observation reaches a
// later run, so an open item is the first thing a search deals with — and it
// is never dropped silently: every item ends with `applied` (the day) and
// `resolution` (what was done, in a sentence they can read).

const LABELS = {
  salary: "pay range", salaryQuote: "quoted pay range", role: "job title", loc: "location", level: "level",
  itar: "U.S.-person requirement", link: "posting link"
};
// The location details a complaint may name: the built-in ones always (one
// switched off is answered as such), and each of the user's places.
const LOC_FIELDS = new Set(["loc_", "col", "rent", "buy", "schools", "airport", "affordability"]);
const isLocField = (field, plan) => LOC_FIELDS.has(field) || !!plan?.placeOf(field);
// The factor a location string belongs to, and the string a complaint about
// a factor is really about. A place is both its own factor and its own string.
const FACTOR_OF = { col: "affordability", rent: "affordability", buy: "affordability" };
const factorOfField = field => FACTOR_OF[field] || (field === "loc_" ? null : field);
const STRING_OF = { affordability: "col" };
const stringOfField = field => (field === "loc_" ? undefined : STRING_OF[field] || field);

const fieldOf = item => text(item?.field, 40).toLowerCase().replace(/^loc_\.(ls\.)?(?=.)/, "").replace(/^(scores|why)\./, "");
const labelOf = (field, plan) => {
  if (LABELS[field]) return LABELS[field];
  const label = FACTOR_LABELS[field] || plan?.placeOf(field)?.label;
  return label ? `${label} score` : isLocField(field, plan) ? "location figures" : "detail";
};

// "Copied from the page" is checked, not trusted: the same text must be in
// the posting, give or take spacing, case and which dash was typed.
const squash = s => String(s ?? "").toLowerCase()
  .replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, "");
const appearsIn = (hay, needle) => { const n = squash(needle); return n.length >= 2 && squash(hay).includes(n); };

// The phrases a U.S.-person requirement is written in. The acronyms are
// matched in capitals only ("in-ear" is a hearing device, not export law), and
// a bare "citizenship" is not enough: the equal-opportunity line most U.S.
// postings carry ("without regard to … citizenship status") is not a
// requirement.
const mentionsUsPerson = s => /\b(ITAR|EAR)\b/.test(s) ||
  /export[- ]control|U\.?\s?S\.?\s+(person|citizen)|permanent resident|green card|security clearance|(require[sd]?|must (be|have|hold))[^.]{0,40}\bcitizen(ship)?\b|\bcitizen(ship)?\b[^.]{0,20}\brequired\b/i.test(s);

// A location line that names ONE place a role is based: a U.S. city, remote,
// or "City, Country". An applicant tracking system often reports "2 Locations"
// or "US-OH-Columbus" instead — true of its own records, and no use as `loc`.
const onePlace = v => !!v && !/\blocations?\b|\b(multiple|several|various)\b/i.test(v) &&
  (!!parseMetro(v) || isRemote({ loc: v }) || /[^\s,],\s*[^\s,]/.test(v));

const sameItem = (a, b) => String(a.id) === String(b.id) && a.field === b.field && a.note === b.note && a.filed === b.filed;
const quoted = (v, max = 80) => `"${text(String(v ?? ""), max)}"`;

function history(job, entry) {
  return [...(Array.isArray(job.dataHistory) ? job.dataHistory : []), entry].slice(-40);
}

// The value stands: what was read agrees with the app, or says nothing against it.
const stands = (sentence, source = "") => ({
  resolution: `${sentence} Nothing was changed.${source ? ` Checked against ${source}.` : ""}`
});

// It cannot be settled from here. The value is left alone and the role goes
// to "Needs your call" with the reason — never a guess, never a silent drop.
//
// Two kinds of role stay where they are: one the user set aside themselves
// (a dismissal is a decision, and nothing moves it back), and one
// already off the list because its posting closed (there is nothing left to
// decide about it). So do all roles in data from an app too old to show the
// review lane (the same rule the search follows). The item is still answered.
function unsettled(job, item, env, why) {
  const note = text(item.note, 140);
  const detail = `You flagged the ${labelOf(fieldOf(item), env.plan)} as wrong${note ? ` (${quoted(note, 140)})` : ""}, but ${why}, so the stored value was left as it is.`;
  const setAside = job.review?.decision === "dismissed" && job.review?.decidedBy !== "agent";
  if (setAside || job.listing === "deprecated" || env.reviewOk === false) {
    return { job, resolution: `Couldn't confirm this: ${why}. The stored value was left as it is.` };
  }
  return {
    job: {
      ...job, listing: "review",
      review: withReviewReason(job, { code: "ambiguous-field", detail: text(detail, 300), src: webUrl(job.link) }, utcDay(env.ctx.now))
    },
    resolution: `Couldn't confirm this: ${why}. The stored value was left as it is and the role is now under "Needs your call".`
  };
}

// A verified change, with where it came from written into the job's history.
function fixed(next, { field, from, to, said, source, today }) {
  return {
    job: {
      ...next,
      dataHistory: history(next, {
        date: today, field, from: text(String(from ?? ""), 200), to: text(String(to ?? ""), 200),
        reason: `You flagged this. ${said[0].toUpperCase()}${said.slice(1)} — source: ${source}`
      })
    },
    resolution: `Changed the ${labelOf(field)} from ${quoted(from || "nothing")} to ${quoted(to)}: ${said} (${source}).`
  };
}

async function recheckPosting(job, item, field, env) {
  const { ctx, task } = env;
  const link = webUrl(job.link);
  if (!link) return unsettled(job, item, env, "this role has no posting link to check it against");
  // The employer's board, when it is one the search reads (the roster, the
  // profile's watched boards, the ones the web search found): a "…?gh_jid="
  // link on the employer's own site is then read through Greenhouse.
  const listOf = v => (Array.isArray(v) ? v.filter(isObj) : []);
  const watched = [...listOf(env.profile?.watch_boards), ...listOf(ctx.store.getSetting("discovered_boards", {})?.boards)];
  const board = boardByName(job.company) || boardByName(job.company, watched);
  const page = await fetchPosting(link, { fetch: ctx.fetch, signal: task?.signal, board: board || undefined });
  if (!page?.ok) {
    return unsettled(job, item, env, page?.gone ? "the posting appears to have been taken down" : "the posting could not be read");
  }
  const today = utcDay(ctx.now);
  const change = (next, from, to, said) => fixed(next, { field, from, to, said, source: link, today });

  // A title or location the posting's own system reports is the posting's
  // word already: nothing for a model to read. A location only when it names
  // one place, though — otherwise the text is read for it.
  const ats = field === "role" ? text(page.title, 200) : field === "loc" ? text(page.location, 200) : "";
  const given = field === "loc" && !onePlace(ats) ? "" : ats;
  let answer = {};
  if (!given) {
    answer = await ask(env, { step: "reading",
      system: CORRECTION_SYSTEM, schema: correctionSchema(field), webSearch: false,
      prompt: buildCorrectionPrompt({
        field, note: item.note, url: link, text: page.text,
        stored: field === "itar" ? (job.itar ? "yes" : "no") : text(String(job[field] ?? ""), 200)
      })
    });
  }
  const value = given || text(answer.value, 200);
  const quote = given || text(answer.quote, 400);
  const stated = !!given || (answer.stated === true && !!value);

  if (field === "salary") {
    if (!stated) {
      return job.salarySource === "posted"
        ? unsettled(job, item, env, "the app shows a posted pay range, but the posting read today states none")
        : stands(`The posting states no pay range${text(job.salary, 40) && !/^tbd$/i.test(text(job.salary, 40)) ? ", so the estimate shown stays" : ""}.`, link);
    }
    if (!appearsIn(page.text, value)) return unsettled(job, item, env, "the pay range could not be found in the posting's own text");
    const pay = salaryFields(value, { url: link, read: true, band: env.profile?.target_total_comp_usd });
    if (!pay) return unsettled(job, item, env, "no pay figure could be read from the posting");
    // Gate B: a stated range is never replaced by an estimate.
    if (job.salarySource === "posted" && text(job.salaryQuote, 200) && pay.salarySource !== "posted") {
      return unsettled(job, item, env, "the range found is not from the employer's own page, and it may not replace a posted one");
    }
    // The same figure and provenance, perhaps in other words ("–" for "-",
    // "USD" or not), is what the app shows. Only a posted range with no
    // quote at all (a Gate B failure) gains the posting's own words.
    if (pay.salary === job.salary && pay.salarySource === job.salarySource) {
      if (pay.salarySource !== "posted" || text(job.salaryQuote, 200)) {
        return stands(`The posting states ${quoted(value)}, which is what the app shows.`, link);
      }
      return fixed({ ...job, salaryQuote: pay.salaryQuote }, {
        field: "salaryQuote", from: "", to: pay.salaryQuote, said: `the posting states ${quoted(value)}`, source: link, today
      });
    }
    const scores = { ...(isObj(job.scores) ? job.scores : {}) };
    const why = { ...(isObj(job.why) ? job.why : {}) };
    // The pay score follows the pay. A score worked out for the old figure is
    // wrong for the new one, so it goes when no new one can be worked out (no
    // target band in the profile). The user's own score stays theirs: its note
    // is filled in only when empty (Gate B needs one for an estimate), and
    // without a source, so it is still recognisably theirs next time.
    if (handSet(scores.comp, why.comp)) {
      if (pay.whyComp && !text(why.comp?.note, 2000)) why.comp = { note: pay.whyComp.note, src: "" };
    } else {
      if (pay.comp != null) scores.comp = pay.comp; else delete scores.comp;
      if (pay.whyComp) why.comp = pay.whyComp; else delete why.comp;
    }
    return change({ ...job, salary: pay.salary, salaryQuote: pay.salaryQuote, salarySource: pay.salarySource, scores, why },
      job.salary, pay.salary, `the posting states ${quoted(value)}`);
  }

  if (field === "role" || field === "loc") {
    if (!stated) return unsettled(job, item, env, `the posting does not state the ${labelOf(field)} in a form that can be copied`);
    if (!given && !appearsIn(page.text, value)) return unsettled(job, item, env, `the ${labelOf(field)} could not be found in the posting's own text`);
    if (field === "loc" && !onePlace(value)) return unsettled(job, item, env, "the posting does not name one place the role is based");
    if (value === text(job[field], 200)) return stands(`The posting gives the ${labelOf(field)} as ${quoted(value)}, which is what the app shows.`, link);
    // "Columbus, Ohio, United States" — or "Richmond, VA; Columbus, OH" —
    // is the "Columbus, OH" the app already shows: the flag was about the
    // place, and the place is right.
    const was = field === "loc" ? parseMetro(job.loc) : null;
    if (was && metrosIn(value).some(m => m.key === was.key) && isRemote(job) === isRemote({ loc: value })) {
      return stands(`The posting gives the location as ${quoted(value)}, the same place the app shows.`, link);
    }
    let next = { ...job, [field]: value };
    // A role that turns out to be somewhere else: the old city's figures are
    // now simply wrong for it. Clear them, then look the right city up.
    if (field === "loc" && (was?.key !== parseMetro(value)?.key || isRemote(job) !== isRemote(next))) {
      next = withLocation(next, { fields: {}, scores: {}, why: {}, sources: {} }, {
        today, reset: true, left: was, plan: env.plan,
        reason: `The role is in ${quoted(value, 60)}, not ${quoted(job.loc, 60)}, so the old place's figures were cleared`
      });
      try { next = await addLocation(next, env); }
      catch (err) { if (stopped(task)) throw err; /* the right city's figures arrive with a later search */ }
    }
    return change(next, job[field], value, `the posting gives it as ${quoted(value)}`);
  }

  if (field === "level") {
    // Not stated is not "confirmed": the stored level came from somewhere, and
    // the posting can neither back it nor replace it.
    if (!stated) return unsettled(job, item, env, "the posting does not say what level the role is");
    if (!appearsIn(page.text, quote)) return unsettled(job, item, env, "the level could not be tied to a line of the posting's own text");
    if (value.toLowerCase() === text(job.level, 40).toLowerCase()) return stands(`The posting supports ${quoted(value)}, which is what the app shows.`, link);
    return change({ ...job, level: value }, job.level, value, `the posting says ${quoted(quote, 120)}`);
  }

  // itar — "yes" needs the posting's own line, and that line must itself say
  // it (not just be any line of the posting); "no" needs the text to be free
  // of every phrase such a requirement is usually written in.
  const wantsYes = stated && value === "yes";
  if (wantsYes && !(appearsIn(page.text, quote) && mentionsUsPerson(quote))) {
    return unsettled(job, item, env, "the U.S.-person requirement could not be tied to a line of the posting's own text");
  }
  if (!wantsYes && mentionsUsPerson(page.text)) return unsettled(job, item, env, "the posting mentions citizenship or export control, and whether that is a requirement could not be settled");
  const said = wantsYes ? `the posting says ${quoted(quote, 120)}` : "the posting states no U.S.-person requirement";
  if (wantsYes === !!job.itar) return stands(`${said[0].toUpperCase()}${said.slice(1)}, which is what the app shows.`, link);
  return change({ ...job, itar: wantsYes }, job.itar ? "yes" : "no", wantsYes ? "yes" : "no", said);
}

// A complaint about a location figure is settled from the location sources,
// not the posting — a posting does not state the rent.
async function recheckLocation(job, item, field, env) {
  const { plan } = env;
  const one = factorOfField(field);
  // Nothing is looked up for what the setup does not ask for: a factor that
  // is off, or a housing figure for the tenure the user did not choose.
  if (one && !plan.on.includes(one)) {
    const name = FACTOR_LABELS[one] || plan.placeOf(one)?.label || one;
    return stands(`${name[0].toUpperCase()}${name.slice(1)} is switched off in your setup, so it was not looked up again.`);
  }
  if ((field === "rent" || field === "buy") && !plan.housing.includes(field)) {
    return stands(`Your setup asks only about ${plan.tenure === "rent" ? "renting" : "buying"}, so the ${field === "rent" ? "rent" : "price to buy"} was not looked up again.`);
  }
  if (!plan.on.length) return stands("Every location factor is switched off in your setup, so nothing was looked up again.");
  if (isRemote(job)) return stands("This role is remote, so it carries no location figures.");
  const metro = parseMetro(job.loc);
  if (!metro) return unsettled(job, item, env, "the role's location is not a U.S. city that could be looked up");
  const factors = one ? [one] : plan.on;
  if (factors.every(f => handSet(job.loc_?.ls?.[f], job.why?.[f]))) return stands("You set that location score yourself, so it was left alone.");
  // `force`: the kept research is exactly what the user says is wrong.
  const { job: next, found } = await locate(job, env, { force: true, reason: "You flagged this. Location figures re-read" });
  const want = stringOfField(field);
  const factor = factors.length === 1 ? factors[0] : null;
  // Settled when the flagged string was read again — or, for the
  // affordability score, its index was: the score rests on the index alone.
  const sourced = !!found && (want
    ? !!found.fields[want] || (field === "affordability" && found.scores.affordability != null)
    : Object.keys(found.fields).length + Object.keys(found.scores).length > 0);
  // Anything else the fresh lookup did find is kept (`next`), question or not.
  if (!sourced) return unsettled(next, item, env, `no sourced figure for it could be found for ${metro.name}`);
  const src = next.why?.[factors[0]]?.src || "";
  if (next === job) return stands(`The figures for ${metro.name} were looked up again and match what the app shows.`, src);
  // withLocation puts a replaced string on the record. A score that moved
  // while every string stayed the same is put on the record here.
  const moved = next.dataHistory === job.dataHistory
    ? [...factors, ...plan.on].find(f => Number(next.loc_?.ls?.[f]) !== Number(job.loc_?.ls?.[f]))
    : null;
  const recorded = !moved ? next : {
    ...next,
    dataHistory: history(next, {
      date: utcDay(env.ctx.now), field: `loc_.ls.${moved}`,
      from: String(job.loc_?.ls?.[moved] ?? ""), to: String(next.loc_?.ls?.[moved] ?? ""),
      reason: `You flagged this. Location figures re-read for ${metro.name} — source: ${next.why?.[moved]?.src || src}`
    })
  };
  const now = want ? found.fields[want] : "";
  const reads = now ? `: ${text(job.loc_?.[want], 400) === now ? "it still reads" : "it now reads"} ${quoted(now, 120)}`
    : factor && next.loc_?.ls?.[factor] != null ? `: the ${labelOf(factor, plan)} is ${next.loc_.ls[factor]}/10` : "";
  return { job: recorded, resolution: `Re-read the location figures for ${metro.name}${reads}${src ? ` (${src})` : ""}.` };
}

async function recheckCulture(job, item, field, env) {
  const label = FACTOR_LABELS[field];
  if (!env.plan.culture.includes(field)) return stands(`${label[0].toUpperCase()}${label.slice(1)} is switched off in your setup, so it was not researched again.`);
  if (handSet(job.scores?.[field], job.why?.[field])) return stands(`You set the ${label} score yourself, so it was left alone.`);
  if (!companyKey(job.company)) return unsettled(job, item, env, "the role has no employer name to research");
  const kept = await cultureFor(job, env, { force: true });
  const found = describeCulture(kept.facts, { company: job.company });
  const next = withCulture(job, found, env.plan);
  if (found.scores[field] == null) return unsettled(next, item, env, `no public evidence could be found for ${label} at ${text(job.company, 80)}`);
  const src = found.why[field].src;
  if (Number(job.scores?.[field]) === found.scores[field]) {
    return { ...stands(`Fresh research gives the same ${label} score, ${found.scores[field]}/10.`, src), job: next === job ? undefined : next };
  }
  return {
    job: {
      ...next,
      dataHistory: history(next, {
        date: utcDay(env.ctx.now), field: `scores.${field}`, from: String(job.scores?.[field] ?? ""), to: String(found.scores[field]),
        reason: `You flagged this. Researched ${text(job.company, 80)} again — source: ${src}`
      })
    },
    resolution: `Researched ${text(job.company, 80)} again: the ${label} score is now ${found.scores[field]}/10 (${src}).`
  };
}

async function recheck(job, item, env) {
  const field = fieldOf(item);
  let out;
  if (POSTING_FIELDS.includes(field)) out = await recheckPosting(job, item, field, env);
  else if (isLocField(field, env.plan)) out = await recheckLocation(job, item, field, env);
  else if (CULTURE_FACTORS.includes(field)) out = await recheckCulture(job, item, field, env);
  else out = unsettled(job, item, env, "this kind of detail cannot be checked against the posting automatically");
  // The same object back means nothing about the job changed: nothing to write.
  const onlyChanges = o => (o.job === job ? { ...o, job: undefined } : o);
  out = onlyChanges(out);
  if (!out.job) return out;
  // A write is not allowed unless the gates pass. A correction
  // that would ADD a gate failure the job did not have is not written. The
  // gates check what this user's setup asks for, as the research did.
  const gate = { now: env.ctx.now, setup: env.plan.setup, home: env.profile?.based_in };
  const had = new Set(gateErrors(job, gate).map(f => `${f.gate}:${f.msg}`));
  const added = gateErrors(out.job, gate).filter(f => !had.has(`${f.gate}:${f.msg}`));
  return added.length ? onlyChanges(unsettled(job, item, env, "the corrected value did not pass Job Hound's own data checks")) : out;
}

// A role's stored content, whatever order its keys were written in and
// without the three row columns: is the stored role still the one checked?
const sorted = v => (Array.isArray(v) ? v.map(sorted)
  : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v);
const contentOf = job => {
  const { id: _id, updated_at: _at, deleted: _gone, ...payload } = job;
  return JSON.stringify(sorted(JSON.parse(JSON.stringify(payload))));
};

// The job and the "dealt with" mark are saved together or not at all: a mark
// without its fix would close the question with the wrong value still showing.
// An item withdrawn in the app, or answered by another run, while this one was
// checking it saves nothing at all.
//
// The fix is built on the role as it was read (`base`), and a write replaces
// the whole role. So it is written only if the stored role is still exactly
// that one: a role the user deleted meanwhile is not brought back (the item
// is answered), and one they edited meanwhile keeps their edit (the item stays
// open and is checked again, against the edited role, by the next search).
function commit(store, item, outcome, today, base) {
  let job = null;
  let marked = false;
  let edited = false;
  let resolution = outcome.resolution;
  const isOpen = x => isObj(x) && !x.applied && sameItem(x, item);
  const write = () => {
    const items = store.getSetting("corrections", { items: [] })?.items;
    if (!(Array.isArray(items) ? items : []).some(isOpen)) return;
    if (outcome.job) {
      const now = store.getJobRow(base.id);
      // Unchanged if its stamp is (every write moves the stamp forward), or
      // its content is (a caller may hand over jobs it has reshaped).
      const same = now && ((base.updated_at && now.updated_at === base.updated_at) || contentOf(now.payload) === contentOf(base));
      if (!now || now.deleted) {
        resolution = "That role was removed from your list while it was being checked, so nothing was changed.";
      } else if (!same) {
        edited = true;
        return;
      } else {
        const row = store.upsertJobs([outcome.job])?.applied?.[0];
        job = row?.updated_at ? { ...outcome.job, updated_at: row.updated_at } : outcome.job;
      }
    }
    store.updateSetting("corrections", cur => {
      const at = (Array.isArray(cur?.items) ? cur.items : []).findIndex(isOpen);
      if (at < 0) return;
      cur.items[at] = { ...cur.items[at], applied: today, resolution: text(resolution, 500) };
      marked = true;
    }, { items: [] });
  };
  if (typeof store.transaction === "function") store.transaction(write); else write();
  return { job, marked, edited, resolution };
}

/**
 * Deal with every open item in the corrections inbox: re-read that detail of
 * that role from its posting (or, for a location or culture figure, from the
 * research sources), then either write the corrected value with a dataHistory
 * entry naming the source, or — when it cannot be settled — leave the value
 * alone and move the role to the review lane with reason "ambiguous-field".
 * Either way the item is marked `applied` with a `resolution` sentence.
 *
 * Each item is saved as it is dealt with (the job and the mark together), and
 * the corrected job also replaces its old copy in `jobs`, so a caller that
 * goes on working from that list cannot write the old value back over the fix.
 *
 * Never throws. An item that fails for a passing reason (the AI could not be
 * reached) stays open for the next run.
 *
 * @param {{ctx: object, task?: object, jobs?: object[], setup?: object}} a
 *        jobs — the run's working list, in the app's shape; setup — the
 *        user's setup row, read once per run by the caller (the stored one when not given)
 * @returns {Promise<{changed: object[], resolved: number}>}  changed — each corrected or re-laned job, as stored
 */
export async function resolveCorrections({ ctx, task, jobs, setup } = {}) {
  const changed = new Map();
  let resolved = 0;
  try {
    const { store } = ctx;
    const inbox = store.getSetting("corrections", { items: [] });
    const open = (Array.isArray(inbox?.items) ? inbox.items : []).filter(it => isObj(it) && !it.applied);
    if (!open.length) return { changed: [], resolved: 0 };
    const list = Array.isArray(jobs) ? jobs : store.listJobs();
    // Data from an app too old to show the review lane gets no review-lane
    // fields (the same rule, and the same reading of it, as the search's).
    const schema = Number(store.getSetting("schema_version", null)?.version) || SCHEMA_VERSION;
    const env = { ...envOf({ ctx, task, profile: store.getSetting("profile", {}), setup }), reviewOk: schema >= SCHEMA_VERSION };
    say(task, `Checking ${open.length === 1 ? "the detail" : `${open.length} details`} you flagged as wrong.`);
    for (const item of open) {
      if (stopped(task)) break;
      const id = String(item.id ?? "");
      const job = changed.get(id) || list.find(j => isObj(j) && String(j.id) === id && !j.deleted);
      const name = job ? `${text(job.company, 60)} — ${text(job.role, 80)}` : "a role";
      try {
        const outcome = job ? await recheck(job, item, env)
          : { resolution: "That role is no longer in your list, so there was nothing to re-check." };
        if (stopped(task)) break;
        const saved = commit(store, item, outcome, utcDay(ctx.now), job);
        if (saved.job) {
          changed.set(id, saved.job);
          const at = list.findIndex(j => isObj(j) && String(j.id) === id);
          if (at >= 0) list[at] = saved.job;
        }
        if (saved.marked) resolved++;
        say(task, saved.marked ? `${name}: ${saved.resolution}`
          : saved.edited ? `${name}: the role was changed while this was being checked, so the flag stays on the list for the next search.`
            : `${name}: this flag was withdrawn or already answered while it was being checked, so nothing was changed.`);
      } catch (err) {
        if (stopped(task)) break;
        say(task, `Couldn't re-check the ${labelOf(fieldOf(item), env.plan)} you flagged on ${name} this time; it stays on the list for the next search${because(err)}.`);
      }
    }
  } catch (err) {
    if (!stopped(task)) say(task, `Couldn't read the details you flagged as wrong this time; they stay on the list for the next search${because(err)}.`);
  }
  return { changed: [...changed.values()], resolved };
}
