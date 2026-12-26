// The setup row in the web app (js/setup-store.js) and what reads it: the
// data layer that keeps every factor key, scoring with "not scored yet", and
// the sync loop that caches the row like weights but never pushes it.
//   · readSetup is lenient: a damaged row degrades to defaults, never throws
//   · the built-in factors, which can be switched off, the user's own factors
//   · saveSetup: PUT, then cache, then the bus event "setup"; a refusal changes nothing
//   · the live feed and a full pull bring the row in; nothing pushes it back
//   · normalizeJob, weights and presets keep keys they do not know, clamped
//   · matchPct is null when nothing counted; equal weights until the user chooses
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

// ---------- browser stand-ins (before any app module loads) ----------
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  clear: () => ls.clear()
};
const chip = { dataset: {}, textContent: "", title: "", addEventListener() {}, removeEventListener() {} };
globalThis.document = {
  getElementById: id => (id === "syncchip" ? chip : null),
  addEventListener: () => {}, hidden: false, querySelector: () => null, querySelectorAll: () => []
};

const setup = await import("../web/js/setup-store.js");
const st = await import("../web/js/state.js");
const { NEVER_EDITED_ISO } = await import("../web/js/seed.js");
const { matchPct, weightOf, DEFAULT_WEIGHT } = await import("../web/js/scoring.js");
const { gloss, glossaryEntries, PRESETS } = await import("../web/js/glossary.js");
const { on } = await import("../web/js/util.js");
const sync = await import("../web/js/sync.js");
const { KV_KEYS } = await import("../web/js/kv.js");

// ---------- helpers ----------
const GYM = {
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null
};
const COMMUTE = { key: "commute", kind: "manual", scope: "role", label: "Commute", tip: "Door to door, one way" };
const QUIET = { key: "quiet", kind: "manual", scope: "metro", label: "Quiet streets", tip: "" };

// Each row taken must be newer than the one before it, as the feed's are.
let clock = Date.parse("2026-12-17T00:00:00.000Z");
const stamp = () => new Date(clock += 1000).toISOString();
const useSetup = payload => setup.applyRemoteSetup({ key: "setup", payload, updated_at: stamp() });

const events = [];
on("setup", e => events.push(e.detail));

afterEach(() => sync.stopSync());
beforeEach(() => {
  ls.clear();
  st.loadState();
  useSetup({});
  events.length = 0;
});

// ---------- the built-in factors ----------
test("the built-in factors are the twelve without the removed one, each with its scope", () => {
  // The server's order (apps/server/src/domain/setup.mjs); display order is activeFactors'.
  assert.deepEqual(setup.BUILT_IN.map(f => f.key), ["comp", "rolefit", "affordability", "schools", "airport",
    "wlb", "turnover", "pace", "mobility", "raise", "springboard", "startup"]);
  for (const f of setup.BUILT_IN) {
    assert.deepEqual(Object.keys(f).sort(), ["group", "key", "label", "scope", "switchable"], f.key);
    assert.ok(Object.isFrozen(f), f.key);
  }
  const scopes = Object.fromEntries(setup.BUILT_IN.map(f => [f.key, f.scope]));
  assert.deepEqual(scopes, {
    comp: "role", rolefit: "role", raise: "role", springboard: "role", startup: "role", mobility: "role",
    affordability: "metro", schools: "metro", airport: "metro",
    wlb: "role", turnover: "role", pace: "role"
  });
  assert.ok(Object.isFrozen(setup.BUILT_IN));
  const fixed = setup.BUILT_IN.filter(f => !f.switchable).map(f => f.key);
  assert.deepEqual(fixed, ["comp", "rolefit"], "only compensation and role fit cannot be switched off");
});

// ---------- readSetup ----------
test("a missing or damaged setup reads as the defaults, and nothing throws", () => {
  const defaults = {
    v: 1, done: false, skipped: false, step: "", housing: { bedrooms: 3, tenure: "both" },
    off: [], custom: [], packs: [], glossary: []
  };
  for (const raw of [undefined, null, "x", 5, [], {}, { custom: "x", off: {}, glossary: null, housing: [], packs: "a" }]) {
    assert.deepEqual(setup.readSetup(raw), defaults, JSON.stringify(raw));
  }
});

