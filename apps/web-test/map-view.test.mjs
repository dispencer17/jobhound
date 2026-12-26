// The job map: reading a role's location (js/places.js) and drawing the roles
// (js/map.js). A role is never dropped without a word: whatever cannot be
// placed is counted beside the map.
// Run: node --test "apps/web-test/map-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import { PLACES } from "../web/js/us-places.js";
import { MAP_W, MAP_H, LAND } from "../web/js/us-map.js";
import { placeReader } from "../web/js/places.js";
import { COUNTY_LINES } from "../web/js/us-detail.js";
import { sortOnMap, groupSpots, mapHTML, clampView, viewOf, zoomAt } from "../web/js/map.js";
import { metrosIn } from "../server/src/domain/validate-jobs.mjs";

const read = placeReader(PLACES);
const names = loc => read(loc).spots.map(s => s.name);

test("the place list is the whole country, not a choice of cities", () => {
  assert.equal(Object.keys(PLACES).length, 51, "fifty states and the capital");
  const all = Object.values(PLACES).flatMap(([, list]) => list.split(";"));
  assert.ok(all.length > 30000, `only ${all.length} places`);
  for (const p of all) {
    const [, x, y] = /^\*?[^,;]+,(\d+(?:\.\d)?),(\d+(?:\.\d)?)(?:,[123])?$/.exec(p) || [];
    assert.ok(Number(x) <= MAP_W && Number(y) <= MAP_H, `off the drawing: ${p}`);
  }
  assert.match(LAND, /^M[\d.]+,[\d.]+/);
});

test("a city is found however its location is written", () => {
  for (const loc of ["Columbus, OH", "Columbus, Ohio", "Columbus, OH, United States", "Columbus, OH 43215", "Hybrid - Columbus, OH",
    "Hybrid, Columbus, OH", "Columbus, OH (Hybrid)", "columbus, oh", "Greater Columbus, OH", "Columbus Metro Area, OH", "Columbus OH"]) {
    assert.deepEqual(names(loc), ["Columbus, OH"], loc);
  }
  assert.deepEqual(names("Saint Louis, MO"), ["St. Louis, MO"]);
  assert.deepEqual(names("Washington, D.C."), ["Washington, DC"]);
  assert.deepEqual(names("Winston Salem, NC"), ["Winston-Salem, NC"]);
});

test("a well-known city needs no state; a name that could be elsewhere is not guessed", () => {
  assert.deepEqual(names("Chicago"), ["Chicago, IL"]);
  assert.deepEqual(names("Chicago, United States"), ["Chicago, IL"]);
  for (const loc of ["London", "Vancouver, BC", "Paris, France", "Omaha, Scotland", "Springfield", "Ohio", "United States", "—", "", null, undefined, 7]) {
    assert.deepEqual(names(loc), [], String(loc));
  }
});

test("several cities are all placed, each once; remote is known beside a city", () => {
  assert.deepEqual(names("Chicago, IL / Omaha, NE; Chicago, IL"), ["Chicago, IL", "Omaha, NE"]);
  assert.deepEqual([read("Remote").remote, names("Remote")], [true, []]);
  assert.deepEqual([read("Remote or Omaha, NE").remote, names("Remote or Omaha, NE")], [true, ["Omaha, NE"]]);
  assert.equal(read("Omaha, NE (hybrid, 2 days remote)").remote, false);
  assert.equal(read("Omaha, NE, not remote").remote, false);
});

test("reads a city and state as the server's research does", () => {
  for (const loc of ["Columbus, OH", "Richmond, VA, United States", "Ashland / Medford, OR", "Hybrid, Columbus, OH", "Omaha, NE or Lincoln, NE", "Tulsa, OK 74103", "Toronto, ON"]) {
    assert.deepEqual(names(loc), metrosIn(loc).map(m => m.name), loc);
  }
});

const role = (id, loc, more = {}) => ({ id, loc, company: "Acme", role: `Role ${id}`, salary: "", status: "Saved", addedDate: "2026-01-01", ...more });

test("every role is on the map, remote, or counted as having no place", () => {
  const list = [role("a", "Omaha, NE"), role("b", "Remote"), role("c", "Remote or Omaha, NE"), role("d", "Lisbon, Portugal"), role("e", "—")];
  const m = sortOnMap(list, read);
  assert.deepEqual(m.places.map(p => [p.name, p.jobs.map(j => j.id)]), [["Omaha, NE", ["a", "c"]]]);
  assert.deepEqual([m.remote.map(j => j.id), m.nowhere.map(j => j.id)], [["b", "c"], ["d", "e"]]);
});

test("places too close to tell apart become one mark, named for the place with most roles", () => {
  const list = [role("a", "Omaha, NE"), role("b", "Bellevue, NE"), role("c", "Bellevue, NE"), role("d", "Boston, MA")];
  const { places } = sortOnMap(list, read), names = z => groupSpots(places, z).map(g => [g.name, g.places.length, g.jobs.length]);
  assert.deepEqual(names(1), [["Bellevue, NE", 2, 3], ["Boston, MA", 1, 1]]);
  assert.deepEqual(names(12), [["Bellevue, NE", 1, 2], ["Boston, MA", 1, 1], ["Omaha, NE", 1, 1]], "closer, they come apart");
});

