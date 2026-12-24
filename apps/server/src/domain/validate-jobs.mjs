// Gate validator: the rules a role must pass before it is written into the
// list, as code instead of a paragraph of instructions to a model.
//
// Each rule is a gate with a letter, and every finding names its gate in
// `gate`:
//   A   a role is marked closed only on evidence, and says why
//   B   a salary says where it came from: posted, or an estimate with a note
//   B2  the salary field is a figure, not an essay
//   C   "posted" only from the employer's own site or its applicant tracking system
//   D   no field compares one metro with another; that belongs in the why note
//   E   the role keeps the posting's own title, with no clarifier appended
//   F   every role is checked again, not only the ones a run touched
//   G   the location fields carry figures in a fixed shape, not impressions
// "lane" marks the review-lane checks, and "§7" the check that every score
// has a why note.
//
// It began as a command-line script that read every user's jobs from a
// database. Here it is the pure part only: functions over job
// objects, with no database, no environment and no process to exit. The
// search pipeline calls it on everything it is about to write (a job that
// fails a hard gate goes to the review lane with the reason, rather than into
// the list as fact — gateReviewReason), and anything that wants the old
// report-and-repair pass calls validateJobs() and writes the repairs itself.
//
//   checkJob(job, opts)           every finding for one job
//   gateErrors(job, opts)         only the hard failures
//   gateReviewReason(job, opts)   a hard failure as a review-lane reason, or null
//   repairJob(job, opts)          a repaired COPY, where a repair is safe
//   validateJobs(jobs, { fix })   the whole pass: findings, counts, repairs to write
//
// `opts` is { now, setup, home }: the clock, the user's `setup` row (what the
// location research is asked for — domain/setup.mjs) and the city they live
// in (profile.based_in). Gate G checks the location strings that setup asks
// for, in the forms it asks for them, so every caller that can write a role
// must hand over the same two: the research composes its strings by asking
// this gate, and a gate configured differently would refuse what was asked
// for. Left out, they read as a missing row does: the defaults, and no home.
//
// WHY
// Asking a model to re-read every role against the gates (Gate F) only
// covers the roles a run happened to touch. Rows that stop changing are never
// looked at again, so a violation written once becomes permanent, and an
// instruction to a model is followed more or less thoroughly from run to run.
//
// Jobs carrying salarySource:null against an "(est.)" salary have been found
// by accident, while being restored for an unrelated reason. Nothing was
// looking for them. This is the thing that looks.
import { isPrimarySource, hostOf } from "./comp.mjs";
import { toMs, utcDay, isoNow } from "./clock.mjs";
import { readSetup, factorsOf } from "./setup.mjs";

// Gate C (employer-owned domains and ATSs; "posted" only from those) lives in
// comp.mjs, shared with every step that writes a salary, so each applies it
// as it writes rather than only here after the fact.
const isPrimary = isPrimarySource;
const host = hostOf;
const money = s => ((String(s || "").match(/\d[\d,]*(?:\.\d+)?\s*[kK]?/g) || [])
  .map(m => { let n = parseFloat(m.replace(/[,\s]/g, "")); if (/k/i.test(m) || n < 1000) n *= 1000; return Math.round(n); })
  .filter(n => n >= 20000 && n < 3000000));

const LANES = ["active", "review", "deprecated"];

// A salary that turns out not to be "posted" is rewritten as an estimate, and
// says so in the field itself. Any "(posted)" already on the end comes off
// first: appending to it produced "$140K–$180K (posted) (est.)", a display
// string that claims both.
//
// Two more things it must not do, both of which the script did:
//   * mark a salary that isn't there. A job with salarySource "posted" and no
//     salary text came back with the salary "undefined (est.)".
//   * lose the marker to the length limit. The field holds 39 characters; a
//     long salary had " (est.)" appended and was then cut to 39, which cut the
//     marker straight back off. The job left the repair exactly as it entered
//     it, was "repaired" again on every run, and never did say "(est.)". So
//     the figure gives way, not the marker.
const EST = " (est.)";
const markEstimate = o => {
  const text = String(o.salary ?? "").trim();
  if (!text || /\(est\.?\)/i.test(text)) return;
  o.salary = text.replace(/\s*\(posted\)\s*$/i, "").slice(0, 39 - EST.length).trimEnd() + EST;
};

