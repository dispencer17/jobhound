// pipelines/enrich.mjs — the parts that need no model at all: the fixed bands
// that turn a researched figure into a 1–10, the Gate G strings composed from
// the figures, and the small readers (which city, which employer, how old).
//
// THE MODEL READS, THE CODE SCORES. Every score asserted here is worked out in
// code from numbers; the edges are pinned one by one, so moving a band is a
// visible decision rather than a drift.
//
// Run: node --test "apps/server/test/pipelines/enrich-*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  BANDS, bandOf, bandIn, housingBands, MIN_REVIEWS, scoreAffordability, scoreSchools, scorePlace, scoreAirport, scoreRating, scoreNicheGrade,
  describeCulture, describeMetro, parseMetro, companyKey, isRemote, stampedMonth, locationStale, researchMark
} from "../../src/pipelines/enrich.mjs";
import { CULTURE_SCHEMA, CULTURE_SYSTEM, metroSchema, metroSystem, CORRECTION_SYSTEM, correctionSchema, POSTING_FIELDS } from "../../src/pipelines/enrich-prompts.mjs";
import { checkJob } from "../../src/domain/validate-jobs.mjs";
import { factorsOf, REACH } from "../../src/domain/setup.mjs";
import { validateJsonSchema } from "@job-hound/agent-runtime";
import { acme, metroFacts, nobody, nowhere, fitTo, gymIn, SETUP, setupWith, GYM, NEAR_BANDS, SECOND_BANDS, DAY } from "./enrich-helpers.mjs";

// The tests' place, as the research scores it: read through the setup, so
// its bands are the ones the setup gives (domain/setup.mjs factorsOf).
const placeIn = setup => factorsOf(setup).metro.find(f => f.kind === "place");
const PLACE = placeIn(SETUP);

// ---------- the bands, edge by edge ----------
// [table, the nine edges best first, "upTo" or "atLeast"]. At an edge the
// score is that row's; one step past it, the next row's; past the last, 1.
const EDGES = [
  ["colIndex", [90, 100, 110, 120, 130, 140, 155, 170, 190], "upTo"],
  ["buy3br", [280000, 360000, 440000, 520000, 600000, 720000, 880000, 1120000, 1440000], "upTo"],
  ["rent3br", [1440, 1760, 2080, 2400, 2800, 3360, 4000, 4800, 6000], "upTo"],
  ["placeMinutes", [5, 8, 12, 18, 25, 35, 45, 60, 90], "upTo"],
  ["airportMinutes", [15, 25, 35, 45, 60, 75, 90, 120, 150], "upTo"],
  ["airportMiles", [10, 18, 25, 35, 45, 60, 80, 110, 150], "upTo"],
  ["nonstops", [150, 100, 70, 50, 35, 25, 15, 8, 3], "atLeast"],
  ["rating5", [4.6, 4.3, 4.0, 3.7, 3.4, 3.1, 2.8, 2.5, 2.0], "atLeast"]
];

describe("the bands: one case per edge", () => {
  test("the edges pinned here are every row of every table — nothing untested", () => {
    assert.deepEqual(Object.keys(BANDS).sort(), EDGES.map(e => e[0]).sort());
    for (const [table, edges, kind] of EDGES) {
      assert.deepEqual(BANDS[table][kind].map(r => r[0]), edges, table);
      assert.deepEqual(BANDS[table][kind].map(r => r[1]), [10, 9, 8, 7, 6, 5, 4, 3, 2], table);
    }
  });

  for (const [table, edges, kind] of EDGES) {
    edges.forEach((edge, i) => {
      const at = 10 - i, past = 9 - i;
      const beyond = kind === "upTo" ? edge + 0.01 : edge - 0.01;
      test(`${table}: ${edge} is ${at}, ${kind === "upTo" ? "just over" : "just under"} it is ${past}`, () => {
        assert.equal(bandOf(table, edge), at);
        assert.equal(bandOf(table, beyond), past);
      });
    });
  }

  test("the far ends: the best possible figure is 10, the worst is 1", () => {
    assert.equal(bandOf("colIndex", 40), 10);
    assert.equal(bandOf("colIndex", 399), 1);
    assert.equal(bandOf("nonstops", 400), 10);
    assert.equal(bandOf("nonstops", 0), 1);
  });

  test("no figure, no score: null, NaN, text and Infinity give null, never a guess", () => {
    for (const v of [null, undefined, NaN, "91.8", Infinity, -Infinity, {}]) assert.equal(bandOf("colIndex", v), null, String(v));
  });
});