test("on a phone two cities hours apart are two marks, at the latest one step closer", () => {
  const list = [...Array(20)].map((_, i) => role(`a${i}`, "Omaha, NE")).concat(role("k", "Kansas City, MO"));
  assert.equal((mapHTML({ list, read, width: 350, view: zoomAt(viewOf([400, 200, 600, 330]), 1.8, 350), score: () => null, today: "2026-01-10" }).match(/<g class="mspot/g) || []).length, 2);
});

test("a role in two merged cities is one role in the mark", () => {
  const [g] = groupSpots(sortOnMap([role("a", "Omaha, NE / Bellevue, NE")], read).places);
  assert.equal(g.jobs.length, 1);
});

const draw = (list, more = {}) => mapHTML({ list, read, width: 900, pick: "", score: j => j.m ?? null, today: "2026-01-10", ...more });

test("a mark says its place, its number of roles and its best match, and names are escaped", () => {
  const html = draw([role("a", "Omaha, NE", { m: 81 }), role("b", "Omaha, NE", { m: 60 })]);
  assert.match(html, /data-spot="Omaha, NE"[^>]*aria-label="Omaha, NE: 2 roles, best match 81"/);
  const open = draw([role("a\"><i>", "Omaha, NE", { company: "<b>Acme</b>" })], { pick: "Omaha, NE" });
  assert.ok(!open.includes("<b>Acme</b>") && !open.includes("\"><i>"), "text from a posting is written as text");
  assert.match(draw([role("a", "Omaha, NE")]), /not scored yet/);
});

test("the picked mark lists its roles; a pick that filters removed falls back to the hint", () => {
  const list = [role("a", "Omaha, NE", { m: 81 }), role("b", "Boston, MA", { m: 60 })];
  const html = draw(list, { pick: "Omaha, NE" });
  assert.match(html, /<button[^>]*data-maprole="a"/);
  assert.doesNotMatch(html, /<button[^>]*data-maprole="b"/);
  assert.match(draw(list, { pick: "Tulsa, OK" }), /Pick a dot/);
});

test("a role added in the last week is marked new, an older or undated one is not", () => {
  assert.match(draw([role("a", "Omaha, NE", { addedDate: "2026-01-05" })]), /1 new this week/);
  for (const addedDate of ["2026-01-01", "", "2026-02-01"]) assert.doesNotMatch(draw([role("a", "Omaha, NE", { addedDate })]), /1 new this week/, addedDate);
});

test("remote roles and roles with no U.S. city have their own buttons, and an empty list says so", () => {
  const list = [role("a", "Remote"), role("b", "Lisbon, Portugal")];
  assert.match(draw(list), /data-spot="remote"[^>]*>Remote: 1</);
  assert.match(draw(list), /data-spot="nowhere"[^>]*>No U\.S\. city given: 1</);
  assert.match(draw(list, { pick: "nowhere" }), /data-maprole="b"/);
  assert.match(draw([]), /No roles match your filters/);
});

test("every role is a dot of its own, at any zoom, and the best match is in the middle", () => {
  const list = Array.from({ length: 70 }, (_, i) => role(`r${i}`, i % 2 ? "Omaha, NE" : "Boston, MA", { m: i }));
  const dots = html => [...html.matchAll(/<circle class="dot [^>]*data-maprole="([^"]+)" cx="([-\d.]+)" cy="([-\d.]+)" r="([\d.]+)"/g)].map(m => [m[1], ...m.slice(2).map(Number)]);
  const all = dots(draw(list));
  assert.equal(new Set(all.map(d => d[0])).size, 70);
  const omaha = all.filter(d => Number(d[0].slice(1)) % 2);
  assert.equal(omaha[0][0], "r69");
  for (const [i, a] of omaha.entries()) for (const b of omaha.slice(i + 1)) {
    assert.ok(Math.hypot(a[1] - b[1], a[2] - b[2]) >= a[3] + b[3] - 0.2, `${a[0]} and ${b[0]} overlap`);
  }
});

test("zooming keeps the point under the pointer still, and never leaves the map", () => {
  const width = 975, at = (v, X, Y) => [(X - v.x) * v.z + width / 2, (Y - v.y) * v.z + 305];
  const was = clampView({ z: 3, x: 500, y: 300 }), next = zoomAt(was, 2, width, 600, 200);
  const X = (600 - width / 2) / was.z + was.x, Y = (200 - 305) / was.z + was.y;
  assert.equal(next.z, 6);
  assert.deepEqual(at(next, X, Y).map(Math.round), [600, 200]);
  assert.deepEqual(clampView({ z: 2, x: -900, y: 9000 }), { z: 2, x: 975 / 4, y: 610 - 610 / 4 });
  for (const bad of [undefined, null, {}, { z: "x", x: NaN, y: Infinity }, { z: 0.1 }]) assert.deepEqual(clampView(bad), { z: 1, x: 487.5, y: 305 }, JSON.stringify(bad));
});

test("a state fills the view, and the list beside the map is what is in view", () => {
  assert.equal(read.states.length, 51);
  const ne = read.states.find(s => s.code === "NE"), view = viewOf(ne.box);
  assert.ok(view.z > 3 && Math.abs(view.x - (ne.box[0] + ne.box[2]) / 2) < 1);
  const html = draw([role("a", "Omaha, NE"), role("b", "Boston, MA")], { view, outline: { LAND, STATE_LINES: "" }, detail: { LAND, STATE_LINES: "", COUNTY_LINES } });
  assert.match(html, /In this view[\s\S]*data-maprole="a"/);
  assert.doesNotMatch(html, /data-maprole="b"/);
  assert.match(html, /class="counties"/);
  assert.match(html, /<option value="NE">Nebraska \(1\)/);
  assert.match(html, />Lincoln</, "towns are named as the map comes closer");
  assert.match(draw([role("a", "Boston, MA")], { view }), /None of your roles are here/);
});