// ---------- places: the one reading of a location line ----------
// Here rather than in the research (pipelines/enrich.mjs, which imports it):
// Gate G must decide whether the user has a home city exactly as the research
// decides whether to compare with one, or the gate would refuse the string the
// research was asked to write.

const STATES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming"
};
const STATE_BY_NAME = new Map(Object.entries(STATES).map(([code, name]) => [name.toLowerCase(), code]));

// One line of text from anything: a location is whatever a model or a board wrote.
const line = (v, max) => (typeof v === "string"
  ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
  : "");

// The city half of a cache key: "San José" and "San Jose", "St. Louis" and
// "Saint Louis" are one place, and one lookup.
const cityKey = city => city.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\./g, "")
  .replace(/\s+/g, " ").trim().replace(/^saint /, "st ").replace(/^ft /, "fort ").replace(/^mt /, "mount ");

/**
 * Every U.S. city a location line names, in order. "Columbus, OH", "Columbus,
 * Ohio", "Richmond, VA, United States" and "Ashland / Medford, OR"
 * all work; a place with no recognisable state does not.
 * @returns {Array<{city:string, state:string, name:string, key:string}>}
 */
export function metrosIn(loc) {
  const found = [];
  const whole = line(loc, 200).replace(/\([^)]*\)/g, " ");
  // Lower-case " or " / " and " only, with a space each side: a case-blind
  // split would cut "Medford, OR" in two.
  for (const part of whole.split(/\s*[;|/]\s*|\s+or\s+|\s+and\s+/)) {
    // The first "<city>, <state>" pair anywhere in the part: "Hybrid, Columbus,
    // OH" and "Columbus, OH, United States" both name Columbus.
    const pieces = part.split(",").map(s => s.trim());
    for (let i = 0; i + 1 < pieces.length; i++) {
      const given = pieces[i + 1].replace(/\s+\d{5}(?:-\d{4})?$/, "").replace(/\./g, "").trim();
      if (!/^[A-Za-z ]{2,24}$/.test(given)) continue;
      const state = STATES[given.toUpperCase()] ? given.toUpperCase() : STATE_BY_NAME.get(given.toLowerCase());
      const city = pieces[i].replace(/^(hybrid|on-?site|in-?office)\b[\s:\u2013\u2014-]*/i, "").replace(/\s+/g, " ").trim();
      if (!state || city.length > 40 || !/\p{L}{2}/u.test(city)) continue;
      found.push({ city, state, name: `${city}, ${state}`, key: `${cityKey(city)}, ${state.toLowerCase()}` });
      break;
    }
  }
  return found;
}

/**
 * The U.S. city a location names (the first, when it names several), or null.
 * A place with no recognisable state gets no location research: the sources
 * (cost-of-living indexes, school ratings, distances) are per U.S. city.
 * @returns {{city:string, state:string, name:string, key:string}|null}  key is the cache key
 */
export const parseMetro = loc => metrosIn(loc)[0] || null;

// A city typed all in lower case ("omaha", "winston-salem") with a capital
// on each word. The cost-of-living line names the home city, and the gate
// reads the capital as what makes a word a city's name: written as typed,
// every form of the line would be refused, and no role would ever get one.
const shownCity = city => (/\p{Lu}/u.test(city) ? city : city.replace(/(^|[\s-])(\p{Ll})/gu, (_, sep, ch) => sep + ch.toUpperCase()));

/**
 * The city the user lives in (profile.based_in), as the research writes it
 * and Gate G checks it: parseMetro's reading, with a city typed all in lower
 * case shown with capitals. Its cache key is parseMetro's. null for anything
 * that is not a U.S. city.
 */
export function homeMetro(home) {
  const m = parseMetro(home);
  if (!m) return null;
  const city = shownCity(m.city);
  return city === m.city ? m : { ...m, city, name: `${city}, ${m.state}` };
}

// The user's home city, from profile.based_in or a city already read from it.
// Anything that is not a U.S. city is no home city: there is nothing for the
// research to compare with, so the gate asks for no comparison.
const homeOf = home => {
  try {
    if (home && typeof home === "object" && typeof home.city === "string" && typeof home.state === "string") {
      return homeMetro(`${home.city}, ${home.state}`);
    }
    return homeMetro(home);
  } catch { return null; }
};

// Which bedroom count a housing string carries, written the way the research
// writes it: "3BR", and "5+BR" for five, which means five or more.
export const bedroomsLabel = n => (n >= 5 ? "5+" : String(n));

// ---------- Gate G: what each location string must carry ----------

