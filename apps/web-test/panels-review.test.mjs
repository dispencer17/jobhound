// What the Setup panel and the pieces it shares (js/setup.js,
// js/setup-store.js, js/glossary.js, js/providers.js, js/state.js,
// css/app.css) must get right, on the small page and fake Job Hound in
// setup-fakes.mjs:
//   · a change is made over the setup Job Hound holds now, and the
//     panel follows a setup saved elsewhere
//   · an employer pack Job Hound no longer has never blocks a save
//   · ↑ Import's setup keeps where this computer's walk-through stands
//   · glossary terms are matched in the text, not in its escaping
//   · a website is kept without "www."
//   · a factor's key can't be one of the sort menu's own
//   · "Add it" only for a key a factor can have
//   · a file too big to be a setup file is refused before it is read
//   · the dim text colour is readable on the panels' backgrounds
//   · the walk-through's AI list in plain words
//   · the role keeps the research record the server writes (locResearch)
// Every place factor here is a neutral one (a climbing gym).
// Run: node --test "apps/web-test/panels-*.test.mjs"
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { page, freshPage, clickIn, settle, jh } from "./setup-fakes.mjs";

mock.timers.enable({ apis: ["setTimeout"] });     // onboarding.js (loaded by the panel) starts two timers

const st = await import("../web/js/state.js");
st.loadState();
const store = await import("../web/js/setup-store.js");
const setup = await import("../web/js/setup.js");
const { gloss } = await import("../web/js/glossary.js");
const providers = await import("../web/js/providers.js");
await import("../web/js/onboarding.js");
const { catalog: serverCatalog } = await import("../server/src/http/routes/setup.mjs");

const $ = id => document.getElementById(id);
const GYM = {
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null
};
const CATALOG = setup.normCatalog(JSON.parse(JSON.stringify(serverCatalog())));
// A stamp after the stored row's: what a save made elsewhere gets.
const later = (ms = 5000) => new Date(Date.parse(jh.rows.get("setup").updated_at) + ms).toISOString();

beforeEach(async () => {
  jh.reset();
  freshPage();
  // A fresh data folder: forget the row the last test left here (some are
  // stamped ahead of the clock), then store an empty setup.
  store.applyPulledSetup(null, store.setupMark());
  await store.saveSetup({});
  jh.calls = [];
});

// ---------- a setup saved elsewhere ----------
test("a switch in the panel is saved over the setup as stored now, so a factor saved meanwhile is kept and shown", async () => {
  await setup.openSetupPanel();
  await settle();
  // The import command (or another window) stores a factor while the panel is open; no feed tells this page.
  jh.set("setup", { ...jh.payload("setup"), custom: [GYM] }, later());
  $("su-factors").fire("change", { target: { dataset: { fe: "on", key: "airport" }, checked: false } });
  await settle();
  assert.deepEqual(jh.payload("setup").off, ["airport"]);
  assert.deepEqual(jh.payload("setup").custom, [GYM], "the factor saved meanwhile is kept");
  assert.match($("su-factors").innerHTML, /Climbing gym/, "and the panel shows it now");
});

test("a setup that arrives on the live feed shows in the open panel, and the next change keeps it", async () => {
  await setup.openSetupPanel();
  await settle();
  const row = { key: "setup", payload: { ...jh.payload("setup"), custom: [GYM], off: ["pace"] }, updated_at: later() };
  jh.rows.set("setup", row);
  store.applyRemoteSetup(row);
  assert.match($("su-factors").innerHTML, /Climbing gym/, "shown at once");
  assert.match($("su-factors").innerHTML, /id="fe-on-pace" data-fe="on" data-key="pace"(?! checked)/);
  $("su-factors").fire("change", { target: { dataset: { fe: "bedrooms" }, value: "2" } });
  await settle();
  const s = jh.payload("setup");
  assert.equal(s.housing.bedrooms, 2);
  assert.deepEqual(s.custom, [GYM]);
  assert.deepEqual(s.off, ["pace"]);
});

test("a factor form left open is not lost when a setup arrives, and saving it keeps what arrived", async () => {
  await setup.openSetupPanel();
  await settle();
  clickIn($("su-factors"), { fe: "add-manual" });
  $("fe-label").value = "Commute";
  const row = { key: "setup", payload: { ...jh.payload("setup"), custom: [GYM] }, updated_at: later() };
  jh.rows.set("setup", row);
  store.applyRemoteSetup(row);
  assert.equal($("fe-label").value, "Commute", "what was typed is still there");
  $("fe-scope-role").checked = true;
  clickIn($("su-factors"), { fe: "save" });
  await settle();
  assert.deepEqual(jh.payload("setup").custom.map(c => c.key), ["gym", "commute"]);
});

