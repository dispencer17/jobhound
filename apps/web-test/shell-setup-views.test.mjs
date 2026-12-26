// What the user sees follows the setup (js/render.js, js/events.js): the
// sort menu, the Priorities sliders, a role's factor rows and location
// detail and the compare table are all built from the
// active factors, and a role with nothing scored says "Not scored yet"
// instead of a red 0. One version and one build, both in the footer.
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
globalThis.cancelAnimationFrame = () => {};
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

test("the sort menu lists the active factors, in their order, after the fixed sorts", () => {
  render.renderSortOptions();
  assert.deepEqual(options(), ["match", "deadline", "added", "salary", "status", "company", "role", "location",
    "comp", "rolefit", "raise", "springboard", "startup", "mobility", "affordability", "schools", "airport", "wlb", "turnover", "pace"]);
  assert.match($("sort").innerHTML, /<option value="schools">Schools<\/option>/);
  $("sort").value = "airport";
  useSetup({ off: ["airport"], custom: [GYM, COMMUTE] });
  render.renderSortOptions();
  assert.ok(!options().includes("airport"));
  assert.ok(options().includes("gym") && options().includes("commute"));
  assert.match($("sort").innerHTML, /<option value="gym">Climbing gym<\/option>/);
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
  const cell = blank.slice(blank.indexOf('class="match'), blank.indexOf('class="chev'));
  assert.match(cell, /class="match unscored"/);
  assert.match(cell, /Not scored yet/);
  assert.match(cell, />—</);
  assert.doesNotMatch(cell, />0</);
  assert.deepEqual(render.shownIds(), [high.id, low.id, none.id]);
  st.ui.sortDir = "asc";
  assert.deepEqual(render.shownIds(), [low.id, high.id, none.id]);
  $("sort").value = "comp";
  st.ui.sortDir = "asc";
  assert.deepEqual(render.shownIds(), [low.id, high.id, none.id], "a factor sort puts a role without that score last too");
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
  const block = cards.slice(cards.indexOf(`data-id="${j.id}"`)).split('class="chev')[0];
  assert.match(block, /class="match unscored"/);
  assert.match(block, /Nothing weighted/);
  assert.doesNotMatch(block, /Not scored yet/);
  assert.match(block, /title="[^"]*weighted 0[^"]*Priorities/);
});

test("the stylesheet gives an unscored role's dash the neutral colour", () => {
  const css = readFileSync(new URL("../web/css/app.css", import.meta.url), "utf8");
  assert.match(css, /\.match\.unscored\{[^}]*color:var\(--text-2\)/);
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
  const detail = html.slice(html.indexOf("<h3>Springfield</h3>"));
  assert.match(detail, /Rent \(2BR\)/);
  assert.doesNotMatch(detail, /Buy \(/);
  assert.match(detail, /Climbing gym<\/span><span>Summit Walls/);
  assert.doesNotMatch(detail, /Airport/);
  assert.match(detail, /Cost of living/);
  useSetup({ off: ["affordability", "schools", "airport"] });
  assert.doesNotMatch(render.cardBody(j), /<h3>Springfield<\/h3>/, "no location factor on: no location section");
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
  assert.match(html, /<h4>Yours<\/h4>/);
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
  assert.match(html, /Location and home/);
  assert.match(html, /Yours/);
  render.renderPresets();
  assert.match($("presetrow").innerHTML, /data-preset="location"[^>]*>Location-first</);
  assert.match($("presetrow").innerHTML, /data-preset="zero"/);
});

test("the list head sorts by the same columns the menu offers, and marks the one in use", () => {
  st.addJob({ company: "A Co", role: "R1" });
  $("sort").value = "salary";
  render.renderCards();
  const head = $("cards").innerHTML.split('data-id="')[0];
  for (const k of ["role", "location", "salary", "status", "match"]) assert.match(head, new RegExp(`data-sort="${k}"`));
  assert.match(head, /data-sort="salary"[^>]*aria-pressed="true">Salary ↓</);
  assert.equal((head.match(/aria-pressed="true"/g) || []).length, 1);
});

test("on the map only the picked role is in the list, and a view saved by an older version opens as the list", () => {
  const a = st.addJob({ company: "A Co", role: "R1" });
  st.addJob({ company: "B Co", role: "R2" });
  st.ui.view = "map";
  st.ui.mapRole = "";
  render.renderCards();
  assert.equal($("mapWrap").hidden, false);
  assert.equal($("cards").hidden, true, "nothing picked: no empty box under the map");
  st.ui.mapRole = a.id;
  render.renderCards();
  assert.equal($("cards").hidden, false);
  assert.match($("cards").innerHTML, new RegExp(`data-id="${a.id}"`));
  assert.doesNotMatch($("cards").innerHTML, /B Co/);
  st.ui.view = "table";
  render.renderCards();
  assert.equal($("mapWrap").hidden, true);
  assert.match($("cards").innerHTML, /B Co/);
});

test("the 'setup' event redraws everything built from the factor list", () => {
  const ev = readFileSync(new URL("../web/js/events.js", import.meta.url), "utf8");
  assert.match(ev, /on\("setup", /);
  useSetup({ custom: [GYM] });
  render.refreshForSetup();
  assert.ok(options().includes("gym"));
  assert.match($("wgrid").innerHTML, /data-k="gym"/);
  assert.match($("sort").innerHTML, /Climbing gym/);
});

// ---------- one version ----------
test("the footer shows the product version and the build", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../server/package.json", import.meta.url), "utf8"));
  assert.equal(version.PRODUCT_VERSION, pkg.version, "the footer's version before Job Hound answers is the server's");
  assert.equal(version.versionLine(), `Job Hound ${version.PRODUCT_VERSION}`);
  assert.equal(version.versionLine("0.2.0"), "Job Hound 0.2.0");
  assert.equal(version.footLine(), `build ${version.APP_BUILD}, ${version.APP_DATE}`);
  render.renderFooter();
  assert.equal($("verline").textContent, version.versionLine());
  assert.equal($("verfoot").textContent, version.footLine());
  render.renderVersion("0.3.1");
  assert.equal($("verline").textContent, version.versionLine("0.3.1"));
  render.renderFooter();
  assert.equal($("verline").textContent, version.versionLine("0.3.1"), "the server's version stays once it has answered");
});