test("readSetup keeps what is valid and drops what is not", () => {
  const s = setup.readSetup({
    v: 7, done: true, skipped: "yes", step: "factors",
    housing: { bedrooms: 2, tenure: "rent" },
    off: ["startup", "comp", "nope", "startup", "airport"],
    packs: ["space", "space", 5, "Bad Id"],
    glossary: [{ term: "PTO", means: "Paid time off." }, { term: "", means: "x" }, { term: "OK", means: "y".repeat(241) }, "junk"],
    custom: [
      { ...GYM, scope: "role", reach: "far", site: "https://www.example.com/x", tip: "t".repeat(201) },
      COMMUTE,
      { ...QUIET, scope: "elsewhere" },
      { ...COMMUTE, label: "Again" },                        // a key already taken
      { key: "comp", kind: "manual", label: "Pay" },        // a built-in key
      { key: "col", kind: "manual", label: "Reserved" },    // a location text field's name
      { key: "Gym2", kind: "manual", label: "Capitals" },
      { key: "g", kind: "manual", label: "Too short" },
      { key: "noisy", kind: "manual", label: "" },
      { key: "far", kind: "place", label: "Look for nothing", look_for: "ab" },
      { key: "odd", kind: "robot", label: "Unknown kind" }
    ]
  });
  assert.equal(s.v, 1);
  assert.equal(s.done, true);
  assert.equal(s.skipped, false);
  assert.equal(s.step, "factors");
  assert.deepEqual(s.housing, { bedrooms: 2, tenure: "rent" });
  assert.deepEqual(s.off, ["airport", "startup"], "built-in order, each once");
  assert.deepEqual(s.packs, ["space"]);
  assert.deepEqual(s.glossary, [{ term: "PTO", means: "Paid time off." }, { term: "OK", means: "y".repeat(240) }],
    "an over-long meaning is cut, an empty term dropped");
  assert.deepEqual(s.custom.map(c => c.key), ["gym", "commute", "quiet", "noisy"]);
  assert.deepEqual(s.custom[0], { ...GYM, reach: "town", tip: "t".repeat(200) },
    "a place is always metro scope; an unknown reach is town, a link for a site is dropped, a long tip is cut");
  assert.deepEqual(s.custom[1], COMMUTE);
  assert.equal(s.custom[2].scope, "role", "a manual factor with no valid scope is scored per role");
  assert.deepEqual(s.custom[3], { key: "noisy", kind: "manual", scope: "role", label: "noisy", tip: "" },
    "a factor with no name is named by its key");
});

test("readSetup: housing, the step, the caps on custom factors and glossary terms", () => {
  assert.deepEqual(setup.readSetup({ housing: { bedrooms: 7, tenure: "lease" } }).housing, { bedrooms: 5, tenure: "both" });
  assert.equal(setup.readSetup({ housing: { bedrooms: "2" } }).housing.bedrooms, 2);
  assert.equal(setup.readSetup({ housing: { bedrooms: 0 } }).housing.bedrooms, 1);
  assert.equal(setup.readSetup({ housing: { bedrooms: "many" } }).housing.bedrooms, 3);
  assert.deepEqual(setup.readSetup({ housing: { bedrooms: 5, tenure: "buy" } }).housing, { bedrooms: 5, tenure: "buy" });
  assert.equal(setup.readSetup({ housing: { bedrooms: 2.5 } }).housing.bedrooms, 3);
  assert.equal(setup.readSetup({ step: 5 }).step, "");
  assert.equal(setup.readSetup({ step: "Not A Step" }).step, "");
  assert.equal(setup.readSetup({ step: "nowhere" }).step, "", "only the walk-through's own steps");
  for (const step of ["welcome", "work", "where", "factors", "employers", "ai", "resume", "done"]) {
    assert.equal(setup.readSetup({ step }).step, step);
  }
  assert.equal(setup.readSetup({ done: "yes" }).done, false);
  const many = Array.from({ length: 10 }, (_, i) => ({ key: `own_${i}`, kind: "manual", label: `Own ${i}` }));
  assert.equal(setup.readSetup({ custom: many }).custom.length, 8);
  const terms = Array.from({ length: 160 }, (_, i) => ({ term: `T${i}`, means: "m" }));
  assert.equal(setup.readSetup({ glossary: terms }).glossary.length, 150);
});