// Hedge vocabulary: language that sounds researched and decides nothing.
// Kept deliberately broad — grading against the shape is what makes that safe.
// "well-connected" stays on the list even though the airport field is meant
// to say how good a hub it is: next to a real nonstop count it is a warning about wording, and
// with no figure at all it is the whole problem.
const HEDGE = /\b(broadly|roughly|generally|relatively|fairly|reasonably|near the|around the|about average|mid-?market|attainable|affordable|expensive|well[- ]connected|good schools?|strong schools?|nearby|close by|not far|decent|solid|comparable)\b/i;
// A comparative naming another job's metro belongs in `why`, not the field
// (it's a Gate D carryover as well as a Gate G one). Deliberately does NOT
// include bare "vs" — `col` is *required* to read "+4% vs Omaha 87.9" when
// the user has a home city, and an earlier version of this pattern failed the
// format it was enforcing. Cased per-alternative rather than with /i for the
// same reason: the capital is the proper-noun anchor, so a blanket /i would
// match any letter and the check would fire on everything.
const COMPARATIVE = /\b([Uu]nlike|[Cc]ompared to|[Ff]ar below|[Ff]ar above|[Cc]heaper than|[Pp]ricier than)\s+(the\s+)?\p{Lu}/u;
// "Jul 2026" · "July 2026" · "2026-07" · "Q2 2026". Required on the three
// fields that go stale — the staleness rule reads this stamp to decide what to
// refresh, so an unstamped figure is not merely untidy, it is unmaintainable.
const MONTH = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+20\d\d\b|\b20\d\d-(0[1-9]|1[0-2])\b|\bQ[1-4]\s*20\d\d\b/i;
const DISTANCE = /\b\d+(\.\d+)?\s*[-‐-―]?\s*(mi|mile|miles|km|min|mins|minute|minutes)\b/i;
// Three capitals is not an IATA code by itself. These are the ones that
// actually turn up in airport prose and would otherwise wave it through.
const NOT_IATA = /^(TSA|FAA|USA|USD|EST|CST|MST|PST|EDT|CDT|MDT|PDT|YOY|MIN|MAX|AND|THE|VIA|NON)$/;
const hasIATA = v => (v.match(/\b[A-Z]{3}\b/g) || []).some(c => !NOT_IATA.test(c));
// The comparison with the city the user lives in: "+4% vs Omaha 87.9", or
// "the Omaha baseline" for a role in that city. A named place followed by its
// index — cased, because the capital is what makes it a name, and in any
// alphabet ("vs San José 87.9"); the U.S. average is not a city.
const CITY = "(?!U\\.?S\\.?(?!\\p{L})|USA\\b|national\\b|average\\b)\\p{Lu}[\\p{L}\\p{M}.'’-]*(?:\\s+[\\p{L}\\p{M}.'’-]+){0,3}";
const VS_CITY = new RegExp(`\\bvs\\.?\\s+${CITY}\\s+\\d`, "u");
const HOME_CITY = new RegExp(`\\bthe\\s+${CITY}\\s+baseline\\b`, "u");
const hasHomeDelta = v => VS_CITY.test(v) || HOME_CITY.test(v);

const DOLLARS = { re: /\$\s?[\d,]+/, want: "a dollar figure" };
const STAMPED = { re: MONTH, want: "the month the figure is from" };
const bedroomShape = n => ({
  re: new RegExp(`\\b${n >= 5 ? "5\\+?" : n}\\s*-?\\s*(BR|bed|bedroom)`, "i"),
  want: n >= 5 ? "the 5-or-more-bedroom qualifier" : `the ${n}-bedroom qualifier`
});

/**
 * Gate G for one user: which `loc_` strings are checked, what each must
 * carry, the example quoted back when one is refused, and which location
 * scores need no note. Built from the setup (read leniently, so anything at
 * all is a setup) and the home city.
 *   * Only the strings the setup asks the research for are checked: cost of
 *     living and the housing its tenure asks for while affordability is on,
 *     schools and airport while on, and each of the user's places. A factor
 *     the user switched off may still hold an old string; it is not theirs to
 *     fix any more, so it is not checked.
 *   * The housing strings carry the user's bedroom count.
 *   * The cost of living is compared with the home city only when there is
 *     one: with none, the research writes no comparison and none is asked for.
 */
