// The first-launch walk-through (js/onboarding.js), on the small page and fake
// Job Hound in setup-fakes.mjs (its setup route uses the server's own check):
//   · who sees it: a new install on the computer; not data from before setup
//     existed; never a paired phone, which says to finish on the computer
//   · each step is saved as it is left: the profile (keeping what it held),
//     the setup, the weights, and the weekly search switched on at Done
//   · Back, Finish later (the button, ✕, Escape, a click beside the dialog),
//     the "Finish setup" bar, and opening again at the stored step
//   · step 6 reads the AI programs live, installs and signs in from a button,
//     and works with none; step 7 uploads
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
const kv = await import("../web/js/kv.js");
const walk = await import("../web/js/onboarding.js");
const bus = await import("../web/js/util.js");
await import("../web/js/agent.js");               // loaded by step 7's upload; loaded here so a click needn't wait for it
const { PRESETS } = await import("../web/js/glossary.js");
const { RELOOK_MS } = await import("../web/js/providers.js");
const { catalog } = await import("../server/src/http/routes/setup.mjs");

const $ = id => document.getElementById(id);
const html = () => $("modalbox").innerHTML;
const heading = () => ((/<h2 id="wt-h" tabindex="-1">([^<]*)<\/h2>/.exec(html()) || [])[1] || "").replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const isOpen = () => /id="wt"/.test(html()) && $("overlay").classList.contains("open");
const PACK = catalog().packs[0];
const GYM = {
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null
};

async function press(id) { $(id).fire("click"); await settle(); }

beforeEach(async () => {
  jh.reset();
  freshPage();
  await store.refreshSetup();           // no setup row: a new install
  await api.serverHealth(true);         // this computer
  // A new browser too: weights chosen in an earlier test would make this
  // data from before setup, which gets no walk-through.
  localStorage.clear();
  st.loadState();
  jh.calls = [];
});

// ---------- who sees it ----------
test("who sees it: a new install on the computer; data from before setup, or a phone, never", () => {
  const f = (o) => walk.firstRun({ onComputer: true, hasRow: false, setup: null, profile: null, ...o });
  assert.deepEqual(f({}), { show: true, step: "welcome", bar: "" });
  assert.equal(f({ profile: {} }).show, true);
  assert.equal(f({ profile: { skipped_wizard: true } }).show, true, "the old wizard's skip counts as no profile");
  assert.deepEqual(f({ profile: { target_titles: ["analyst"] } }), { show: false, step: "", bar: "" }, "data from before setup: no walk-through");
  assert.deepEqual(f({ hasRow: true, setup: { step: "where" } }), { show: true, step: "where", bar: "" }, "left mid-way: it opens there again");
  assert.deepEqual(f({ hasRow: true, setup: { skipped: true, step: "factors" } }), { show: false, step: "factors", bar: "finish" });
  assert.deepEqual(f({ hasRow: true, setup: { done: true, step: "done" } }), { show: false, step: "", bar: "" });
  assert.deepEqual(f({ hasRow: true, setup: { step: "" } }), { show: false, step: "", bar: "" }, "a setup made in the panel");
  const phone = o => f({ onComputer: false, ...o });
  assert.deepEqual(phone({}), { show: false, step: "", bar: "phone" });
  assert.deepEqual(phone({ hasRow: true, setup: { skipped: true, step: "ai" } }), { show: false, step: "", bar: "phone" });
  assert.deepEqual(phone({ hasRow: true, setup: { done: true } }), { show: false, step: "", bar: "" });
  assert.deepEqual(phone({ profile: { target_titles: ["analyst"] } }), { show: false, step: "", bar: "" });
});

const LEFT_ALONE = { puts: 0, row: false };
const saved = () => ({ puts: jh.puts().length, row: store.hasSetupRow() });

test("a new install opens at Welcome with the focus on its heading; opening it saves nothing", async () => {
  await walk.maybeOnboard({ recheck: true });
  await settle();
  assert.ok(isOpen());
  assert.equal(heading(), "Welcome to Job Hound");
  assert.equal(document.activeElement, $("wt-h"));
  // It says what leaves the computer too.
  assert.match(html(), /Your data is kept on this computer/);
  assert.match(html(), /id="wt-load"/, "a setup file can be loaded on the first step");
  assert.doesNotMatch(html(), /desktop\/connect|already use Job Hound/, "a browser has no program that could connect");
  assert.match(html(), /id="wt-close" aria-label="Finish later"/);
  assert.equal(jh.puts().length, 0);
});

