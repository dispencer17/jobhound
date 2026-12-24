// Gate G tests — run with: node --test apps/server/test/domain/gates.test.mjs
//
// The fixtures in "prose where a measurement belongs" below are made up to
// show what Gate G is for: three location fields, zero numbers, nothing a
// second metro could be ranked against. Gate B2 does the same for `salary`.
// A location field with no required format fills with confident,
// unfalsifiable prose. Gate G is that format: the
// rule that each location field carries figures in a fixed shape
// (validate-jobs.mjs lists every gate and its letter).
//
// Gate G checks what the user's setup asks for, so the first 35 cases run
// with a setup of three bedrooms, renting and
// buying, every built-in factor on and one place of the user's own (a climbing
// gym), and a home city. The cases after "the setup decides" try other setups.
import { CHECKS, checkJob, parseMetro } from "../../src/domain/validate-jobs.mjs";
import { chk } from "./helpers.mjs";

const GYM = { key: "gym", kind: "place", label: "Climbing gym", look_for: "the nearest indoor climbing gym", reach: "near" };
const SETUP = { housing: { bedrooms: 3, tenure: "both" }, custom: [GYM] };
const CTX = { setup: SETUP, home: "Omaha, NE" };

// Run every check over a job; return the set of gates that fired, by level.
const gatesFired = (j, level, ctx = CTX) => [...new Set(
  CHECKS.map(c => { try { return c(j, ctx); } catch { return null; } })
    .filter(Boolean)
    .filter(f => !level || f.level === level)
    .map(f => f.gate)
)].sort();
const findings = (j, ctx = CTX) => CHECKS.map(c => c(j, ctx)).filter(Boolean);

const job = (loc_ = {}, over = {}) => ({
  id: "t1", company: "Acme", role: "Process Engineer", link: "https://boards.greenhouse.io/acme/jobs/1",
  listing: "active", loc_, ...over
});

// ---- prose where a measurement belongs ----
const proseEntry = {
  col: "Columbus runs near the U.S. average and far below the Bay Area, which on paper makes the cost of living the biggest advantage this offer has over the others.",
  rent: "Larger rentals around Columbus are broadly mid-market for a metro of its size.",
  buy: "A detached house here stays attainable for most buyers, unlike San Jose."
};
chk("the Columbus entry fails Gate G", () => gatesFired(job(proseEntry), "error"), ["G"]);
chk("...and it is the no-figure check that catches it", () => findings(job(proseEntry))
    .some(f => f.gate === "G" && /no figure/.test(f.msg)), true);
chk("...the over-length check fires too (the col string is 157 chars)", () => findings(job(proseEntry))
    .some(f => f.gate === "G" && /loc_\.col is \d+ chars \(max 120\)/.test(f.msg)), true);
chk("...and the hedge check calls it impression, at ERROR level (no figure present)", () => findings(job(proseEntry))
    .some(f => f.level === "error" && /impression, not measurement/.test(f.msg)), true);

// ---- what right looks like ----
const fixedEntry = {
  col: "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026",
  rent: "3BR median $2,224/mo — Columbus metro, Zillow Jun 2026",
  buy: "3BR median $428K; ~$2,600/mo PITI @6.6% — Redfin Jun 2026",
  gym: "Northside Climbing, 3.1 mi / 9 min — gyms.example.org",
  schools: "Worthington City Schools, Niche A / GreatSchools 8 of 10",
  airport: "CMH 12 mi / 14 min; ~55 nonstop destinations"
};
chk("the sourced version passes clean", () => gatesFired(job(fixedEntry)), []);

// ---- empty is honest; prose is not ----
chk("an empty field is not a violation (renders as — , which is truthful)", () => gatesFired(job({ col: "", rent: "", buy: "" })), []);
chk("a missing loc_ entirely is not a violation", () => gatesFired(job()), []);

// ---- an index with nothing to rank it against is still not an answer ----
chk("a bare index with no home-city delta and no month fails", () => findings(job({ col: "COL 91.8 (US=100)" }))
    .some(f => /missing the delta vs the city you live in and the month/.test(f.msg)), true);

