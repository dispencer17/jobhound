// What the user sees follows the setup (js/render.js, js/events.js): the
// sort menu, the Priorities sliders, a role's factor rows and location
// detail, the compare table and the methodology are all built from the
// active factors, and a role with nothing scored says "Not scored yet"
// instead of a red 0. One version in the header, the build in the footer.
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------- a page with any element a module asks for ----------
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  clear: () => ls.clear()
};
const els = new Map();
const make = id => ({
  id, innerHTML: "", textContent: "", value: "", hidden: false, dataset: {}, style: {},
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  addEventListener() {}, setAttribute() {}, querySelector: () => null, querySelectorAll: () => []
});
const $ = id => { if (!els.has(id)) els.set(id, make(id)); return els.get(id); };
globalThis.document = {
  getElementById: $, addEventListener() {}, hidden: false, activeElement: null,
  querySelector: () => null, querySelectorAll: () => []
};
globalThis.fetch = async () => { throw new TypeError("no network in tests"); };

const setup = await import("../web/js/setup-store.js");
const st = await import("../web/js/state.js");
const render = await import("../web/js/render.js");
const version = await import("../web/js/version.js");

const GYM = { key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "", look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null };
const COMMUTE = { key: "commute", kind: "manual", scope: "role", label: "Commute", tip: "Door to door, one way" };
let clock = Date.parse("2026-12-17T00:00:00.000Z");
const useSetup = payload => setup.applyRemoteSetup({ key: "setup", payload, updated_at: new Date(clock += 1000).toISOString() });
const options = () => [...$("sort").innerHTML.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);

beforeEach(() => {
  ls.clear();
  els.clear();
  st.loadState();
  st.ui.editScores = false;
  st.ui.sortDir = "desc";
  useSetup({});
  $("sort").value = "match";
});

test("the sort menu lists the active factors, in their order, between the fixed sorts", () => {
  render.renderSortOptions();
  assert.deepEqual(options(), ["match", "salary", "comp", "rolefit", "raise", "springboard", "startup", "mobility",
    "affordability", "schools", "airport", "wlb", "turnover", "pace", "company", "role", "location", "status", "deadline", "added"]);
  assert.match($("sort").innerHTML, /<option value="schools">Sort: Schools<\/option>/);
  $("sort").value = "airport";
  useSetup({ off: ["airport"], custom: [GYM, COMMUTE] });
  render.renderSortOptions();
  assert.ok(!options().includes("airport"));
  assert.ok(options().includes("gym") && options().includes("commute"));
  assert.match($("sort").innerHTML, /<option value="gym">Sort: Climbing gym<\/option>/);
  assert.equal($("sort").value, "match", "a sort whose factor was switched off falls back to Best match");
  $("sort").value = "gym";
  render.renderSortOptions();
  assert.equal($("sort").value, "gym", "a sort that is still there is kept");
  assert.match($("sort").innerHTML, /<option value="gym" selected>/);
});

test("a role with nothing scored says 'Not scored yet', in a neutral colour, and sorts last either way", () => {
  const none = st.addJob({ company: "Blank Co", role: "Unscored" });
  const high = st.addJob({ company: "High Co", role: "Strong", scores: { comp: 9, rolefit: 9 } });
  const low = st.addJob({ company: "Low Co", role: "Weak", scores: { comp: 2, rolefit: 3 } });
  st.ui.view = "cards";
  render.renderCards();
  const cards = $("cards").innerHTML;
  const blank = cards.slice(cards.indexOf(`data-id="${none.id}"`));
  const scoreblock = blank.slice(blank.indexOf("scoreblock"), blank.indexOf("cmp"));
  assert.match(scoreblock, /Not scored yet/);
  assert.match(scoreblock, />—</);
  assert.doesNotMatch(scoreblock, /var\(--poor\)/);
  assert.doesNotMatch(scoreblock, /\/100/);
  assert.deepEqual(render.shownIds(), [high.id, low.id, none.id]);
  st.ui.sortDir = "asc";
  assert.deepEqual(render.shownIds(), [low.id, high.id, none.id]);
  $("sort").value = "comp";
  st.ui.sortDir = "asc";
  assert.deepEqual(render.shownIds(), [low.id, high.id, none.id], "a factor sort puts a role without that score last too");

  st.ui.view = "table";
  render.renderCards();
  const row = $("tbody").innerHTML.split("<tr").find(r => r.includes(`data-id="${none.id}"`) && r.includes("scorecell"));
  assert.match(row, /Not scored yet/);
  assert.doesNotMatch(row, /var\(--poor\)/);
});