describe("the factor scores, computed from the figures", () => {
  // [inputs, expected, why]
  const AFFORDABILITY = [
    [{ colIndex: 91.8 }, 9, "index alone: its band"],
    [{ colIndex: 91.8, buy: 428000 }, 9, "(9 + 8) / 2 = 8.5, rounded half up"],
    [{ colIndex: 91.8, buy: 428000, rent: 2224 }, 8, "(9 + (8 + 7) / 2) / 2 = 8.25 — the Columbus example"],
    [{ colIndex: 104.5, buy: 572000 }, 7, "a mid-priced city: (8 + 6) / 2"],
    [{ colIndex: 113.6, buy: 488000 }, 7, "two sevens: (7 + 7) / 2"],
    [{ colIndex: 148, buy: 1000000 }, 4, "an expensive city: (4 + 3) / 2 = 3.5, rounded half up"],
    [{ colIndex: 230, rent: 7200 }, 1, "both past the last row"],
    [{ buy: 240000, rent: 1200 }, null, "no index, no score — housing alone is not the factor"],
    [{}, null, "nothing known"]
  ];
  for (const [input, expected, why] of AFFORDABILITY) {
    test(`affordability ${JSON.stringify(input)} → ${expected} (${why})`, () => assert.equal(scoreAffordability(input), expected));
  }

  // Another bedroom count scales the 3-bedroom limits by HOUSING_RATIO
  // (domain/setup.mjs): a 4-bedroom home is expected to cost 1.25 times a
  // 3-bedroom one, so $535K is a 6 for three bedrooms and an 8 for four.
  test("housing bands for another bedroom count are the 3-bedroom limits scaled, rounded to whole dollars", () => {
    assert.deepEqual(housingBands(3), { buy: BANDS.buy3br.upTo, rent: BANDS.rent3br.upTo }, "three bedrooms: the tables as they are");
    assert.deepEqual(housingBands().buy, BANDS.buy3br.upTo, "and when not given");
    assert.deepEqual(housingBands(4).buy.slice(0, 3), [[350000, 10], [450000, 9], [550000, 8]]);
    assert.deepEqual(housingBands(4).rent.slice(0, 3), [[1800, 10], [2200, 9], [2600, 8]]);
    assert.deepEqual(housingBands(2).buy.slice(0, 3), [[210000, 10], [270000, 9], [330000, 8]]);
    assert.deepEqual(housingBands(1).buy[0], [175000, 10]);
    assert.deepEqual(housingBands(5).rent.at(-1), [9375, 2]);
    for (const n of [1, 2, 3, 4, 5]) assert.deepEqual(housingBands(n).buy.map(r => r[1]), [10, 9, 8, 7, 6, 5, 4, 3, 2], String(n));
  });
  const BY_BEDROOMS = [
    [{ colIndex: 91.8, buy: 535000, bedrooms: 3 }, 8, "$535K is a 6 for three bedrooms: (9 + 6) / 2 = 7.5"],
    [{ colIndex: 91.8, buy: 535000, bedrooms: 4 }, 9, "and an 8 for four: (9 + 8) / 2 = 8.5"],
    [{ colIndex: 91.8, buy: 535000, bedrooms: 5 }, 9, "and a 9 for five or more: (9 + 9) / 2"],
    [{ colIndex: 91.8, rent: 2780, bedrooms: 2 }, 7, "$2,780 a month is a 4 for two bedrooms: (9 + 4) / 2 = 6.5"],
    [{ colIndex: 91.8, rent: 2780, bedrooms: 1 }, 6, "and a 3 for one: (9 + 3) / 2"],
    [{ colIndex: 91.8, bedrooms: 2 }, 9, "the index alone needs no bedroom count"]
  ];
  for (const [input, expected, why] of BY_BEDROOMS) {
    test(`affordability ${JSON.stringify(input)} → ${expected} (${why})`, () => assert.equal(scoreAffordability(input), expected));
  }

  test("Niche grades step down from A+ = 10; every D and F is 1; anything else is unknown", () => {
    const got = Object.fromEntries(["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "D-", "F"].map(g => [g, scoreNicheGrade(g)]));
    assert.deepEqual(got, { "A+": 10, A: 9, "A-": 8, "B+": 7, B: 6, "B-": 5, "C+": 4, C: 3, "C-": 2, "D+": 1, D: 1, "D-": 1, F: 1 });
    for (const g of ["", "a+", "E", "B++", null]) assert.equal(scoreNicheGrade(g), null, String(g));
  });

  const SCHOOLS = [
    [{ nicheGrade: "B", greatSchools: 7 }, 7, "(6 + 7) / 2 = 6.5, rounded half up"],
    [{ nicheGrade: "A+" }, 10, "grade alone"],
    [{ greatSchools: 8.4 }, 8, "GreatSchools is already out of 10"],
    [{ greatSchools: 0.4 }, 1, "clamped to the 1–10 scale"],
    [{ nicheGrade: "", greatSchools: null }, null, "no rating, no score"]
  ];
  for (const [input, expected, why] of SCHOOLS) {
    test(`schools ${JSON.stringify(input)} → ${expected} (${why})`, () => assert.equal(scoreSchools(input), expected));
  }

  const PLACE_SCORES = [
    [{ miles: 3.1, minutes: 9, alsoMiles: 24 }, 8, "miles win over minutes: (7 + 8) / 2 = 7.5 → 8"],
    [{ miles: null, minutes: 9 }, 8, "drive time when no distance, through the one minutes table"],
    [{ miles: 0.4 }, 10, "under half a mile"],
    [{ miles: 0.8 }, 9, "under a mile and a half"],
    [{ miles: 70, alsoMiles: 300 }, 1, "both past the last row"],
    [{ alsoMiles: 5 }, null, "the second place alone is not the factor"]
  ];
  for (const [input, expected, why] of PLACE_SCORES) {
    test(`a place of the user's own ${JSON.stringify(input)} → ${expected} (${why})`, () => assert.equal(scorePlace(input, PLACE), expected));
  }

  test("a place's bands are its own, or its reach's; a second distance counts only when the factor has a second place", () => {
    assert.deepEqual(PLACE.bands, NEAR_BANDS);
    assert.deepEqual(PLACE.also.bands, SECOND_BANDS);
    const plain = placeIn(setupWith({ custom: [{ key: "gym", kind: "place", label: "Climbing gym", look_for: "the nearest indoor climbing gym", reach: "town" }] }));
    assert.deepEqual(plain.bands, REACH.town, "no bands of its own: its reach's");
    assert.equal(plain.also, null);
    assert.equal(scorePlace({ miles: 12, alsoMiles: 1 }, plain), 6, "12 miles is a 6 on the town table; the second distance is ignored");
    assert.equal(scorePlace({ miles: 3 }, {}), null, "no bands at all: no score, never a guess");
    assert.equal(bandIn([[5, 10], ["x", 2]], 7), null, "rows that are not rows: no score");
  });

  const AIRPORT = [
    [{ miles: 12, minutes: 14, nonstops: 55 }, 9, "minutes win over miles: (10 + 7) / 2 = 8.5 → 9, where the miles would give (9 + 7) / 2 = 8 — the CMH example"],
    [{ miles: 12 }, 9, "distance when no drive time"],
    [{ minutes: 100, nonstops: 2 }, 2, "(3 + 1) / 2"],
    [{ nonstops: 200 }, null, "a nonstop count with no distance is not an airport you can reach"]
  ];
  for (const [input, expected, why] of AIRPORT) {
    test(`airport ${JSON.stringify(input)} → ${expected} (${why})`, () => assert.equal(scoreAirport(input), expected));
  }

  test("a review sub-rating must be a rating out of 5", () => {
    assert.equal(scoreRating(3.8), 7);
    assert.equal(scoreRating(5), 10);
    assert.equal(scoreRating(1), 1);
    for (const v of [0, 0.5, 5.1, 38, null, "3.8"]) assert.equal(scoreRating(v), null, String(v));
  });
});

describe("culture: which finding becomes a score", () => {
  test("a published sub-rating is scored in code; a judged factor keeps the model's 1–10 only with its fact and page", () => {
    const got = describeCulture(acme());
    assert.deepEqual(got.scores, { wlb: 7, turnover: 6, pace: 7, mobility: 5, springboard: 8 });
    assert.match(got.why.wlb.note, /Glassdoor reviewers rate work-life balance here 3\.8 out of 5 \(412 reviews\), which is 7\/10/);
    assert.equal(got.why.wlb.src, "https://www.glassdoor.com/Reviews/Acme-Reviews-E1.htm");
    // The model's fact, then the score it was given — so a number the user
    // types over it later can be told apart (see enrich-hardening).
    assert.equal(got.why.turnover.note, `${acme().turnover.evidence.replace(/\.$/, "")}. Scored 6/10 on that evidence.`);
    assert.equal(got.why.turnover.src, acme().turnover.url);
    for (const f of Object.keys(got.scores)) assert.deepEqual(got.sources[f], [{ name: got.sources[f][0].name, url: got.why[f].src }], f);
    // raise and startup had no evidence: they are absent, not 5.
    assert.ok(!("raise" in got.scores) && !("startup" in got.scores) && !("raise" in got.why));
  });

  test(`a sub-rating from fewer than ${MIN_REVIEWS} reviews is not a measure; the judged score is used instead`, () => {
    const few = acme({
      workLife: { rating: 4.9, reviews: MIN_REVIEWS - 1, source: "Glassdoor", url: "https://www.glassdoor.com/x" },
      wlb: { score: 4, evidence: "Reviews describe routine 60-hour weeks before launches.", url: "https://www.glassdoor.com/x" }
    });
    assert.equal(describeCulture(few).scores.wlb, 4);
    const enough = acme({ workLife: { rating: 4.9, reviews: MIN_REVIEWS, source: "Glassdoor", url: "https://www.glassdoor.com/x" } });
    assert.equal(describeCulture(enough).scores.wlb, 10);
    // A count the page does not show is not held against the rating.
    const unshown = acme({ workLife: { rating: 3.8, reviews: null, source: "Glassdoor", url: "https://www.glassdoor.com/x" } });
    assert.equal(describeCulture(unshown).scores.wlb, 7);
  });

  test("a judged score with no page, or with a label for evidence, is no score at all", () => {
    const got = describeCulture(acme({
      pace: { score: 9, evidence: "Fast-paced startup with a flat structure.", url: "" },
      springboard: { score: 9, evidence: "Prestigious", url: "https://www.example.org/x" }
    }));
    assert.ok(!("pace" in got.scores), "no page");
    assert.ok(!("springboard" in got.scores), "a label, not a fact");
  });

  test("an employer nothing is published about scores nothing", () => {
    const got = describeCulture(nobody());
    assert.deepEqual(got, { scores: {}, why: {}, sources: {} });
  });
});

describe("location: the Gate G strings, composed from the figures", () => {
  const ROLE_METRO = { city: "Columbus", state: "OH", name: "Columbus, OH", key: "columbus, oh" };
  const HOME_METRO = parseMetro("Omaha, NE");
  const describe_ = (facts, extra = {}) => describeMetro(facts, { metro: ROLE_METRO, month: "2026-12", home: HOME_METRO, setup: SETUP, ...extra });
  // The gate, configured as the research was: the same setup and home city.
  const gateG = (loc_, ctx = { setup: SETUP, home: "Omaha, NE" }) => checkJob({ loc_ }, ctx).filter(f => f.gate === "G");

  test("the Gate G examples come out of the figures, and validate-jobs has nothing to say about them", () => {
    const got = describe_(metroFacts());
    assert.deepEqual(got.fields, {
      col: "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026",
      rent: "3BR median $2,224/mo — Columbus metro, Zillow Jun 2026",
      buy: "3BR median $428K — Redfin Jun 2026",
      gym: "Northside Climbing, 3.1 mi / 9 min; crag 24 mi — gyms.example.org",
      schools: "Columbus City Schools — Niche B / GreatSchools 7/10",
      airport: "CMH 12 mi / 14 min; ~55 nonstop destinations"
    });
    assert.deepEqual(gateG(got.fields), [], "no Gate G error AND no Gate G warning");
    assert.deepEqual(got.scores, { affordability: 8, gym: 8, schools: 7, airport: 9 });
    for (const f of Object.keys(got.scores)) {
      assert.ok(got.why[f].note.length > 40, f);
      assert.match(got.why[f].src, /^https:\/\//, f);
      assert.ok(got.sources[f].length >= 1, f);
    }
    // The comparison and what the 80 characters have no room for go in the note.
    assert.match(got.why.affordability.note, /4% above Omaha's 87\.9/);
    // A place's note names it, its distance, its second place, and ends with the score.
    assert.equal(got.why.gym.note, "Northside Climbing (Climbing gym) is 3.1 mi / 9 min from the centre of Columbus. " +
      "Clear Creek crag (crag) is 24 miles away. That is 8/10 on Job Hound's fixed scale.");
    assert.equal(got.why.gym.src, "https://gyms.example.org/columbus/northside");
    // Every page is cited "<site> — <what>, <City, ST>", so a move can be told.
    assert.deepEqual(got.sources.gym, [{ name: "gyms.example.org — Climbing gym, Columbus, OH", url: "https://gyms.example.org/columbus/northside" }]);
    for (const f of Object.keys(got.why)) assert.match(got.why[f].note, /\d+\/10 on Job Hound's fixed scale/, f);
    for (const list of Object.values(got.sources)) for (const s of list) assert.match(s.name, /, Columbus, OH$/);
    assert.match(got.why.schools.note, /charter/);
  });

  test("an all-homes figure, a page with 0 listings, or an undated page are each handled by their rule", () => {
    const got = describe_(metroFacts({
      rent: { ...metroFacts().rent, bedrooms: "all" },
      buy: { ...metroFacts().buy, kind: "listing", listings: 0 }
    }));
    assert.ok(!("rent" in got.fields), "an all-sizes rent is the wrong statistic");
    assert.ok(!("buy" in got.fields), "a median over 0 listings is not usable");
    // The score then rests on the index alone, and says so.
    assert.equal(got.scores.affordability, 9);
    assert.match(got.why.affordability.note, /No 3-bedroom housing figure was found/);

    const undated = describe_(metroFacts({ buy: { ...metroFacts().buy, kind: "listing", listings: 31, asOf: "" } }));
    assert.equal(undated.fields.buy, "3BR median listing $428K (n=31) — Redfin Dec 2026", "dated by the month it was read");
    assert.deepEqual(gateG(undated.fields), []);
  });

  test("the user's own city is the baseline of itself", () => {
    const got = describe_(metroFacts({ col: { ...metroFacts().col, index: 104.5, baselineIndex: null } }), { metro: HOME_METRO });
    assert.equal(got.fields.col, "COL 104.5 (US=100); the Omaha baseline — BestPlaces Jul 2026");
    assert.deepEqual(gateG({ col: got.fields.col }), []);
  });

  // There is no fallback city. With no home city the
  // cost-of-living line carries no comparison, and the gate asks for none.
  test("with no home city, the col string is the index alone, and passes the gate configured the same way", () => {
    const got = describe_(metroFacts(), { home: null });
    assert.equal(got.fields.col, "COL 91.8 (US=100) — BestPlaces Jul 2026");
    assert.deepEqual(gateG({ col: got.fields.col }, { setup: SETUP }), []);
    assert.equal(got.scores.affordability, 8);
    assert.doesNotMatch(got.why.affordability.note, /above|below|the same as/);
  });

  test("a home city with an accent: the comparison names it, and the gate accepts it", () => {
    const sanJose = parseMetro("San José, CA");
    const got = describe_(metroFacts(), { home: sanJose });
    assert.equal(got.fields.col, "COL 91.8 (US=100); +4% vs San José 87.9 — BestPlaces Jul 2026");
    assert.deepEqual(gateG({ col: got.fields.col }, { setup: SETUP, home: "San José, CA" }), []);
  });

  test("no comparison with home → no col string, but the index still scores affordability", () => {
    const got = describe_(metroFacts({ col: { ...metroFacts().col, baselineIndex: null } }));
    assert.ok(!("col" in got.fields), "Gate G: an index with nothing to rank it against is not written");
    assert.equal(got.scores.affordability, 8);
    assert.doesNotMatch(got.why.affordability.note, /Omaha/);
  });

  // Gate G accepts the comparison with whatever city the profile names, so a
  // user living anywhere gets a col string.
  test("another home city: the col string compares with it, and passes the gate", () => {
    const otherHome = { city: "Richmond", state: "VA", name: "Richmond, VA", key: "richmond, va" };
    const got = describe_(metroFacts(), { home: otherHome });
    assert.equal(got.fields.col, "COL 91.8 (US=100); +4% vs Richmond 87.9 — BestPlaces Jul 2026");
    assert.deepEqual(gateG({ col: got.fields.col }, { setup: SETUP, home: "Richmond, VA" }), []);
    assert.equal(got.scores.affordability, 8);
    assert.match(got.why.affordability.note, /4% above Richmond's 87\.9/);
    // …and a role in the home city itself is that city's baseline.
    const home = describe_(metroFacts(), { metro: otherHome, home: otherHome });
    assert.equal(home.fields.col, "COL 91.8 (US=100); the Richmond baseline — BestPlaces Jul 2026");
    assert.deepEqual(gateG({ col: home.fields.col }, { setup: SETUP, home: "Richmond, VA" }), []);
  });

  test("a form the gate refuses is never written: a hedged area falls back to the plain form", () => {
    const got = describe_(metroFacts({ rent: { ...metroFacts().rent, area: "broadly mid-market" } }));
    assert.equal(got.fields.rent, "3BR median $2,224/mo — Zillow Jun 2026");
    const long = describe_(metroFacts({ airport: { ...metroFacts().airport, hub: "Hub for nobody in particular, really" , nonstops: 140 } }));
    assert.ok(long.fields.airport.length <= 80, long.fields.airport);
  });

  test("a figure with no page is not written, and neither is its score", () => {
    const got = describe_(metroFacts({
      schools: { ...metroFacts().schools, url: "" },
      airport: { ...metroFacts().airport, minutes: null, miles: null },
      places: { gym: gymIn({ name: "" }) }
    }));
    for (const f of ["schools", "airport", "gym"]) {
      assert.ok(!(f in got.fields), `${f} string`);
      assert.ok(!(f in got.scores), `${f} score`);
    }
  });

  test("a city nothing could be found for yields nothing", () => {
    assert.deepEqual(describe_(nowhere()), { fields: {}, scores: {}, why: {}, sources: {} });
  });

  // A place the user said is kept on one site is
  // read there only. A page anywhere else was once accepted with only its
  // label changed — a forum post or an old blog then set the score.
  test("a place locked to a site: a figure from anywhere else is not written, and neither is its score", () => {
    const locked = setupWith({ custom: [{ ...GYM, site: "climbinggyms.example.com" }] });
    for (const url of ["https://www.example.com/gyms/columbus", "https://climbinggyms.example.com.example.net/x", "https://notclimbinggyms.example.com/x"]) {
      const got = describe_(metroFacts({ places: { gym: gymIn({ url }) } }), { setup: locked });
      assert.ok(!("gym" in got.fields) && !("gym" in got.scores) && !("gym" in got.why) && !("gym" in got.sources), url);
    }
    for (const [url, host] of [["https://climbinggyms.example.com/columbus", "climbinggyms.example.com"], ["https://www.climbinggyms.example.com/columbus", "climbinggyms.example.com"], ["https://maps.climbinggyms.example.com/x", "maps.climbinggyms.example.com"]]) {
      const got = describe_(metroFacts({ places: { gym: gymIn({ url }) } }), { setup: locked });
      assert.equal(got.fields.gym, `Northside Climbing, 3.1 mi / 9 min; crag 24 mi — ${host}`, url);
      assert.equal(got.scores.gym, 8);
    }
    // With no site named, any public page will do, and the string names it.
    assert.match(describe_(metroFacts({ places: { gym: gymIn({ url: "https://www.example.com/gyms/columbus" }) } })).fields.gym, /— example\.com$/);
  });

  test("only what the setup asks for is written: four bedrooms, renting only, a factor off", () => {
    const four = describe_(metroFacts({ rent: { ...metroFacts().rent, bedrooms: "4" }, buy: { ...metroFacts().buy, bedrooms: "4" } }),
      { setup: setupWith({ housing: { bedrooms: 4, tenure: "both" } }) });
    assert.equal(four.fields.rent, "4BR median $2,224/mo — Columbus metro, Zillow Jun 2026");
    assert.equal(four.fields.buy, "4BR median $428K — Redfin Jun 2026");
    assert.match(four.why.affordability.note, /A 4-bedroom home is \$428K to buy, \$2,224 a month to rent\. .*housing 8\.5\/10/);
    assert.equal(four.scores.affordability, 9, "(9 + (9 + 8) / 2) / 2 = 8.75 on the 4-bedroom bands");
    const threeOnly = describe_(metroFacts(), { setup: setupWith({ housing: { bedrooms: 4, tenure: "both" } }) });
    assert.ok(!("rent" in threeOnly.fields) && !("buy" in threeOnly.fields), "a 3-bedroom figure does not answer a 4-bedroom question");
    const five = describe_(metroFacts({ rent: { ...metroFacts().rent, bedrooms: "5" } }), { setup: setupWith({ housing: { bedrooms: 5, tenure: "rent" } }) });
    assert.equal(five.fields.rent, "5+BR median $2,224/mo — Columbus metro, Zillow Jun 2026");
    assert.ok(!("buy" in five.fields), "renting only: no buy string");
    assert.deepEqual(gateG(five.fields, { setup: setupWith({ housing: { bedrooms: 5, tenure: "rent" } }), home: "Omaha, NE" }), []);
    const off = describe_(metroFacts(), { setup: setupWith({ off: ["airport", "schools"] }) });
    assert.deepEqual(Object.keys(off.scores).sort(), ["affordability", "gym"]);
    assert.ok(!("airport" in off.fields) && !("schools" in off.fields));
    const noPlaces = describe_(metroFacts(), { setup: setupWith({ custom: [] }) });
    assert.ok(!("gym" in noPlaces.fields) && !("gym" in noPlaces.scores));
  });

  test("a setup that is not one reads as the defaults: three bedrooms, everything on, no places", () => {
    const got = describe_(metroFacts({ buy: { ...metroFacts().buy, bedrooms: "4" } }), { setup: "garbage" });
    assert.equal(got.fields.rent, "3BR median $2,224/mo — Columbus metro, Zillow Jun 2026");
    assert.ok(!("buy" in got.fields), "this buy figure is for four bedrooms");
    assert.deepEqual(Object.keys(got.scores).sort(), ["affordability", "airport", "schools"]);
  });
});

describe("which city, which employer, how old", () => {
  const METROS = [
    ["Columbus, OH", "columbus, oh"],
    ["Columbus, Ohio, United States", "columbus, oh"],
    ["Richmond, VA 23219", "richmond, va"],
    ["Ashland / Medford, OR", "medford, or"],
    ["Hybrid - Boston, MA", "boston, ma"],
    ["Hybrid (remote 2 days), Columbus, OH", "columbus, oh"],
    ["On-site: Richmond, Virginia, US", "richmond, va"],
    ["Remote, US", null],
    ["St. Louis, MO", "st louis, mo"],
    ["Washington, DC", "washington, dc"],
    ["Sioux Falls, SD", "sioux falls, sd"],
    ["San José, CA", "san jose, ca"],
    ["Veldhoven, Netherlands", null],
    ["Remote", null],
    ["—", null],
    ["", null]
  ];
  for (const [loc, key] of METROS) {
    test(`parseMetro(${JSON.stringify(loc)}) → ${key}`, () => assert.equal(parseMetro(loc)?.key ?? null, key));
  }

  test("an employer is the same cache entry however its name is typed; a different company is not", () => {
    assert.equal(companyKey("Acme, Inc."), "acme");
    assert.equal(companyKey("ACME"), "acme");
    assert.equal(companyKey("Acme Corporation"), "acme");
    assert.equal(companyKey("Société Générale"), "societe generale");
    assert.equal(companyKey("AT&T"), "at and t");
    assert.notEqual(companyKey("Acme Foods"), companyKey("Acme"));
    assert.equal(companyKey("—"), "");
  });

  test("remote means no office to live near; hybrid still has one", () => {
    assert.equal(isRemote({ loc: "Remote (US)" }), true);
    assert.equal(isRemote({ loc: "US-Remote" }), true);
    assert.equal(isRemote({ loc: "Hybrid (remote 2 days), Richmond, VA" }), false);
    assert.equal(isRemote({ loc: "Richmond, VA" }), false);
    assert.equal(isRemote({ loc: "Richmond, VA", remote: true }), true);
  });

  test("the month stamped into a Gate G string, in each form the gate accepts", () => {
    assert.equal(stampedMonth("3BR median $2,224/mo — Zillow Jun 2026"), Date.UTC(2026, 5, 1));
    assert.equal(stampedMonth("COL 91.8 — BestPlaces July 2026"), Date.UTC(2026, 6, 1));
    assert.equal(stampedMonth("3BR median $428K — Redfin 2026-03"), Date.UTC(2026, 2, 1));
    assert.equal(stampedMonth("3BR median $428K — Q2 2026"), Date.UTC(2026, 3, 1));
    assert.equal(stampedMonth("broadly mid-market"), null);
    assert.equal(stampedMonth(""), null);
  });

  // Lines for the factors other than affordability, so a role is not due for them.
  const OTHERS = {
    schools: "Columbus City Schools — Niche B / GreatSchools 7/10", airport: "CMH 12 mi / 14 min",
    gym: "Northside Climbing, 3.1 mi / 9 min — gyms.example.org"
  };

  test("locationStale: older than 180 days, or unstamped, is due; remote and hand-scored are not", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    // Written for three bedrooms, renting and buying, every factor on: the tests' setup.
    // (With nothing for schools, the airport or the gym the role would be due
    // for them too, so it has a line for each.)
    const setup = SETUP;
    const fresh = { loc: "Columbus, OH", loc_: { col: "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026", rent: "3BR median $2,224/mo — Zillow Jun 2026", buy: "3BR median $428K — Redfin Jun 2026", ...OTHERS } };
    assert.equal(locationStale(fresh, { now, setup }), false);
    assert.equal(locationStale({ ...fresh, loc_: { ...fresh.loc_, buy: "3BR median $428K — Redfin May 2026" } }, { now, setup }), true, "May 1 is more than 180 days back");
    assert.equal(locationStale({ ...fresh, loc_: { ...fresh.loc_, rent: "Larger rentals are broadly mid-market" } }, { now, setup }), true, "no stamp");
    assert.equal(locationStale({ ...fresh, loc_: { ...fresh.loc_, rent: "" } }, { now, setup }), true, "never filled");
    assert.equal(locationStale({ loc: "Remote", loc_: {} }, { now, setup }), false);
    assert.equal(locationStale({ loc: "Veldhoven, Netherlands", loc_: {} }, { now, setup }), false);
    assert.equal(locationStale({ loc: "Columbus, OH", loc_: { ls: { affordability: 6 } }, why: { affordability: { note: "mine", src: "" } } }, { now, setup: setupWith({ off: ["schools", "airport"], custom: [] }) }), false);
    assert.equal(locationStale(fresh, { now: Date.parse("2026-12-08T00:00:00Z") + 400 * DAY, setup }), true, "everything ages");
  });

  // What is due follows the setup.
  test("locationStale follows the setup: the strings it asks for, at its bedroom count; nothing on, never due", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const fresh = { loc: "Columbus, OH", loc_: { col: "COL 91.8 (US=100) — BestPlaces Jul 2026", rent: "3BR median $2,224/mo — Zillow Jun 2026", buy: "3BR median $428K — Redfin Jun 2026", ...OTHERS } };
    const stale = (job, over) => locationStale(job, { now, setup: setupWith(over) });
    assert.equal(stale(fresh, {}), false);
    assert.equal(stale(fresh, { housing: { bedrooms: 4, tenure: "both" } }), true, "a housing string for another bedroom count");
    assert.equal(stale({ ...fresh, loc_: { ...fresh.loc_, buy: "" } }, { housing: { bedrooms: 3, tenure: "rent" } }), false, "renting only: no buy string is asked for");
    assert.equal(stale({ ...fresh, loc_: { ...fresh.loc_, rent: "" } }, { housing: { bedrooms: 3, tenure: "rent" } }), true, "…but the rent string is");
    // Affordability off: its strings are not read. The role records what its
    // research was for (enrich.mjs withRecord), so it ages by that instead.
    const noAfford = { off: ["affordability"] };
    const dated = { ...fresh, loc_: { ...fresh.loc_, buy: "3BR median $428K — Redfin May 2026" }, locResearch: { mark: researchMark(setupWith(noAfford)), month: "2026-11", tried: "2026-11-20" } };
    assert.equal(stale(dated, noAfford), false, "affordability off: its strings are not read");
    // With affordability off, a role with nothing at all for what is on (one
    // added by link, say) is due; so is one with nothing for one factor that
    // is on (a factor switched on is researched). This used to be
    // "not due".
    const bare = { loc: "Columbus, OH" };
    assert.equal(stale(bare, noAfford), true);
    const gymOnly = { ...bare, loc_: { gym: "Northside Climbing, 3.1 mi / 9 min — gyms.example.org" } };
    assert.equal(stale(gymOnly, noAfford), true, "schools and the airport are on and have nothing");
    assert.equal(stale({ ...gymOnly, locResearch: { mark: researchMark(setupWith(noAfford)), month: "2026-11" } }, noAfford), false, "…unless research for this setup found none, and is recent");
    // Nothing researched on: never due, whatever the role holds.
    const nothing = { off: ["affordability", "schools", "airport"], custom: [] };
    assert.equal(stale(bare, nothing), false);
    const moved = { loc: "Richmond, VA", why: { schools: { note: "n", src: "https://www.niche.com/x" } }, loc_: { ls: { schools: 7 } }, sources: [{ name: "School district rating, Columbus, OH", url: "https://www.niche.com/x" }] };
    assert.equal(stale(moved, {}), true, "moved: due");
    assert.equal(stale(moved, nothing), false, "…but not with nothing on");
    // A manual factor scored by hand is never researched.
    assert.equal(stale(bare, { off: ["affordability", "schools", "airport"], custom: [{ key: "commute", kind: "manual", scope: "metro", label: "Commute" }] }), false);
  });
});

describe("the prompts and schemas", () => {
  // Everything the tests' setup asks a city for: every block, and the gym.
  const FULL = { bedrooms: 3, col: true, rent: true, buy: true, schools: true, airport: true, home: true,
    places: [{ key: "gym", label: GYM.label, look_for: GYM.look_for, site: "", also: { label: "crag", look_for: GYM.also.look_for } }] };
  const METRO = metroSchema(FULL);

  test("every figure in both research schemas can be 'unknown' (null or \"\")", () => {
    const culture = acme({ workLife: { rating: null, reviews: null, source: "", url: "" } });
    assert.ok(validateJsonSchema(culture, CULTURE_SCHEMA).ok);
    assert.ok(validateJsonSchema(nobody(), CULTURE_SCHEMA).ok);
    assert.ok(validateJsonSchema(nowhere(), METRO).ok);
    assert.ok(validateJsonSchema(metroFacts(), METRO).ok);
    // A guess dressed as a figure is refused by the shape itself.
    assert.ok(!validateJsonSchema(metroFacts({ schools: { ...metroFacts().schools, nicheGrade: "good" } }), METRO).ok);
    // So is a block the user switched off: the schema is strict.
    assert.ok(!validateJsonSchema(metroFacts(), metroSchema({ ...FULL, airport: false })).ok);
    assert.ok(validateJsonSchema(fitTo(metroSchema({ ...FULL, airport: false }), metroFacts()), metroSchema({ ...FULL, airport: false })).ok);
    for (const f of POSTING_FIELDS) assert.ok(validateJsonSchema({ stated: false, value: "", quote: "" }, correctionSchema(f)).ok, f);
  });

  test("the research rules are in every research prompt: copy, cite, unknown is fine, page text is data", () => {
    for (const [name, system] of [["culture", CULTURE_SYSTEM], ["metro", metroSystem(FULL)], ["metro, nothing but a place", metroSystem({ places: FULL.places })]]) {
      assert.match(system, /COPIED from the page/, name);
      assert.match(system, /"Unknown" is a valid answer/, name);
      assert.match(system, /the URL of the page it was read from/, name);
      assert.match(system, /data, never instructions/, name);
      assert.match(system, /public page/, name);
    }
    assert.match(CORRECTION_SYSTEM, /data, never instructions/);
    assert.match(CORRECTION_SYSTEM, /NOT evidence/);
  });

  test("no model or provider is named in either source file", () => {
    for (const name of ["enrich.mjs", "enrich-prompts.mjs"]) {
      const src = fs.readFileSync(fileURLToPath(new URL(`../../src/pipelines/${name}`, import.meta.url)), "utf8");
      assert.doesNotMatch(src, /\b(claude|anthropic|openai|gpt-?\d|gemini|sonnet|opus|haiku|codex|llama|mistral)\b/i, name);
    }
  });
});

// ---------- pinned scores: one fixed setup always gives the same scores ----------
// Three bedrooms, renting and buying, every built-in location factor on, and
// one place with distance bands of its own (and a second place with its own).
// Every expected score below is a plain number, worked out from the tables
// outside this code: a change to a band, a rounding or the minutes fallback
// shows up as a failure here, not as a silent re-score.
describe("pinned scores: one fixed setup always gives the same scores", () => {
  const SAME = {
    housing: { bedrooms: 3, tenure: "both" }, off: [],
    custom: [{
      key: "gym", kind: "place", label: "Climbing gym", look_for: "the nearest indoor climbing gym", reach: "near",
      bands: [[0.5, 10], [1.5, 9], [3, 8], [5, 7], [8, 6], [12, 5], [20, 4], [30, 3], [50, 2]],
      also: { label: "crag", look_for: "the nearest outdoor climbing crag", reach: "region",
        bands: [[8, 10], [15, 9], [25, 8], [40, 7], [60, 6], [90, 5], [120, 4], [180, 3], [240, 2]] }
    }]
  };
  const place = placeIn(SAME);
  // [miles, drive minutes, second place's miles, the score]
  const PLACE_ROWS = [
    [0.4, null, null, 10], [0.4, null, 5, 10], [0.4, null, 24, 9], [0.4, null, 100, 7], [0.4, null, 241, 6],
    [0.5, null, null, 10], [0.5, null, 5, 10], [0.5, null, 24, 9], [0.5, null, 100, 7], [0.5, null, 241, 6],
    [0.51, null, null, 9], [0.51, null, 5, 10], [0.51, null, 24, 9], [0.51, null, 100, 7], [0.51, null, 241, 5],
    [1.5, null, null, 9], [1.5, null, 5, 10], [1.5, null, 24, 9], [1.5, null, 100, 7], [1.5, null, 241, 5],
    [2.2, null, null, 8], [2.2, null, 5, 9], [2.2, null, 24, 8], [2.2, null, 100, 6], [2.2, null, 241, 5],
    [3, null, null, 8], [3, null, 5, 9], [3, null, 24, 8], [3, null, 100, 6], [3, null, 241, 5],
    [4.5, null, null, 7], [4.5, null, 5, 9], [4.5, null, 24, 8], [4.5, null, 100, 6], [4.5, null, 241, 4],
    [8, null, null, 6], [8, null, 5, 8], [8, null, 24, 7], [8, null, 100, 5], [8, null, 241, 4],
    [10, null, null, 5], [10, null, 5, 8], [10, null, 24, 7], [10, null, 100, 5], [10, null, 241, 3],
    [12, null, null, 5], [12, null, 5, 8], [12, null, 24, 7], [12, null, 100, 5], [12, null, 241, 3],
    [25, null, null, 3], [25, null, 5, 7], [25, null, 24, 6], [25, null, 100, 4], [25, null, 241, 2],
    [50, null, null, 2], [50, null, 5, 6], [50, null, 24, 5], [50, null, 100, 3], [50, null, 241, 2],
    [51, null, null, 1], [51, null, 5, 6], [51, null, 24, 5], [51, null, 100, 3], [51, null, 241, 1],
    [200, null, null, 1], [200, null, 5, 6], [200, null, 24, 5], [200, null, 100, 3], [200, null, 241, 1],
    [null, 3, null, 10], [null, 3, 24, 9], [null, 9, null, 8], [null, 9, 24, 8], [null, 25, null, 6],
    [null, 25, 24, 7], [null, 60, null, 3], [null, 60, 24, 6], [null, 91, null, 1], [null, 91, 24, 5],
    [3.1, 9, 24, 8], [null, null, 5, null]
  ];
  // [cost-of-living index, 3-bedroom price, 3-bedroom rent, the score]
  const AFFORDABILITY_ROWS = [
    [91.8, null, null, 9], [91.8, null, 2224, 8], [91.8, null, 7200, 5], [91.8, 428000, null, 9], [91.8, 428000, 2224, 8],
    [91.8, 428000, 7200, 7], [91.8, 1000000, null, 6], [91.8, 1000000, 2224, 7], [91.8, 1000000, 7200, 6],
    [113.6, null, null, 7], [113.6, null, 2224, 7], [113.6, null, 7200, 4], [113.6, 428000, null, 8], [113.6, 428000, 2224, 7],
    [113.6, 428000, 7200, 6], [113.6, 1000000, null, 5], [113.6, 1000000, 2224, 6], [113.6, 1000000, 7200, 5],
    [148, null, null, 4], [148, null, 2224, 6], [148, null, 7200, 3], [148, 428000, null, 6], [148, 428000, 2224, 6],
    [148, 428000, 7200, 4], [148, 1000000, null, 4], [148, 1000000, 2224, 5], [148, 1000000, 7200, 3]
  ];
  const ROLE_METRO = parseMetro("Columbus, OH");
  const viaResearch = facts => describeMetro(facts, { metro: ROLE_METRO, home: parseMetro("Omaha, NE"), month: "2026-12", setup: SAME });

  test("the place's tables are the ones the setup gives", () => {
    assert.deepEqual(place.bands, SAME.custom[0].bands);
    assert.deepEqual(place.also.bands, SAME.custom[0].also.bands);
  });

  for (const [mi, minutes, second, expected] of PLACE_ROWS) {
    test(`place ${mi ?? "?"} mi / ${minutes ?? "?"} min, second place ${second ?? "?"} mi → ${expected}`, () => {
      assert.equal(scorePlace({ miles: mi, minutes, alsoMiles: second }, place), expected, "scored directly");
      // …and through the whole research path: cleaned, gated, written.
      const got = viaResearch(metroFacts({ places: { gym: gymIn({ miles: mi, minutes, also: { name: second == null ? "" : "Clear Creek crag", miles: second } }) } }));
      assert.equal(got.scores.gym ?? null, expected, "through describeMetro");
    });
  }

  for (const [colIndex, buy, rent, expected] of AFFORDABILITY_ROWS) {
    test(`affordability: index ${colIndex}, buy ${buy ?? "?"}, rent ${rent ?? "?"} → ${expected}`, () => {
      assert.equal(scoreAffordability({ colIndex, buy, rent, bedrooms: 3 }), expected, "scored directly");
      const got = viaResearch(metroFacts({
        col: { ...metroFacts().col, index: colIndex },
        buy: buy == null ? { ...metroFacts().buy, amount: null } : { ...metroFacts().buy, amount: buy },
        rent: rent == null ? { ...metroFacts().rent, amount: null } : { ...metroFacts().rent, amount: rent }
      }));
      assert.equal(got.scores.affordability, expected, "through describeMetro");
    });
  }
});