test("readSetup: a place's site, bands and second place", () => {
  const s = setup.readSetup({ custom: [{
    ...GYM, site: "Maps.Example.com", bands: [[2, 10], [5, 8], [10, 5]],
    also: { label: "Bouldering", look_for: "a bouldering gym", reach: "town" }
  }] });
  const g = s.custom[0];
  assert.equal(g.site, "maps.example.com");
  assert.deepEqual(g.bands, [[2, 10], [5, 8], [10, 5]]);
  assert.deepEqual(g.also, { label: "Bouldering", look_for: "a bouldering gym", reach: "town", bands: null });
  const bad = rows => setup.readSetup({ custom: [{ ...GYM, bands: rows }] }).custom[0].bands;
  assert.equal(bad([[5, 8], [2, 10]]), null, "miles must rise");
  assert.equal(bad([[2, 5], [5, 8]]), null, "scores never go up");
  assert.deepEqual(bad([[0.5, 10], [2, 10], [7.5, 4]]), [[0.5, 10], [2, 10], [7.5, 4]], "a score may stay level");
  assert.equal(bad([[5, 7.5]]), null, "scores are whole numbers");
  assert.equal(bad([]), null);
  assert.equal(bad([[2, 11]]), null, "scores are 1 to 10");
  assert.equal(bad(Array.from({ length: 13 }, (_, i) => [i + 1, 10])), null, "at most 12 rows");
  assert.equal(setup.readSetup({ custom: [{ ...GYM, also: { label: "", look_for: "x" } }] }).custom[0].also, null);
});

test("readSetup: text on several lines reads as one line; a name every object has is not a key", () => {
  const s = setup.readSetup({ custom: [
    { ...GYM, label: "Climbing\ngym", look_for: "the nearest\tindoor gym" },
    { key: "constructor", kind: "manual", scope: "role", label: "Builder" }
  ] });
  assert.deepEqual([s.custom[0].label, s.custom[0].look_for], ["Climbing gym", "the nearest indoor gym"]);
  assert.deepEqual(s.custom.map(c => c.key), ["gym"]);
  assert.equal(setup.readSetup({ custom: [{ ...GYM, label: "D".repeat(60) }] }).custom[0].label, "D".repeat(40));
});

// The rules are written once for the web (setup-store.js) and once for Job
// Hound (apps/server/src/domain/setup.mjs); these pin them to each other.
// Packs are left out: only the server knows which ones exist.
test("the web reads a setup exactly as Job Hound does", async () => {
  const server = await import("../server/src/domain/setup.mjs");
  const plain = list => list.map(b => [b.key, b.scope, b.label, b.switchable]);
  assert.deepEqual(plain(setup.BUILT_IN), plain(server.BUILT_IN), "the built-in factors: keys, scopes, labels, which can be off");
  // `group` means two things: on the server, which research scores the factor
  // (the employer call for "company"); on the web, where it is shown. Four
  // factors the employer call scores have always been shown under career.
  // Any other difference is drift.
  const differ = setup.BUILT_IN.filter(b => b.group !== server.BUILT_IN.find(s => s.key === b.key).group)
    .map(b => `${b.key}: web ${b.group}, server ${server.BUILT_IN.find(s => s.key === b.key).group}`);
  assert.deepEqual(differ, ["mobility: web career, server company", "raise: web career, server company",
    "springboard: web career, server company", "startup: web career, server company"]);
  for (const [k, v] of Object.entries(setup.LIMITS)) assert.deepEqual(v, server.LIMITS[k], `LIMITS.${k}`);
  assert.deepEqual([...setup.STEPS], [...server.STEPS]);
  const rows = [
    undefined, null, "setup", [], {}, { v: 7, done: "yes", skipped: 1, step: "nowhere" },
    { done: true, step: "employers", housing: { bedrooms: "2", tenure: "rent" }, off: ["comp", "startup", "nope", 5, "startup", "airport"] },
    { housing: { bedrooms: 9.4 } }, { housing: { bedrooms: 0, tenure: "lease" } }, { housing: { bedrooms: "many" } }, { housing: [] },
    { custom: [
      { ...GYM, label: "Climbing\ngym", site: "https://bad site", reach: "far", bands: [[5, 1], [3, 9]], also: { label: "Crag", look_for: "x" } },
      { key: "BAD", kind: "manual", scope: "role", label: "Bad key" },
      { ...GYM, label: "A second gym" },
      { ...GYM, key: "pool", look_for: "x" },
      { ...COMMUTE, scope: "nowhere", label: "" },
      "not a factor",
      { key: "dog_park", kind: "place", look_for: "the nearest off-leash dog park", label: "D".repeat(60), site: " Parks.Example.ORG " },
      { key: "constructor", kind: "manual", label: "Builder" },
      { key: "col", kind: "manual", label: "Reserved" },
      { ...QUIET, tip: "t".repeat(230) }
    ] },
    { custom: [{ ...GYM, bands: [[0.5, 10], [2, 10], [7.5, 4]], also: { label: "Crag", look_for: "the nearest crag", reach: "region", bands: [[20, 10], [60, 6]] } }] },
    { custom: [{ ...GYM, bands: [[6000, 2]], site: "192.168.1.1" }, { ...GYM, key: "gym2", site: "example", bands: [] }, { ...GYM, key: "gym3", site: "a.io" }] },
    { custom: Array.from({ length: 10 }, (_, i) => ({ ...COMMUTE, key: `f${i}` })) },
    { glossary: [{ term: "PTO", means: "Paid time off." }, { term: "", means: "x" }, "x", { term: "pto", means: "Again." }, { term: "OKR", means: "m".repeat(300) }, { term: " Q&A\t", means: " Questions\nand answers " }] }
  ];
  for (const raw of rows) assert.deepEqual(setup.readSetup(raw), server.readSetup(raw), JSON.stringify(raw)?.slice(0, 120));

  // Packs. Only Job Hound knows which exist and their order, so it keeps the
  // ones it has, in its catalogue's order; the web keeps any pack-like id once,
  // in the order given. The web caches only rows Job Hound stored (already in
  // its form), and every setup it saves goes through Job Hound's check, so on
  // those rows the two agree.
  const { PACKS } = await import("../server/src/domain/config.mjs");
  const real = PACKS.map(p => p.id);
  for (const packs of [real, [], "x", [5, null, real[2]], [real[0], real[0], real[3]]]) {
    assert.deepEqual(setup.readSetup({ packs }), server.readSetup({ packs }), JSON.stringify(packs));
  }
  for (const packs of [[...real].reverse(), [real[1], real[1], real[0]], [real[0], "no-such-pack"]]) {
    const stored = server.readSetup({ packs });
    assert.deepEqual(setup.readSetup(stored), stored, `a row Job Hound stored: ${JSON.stringify(packs)}`);
    assert.ok(stored.packs.every(p => setup.readSetup({ packs }).packs.includes(p)), "the web drops no pack Job Hound keeps");
  }
  assert.deepEqual(setup.readSetup({ packs: [real[0], "no-such-pack"] }).packs, [real[0], "no-such-pack"], "the web cannot tell a pack that does not exist");
});

