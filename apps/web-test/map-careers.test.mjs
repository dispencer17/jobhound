// Careers on the job map: the figures as they are read (js/careers.js), the
// circles and the panel they make (js/careermap.js), and that a figure which
// was not published is said to be missing, never shown as zero.
// Run: node --test "apps/web-test/map-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import { adjusted, careerReader, matchTitle, rankPay, wordsOf } from "../web/js/careers.js";
import { against, payShort, radius } from "../web/js/careermap.js";
import { mapHTML, viewOf } from "../web/js/map.js";
import { placeReader } from "../web/js/places.js";
import { PLACES } from "../web/js/us-places.js";
import { MAP_W, MAP_H } from "../web/js/us-map.js";
import * as list from "../web/js/us-careers.js";
import { PAY } from "../web/js/us-career-pay.js";
import { REGIONS } from "../web/js/us-career-regions.js";
import { TITLES } from "../web/js/us-career-titles.js";
import { PRICES, PRICES_FROM } from "../web/js/us-prices.js";

const read = placeReader(PLACES);
// A made-up country of three cities and one region without a spot.
const small = careerReader({
  AREAS: "Ashford, OH|100|100;Brask, NE|400|200;Corin, CO|700|300;Somewhere (outside the cities)",
  CAREERS: [["01-0001", "Widget Makers", 3, "01-0002 01-0003", "Make widgets.", ""], ["01-0002", "Widget <Testers>", 0, "01-0001", "", "A; B"], ["01-0003", "Jugglers", 2, "", "Juggle.", ""]],
  // steps, jobs in tens, pay in hundreds, all in base 36
  PAY: { "01-0001": ",a,dw;,k,", "01-0002": "h,5,1uf+", "01-0003": "h:,5,rs" },
  REGIONS: { "01-0001": ",,go" },
  TITLES: { "01-0001": "*Widgeteer;Gizmo Operator", "01-0002": "Gizmo Operator", "01-0003": "" }
});

test("figures are read by area, and a missing one is missing", () => {
  const w = small.get("01-0001");
  assert.deepEqual(w.areas.map(a => [a.name, a.jobs, a.pay]), [["Ashford, OH", 100, 50000], ["Brask, NE", 200, null]]);
  assert.deepEqual(w.rural.map(a => [a.name, a.jobs, a.pay]), [["Somewhere (outside the cities)", null, 60000]]);
  assert.deepEqual([w.jobs, w.pay], [300, 50000], "only areas with both figures weigh in");
  assert.equal(small.get("no-such"), null);
});

test("a career paid by the hour is told from one whose first step is the digit h", () => {
  const j = small.get("01-0003");
  assert.deepEqual([j.hourly, j.areas[0].pay], [true, 10]);
  assert.equal(small.get("01-0002").hourly, false);
});

test("a wage given only as a floor ranks above every wage given in full", () => {
  const d = careerReader({ AREAS: "A|1|1;B|2|2;C|3|3", CAREERS: [["01-0001", "Surgeons", 5, "", "", ""]], TITLES: {}, REGIONS: {}, PAY: { "01-0001": ",a,1ug+;,1,2bc;,1,1uf" } }).get("01-0001");
  assert.deepEqual([d.pay, d.more], [239200, true]);
  assert.equal(d.areas[1].pay, 300000);
  assert.deepEqual([...d.areas].sort((a, b) => rankPay(b) - rankPay(a)).map(a => a.name), ["A", "B", "C"]);
});

test("pay is written with what is known about it", () => {
  assert.equal(payShort({ pay: 126200 }, false), "$126K");
  assert.equal(payShort({ pay: 239200, more: true }, false), "$239K or more");
  assert.equal(payShort({ pay: 10.5 }, true), "$10.50 an hour");
  assert.equal(payShort({ pay: null }, false), "pay not published");
  assert.equal(payShort({ pay: null, paid: 50000 }, false), "prices not published");
  assert.deepEqual([against(112, 100), against(92, 100), against(101, 100)], ["12% more", "8% less", "about the same"]);
});

test("a title is found by its words, whole or being typed, longer or shorter", () => {
  const at = (t, q) => matchTitle(wordsOf(t), wordsOf(q));
  assert.equal(at("Plant Managers", "plant manager"), 100);
  assert.ok(at("Plant Manager", "plant man") > 0);
  assert.ok(at("Plant Manager", "plant manager") > at("Bulk Plant Manager", "plant manager"));
  assert.ok(at("Plant Manager", "senior plant manager") > 0);
  assert.equal(at("Manager", "plant manager"), 0, "one general word of several says too little");
  assert.equal(at("Nurse", "welder"), 0);
  assert.equal(at("Nurse", ""), 0);
});

