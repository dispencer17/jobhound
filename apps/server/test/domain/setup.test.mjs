// domain/setup.mjs: the `setup` settings row. What a user chose (which
// built-in factors are off, their own factors, housing, starter packs, their
// own glossary, where the walk-through stands), checked strictly when it is
// written and read leniently everywhere else, so a damaged row degrades to
// defaults and nothing throws.
//
// Every place factor here is a neutral one: a climbing gym, a dog park.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  BUILT_IN, LIMITS, REACH, HOUSING_RATIO, STEPS, DEFAULT_SETUP,
  checkSetup, readSetup, factorsOf, basisOf
} from "../../src/domain/setup.mjs";
import { PACKS } from "../../src/domain/config.mjs";

const gym = (extra = {}) => ({
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null, ...extra
});
const commute = (extra = {}) => ({ key: "commute", kind: "manual", scope: "role", label: "Commute", tip: "Door to door, one way", ...extra });

// The design's example row (section 3), with the neutral place factor.
const example = () => ({
  v: 1, done: false, skipped: false, step: "factors",
  housing: { bedrooms: 3, tenure: "both" },
  off: ["startup"],
  custom: [gym(), commute()],
  packs: [],
  glossary: [{ term: "PTO", means: "Paid time off." }]
});

const DEFAULTS = {
  v: 1, done: false, skipped: false, step: "",
  housing: { bedrooms: 3, tenure: "both" },
  off: [], custom: [], packs: [], glossary: []
};

const many = (n, ch = "a") => ch.repeat(n);

/** checkSetup must accept it → the normalised setup. */
function accepted(raw) {
  const out = checkSetup(raw);
  assert.equal(out.ok, true, `expected ${JSON.stringify(raw).slice(0, 300)} to be accepted, got: ${out.error}`);
  assert.equal(out.error, undefined);
  return out.setup;
}

/** checkSetup must refuse it, with one plain sentence matching `pattern`. */
function refused(raw, pattern, what = JSON.stringify(raw).slice(0, 200)) {
  const out = checkSetup(raw);
  assert.equal(out.ok, false, `expected a refusal for ${what}`);
  assert.equal(out.setup, undefined, what);
  assert.equal(typeof out.error, "string", what);
  assert.doesNotMatch(out.error, /\n/, `one line: ${out.error}`);
  assert.match(out.error, /^\S.*\.$/, `a sentence: ${out.error}`);
  // One sentence: no full stop followed by a new sentence inside it.
  assert.doesNotMatch(out.error, /[.!?]\s+[A-Z]/, `one sentence: ${out.error}`);
  if (pattern) assert.match(out.error, pattern, `${what} → ${out.error}`);
  return out.error;
}

const withCustom = (...entries) => ({ ...example(), custom: entries });

/** The upTo band rule the research uses: the first limit the value does not exceed; past the last row, 1. */
const bandScore = (table, miles) => { for (const [limit, score] of table) if (miles <= limit) return score; return 1; };

describe("BUILT_IN", () => {
  test("is exactly today's built-in factors without the removed place factor, with their scopes", () => {
    assert.deepEqual(BUILT_IN.map(f => [f.key, f.scope]), [
      ["comp", "role"], ["rolefit", "role"],
      ["affordability", "metro"], ["schools", "metro"], ["airport", "metro"],
      ["wlb", "role"], ["turnover", "role"], ["pace", "role"], ["mobility", "role"],
      ["raise", "role"], ["springboard", "role"], ["startup", "role"]
    ]);
  });

  test("comp and rolefit cannot be switched off; every other one can", () => {
    assert.deepEqual(BUILT_IN.filter(f => !f.switchable).map(f => f.key), ["comp", "rolefit"]);
    assert.equal(BUILT_IN.filter(f => f.switchable).length, 10);
  });

  test("each is grouped by where its score comes from: the role, the employer or the city", () => {
    const group = Object.fromEntries(BUILT_IN.map(f => [f.key, f.group]));
    assert.deepEqual(group, {
      comp: "career", rolefit: "career",
      wlb: "company", turnover: "company", pace: "company", mobility: "company", raise: "company", springboard: "company", startup: "company",
      affordability: "location", schools: "location", airport: "location"
    });
  });

  test("each has a plain label, and the list cannot be changed", () => {
    for (const f of BUILT_IN) {
      assert.deepEqual(Object.keys(f).sort(), ["group", "key", "label", "scope", "switchable"]);
      assert.match(f.label, /^[A-Z][^\n]{1,39}$/, f.key);
      assert.ok(Object.isFrozen(f), f.key);
    }
    assert.ok(Object.isFrozen(BUILT_IN));
  });
});

describe("the walk-through's steps", () => {
  test("are the design's eight, in order", () => {
    assert.deepEqual([...STEPS], ["welcome", "work", "where", "factors", "employers", "ai", "resume", "done"]);
    assert.ok(Object.isFrozen(STEPS));
  });
});

