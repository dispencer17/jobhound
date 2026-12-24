// What the walk-through (js/onboarding.js) and the dialog it opens in
// (js/modals.js) must get right, on the small page and fake Job Hound in
// setup-fakes.mjs:
//   · step 4 follows a setup saved elsewhere; Finish setup reads it first
//   · a pack Job Hound no longer has never blocks a step
//   · the dialog: labelled by its heading, Tab stays in it, focus
//     goes back on close; another dialog over the walk-through is Finish later
//   · a weight template is applied only going forward from step 4;
//     "Keep the weights I have" stays offered and puts them back
//   · pay by the hour is a year's pay at full time
//   · an open factor form: Escape cancels it, Back saves it, Finish later asks
//   · only the "remote OK" note ticks "Remote roles count too"
//   · plain words: Welcome, step 4 without keys, step 6 without commands
//   · the old wizard's skip mark with data already there: no walk-through
// Every place here is neutral (a climbing gym, made-up cities).
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

import { page, freshPage, clickIn, settle, jh } from "./setup-fakes.mjs";

mock.timers.enable({ apis: ["setTimeout"] });     // onboarding.js starts two timers when it loads

const st = await import("../web/js/state.js");
st.loadState();
const store = await import("../web/js/setup-store.js");
const api = await import("../web/js/api.js");
const modals = await import("../web/js/modals.js");
const profile = await import("../web/js/profile.js");
const walk = await import("../web/js/onboarding.js");
await import("../web/js/agent.js");
const { PRESETS } = await import("../web/js/glossary.js");

const $ = id => document.getElementById(id);
const html = () => $("modalbox").innerHTML;
const heading = () => ((/<h2 id="wt-h" tabindex="-1">([^<]*)<\/h2>/.exec(html()) || [])[1] || "").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const isOpen = () => /id="wt"/.test(html()) && $("overlay").classList.contains("open");
const GYM = {
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null
};
const later = (ms = 5000) => new Date(Date.parse(jh.rows.get("setup").updated_at) + ms).toISOString();

async function press(id) { $(id).fire("click"); await settle(); }
async function openAt(step, prof = { target_titles: ["analyst"] }, extra = {}) {
  jh.set("profile", prof);
  jh.set("setup", { v: 1, step, ...extra });
  await walk.maybeOnboard({ recheck: true });
  await settle();
}

beforeEach(async () => {
  // A walk-through an earlier test left open is closed, so no dialog opened
  // here counts as one put over it.
  if ($("overlay")) modals.closeModal();
  jh.reset();
  freshPage();
  await store.refreshSetup();
  await api.serverHealth(true);
  localStorage.clear();                 // no weights chosen in an earlier test
  st.loadState();
  jh.calls = [];
});

// ---------- a setup saved elsewhere ----------
test("step 4 shows a setup saved elsewhere with the changes made here on top, and Next saves both", async () => {
  await openAt("factors");
  $("wt-factors").fire("change", { target: { dataset: { fe: "on", key: "startup" }, checked: false } });
  const row = { key: "setup", payload: { v: 1, step: "factors", custom: [GYM] }, updated_at: later() };
  jh.rows.set("setup", row);
  store.applyRemoteSetup(row);
  assert.match($("wt-factors").innerHTML, /Climbing gym/);
  assert.match($("wt-factors").innerHTML, /id="fe-on-startup" data-fe="on" data-key="startup"(?! checked)/);
  await press("wt-next");
  const s = jh.payload("setup");
  assert.deepEqual(s.off, ["startup"]);
  assert.deepEqual(s.custom, [GYM]);
  assert.equal(s.step, "employers");
});

test("Finish setup reads the setup from Job Hound before the walk-through opens", async () => {
  await openAt("factors", { target_titles: ["analyst"] }, { skipped: true });
  assert.equal(isOpen(), false);
  assert.equal($("setupbar").hidden, false);
  jh.set("setup", { v: 1, skipped: true, step: "factors", custom: [GYM] }, later());   // no feed told this page
  await press("setupbar-go");
  assert.ok(isOpen());
  assert.match($("wt-factors").innerHTML, /Climbing gym/);
});

// ---------- a pack Job Hound no longer has ----------
test("a pack Job Hound no longer has doesn't stop a step being saved", async () => {
  await openAt("welcome", null, { packs: ["retired-pack"] });
  assert.ok(isOpen());
  await press("wt-next");
  assert.equal($("wt-err").textContent, "");
  assert.equal(heading(), "The work you want");
  assert.deepEqual(jh.payload("setup").packs, []);
});

