// "AI providers & models" (js/providers.js): the plain functions that turn the
// server's JSON into HTML and request bodies, the model that talks to the
// server through api.js (with a stubbed fetch), and wire() on a tiny fake DOM.
// Run: node --test "apps/web-test/panels-*.test.mjs"
import test from "node:test";
import assert from "node:assert/strict";

import {
  STAGES, statusOf, richText, usable, providerRowHTML, providerListHTML, choiceOptions, nextSelection,
  modelsBody, providerBody, slotHTML, modelsAreaHTML, normModels, autoPick, createProvidersModel,
  providersSection, wireProviders
} from "../web/js/providers.js";
import * as providersModule from "../web/js/providers.js";
import { serverHealth } from "../web/js/api.js";

// ---------- fixtures (made-up programs; nothing here is a real provider) ----------

const ALPHA = {
  id: "alpha", displayName: "Alpha Agent", protocol: "acp", installed: true, binaryPath: "C:\\Tools\\alpha.exe",
  installHint: "npm install -g alpha-cli", loginHint: "Run `alpha` in a terminal once and sign in.",
  enabled: true, status: "ready", authenticated: true, error: "", probed: true, timedOut: false,
  models: [
    { id: "a-big", provider: "alpha", displayName: "Alpha Big", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
    { id: "a-small", provider: "alpha", displayName: "Alpha Small", efforts: [], defaultEffort: "", isDefault: false }
  ]
};
const BETA = {
  id: "beta", displayName: "Beta Coder", protocol: "app-server", installed: true, binaryPath: "",
  installHint: "", loginHint: "", enabled: true, status: "ready", authenticated: true, error: "",
  models: [{ id: "b-one", provider: "beta", displayName: "Beta One", efforts: ["low", "high"], defaultEffort: "high", isDefault: false }]
};
const GAMMA = {
  id: "gamma", displayName: "Gamma CLI", installed: false, binaryPath: "", enabled: true, status: "not_installed",
  installHint: "npm install -g gamma-cli", loginHint: "Run `gamma` once.", error: "", models: []
};
const providers = () => structuredClone([ALPHA, BETA, GAMMA]);
const stateWith = (extra = {}) => ({ loaded: true, providers: providers(), config: {}, models: normModels(null), slotMsg: {}, rowMsg: {}, ...extra });

// ---------- a stubbed fetch for api.js ----------

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, blob: async () => null });
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    const method = init.method || "GET";
    calls.push({ method, path, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const r = routes[`${method} ${path}`];
    if (!r) return json(404, { ok: false, error: "There is nothing here." });
    const [status, body] = typeof r === "function" ? r(init) : r;
    return json(status, body);
  };
  return calls;
}
const catalogRoute = (list = providers(), config = {}) => [200, { ok: true, providers: list, models: [], fetchedAt: "2026-12-09T10:00:00.000Z", config }];
const modelsRoute = models => [200, { ok: true, models: normModels(models) }];

// ---------- a tiny fake DOM, enough for wire() ----------

function fakeRoot() {
  const els = new Map();
  const root = { isConnected: true };
  const make = sel => ({
    sel, innerHTML: "", textContent: "", className: "", disabled: false, listeners: {},
    get isConnected() { return root.isConnected; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    querySelector: q => get(q)
  });
  const get = q => { if (!els.has(q)) els.set(q, make(q)); return els.get(q); };
  root.querySelector = get;
  return root;
}
const fire = (el, type, target) => { for (const fn of el.listeners[type] || []) fn({ target }); };
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
function fakeBus() {
  const fns = new Map();
  return {
    fns,
    addEventListener(type, fn) { (fns.get(type) || fns.set(type, new Set()).get(type)).add(fn); },
    removeEventListener(type, fn) { fns.get(type)?.delete(fn); },
    fire(type) { for (const fn of [...(fns.get(type) || [])]) fn({ type }); },
    count(type) { return fns.get(type)?.size || 0; }
  };
}
const selectedValue = (html, id) => {
  const m = new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html);
  if (!m) return undefined;
  const opt = /<option value="([^"]*)" selected>/.exec(m[1]);
  return opt ? opt[1] : null;
};

// ---------- status in plain words ----------