function gateGFor(setupRaw, homeRaw) {
  const setup = readSetup(setupRaw);
  const { metro } = factorsOf(setup);
  const home = homeOf(homeRaw);
  const { bedrooms, tenure } = setup.housing;
  const br = bedroomsLabel(bedrooms);
  const shape = {}, example = {}, lsOf = {};
  const add = (key, rules, sample, score) => { shape[key] = rules; example[key] = sample; lsOf[key] = score; };
  for (const f of metro) {
    if (f.key === "affordability" && f.kind === "builtin") {
      add("col", [
        // A cost-of-living index against US=100. Band 30-399 — wide enough
        // for Beckley WV (~78) and Manhattan (~230) without matching a year.
        { re: /\b([3-9]\d|[1-3]\d\d)(\.\d+)?\b/, want: "a cost-of-living index (U.S.=100)" },
        // With a home city, an index with no delta against it has nothing to
        // rank it by, which is the whole complaint this gate answers.
        ...(home ? [{ test: hasHomeDelta, want: "the delta vs the city you live in" }] : []),
        STAMPED
      ], home
        ? `COL 91.8 (US=100); +4% vs ${home.city} 87.9 — BestPlaces Jul 2026`
        : "COL 91.8 (US=100) — BestPlaces Jul 2026", "affordability");
      if (tenure !== "buy") {
        add("rent", [DOLLARS, bedroomShape(bedrooms), STAMPED],
          `${br}BR median $2,780/mo — Columbus metro, Zillow Jun 2026`, "affordability");
      }
      if (tenure !== "rent") {
        add("buy", [DOLLARS, bedroomShape(bedrooms), STAMPED],
          `${br}BR median $535K; ~$3,250/mo PITI @6.6% — Redfin Jun 2026`, "affordability");
      }
    } else if (f.key === "schools" && f.kind === "builtin") {
      // NOT a bare \d — gateG_shape only runs on values that already contain
      // a digit, so `\d` as an alternative made this check unreachable.
      add("schools", [{ re: /\b\d+(\.\d+)?\s*(\/|of)\s*10\b|\b[A-F][+-]\b|\bNiche\s+[A-F]\b/i, want: "a numeric or letter rating" }],
        "Worthington City Schools, Niche A / GreatSchools 8 of 10", "schools");
    } else if (f.key === "airport" && f.kind === "builtin") {
      add("airport", [{ test: hasIATA, want: "an IATA code" }, { re: DISTANCE, want: "a distance or drive time" }],
        "CMH 12 mi / 14 min; ~55 nonstop destinations", "airport");
    } else if (f.kind === "place") {
      add(f.key, [{ re: DISTANCE, want: "a distance or drive time" }],
        `The nearest one, 3.1 mi / 9 min${f.also ? `; ${f.also.label} 24 mi` : ""} — ${f.site || "example.org"}`, f.key);
    }
  }
  const fields = Object.keys(shape);
  return {
    fields, example, lsOf,
    // Scores that need no why note: a switched-off factor's, and those the
    // user types by hand for a factor of their own.
    noNote: new Set([...setup.off, ...setup.custom.filter(f => f.kind === "manual").map(f => f.key)]),
    // What a string is missing, one requirement at a time, so the message can
    // name the one rather than just saying "wrong shape".
    missingFrom: (k, v) => shape[k].filter(c => !(c.test ? c.test(v) : c.re.test(v))).map(c => c.want)
  };
}

// The checks are also called one at a time (the tests do), so each finds its
// configuration from what it was given; runChecks builds it once per role.
const gateGOf = ctx => ctx?.gateG || gateGFor(ctx?.setup, ctx?.home);