describe("LIMITS", () => {
  test("say what the design's table says", () => {
    assert.equal(LIMITS.customFactors, 8);
    assert.equal(LIMITS.keyPattern, "^[a-z][a-z0-9_]{1,23}$");
    // The location record's own names, and the sort menu's own sorts (a
    // factor keyed "location" would share its sort's value and never sort).
    assert.deepEqual([...LIMITS.reservedKeys], ["col", "rent", "buy", "ls", "match", "salary", "company", "role", "location", "status", "deadline", "added"]);
    assert.equal(LIMITS.labelMax, 40);
    assert.equal(LIMITS.tipMax, 200);
    assert.deepEqual([LIMITS.lookForMin, LIMITS.lookForMax], [3, 200]);
    assert.equal(LIMITS.bandRows, 12);
    assert.deepEqual([LIMITS.bandScoreMin, LIMITS.bandScoreMax], [1, 10]);
    assert.equal(LIMITS.glossaryEntries, 150);
    assert.deepEqual([LIMITS.termMax, LIMITS.meansMax], [40, 240]);
    assert.deepEqual([LIMITS.bedroomsMin, LIMITS.bedroomsMax], [1, 5]);
    assert.ok(Object.isFrozen(LIMITS) && Object.isFrozen(LIMITS.reservedKeys));
  });

  test("can be sent as JSON as they are (the catalogue route does)", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(LIMITS)), { ...LIMITS, reservedKeys: [...LIMITS.reservedKeys] });
  });
});

describe("REACH: the three default distance tables", () => {
  test("are near, town and region, each [maxMiles, score] rows with miles rising and scores falling", () => {
    assert.deepEqual(Object.keys(REACH), ["near", "town", "region"]);
    for (const [name, table] of Object.entries(REACH)) {
      assert.ok(table.length >= 2 && table.length <= LIMITS.bandRows, name);
      for (let i = 0; i < table.length; i++) {
        const [miles, score] = table[i];
        assert.ok(miles > 0 && Number.isInteger(score) && score >= 1 && score <= 10, `${name} row ${i}`);
        if (i) {
          assert.ok(miles > table[i - 1][0], `${name}: miles rise at row ${i}`);
          assert.ok(score < table[i - 1][1], `${name}: scores fall at row ${i}`);
        }
      }
      assert.equal(table[0][1], 10, `${name} starts at 10`);
      assert.ok(Object.isFrozen(table) && table.every(Object.isFrozen), `${name} is frozen`);
    }
    assert.ok(Object.isFrozen(REACH));
  });

  // What each name promises: a good score (6 or more) out to its distance,
  // and less beyond it.
  test("near rewards a place within a few miles, town within about 15, region within about 100", () => {
    for (const [name, miles] of [["near", 5], ["town", 15], ["region", 100]]) {
      assert.ok(bandScore(REACH[name], miles) >= 6, `${name} at ${miles} mi`);
      assert.ok(bandScore(REACH[name], miles * 1.5) < 6, `${name} at ${miles * 1.5} mi`);
      assert.equal(bandScore(REACH[name], 0.5), 10, `${name} next door`);
      assert.equal(bandScore(REACH[name], 10000), 1, `${name} far away`);
    }
    // Each is wider than the one before.
    assert.ok(REACH.near.at(-1)[0] < REACH.town.at(-1)[0] && REACH.town.at(-1)[0] < REACH.region.at(-1)[0]);
  });
});

describe("HOUSING_RATIO", () => {
  test("has a multiplier for 1 to 5 bedrooms, rising with size, with 3 exactly 1", () => {
    assert.deepEqual(Object.keys(HOUSING_RATIO).map(Number), [1, 2, 3, 4, 5]);
    assert.equal(HOUSING_RATIO[3], 1);
    for (let n = 2; n <= 5; n++) assert.ok(HOUSING_RATIO[n] > HOUSING_RATIO[n - 1], `${n} bedrooms`);
    assert.ok(HOUSING_RATIO[1] > 0.3 && HOUSING_RATIO[5] < 2);
    assert.ok(Object.isFrozen(HOUSING_RATIO));
  });
});