test("every provider status reads as plain words", () => {
  const cases = [
    [{ status: "ready", models: [{ id: "x" }, { id: "y" }] }, "Ready", "good", /2 models/],
    [{ status: "not_installed", installHint: "npm install -g gamma-cli" }, "Not installed", "", /npm install -g gamma-cli/],
    [{ status: "auth_required", loginHint: "Run `alpha` and sign in." }, "Installed, sign-in needed", "warn", /Run `alpha` and sign in\./],
    [{ status: "disabled", enabled: false }, "Switched off", "", /won't use it/],
    [{ status: "ready", enabled: false, models: [{ id: "x" }] }, "Switched off", "", /won't use it/],
    [{ status: "no_models" }, "Signed in, no models listed", "warn", /Choose for me/],
    [{ status: "installed" }, "Installed, not checked yet", "", /Check again/],
    [{ status: "error", error: "Alpha did not answer within 10 s." }, "Couldn't check", "bad", /did not answer within 10 s/],
    [{ status: "error", timedOut: true, error: "Alpha did not answer within 10 s." }, "Couldn't check yet", "warn", /looks again by itself/],
    [{ status: "something-new" }, "Couldn't check", "bad", /Check again/]
  ];
  for (const [p, label, kind, detail] of cases) {
    const s = statusOf({ enabled: true, ...p });
    assert.equal(s.label, label, `${p.status} label`);
    assert.equal(s.kind, kind, `${p.status} kind`);
    assert.match(s.detail, detail, `${p.status} detail`);
    assert.doesNotMatch(s.label + s.detail, /not_installed|auth_required|no_models|bridge|server|Supabase|API/);
  }
});

test("a program that is too old says it needs an update, not that it is missing", () => {
  const s = statusOf({
    enabled: true, status: "not_installed", needsUpdate: true, binaryVersion: "2.1.200",
    error: "This Claude Code is version 2.1.200; Job Hound needs 2.1.248 or newer.",
    installHint: "Update Claude Code: run `claude update` in PowerShell, then check again."
  });
  assert.equal(s.label, "Installed, needs an update");
  assert.equal(s.kind, "warn");
  assert.match(s.detail, /2\.1\.200/);
  assert.match(s.detail, /`claude update`/);
  // Without the flag, "not installed" reads as before.
  assert.equal(statusOf({ enabled: true, status: "not_installed" }).label, "Not installed");
});

test("an error that already carries the hint says it once", () => {
  const s = statusOf({ status: "auth_required", error: "Alpha isn't signed in. Run `alpha` and sign in.", loginHint: "Run `alpha` and sign in." });
  assert.equal(s.detail, "Alpha isn't signed in. Run `alpha` and sign in.");
  const n = statusOf({ status: "not_installed", error: "Custom path not found: D:\\x", installHint: "npm install -g alpha-cli" });
  assert.equal(n.detail, "Custom path not found: D:\\x npm install -g alpha-cli");
});

test("hints show their commands as code and nothing else as markup", () => {
  assert.equal(richText("Run `alpha login` <now>"), "Run <code>alpha login</code> &lt;now&gt;");
  assert.equal(richText("`<img src=x onerror=alert(1)>`"), "<code>&lt;img src=x onerror=alert(1)&gt;</code>");
});

// ---------- provider rows ----------

test("a provider row: name escaped, status, switch, and the program location only on the computer", () => {
  const evil = { ...ALPHA, displayName: "<img src=x onerror=alert(1)>" };
  const html = providerRowHTML(evil, { onComputer: true, config: { alpha: { enabled: true, binaryPath: "D:\\Apps\\alpha.exe" } } });
  assert.ok(!html.includes("<img"), "the name is escaped");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<span class="pvstatus good">Ready<\/span>/);
  assert.match(html, /data-pv="toggle" data-id="alpha"[^>]* checked>/);
  assert.match(html, /Program location/);
  assert.match(html, /value="D:\\Apps\\alpha\.exe"/);
  assert.match(html, /placeholder="Found by itself: C:\\Tools\\alpha\.exe"/);

  const phone = providerRowHTML(ALPHA, { onComputer: false });
  assert.doesNotMatch(phone, /Program location|data-pv="path"/);

  const off = providerRowHTML({ ...ALPHA, enabled: false, status: "disabled" }, {});
  assert.doesNotMatch(off, /data-pv="toggle"[^>]* checked/);
  assert.match(off, /Switched off/);

  const missing = providerRowHTML(GAMMA, {});
  assert.match(missing, /Not installed/);
  assert.match(missing, /npm install -g gamma-cli/);
});

test("a program that is not on the computer shows its switch off and disabled, although the stored flag says on", () => {
  // The server reports enabled: true for every program it knows, installed or not.
  const toggle = html => (/<input type="checkbox" data-pv="toggle"[^>]*>/.exec(html) || [""])[0];
  const missing = toggle(providerRowHTML(GAMMA, {}));
  assert.ok(missing, "the row still has its switch");
  assert.doesNotMatch(missing, /\schecked/, "off");
  assert.match(missing, /\sdisabled/, "and cannot be switched");
  assert.match(providerRowHTML(GAMMA, {}), /title="Install it first"/);

  // Found but too old to use: the same, until it is updated.
  const old = toggle(providerRowHTML({ ...GAMMA, installed: true, needsUpdate: true }, {}));
  assert.doesNotMatch(old, /\schecked/);
  assert.match(old, /\sdisabled/);
  assert.match(providerRowHTML({ ...GAMMA, installed: true, needsUpdate: true }, {}), /title="Update it first"/);

  // Installed programs keep a working switch, on or off as stored.
  assert.doesNotMatch(toggle(providerRowHTML(ALPHA, {})), /\sdisabled/);
  assert.match(toggle(providerRowHTML(ALPHA, {})), /\schecked/);
  const off = toggle(providerRowHTML({ ...ALPHA, enabled: false, status: "disabled" }, {}));
  assert.doesNotMatch(off, /\sdisabled|\schecked/);
  // Switched off before it was installed (the old trap): the switch still
  // works, so it can be switched back on.
  const trapped = toggle(providerRowHTML({ ...GAMMA, enabled: false }, {}));
  assert.doesNotMatch(trapped, /\sdisabled|\schecked/);
});

test("the program location says where a program found by itself came from, when the provider says", () => {
  const own = providerRowHTML({ ...ALPHA, binarySource: "path" }, { onComputer: true });
  assert.match(own, /placeholder="Found by itself \(your own install\): C:\\Tools\\alpha\.exe"/);
  const bundled = providerRowHTML({ ...ALPHA, binarySource: "bundled" }, { onComputer: true });
  assert.match(bundled, /placeholder="Found by itself \(the copy that came with Job Hound\): C:\\Tools\\alpha\.exe"/);
  // A custom path, no source, or an unknown word: the plain wording.
  for (const binarySource of ["custom", undefined, "<b>x</b>"]) {
    const html = providerRowHTML({ ...ALPHA, binarySource }, { onComputer: true });
    assert.match(html, /placeholder="Found by itself: C:\\Tools\\alpha\.exe"/, String(binarySource));
  }
});

test("the provider list shows why it couldn't load", () => {
  const html = providerListHTML({ loaded: false, loadError: "Can't reach Job Hound. Check that it is running on your computer." });
  assert.match(html, /Couldn't check the AI programs/);
  assert.match(html, /Can&#39;t reach Job Hound\. Check that it is running on your computer\./);
});

// ---------- model choices ----------

test("only programs that are on and ready are offered", () => {
  assert.equal(usable(ALPHA), true);
  assert.equal(usable(GAMMA), false);
  assert.equal(usable({ ...ALPHA, enabled: false }), false);
  assert.equal(usable({ ...ALPHA, status: "auth_required" }), false, "signed out, even if it lists models");
  const o = choiceOptions(null, providers());
  assert.deepEqual(o.providers.map(x => x.value), ["", "alpha", "beta"]);
  assert.equal(o.providers[0].label, "Choose for me");
  assert.equal(o.providers[0].selected, true);
  assert.equal(o.models, null);
});

test("a model with no effort levels has no effort control", () => {
  const sel = { provider: "alpha", model: "a-small", effort: "" };
  const o = choiceOptions(sel, providers());
  assert.equal(o.efforts, null);
  const html = slotHTML("primary", stateWith({ models: normModels({ primary: sel }) }));
  assert.equal(selectedValue(html, "pv-primary-model"), "a-small");
  assert.doesNotMatch(html, /pv-primary-effort/);

  const big = slotHTML("primary", stateWith({ models: normModels({ primary: { provider: "alpha", model: "a-big", effort: "high" } }) }));
  assert.equal(selectedValue(big, "pv-primary-effort"), "high");
  assert.match(big, />medium \(usual\)</);
  assert.doesNotMatch(big, /<option value="">Not set/, "only the efforts the model offers");
});

test("a saved model that is no longer offered stays selected, marked, and is not changed", () => {
  const sel = { provider: "alpha", model: "a-retired", effort: "high" };
  const o = choiceOptions(sel, providers());
  assert.equal(o.gone, "model");
  const gone = o.models.find(m => m.value === "a-retired");
  assert.equal(gone.label, "a-retired (no longer available)");
  assert.equal(gone.selected, true);
  assert.equal(o.models.filter(m => m.selected).length, 1);
  const html = slotHTML("primary", stateWith({ models: normModels({ primary: sel }) }));
  assert.equal(selectedValue(html, "pv-primary-provider"), "alpha");
  assert.equal(selectedValue(html, "pv-primary-model"), "a-retired");
  assert.match(html, /no longer available/);
  assert.match(html, /Alpha Agent no longer offers the model “a-retired”/);
});

test("a saved program that is switched off, and an effort that is gone, are marked too", () => {
  const list = providers();
  list[0] = { ...list[0], enabled: false, status: "disabled" };
  const o = choiceOptions({ provider: "alpha", model: "a-big", effort: "high" }, list);
  assert.equal(o.gone, "provider");
  assert.deepEqual(o.providers.at(-1), { value: "alpha", label: "Alpha Agent (no longer available)", selected: true });
  assert.equal(o.models[0].label, "Alpha Big");
  assert.equal(o.efforts[0].value, "high");

  const e = choiceOptions({ provider: "alpha", model: "a-big", effort: "extreme" }, providers());
  assert.equal(e.gone, "effort");
  assert.deepEqual(e.efforts.at(-1), { value: "extreme", label: "extreme (no longer available)", selected: true });

  const unknown = choiceOptions({ provider: "zeta", model: "z1", effort: "" }, providers());
  assert.equal(unknown.gone, "provider");
  assert.equal(unknown.providers.at(-1).label, "zeta (no longer available)");
});

test("changing one control: the program picks its usual model and effort; the model keeps an effort it has", () => {
  const list = providers();
  assert.deepEqual(nextSelection(null, "provider", "alpha", list), { provider: "alpha", model: "a-big", effort: "medium" });
  assert.deepEqual(nextSelection(null, "provider", "beta", list), { provider: "beta", model: "b-one", effort: "high" });
  assert.equal(nextSelection({ provider: "alpha", model: "a-big", effort: "low" }, "provider", "", list), null, "Choose for me / Same as above");
  const cur = { provider: "alpha", model: "a-big", effort: "low" };
  assert.deepEqual(nextSelection(cur, "model", "a-small", list), { provider: "alpha", model: "a-small", effort: "" });
  assert.deepEqual(nextSelection({ provider: "alpha", model: "a-small", effort: "" }, "model", "a-big", list), { provider: "alpha", model: "a-big", effort: "medium" });
  assert.deepEqual(nextSelection(cur, "effort", "high", list), { provider: "alpha", model: "a-big", effort: "high" });
  // Picking the "(no longer available)" entry again changes nothing.
  const gone = { provider: "alpha", model: "a-retired", effort: "" };
  assert.deepEqual(nextSelection(gone, "model", "a-retired", list), gone);
  assert.deepEqual(nextSelection({ provider: "zeta", model: "z", effort: "" }, "provider", "zeta", list), { provider: "zeta", model: "z", effort: "" });
});

test("the per-step choices: collapsed, “Same as above”, and open when one is set", () => {
  assert.deepEqual(STAGES.map(s => s.id), ["discover", "score", "tailor", "apply"]);
  assert.deepEqual(STAGES.map(s => s.label), ["Finding roles", "Scoring", "Tailoring", "Applying"]);
  const plain = modelsAreaHTML(stateWith());
  assert.match(plain, /<details class="agadv pvsteps" id="pv-steps">/);
  assert.match(plain, /Use a different model for one step/);
  for (const s of STAGES) {
    assert.match(plain, new RegExp(`id="pv-slot-${s.id}"`));
    assert.equal(selectedValue(plain, `pv-${s.id}-provider`), "", `${s.id} is “Same as above”`);
  }
  assert.match(plain, /<option value="" selected>Same as above<\/option>/);
  assert.match(plain, /<option value="" selected>Choose for me<\/option>/);
  assert.match(plain, /Right now that is <b>Alpha Agent<\/b> · Alpha Big/);

  const set = modelsAreaHTML(stateWith({ models: normModels({ stages: { tailor: { provider: "beta", model: "b-one", effort: "high" } } }) }));
  assert.match(set, /id="pv-steps" open>/);
  assert.equal(selectedValue(set, "pv-tailor-provider"), "beta");
  assert.equal(selectedValue(set, "pv-tailor-effort"), "high");
  assert.equal(selectedValue(set, "pv-score-provider"), "");
});

test("with nothing ready, “Choose for me” says so", () => {
  assert.equal(autoPick([GAMMA]), null);
  const html = slotHTML("primary", stateWith({ providers: [GAMMA] }));
  assert.match(html, /No AI program is ready yet/);
});

test("the request bodies", () => {
  const sel = { provider: "alpha", model: "a-big", effort: "high" };
  assert.deepEqual(modelsBody("primary", sel), { primary: { provider: "alpha", model: "a-big", effort: "high" } });
  assert.deepEqual(modelsBody("primary", null), { primary: null });
  assert.deepEqual(modelsBody("tailor", sel), { stages: { tailor: { provider: "alpha", model: "a-big", effort: "high" } } });
  assert.deepEqual(modelsBody("score", null), { stages: { score: null } });
  assert.deepEqual(providerBody({ enabled: false }), { enabled: false });
  assert.deepEqual(providerBody({ binaryPath: "  C:\\Tools\\alpha.exe " }), { binaryPath: "C:\\Tools\\alpha.exe" });
  assert.deepEqual(providerBody({ binaryPath: "" }), { binaryPath: "" });
});

// ---------- the model, through api.js and a stubbed fetch ----------

test("loading reads the catalog and the saved choices; Check again asks for a fresh look", async () => {
  const calls = stubFetch({
    "GET /api/providers": catalogRoute(),
    "GET /api/providers?refresh=1": catalogRoute(),
    "GET /api/models": modelsRoute({ primary: { provider: "alpha", model: "a-big", effort: "low" } })
  });
  const m = createProvidersModel({ isComputer: async () => true });
  assert.equal(await m.load(), true);
  assert.equal(m.state.loaded, true);
  assert.equal(m.state.onComputer, true);
  assert.equal(m.state.providers.length, 3);
  assert.deepEqual(m.state.models.primary, { provider: "alpha", model: "a-big", effort: "low" });
  await m.load({ refresh: true });
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`), ["GET /api/providers", "GET /api/models", "GET /api/providers?refresh=1", "GET /api/models"]);
});

test("saving a choice sends exactly { primary } or { stages }, and adopts what the server saved", async () => {
  const saved = { primary: { provider: "beta", model: "b-one", effort: "high" } };
  const calls = stubFetch({
    "PUT /api/models": init => [200, { ok: true, models: normModels({ ...saved, ...JSON.parse(init.body) }) }]
  });
  const m = createProvidersModel({ isComputer: async () => true });
  m.state.providers = providers();
  assert.equal(await m.saveSlot("primary", { provider: "beta", model: "b-one", effort: "high" }), true);
  assert.equal(await m.saveSlot("tailor", { provider: "alpha", model: "a-big", effort: "medium" }), true);
  assert.equal(await m.saveSlot("tailor", null), true);
  assert.equal(await m.saveSlot("primary", null), true);
  assert.deepEqual(calls, [
    { method: "PUT", path: "/api/models", body: { primary: { provider: "beta", model: "b-one", effort: "high" } } },
    { method: "PUT", path: "/api/models", body: { stages: { tailor: { provider: "alpha", model: "a-big", effort: "medium" } } } },
    { method: "PUT", path: "/api/models", body: { stages: { tailor: null } } },
    { method: "PUT", path: "/api/models", body: { primary: null } }
  ]);
  assert.equal(m.state.slotMsg.primary.text, "Saved");
});

test("a refusal is shown next to the control, and the control shows the saved value again", async () => {
  const sentence = "Alpha Agent does not list a model called \"a-big\" right now, so it cannot be chosen for everyday use. Refresh the list and pick again.";
  stubFetch({ "PUT /api/models": [400, { ok: false, error: sentence }] });
  const m = createProvidersModel({ isComputer: async () => true });
  m.state.providers = providers();
  m.state.models = normModels({ primary: { provider: "beta", model: "b-one", effort: "low" } });
  assert.equal(await m.saveSlot("primary", { provider: "alpha", model: "a-big", effort: "medium" }), false);
  assert.deepEqual(m.state.models.primary, { provider: "beta", model: "b-one", effort: "low" }, "nothing changed");
  const html = slotHTML("primary", m.state);
  assert.equal(selectedValue(html, "pv-primary-provider"), "beta");
  assert.equal(selectedValue(html, "pv-primary-effort"), "low");
  assert.match(html, /<span class="pvmsg bad" id="pv-primary-msg" role="status">Alpha Agent does not list a model called &quot;a-big&quot; right now/);
});

test("switching a program off or on sends { enabled }; a refusal leaves the switch as saved", async () => {
  const calls = stubFetch({
    "PUT /api/providers/alpha": [200, { ok: true, id: "alpha", config: { alpha: { enabled: false } } }],
    "PUT /api/providers/beta": [404, { ok: false, error: "There is no provider called \"beta\" on this computer." }],
    "PUT /api/providers/a%2Fb%20c": [200, { ok: true, id: "a/b c", config: {} }]
  });
  const m = createProvidersModel({ isComputer: async () => false });
  m.state.loaded = true;
  m.state.providers = providers();
  assert.equal(await m.setEnabled("alpha", false), true);
  assert.equal(m.state.providers[0].enabled, false);
  assert.equal(statusOf(m.state.providers[0]).label, "Switched off");
  assert.deepEqual(m.state.config, { alpha: { enabled: false } });

  assert.equal(await m.setEnabled("beta", false), false);
  assert.equal(m.state.providers[1].enabled, true);
  const row = providerListHTML(m.state);
  assert.match(row, /data-pv="toggle" data-id="beta"[^>]* checked>/, "the switch is back on");
  assert.match(row, /There is no provider called &quot;beta&quot; on this computer\./);

  await m.setEnabled("a/b c", true);
  assert.deepEqual(calls.map(c => [c.method, c.path, c.body]), [
    ["PUT", "/api/providers/alpha", { enabled: false }],
    ["PUT", "/api/providers/beta", { enabled: false }],
    ["PUT", "/api/providers/a%2Fb%20c", { enabled: true }]
  ]);
});

test("the program location sends { binaryPath }; a refusal puts the saved location back", async () => {
  const calls = stubFetch({
    "PUT /api/providers/alpha": init => JSON.parse(init.body).binaryPath === "bad"
      ? [400, { ok: false, error: "That program path is not valid." }]
      : [200, { ok: true, id: "alpha", config: { alpha: { binaryPath: JSON.parse(init.body).binaryPath } } }]
  });
  const m = createProvidersModel({ isComputer: async () => true });
  m.state.loaded = true;
  m.state.onComputer = true;
  m.state.providers = providers();
  assert.equal(await m.savePath("alpha", "D:\\Apps\\alpha.exe"), true);
  assert.deepEqual(m.state.config, { alpha: { binaryPath: "D:\\Apps\\alpha.exe" } });
  m.state.pathDraft.alpha = "bad";
  assert.equal(await m.savePath("alpha", "bad"), false);
  const html = providerListHTML(m.state);
  assert.match(html, /value="D:\\Apps\\alpha\.exe"/);
  assert.match(html, /That program path is not valid\./);
  assert.deepEqual(calls.map(c => c.body), [{ binaryPath: "D:\\Apps\\alpha.exe" }, { binaryPath: "bad" }]);
});

test("on the computer the program location is offered; on a phone it is not (api.js onThisComputer)", async () => {
  stubFetch({
    "GET /api/health": [200, { ok: true, version: "x", capabilities: [], trusted: true }],
    "GET /api/providers": catalogRoute(),
    "GET /api/models": modelsRoute(null)
  });
  await serverHealth(true);
  const pc = createProvidersModel();
  await pc.load();
  assert.equal(pc.state.onComputer, true);
  assert.match(providerListHTML(pc.state), /Program location/);

  stubFetch({
    "GET /api/health": [200, { ok: true, version: "x", capabilities: [] }],
    "GET /api/providers": catalogRoute(),
    "GET /api/models": modelsRoute(null)
  });
  await serverHealth(true);
  const phone = createProvidersModel();
  await phone.load();
  assert.equal(phone.state.onComputer, false);
  assert.doesNotMatch(providerListHTML(phone.state), /Program location/);
});

// ---------- the section and wire() ----------

test("the section's HTML: its own ids, the heading and what it is for", () => {
  const { html, wire } = providersSection();
  assert.equal(typeof wire, "function");
  assert.match(html, /id="pv-section"/);
  assert.match(html, /<h3>AI providers &amp; models<\/h3>/);
  assert.match(html, /Job Hound does its work with an AI program on your computer, on the plan you already pay for\. One is enough\. With more than one, pick below which does the work\./);
  for (const id of html.match(/id="[^"]+"/g)) assert.match(id, /^id="pv-/);
  assert.doesNotMatch(html, /bridge|Supabase|server|API/i);
});

test("wire(): loads, saves a change, shows a refusal next to it, and goes quiet once the panel is gone", async () => {
  const root = fakeRoot();
  const events = fakeBus();
  let modelsSaved = normModels({ primary: { provider: "alpha", model: "a-big", effort: "medium" } });
  const calls = [];
  const request = async (path, init = {}) => {
    calls.push(`${init.method || "GET"} ${path}${init.body ? " " + JSON.stringify(init.body) : ""}`);
    if (path.startsWith("/api/providers") && !init.method) return { providers: providers(), config: {} };
    if (path === "/api/models" && !init.method) return { models: modelsSaved };
    if (path === "/api/models" && init.method === "PUT") {
      if (init.body.primary?.provider === "beta") {
        const { ApiError } = await import("../web/js/api.js");
        throw new ApiError("Beta Coder is turned off, so it cannot be chosen for everyday use. Turn it on first.", { status: 400 });
      }
      modelsSaved = normModels({ ...modelsSaved, ...init.body });
      return { models: modelsSaved };
    }
    throw new Error(`unexpected ${path}`);
  };
  const model = wireProviders(root, { request, isComputer: async () => true, events, doc: null });
  await settle();
  const section = root.querySelector("#pv-section");
  assert.match(root.querySelector("#pv-providers").innerHTML, /Alpha Agent/);
  assert.match(root.querySelector("#pv-models").innerHTML, /Model for everything/);
  assert.equal(events.count("providers"), 1);

  // A refused choice: the sentence next to it, the saved value selected again.
  fire(section, "change", { dataset: { pv: "choice", slot: "primary", field: "provider" }, value: "beta" });
  await settle();
  const slot = root.querySelector("#pv-slot-primary").innerHTML;
  assert.match(slot, /Beta Coder is turned off, so it cannot be chosen for everyday use\. Turn it on first\./);
  assert.equal(selectedValue(slot, "pv-primary-provider"), "alpha");
  assert.equal(selectedValue(slot, "pv-primary-effort"), "medium");

  // An accepted one.
  fire(section, "change", { dataset: { pv: "choice", slot: "primary", field: "effort" }, value: "high" });
  await settle();
  assert.ok(calls.includes('PUT /api/models {"primary":{"provider":"alpha","model":"a-big","effort":"high"}}'), calls.join("\n"));
  assert.equal(selectedValue(root.querySelector("#pv-slot-primary").innerHTML, "pv-primary-effort"), "high");
  assert.match(root.querySelector("#pv-slot-primary").innerHTML, /Saved/);

  // "Same as above" for one step.
  fire(section, "change", { dataset: { pv: "choice", slot: "apply", field: "provider" }, value: "beta" });
  await settle();
  assert.ok(calls.includes('PUT /api/models {"stages":{"apply":{"provider":"beta","model":"b-one","effort":"high"}}}'), calls.join("\n"));
  fire(section, "change", { dataset: { pv: "choice", slot: "apply", field: "provider" }, value: "" });
  await settle();
  assert.ok(calls.includes('PUT /api/models {"stages":{"apply":null}}'), calls.join("\n"));

  // Another window changed something: the live feed says so, the section looks again.
  const before = calls.length;
  events.fire("providers");
  await settle();
  assert.ok(calls.slice(before).includes("GET /api/providers"));

  // The panel is closed: nothing more is asked or drawn, and the listener goes.
  root.isConnected = false;
  const after = calls.length;
  root.querySelector("#pv-providers").innerHTML = "GONE";
  events.fire("providers");
  await settle();
  assert.equal(calls.length, after);
  assert.equal(root.querySelector("#pv-providers").innerHTML, "GONE");
  assert.equal(events.count("providers"), 0);
  assert.ok(model.state.loaded);
});

test("wire(): Check again asks for a fresh look and says when it is done", async () => {
  const root = fakeRoot();
  const asked = [];
  const request = async path => { asked.push(path); return path.startsWith("/api/providers") ? { providers: providers(), config: {} } : { models: normModels(null) }; };
  wireProviders(root, { request, isComputer: async () => false, events: fakeBus(), doc: null });
  await settle();
  const button = { dataset: { pv: "refresh" }, disabled: false };
  fire(root.querySelector("#pv-section"), "click", button);
  await settle();
  assert.ok(asked.includes("/api/providers?refresh=1"));
  assert.equal(root.querySelector("#pv-check-status").textContent, "Checked just now");
  assert.equal(button.disabled, false);
});

test("wire(): a switch that is refused goes back and says why", async () => {
  const root = fakeRoot();
  const request = async (path, init = {}) => {
    if (init.method === "PUT") { const { ApiError } = await import("../web/js/api.js"); throw new ApiError("This can only be changed on the computer that runs Job Hound, not from another device.", { status: 403 }); }
    return path.startsWith("/api/providers") ? { providers: providers(), config: {} } : { models: normModels(null) };
  };
  wireProviders(root, { request, isComputer: async () => false, events: fakeBus(), doc: null });
  await settle();
  fire(root.querySelector("#pv-section"), "change", { dataset: { pv: "toggle", id: "alpha" }, checked: false });
  await settle();
  const html = root.querySelector("#pv-providers").innerHTML;
  assert.match(html, /data-pv="toggle" data-id="alpha"[^>]* checked>/);
  assert.match(html, /This can only be changed on the computer that runs Job Hound, not from another device\./);
});

test("wire() on a panel without the section does nothing", () => {
  assert.equal(wireProviders({ querySelector: () => null }), null);
  assert.equal(wireProviders(null), null);
});

// ---------- second pass: what the first version got wrong ----------

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test("wire() twice on the same panel wires it once: one change is one save", async () => {
  const root = fakeRoot();
  const events = fakeBus();
  const puts = [];
  const request = async (path, init = {}) => {
    if (init.method === "PUT") { puts.push(JSON.stringify(init.body)); return { models: normModels(init.body) }; }
    return path.startsWith("/api/providers") ? { providers: providers(), config: {} } : { models: normModels(null) };
  };
  const first = wireProviders(root, { request, isComputer: async () => true, events, doc: null });
  const second = wireProviders(root, { request, isComputer: async () => true, events, doc: null });
  await settle();
  assert.equal(second, first, "the second call hands back the section already wired");
  assert.equal(root.querySelector("#pv-section").listeners.change.length, 1);
  assert.equal(events.count("providers"), 1);
  fire(root.querySelector("#pv-section"), "change", { dataset: { pv: "choice", slot: "primary", field: "provider" }, value: "beta" });
  await settle();
  assert.equal(puts.length, 1);
});

test("while a choice is being saved the control already shows it; a refusal puts the saved one back", async () => {
  const root = fakeRoot();
  const gate = deferred();
  const request = async (path, init = {}) => {
    if (init.method === "PUT") { await gate.promise; const { ApiError } = await import("../web/js/api.js"); throw new ApiError("Beta Coder is turned off, so it cannot be chosen for everyday use. Turn it on first.", { status: 400 }); }
    return path.startsWith("/api/providers") ? { providers: providers(), config: {} } : { models: normModels({ primary: { provider: "alpha", model: "a-big", effort: "medium" } }) };
  };
  wireProviders(root, { request, isComputer: async () => true, events: fakeBus(), doc: null });
  await settle();
  fire(root.querySelector("#pv-section"), "change", { dataset: { pv: "choice", slot: "primary", field: "provider" }, value: "beta" });
  await settle();
  const during = root.querySelector("#pv-slot-primary").innerHTML;
  assert.equal(selectedValue(during, "pv-primary-provider"), "beta", "it does not jump back while saving");
  assert.match(during, /Saving…/);
  gate.resolve();
  await settle();
  const after = root.querySelector("#pv-slot-primary").innerHTML;
  assert.equal(selectedValue(after, "pv-primary-provider"), "alpha");
  assert.match(after, /Beta Coder is turned off/);
});

test("a switch being saved stays where it was put; refused, it goes back", async () => {
  const root = fakeRoot();
  const gate = deferred();
  const request = async (path, init = {}) => {
    if (init.method === "PUT") { await gate.promise; const { ApiError } = await import("../web/js/api.js"); throw new ApiError("Not now.", { status: 400 }); }
    return path.startsWith("/api/providers") ? { providers: providers(), config: {} } : { models: normModels(null) };
  };
  wireProviders(root, { request, isComputer: async () => true, events: fakeBus(), doc: null });
  await settle();
  fire(root.querySelector("#pv-section"), "change", { dataset: { pv: "toggle", id: "alpha" }, checked: false });
  await settle();
  assert.doesNotMatch(root.querySelector("#pv-providers").innerHTML, /data-pv="toggle" data-id="alpha"[^>]* checked>/);
  gate.resolve();
  await settle();
  assert.match(root.querySelector("#pv-providers").innerHTML, /data-pv="toggle" data-id="alpha"[^>]* checked>/);
});

test("a choice picked from a list that went out of date is not saved, says so, and the list is read again", async () => {
  const root = fakeRoot();
  let list = providers();
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (init.method === "PUT") return { models: normModels(init.body) };
    return path.startsWith("/api/providers") ? { providers: list, config: {} } : { models: normModels(null) };
  };
  const model = wireProviders(root, { request, isComputer: async () => true, events: fakeBus(), doc: null });
  await settle();
  // Beta was signed out in another window; this page still offered it.
  model.state.providers = model.state.providers.map(p => (p.id === "beta" ? { ...p, status: "auth_required" } : p));
  list = model.state.providers;
  const before = asked.length;
  fire(root.querySelector("#pv-section"), "change", { dataset: { pv: "choice", slot: "primary", field: "provider" }, value: "beta" });
  await settle();
  assert.ok(!asked.some(a => a.startsWith("PUT")), "nothing is saved");
  assert.match(root.querySelector("#pv-slot-primary").innerHTML, /isn&#39;t offered any more, so nothing was changed/);
  assert.equal(selectedValue(root.querySelector("#pv-slot-primary").innerHTML, "pv-primary-provider"), "");
  assert.ok(asked.slice(before).includes("GET /api/providers"), "the lists are brought up to date");
});

test("after the server refuses a choice, the lists are read again so they match what it checked", async () => {
  const root = fakeRoot();
  const asked = [];
  const request = async (path, init = {}) => {
    asked.push(`${init.method || "GET"} ${path}`);
    if (init.method === "PUT") { const { ApiError } = await import("../web/js/api.js"); throw new ApiError("Alpha Agent does not list a model called \"a-small\" right now.", { status: 400 }); }
    return path.startsWith("/api/providers") ? { providers: providers(), config: {} } : { models: normModels({ primary: { provider: "alpha", model: "a-big", effort: "medium" } }) };
  };
  wireProviders(root, { request, isComputer: async () => true, events: fakeBus(), doc: null });
  await settle();
  const before = asked.length;
  fire(root.querySelector("#pv-section"), "change", { dataset: { pv: "choice", slot: "primary", field: "model" }, value: "a-small" });
  await settle();
  assert.deepEqual(asked.slice(before), ["PUT /api/models", "GET /api/providers", "GET /api/models"]);
  assert.match(root.querySelector("#pv-slot-primary").innerHTML, /does not list a model called &quot;a-small&quot;/, "the sentence stays after the re-read");
});

test("a program still being checked in the background is looked at again, a few times at most, and not after the panel closes", async () => {
  const root = fakeRoot();
  const slow = { ...BETA, status: "error", models: [], timedOut: true, error: "Beta Coder did not answer within 10 s. It may be starting slowly or hung; it is still being checked in the background." };
  let list = [ALPHA, slow];
  const asked = [];
  const later = [];
  const request = async path => {
    asked.push(path);
    return path.startsWith("/api/providers") ? { providers: structuredClone(list), config: {} } : { models: normModels(null) };
  };
  wireProviders(root, { request, isComputer: async () => true, events: fakeBus(), doc: null, later: (fn, ms) => { later.push({ fn, ms }); return later.length; } });
  await settle();
  assert.match(root.querySelector("#pv-providers").innerHTML, /still being checked in the background/);
  assert.equal(later.length, 1, "one look again is planned");
  assert.ok(later[0].ms >= 5000);
  // Still slow: planned again, but only a few times in all.
  for (let i = 0; i < 10; i++) { const t = later[later.length - 1]; if (t.done) break; t.done = true; t.fn(); await settle(); }
  const planned = later.length;
  assert.ok(planned >= 2 && planned <= 5, `planned ${planned} times`);
  // The check finished: the next look shows it ready and plans nothing more.
  list = [ALPHA, BETA];
  const root2 = fakeRoot();
  const later2 = [];
  let first = true;
  const request2 = async path => {
    const l = first ? [ALPHA, slow] : [ALPHA, BETA];
    if (path.startsWith("/api/providers")) first = false;
    return path.startsWith("/api/providers") ? { providers: structuredClone(l), config: {} } : { models: normModels(null) };
  };
  wireProviders(root2, { request: request2, isComputer: async () => true, events: fakeBus(), doc: null, later: (fn, ms) => { later2.push({ fn, ms }); return 1; } });
  await settle();
  assert.equal(later2.length, 1);
  later2[0].fn();
  await settle();
  assert.match(root2.querySelector("#pv-providers").innerHTML, /data-pv-row="beta"[\s\S]*?pvstatus good">Ready/);
  assert.equal(later2.length, 1, "nothing more once it answered");
  // Closed before the planned look: it asks nothing.
  const root3 = fakeRoot();
  const later3 = [];
  const asked3 = [];
  wireProviders(root3, { request: async p => { asked3.push(p); return p.startsWith("/api/providers") ? { providers: [slow], config: {} } : { models: normModels(null) }; }, isComputer: async () => true, events: fakeBus(), doc: null, later: fn => { later3.push(fn); return 1; } });
  await settle();
  root3.isConnected = false;
  const n = asked3.length;
  later3[0]();
  await settle();
  assert.equal(asked3.length, n);
});

test("“Choose for me” names the signed-in program with no model list when nothing else is ready (the runtime's last resort)", () => {
  const bare = { id: "delta", displayName: "Delta", enabled: true, status: "no_models", authenticated: true, models: [] };
  assert.deepEqual(autoPick([GAMMA, bare]), { provider: "Delta", model: "" });
  assert.deepEqual(autoPick([bare, ALPHA]), { provider: "Alpha Agent", model: "Alpha Big" }, "a ready program comes first");
  assert.equal(autoPick([{ ...bare, authenticated: false }]), null);
  const html = slotHTML("primary", stateWith({ providers: [GAMMA, bare] }));
  assert.match(html, /Right now that is <b>Delta<\/b>, with its own usual model\./);
  assert.match(statusOf(bare).detail, /“Choose for me” still uses it when no other program is ready/);
});

test("the keyboard focus comes back to the same control after the section is drawn again", () => {
  const { holdFocus } = providersModule;
  const mk = (attrs) => ({ ...attrs, dataset: attrs.dataset || {}, focused: false, focus() { doc.activeElement = this; this.focused = true; } });
  const body = { tagName: "BODY" };
  const doc = { body, activeElement: body };
  let controls = [mk({ tagName: "SELECT", id: "pv-primary-model" }), mk({ tagName: "INPUT", type: "checkbox", dataset: { pv: "toggle", id: "alpha" } })];
  const section = {
    contains: el => controls.includes(el),
    querySelectorAll: () => controls
  };
  doc.activeElement = controls[1];
  holdFocus(section, doc, () => {
    controls = [mk({ tagName: "SELECT", id: "pv-primary-model" }), mk({ tagName: "INPUT", type: "checkbox", dataset: { pv: "toggle", id: "alpha" } })];
    doc.activeElement = body;           // the focused one was removed
  });
  assert.equal(controls[1].focused, true);
  assert.equal(controls[0].focused, false);
  // Nothing in the section had the focus: it is left where it is.
  doc.activeElement = body;
  holdFocus(section, doc, () => { controls = [mk({ tagName: "SELECT", id: "pv-primary-model" })]; });
  assert.equal(controls[0].focused, false);
  // No document (the tests, a worker): it just draws.
  let drawn = false;
  holdFocus(section, null, () => { drawn = true; });
  assert.ok(drawn);
});

test("hostile text anywhere the server sends it stays text: names, ids, errors, hints, models, efforts, saved choices", () => {
  const X = '"><img src=x onerror=alert(1)>';
  const evil = {
    id: `p${X}`, displayName: `Name${X}`, binaryPath: `C:\\${X}`, installHint: `\`npm i ${X}\``, loginHint: `Run \`${X}\``,
    enabled: true, status: "ready", authenticated: true, error: `<script>alert(2)</script>${X}`,
    models: [{ id: `m${X}`, displayName: `Model${X}`, efforts: [`e${X}`, "low"], defaultEffort: `e${X}`, isDefault: true }]
  };
  const broken = { ...evil, id: `q${X}`, status: "auth_required", models: [] };
  const missing = { ...evil, id: `r${X}`, status: "not_installed", models: [] };
  const failed = { ...evil, id: `s${X}`, status: "error", models: [] };
  const list = [evil, broken, missing, failed];
  const sel = { provider: evil.id, model: evil.models[0].id, effort: evil.models[0].efforts[0] };
  const state = {
    loaded: true, onComputer: true, providers: list, loadError: `Oops${X}`,
    config: { [evil.id]: { enabled: true, binaryPath: `D:\\${X}` } },
    models: normModels({
      primary: sel,
      stages: { discover: { provider: `gone${X}`, model: `gm${X}`, effort: `ge${X}` }, score: { provider: evil.id, model: `old${X}`, effort: "" },
        tailor: { ...sel, effort: `zz${X}` } }
    }),
    slotMsg: { primary: { text: `Refused${X}`, kind: `bad${X}` } }, rowMsg: { [evil.id]: { text: `Row${X}`, kind: "bad" } },
    pathDraft: {}, pathOpen: {}, pendingSel: {}, pendingOn: {}
  };
  const html = providerListHTML(state) + modelsAreaHTML(state);
  assert.doesNotMatch(html, /<img|<script|" ?onerror=/i, "nothing the server said became markup");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  // The commands in the hints are still shown as code, their content escaped.
  assert.match(html, /<code>npm i &quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;<\/code>/);
});

test("a look that started before a save does not put the old choice back when it ends after it", async () => {
  const slowCatalog = deferred();
  let saved = normModels({ primary: { provider: "alpha", model: "a-big", effort: "medium" } });
  const oldModels = saved;
  const request = async (path, init = {}) => {
    if (path.startsWith("/api/providers") && !init.method) { await slowCatalog.promise; return { providers: providers(), config: {} }; }
    if (path.startsWith("/api/providers") && init.method === "PUT") return { id: "alpha", config: { alpha: { enabled: false } } };
    if (path === "/api/models" && !init.method) return { models: oldModels };
    if (path === "/api/models" && init.method === "PUT") { saved = normModels({ ...saved, ...init.body }); return { models: saved }; }
    throw new Error(path);
  };
  const m = createProvidersModel({ request, isComputer: async () => true });
  m.state.providers = providers();
  m.state.loaded = true;
  const looking = m.load();                 // the catalog takes its time (a program being checked)
  await settle();
  assert.equal(await m.saveSlot("primary", { provider: "beta", model: "b-one", effort: "high" }), true);
  await m.setEnabled("alpha", false);
  slowCatalog.resolve();
  await looking;
  assert.deepEqual(m.state.models.primary, { provider: "beta", model: "b-one", effort: "high" }, "the saved choice stays");
  assert.deepEqual(m.state.config, { alpha: { enabled: false } }, "and so does what the switch saved");
  const alpha = m.state.providers.find(p => p.id === "alpha");
  assert.equal(alpha.enabled, false, "the switch does not flick back on");
  assert.equal(statusOf(alpha).label, "Switched off");
  assert.equal(m.state.providers.find(p => p.id === "beta").enabled, true, "the others are as the look found them");
  // A look that starts after the save takes what it reads, as usual.
  await m.load();
  assert.deepEqual(m.state.models.primary, { provider: "alpha", model: "a-big", effort: "medium" });
});

test("panels.css uses only the colour variables app.css defines, and keeps the line above each section", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../web/css/panels.css", import.meta.url), "utf8");
  const app = await readFile(new URL("../web/css/app.css", import.meta.url), "utf8");
  const defined = new Set([...app.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(m => m[1]));
  for (const [, name] of css.matchAll(/var\((--[a-z0-9-]+)/gi)) assert.ok(defined.has(name), `${name} is defined in app.css`);
  // agent.js wraps each section in its own <div>, which makes it a :first-child
  // and app.css's `.agsection:first-child` would drop its top line.
  assert.match(css, /\.agsection\.pvsection,\s*\.agsection\.phsection\s*\{[^}]*border-top:1px solid var\(--line\)/);
  assert.doesNotMatch(css, /overflow-x:\s*(auto|scroll)|white-space:\s*nowrap/, "nothing that makes a phone scroll sideways");
});