// ---------- the checks ----------
// Each is (job, ctx?) → null (pass) or { level, gate, msg, fix? }. `fix`
// mutates a copy. `ctx.now` is the clock, for the one check that measures time;
// every check also works called with the job alone.
const CHECKS = [
  // ---- Gate B: provenance ----
  function gateB_sourceRequired(j) {
    if (!j.salary || /^tbd$/i.test(j.salary.trim())) return null;
    if (j.salarySource === "posted" || j.salarySource === "estimate") return null;
    // Repairable: the salary text itself usually says which it is.
    const looksEstimate = /\(est\.?\)/i.test(j.salary) || !j.salaryQuote;
    return {
      level: "error", gate: "B",
      msg: `salary "${j.salary}" has no salarySource`,
      fix: o => {
        if (looksEstimate) {
          o.salarySource = "estimate";
          markEstimate(o);
        } else o.salarySource = "posted";
      }
    };
  },
  function gateB_postedNeedsQuote(j) {
    if (j.salarySource !== "posted") return null;
    if (j.salaryQuote && String(j.salaryQuote).trim()) return null;
    return {
      level: "error", gate: "B",
      msg: `salarySource "posted" with no verbatim salaryQuote`,
      fix: o => { o.salarySource = "estimate"; markEstimate(o); }
    };
  },
  function gateB_quoteMatchesSalary(j) {
    if (j.salarySource !== "posted" || !j.salaryQuote || !j.salary) return null;
    const q = money(j.salaryQuote), s = money(j.salary);
    if (!q.length || !s.length) return null;
    // Tolerate rounding to whole thousands (the list shows $67K for $67,000).
    const near = (a, b) => Math.abs(a - b) <= Math.max(1000, b * 0.02);
    const ok = s.every(n => q.some(m => near(n, m)));
    return ok ? null : {
      level: "error", gate: "B",
      msg: `salary "${j.salary}" doesn't match its quote "${j.salaryQuote}"`
    };
  },
  function gateB_estimateNeedsWhy(j) {
    if (j.salarySource !== "estimate") return null;
    const w = j.why?.comp;
    if (w && String(w.note || "").trim()) return null;
    return { level: "error", gate: "B", msg: `estimated salary with no why.comp note` };
  },
  function gateB_estimateMarked(j) {
    if (j.salarySource !== "estimate" || !j.salary) return null;
    return /\(est\.?\)/i.test(j.salary) ? null : {
      level: "warn", gate: "B",
      msg: `estimate not marked "(est.)" in salary`,
      fix: markEstimate
    };
  },

  // ---- Gate B2: the field is a figure, not an essay ----
  function gateB2_length(j) {
    // String(): a salary stored as a number has no .length, and the script
    // reported it as "salary is undefined chars".
    const n = String(j.salary ?? "").length;
    if (!j.salary || n < 40) return null;
    return {
      level: "error", gate: "B2",
      msg: `salary is ${n} chars (max 40) — reasoning belongs in why.comp`
    };
  },
  function gateB2_noProse(j) {
    if (!j.salary) return null;
    return /[;:]|\b(because|adjusted|national|band|not stated)\b/i.test(j.salary)
      ? { level: "warn", gate: "B2", msg: `salary contains prose: "${j.salary}"` }
      : null;
  },

  // ---- Gate C: "posted" only from an employer/ATS domain ----
  function gateC_primarySource(j) {
    if (j.salarySource !== "posted") return null;
    const url = j.sources?.find(s => /posting/i.test(s.name || ""))?.url || j.link;
    if (!url) return { level: "warn", gate: "C", msg: `salarySource "posted" with no link to check` };
    return isPrimary(url) ? null : {
      level: "error", gate: "C",
      msg: `"posted" range sourced from a non-primary domain (${host(url) || url})`,
      fix: o => { o.salarySource = "estimate"; markEstimate(o); }
    };
  },

  // ---- Gate E: title fidelity ----
  function gateE_noClarifier(j) {
    if (!j.role) return null;
    return /\((manufacturing|process|mfg|hardware|r&d|senior|jr)\)\s*$/i.test(j.role)
      ? { level: "warn", gate: "E", msg: `role has an appended clarifier: "${j.role}" — use fit instead` }
      : null;
  },

  // ---- Gate G: location fields are data, not prose ----
  //
  // Same failure as Gate B2, one field over. The `loc_` strings (cost of
  // living, rent, buy, schools, airport and each place of the user's own)
  // render in a fixed-width key/value grid and are Compare-finalists rows —
  // they exist so two metros can be ranked against each other. Left to
  // prose, an entry reads "runs near the U.S. average", "broadly mid-market
  // for a metro of its size", "affordable on one income": three fields, zero
  // numbers, nothing another city can be compared against. With no format
  // given, the fields filled with impressions. Gate G gives the format; this
  // is the check.
  //
  // NOTE ON LEVELS. "Contains a digit" is far too weak to be the only error —
  // "broadly mid-market for a metro of its size in 2026" passes it. So SHAPE
  // demands the specific tokens each field is supposed to carry, and a stray
  // year buys nothing.
  //
  // Hedge wording is graded against SHAPE rather than judged alone. A first cut
  // made any hedge word a hard error and thereby rejected correct, sourced
  // values — "CMH 12 mi / 14 min; ~55 nonstops, well-connected hub" failed on
  // "well-connected", which is the ordinary English for the "hub quality"
  // that very field is *meant* to report. A gate that fails the phrasing it
  // demands teaches people to route around it. So: hedge + no figure = prose,
  // which is an error; hedge + a real figure = loose wording, which is a warning.
  ...(() => {
    const val = (j, k) => String(j.loc_?.[k] ?? "").trim();
    const list = ks => `loc_.${ks.join(", loc_.")}`;
    const shapeOK = (g, j, k) => { const v = val(j, k); return !!v && /\d/.test(v) && !g.missingFrom(k, v).length; };

    return [
      function gateG_needsFigure(j, ctx) {
        const g = gateGOf(ctx);
        const bad = g.fields.filter(k => val(j, k) && !/\d/.test(val(j, k)));
        return bad.length ? {
          level: "error", gate: "G",
          msg: `${list(bad)} carr${bad.length > 1 ? "y" : "ies"} no figure — ` +
               `e.g. ${bad.map(k => `${k}: "${g.example[k]}"`).join(" · ")}`
        } : null;
      },
      function gateG_shape(j, ctx) {
        const g = gateGOf(ctx);
        const bad = g.fields
          .map(k => ({ k, v: val(j, k) }))
          .filter(({ v }) => v && /\d/.test(v))
          .map(({ k, v }) => ({ k, want: g.missingFrom(k, v) }))
          .filter(({ want }) => want.length);
        return bad.length ? {
          level: "error", gate: "G",
          msg: bad.map(({ k, want }) =>
            `loc_.${k} is missing ${want.join(" and ")} — e.g. "${g.example[k]}"`).join(" · ")
        } : null;
      },
      function gateG_length(j, ctx) {
        const g = gateGOf(ctx);
        const long = g.fields.filter(k => val(j, k).length > 120);
        return long.length ? {
          level: "error", gate: "G",
          msg: long.map(k => `loc_.${k} is ${val(j, k).length} chars (max 120) — the reasoning belongs in why.${g.lsOf[k]}`).join(" · ")
        } : null;
      },
      // The target is 80 characters and the hard cap 120. Warn in the gap so the drift
      // back toward prose is visible before it clips the table.
      function gateG_lengthTarget(j, ctx) {
        const over = gateGOf(ctx).fields.filter(k => { const n = val(j, k).length; return n > 80 && n <= 120; });
        return over.length ? {
          level: "warn", gate: "G",
          msg: over.map(k => `loc_.${k} is ${val(j, k).length} chars (target 80)`).join(" · ")
        } : null;
      },
      function gateG_hedgeProse(j, ctx) {
        const g = gateGOf(ctx);
        const bad = g.fields.filter(k => HEDGE.test(val(j, k)) && !shapeOK(g, j, k));
        return bad.length ? {
          level: "error", gate: "G",
          msg: `${list(bad)} read${bad.length > 1 ? "" : "s"} as impression, not measurement: ` +
               bad.map(k => `"${val(j, k).slice(0, 60)}"`).join(" · ")
        } : null;
      },
      function gateG_hedgeWording(j, ctx) {
        const g = gateGOf(ctx);
        const loose = g.fields.filter(k => HEDGE.test(val(j, k)) && shapeOK(g, j, k));
        return loose.length ? {
          level: "warn", gate: "G",
          msg: `${list(loose)} carries its figure but hedges around it — trim the adjective or move it to why.${g.lsOf[loose[0]]}`
        } : null;
      },
      // Error, not warn: a cross-metro mention breaks Gate D as well as
      // Gate G, and gates are hard.
      function gateG_comparative(j, ctx) {
        const cmp = gateGOf(ctx).fields.filter(k => COMPARATIVE.test(val(j, k)));
        return cmp.length ? {
          level: "error", gate: "G",
          msg: `${list(cmp)} compares against another metro — move it to the why note (Gate D)`
        } : null;
      },
      // Location scores escaped why_coverage entirely: they live in loc_.ls,
      // not scores, so nothing was checking that they explained themselves.
      // Number(), not Number.isFinite() on the raw value — the agent writes JSON
      // over REST and a quoted "7" is a score, not an absence.
      //
      // Two kinds of score need no note: one the user types per city for a
      // factor of their own (there is nothing researched to explain), and the
      // old score of a factor they switched off (it no longer counts). A key
      // the setup does not know still does: nothing says it is the user's.
      function gateG_locWhyCoverage(j, ctx) {
        const g = gateGOf(ctx);
        const ls = j.loc_?.ls || {};
        const missing = Object.keys(ls)
          .filter(k => !g.noNote.has(k))
          .filter(k => Number(ls[k]) > 0)
          .filter(k => !j.why?.[k] || !String(j.why[k].note || "").trim());
        return missing.length ? {
          level: "error", gate: "G",
          msg: `location score with no why note: ${missing.join(", ")}`
        } : null;
      }
    ];
  })(),

  // ---- scoring hygiene: every score explains itself ----
  function why_coverage(j) {
    const scored = Object.keys(j.scores || {});
    const missing = scored.filter(k => !j.why?.[k] || !String(j.why[k].note || "").trim());
    return missing.length ? {
      level: "warn", gate: "§7",
      msg: `scored without a why note: ${missing.join(", ")}`
    } : null;
  },

  // ---- review lane integrity ----
  function lane_valid(j) {
    return LANES.includes(j.listing || "active") ? null : {
      level: "error", gate: "lane", msg: `unknown listing "${j.listing}"`,
      fix: o => { o.listing = "active"; }
    };
  },
  function review_hasReason(j) {
    if (j.listing !== "review") return null;
    return (j.review?.reasons || []).length ? null : {
      level: "error", gate: "lane",
      msg: `in the review lane with no reason — the user can't act on "needs your call" with no "why"`
    };
  },
  function review_notStuck(j, ctx) {
    if (j.listing !== "review" || !j.review?.since) return null;
    const days = (toMs(ctx?.now) - Date.parse(j.review.since)) / 86400000;
    return days > 45 ? {
      level: "warn", gate: "lane",
      msg: `has been awaiting a decision for ${Math.round(days)} days`
    } : null;
  },
  function deprecated_hasReason(j) {
    if (j.listing !== "deprecated") return null;
    return String(j.deprecatedReason || "").trim() ? null : {
      level: "warn", gate: "A", msg: `deprecated with no reason recorded`
    };
  }
];

