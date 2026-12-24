// Shared by the enrich tests. Not a test file itself (no ".test." in the name).
//
// A "world" is everything enrich.mjs is handed: a real store on a ":memory:"
// database (holding the user's setup), a clock the test moves by hand, a
// stand-in for the model that records what it was asked, a stand-in for the
// network, and a task that keeps its progress lines. Nothing here reaches a
// real model or the real network.
//
// The city schema is built per setup (enrich-prompts.mjs metroSchema), so a
// fake answer is routed by what its prompt asks about, never by which schema
// object it carries, and every fixture is written in full and then cut to the
// schema it is answering (fitTo) — as the real runtime would refuse a block
// the schema does not have, a fixture that is missing one the schema asks for
// still fails.
import { validateJsonSchema } from "@job-hound/agent-runtime";
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";

export const DAY = 86400000;
export const HOUR = 3600000;

/** Which research a recorded model call was, from what its prompt opens with. */
export const kindOf = req => {
  const prompt = typeof req?.prompt === "string" ? req.prompt : "";
  return prompt.startsWith("EMPLOYER: ") ? "culture" : prompt.startsWith("CITY: ") ? "metro" : "correction";
};

// ---------- the setup the tests run with ----------
// Three bedrooms, renting and buying, every built-in factor on, and one place
// of the user's own: a climbing gym, with an outdoor crag as its second place.
// Three bedrooms is the size the housing tables are written for (a ratio of 1),
// and the place bands are fixed reference bands, so the scores these tests pin
// come straight from the tables.

/** A place's distance bands: [miles up to, score]. Made up for the tests, and unlike any reach's defaults (domain/setup.mjs REACH). */
export const NEAR_BANDS = [[0.5, 10], [1.5, 9], [3, 8], [5, 7], [8, 6], [12, 5], [20, 4], [30, 3], [50, 2]];
/** The second place's distance bands. */
export const SECOND_BANDS = [[8, 10], [15, 9], [25, 8], [40, 7], [60, 6], [90, 5], [120, 4], [180, 3], [240, 2]];

export const GYM = {
  key: "gym", kind: "place", label: "Climbing gym", look_for: "the nearest indoor climbing gym",
  site: "", reach: "near", bands: NEAR_BANDS,
  also: { label: "crag", look_for: "the nearest outdoor climbing crag", reach: "region", bands: SECOND_BANDS }
};
export const SETUP = { v: 1, housing: { bedrooms: 3, tenure: "both" }, off: [], custom: [GYM], packs: [] };
/** A setup with `over` on top of the tests' one: `setupWith({ off: ["airport"] })`. */
export const setupWith = (over = {}) => ({ ...SETUP, ...over });

/** The city the tests' user lives in, for the cost-of-living comparison. */
export const HOME = { based_in: "Omaha, NE" };

/**
 * A fixture cut to a schema: every object keeps only the properties the
 * schema has. What the schema asks for and the fixture lacks stays missing,
 * so the validation below still refuses it.
 */
