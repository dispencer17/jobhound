// The Setup panel and its editors (js/setup.js), on the small page and fake
// Job Hound in setup-fakes.mjs (the setup route there uses the server's own
// check, so a refusal is the sentence the real one gives):
//   · a factor's key is made from its name, fits the server's rule, and never
//     changes once made; the catalogue's limits hold in the editors
//   · switches, housing, a place factor and a factor scored by hand
//   · removing a factor says its stored scores are kept
//   · save and load a setup file: the server's check decides, its sentence shows
//   · data that carries a factor the setup doesn't know is named, with "Add it"
//   · the panel: never reviewed, run the walk-through again, a phone only reads
// Every place factor here is a neutral one (a climbing gym).
// Run: node --test "apps/web-test/panels-*.test.mjs"
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { page, freshPage, clickIn, settle, jh } from "./setup-fakes.mjs";

mock.timers.enable({ apis: ["setTimeout"] });     // onboarding.js (loaded by "run it again") starts two timers

const st = await import("../web/js/state.js");
st.loadState();
const store = await import("../web/js/setup-store.js");
const setup = await import("../web/js/setup.js");
await import("../web/js/onboarding.js");          // "Run the walk-through again" loads it; loaded here so the click needn't wait
const { catalog: serverCatalog } = await import("../server/src/http/routes/setup.mjs");
const { LIMITS: SERVER_LIMITS } = await import("../server/src/domain/setup.mjs");

const $ = id => document.getElementById(id);
const GYM = {
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null
};
const CATALOG = setup.normCatalog(JSON.parse(JSON.stringify(serverCatalog())));

beforeEach(async () => {
  jh.reset();
  freshPage();
  await store.saveSetup({});            // every test starts from a stored, empty setup
  jh.calls = [];
});

test("a Setup panel closed while it loads stays closed", async () => {
  const { closeModal } = await import("../web/js/modals.js");
  const opening = setup.openSetupPanel();
  assert.match($("modalbox").innerHTML, /Loading/);
  closeModal();
  await opening;
  assert.equal($("overlay").classList.contains("open"), false, "the panel came back");
  assert.equal($("modalbox").innerHTML, "");
});

// ---------- keys ----------
test("a factor's key is made from its name: lower-case letters, digits and underscores, and never one that is taken", () => {
  const re = new RegExp(SERVER_LIMITS.keyPattern);
  const k = (name, taken = []) => setup.keyFromName(name, taken, CATALOG.limits);
  assert.equal(k("Climbing gym"), "climbing_gym");
  assert.equal(k("  Café — près d'ici! "), "cafe_pres_d_ici");
  assert.equal(k("24-hour gym"), "hour_gym", "a key starts with a letter");
  assert.equal(k("Schools"), "schools_2", "a built-in factor's key is taken");
  assert.equal(k("Rent"), "rent_2", "so are the location record's own names");
  assert.equal(k("Constructor"), "constructor_2", "and a name every object answers to");
  assert.equal(k("Climbing gym", ["climbing_gym", "climbing_gym_2"]), "climbing_gym_3");
  assert.equal(k("!!!"), "factor");
  assert.equal(k("Q"), "q_factor");
  const long = k("The very nearest place to buy an excellent loaf of bread");
  assert.ok(long.length <= 24, long);
  assert.equal(k("The very nearest place to buy an excellent loaf of bread", [long]).length <= 24, true);
  for (const name of ["Climbing gym", "24-hour gym", "Schools", "!!!", "Q", "x".repeat(80), "Ünïcödé", "a", "_"]) {
    const key = k(name);
    assert.match(key, re, `${name} → ${key}`);
    assert.ok(setup.validKey(key, [], CATALOG.limits), `${name} → ${key} is a key the server takes`);
  }
});