test("what people in a career call themselves ranks first, and a role's title names its career", () => {
  assert.deepEqual(small.find("widgeteer").map(c => [c.code, c.as]), [["01-0001", "Widgeteer"]]);
  assert.equal(small.find("gizmo operator").length, 2);
  assert.deepEqual(small.find("  "), []);
  for (const t of ["Widgeteer", "Senior Widgeteer II", "Widgeteer, Night Shift", "Sr. Widgeteer - Omaha"]) assert.equal(small.named(t), "01-0001", t);
  for (const t of ["Senior", "", null, "Head of Everything"]) assert.equal(small.named(t), null, String(t));
});

const draw = (career, more = {}) => mapHTML({ list: [], read, width: 975, score: () => null, today: "2026-01-10", careers: small, from: "May 2025", career, ...more });

test("a chosen career draws an area each, with its figures in words, and more jobs make a larger circle", () => {
  const html = draw({ path: ["01-0001"] });
  assert.equal((html.match(/class="marea[ "]/g) || []).length, 2, "the region without a spot is not guessed onto the map");
  assert.match(html, /Ashford, OH: 100 jobs, typically \$50,000 a year/);
  assert.match(html, /Brask, NE: 200 jobs, pay not published/);
  assert.match(html, /Outside the metropolitan areas \(1\)/);
  const c = small.get("01-0001"), r = c.areas.map(a => radius(c, a, 1, 975));
  assert.ok(Math.abs(r[1] ** 2 / r[0] ** 2 - 2) < 0.01, "twice the jobs, twice the surface");
});

test("beside a picked area the related careers are compared there, or said to have no figures", () => {
  const html = draw({ path: ["01-0001"], area: "Ashford, OH" });
  assert.match(html, /Careers close to it, in Ashford/);
  assert.match(html, /data-career="01-0002"[\s\S]*?no figures here/);
  assert.match(html, /data-career="01-0003"[\s\S]*?\$10\.00 an hour</, "an hourly wage is not compared with a yearly one");
  assert.match(html, /Counted|Make widgets/);
});