// ---- cross-metro comparison belongs in the why note (Gate D as well as G) ----
chk("a field naming another job's metro is an error, not a warning", () => findings(job({ col: "COL 91.8 vs Omaha 87.9, Jul 2026; far below San Jose" }))
    .some(f => f.level === "error" && /another metro/.test(f.msg)), true);

// ---- location scores never explained themselves, because why_coverage only
// ---- reads `scores` and these live in loc_.ls ----
chk("a location score with no why note is caught", () => findings(job({ ...fixedEntry, ls: { affordability: 7, schools: 9 } }))
    .some(f => /location score with no why note: affordability, schools/.test(f.msg)), true);
chk("...and is silent once the notes exist", () => findings(job({ ...fixedEntry, ls: { affordability: 7 } },
    { why: { affordability: { note: "COL index 91.8 vs Omaha 87.9 — a 4% step up, absorbed by the higher band.", src: "https://example.com" } } }))
    .some(f => /location score with no why note/.test(f.msg)), false);

// ---- regressions found by audit ----
// Each of these passed the first cut of Gate G and shouldn't have.

// "contains a digit" was the only error-level content check, so any stray
// numeral — a year, a bedroom count — bought a pass for pure prose.
chk("prose with an incidental year still fails at ERROR level", () => gatesFired(job({ rent: "Larger rentals around Columbus are broadly mid-market for a metro of its size in 2026" }), "error"), ["G"]);
chk("a number of the wrong kind fails the shape check", () => findings(job({ rent: "3-bedroom stock is plentiful" }))
    .some(f => /missing a dollar figure/.test(f.msg)), true);
chk("a cost-of-living field with a dollar sign but no index fails", () => gatesFired(job({ col: "groceries run about $400/wk" }), "error"), ["G"]);
chk("an airport field with a drive time but no IATA code fails", () => gatesFired(job({ airport: "22 minutes to the airport" }), "error"), ["G"]);

// COMPARATIVE had no /i flag, so a sentence-initial comparative walked through.
chk("a sentence-initial cross-metro comparative is caught", () => findings(job({ buy: "3BR median $428K — Redfin Jun 2026. Unlike San Jose, within reach." }))
    .some(f => /another metro/.test(f.msg)), true);

// Number.isFinite on the raw payload missed quoted scores, and the agent
// writes JSON over REST where "7" is entirely plausible.
chk("a quoted location score still needs a why note", () => findings(job({ ...fixedEntry, ls: { affordability: "7" } }))
    .some(f => /location score with no why note: affordability/.test(f.msg)), true);
chk("a zero location score is unset, not unexplained", () => findings(job({ ...fixedEntry, ls: { affordability: 0 } }))
    .some(f => /location score with no why note/.test(f.msg)), false);

// ---- second-round audit: every one of these passed the first
// ---- tightening of Gate G and shouldn't have, or failed it and shouldn't have.

// The col band was 40–249 and matched any bare two-digit number, so ordinary
// prose with a "top-50" in it cleared the shape check.
chk("a 'top-50 metro' phrase does not satisfy the cost-of-living shape", () => gatesFired(job({ col: "a top-50 metro for cost, per BestPlaces Jul 2026" }), "error"), ["G"]);
chk("a legitimate low index (COL 38) is accepted", () => gatesFired(job({ col: "COL 38 (US=100); -57% vs Omaha 87.9 — BestPlaces Jul 2026" }), "error"), []);
chk("a legitimate high index (COL 250) is accepted", () => gatesFired(job({ col: "COL 250 (US=100); +184% vs Omaha 87.9 — BestPlaces Jul 2026" }), "error"), []);

// "US=100" alone matched the old band regex and passed everything.
chk("the string 'US=100' alone is not a cost-of-living reading", () => gatesFired(job({ col: "sits at the US=100 mark" }), "error"), ["G"]);