// ---------- the factor list ----------
test("activeFactors: every built-in factor in display order when nothing is set", () => {
  const f = setup.activeFactors();
  assert.deepEqual(f.map(x => x.key), ["comp", "rolefit", "raise", "springboard", "startup", "mobility",
    "affordability", "schools", "airport", "wlb", "turnover", "pace"]);
  assert.deepEqual([...new Set(f.map(x => x.group))], ["career", "location", "company"]);
  for (const x of f) {
    assert.equal(typeof x.label, "string"); assert.ok(x.label);
    assert.equal(typeof x.tip, "string"); assert.ok(x.tip);
    assert.equal(x.custom, false);
  }
});

test("activeFactors: switched-off factors leave, the user's own join their group", () => {
  useSetup({ off: ["startup", "airport"], custom: [GYM, COMMUTE, QUIET] });
  const f = setup.activeFactors();
  assert.deepEqual(f.map(x => x.key), ["comp", "rolefit", "raise", "springboard", "mobility",
    "affordability", "schools", "gym", "quiet", "wlb", "turnover", "pace", "commute"]);
  const gym = f.find(x => x.key === "gym");
  assert.deepEqual({ ...gym, tip: undefined }, { key: "gym", label: "Climbing gym", tip: undefined, scope: "metro", group: "location", custom: true, kind: "place" });
  assert.ok(gym.tip, "a factor with no tip of its own still says what it is");
  assert.equal(f.find(x => x.key === "commute").group, "yours");
  assert.equal(f.find(x => x.key === "commute").tip, "Door to door, one way");
  assert.equal(f.find(x => x.key === "quiet").group, "location");
  assert.deepEqual(setup.knownKeys().sort(), [...setup.BUILT_IN.map(b => b.key), "commute", "gym", "quiet"].sort(),
    "known keys include switched-off ones");
  assert.equal(setup.scopeOf("gym"), "metro");
  assert.equal(setup.scopeOf("commute"), "role");
  assert.equal(setup.scopeOf("airport"), "metro", "a switched-off factor keeps its scope");
  assert.equal(setup.scopeOf("nothing"), null);
});

test("unknownKeysInData names every factor key the data carries that the setup does not", () => {
  useSetup({ custom: [GYM] });
  st.addJob({ company: "A", role: "R", scores: { comp: 5, oldkey: 4 }, loc_: { ls: { gym: 7, place_two: 6 }, extra_text: "3 mi" } });
  st.setWeights({ weightonly: 3 });
  st.savePreset("Mine", { comp: 5, presetonly: 2 });
  assert.deepEqual(setup.unknownKeysInData(), ["extra_text", "oldkey", "place_two", "presetonly", "weightonly"]);
});