// The desktop program puts __JH_DESKTOP__ in the page of its own computer's
// Job Hound, and catches /desktop/connect: the server has no such page.
async function welcomeWith(word, { trusted = true } = {}) {
  if (word === undefined) delete globalThis.__JH_DESKTOP__; else globalThis.__JH_DESKTOP__ = word;
  jh.trusted = trusted;
  try {
    await api.serverHealth(true);
    await walk.maybeOnboard({ recheck: true });
    await settle();
    return isOpen() ? html() : "";
  } finally { delete globalThis.__JH_DESKTOP__; jh.trusted = true; await api.serverHealth(true); }
}
const LINK = /<a href="\/desktop\/connect" id="wt-connect">I already use Job Hound on another computer<\/a>/;

test("in the desktop program, the first step links to another computer's Job Hound", async () => {
  const first = await welcomeWith(Object.freeze({ connect: true }));
  assert.match(first, LINK);
  // After the way in and the setup file: it is the way for the few.
  assert.ok(first.indexOf('id="wt-connect"') > first.indexOf('id="wt-load"'), "the last thing on the page");
  // The program opens a window of its own for it and leaves this page as it is.
  await press("wt-connect");
  assert.deepEqual(saved(), LEFT_ALONE, "using it saves nothing: this computer's list opens as new the next time");
  assert.equal(heading(), "Welcome to Job Hound");
  await press("wt-next");
  assert.equal(heading(), "The work you want");
  assert.doesNotMatch(html(), LINK, "on the first step only");
});

for (const [where, word] of [["a browser", undefined], ["a program that cannot connect", { connect: false }], ["a program that says something else", { connect: "yes" }], ["a word that is not an object", true]]) {
  test(`the link is not there in ${where}`, async () => {
    const first = await welcomeWith(word);
    assert.match(first, /id="wt-load"/, "the first step is open");
    assert.doesNotMatch(first, /desktop\/connect|already use Job Hound/);
  });
}

test("nor on a paired device, whatever its page holds: it gets no walk-through at all", async () => {
  assert.equal(await welcomeWith(Object.freeze({ connect: true }), { trusted: false }), "");
  assert.doesNotMatch($("setupbar").innerHTML, /desktop\/connect/);
});

test("Job Hound not reachable yet: nothing opens, and the next check opens it", async () => {
  jh.reachable = false;
  await walk.maybeOnboard({ recheck: true });
  assert.equal(isOpen(), false);
  jh.reachable = true;
  await walk.maybeOnboard();
  await settle();
  assert.ok(isOpen());
});

test("data from before setup (a profile, no setup row): no walk-through, no bar, nothing written", async () => {
  jh.set("profile", { target_titles: ["analyst"] });
  await walk.maybeOnboard({ recheck: true });
  await settle();
  assert.equal(isOpen(), false);
  assert.equal($("setupbar").hidden, true);
  assert.equal(jh.puts().length, 0);
});