// Three capitals is not an IATA code.
chk("'TSA PreCheck' is not an airport code", () => findings(job({ airport: "45 min to the airport; TSA PreCheck available" }))
    .some(f => /missing an IATA code/.test(f.msg)), true);
chk("a real IATA code plus a drive time passes", () => gatesFired(job({ airport: "OMA 12 mi / 18 min; ~40 nonstops" }), "error"), []);

// The distance regex required whitespace, so hyphenated durations failed.
chk("a hyphenated drive time is a drive time", () => gatesFired(job({ gym: "Northside Climbing, 9-minute drive — gyms.example.org" }), "error"), []);

// The schools shape regex led with \d, which gateG_shape had already tested for,
// making the whole check unreachable.
chk("a schools field with a count but no rating fails", () => findings(job({ schools: "district has 3 elementaries" }))
    .some(f => /missing a numeric or letter rating/.test(f.msg)), true);

// Hedge wording was a hard error, which rejected correct sourced values —
// including the "hub quality" Gate G asks for in the airport field.
const hedgedButSourced = { airport: "CMH 12 mi / 14 min; ~55 nonstops, well-connected hub" };
chk("a sourced field with a loose adjective is a WARNING, not an error", () => gatesFired(job(hedgedButSourced), "error"), []);
chk("...and it does still warn", () => findings(job(hedgedButSourced))
    .some(f => f.level === "warn" && /hedges around it/.test(f.msg)), true);
chk("'expensive' next to a real index is wording, not a missing measurement", () => gatesFired(job({ col: "COL 121 (US=100); +38% vs Omaha 87.9, expensive — BestPlaces Jul 2026" }), "error"), []);
chk("but 'expensive' with no index is still prose", () => gatesFired(job({ col: "Columbus is not expensive" }), "error"), ["G"]);

// A figure with no month cannot be aged, and the refresh of stale location
// figures runs on that age.
chk("an unstamped rent figure fails — nothing can tell when it goes stale", () => findings(job({ rent: "3BR median $2,224/mo — Columbus metro, Zillow" }))
    .some(f => /missing the month the figure is from/.test(f.msg)), true);
chk("a rent figure with no 3BR qualifier fails", () => findings(job({ rent: "median $1,800/mo — Zillow Jun 2026" }))
    .some(f => /missing the 3-bedroom qualifier/.test(f.msg)), true);

// Gate G targets 80 chars and hard-caps 120; only the cap was checked.
chk("a valid field in the 80–120 band warns without erroring", () => gatesFired(job({ rent: "3BR median $2,224/mo across the Columbus–Dublin–Westerville metro area — Zillow Jun 2026" }), "error"), []);
chk("...and the warning names the target", () => findings(job({ rent: "3BR median $2,224/mo across the Columbus–Dublin–Westerville metro area — Zillow Jun 2026" }))
    .some(f => /target 80/.test(f.msg)), true);

// ---- Gate G must not disturb the salary gates ----
chk("a clean loc_ doesn't suppress a Gate B violation", () => gatesFired(job(fixedEntry, { salary: "$120K–$145K", salarySource: null }), "error"), ["B"]);

// ---- the right kind of number, of the wrong thing ----
// Research can fill loc_.buy with an all-types Zillow home-value index:
// real, sourced, month-stamped — and not the 3-bedroom median Gate G asks for.
// A figure can be fresh and sourced and still be the wrong measurement, so the
// check is on the statistic, not just the date stamp.
chk("an all-types home value in loc_.buy fails: sourced and dated is not enough", () => gatesFired(job({ buy: "ZHVI $512K typical home value — Zillow Sep 2026" }), "error"), ["G"]);
chk("...and the message says which measurement is missing", () => findings(job({ buy: "ZHVI $512K typical home value — Zillow Sep 2026" }))
    .some(f => /loc_\.buy is missing the 3-bedroom qualifier/.test(f.msg)), true);
chk("the same figure for the right statistic passes", () => gatesFired(job({ buy: "3BR median listing $448K — Redfin Oct 2026" }), "error"), []);