test("glossaryTerms are the user's own, and gloss() uses them as soon as the setup changes", () => {
  assert.equal(gloss("We offer PTO"), "We offer PTO".replace("PTO", gloss("PTO")), "built-in terms work with no setup");
  assert.doesNotMatch(gloss("Ships via QZX"), /class="tip"/);
  useSetup({ glossary: [{ term: "QZX", means: "A made-up term for this test." }, { term: "Q&A", means: "Questions and answers." }] });
  assert.deepEqual(setup.glossaryTerms(), [{ term: "QZX", means: "A made-up term for this test." }, { term: "Q&A", means: "Questions and answers." }]);
  assert.match(gloss("Ships via QZX"), /data-tip="A made-up term for this test\.">QZX<\/span>/);
  assert.match(gloss("A Q&A round"), />Q&amp;A<\/span>/, "a term with an ampersand matches through escaping");
  assert.ok(glossaryEntries().some(([t]) => t === "QZX"), "the help lists the user's terms too");
  useSetup({});
  assert.doesNotMatch(gloss("Ships via QZX"), /class="tip"/, "and forgets them when they are removed");
});

test("the built-in glossary is general: no field's acronyms, nothing about one person", () => {
  const terms = glossaryEntries().map(([t]) => t);
  for (const t of ["ITAR", "RSU", "COL", "WLB", "PTO"]) assert.ok(terms.includes(t), t);
  assert.ok(terms.length <= 15, `${terms.length} built-in terms`);
});

// ---------- saveSetup ----------
function fakeFetch(answer) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined });
    const { status, body } = await answer(url, init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  f.calls = calls;
  return f;
}

test("saveSetup: PUT to Job Hound, then cache, then the 'setup' event", async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const stored = { key: "setup", payload: { ...setup.readSetup({ custom: [GYM] }) }, updated_at: stamp() };
  const saved = globalThis.fetch;
  globalThis.fetch = fakeFetch(async () => { await gate; return { status: 200, body: { ok: true, applied: true, row: stored } }; });
  try {
    const p = setup.saveSetup({ custom: [GYM] });
    await new Promise(r => setImmediate(r));
    assert.deepEqual(globalThis.fetch.calls, [{ url: "/api/settings/setup", method: "PUT", body: { payload: { custom: [GYM] } } }]);
    assert.equal(setup.activeFactors().some(f => f.key === "gym"), false, "nothing changes before Job Hound has it");
    assert.equal(events.length, 0);
    release();
    const out = await p;
    assert.equal(out.custom[0].key, "gym");
    assert.ok(setup.activeFactors().some(f => f.key === "gym"));
    assert.equal(events.length, 1);
    assert.equal(events[0].custom[0].key, "gym");
    assert.deepEqual(JSON.parse(ls.get(setup.SETUP_STORAGE_KEY)).row, stored, "kept in this browser for the next first paint");
    assert.equal(setup.hasSetupRow(), true);
  } finally { globalThis.fetch = saved; }
});

test("saveSetup: a refusal (a bad setup, or a paired phone) throws Job Hound's sentence and changes nothing", async () => {
  const saved = globalThis.fetch;
  for (const [status, error] of [[400, "A factor's name must be 1 to 40 characters."], [403, "Setup can only be changed on the computer Job Hound runs on."]]) {
    globalThis.fetch = fakeFetch(async () => ({ status, body: { ok: false, error } }));
    try {
      const before = JSON.stringify(setup.getSetup());
      await assert.rejects(setup.saveSetup({ custom: [{ ...GYM, label: "" }] }), e => e.message === error && e.status === status);
      assert.equal(JSON.stringify(setup.getSetup()), before);
      assert.equal(events.length, 0);
    } finally { globalThis.fetch = saved; }
  }
});