// ---------- the factor form's checks ----------
test("the factor form holds the server's rules, with a sentence for each", () => {
  const c = f => setup.checkFactorForm({ kind: "place", key: "gym", label: "Climbing gym", look_for: "the nearest indoor climbing gym", reach: "near", site: "", ...f }, { limits: CATALOG.limits });
  assert.equal(c({}).ok, true);
  assert.deepEqual(c({}).factor, { ...GYM });
  assert.match(c({ label: "" }).error, /name/i);
  assert.equal(c({ label: "" }).field, "fe-label");
  assert.match(c({ label: "x".repeat(41) }).error, /40/);
  assert.match(c({ look_for: "ab" }).error, /3 to 200/);
  assert.equal(c({ look_for: "ab" }).field, "fe-look");
  // The host is kept without "www.", as Job Hound keeps it.
  assert.equal(c({ site: "https://www.Climb.example.org/find?x=1" }).factor.site, "climb.example.org", "a pasted address is cut to its host");
  assert.match(c({ site: "not a site" }).error, /website/);
  assert.equal(c({ reach: "moon" }).ok, false);
  const m = setup.checkFactorForm({ kind: "manual", key: "commute", label: "Commute", scope: "role" }, { limits: CATALOG.limits });
  assert.deepEqual(m.factor, { key: "commute", kind: "manual", scope: "role", label: "Commute", tip: "" });
  assert.equal(setup.checkFactorForm({ kind: "manual", key: "commute", label: "Commute", scope: "" }, { limits: CATALOG.limits }).ok, false);
  // Editing keeps what the form doesn't show: a file's own distance table, a second place, the note.
  const own = { ...GYM, tip: "Bouldering counts", bands: [[2, 10], [10, 5]], also: { label: "Outdoor crag", look_for: "the nearest outdoor crag", reach: "region", bands: null } };
  const kept = setup.checkFactorForm({ kind: "place", key: "gym", label: "Gym", look_for: "the nearest indoor climbing gym", reach: "town", site: "" }, { limits: CATALOG.limits, existing: own });
  assert.deepEqual(kept.factor, { ...own, label: "Gym", reach: "town" });
});

// ---------- the editor ----------
function mountEditor(start = store.getSetup(), onChange = null, catalog = CATALOG) {
  const root = page.add("fe-host");
  const editor = setup.createFactorEditor({ setup: start, catalog, onChange });
  editor.mount(root);
  return { root, editor };
}

test("each built-in factor has a switch with its one-line meaning; pay and role fit stay on", () => {
  const { root } = mountEditor();
  const html = root.innerHTML;
  for (const f of CATALOG.factors.filter(f => f.switchable)) {
    assert.match(html, new RegExp(`<input type="checkbox" id="fe-on-${f.key}" data-fe="on" data-key="${f.key}" checked`), f.key);
    assert.match(html, new RegExp(`id="fe-mean-${f.key}"`), `${f.key} has a meaning`);
  }
  assert.doesNotMatch(html, /id="fe-on-comp"|id="fe-on-rolefit"/);
  assert.match(html, /Always on/);
  assert.match(html, /weigh it at 0/);
  assert.match(html, /<label class="fetext" for="fe-on-schools">/, "the switch is labelled by the factor's name");
});

test("switching a factor off keeps it in `off`; housing shows only while affordability is on", () => {
  const { root, editor } = mountEditor();
  assert.match(root.innerHTML, /id="fe-bedrooms"/);
  assert.match(root.innerHTML, /<option value="5"[^>]*>5 or more<\/option>/);
  assert.match(root.innerHTML, /id="fe-tenure-both" data-fe="tenure" value="both" checked/);
  root.fire("change", { target: { dataset: { fe: "on", key: "startup" }, checked: false } });
  root.fire("change", { target: { dataset: { fe: "bedrooms" }, value: "5" } });
  root.fire("change", { target: { dataset: { fe: "tenure" }, value: "rent", checked: true } });
  assert.deepEqual(editor.draft().off, ["startup"]);
  assert.deepEqual(editor.draft().housing, { bedrooms: 5, tenure: "rent" });
  assert.match(root.innerHTML, /<input type="checkbox" id="fe-on-startup" data-fe="on" data-key="startup"(?! checked)/);
  editor.act("on", { key: "affordability", checked: false });
  assert.doesNotMatch(root.innerHTML, /id="fe-bedrooms"/, "no housing question while affordability is off");
  assert.deepEqual(editor.draft().off, ["affordability", "startup"]);
  editor.act("on", { key: "comp", checked: false });
  assert.deepEqual(editor.draft().off, ["affordability", "startup"], "pay can't be switched off");
});