// After Clear (every weight 0) nothing counts in the match, but the role does
// have scores: saying "Not scored yet" there would send the user looking for
// research that is already done.
test("a role with scores whose factors are all weighted 0 says nothing is weighted, not 'Not scored yet'", () => {
  const j = st.addJob({ company: "Weighed Co", role: "Scored", scores: { comp: 7, rolefit: 8 } });
  st.setWeights(Object.fromEntries(setup.activeFactors().map(f => [f.key, 0])));
  st.ui.view = "cards";
  render.renderCards();
  const cards = $("cards").innerHTML;
  const block = cards.slice(cards.indexOf(`data-id="${j.id}"`)).split("cmp")[0];
  assert.match(block, /scoreblock unscored/);
  assert.match(block, /Nothing weighted/);
  assert.doesNotMatch(block, /Not scored yet/);
  st.ui.view = "table";
  render.renderCards();
  const row = $("tbody").innerHTML.split("<tr").find(r => r.includes(`data-id="${j.id}"`) && r.includes("scorecell"));
  assert.match(row, /Nothing weighted/);
  assert.match(row, /title="[^"]*weighted 0[^"]*Priorities/);
});

test("the stylesheet gives an unscored role's dash and words the neutral colour", () => {
  const css = readFileSync(new URL("../web/css/app.css", import.meta.url), "utf8");
  assert.match(css, /\.scoreblock\.unscored \.sv\{[^}]*color:var\(--muted2\)/);
  assert.match(css, /\.scorecell\.unscored \.scorenum\{[^}]*color:var\(--muted2\)/);
});

test("Top match counts only scored roles; with none it shows a dash and no role", () => {
  st.addJob({ company: "Blank Co", role: "Unscored" });
  render.renderKPIs();
  assert.doesNotMatch($("kpis").innerHTML, /Top match ·/);
  assert.match($("kpis").innerHTML, /–/);
  st.addJob({ company: "Scored Co", role: "Analyst", scores: { rolefit: 6 } });
  render.renderKPIs();
  assert.match($("kpis").innerHTML, />60<\/div>/);
  assert.match($("kpis").innerHTML, /Analyst — Scored Co/);
});

test("compare shows a dash for a role not scored yet, and rows for the active factors only", () => {
  useSetup({ off: ["airport"], custom: [GYM], housing: { bedrooms: 2, tenure: "rent" } });
  const a = st.addJob({ company: "A Co", role: "R1", loc_: { rent: "2BR median $1,900/mo", gym: "Summit Walls, 3 mi / 8 min" } });
  const b = st.addJob({ company: "B Co", role: "R2", scores: { comp: 8 } });
  st.ui.compare = [a.id, b.id];
  const html = render.compareHTML();
  assert.match(html, /<td class="rl">Match<\/td><td>—<\/td>/);
  assert.match(html, /Climbing gym/);
  assert.match(html, /Rent \(2BR\)/);
  assert.doesNotMatch(html, /Buy \(/, "the user rents: no buy row");
  assert.doesNotMatch(html, />Airport</, "a switched-off factor has no row");
  assert.match(html, /Summit Walls, 3 mi \/ 8 min/);
});

test("a role's location detail follows the setup: housing by bedroom count, the user's own places, nothing switched off", () => {
  useSetup({ off: ["airport"], custom: [GYM], housing: { bedrooms: 2, tenure: "rent" } });
  const j = st.normalizeJob({ id: "loc1", company: "A", role: "R", loc: "Springfield", loc_: { col: "COL 98", rent: "2BR median $1,900/mo", airport: "12 mi", gym: "Summit Walls, 3 mi / 8 min" } });
  const html = render.cardBody(j);
  const detail = html.slice(html.indexOf("Location detail"));
  assert.match(detail, /Housing — rent \(2BR\)/);
  assert.doesNotMatch(detail, /Housing — buy/);
  assert.match(detail, /Climbing gym<\/span><span class="v">Summit Walls/);
  assert.doesNotMatch(detail, /Airport/);
  assert.match(detail, /Cost of living/);
  useSetup({ off: ["affordability", "schools", "airport"] });
  assert.doesNotMatch(render.cardBody(j), /Location detail/, "no location factor on: no location section");
});

test("the factor rows of a role are the active factors; Edit scores offers a box for every one not scored yet", () => {
  useSetup({ off: ["startup"], custom: [COMMUTE] });
  const j = st.normalizeJob({ id: "m1", company: "A", role: "R", scores: { comp: 7, startup: 9 } });
  const read = () => render.cardBody(j);
  assert.match(read(), /data-k="comp"/);
  assert.doesNotMatch(read(), /data-k="startup"/, "a switched-off factor's score is kept but not shown");
  assert.doesNotMatch(read(), /data-k="commute"/, "outside Edit scores an unscored factor has no row");
  st.ui.editScores = true;
  const html = read();
  assert.match(html, /<input class="scorein"[^>]*value=""[^>]*data-k="commute"/);
  assert.match(html, /data-k="rolefit"/);
  assert.match(html, /<h3>Yours<\/h3>/);
});

test("the Priorities sliders are the active factors; a weight never chosen shows the equal weight", () => {
  useSetup({ off: ["pace"], custom: [COMMUTE] });
  st.setWeight("comp", 9);
  render.renderWeights();
  const html = $("wgrid").innerHTML;
  assert.match(html, /data-k="comp"/);
  assert.match(html, /id="wv-comp">9</);
  assert.match(html, /id="wv-commute">5</);
  assert.doesNotMatch(html, /data-k="pace"/);
  assert.match(html, /Location &amp; home/);
  assert.match(html, /Yours/);
  render.renderPresets();
  assert.match($("presetrow").innerHTML, /data-preset="location"[^>]*>Location-first</);
  assert.match($("presetrow").innerHTML, /data-preset="zero"/);
});

test("the methodology names the active factors and not the ones switched off", () => {
  useSetup({ off: ["airport", "pace"], custom: [GYM, COMMUTE] });
  render.renderMethodology();
  const m = $("methodfactors").innerHTML;
  assert.match(m, /<b>Affordability<\/b>/);
  assert.match(m, /<b>Climbing gym<\/b>/);
  assert.match(m, /<b>Commute<\/b>/);
  assert.doesNotMatch(m, /Airport|Pace/);
});

test("the 'setup' event redraws everything built from the factor list", () => {
  const ev = readFileSync(new URL("../web/js/events.js", import.meta.url), "utf8");
  assert.match(ev, /on\("setup", /);
  useSetup({ custom: [GYM] });
  render.refreshForSetup();
  assert.ok(options().includes("gym"));
  assert.match($("wgrid").innerHTML, /data-k="gym"/);
  assert.match($("methodfactors").innerHTML, /Climbing gym/);
});

// ---------- one version ----------
test("the header shows the product version, the footer the build", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../server/package.json", import.meta.url), "utf8"));
  assert.equal(version.PRODUCT_VERSION, pkg.version, "the header's version before Job Hound answers is the server's");
  assert.equal(version.versionLine(), `v${version.PRODUCT_VERSION} · ${version.APP_DATE} · ${version.APP_NOTE}`);
  assert.equal(version.versionLine("0.2.0"), `v0.2.0 · ${version.APP_DATE} · ${version.APP_NOTE}`);
  assert.equal(version.footLine(), `Job Hound build ${version.APP_BUILD} · ${version.APP_DATE}`);
  render.renderFooter();
  assert.equal($("verline").textContent, version.versionLine());
  assert.equal($("verfoot").textContent, version.footLine());
  render.renderVersion("0.3.1");
  assert.equal($("verline").textContent, version.versionLine("0.3.1"));
  render.renderFooter();
  assert.equal($("verline").textContent, version.versionLine("0.3.1"), "the server's version stays once it has answered");
});