// ---------- run ----------
// One check throwing (a malformed job — a number where a string belongs) must
// not hide what the other checks have to say about it.
//
// Nor may it count as a pass. The script swallowed the throw as "nothing
// found", which made a malformed field a way PAST a gate: a "posted" salary
// whose sources list held a null skipped Gate C entirely and was written as
// fact, Indeed link and all. A check that could not run is a hard failure of
// its own gate, so the role goes to the review lane instead.
const gateOf = name => {
  const m = /^gate([A-Z]\d?)_/.exec(name);
  if (m) return m[1];
  if (/^(lane|review)_/.test(name)) return "lane";
  if (/^deprecated_/.test(name)) return "A";
  return "§7";
};
const UNCHECKABLE = "one of this role's details is not in the form Job Hound expects, so it could not be checked";
// Checks that only ever warn. One of them failing to run is a warning too: a
// check that could never have stopped the role must not start stopping it.
// A check missing from this list fails closed, which is the safe default for
// one added later.
const WARN_ONLY = new Set([
  "gateB_estimateMarked", "gateB2_noProse", "gateE_noClarifier", "gateG_lengthTarget",
  "gateG_hedgeWording", "why_coverage", "review_notStuck", "deprecated_hasReason"
]);

const runChecks = (job, ctx) => {
  if (!job || typeof job !== "object" || Array.isArray(job)) {
    return [{ level: "error", gate: "lane", msg: "this entry is not a role, so none of the checks could run", check: "job" }];
  }
  const found = [];
  const failedGates = new Set();
  // Gate G's configuration once per role rather than once per check. Built
  // from a setup read leniently, so it cannot fail; if it somehow did, the
  // defaults stand in rather than every Gate G check reading as uncheckable.
  let gateG;
  try { gateG = gateGFor(ctx?.setup, ctx?.home); } catch { gateG = gateGFor(undefined, null); }
  ctx = { ...ctx, gateG };
  for (const c of CHECKS) {
    try {
      const f = c(job, ctx);
      if (f) found.push(f);
    } catch {
      // One finding per gate and level: three checks tripping over the same
      // bad field say the same thing.
      const gate = gateOf(c.name);
      const level = WARN_ONLY.has(c.name) ? "warn" : "error";
      if (failedGates.has(`${gate}|${level}`)) continue;
      failedGates.add(`${gate}|${level}`);
      found.push({ level, gate, msg: UNCHECKABLE, check: c.name });
    }
  }
  return found;
};