test("the steps from career to career lead back, text is written as text, and unknown careers are passed over", () => {
  const html = draw({ path: ["01-0001", "gone", "01-0002"] });
  assert.match(html, /data-careerback="0">Widget Makers</);
  assert.ok(html.includes("Widget &lt;Testers&gt;") && !html.includes("<Testers>"));
  assert.doesNotMatch(draw({ path: ["gone"] }), /class="marea/);
  for (const bad of [null, {}, { path: "x" }, { path: [null] }]) assert.match(draw(bad), /Pick a dot/, JSON.stringify(bad));
});

test("your roles stay on top of a career, and a picked place still lists them", () => {
  const roles = [{ id: "a", loc: "Omaha, NE", company: "Acme", role: "Widgeteer", salary: "", status: "Saved", addedDate: "2026-01-01" }];
  const html = draw({ path: ["01-0001"] }, { list: roles });
  assert.ok(html.indexOf("data-spot=\"Omaha, NE\"") > html.lastIndexOf("class=\"marea"));
  assert.match(draw({ path: ["01-0001"] }, { list: roles, pick: "Omaha, NE" }), /data-maprole="a"[\s\S]*|Back to Widget Makers/);
  assert.match(draw({ path: ["01-0001"] }, { list: roles, pick: "Omaha, NE" }), /Back to Widget Makers/);
});

// ---------- the published lists themselves ----------
const all = careerReader({ ...list, PAY, REGIONS, TITLES, PRICES, PRICES_FROM }), codes = list.CAREERS.map(c => c[0]);

test("the whole country's figures read cleanly, and every area falls on the drawing", () => {
  assert.ok(codes.length > 800 && all.areas.length > 500);
  for (const a of all.areas) assert.ok(a.x == null || (a.x >= 0 && a.x <= MAP_W && a.y >= 0 && a.y <= MAP_H), a.name);
  for (const code of codes) {
    const c = all.get(code);
    for (const a of [...c.areas, ...c.rural]) {
      assert.ok(a.name, `${code}: an area past the end of the list`);
      assert.ok(a.jobs === null || a.jobs >= 10, `${code} ${a.name}: ${a.jobs} jobs`);
      const [low, high] = c.hourly ? [5, 500] : [10000, 1000000];
      assert.ok(a.pay === null || (a.pay >= low && a.pay <= high), `${code} ${a.name}: ${a.pay}`);
    }
    for (const r of c.related) assert.ok(all.get(r) && r !== code, `${code} leads to ${r}`);
  }
});

test("everyday titles find the career people mean by them", () => {
  const wanted = { "plant manager": "Industrial Production Managers", nurse: "Registered Nurses", "software developer": "Software Developers", welder: "Welders, Cutters, Solderers, and Brazers", "food scientist": "Food Scientists and Technologists",
    "data analyst": "Data Scientists", "truck driver": "Heavy and Tractor-Trailer Truck Drivers", ceo: "Chief Executives", "ux designer": "Web and Digital Interface Designers" };
  for (const [q, title] of Object.entries(wanted)) assert.equal(all.find(q)[0]?.title, title, q);
});

test("a state's view lists only the areas in it", () => {
  const html = draw({ path: ["29-1141"] }, { careers: all, view: viewOf(read.states.find(s => s.code === "NE").box) });
  assert.match(html, /Areas in this view/);
  const rows = html.slice(html.indexOf("Areas in this view"), html.indexOf("<details>"));
  assert.match(rows, /Lincoln, NE/);
  assert.doesNotMatch(rows, /Boston/);
});

// ---------- pay next to prices ----------
const dear = careerReader({
  AREAS: "Ashford, OH|100|100;Brask, NE|400|200;Corin, CO|700|300;Isle, PR",
  CAREERS: [["01-0001", "Widget Makers", 3, "01-0002", "Make widgets.", ""], ["01-0002", "Jugglers", 2, "", "", ""]],
  PAY: { "01-0001": ",a,dw;,a,go;,a,fa", "01-0002": ",a,go" }, REGIONS: { "01-0001": ",a,dw" }, TITLES: {}, PRICES: "800,500;1200,1500;1000,;", PRICES_FROM: "2025"
});

test("adjusted pay is what it buys at average prices, and unknown where prices are", () => {
  const w = dear.get("01-0001"), r = adjusted(w);
  assert.deepEqual(w.areas.map(a => [a.pay, a.prices, a.rents]), [[50000, 80, 50], [60000, 120, 150], [55000, 100, null]]);
  assert.deepEqual(r.areas.map(a => [Math.round(a.pay), a.paid]), [[62500, 50000], [50000, 60000], [55000, 55000]]);
  assert.deepEqual([r.rural[0].pay, r.rural[0].paid], [null, 50000]);
  assert.equal(r.pay, w.pay, "the country's own prices are the average");
  assert.equal(adjusted(w), r);
  assert.equal(small.get("01-0001").areas[0].prices, null, "without a price list nothing is adjusted");
});

test("the choice of pay turns the order around, and each row gives the other figure", () => {
  const rows = real => [...draw({ path: ["01-0001"], by: "pay", real }, { careers: dear }).matchAll(/class="maprole carea" data-area="([^"]+)"[\s\S]*?mr-m">([^<]*)<[\s\S]*?mr-sub">([^<]*)</g)].map(m => m.slice(1, 4).join(" | "));
  assert.deepEqual(rows(false), ["Brask, NE | $60K | 100 jobs, feels like $50K", "Corin, CO | $55K | 100 jobs, feels like $55K", "Ashford, OH | $50K | 100 jobs, feels like $63K", "Isle, PR | $50K | 100 jobs"]);
  assert.deepEqual(rows(true), ["Ashford, OH | $63K | 100 jobs, paid $50K", "Corin, CO | $55K | 100 jobs, paid $55K", "Brask, NE | $50K | 100 jobs, paid $60K", "Isle, PR | — | 100 jobs, paid $50K, prices not published"]);
});

test("a picked area says what is paid and what it feels like, the same whichever pay is shown", () => {
  const box = (area, real) => draw({ path: ["01-0001"], area, real }, { careers: dear }).match(/class="chere">([\s\S]*?)<\/p>/)[1].replace(/<[^>]+>/g, "");
  assert.match(box("Brask, NE", false), /Typical pay \$60,000 a year.*Prices there are 20% above the national average, and rents 50% above it\. Feels like \$50,000 a year/);
  assert.equal(box("Brask, NE", true), box("Brask, NE", false));
  assert.match(box("Corin, CO", true), /Prices there are about the national average\./);
  assert.match(box("Isle, PR", true), /Typical pay \$50,000 a year.*Prices there are not published\./);
});

test("every metropolitan area on the map has a price level, and the dearest and cheapest places are where one expects", () => {
  assert.equal(PRICES.split(";").length, all.areas.length, "one price level for each area, in the same order: make both files again together");
  for (const a of all.areas) assert.ok(a.x == null ? a.prices === null || a.prices > 70 : a.prices > 75 && a.prices < 125 && a.rents > 25 && a.rents < 250, `${a.name}: ${a.prices}, ${a.rents}`);
  const at = n => all.areas.find(a => a.name.startsWith(n)).prices;
  assert.ok(at("San Francisco") > 110 && at("New York") > 105 && at("Brownsville") < 92);
});