describe("checkSetup: what it accepts", () => {
  test("the design's example, unchanged", () => {
    assert.deepEqual(accepted(example()), example());
  });

  test("an empty object is the defaults, and so is a missing field", () => {
    assert.deepEqual(accepted({}), DEFAULTS);
    assert.deepEqual(accepted({ housing: {} }), DEFAULTS);
    assert.deepEqual(accepted({ off: null, custom: null, packs: null, glossary: null, housing: null, step: null }), DEFAULTS);
    assert.deepEqual(DEFAULT_SETUP, DEFAULTS);
  });

  test("text is trimmed and a site is lower-cased", () => {
    const s = accepted(withCustom(gym({ label: "  Climbing gym ", tip: " Bouldering counts. ", look_for: "  the nearest indoor climbing gym  ", site: " Climbing.Example.ORG " })));
    assert.deepEqual(
      [s.custom[0].label, s.custom[0].tip, s.custom[0].look_for, s.custom[0].site],
      ["Climbing gym", "Bouldering counts.", "the nearest indoor climbing gym", "climbing.example.org"]);
    assert.deepEqual(accepted({ glossary: [{ term: " PTO ", means: " Paid time off. " }] }).glossary, [{ term: "PTO", means: "Paid time off." }]);
  });

  test("every bedroom count from 1 to 5 and every tenure", () => {
    for (const bedrooms of [1, 2, 3, 4, 5]) {
      for (const tenure of ["rent", "buy", "both"]) {
        assert.deepEqual(accepted({ housing: { bedrooms, tenure } }).housing, { bedrooms, tenure });
      }
    }
  });

  test("every switchable built-in can be off; repeats collapse and the order is the built-in order", () => {
    const switchable = BUILT_IN.filter(f => f.switchable).map(f => f.key);
    assert.deepEqual(accepted({ off: [...switchable].reverse() }).off, switchable);
    assert.deepEqual(accepted({ off: ["startup", "schools", "startup"] }).off, ["schools", "startup"]);
  });

  test("eight factors of your own, with keys of 2 and 24 characters", () => {
    const eight = Array.from({ length: 8 }, (_, i) => commute({ key: `f${i}`, label: `Factor ${i}` }));
    assert.equal(accepted(withCustom(...eight)).custom.length, 8);
    assert.equal(accepted(withCustom(gym({ key: "ab" }))).custom[0].key, "ab");
    const longKey = `k${"x".repeat(22)}_`;
    assert.equal(longKey.length, 24);
    assert.equal(accepted(withCustom(gym({ key: longKey }))).custom[0].key, longKey);
  });

  test("labels of 1 and 40 characters, a tip of 200, and what to look for of 3 and 200", () => {
    assert.equal(accepted(withCustom(gym({ label: "G" }))).custom[0].label, "G");
    assert.equal(accepted(withCustom(gym({ label: many(40, "é") }))).custom[0].label, many(40, "é"), "characters, not bytes");
    assert.equal(accepted(withCustom(gym({ tip: many(200) }))).custom[0].tip.length, 200);
    assert.equal(accepted(withCustom(gym({ look_for: "gym" }))).custom[0].look_for, "gym");
    assert.equal(accepted(withCustom(gym({ look_for: many(200) }))).custom[0].look_for.length, 200);
  });

  test("a place's scope may be left out (it is always metro); a manual factor may be per role or per city", () => {
    const { scope, ...noScope } = gym();
    assert.equal(scope, "metro");
    assert.equal(accepted(withCustom(noScope)).custom[0].scope, "metro");
    assert.equal(accepted(withCustom(commute({ scope: "metro" }))).custom[0].scope, "metro");
    assert.equal(accepted(withCustom(commute({ scope: "role" }))).custom[0].scope, "role");
  });

  test("a site is empty or a bare host name", () => {
    assert.equal(accepted(withCustom(gym({ site: "" }))).custom[0].site, "");
    assert.equal(accepted(withCustom(gym({ site: "climb-finder.example.org" }))).custom[0].site, "climb-finder.example.org");
    // "www." is the same site, and research compares pages without it: kept
    // with it, no page would ever match.
    assert.equal(accepted(withCustom(gym({ site: "www.climb-finder.example.org" }))).custom[0].site, "climb-finder.example.org");
    assert.equal(accepted(withCustom(gym({ site: "WWW.Climb-Finder.example.org" }))).custom[0].site, "climb-finder.example.org");
    assert.equal(readSetup(withCustom(gym({ site: "www.climb-finder.example.org" }))).custom[0].site, "climb-finder.example.org", "read the same way");
  });

  test("each reach, and a missing one is town", () => {
    for (const reach of ["near", "town", "region"]) assert.equal(accepted(withCustom(gym({ reach }))).custom[0].reach, reach);
    const { reach, ...noReach } = gym();
    assert.equal(reach, "near");
    assert.equal(accepted(withCustom(noReach)).custom[0].reach, "town");
  });

  test("bands: null, or up to 12 rows with miles rising and scores never rising", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => [i + 1, Math.max(1, 10 - i)]);
    assert.deepEqual(accepted(withCustom(gym({ bands: twelve }))).custom[0].bands, twelve);
    assert.deepEqual(accepted(withCustom(gym({ bands: [[0.5, 10], [2, 10], [7.5, 4]] }))).custom[0].bands, [[0.5, 10], [2, 10], [7.5, 4]]);
    assert.equal(accepted(withCustom(gym({ bands: null }))).custom[0].bands, null);
    assert.deepEqual(accepted(withCustom(gym({ bands: [[3, 7]] }))).custom[0].bands, [[3, 7]]);
  });

  test("a second place with the same rules", () => {
    const also = { label: "Outdoor crag", look_for: "the nearest outdoor climbing area", reach: "region", bands: [[20, 10], [60, 6], [150, 2]] };
    assert.deepEqual(accepted(withCustom(gym({ also }))).custom[0].also, also);
    const { reach, bands, ...bare } = also;
    assert.deepEqual(accepted(withCustom(gym({ also: bare }))).custom[0].also, { ...bare, reach: "town", bands: null });
  });

  test("every starter pack, once each, in the catalogue's order", () => {
    const ids = PACKS.map(p => p.id);
    assert.ok(ids.length >= 2);
    assert.deepEqual(accepted({ packs: [...ids].reverse().concat(ids[0]) }).packs, ids);
  });

  test("a glossary of 150 terms, a term of 40 and a meaning of 240", () => {
    const terms = Array.from({ length: 150 }, (_, i) => ({ term: `T${i}`, means: "A term." }));
    assert.equal(accepted({ glossary: terms }).glossary.length, 150);
    assert.deepEqual(accepted({ glossary: [{ term: many(40, "T"), means: many(240, "m") }] }).glossary[0], { term: many(40, "T"), means: many(240, "m") });
  });

  test("every step of the walk-through, or none, and done and skipped as booleans", () => {
    for (const step of [...STEPS, ""]) assert.equal(accepted({ step }).step, step);
    assert.deepEqual([accepted({ done: true }).done, accepted({ skipped: true }).skipped], [true, true]);
  });

  test("a manual factor keeps only what a manual factor has", () => {
    const s = accepted(withCustom(commute({ look_for: "", site: "", reach: "near", bands: null, also: null })));
    assert.deepEqual(s.custom[0], commute());
  });

  test("what it returns is a copy: changing it changes neither the input nor the next answer", () => {
    const raw = example();
    const s = accepted(raw);
    s.custom[0].label = "changed";
    s.off.push("schools");
    assert.equal(raw.custom[0].label, "Climbing gym");
    assert.deepEqual(accepted(example()), example());
  });
});