// ---------- the dialog ----------
test("a dialog is labelled by its heading, keeps Tab inside it and gives the focus back when it closes", () => {
  const opener = page.add("opener");
  opener.focus();
  modals.modal(`<h2>Something to say</h2><p>Text.</p><div class="modalactions"><button class="btn" data-action="close-modal">OK</button></div>`);
  const box = $("modalbox");
  const id = box.attrs["aria-labelledby"];
  assert.ok(id, "aria-labelledby is set");
  assert.match(box.innerHTML, new RegExp(`<h2 id="${id}">Something to say</h2>`));
  modals.closeModal();
  assert.equal(document.activeElement, opener, "the focus goes back where it was");
  // Tab from the last control goes to the first, Shift+Tab from the first to the last.
  const [a, b, c] = ["a", "b", "c"].map(x => ({ id: x }));
  assert.equal(modals.trapTab([a, b, c], c, false), a);
  assert.equal(modals.trapTab([a, b, c], a, true), c);
  assert.equal(modals.trapTab([a, b, c], b, false), null, "inside the list the browser moves on by itself");
  assert.equal(modals.trapTab([a, b, c], { id: "outside" }, false), a, "a focus that left the dialog comes back to it");
  assert.equal(modals.trapTab([a, b, c], { id: "outside" }, true), c);
  assert.equal(modals.trapTab([a, b, c], { id: "heading" }, false, true), null, "from a heading inside, the browser's own order");
  assert.equal(modals.trapTab([], a, false), null);
});

test("the walk-through's dialog is labelled by its step's heading", async () => {
  await openAt("work");
  assert.equal($("modalbox").attrs["aria-labelledby"], "wt-h");
});

test("another dialog opened over the walk-through is Finish later: the step is saved and the bar shows", async () => {
  await openAt("work");
  $("wt-titles").value = "analyst, coordinator";
  modals.alertModal("Something else", "Another part of the app needed the dialog.");
  await settle();
  assert.match(html(), /Something else/, "the other dialog stays");
  assert.deepEqual(jh.payload("profile").target_titles, ["analyst", "coordinator"], "what was typed is saved");
  const s = jh.payload("setup");
  assert.equal(s.skipped, true);
  assert.equal(s.step, "work");
  assert.equal($("setupbar").hidden, false, "the Finish setup bar shows");
  assert.equal(page.fireDoc("keydown", { key: "Escape" }).stopped, false, "Escape is the page's again");
});

// ---------- weight templates ----------
test("a template is applied only going forward from step 4, and Keep the weights I have puts them back", async () => {
  st.setWeights({ comp: 9, schools: 1, pace: 2 });
  const before = structuredClone(st.state.weights);
  await openAt("factors");
  assert.match(html(), /id="wt-weigh-keep"[^>]*checked/);
  $("wt-weigh-career").checked = true;
  await press("wt-back");
  assert.deepEqual(st.state.weights, before, "Back applies nothing");
  await press("wt-next");
  assert.match(html(), /id="wt-weigh-keep"/, "Keep is still offered");
  assert.match(html(), /id="wt-weigh-career"[^>]*checked/, "the choice is remembered");
  await press("wt-next");
  for (const [k, v] of Object.entries(PRESETS.career)) assert.equal(st.state.weights[k], v, k);
  await press("wt-back");
  assert.match(html(), /id="wt-weigh-keep"/, "still offered after a template was applied");
  $("wt-weigh-keep").checked = true;
  await press("wt-next");
  assert.deepEqual(st.state.weights, before, "the weights from before are back");
});

test("Finish later from step 4 applies no template", async () => {
  st.setWeights({ comp: 9, schools: 1 });
  const before = structuredClone(st.state.weights);
  await openAt("factors");
  $("wt-weigh-comp").checked = true;
  await press("wt-later");
  assert.equal(isOpen(), false);
  assert.deepEqual(st.state.weights, before);
});

// ---------- pay by the hour ----------
test("pay by the hour is read as a year's pay at full time", async () => {
  assert.deepEqual(walk.parsePay("$35/hr"), { min: 72800, target: 72800, max: 72800 });
  assert.deepEqual(walk.parsePay("$25-30 an hour"), { min: 52000, target: 57200, max: 62400 });
  assert.deepEqual(walk.parsePay("about 40 per hour"), { min: 83200, target: 83200, max: 83200 });
  assert.deepEqual(walk.parsePay("$70-90k"), { min: 70000, target: 80000, max: 90000 }, "a year's pay is as before");
  assert.deepEqual(profile.parseMoney("$45–$55/hr"), [93600, 114400]);
  assert.deepEqual(profile.parseMoney("$120,000"), [120000]);
  assert.deepEqual(profile.parseMoney("$22 hourly"), [45760]);
  await openAt("work");
  $("wt-pay").value = "$35/hr";
  await press("wt-next");
  assert.deepEqual(jh.payload("profile").target_total_comp_usd, { min: 72800, target: 72800, max: 72800 });
});