/**
 * Every finding for one job.
 * @param {object} job
 * @param {{now?: Date|number|(() => Date), setup?: object, home?: string|object}} [opts]
 *   the clock (defaults to the wall clock), the user's setup row and home city
 *   (profile.based_in); see the top of this file
 * @returns {Array<{level:"error"|"warn", gate:string, msg:string, fix?:Function}>}
 */
export function checkJob(job, opts = {}) {
  return runChecks(job, { now: opts?.now, setup: opts?.setup, home: opts?.home });
}

/** Only the hard failures — the ones a gate exists to stop. */
export function gateErrors(job, opts = {}) {
  return checkJob(job, opts).filter(f => f.level === "error");
}

/**
 * A job that fails a hard gate must not be written into the list as fact. It
 * goes to the review lane instead, with this as the reason.
 * @returns {{code:"ambiguous-field", detail:string, src:string}|null}
 */
export function gateReviewReason(job, opts = {}) {
  const errors = gateErrors(job, opts);
  if (!errors.length) return null;
  return {
    code: "ambiguous-field",
    detail: errors.map(f => `Gate ${f.gate}: ${f.msg}`).join(" | ").slice(0, 300),
    src: job.link || ""
  };
}

/**
 * Repair what is safely repairable, on a COPY. The copy is stamped, and the
 * repair is recorded in its dataHistory.
 * @returns {{job:object, repaired:Array, remaining:number}|null}
 *          null when nothing about the job is repairable. `remaining` is the
 *          number of hard failures still standing on the repaired copy.
 */