test("add something nearby: name, what to look for, how close in plain words, an optional website; the key is made once", async () => {
  const changes = [];
  const { root, editor } = mountEditor(store.getSetup(), d => { changes.push(structuredClone(d)); });
  clickIn(root, { fe: "add-place" });
  let html = root.innerHTML;
  assert.match(html, /id="fe-label"[^>]*maxlength="40"/, "the catalogue's limit on a name");
  assert.match(html, /id="fe-look"[^>]*maxlength="200"/);
  assert.match(html, /id="fe-site"[^>]*maxlength="253"/);
  for (const r of ["near", "town", "region"]) assert.match(html, new RegExp(`id="fe-reach-${r}"`));
  assert.match(html, /Minutes away/);
  assert.match(html, /In the same town/);
  assert.match(html, /A day trip away/);
  assert.match(html, /Only trust this website/);
  assert.equal(document.activeElement, $("fe-label"), "the name field has the focus");

  clickIn(root, { fe: "save" });
  assert.match($("fe-err").textContent, /name/i, "a sentence, not a silent no");
  assert.equal(changes.length, 0);

  $("fe-label").value = "Climbing gym";
  $("fe-look").value = "the nearest indoor climbing gym";
  $("fe-reach-near").checked = true;
  clickIn(root, { fe: "save" });
  assert.deepEqual(editor.draft().custom, [{ ...GYM, key: "climbing_gym" }]);
  assert.equal(changes.length, 1);
  html = root.innerHTML;
  assert.match(html, /Climbing gym/);
  assert.match(html, /climbing_gym/);

  // Renamed later: the key stays.
  clickIn(root, { fe: "edit", key: "climbing_gym" });
  assert.match(root.innerHTML, /<code>climbing_gym<\/code>/);
  assert.equal($("fe-label").value, "Climbing gym");
  $("fe-label").value = "Bouldering wall";
  clickIn(root, { fe: "save" });
  assert.deepEqual(editor.draft().custom.map(c => [c.key, c.label]), [["climbing_gym", "Bouldering wall"]]);
});

test("a factor you score yourself is scored per role or per city", () => {
  const { root, editor } = mountEditor();
  editor.act("add-manual");
  assert.match(root.innerHTML, /id="fe-scope-role"/);
  assert.match(root.innerHTML, /id="fe-scope-metro"/);
  assert.doesNotMatch(root.innerHTML, /id="fe-look"/);
  $("fe-label").value = "Commute";
  $("fe-scope-metro").checked = true;
  editor.act("save");
  assert.deepEqual(editor.draft().custom, [{ key: "commute", kind: "manual", scope: "metro", label: "Commute", tip: "" }]);
  editor.act("edit", { key: "commute" });
  assert.doesNotMatch(root.innerHTML, /id="fe-scope-role"/, "where its scores live doesn't change after it is made");
  assert.match(root.innerHTML, /per city/);
});

test("removing a factor says its stored scores are kept, and asks first", () => {
  const { root, editor } = mountEditor({ ...store.getSetup(), custom: [GYM] });
  clickIn(root, { fe: "remove", key: "gym" });
  assert.match(root.innerHTML, /Scores already stored for it stay on your roles/);
  assert.deepEqual(editor.draft().custom.map(c => c.key), ["gym"], "not removed until confirmed");
  clickIn(root, { fe: "remove-no" });
  assert.deepEqual(editor.draft().custom.map(c => c.key), ["gym"]);
  clickIn(root, { fe: "remove", key: "gym" });
  clickIn(root, { fe: "remove-yes", key: "gym" });
  assert.deepEqual(editor.draft().custom, []);
});