// updateSetup reads the row Job Hound
// holds and saves over that one (a compare-and-swap), so the fake here keeps
// a row and the store's stamp rule instead of answering every PUT alike.
test("updateSetup changes only what it is given, one change after another, each on top of the last", async () => {
  const kept = useSetup({ off: ["pace"], custom: [GYM], housing: { bedrooms: 2, tenure: "rent" } }) && setup.setupRow();
  let row = kept;
  const saved = globalThis.fetch;
  const sent = [];
  globalThis.fetch = fakeFetch(async (url, init) => {
    if ((init.method || "GET") === "GET") return { status: 200, body: { ok: true, row } };
    const body = JSON.parse(init.body);
    sent.push(body.payload);
    await new Promise(r => setTimeout(r, 5));
    if (body.updated_at && !(body.updated_at > row.updated_at)) return { status: 200, body: { ok: true, applied: false, row } };
    row = { key: "setup", payload: body.payload, updated_at: body.updated_at || stamp() };
    return { status: 200, body: { ok: true, applied: true, row } };
  });
  try {
    const a = setup.updateSetup({ step: "where" });
    const b = setup.updateSetup({ housing: { bedrooms: 4, tenure: "buy" } });
    await Promise.all([a, b]);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].step, "where", "the second change is made on top of the first");
    const now = setup.getSetup();
    assert.equal(now.step, "where");
    assert.deepEqual(now.housing, { bedrooms: 4, tenure: "buy" });
    assert.deepEqual(now.off, ["pace"], "what was not given stays as it was");
    assert.equal(now.custom[0].key, "gym");
  } finally { globalThis.fetch = saved; }
});

test("the cached row is read at load, before Job Hound answers (a fresh copy of the module)", async () => {
  const row = { key: "setup", payload: { off: ["schools"] }, updated_at: stamp() };
  ls.set(setup.SETUP_STORAGE_KEY, JSON.stringify({ row }));
  const fresh = await import(`../web/js/setup-store.js?fresh=${Date.now()}`);
  assert.equal(fresh.activeFactors().some(f => f.key === "schools"), false);
  assert.equal(fresh.hasSetupRow(), true);
  ls.set(setup.SETUP_STORAGE_KEY, "{not json");
  const broken = await import(`../web/js/setup-store.js?broken=${Date.now()}`);
  assert.equal(broken.hasSetupRow(), false);
  assert.equal(broken.activeFactors().length, 12);
});

test("an older row never replaces a newer one; another tab's newer row is taken", () => {
  useSetup({ off: ["pace"] });
  assert.equal(setup.applyRemoteSetup({ key: "setup", payload: {}, updated_at: "2000-01-01T00:00:00.000Z" }), false);
  assert.ok(setup.getSetup().off.includes("pace"));
  const other = { row: { key: "setup", payload: { off: ["wlb"] }, updated_at: stamp() } };
  events.length = 0;
  assert.equal(setup.setupFromOtherTab(setup.SETUP_STORAGE_KEY, JSON.stringify(other)), true);
  assert.deepEqual(setup.getSetup().off, ["wlb"]);
  assert.equal(events.length, 1);
  assert.equal(setup.setupFromOtherTab("jobdash_v2", JSON.stringify(other)), false);
  assert.equal(setup.setupFromOtherTab(setup.SETUP_STORAGE_KEY, "{bad"), false);
});