// ---- the comparison is with the city the user lives in ----
// The cost of living is compared with profile.based_in, whatever city that
// is. A gate that took one city only would leave everyone else with no col
// line at all: research would find the figure and the gate would refuse the
// only honest way to write it.
chk("a delta against another home city passes", () => gatesFired(job({ col: "COL 91.8 (US=100); +4% vs Tulsa 87.9 — BestPlaces Jul 2026" }), "error"), []);
chk("...a home city of several words, or with a dot or a hyphen, too", () => [
  "COL 91.8 (US=100); -2% vs St. Petersburg 98.1 — BestPlaces Jul 2026",
  "COL 91.8 (US=100); +9% vs Winston-Salem 88.4 — BestPlaces Jul 2026",
  "COL 91.8 (US=100); +1% vs Sioux Falls 95.2 — BestPlaces Jul 2026"
].map(col => gatesFired(job({ col }), "error").length), [0, 0, 0]);
chk("the home city's own line (\"the Omaha baseline\") passes", () => gatesFired(job({ col: "COL 87.9 (US=100); the Omaha baseline — BestPlaces Jul 2026" }), "error"), []);
chk("the U.S. average is not a home city", () => findings(job({ col: "COL 91.8 vs US 100 — BestPlaces Jul 2026" }))
    .some(f => /missing the delta vs the city you live in/.test(f.msg)), true);

// ---- the setup decides what is checked ----
// The composer asks this gate whether a string may be written, so the gate
// must check exactly what the research was asked for: another bedroom count,
// renting only, a factor switched off, a place of the user's own.
const withSetup = (over = {}, home = "Omaha, NE") => ({ setup: { ...SETUP, ...over }, home });
const fourBeds = withSetup({ housing: { bedrooms: 4, tenure: "both" } });
const twoBeds = withSetup({ housing: { bedrooms: 2, tenure: "both" } });

chk("the housing qualifier is the user's bedroom count", () => [
  gatesFired(job({ rent: "4BR median $2,100/mo — Zillow Jun 2026", buy: "4BR median $410K — Redfin Jun 2026" }), "error", fourBeds),
  findings(job({ rent: "3BR median $2,224/mo — Zillow Jun 2026" }), fourBeds).some(f => /loc_\.rent is missing the 4-bedroom qualifier/.test(f.msg))
], [[], true]);
chk("five means five or more: '5+BR' and '5BR' both carry it", () => ["5+BR median $4,100/mo — Zillow Jun 2026", "5BR median $4,100/mo — Zillow Jun 2026"]
  .map(rent => gatesFired(job({ rent }), "error", withSetup({ housing: { bedrooms: 5, tenure: "both" } })).length), [0, 0]);
chk("renting only: a buy string is not checked, and a rent string still is", () => {
  const rent = withSetup({ housing: { bedrooms: 1, tenure: "rent" } });
  return [gatesFired(job({ buy: "Houses are broadly mid-market" }), "error", rent), gatesFired(job({ rent: "Rentals are broadly mid-market" }), "error", rent)];
}, [[], ["G"]]);
chk("buying only: a rent string is not checked", () => gatesFired(job({ rent: "Rentals are broadly mid-market" }), "error", withSetup({ housing: { bedrooms: 2, tenure: "buy" } })), []);
chk("a factor that is off is not checked", () => gatesFired(job({ airport: "a well-connected hub nearby", schools: "good schools" }), "error",
  withSetup({ off: ["airport", "schools"] })), []);
chk("affordability off: col, rent and buy are not checked", () => gatesFired(job(proseEntry), "error", withSetup({ off: ["affordability"] })), []);
chk("a place of the user's own needs a distance or a drive time", () => findings(job({ gym: "Northside Climbing — open 7 days" }))
  .some(f => f.level === "error" && /loc_\.gym is missing a distance or drive time/.test(f.msg)), true);