export function repairJob(job, opts = {}) {
  const fixable = checkJob(job, opts).filter(f => f.fix);
  if (!fixable.length) return null;
  const copy = JSON.parse(JSON.stringify(job));
  fixable.forEach(f => f.fix(copy));
  copy.updated_at = isoNow(opts.now);
  copy.dataHistory = [...(copy.dataHistory || []), {
    date: utcDay(opts.now), field: "gate-repair",
    from: "", to: "", reason: fixable.map(f => `Gate ${f.gate}: ${f.msg}`).join(" | ")
  }].slice(-40);
  // Re-run the checks over the repaired copy rather than assuming a fix
  // worked. Some fixes append "(est.)" and truncate to 39 chars, which can
  // leave a different violation behind.
  return { job: copy, repaired: fixable, remaining: gateErrors(copy, opts).length };
}

/**
 * The whole pass over a list of jobs. Nothing is written and the list is not
 * changed: with `fix`, the repaired copies come back in `repairs` for the
 * caller to store.
 * @param {object[]} jobs
 * @param {{fix?: boolean, now?: Date|number|(() => Date)}} [opts]
 * @returns {{rows:Array<{job:object, found:Array}>, errors:number, warns:number, repairable:number, unfixed:number, repairs:object[]}}
 */
export function validateJobs(jobs, opts = {}) {
  const rows = [];
  const repairs = [];
  // job → error count after its repairs applied. Keyed by the job itself, not
  // its id: two jobs with no id (or the same one) shared an entry, and the
  // second job's unrepairable errors were reported as the first job's.
  const remaining = new Map();
  for (const j of jobs || []) {
    const found = checkJob(j, opts);
    if (!found.length) continue;
    rows.push({ job: j, found });
    if (opts.fix) {
      const r = repairJob(j, opts);
      if (r) {
        repairs.push(r.job);
        remaining.set(j, r.remaining);
      }
    }
  }

  const count = pick => rows.reduce((n, r) => n + r.found.filter(pick).length, 0);
  const errors = count(f => f.level === "error");
  const warns = count(f => f.level === "warn");
  const repairable = count(f => f.level === "error" && f.fix);
  // Errors still standing after this pass. The script used to compare the
  // error count against the number of repaired JOBS — so three jobs with two
  // fixable errors each "failed" after a completely successful repair. Gate G
  // errors are all unrepairable by construction (you cannot synthesise a rent),
  // which would have made that mismatch routine.
  const unfixed = rows.reduce((n, r) => n + (
    remaining.has(r.job)
      ? remaining.get(r.job)
      : r.found.filter(f => f.level === "error").length
  ), 0);

  return { rows, errors, warns, repairable, unfixed, repairs };
}

// Exported so the gates can be unit-tested one at a time (see
// test/domain/gates.test.mjs).
export { CHECKS };