export function fitTo(schema, value) {
  if (!schema || typeof schema !== "object" || value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (!schema.properties || typeof schema.properties !== "object") return value;
  return Object.fromEntries(Object.keys(schema.properties).filter(k => Object.hasOwn(value, k)).map(k => [k, fitTo(schema.properties[k], value[k])]));
}

export function makeTask({ model } = {}) {
  const ac = new AbortController();
  return {
    lines: [], costUsd: 0, options: model ? { model } : {},
    signal: ac.signal, abort: () => ac.abort(new Error("cancelled")),
    log(line) { this.lines.push(String(line)); }
  };
}

/**
 * @param {object} [o]
 * @param {string} [o.start]   the clock's first instant
 * @param {(req: object, kind: string) => any} [o.answer]  what the model says; may throw
 * @param {(url: string) => any} [o.page]  what the network returns for a URL (see `reply`)
 * @param {object|null} [o.setup]  the setup row stored for the user (null: none stored)
 */
export function makeWorld({ start = "2026-12-08T10:00:00.000Z", answer = () => ({}), page = () => null, setup = SETUP } = {}) {
  let ms = Date.parse(start);
  const now = () => new Date(ms);
  const db = openDb(":memory:");
  const storeLog = [];
  const store = createStore(db, { now, log: line => storeLog.push(line) });
  if (setup != null) store.setSetting("setup", setup);
  const calls = [];
  const llm = {
    async structured(req) {
      calls.push(req);
      const data = fitTo(req.schema, await answer(req, kindOf(req)));
      // A fixture that does not fit the schema would be testing nothing: the
      // real runtime refuses such an answer before a pipeline ever sees it.
      const check = validateJsonSchema(data, req.schema);
      if (!check.ok) throw new Error(`test fixture does not match the schema: ${check.errors.join("; ")}`);
      return { data, costUsd: 0.01, provider: "", model: "" };
    }
  };
  const fetched = [];
  const fetch = async url => {
    fetched.push(String(url));
    const r = await page(String(url));
    return r || reply(404, "not found");
  };
  const world = {
    ctx: { store, llm, now, fetch, log: () => {} },
    store, calls, fetched, storeLog,
    task: makeTask(),
    asked: kind => calls.filter(c => kindOf(c) === kind).length,
    advance(amount) { ms += amount; },
    close() { closeDb(db); }
  };
  return world;
}

/** A fetch Response stand-in: the parts posting.mjs reads. */
export const reply = (status, body, url = "") => ({
  ok: status >= 200 && status < 300, status, url,
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
  text: async () => (typeof body === "string" ? body : JSON.stringify(body))
});

// ---------- fixtures ----------

export const LINK = "https://careers.acme.com/jobs/123";

/** A role as the search hands it to enrichJob: pay and fit scored, nothing else. It passes every gate. */
export const baseJob = (over = {}) => ({
  id: "ag-acme1", company: "Acme, Inc.", role: "Process Engineer", loc: "Columbus, OH", link: LINK,
  salary: "$67K–$98K (posted)", salaryQuote: "$67,000 - $98,000 USD", salarySource: "posted",
  level: "Mid", itar: false,
  scores: { comp: 5, rolefit: 8 },
  why: {
    comp: { note: "Posted \"$67,000 - $98,000 USD\" vs your target band.", src: LINK },
    rolefit: { note: "HACCP and CIP overlap; no gap in level.", src: LINK }
  },
  source: "agent", listing: "active", foundDate: "2026-12-08", verifiedAt: "2026-12-08",
  sources: [{ name: "Employer posting", url: LINK }],
  dataHistory: [],
  ...over
});

const GLASSDOOR = "https://www.glassdoor.com/Reviews/Acme-Reviews-E1.htm";
const none = () => ({ score: null, evidence: "", url: "" });

/** What the employer research finds for Acme: two sub-ratings and three judged factors. */
export const acme = (over = {}) => ({
  found: true, employer: "Acme",
  workLife: { rating: 3.8, reviews: 412, source: "Glassdoor", url: GLASSDOOR },
  careerOpportunities: { rating: 3.2, reviews: 412, source: "Glassdoor", url: GLASSDOOR },
  wlb: none(),
  turnover: { score: 6, evidence: "Cut 8% of staff in March 2025, though median tenure on its team page is over four years.", url: "https://news.example.com/acme-layoffs-2025" },
  pace: { score: 7, evidence: "About 300 people with three layers between engineers and the CEO, per its own org page.", url: "https://www.acme.com/about/team" },
  mobility: none(),
  raise: none(),
  springboard: { score: 8, evidence: "Alumni founded four venture-backed hardware companies since 2020.", url: "https://www.example.org/acme-alumni" },
  startup: none(),
  ...over
});

/** An employer nothing is published about. */
export const nobody = () => ({
  found: false, employer: "",
  workLife: { rating: null, reviews: null, source: "", url: "" },
  careerOpportunities: { rating: null, reviews: null, source: "", url: "" },
  wlb: none(), turnover: none(), pace: none(), mobility: none(), raise: none(), springboard: none(), startup: none()
});

/** What the research finds for the tests' gym in Columbus, and its second place. */
export const gymIn = (over = {}) => ({
  name: "Northside Climbing", miles: 3.1, minutes: 9, url: "https://gyms.example.org/columbus/northside",
  also: { name: "Clear Creek crag", miles: 24 },
  ...over
});
/** A place nothing was found for. */
export const noPlace = () => ({ name: "", miles: null, minutes: null, url: "", also: { name: "", miles: null } });

/**
 * What the location research finds for Columbus, OH: the examples
 * validate-jobs.mjs quotes for Gate G (the shape each location field must
 * have), as figures. Written in full (every block, the gym's included):
 * the model stand-in cuts it to whatever the setup's schema asks for.
 */
export const metroFacts = (over = {}) => ({
  found: true,
  col: { index: 91.8, baselineIndex: 87.9, source: "BestPlaces", url: "https://www.bestplaces.net/cost_of_living/city/ohio/columbus", asOf: "2026-07" },
  rent: { amount: 2224, bedrooms: "3", statistic: "median", area: "Columbus metro", source: "Zillow", url: "https://www.zillow.com/rental-manager/market-trends/columbus-oh/", asOf: "2026-06" },
  buy: { amount: 428000, bedrooms: "3", kind: "sale", listings: null, source: "Redfin", url: "https://www.redfin.com/city/4664/OH/Columbus/amenity/3+bedrooms", asOf: "2026-06" },
  places: { gym: gymIn() },
  schools: {
    district: "Columbus City Schools", nicheGrade: "B", greatSchools: 7,
    otherOptions: "Several charter schools and private schools operate in the city", url: "https://www.niche.com/k12/d/columbus-city-schools-oh/"
  },
  airport: { iata: "CMH", name: "John Glenn Columbus International", miles: 12, minutes: 14, nonstops: 55, hub: "", url: "https://flycolumbus.com/nonstop-destinations/" },
  ...over
});

/** A city nothing could be found for. */
export const nowhere = () => ({
  found: false,
  col: { index: null, baselineIndex: null, source: "", url: "", asOf: "" },
  rent: { amount: null, bedrooms: "", statistic: "", area: "", source: "", url: "", asOf: "" },
  buy: { amount: null, bedrooms: "", kind: "", listings: null, source: "", url: "", asOf: "" },
  places: { gym: noPlace() },
  schools: { district: "", nicheGrade: "", greatSchools: null, otherOptions: "", url: "" },
  airport: { iata: "", name: "", miles: null, minutes: null, nonstops: null, hub: "", url: "" }
});

/** The usual model stand-in: Acme for an employer, Columbus for a city. */
export const research = (req, kind) => (kind === "culture" ? acme() : metroFacts());

/** Freeze a job all the way down, so any write to the input fails loudly. */
export function frozen(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(frozen);
  }
  return value;
}