test("a change Job Hound refuses puts back only that change", async () => {
  await setup.openSetupPanel();
  await settle();
  jh.trusted = false;
  $("su-factors").fire("change", { target: { dataset: { fe: "on", key: "schools" }, checked: false } });
  await settle();
  jh.trusted = true;
  assert.match($("su-err").textContent, /only be changed on the computer/);
  assert.match($("su-factors").innerHTML, /id="fe-on-schools" data-fe="on" data-key="schools" checked/);
  $("su-factors").fire("change", { target: { dataset: { fe: "on", key: "airport" }, checked: false } });
  await settle();
  assert.deepEqual(jh.payload("setup").off, ["airport"], "the refused one isn't sent again with the next");
});

test("updateSetup takes a function of the setup as stored", async () => {
  jh.set("setup", { ...jh.payload("setup"), off: ["pace"] }, later());
  const out = await store.updateSetup(cur => ({ off: [...cur.off, "startup"] }));
  assert.deepEqual(out.off, ["pace", "startup"]);
  assert.deepEqual(jh.payload("setup").off, ["pace", "startup"]);
  assert.deepEqual(store.getSetup().off, ["pace", "startup"]);
});

// ---------- a pack Job Hound no longer has ----------
test("a pack Job Hound no longer has is dropped when a change is saved, not sent", async () => {
  jh.set("setup", { v: 1, packs: ["retired-pack"] }, later());
  await store.refreshSetup();
  assert.deepEqual(store.getSetup().packs, ["retired-pack"]);
  await setup.openSetupPanel();
  await settle();
  $("su-factors").fire("change", { target: { dataset: { fe: "on", key: "airport" }, checked: false } });
  await settle();
  assert.equal($("su-err").textContent, "", "no refusal");
  assert.deepEqual(jh.payload("setup").off, ["airport"]);
  assert.deepEqual(jh.payload("setup").packs, []);
  const first = CATALOG.packs[0];
  assert.deepEqual(setup.togglePack(["retired-pack"], first.id, true, CATALOG.packs), [first.id], "ticking a pack drops one the catalogue lacks");
  assert.deepEqual(setup.togglePack(["retired-pack"], first.id, true, []), ["retired-pack", first.id], "with no catalogue nothing is dropped");
});

// ---------- ↑ Import's setup ----------
test("↑ Import's setup changes the choices, never where this computer's walk-through stands", async () => {
  jh.set("setup", { v: 1, done: false, skipped: true, step: "where" }, later());
  await store.refreshSetup();
  const note = await setup.importSetup({ jobs: [], setup: { v: 1, done: true, skipped: false, step: "done", off: ["pace"] } });
  assert.match(note, /came with it/);
  const s = jh.payload("setup");
  assert.deepEqual(s.off, ["pace"]);
  assert.equal(s.done, false);
  assert.equal(s.skipped, true);
  assert.equal(s.step, "where");
  assert.equal(await setup.importSetup({ jobs: [] }), "", "no setup in the file: nothing said");
  const refused = await setup.importSetup({ setup: { v: 1, custom: [{ ...GYM, label: "" }] } });
  assert.match(refused, /not imported: .*needs a name/);
  const ev = readFileSync(new URL("../web/js/events.js", import.meta.url), "utf8");
  assert.match(ev, /import \{[^}]*\bimportSetup\b[^}]*\} from "\.\/setup\.js"/, "the import modal uses it");
});

// ---------- glossary terms ----------
test("a term of the user's own is matched in the text, never inside its escaping", () => {
  store.applyRemoteSetup({ key: "setup", payload: { v: 1, glossary: [{ term: "amp", means: "Amplifier." }, { term: "lt", means: "Lieutenant." }, { term: "Q & A", means: "Questions." }] }, updated_at: later(9000) });
  assert.equal(gloss("AT&T jobs < 5 mi"), "AT&amp;T jobs &lt; 5 mi");
  assert.match(gloss("A Q & A round"), /data-tip="Questions\.">Q &amp; A<\/span>/);
  assert.match(gloss("amp up"), /data-tip="Amplifier\.">amp<\/span> up/);
  assert.equal(gloss('<b>"x"</b>'), "&lt;b&gt;&quot;x&quot;&lt;/b&gt;");
});

// ---------- websites ----------
test("a website is kept without www., as Job Hound keeps it", () => {
  const c = site => setup.checkFactorForm({ kind: "place", key: "gym", label: "Climbing gym", look_for: "the nearest indoor climbing gym", reach: "near", site }, { limits: CATALOG.limits });
  assert.equal(c("https://www.Climb.example.org/find").factor.site, "climb.example.org");
  assert.equal(c("www.climb.example.org").factor.site, "climb.example.org");
  assert.equal(store.readSetup({ custom: [{ ...GYM, site: "www.climb.example.org" }] }).custom[0].site, "climb.example.org");
});