describe("checkSetup: what it refuses, one plain sentence each", () => {
  test("something that is not a setup at all", () => {
    for (const raw of [null, undefined, [], "setup", 5, true]) refused(raw, /setup/i, String(raw));
  });

  test("a version other than 1", () => {
    refused({ v: 2 }, /newer/);
    refused({ v: "1" }, /version/);
  });

  test("done, skipped and step of the wrong kind", () => {
    refused({ done: "yes" }, /"done" must be true or false/);
    refused({ skipped: 1 }, /"skipped" must be true or false/);
    refused({ step: "nowhere" }, /"nowhere" is not a step/);
    refused({ step: 3 }, /step/);
  });

  test("housing out of range", () => {
    refused({ housing: "big" }, /Housing/);
    for (const bedrooms of [0, 6, 2.5, "3", -1, true]) refused({ housing: { bedrooms } }, /whole number from 1 to 5/, String(bedrooms));
    for (const tenure of ["lease", "", "Rent", 1]) refused({ housing: { tenure } }, /"rent", "buy" or "both"/, String(tenure));
    // Missing or null is "not given": the default.
    assert.deepEqual(accepted({ housing: { bedrooms: null, tenure: null } }).housing, { bedrooms: 3, tenure: "both" });
  });

  test("a factor that cannot be switched off, or is not a built-in", () => {
    refused({ off: "startup" }, /list/);
    refused({ off: ["comp"] }, /"comp" cannot be switched off/);
    refused({ off: ["rolefit"] }, /"rolefit" cannot be switched off/);
    refused({ off: ["gym"] }, /"gym" is not a built-in factor/);
    refused({ off: [5] }, /built-in factor/);
  });

  test("too many factors of your own, or a list that is not one", () => {
    refused({ custom: "gym" }, /list/);
    const nine = Array.from({ length: 9 }, (_, i) => commute({ key: `f${i}` }));
    refused(withCustom(...nine), /at most 8/);
    refused(withCustom("gym"), /factor 1/);
  });

  test("a key that is not a plain name, is taken, or repeats", () => {
    for (const key of ["Gym", "g", "1gym", "gym-x", "gym x", `k${"x".repeat(24)}`, "", 5, undefined]) {
      refused(withCustom(gym({ key })), /key/, String(key));
    }
    refused(withCustom(gym({ key: "schools" })), /"schools" is already a built-in factor/);
    refused(withCustom(commute({ key: "comp" })), /"comp" is already a built-in factor/);
    for (const key of ["col", "rent", "buy", "ls"]) refused(withCustom(gym({ key })), new RegExp(`"${key}" is used by Job Hound`), key);
    // The sort menu's own sorts: a factor called "Location" must not share their values.
    for (const key of ["match", "salary", "company", "role", "location", "status", "deadline", "added"]) {
      refused(withCustom(commute({ key })), new RegExp(`"${key}" is used by Job Hound`), key);
      assert.deepEqual(readSetup(withCustom(commute({ key }))).custom, [], `${key} is dropped on read`);
    }
    refused(withCustom(gym(), commute({ key: "gym" })), /share the key "gym"/);
    // A name every object already answers to: job.scores[key] would read as
    // a function on a role that has no score for it yet.
    refused(withCustom(gym({ key: "constructor" })), /"constructor" can't be a factor's key/);
  });

  test("a kind that is neither a place nor manual", () => {
    refused(withCustom(gym({ kind: "company" })), /"place" or a "manual"/);
    const { kind, ...noKind } = gym();
    assert.equal(kind, "place");
    refused(withCustom(noKind), /"place" or a "manual"/);
  });

  test("a label or a tip of the wrong length, or over more than one line", () => {
    for (const label of ["", "   ", many(41), "two\nlines", "tab\there", undefined, 7]) refused(withCustom(gym({ label })), /name of 1 to 40 characters/, JSON.stringify(label));
    refused(withCustom(gym({ tip: many(201) })), /at most 200 characters/);
    refused(withCustom(gym({ tip: "a\nb" })), /one line/);
    refused(withCustom(gym({ tip: 5 })), /note/);
  });

  test("a scope that does not fit the kind", () => {
    refused(withCustom(gym({ scope: "role" })), /scope must be "metro"/);
    const { scope, ...noScope } = commute();
    assert.equal(scope, "role");
    refused(withCustom(noScope), /"role" or "metro"/);
    refused(withCustom(commute({ scope: "city" })), /"role" or "metro"/);
  });

  test("what to look for that is too short, too long, over two lines, or missing", () => {
    for (const look_for of ["ab", many(201), "the nearest\ngym", undefined, "", 12]) {
      refused(withCustom(gym({ look_for })), /3 to 200 characters, on one line/, JSON.stringify(look_for));
    }
  });

  test("a site that is not a bare host name", () => {
    for (const site of ["https://example.org", "example.org/gyms", "example", "exa mple.org", "example.org:8080", "192.168.1.1", 5]) {
      refused(withCustom(gym({ site })), /bare host name/, String(site));
    }
  });

  test("a reach that is not one of the three", () => {
    refused(withCustom(gym({ reach: "far" })), /"near", "town" or "region"/);
  });

  test("bands that are not rising rows of [miles, score]", () => {
    const bad = [
      "near", [], Array.from({ length: 13 }, (_, i) => [i + 1, 1]),
      [[0, 10]], [[-1, 10]], [[5, 11]], [[5, 0]], [[5, 7.5]], [["5", 7]], [[5]], [[5, 10, 1]], [5, 10], [null],
      [[5, 10], [5, 9]], [[5, 10], [3, 9]], [[5, 8], [10, 9]], [[Infinity, 5]], [[20000, 5]]
    ];
    for (const bands of bad) refused(withCustom(gym({ bands })), /band/i, JSON.stringify(bands));
    refused(withCustom(gym({ bands: [[5, 10], [5, 9]] })), /go up in miles/);
    refused(withCustom(gym({ bands: [[5, 8], [10, 9]] })), /never go up/);
  });

  test("a second place that breaks the same rules", () => {
    const also = { label: "Outdoor crag", look_for: "the nearest outdoor climbing area", reach: "region", bands: null };
    refused(withCustom(gym({ also: "crag" })), /second place/);
    refused(withCustom(gym({ also: { ...also, look_for: "x" } })), /3 to 200 characters/);
    refused(withCustom(gym({ also: { ...also, label: "" } })), /name of 1 to 40 characters/);
    refused(withCustom(gym({ also: { ...also, reach: "moon" } })), /"near", "town" or "region"/);
    refused(withCustom(gym({ also: { ...also, bands: [[5, 1], [9, 5]] } })), /band/);
    refused(withCustom(gym({ also: { ...also, site: "example.org" } })), /"site" is not part of/);
  });

  test("a field the setup does not have, anywhere in it", () => {
    refused({ ...example(), extra: 1 }, /"extra" is not part of a setup/);
    refused({ ...example(), setup: example() }, /"setup" is not part of a setup/);
    refused({ housing: { bedrooms: 3, garage: true } }, /"garage" is not part of/);
    refused(withCustom(gym({ color: "#fff" })), /"color" is not part of/);
    refused({ glossary: [{ term: "PTO", means: "Paid time off.", source: "x" }] }, /"source" is not part of/);
  });

  test("a starter pack that is not in the catalogue", () => {
    refused({ packs: "chips" }, /list/);
    refused({ packs: ["no-such-pack"] }, /"no-such-pack" is not one of Job Hound's starter packs/);
    refused({ packs: [5] }, /starter packs/);
  });

  test("a glossary that is too long, or has an entry of the wrong size, or a term twice", () => {
    refused({ glossary: "PTO" }, /list/);
    refused({ glossary: Array.from({ length: 151 }, (_, i) => ({ term: `T${i}`, means: "A term." })) }, /at most 150 terms/);
    refused({ glossary: ["PTO"] }, /glossary entry 1/i);
    for (const term of ["", many(41), undefined, "a\nb"]) refused({ glossary: [{ term, means: "x" }] }, /term needs 1 to 40 characters/, JSON.stringify(term));
    for (const means of ["", many(241), undefined]) refused({ glossary: [{ term: "PTO", means }] }, /meaning of "PTO" needs 1 to 240 characters/, JSON.stringify(means));
    refused({ glossary: [{ term: "PTO", means: "Paid time off." }, { term: "pto", means: "Again." }] }, /"pto" twice/);
  });

  test("never throws, whatever it is given", () => {
    const tricky = Object.defineProperty({}, "custom", { enumerable: true, get() { throw new Error("boom"); } });
    for (const raw of [tricky, Object.create(null), { custom: [Object.create(null)] }, { housing: Object.create(null) }]) {
      const out = checkSetup(raw);
      assert.equal(typeof out.ok, "boolean");
    }
  });
});

describe("readSetup: lenient, for every reader", () => {
  test("nothing stored, or something that is not a setup, is the defaults", () => {
    for (const raw of [undefined, null, 5, "setup", [], true, {}]) assert.deepEqual(readSetup(raw), DEFAULTS, String(raw));
  });

  test("a valid setup reads back exactly as checkSetup stores it", () => {
    assert.deepEqual(readSetup(example()), checkSetup(example()).setup);
    const s = accepted(withCustom(gym({ label: " Climbing gym ", site: "Climb.Example.org", bands: [[1, 10], [5, 6]] }), commute({ scope: "metro" })));
    assert.deepEqual(readSetup(s), s);
    assert.deepEqual(readSetup(readSetup(s)), s, "reading twice changes nothing");
  });

  test("a damaged row keeps what is good and drops or repairs the rest", () => {
    const damaged = {
      v: 7, done: "yes", skipped: 1, step: "nowhere",
      housing: { bedrooms: 9, tenure: "lease" },
      off: ["comp", "startup", "nope", 5, "startup"],
      custom: [
        gym({ label: "Climbing gym", site: "https://bad site", reach: "far", bands: [[5, 1], [3, 9]], also: { label: "Crag", look_for: "x" } }),
        { key: "BAD", kind: "manual", scope: "role", label: "Bad key" },
        gym({ label: "A second gym" }),                       // the key is taken: dropped
        gym({ key: "pool", look_for: "x" }),                  // nothing to look for: dropped
        commute({ scope: "nowhere", label: "" }),             // repaired: per role, named by its key
        "not a factor",
        { key: "dog_park", kind: "place", look_for: "the nearest off-leash dog park", label: many(60, "D") }
      ],
      packs: [PACKS[0].id, "nope", PACKS[0].id, 5],
      glossary: [{ term: "PTO", means: "Paid time off." }, { term: "", means: "x" }, "x", { term: "pto", means: "Again." }, { term: "OKR", means: many(300, "m") }]
    };
    assert.deepEqual(readSetup(damaged), {
      v: 1, done: false, skipped: false, step: "",
      housing: { bedrooms: 5, tenure: "both" },
      off: ["startup"],
      custom: [
        gym({ site: "", reach: "town", bands: null, also: null }),
        commute({ label: "commute" }),
        { key: "dog_park", kind: "place", scope: "metro", label: many(40, "D"), tip: "", look_for: "the nearest off-leash dog park", site: "", reach: "town", bands: null, also: null }
      ],
      packs: [PACKS[0].id],
      glossary: [{ term: "PTO", means: "Paid time off." }, { term: "OKR", means: many(240, "m") }]
    });
  });

  test("text on several lines is read as one line", () => {
    const s = readSetup(withCustom(gym({ label: "Climbing\ngym", look_for: "the nearest\tindoor gym" })));
    assert.deepEqual([s.custom[0].label, s.custom[0].look_for], ["Climbing gym", "the nearest indoor gym"]);
  });

  test("more than eight factors or 150 terms keeps the first ones", () => {
    const ten = Array.from({ length: 10 }, (_, i) => commute({ key: `f${i}` }));
    assert.deepEqual(readSetup(withCustom(...ten)).custom.map(f => f.key), ["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7"]);
    const terms = Array.from({ length: 200 }, (_, i) => ({ term: `T${i}`, means: "A term." }));
    assert.equal(readSetup({ glossary: terms }).glossary.length, 150);
  });

  test("a bedroom count written as text or as a fraction is read as the nearest whole number", () => {
    assert.equal(readSetup({ housing: { bedrooms: "2" } }).housing.bedrooms, 2);
    assert.equal(readSetup({ housing: { bedrooms: 3.6 } }).housing.bedrooms, 4);
    assert.equal(readSetup({ housing: { bedrooms: 0 } }).housing.bedrooms, 1);
    assert.equal(readSetup({ housing: { bedrooms: "many" } }).housing.bedrooms, 3);
  });

  test("never throws, whatever is stored", () => {
    const tricky = Object.defineProperty({}, "custom", { enumerable: true, get() { throw new Error("boom"); } });
    const cycle = { custom: [] };
    cycle.custom.push(cycle);
    for (const raw of [tricky, cycle, Object.create(null), { custom: [Object.create(null)] }, { housing: [] }, { glossary: [null] }, { custom: [gym({ also: [] })] }]) {
      const s = readSetup(raw);
      assert.equal(s.v, 1);
      assert.ok(Array.isArray(s.custom));
    }
  });

  test("each answer is a fresh object", () => {
    const a = readSetup(null);
    a.off.push("schools");
    a.housing.bedrooms = 5;
    assert.deepEqual(readSetup(null), DEFAULTS);
    assert.deepEqual(DEFAULT_SETUP, DEFAULTS);
  });
});

describe("factorsOf", () => {
  test("with nothing chosen: every built-in factor is on", () => {
    const f = factorsOf(null);
    assert.deepEqual(f.role, ["comp", "rolefit", "wlb", "turnover", "pace", "mobility", "raise", "springboard", "startup"]);
    assert.deepEqual(f.metro, [
      { key: "affordability", kind: "builtin", label: "Affordability" },
      { key: "schools", kind: "builtin", label: "Schools" },
      { key: "airport", kind: "builtin", label: "Airport" }
    ]);
    assert.deepEqual(f.known, BUILT_IN.map(b => b.key));
  });

  test("the example: a factor switched off is known but not on, and your own factors join their scope", () => {
    const f = factorsOf(example());
    assert.deepEqual(f.role, ["comp", "rolefit", "wlb", "turnover", "pace", "mobility", "raise", "springboard", "commute"]);
    assert.deepEqual(f.metro.map(m => [m.key, m.kind]), [["affordability", "builtin"], ["schools", "builtin"], ["airport", "builtin"], ["gym", "place"]]);
    const place = f.metro.find(m => m.key === "gym");
    assert.deepEqual(place, {
      key: "gym", kind: "place", label: "Climbing gym", tip: "", look_for: "the nearest indoor climbing gym",
      site: "", reach: "near", bands: REACH.near.map(r => [...r]), also: null
    });
    assert.deepEqual(f.known, [...BUILT_IN.map(b => b.key), "gym", "commute"]);
  });

  test("a place's own bands win over its reach, and a second place gets its reach's table when it has none", () => {
    const f = factorsOf(withCustom(gym({
      bands: [[2, 10], [9, 5]],
      also: { label: "Outdoor crag", look_for: "the nearest outdoor climbing area", reach: "region", bands: null }
    })));
    const place = f.metro.find(m => m.key === "gym");
    assert.deepEqual(place.bands, [[2, 10], [9, 5]]);
    assert.deepEqual(place.also, { label: "Outdoor crag", look_for: "the nearest outdoor climbing area", reach: "region", bands: REACH.region.map(r => [...r]) });
  });

  test("a manual factor scored per city is a metro factor of kind manual; per role it is a role key", () => {
    const f = factorsOf(withCustom(commute({ scope: "metro", key: "commute_city", label: "Commute from town" }), commute()));
    assert.deepEqual(f.metro.at(-1), { key: "commute_city", kind: "manual", label: "Commute from town", tip: "Door to door, one way" });
    assert.ok(f.role.includes("commute"));
    assert.ok(!f.role.includes("commute_city"));
  });

  test("a location factor switched off is left out of metro but stays known", () => {
    const f = factorsOf({ off: ["affordability", "airport"] });
    assert.deepEqual(f.metro.map(m => m.key), ["schools"]);
    assert.ok(f.known.includes("affordability") && f.known.includes("airport"));
  });

  test("the tables it hands out are copies: changing one changes nothing else", () => {
    const place = factorsOf(withCustom(gym())).metro.find(m => m.key === "gym");
    place.bands[0][1] = 1;
    place.bands.push([999, 1]);
    assert.equal(REACH.near[0][1], 10);
    assert.deepEqual(factorsOf(withCustom(gym())).metro.find(m => m.key === "gym").bands, REACH.near.map(r => [...r]));
  });

  test("never throws: something that is not a setup gives the defaults", () => {
    const tricky = Object.defineProperty({}, "off", { enumerable: true, get() { throw new Error("boom"); } });
    for (const raw of [undefined, "x", 5, [], tricky]) assert.deepEqual(factorsOf(raw), factorsOf(null));
  });
});

describe("basisOf", () => {
  const base = () => example();
  const basis = raw => basisOf(raw);

  test("is a short string, the same for the same setup", () => {
    const b = basis(base());
    assert.equal(typeof b, "string");
    assert.ok(b.length > 0 && b.length < 300, b);
    assert.equal(basis(base()), b);
  });

  test("does not depend on the order keys or lists were written in", () => {
    const reorder = obj => Object.fromEntries(Object.entries(obj).reverse().map(([k, v]) => [k,
      v && typeof v === "object" && !Array.isArray(v) ? reorder(v) : Array.isArray(v) ? v.map(x => (x && typeof x === "object" && !Array.isArray(x) ? reorder(x) : x)) : v]));
    const a = withCustom(gym(), gym({ key: "dog_park", label: "Dog park", look_for: "the nearest off-leash dog park" }), commute());
    const b = reorder({ ...a, custom: [...a.custom].reverse(), off: ["airport", "startup"] });
    const c = { ...a, off: ["startup", "airport"] };
    assert.equal(basis(b), basis(c));
  });

  test("changes with what city research is asked for: bedrooms, tenure, a location factor, a place", () => {
    const b = basis(base());
    const changes = {
      "bedrooms": { ...base(), housing: { bedrooms: 4, tenure: "both" } },
      "tenure": { ...base(), housing: { bedrooms: 3, tenure: "rent" } },
      "schools off": { ...base(), off: ["startup", "schools"] },
      "airport off": { ...base(), off: ["startup", "airport"] },
      "affordability off": { ...base(), off: ["startup", "affordability"] },
      "what to look for": withCustom(gym({ look_for: "the nearest bouldering gym" }), commute()),
      "the label": withCustom(gym({ label: "Bouldering gym" }), commute()),
      "the site": withCustom(gym({ site: "climb.example.org" }), commute()),
      "the key": withCustom(gym({ key: "gym2" }), commute()),
      "a second place": withCustom(gym({ also: { label: "Crag", look_for: "the nearest outdoor crag", reach: "region", bands: null } }), commute()),
      "a place added": withCustom(gym(), gym({ key: "dog_park", label: "Dog park", look_for: "the nearest off-leash dog park" }), commute()),
      "a place removed": withCustom(commute())
    };
    const seen = new Set([b]);
    for (const [what, raw] of Object.entries(changes)) {
      const other = basis(raw);
      assert.notEqual(other, b, what);
      seen.add(other);
    }
    assert.equal(seen.size, Object.keys(changes).length + 1, "each change gives its own basis");
    const withAlso = also => basis(withCustom(gym({ also }), commute()));
    assert.notEqual(
      withAlso({ label: "Crag", look_for: "the nearest outdoor crag", reach: "region", bands: null }),
      withAlso({ label: "Crag", look_for: "the nearest sport-climbing crag", reach: "region", bands: null }),
      "the second place's look_for");
  });

  test("does not change with what research does not depend on", () => {
    const b = basis(base());
    const same = {
      "walk-through state": { ...base(), done: true, skipped: true, step: "employers" },
      "packs": { ...base(), packs: [PACKS[0].id] },
      "glossary": { ...base(), glossary: [] },
      "a company factor off": { ...base(), off: ["startup", "wlb"] },
      "a manual factor": withCustom(gym(), commute({ label: "Commute time" }), commute({ key: "noise", scope: "metro", label: "Noise" })),
      "a place's bands (they only score)": withCustom(gym({ bands: [[1, 10], [10, 2]] }), commute()),
      "a place's reach (it only scores)": withCustom(gym({ reach: "region" }), commute()),
      "a place's tip": withCustom(gym({ tip: "Bouldering counts." }), commute())
    };
    for (const [what, raw] of Object.entries(same)) assert.equal(basis(raw), b, what);
  });

  test("with affordability off, the housing choice does not matter", () => {
    const off = h => basis({ off: ["affordability"], housing: h });
    assert.equal(off({ bedrooms: 2, tenure: "rent" }), off({ bedrooms: 5, tenure: "buy" }));
  });

  test("never throws: something that is not a setup gives the defaults' basis", () => {
    const tricky = Object.defineProperty({}, "custom", { enumerable: true, get() { throw new Error("boom"); } });
    for (const raw of [undefined, "x", 5, [], tricky]) assert.equal(basis(raw), basis(null));
  });
});

describe("the module itself", () => {
  const src = readFileSync(fileURLToPath(new URL("../../src/domain/setup.mjs", import.meta.url)), "utf8");

  test("reads nothing around it: no files, no environment, no network", () => {
    assert.doesNotMatch(src, /process\.env|node:fs|readFileSync|fetch\(|node:child_process/);
  });

  test("names no model or provider", () => {
    assert.doesNotMatch(src, /claude|sonnet|opus|haiku|anthropic|openai|gpt|gemini|codex/i);
  });
});