test("the catalogue's limit on your own factors holds: at the limit nothing more can be added", () => {
  const many = Array.from({ length: CATALOG.limits.customFactors }, (_, i) => ({ key: `own_${i}`, kind: "manual", scope: "role", label: `Mine ${i}`, tip: "" }));
  const { root, editor } = mountEditor({ ...store.getSetup(), custom: many });
  assert.match(root.innerHTML, /data-fe="add-place"[^>]* disabled/);
  assert.match(root.innerHTML, /data-fe="add-manual"[^>]* disabled/);
  assert.match(root.innerHTML, new RegExp(`${CATALOG.limits.customFactors} factors of your own, the most Job Hound keeps`));
  editor.act("add-place");
  assert.doesNotMatch(root.innerHTML, /id="fe-label"/);
  // A smaller limit from the catalogue is the one used.
  const tight = { ...CATALOG, limits: { ...CATALOG.limits, customFactors: 1, labelMax: 12 } };
  const two = mountEditor({ ...store.getSetup(), custom: [] }, null, tight);
  two.editor.act("add-manual");
  assert.match(two.root.innerHTML, /id="fe-label"[^>]*maxlength="12"/);
  $("fe-label").value = "Commute";
  $("fe-scope-role").checked = true;
  two.editor.act("save");
  assert.match(two.root.innerHTML, /data-fe="add-manual"[^>]* disabled/);
});