test("in a window on the computer that Job Hound no longer lets in, Finish setup says why it can't open instead of doing nothing", async () => {
  jh.locked = true;
  await api.serverHealth(true);
  try {
    assert.equal(await walk.startWalkthrough(), false);
    assert.equal(isOpen(), false);
    assert.match($("modalbox").innerHTML, /This window isn(?:'|&#39;)t let in to Job Hound any more\./);
    assert.doesNotMatch($("modalbox").innerHTML, /phone/i);
  } finally { jh.locked = false; await api.serverHealth(true); }
});

test("on a paired phone it never opens; one line says to finish it on the computer", async () => {
  jh.trusted = false;
  await api.serverHealth(true);
  try {
    await walk.maybeOnboard({ recheck: true });
    await settle();
    assert.equal(isOpen(), false);
    assert.equal($("setupbar").hidden, false);
    assert.match($("setupbar").innerHTML, /Finish it on the computer Job Hound runs on; it can&#39;t be changed from this device/);
    assert.doesNotMatch($("setupbar").innerHTML, /<button/);
    assert.equal(await walk.startWalkthrough(), false);
    assert.equal(isOpen(), false);
    // The computer finishes: the phone's line goes.
    jh.set("setup", { v: 1, done: true, step: "done" });
    await store.refreshSetup();
    assert.equal($("setupbar").hidden, true);
  } finally { jh.trusted = true; await api.serverHealth(true); }
});

// ---------- the whole walk ----------
test("each step is saved as it is left, and Done switches the weekly search on", async () => {
  jh.set("agent", { last_run: "2026-12-08T07:00:00.000Z", enabled: false });
  const before = structuredClone(st.state.weights);
  await walk.maybeOnboard({ recheck: true });
  await settle();

  // 1 → 2
  await press("wt-next");
  assert.equal(jh.payload("setup").step, "work");
  assert.equal(heading(), "The work you want");
  assert.equal(document.activeElement, $("wt-h"));

  // 2: a job title is needed to go on
  await press("wt-next");
  assert.match($("wt-err").textContent, /job title/);
  assert.equal(document.activeElement, $("wt-titles"));
  assert.equal(jh.puts("profile").length, 0);
  assert.equal(heading(), "The work you want");
  $("wt-titles").value = "operations analyst, project coordinator";
  $("wt-pay").value = "$70-90k";
  $("wt-avoid").value = "night shifts";
  await press("wt-next");
  let p = jh.payload("profile");
  assert.deepEqual(p.target_titles, ["operations analyst", "project coordinator"]);
  assert.equal(p.headline, "operations analyst");
  assert.deepEqual(p.target_total_comp_usd, { min: 70000, target: 80000, max: 90000 });
  assert.deepEqual(p.avoid, ["night shifts"]);
  assert.equal(p.clearance, undefined, "never assumed");
  assert.equal(jh.payload("setup").step, "where");

  // 3
  assert.match(html(), /U\.S\. cities for now/);
  assert.match(html(), /id="wtClearSkip"[^>]*checked/, "nothing stored: rather not say");
  $("wt-home").value = "Richmond, VA";
  $("wt-places").value = "Omaha, NE; Tulsa, OK";
  $("wt-remote").checked = true;
  $("wt-move").checked = false;
  $("wtClearNo").checked = true;
  await press("wt-next");
  p = jh.payload("profile");
  assert.deepEqual(p.target_titles, ["operations analyst", "project coordinator"], "step 2's answers are kept");
  assert.equal(p.based_in, "Richmond, VA");
  assert.deepEqual(p.locations.preferred, ["Omaha, NE", "Tulsa, OK"]);
  assert.match(p.locations.constraints, /remote OK/);
  assert.equal(p.open_to_relocation, false);
  assert.deepEqual(p.clearance, { us_person: false, itar_eligible: false });
  assert.equal(jh.payload("setup").step, "factors");

  // 4: the editor, a place of my own, and a template
  const fx = $("wt-factors");
  assert.match(fx.innerHTML, /id="fe-on-schools"/);
  fx.fire("change", { target: { dataset: { fe: "on", key: "startup" }, checked: false } });
  clickIn(fx, { fe: "add-place" });
  $("fe-label").value = "Climbing gym";
  $("fe-look").value = "the nearest indoor climbing gym";
  $("fe-reach-near").checked = true;
  clickIn(fx, { fe: "save" });
  $("wt-weigh-location").checked = true;
  await press("wt-next");
  let s = jh.payload("setup");
  assert.deepEqual(s.off, ["startup"]);
  assert.deepEqual(s.custom, [{ ...GYM, key: "climbing_gym" }]);
  assert.equal(s.step, "employers");
  for (const [k, v] of Object.entries(PRESETS.location)) assert.equal(st.state.weights[k], v, k);
  assert.notDeepEqual(st.state.weights, before);

  // 5
  assert.match(html(), new RegExp(`id="wt-pack-${PACK.id}"`));
  assert.match(html(), /open web/);
  $("wt-packs").fire("change", { target: { dataset: { pack: PACK.id }, checked: true } });
  await press("wt-next");
  assert.deepEqual(jh.payload("setup").packs, [PACK.id]);
  assert.equal(jh.payload("setup").step, "ai");

  // 6: no AI program on this computer, and that is fine
  await settle();
  assert.match(html(), /searches wait until one is connected/);
  assert.match($("wt-aisum").innerHTML, /No AI program was found/);
  await press("wt-next");
  assert.equal(jh.payload("setup").step, "resume");

  // 7
  const doc = $("wt-doc");
  doc.files = [{ name: "Resume.docx", size: 2048 }];
  doc.fire("change");
  await settle();
  assert.ok(jh.calls.some(c => c.method === "PUT" && c.path === "/api/documents/Resume.docx"));
  assert.match($("wt-docmsg").textContent, /Uploaded Resume\.docx, marked as your resume/);
  assert.equal(kv.getPrefs().sources.resume, "Resume.docx");
  await press("wt-next");
  assert.equal(jh.payload("setup").step, "done");

  // 8
  assert.equal(heading(), walk.DONE_TITLE);
  for (const bit of ["operations analyst", "Climbing gym", PACK.label, "Location first", "Startup potential", "as soon as an AI provider is connected"]) {
    assert.ok(html().includes(bit), bit);
  }
  assert.match(html(), /id="wt-next">Finish</);
  await press("wt-next");
  assert.deepEqual(jh.payload("agent"), { last_run: "2026-12-08T07:00:00.000Z", enabled: true, cadence: "weekly" });
  s = jh.payload("setup");
  assert.equal(s.done, true);
  assert.equal(s.skipped, false);
  assert.equal(s.step, "done");
  assert.equal(isOpen(), false);
  assert.equal($("setupbar").hidden, true);
});

test("run again: the profile keeps what it held, a cadence chosen before stays, and rather not say stores nothing", async () => {
  jh.set("profile", { target_titles: ["analyst"], notes: "keep me", core_skills: ["budgeting"], clearance: { us_person: true, itar_eligible: true, note: "mine" } });
  jh.set("agent", { enabled: false, cadence: "daily" });
  jh.set("setup", { v: 1, done: true, step: "done" });
  await store.refreshSetup();
  assert.equal(await walk.startWalkthrough({ again: true }), true);
  assert.equal(heading(), "Welcome to Job Hound");
  await press("wt-next");
  assert.equal($("wt-titles").value, "analyst", "what is stored is shown");
  $("wt-titles").value = "analyst, coordinator";
  await press("wt-next");
  assert.match(html(), /id="wtClearYes"[^>]*checked/);
  $("wtClearSkip").checked = true;
  await press("wt-next");
  const p = jh.payload("profile");
  assert.deepEqual(p.target_titles, ["analyst", "coordinator"]);
  assert.equal(p.notes, "keep me");
  assert.deepEqual(p.core_skills, ["budgeting"]);
  assert.deepEqual(p.clearance, { note: "mine" });
  // On to the end.
  for (let i = 0; i < 4; i++) await press("wt-next");
  assert.equal(heading(), walk.DONE_TITLE);
  await press("wt-next");
  assert.deepEqual(jh.payload("agent"), { enabled: true, cadence: "daily" });
  assert.equal(jh.payload("setup").done, true);
});

// ---------- Back, Finish later, the bar ----------
test("Back saves the step it leaves", async () => {
  jh.set("profile", { target_titles: ["analyst"] });
  jh.set("setup", { v: 1, step: "where" });
  await walk.maybeOnboard({ recheck: true });
  await settle();
  assert.equal(heading(), "Where you live and work", "it opens at the stored step");
  $("wt-home").value = "Richmond, VA";
  await press("wt-back");
  assert.equal(jh.payload("profile").based_in, "Richmond, VA");
  assert.equal(jh.payload("setup").step, "work");
  assert.equal(heading(), "The work you want");
  assert.equal(document.activeElement, $("wt-h"));
});

test("Finish later keeps the step; the Finish setup bar opens it there again", async () => {
  await walk.maybeOnboard({ recheck: true });
  await settle();
  await press("wt-next");
  $("wt-titles").value = "operations analyst";
  await press("wt-later");
  assert.equal(isOpen(), false);
  assert.deepEqual(jh.payload("profile").target_titles, ["operations analyst"], "what was typed is kept");
  const s = jh.payload("setup");
  assert.equal(s.skipped, true);
  assert.equal(s.step, "work");
  assert.equal($("setupbar").hidden, false);
  assert.match($("setupbar").innerHTML, /id="setupbar-go">Finish setup</);
  await press("setupbar-go");
  assert.ok(isOpen());
  assert.equal(heading(), "The work you want");
  assert.equal($("wt-titles").value, "operations analyst");
  assert.equal($("setupbar").hidden, true, "no bar while it is open");
  // Reloaded after Finish later: the bar, not the walk-through.
  freshPage();
  await walk.maybeOnboard({ recheck: true });
  await settle();
  assert.equal(isOpen(), false);
  assert.equal($("setupbar").hidden, false);
});

test("Escape, the ✕ and a click beside the dialog are Finish later, not a lost step", async () => {
  await walk.maybeOnboard({ recheck: true });
  await settle();
  await press("wt-next");
  const esc = page.fireDoc("keydown", { key: "Escape" });
  await settle();
  assert.equal(esc.stopped, true, "the page's own Escape (close the dialog) never sees it");
  assert.equal(isOpen(), false);
  assert.equal(jh.payload("setup").skipped, true);
  assert.equal(jh.payload("setup").step, "work");

  await press("setupbar-go");
  assert.ok(isOpen());
  await press("wt-close");
  assert.equal(isOpen(), false);
  assert.equal(jh.payload("setup").skipped, true);

  await press("setupbar-go");
  const beside = page.fireDoc("click", { target: $("overlay") });
  await settle();
  assert.equal(beside.stopped, true);
  assert.equal(isOpen(), false);

  // Closed: Escape is the page's again.
  assert.equal(page.fireDoc("keydown", { key: "Escape" }).stopped, false);
});

test("a save Job Hound refuses keeps the step and shows its sentence", async () => {
  await walk.maybeOnboard({ recheck: true });
  await settle();
  jh.trusted = false;                          // the setup route answers as it does a phone
  await press("wt-next");
  assert.match($("wt-err").textContent, /only be changed on the computer/);
  assert.equal(heading(), "Welcome to Job Hound");
  jh.trusted = true;
  await press("wt-next");
  assert.equal(heading(), "The work you want");
});

test("a setup file loaded on the first step: Job Hound's check decides; the walk-through stays where it is", async () => {
  await walk.maybeOnboard({ recheck: true });
  await settle();
  const input = $("wt-file");
  input.files = [{ name: "mine.json", text: async () => JSON.stringify({ v: 1, custom: [{ ...GYM, look_for: "x" }] }) }];
  input.fire("change");
  await settle();
  assert.match($("wt-err").textContent, /3 to 200 characters/);
  assert.equal(store.hasSetupRow(), false, "nothing saved");
  input.files = [{ name: "mine.json", text: async () => JSON.stringify({ v: 1, off: ["pace"], custom: [GYM], done: true }) }];
  input.fire("change");
  await settle();
  assert.match($("wt-filemsg").textContent, /Loaded mine\.json/);
  const s = jh.payload("setup");
  assert.deepEqual(s.custom, [GYM]);
  assert.equal(s.done, false, "the file can't mark the walk-through done");
  assert.equal(s.step, "welcome", "saved at this step, so a closed window opens here again");
  await press("wt-next");
  await press("wt-next");
  $("wt-titles").value = "analyst";
  await press("wt-next");
  await press("wt-next");
  assert.match($("wt-factors").innerHTML, /Climbing gym/, "step 4 starts from the file");
});

// ---------- steps 4 and 6 ----------
test("step 4: a factor form still open stops Next; I'll set these myself leaves the weights and opens Priorities at the end", async () => {
  jh.set("profile", { target_titles: ["analyst"] });
  jh.set("setup", { v: 1, step: "factors" });
  let opened = 0;
  $("wbtn").addEventListener("click", () => { opened++; });
  const before = structuredClone(st.state.weights);
  await walk.maybeOnboard({ recheck: true });
  await settle();
  clickIn($("wt-factors"), { fe: "add-manual" });
  await press("wt-next");
  assert.match($("wt-err").textContent, /Save or cancel/);
  clickIn($("wt-factors"), { fe: "cancel" });
  $("wt-weigh-self").checked = true;
  await press("wt-next");
  assert.deepEqual(st.state.weights, before, "nothing set for them");
  for (let i = 0; i < 3; i++) await press("wt-next");
  assert.equal(heading(), walk.DONE_TITLE);
  await press("wt-next");
  assert.equal(opened, 1, "Priorities opened");
});

test("step 6 reads the AI programs live: their state, a switch that can't turn on a missing one, Check again", async () => {
  jh.providers = [
    { id: "alpha", displayName: "Alpha", status: "ready", enabled: true, models: [{ id: "a-1", label: "A one", isDefault: true }] },
    { id: "gamma", displayName: "Gamma", status: "not_installed", enabled: true, installHint: "Install Gamma from example.org.", models: [] }
  ];
  jh.set("profile", { target_titles: ["analyst"] });
  jh.set("setup", { v: 1, step: "ai" });
  await walk.maybeOnboard({ recheck: true });
  await settle();
  const list = $("wt-ai").innerHTML;
  assert.match(list, /Alpha/);
  assert.match(list, /Ready/);
  assert.match(list, /aria-label="Use Gamma" disabled/, "not installed: off and disabled");
  assert.doesNotMatch(list, /Program location/, "the program's location is for Agent");
  assert.match($("wt-aisum").innerHTML, /<b>Alpha<\/b> is connected and ready\. That is all this step needs: press Next\./);
  assert.match(list, /Connected\. Nothing more to do here\./);
  $("wt-ai").fire("change", { target: { dataset: { pv: "toggle", id: "alpha" }, checked: false } });
  await settle();
  assert.ok(jh.calls.some(c => c.method === "PUT" && c.path === "/api/providers/alpha" && c.body.enabled === false));
  assert.match($("wt-ai").innerHTML, /Switched off/);
  jh.calls = [];
  await press("wt-aicheck");
  assert.ok(jh.calls.some(c => c.path === "/api/providers" && c.query === "?refresh=1"));
});

// The Install and Sign in buttons themselves are tested in
// panels-setup-buttons.test.mjs; here, that step 6 has them and follows them.
const ALPHA = {
  id: "alpha", displayName: "Alpha", status: "not_installed", enabled: true, installHint: "Run `get-alpha`.", models: [],
  offered: true, canInstall: true, installFrom: "alpha.example", loginCommand: null, updateCommand: null
};
async function openAI(providers) {
  jh.providers = providers;
  jh.set("profile", { target_titles: ["analyst"] });
  jh.set("setup", { v: 1, step: "ai" });
  await walk.maybeOnboard({ recheck: true });
  await settle();
}
const looks = () => jh.calls.filter(c => c.method === "GET" && c.path === "/api/providers").length;

test("step 6 has the Install button, follows the job over the live feed, and ends at Ready", async () => {
  await openAI([ALPHA, { ...ALPHA, id: "beta", displayName: "Beta" }]);
  assert.match($("wt-ai").innerHTML, /data-pv="setup" data-do="install" data-id="alpha"/);
  assert.doesNotMatch($("wt-ai").innerHTML, /Program location/);
  assert.match($("wt-aisum").innerHTML, /^None is ready yet\. Press the button beside the one your plan is with, and do what its line says until it says Ready\.$/);
  assert.doesNotMatch($("wt-aisum").innerHTML, /Check again|Install one/);

  clickIn($("wt-ai"), { pv: "setup", do: "install", id: "alpha" });
  assert.match($("wt-ai").innerHTML, /Starting…/, "at once");
  await settle();
  assert.deepEqual(jh.calls.filter(c => c.path === "/api/providers/alpha/setup").map(c => [c.method, c.body]), [["POST", { action: "install" }]]);
  assert.match($("wt-ai").innerHTML, /Installing… this can take a few minutes\./);
  assert.match($("wt-aisum").innerHTML, /^None is ready yet\. The line of the one you started says what happens now, and changes by itself\.$/);

  // It ended well: the feed says so, and the row shows the next step.
  jh.setup = {};
  jh.providers[0] = { ...ALPHA, status: "auth_required", loginCommand: { command: "alpha", args: ["login"] } };
  bus.emit("providers", { changed: "catalog" });
  await settle();
  assert.match($("wt-ai").innerHTML, /Installed, not connected yet[\s\S]*data-do="signin" data-id="alpha"/);

  clickIn($("wt-ai"), { pv: "setup", do: "stop", id: "beta" });       // some other row; alpha is not touched
  await settle();
  jh.setup = { alpha: { action: "signin", state: "running", startedAt: "2026-12-24T10:00:00.000Z", url: "https://alpha.example/in", takesCode: true, message: "", detail: "" } };
  bus.emit("providers", { changed: "setup", id: "alpha" });
  await settle();
  $("wt-ai").fire("toggle", { target: { dataset: { pv: "more", field: "page", id: "alpha" }, open: true } });
  $("wt-ai").fire("input", { target: { dataset: { pv: "code", id: "alpha" }, value: "ab-12" } });
  bus.emit("providers", { changed: "setup", id: "alpha" });
  await settle();
  assert.match($("wt-ai").innerHTML, /data-field="page" data-id="alpha" open>[\s\S]*data-pv="code" data-id="alpha" value="ab-12"/, "kept when it is drawn again");
  clickIn($("wt-ai"), { pv: "sendcode", id: "alpha" });
  await settle();
  assert.deepEqual(jh.calls.find(c => c.path === "/api/providers/alpha/setup/code").body, { code: "ab-12" });

  jh.setup = {};
  jh.providers[0] = { ...ALPHA, status: "ready", models: [{ id: "a-1" }] };
  bus.emit("providers", { changed: "catalog" });
  await settle();
  assert.match($("wt-aisum").innerHTML, /<b>Alpha<\/b> is connected and ready/);
});

test("step 6 stops listening to the live feed when it is left, whichever way", async () => {
  const gone = async (name, leave) => {
    await openAI([ALPHA]);
    await walk.startWalkthrough({ step: "ai" });
    await settle();
    let before = looks();
    bus.emit("providers", {});
    await settle();
    assert.equal(looks(), before + 1, `${name}: it listens while it is open`);
    const removed = [];
    const real = bus.bus.removeEventListener;
    bus.bus.removeEventListener = function (type, ...rest) { removed.push(type); return real.call(this, type, ...rest); };
    try { await leave(); } finally { delete bus.bus.removeEventListener; }
    assert.ok(removed.includes("providers"), `${name}: the listener is taken away`);
    before = looks();
    bus.emit("providers", {});
    await settle();
    assert.equal(looks(), before, `${name}: and nothing is asked`);
  };
  await gone("Next", () => press("wt-next"));
  await gone("Back", () => press("wt-back"));
  await gone("Finish later", () => press("wt-later"));
});

test("step 6 looks again when the feed is back and when the page is shown again, and stops when it is left", async () => {
  await openAI([ALPHA]);
  jh.setup = { alpha: { action: "install", state: "running", startedAt: "2026-12-24T10:00:00.000Z", url: "", takesCode: false, message: "", detail: "" } };
  bus.emit("providers", {});
  await settle();
  assert.match($("wt-ai").innerHTML, /Installing…/);
  // The feed dropped; the install ended meanwhile, and nothing says so.
  jh.setup = {};
  jh.providers[0] = { ...ALPHA, status: "auth_required", loginCommand: { command: "alpha", args: ["login"] } };
  bus.emit("feed-open");
  await settle();
  assert.match($("wt-ai").innerHTML, /data-do="signin" data-id="alpha"/);
  jh.providers[0] = { ...ALPHA, status: "ready", models: [{ id: "a-1" }] };
  const before = looks();
  page.doc.hidden = true;
  page.fireDoc("visibilitychange");
  await settle();
  assert.equal(looks(), before, "nothing is asked for a page nobody sees");
  page.doc.hidden = false;
  page.fireDoc("visibilitychange");
  await settle();
  assert.match($("wt-aisum").innerHTML, /<b>Alpha<\/b> is connected and ready/);
  await press("wt-next");
  const left = looks();
  bus.emit("feed-open");
  page.fireDoc("visibilitychange");
  await settle();
  assert.equal(looks(), left);
  assert.deepEqual(page.doc.listeners.visibilitychange, [], "the listener is taken away");
});

test("step 6 looks again by itself after a check that ran out of time, a few times at most", async () => {
  const slow = { ...ALPHA, installed: true, status: "error", timedOut: true, error: "Alpha did not answer within 10 s." };
  await openAI([slow]);
  assert.match($("wt-ai").innerHTML, /Couldn(?:&#39;|')t check yet/);
  let before = looks();
  mock.timers.tick(RELOOK_MS);
  await settle();
  assert.equal(looks(), before + 1);
  jh.providers[0] = { ...ALPHA, status: "ready", models: [{ id: "a-1" }] };
  mock.timers.tick(RELOOK_MS);
  await settle();
  assert.match($("wt-aisum").innerHTML, /<b>Alpha<\/b> is connected and ready/);
  before = looks();
  mock.timers.tick(10 * RELOOK_MS);
  await settle();
  assert.equal(looks(), before, "nothing more once it answered");

  jh.providers[0] = slow;
  await press("wt-aicheck");
  before = looks();
  for (let i = 0; i < 10; i++) { mock.timers.tick(RELOOK_MS); await settle(); }
  const n = looks() - before;
  assert.ok(n >= 2 && n <= 5, `${n} looks`);
  // Pressed again: it starts over. Left: it stops.
  await press("wt-aicheck");
  await press("wt-next");
  before = looks();
  mock.timers.tick(RELOOK_MS);
  await settle();
  assert.equal(looks(), before);
});

test("step 6: a check that fails before anything could be read does not stay at Checking…", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { if (String(url).startsWith("/api/providers")) throw new TypeError("Failed to fetch"); return real(url, init); };
  try {
    await openAI([ALPHA]);
    assert.match($("wt-ai").innerHTML, /Couldn't check the AI programs/);
    await press("wt-aicheck");
    assert.equal($("wt-aisum").textContent, "");
  } finally { globalThis.fetch = real; }
  bus.emit("feed-open");
  await settle();
  assert.match($("wt-aisum").innerHTML, /^None is ready yet\./);
});

test("step 6: a program that is connected and lists no models counts as connected, there and in the summary at the end", async () => {
  await openAI([{ ...ALPHA, status: "no_models", authenticated: true, installed: true }]);
  assert.match($("wt-aisum").innerHTML, /<b>Alpha<\/b> is connected and ready/);
  await press("wt-next");
  await press("wt-next");
  assert.match(html(), /<dt>AI<\/dt><dd>Alpha<\/dd>/);
});

test("step 6: a start answered without a job (the program was there already) shows the fresh list", async () => {
  await openAI([ALPHA]);
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method !== "POST" || !String(url).endsWith("/setup")) return real(url, init);
    jh.providers[0] = { ...ALPHA, status: "ready", models: [{ id: "a-1" }] };
    return { ok: true, status: 200, json: async () => ({ ok: true, id: "alpha", setup: null }) };
  };
  try {
    clickIn($("wt-ai"), { pv: "setup", do: "install", id: "alpha" });
    assert.match($("wt-ai").innerHTML, /Starting…/);
    await settle();
  } finally { globalThis.fetch = real; }
  assert.doesNotMatch($("wt-ai").innerHTML, /Starting…|pvmsg bad/);
  assert.match($("wt-aisum").innerHTML, /<b>Alpha<\/b> is connected and ready/);
});

test("two events close together are one look and one more, not a pile", async () => {
  await openAI([ALPHA]);
  const before = looks();
  for (let i = 0; i < 5; i++) bus.emit("providers", {});
  await settle();
  assert.equal(looks(), before + 2);
});

test("step 6 without a button reads as it did, and a program no longer offered is not listed", async () => {
  await openAI([{ ...ALPHA, canInstall: false }, { ...ALPHA, id: "delta", displayName: "Delta", offered: false, canInstall: false }]);
  assert.doesNotMatch($("wt-ai").innerHTML, /data-pv="setup"|Delta/);
  assert.match($("wt-ai").innerHTML, /Install it, open it once and connect it to your plan/);
  assert.match($("wt-aisum").innerHTML, /None is ready yet\. Each one below says what it needs; press Check again once it is done\./);
});

test("the texts that list the AI programs name the ones offered", async () => {
  await openAI([ALPHA]);
  // Which one is "the one your plan is with" is said by the plan's name.
  assert.match(html(), /Claude Code for a Claude plan, OpenAI's Codex for a ChatGPT plan, Google's Antigravity for a Google AI plan\./);
  assert.doesNotMatch(html(), /Gemini|open it once/);
  const { helpModal } = await import("../web/js/modals.js");
  helpModal();
  assert.match(html(), /Claude Code, OpenAI's Codex or Google's Antigravity/);
  assert.doesNotMatch(html(), /Gemini/);
});

test("the walk-through's own words: no real place in its placeholders, a label for every field", async () => {
  jh.set("profile", { target_titles: ["analyst"] });
  jh.set("setup", { v: 1, step: "where" });
  await walk.maybeOnboard({ recheck: true });
  await settle();
  let h = html();
  for (const id of ["wt-home", "wt-places", "wt-remote", "wt-move"]) assert.match(h, new RegExp(`for="${id}"`), id);
  for (const m of h.matchAll(/placeholder="([^"]*)"/g)) assert.doesNotMatch(m[1], /\b[A-Z][a-z]+/, m[1]);
  await press("wt-back");
  h = html();
  for (const id of ["wt-titles", "wt-pay", "wt-avoid"]) assert.match(h, new RegExp(`for="${id}"`), id);
  for (const m of h.matchAll(/placeholder="([^"]*)"/g)) assert.doesNotMatch(m[1], /\b(?!e\.g)[A-Z][a-z]+/, m[1]);
});