// ---------- factor keys ----------
test("a factor of your own can't take a key the sort menu uses for itself", () => {
  for (const k of ["location", "salary", "status", "company", "role", "deadline", "match", "added"]) {
    assert.equal(store.validCustomKey(k), false, k);
    assert.equal(setup.validKey(k), false, k);
    assert.ok(CATALOG.limits.reservedKeys.includes(k), `the catalogue says ${k} is taken`);
  }
  assert.equal(setup.keyFromName("Location"), "location_2");
  assert.equal(setup.keyFromName("Status", [], CATALOG.limits), "status_2");
  assert.deepEqual(store.readSetup({ custom: [{ key: "status", kind: "manual", scope: "role", label: "Status" }] }).custom, []);
});

// ---------- Add it ----------
test("Add it is offered only for a key a factor of your own can have", async () => {
  st.state.jobs = [st.normalizeJob({ id: "u1", company: "Acme", role: "Analyst", scores: { status: 6, gym: 7 } })];
  try {
    await setup.openSetupPanel();
    await settle();
    const notice = $("su-unknown").innerHTML;
    assert.match(notice, /data-su="adopt" data-key="gym"/);
    assert.doesNotMatch(notice, /data-su="adopt" data-key="status"/);
    assert.match(notice, /<code>status<\/code> <span class="hint">[^<]*can't be the key of a factor of your own/);
  } finally { st.state.jobs = []; }
});

// ---------- a setup file too big to read ----------
test("a file too big to be a setup file is refused before it is read", async () => {
  let read = false;
  const res = await setup.loadSetupFile({ name: "huge.json", size: 64 * 1024 * 1024, text: async () => { read = true; return "{}"; } });
  assert.equal(res.ok, false);
  assert.match(res.error, /too big/);
  assert.equal(read, false);
  const ok = await setup.loadSetupFile({ name: "mine.json", size: 120, text: async () => JSON.stringify({ v: 1, off: ["pace"] }) });
  assert.equal(ok.ok, true);
});

// ---------- the dim text colour ----------
test("dim, link, warning and error text reads at 4.5:1 or better on every background", () => {
  const css = readFileSync(new URL("../web/css/app.css", import.meta.url), "utf8");
  const v = name => (new RegExp(`--${name}:(#[0-9a-f]{6})`, "i").exec(css) || [])[1];
  const lum = hex => {
    const c = hex.slice(1).match(/../g).map(h => parseInt(h, 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const bg of ["bg", "surface", "raised", "hover"]) {
    for (const text of ["text-2", "accent", "warn", "danger"]) assert.ok(ratio(v(text), v(bg)) >= 4.5, `--${text} on --${bg}: ${ratio(v(text), v(bg)).toFixed(2)}`);
  }
  assert.ok(lum(v("text-2")) < lum(v("text")), "still dimmer than --text");
  assert.ok(ratio(v("accent-ink"), v("accent")) >= 4.5, "the words on a filled button");
  assert.match(css, /--fs-s:13px/, "the smallest text is 13px");
});

// ---------- the AI list in the walk-through ----------
test("in plain words the AI list says connect, and keeps commands behind Show the command", () => {
  const html = providers.providerListHTML({
    loaded: true, plain: true,
    providers: [
      { id: "alpha", displayName: "Alpha", status: "auth_required", enabled: true, loginHint: "Run `alpha login` and sign in.", models: [] },
      { id: "beta", displayName: "Beta", status: "ready", enabled: true, models: [{ id: "b1" }] },
      { id: "gamma", displayName: "Gamma", status: "not_installed", enabled: true, installHint: "Install it with `npm i -g gamma`.", models: [] }
    ]
  });
  const outside = html.replace(/<details[\s\S]*?<\/details>/g, "");
  assert.doesNotMatch(outside, /sign[\s-]?in|signed in|<code>/i, "no sign-in words or commands outside the toggle");
  assert.match(outside, /connect/i);
  assert.match(html, /<summary>Show the command<\/summary>[\s\S]*<code>alpha login<\/code>/);
  assert.match(html, /<code>npm i -g gamma<\/code>/);
  // Agent keeps its own words.
  assert.match(providers.providerListHTML({ loaded: true, providers: [{ id: "alpha", displayName: "Alpha", status: "auth_required", enabled: true, loginHint: "Run `alpha login`.", models: [] }] }), /sign-in needed/);
});

// ---------- the research record ----------
test("a role keeps the research record Job Hound writes on it (locResearch), and only its valid parts", () => {
  const rec = { mark: "0123456789ab", month: "2027-01", tried: "2027-01-17" };
  assert.deepEqual(st.normalizeJob({ locResearch: rec }).locResearch, rec);
  assert.deepEqual(st.normalizeJob({ locResearch: { tried: "2027-01-17", mark: "nope", month: 7 } }).locResearch, { tried: "2027-01-17" });
  assert.equal(st.normalizeJob({}).locResearch, undefined, "a role with none has none");
  assert.equal(st.normalizeJob({ locResearch: { mark: "x" } }).locResearch, undefined);
});