// ---------- sync ----------
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
function fakeServer() {
  const srv = { jobs: new Map(), settings: new Map(), calls: [] };
  srv.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    srv.calls.push({ url, method, body });
    if (url === "/api/health") return reply(200, { ok: true, version: "0.1.0" });
    if (url === "/api/jobs" && method === "GET") return reply(200, { ok: true, rows: [...srv.jobs.values()] });
    if (url === "/api/jobs") {
      for (const r of body.rows) srv.jobs.set(r.id, { id: r.id, payload: r.payload, updated_at: r.updated_at, deleted: !!r.deleted });
      return reply(200, { ok: true, applied: body.rows, skipped: [] });
    }
    if (url === "/api/settings") return reply(200, { ok: true, rows: [...srv.settings.values()] });
    const key = decodeURIComponent(url.slice("/api/settings/".length));
    if (method === "GET") return reply(200, { ok: true, row: srv.settings.get(key) || null });
    const row = { key, payload: body.payload, updated_at: body.updated_at || new Date().toISOString() };
    srv.settings.set(key, row);
    return reply(200, { ok: true, applied: true, row });
  };
  return srv;
}
class FakeES {
  static CLOSED = 2;
  static all = [];
  constructor(url) { this.url = url; this.listeners = {}; FakeES.all.push(this); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  send(t, data = {}) { for (const fn of this.listeners[t] || []) fn({ type: t, data: JSON.stringify(data) }); }
  close() {}
}
const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

test("the setup is not a kv row: the push loop never sends it (only the computer may, through its own check)", () => {
  assert.ok(!KV_KEYS.includes("setup"));
});

test("the live feed brings the setup in and says so on the bus; a full pull does too", async () => {
  const srv = fakeServer();
  srv.settings.set("setup", { key: "setup", payload: { off: ["turnover"] }, updated_at: stamp() });
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  FakeES.all.at(-1).send("hello", {});
  await settle();
  assert.deepEqual(setup.getSetup().off, ["turnover"], "taken from the first pull");
  assert.ok(events.some(e => e.off.includes("turnover")));
  events.length = 0;
  FakeES.all.at(-1).send("setting", { key: "setup", payload: { off: ["pace"] }, updated_at: stamp() });
  assert.deepEqual(setup.getSetup().off, ["pace"]);
  assert.equal(events.length, 1);
  assert.ok(!srv.calls.some(c => c.method === "PUT" && c.url === "/api/settings/setup"), "nothing pushed the setup back");
});

test("a pull that finds no setup row forgets the one this browser kept (a fresh data folder)", async () => {
  useSetup({ off: ["pace"] });
  events.length = 0;
  const srv = fakeServer();
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  FakeES.all.at(-1).send("hello", {});
  await settle();
  assert.equal(setup.hasSetupRow(), false);
  assert.deepEqual(setup.getSetup().off, []);
  assert.equal(events.length, 1);
});

test("a new install pushes no weights until the user chooses some", async () => {
  const srv = fakeServer();
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  FakeES.all.at(-1).send("hello", {});
  await settle();
  assert.equal(srv.settings.has("weights"), false, "no weights row for a new install");
  assert.deepEqual(st.state.weights, {});
  st.setWeight("comp", 9);
  await sync.flush();
  assert.deepEqual(srv.settings.get("weights").payload, { weights: { comp: 9 } });
});

// ---------- scoring ----------
test("matchPct is null when nothing counted, and every active factor weighs the same until the user chooses", () => {
  const empty = st.normalizeJob({ company: "A", role: "R" });
  assert.equal(matchPct(empty, {}), null);
  assert.equal(DEFAULT_WEIGHT, 5);
  assert.equal(weightOf({}, "comp"), 5);
  assert.equal(weightOf({ comp: 0 }, "comp"), 0);
  assert.equal(weightOf({}, "constructor"), 5, "a key named like an object's own property is not read from the prototype");
  const two = st.normalizeJob({ scores: { comp: 10, pace: 4 } });
  assert.equal(matchPct(two, {}), 70);
  assert.equal(matchPct(two, { comp: 0, pace: 0 }), null, "every scored factor weighted 0: nothing counted");
  useSetup({ off: ["pace"] });
  assert.equal(matchPct(two, {}), 100, "a switched-off factor is left out");
  const offOnly = st.normalizeJob({ scores: { pace: 9, stray: 9 } });
  assert.equal(matchPct(offOnly, {}), null, "scores only for factors that are off or unknown count for nothing");
  useSetup({ custom: [GYM] });
  const withGym = st.normalizeJob({ scores: { comp: 5 }, loc_: { ls: { gym: 9 } } });
  assert.equal(matchPct(withGym, {}), 70, "a user's own factor counts");
});

test("cleanup never calls a role not scored yet a low match", async () => {
  const { judge } = await import("../web/js/cleanup.js");
  const quiet = { match: null, rolefit: null, opens: 0, clicks: 0, edits: 0, searchHits: 0, minutesOpen: 0, daysSeen: 0, ageDays: 30, stars: 0, notes: false };
  const v = judge(quiet, 30);
  assert.doesNotMatch(v.reason, /Low match|null/);
  const seen = judge({ ...quiet, daysSeen: 9 }, 30);
  assert.equal(seen.confidence, 0.65, "an unscored role is not treated as a poor one");
  assert.doesNotMatch(judge({ ...quiet, opens: 1, ageDays: 3 }, 3).reason, /null/);
  assert.match(judge({ ...quiet, opens: 2 }, 30).reason, /not scored yet/);
});

// ---------- the data layer keeps every key ----------
test("normalizeJob keeps factor keys it does not know (clamped) and drops only what is not a key", () => {
  const j = st.normalizeJob({
    scores: { comp: 99, gym_score: 0, stray: "7", "__proto__": 5, "Bad Key": 4, nothing: "x" },
    loc_: { schools: "A-", gym: "Summit Walls, 3.1 mi / 9 min", quiet: "residential", count: 4, ls: { gym: 9.6, other: 2, airport: -4 } },
    why: { gym: { note: "nearest wall", src: "https://example.test/g" } }
  });
  assert.deepEqual(j.scores, { comp: 10, gym_score: 1, stray: 7 });
  assert.equal(Object.getPrototypeOf(j.scores), Object.prototype);
  assert.deepEqual(j.loc_.ls, { gym: 10, other: 2, airport: 1 });
  assert.equal(j.loc_.gym, "Summit Walls, 3.1 mi / 9 min");
  assert.equal(j.loc_.quiet, "residential");
  assert.equal(j.loc_.count, undefined, "only text is kept as a location string");
  for (const k of ["schools", "col", "rent", "buy", "airport"]) assert.equal(typeof j.loc_[k], "string", `loc_.${k}`);
  assert.deepEqual(j.why.gym, { note: "nearest wall", src: "https://example.test/g" });
});

test("weights and presets keep keys they do not know, clamped 0-10", () => {
  assert.equal(st.applyRemoteWeights({ key: "weights", payload: { weights: { gym: 7, comp: 15, pace: -3, junk: "x", "Bad Key": 3 } }, updated_at: stamp() }), true);
  assert.deepEqual(st.state.weights, { gym: 7, comp: 10, pace: 0 });
  st.applyRemotePresets({ key: "weight_presets", payload: { presets: [{ id: "p", name: "Mine", weights: { gym: 4, comp: 11 } }] }, updated_at: stamp() });
  assert.deepEqual(st.listPresets()[0].weights, { gym: 4, comp: 10 });
});

test("a new browser has no weights; a cached copy of the old defaults that nobody chose is dropped", () => {
  assert.deepEqual(st.state.weights, {});
  assert.equal(st.weightsChosen(), false);
  ls.set("jobdash_v2", JSON.stringify({ jobs: [], weights: { comp: 7, schools: 8 }, weightsUpdatedAt: NEVER_EDITED_ISO }));
  st.loadState();
  assert.deepEqual(st.state.weights, {});
  ls.set("jobdash_v2", JSON.stringify({ jobs: [], weights: { comp: 2 }, weightsUpdatedAt: "2026-12-01T00:00:00.000Z" }));
  st.loadState();
  assert.deepEqual(st.state.weights, { comp: 2 });
  assert.equal(st.weightsChosen(), true);
});

test("Edit scores gives a first score to any active factor, in the place its scope says", () => {
  useSetup({ custom: [GYM, COMMUTE] });
  const j = st.addJob({ company: "A", role: "R", loc_: { ls: { stray_metro: 3 } } });
  st.setJobScore(j.id, "gym", 8);
  st.setJobScore(j.id, "commute", 6);
  st.setJobScore(j.id, "schools", 7);
  st.setJobScore(j.id, "stray_metro", 9);
  st.setJobScore(j.id, "unknown_one", 4);
  const after = st.getJob(j.id);
  assert.deepEqual(after.loc_.ls, { stray_metro: 9, gym: 8, schools: 7 });
  assert.deepEqual(after.scores, { commute: 6, unknown_one: 4 });
  const before = after.updated_at;
  assert.equal(st.setJobScore(j.id, "gym", ""), null, "an emptied box sets nothing");
  assert.equal(st.getJob(j.id).loc_.ls.gym, 8);
  assert.equal(st.getJob(j.id).updated_at, before);
});

test("presets: a saved preset holds every active factor's weight; a template leaves the user's own factors alone", () => {
  useSetup({ custom: [COMMUTE] });
  st.setWeights({ comp: 9 });
  const p = st.savePreset("Pay");
  assert.equal(p.weights.comp, 9);
  assert.equal(p.weights.commute, 5, "a weight never chosen is saved as the equal weight it had");
  assert.equal(p.weights.pace, 5);
  assert.equal(st.matchingPreset({}).name, "Pay");
  st.setWeight("commute", 2);
  assert.equal(st.matchingPreset({}), null);
  st.setWeights(PRESETS.career);
  assert.equal(st.state.weights.commute, 2, "a template is over the built-in factors only");
  assert.deepEqual(st.matchingPreset(PRESETS), { kind: "builtin", id: "career" });
  for (const t of Object.values(PRESETS)) {
    assert.deepEqual(Object.keys(t).sort(), setup.BUILT_IN.map(b => b.key).sort(), "every template names exactly the built-in factors");
  }
});

test("the export file carries the setup row as stored (null when there is none)", () => {
  assert.deepEqual(Object.keys(JSON.parse(st.exportBlob())).sort(), ["jobs", "people", "presets", "schemaVersion", "seedVersion", "setup", "weights"]);
  useSetup({ off: ["pace"], custom: [GYM] });
  const file = JSON.parse(st.exportBlob());
  assert.deepEqual(file.setup.off, ["pace"]);
  assert.equal(file.setup.custom[0].key, "gym");
  ls.clear();
  st.loadState();
  setup.applyPulledSetup(null, setup.setupMark());
  assert.equal(JSON.parse(st.exportBlob()).setup, null);
});