chk("...and prose there is an impression like anywhere else", () => gatesFired(job({ gym: "a climbing gym close by" }), "error"), ["G"]);
const COMMUTE = { key: "commute", kind: "manual", scope: "metro", label: "Commute" };
chk("a factor the user scores by hand per city: its text is free and its score needs no note", () =>
  gatesFired(job({ commute: "short, by bike", ls: { commute: 7 } }), "error", withSetup({ custom: [GYM, COMMUTE] })), []);
chk("an off factor's old score needs no note either", () => gatesFired(job({ ls: { airport: 6 } }), "error", withSetup({ off: ["airport"] })), []);
chk("a key the setup does not know: its text is not checked, its score still needs a note", () => [
  gatesFired(job({ pool: "nice pool" }), "error"),
  findings(job({ ls: { pool: 6 } })).some(f => /location score with no why note: pool/.test(f.msg))
], [[], true]);

// The home city is profile.based_in, and only a U.S. city the research can
// compare with counts: with none, the cost-of-living line carries no
// comparison, and none is asked for.
chk("with no home city, the cost-of-living line needs no comparison", () =>
  gatesFired(job({ col: "COL 91.8 (US=100) — BestPlaces Jul 2026" }), "error", { setup: SETUP }), []);
chk("a home city outside the U.S. is no home city", () =>
  gatesFired(job({ col: "COL 91.8 (US=100) — BestPlaces Jul 2026" }), "error", { setup: SETUP, home: "Toronto, ON" }), []);
chk("with one, the comparison is required", () => findings(job({ col: "COL 91.8 (US=100) — BestPlaces Jul 2026" }))
  .some(f => /missing the delta vs the city you live in/.test(f.msg)), true);
chk("a home city with an accent passes, in the comparison and as the baseline", () => {
  const ctx = { setup: SETUP, home: "San José, CA" };
  return [
    gatesFired(job({ col: "COL 91.8 (US=100); +4% vs San José 87.9 — BestPlaces Jul 2026" }), "error", ctx),
    gatesFired(job({ col: "COL 87.9 (US=100); the San José baseline — BestPlaces Jul 2026" }), "error", ctx),
    gatesFired(job({ col: "COL 85.0 (US=100); -3% vs Española 87.9 — BestPlaces Jul 2026" }), "error", ctx)
  ];
}, [[], [], []]);

// What the user reads when a string is refused quotes their own setup.
chk("the examples use the user's bedroom count and home city", () => {
  const msgs = findings(job({ rent: "median $1,800/mo — Zillow Jun 2026", col: "COL 91.8 (US=100)" }), twoBeds).map(f => f.msg).join(" | ");
  return [/e\.g\. "2BR median/.test(msgs), /e\.g\. "COL 91\.8 \(US=100\); \+4% vs Omaha 87\.9/.test(msgs)];
}, [true, true]);

// checkJob with no setup reads it as a missing row reads: the defaults, three
// bedrooms, renting and buying, nothing off, no places, and no home city.
chk("with no setup at all, the defaults apply", () => {
  const msgs = checkJob(job({ rent: "4BR median $2,780/mo — Zillow Jun 2026", col: "COL 91.8 (US=100) — BestPlaces Jul 2026", gym: "close by" })).map(f => f.msg);
  return [msgs.some(m => /loc_\.rent is missing the 3-bedroom qualifier/.test(m)), msgs.some(m => /col/.test(m)), msgs.some(m => /gym/.test(m))];
}, [true, false, false]);
chk("a setup that is not one is the defaults, not a throw", () => checkJob(job(fixedEntry), { setup: "garbage", home: 42 }).filter(f => f.check).length, 0);

// The same reading of a place as the research's: the gate and the composer
// must agree on whether a home city is set.
chk("parseMetro reads a U.S. city, accents and all, and nothing else", () =>
  [parseMetro("San José, CA")?.city, parseMetro("Omaha, Nebraska")?.state, parseMetro("Toronto, ON"), parseMetro(42)], ["San José", "NE", null, null]);