// ---------- an open factor form ----------
test("Escape with a factor form open cancels the form, not the walk-through", async () => {
  await openAt("factors");
  clickIn($("wt-factors"), { fe: "add-manual" });
  assert.ok($("fe-label"));
  const esc = page.fireDoc("keydown", { key: "Escape" });
  await settle();
  assert.equal(esc.stopped, true);
  assert.ok(isOpen(), "the walk-through stays open");
  assert.doesNotMatch($("wt-factors").innerHTML, /id="fe-label"/, "the form is closed");
  assert.notEqual(jh.payload("setup").skipped, true, "not Finish later");
  assert.equal(jh.payload("setup").step, "factors");
});

test("Back saves a factor form that can be saved; Finish later with one that can't says so", async () => {
  await openAt("factors");
  clickIn($("wt-factors"), { fe: "add-manual" });
  $("fe-label").value = "Commute";
  $("fe-scope-role").checked = true;
  await press("wt-back");
  assert.equal(heading(), "Where you live and work");
  assert.deepEqual(jh.payload("setup").custom.map(c => c.key), ["commute"], "the open form was saved, not dropped");
  await press("wt-next");
  clickIn($("wt-factors"), { fe: "add-place" });
  $("fe-label").value = "Bakery";
  $("fe-look").value = "x";
  await press("wt-later");
  assert.ok(isOpen(), "not closed while the form can't be saved");
  assert.match($("wt-err").textContent, /Save or cancel/);
  assert.match($("fe-err").textContent, /3 to 200/);
});

// ---------- remote roles ----------
test("only the remote OK note ticks Remote roles count too", async () => {
  await openAt("where", { target_titles: ["analyst"], locations: { preferred: ["Omaha, NE"], constraints: "no remote work" } });
  assert.equal($("wt-remote").checked, false, "no remote work isn't remote OK");
  await press("wt-next");
  assert.equal(jh.payload("profile").locations.constraints, "no remote work");
  await press("wt-back");
  $("wt-remote").checked = true;
  await press("wt-next");
  assert.equal(jh.payload("profile").locations.constraints, "no remote work; remote OK");
  await press("wt-back");
  assert.equal($("wt-remote").checked, true);
  $("wt-remote").checked = false;
  await press("wt-next");
  assert.equal(jh.payload("profile").locations.constraints, "no remote work");
  for (let i = 0; i < 4; i++) await press("wt-next");
  assert.equal(heading(), walk.DONE_TITLE);
  const where = (/<dt>Where<\/dt><dd>([^<]*)<\/dd>/.exec(html()) || [])[1];
  assert.equal(where, "Omaha, NE", "the summary doesn't call it remote");
});

// ---------- plain words ----------
test("the walk-through in plain words", async () => {
  await walk.maybeOnboard({ recheck: true });
  await settle();
  assert.match(html(), /Your data is kept on this computer; what your AI reads is sent to the AI service you connect\./);
  assert.doesNotMatch(html(), /Everything stays on this computer/);
  jh.providers = [{ id: "alpha", displayName: "Alpha", status: "auth_required", enabled: true, loginHint: "Run `alpha login` and sign in.", models: [] }];
  jh.set("profile", { target_titles: ["analyst"] });
  jh.set("setup", { v: 1, step: "factors" });
  await walk.startWalkthrough({ step: "factors" });
  clickIn($("wt-factors"), { fe: "add-manual" });
  assert.doesNotMatch($("wt-factors").innerHTML, /<code>/, "no keys in step 4");
  assert.doesNotMatch($("wt-factors").innerHTML.replace(/<[^>]*>/g, " "), /\bkey\b/, "nor a word about them");
  $("fe-label").value = "Commute";
  $("fe-scope-role").checked = true;
  clickIn($("wt-factors"), { fe: "save" });
  assert.doesNotMatch($("wt-factors").innerHTML, /<code>/);
  await press("wt-next");
  await press("wt-next");
  await settle();
  const list = $("wt-ai").innerHTML.replace(/<details[\s\S]*?<\/details>/g, "");
  assert.doesNotMatch(list, /sign[\s-]?in|signed in|<code>/i);
  assert.match(list, /not connected yet/);
  assert.match($("wt-ai").innerHTML, /Show the command/);
});

// ---------- the old wizard's skip mark ----------
test("the old wizard's skip mark with data already there is data from before setup", async () => {
  const f = o => walk.firstRun({ onComputer: true, hasRow: false, setup: null, profile: { skipped_wizard: true }, ...o });
  assert.equal(f({}).show, true, "nothing else there: a new install");
  assert.deepEqual(f({ hasData: true }), { show: false, step: "", bar: "" });
  jh.set("profile", { skipped_wizard: true });
  jh.set("weights", { weights: { comp: 7 } });
  await walk.maybeOnboard({ recheck: true });
  await settle();
  assert.equal(isOpen(), false);
  assert.equal(jh.puts().length, 0, "nothing written");
});