// ---------- setup files ----------
test("a setup file holds the choices, not where the walk-through stands; loading keeps this computer's walk-through", () => {
  const s = { ...store.getSetup(), done: true, step: "done", off: ["pace"], custom: [GYM], packs: [], glossary: [{ term: "QZX", means: "A made-up term." }] };
  const text = setup.setupFileText(s);
  const file = JSON.parse(text);
  assert.deepEqual(Object.keys(file).sort(), ["custom", "glossary", "housing", "off", "packs", "v"]);
  const cur = { ...store.getSetup(), done: false, skipped: true, step: "where" };
  const back = setup.readSetupFile(text, cur);
  assert.equal(back.ok, true);
  assert.deepEqual(back.setup, { ...file, done: false, skipped: true, step: "where" });
  // An export file (jobs, weights and its setup) works too.
  assert.deepEqual(setup.readSetupFile(JSON.stringify({ jobs: [], weights: {}, setup: s }), cur).setup.custom, [GYM]);
  assert.match(setup.readSetupFile("{ not json", cur).error, /couldn't read it/);
  assert.match(setup.readSetupFile("[1,2]", cur).error, /no setup/);
});

test("loading a setup file in the panel: Job Hound's check decides, and its sentence is shown", async () => {
  jh.set("profile", { target_titles: ["analyst"] });
  await setup.openSetupPanel();
  await settle();
  const input = $("su-file");
  input.files = [{ name: "mine.json", text: async () => JSON.stringify({ v: 1, custom: [{ ...GYM, label: "" }] }) }];
  input.fire("change");
  await settle();
  assert.match($("su-err").textContent, /needs a name of 1 to 40 characters/, "the server's sentence");
  assert.deepEqual(store.getSetup().custom, [], "nothing changed");

  input.files = [{ name: "mine.json", text: async () => JSON.stringify({ v: 1, off: ["startup"], custom: [GYM] }) }];
  input.fire("change");
  await settle();
  assert.equal($("su-err").textContent, "");
  assert.match($("su-filemsg").textContent, /Loaded/);
  assert.deepEqual(store.getSetup().custom.map(c => c.key), ["gym"]);
  assert.deepEqual(jh.payload("setup").off, ["startup"]);
  assert.match($("su-factors").innerHTML, /Climbing gym/, "the panel shows what was loaded");
});

// ---------- the unknown-key notice ----------
test("roles that carry scores for a factor the setup doesn't know are named, with Add it", async () => {
  st.state.jobs = [st.normalizeJob({ id: "g1", company: "Acme", role: "Analyst", loc_: { gym: "Rock Hall, 2 mi / 6 min", ls: { gym: 8 } } })];
  try {
    assert.deepEqual(store.unknownKeysInData(), ["gym"]);
    assert.equal(setup.keyHome("gym"), "metro");
    await setup.openSetupPanel();
    await settle();
    const notice = $("su-unknown").innerHTML;
    assert.match(notice, /Your data has scores for <code>gym<\/code>/);
    assert.match(notice, /data-su="adopt" data-key="gym"/);
    clickIn($("su-unknown"), { su: "adopt", key: "gym" });
    const form = $("su-factors").innerHTML;
    assert.match(form, /<code>gym<\/code>/, "the key is filled in and fixed");
    assert.match(form, /id="fe-kind-place"/, "the user says what kind it is");
    $("fe-label").value = "Climbing gym";
    $("fe-kind-place").checked = true;
    $("fe-look").value = "the nearest indoor climbing gym";
    $("fe-reach-near").checked = true;
    clickIn($("su-factors"), { fe: "kind", value: "place" });
    clickIn($("su-factors"), { fe: "save" });
    await settle();
    assert.deepEqual(jh.payload("setup").custom, [GYM]);
    assert.deepEqual(store.unknownKeysInData(), []);
    assert.equal($("su-unknown").innerHTML, "", "the notice goes once the key is known");
  } finally { st.state.jobs = []; }
});

// ---------- the panel ----------
test("the panel: never reviewed (data from before), changes saved as they are made, and Run the walk-through again", async () => {
  // A profile and no setup row: from before setup existed.
  await store.saveSetup({});
  jh.rows.delete("setup");
  await store.refreshSetup();
  assert.equal(store.hasSetupRow(), false);
  jh.set("profile", { target_titles: ["analyst"] });
  await setup.openSetupPanel();
  await settle();
  assert.match($("su-status").innerHTML, /never reviewed/);

  $("su-factors").fire("change", { target: { dataset: { fe: "on", key: "airport" }, checked: false } });
  await settle();
  assert.deepEqual(jh.payload("setup").off, ["airport"], "saved at once");
  assert.match($("su-fmsg").textContent, /Saved/);

  // A refused change says why and puts the editor back as stored.
  jh.trusted = false;
  $("su-factors").fire("change", { target: { dataset: { fe: "on", key: "schools" }, checked: false } });
  await settle();
  assert.match($("su-err").textContent, /only be changed on the computer/);
  assert.deepEqual(store.getSetup().off, ["airport"]);
  assert.match($("su-factors").innerHTML, /id="fe-on-schools" data-fe="on" data-key="schools" checked/);
  jh.trusted = true;

  // Packs from the catalogue, saved as they are ticked.
  const first = CATALOG.packs[0];
  assert.ok(first, "the catalogue has starter packs");
  assert.match($("su-packs").innerHTML, new RegExp(`id="su-pack-${first.id}"`));
  $("su-packs").fire("change", { target: { dataset: { pack: first.id }, checked: true } });
  await settle();
  assert.deepEqual(jh.payload("setup").packs, [first.id]);

  $("su-again").fire("click");
  await settle();
  assert.match($("modalbox").innerHTML, /id="wt"/, "the walk-through opened");
  assert.match($("modalbox").innerHTML, /Welcome/);
});

test("in a window on the computer that Job Hound no longer lets in, the panel says that, not that this is a phone", async () => {
  jh.locked = true;
  const api = await import("../web/js/api.js");
  await api.serverHealth(true);
  try {
    await setup.openSetupPanel();
    await settle();
    const html = $("modalbox").innerHTML;
    assert.match(html, /This window isn't let in to Job Hound any more\./);
    assert.doesNotMatch(html, /from this device/);
    assert.doesNotMatch(html, /data-fe="on"|id="su-file"|id="su-again"/, "nothing it could not save");
  } finally { jh.locked = false; await api.serverHealth(true); }
});

test("on a paired phone the panel only shows the setup and says where to change it", async () => {
  jh.trusted = false;
  const api = await import("../web/js/api.js");
  await api.serverHealth(true);
  try {
    await setup.openSetupPanel();
    await settle();
    const html = $("modalbox").innerHTML;
    assert.match(html, /changed on the computer Job Hound runs on/);
    assert.doesNotMatch(html, /data-fe="on"|id="su-file"|id="su-again"/);
    assert.match(html, /id="su-save"/, "a setup file can still be saved");
  } finally { jh.trusted = true; await api.serverHealth(true); }
});

test("no sign-in, account or old-host wording in the setup and walk-through modules", () => {
  for (const f of ["setup.js", "onboarding.js"]) {
    const src = readFileSync(new URL(`../web/js/${f}`, import.meta.url), "utf8");
    for (const gone of [/sign[\s-]?in/i, /signed in/i, /your account/i, /supabase/i, /\bbridge\b/i, /\bcloud\b/i]) {
      assert.doesNotMatch(src, gone, `${f} says ${gone}`);
    }
  }
});
