// The Setup panel (⚙ Agent → Setup) and the pieces the walk-through
// (onboarding.js) shares with it: the factor editor, the employer packs, the
// setup file, and the catalogue of what a setup can hold.
//
// The setup row is changed only through setup-store.js (saveSetup and
// updateSetup), so Job Hound's own check decides every change and its
// sentence is what the person reads when one is refused. The limits the forms
// hold come from GET /api/setup/catalog, the same numbers that check uses.
//
// Nothing here fetches at import time.
import { api, onThisComputer, connectionState, NOT_LET_IN_HERE } from "./api.js";
import { modal } from "./modals.js";
import { GROUPS } from "./glossary.js";
import { state } from "./state.js";
import { esc, on, off as unlisten } from "./util.js";
import { BUILT_IN, LIMITS, STEPS, getSetup, hasSetupRow, refreshSetup, saveSetup, updateSetup, unknownKeysInData, setKnownPacks } from "./setup-store.js";

const $ = id => document.getElementById(id);
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
const chars = s => [...String(s)].length;

/** A refusal or failure → the sentence to show (Job Hound's own, when it gave one). */
export const errorText = err => (err && err.message) || String(err || "Something went wrong.");

// ---------- the catalogue ----------
/** How close counts as close, in plain words, by `reach`. */
export const REACH_WORDS = Object.freeze({
  near: Object.freeze({ label: "Minutes away", detail: "within about 5 miles" }),
  town: Object.freeze({ label: "In the same town", detail: "within about 15 miles" }),
  region: Object.freeze({ label: "A day trip away", detail: "within about 100 miles" })
});
const PACK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * What GET /api/setup/catalog sent → a catalogue the forms can rely on:
 * { factors, limits, reach, steps, packs }. A missing or damaged part is the
 * app's own copy (the same numbers), except packs, which only Job Hound
 * knows: none then.
 */
export function normCatalog(c) {
  const src = isObj(c) ? c : {};
  const limits = { ...LIMITS, siteMax: 253 };
  if (isObj(src.limits)) {
    for (const [k, v] of Object.entries(src.limits)) {
      if (typeof v === "number" && Number.isFinite(v)) limits[k] = v;
    }
    if (typeof src.limits.keyPattern === "string") {
      try { new RegExp(src.limits.keyPattern); limits.keyPattern = src.limits.keyPattern; } catch { /* keep the app's own */ }
    }
    if (Array.isArray(src.limits.reservedKeys)) limits.reservedKeys = src.limits.reservedKeys.filter(k => typeof k === "string");
  }
  const factors = (Array.isArray(src.factors) && src.factors.length ? src.factors : BUILT_IN)
    .filter(f => isObj(f) && typeof f.key === "string")
    .map(f => ({ key: f.key, label: typeof f.label === "string" ? f.label : f.key, scope: f.scope === "metro" ? "metro" : "role", switchable: f.switchable === true }));
  const reach = (Array.isArray(src.reach) ? src.reach : []).filter(r => Object.hasOwn(REACH_WORDS, r));
  const steps = (Array.isArray(src.steps) ? src.steps : []).filter(s => typeof s === "string");
  const packs = (Array.isArray(src.packs) ? src.packs : [])
    .filter(p => isObj(p) && typeof p.id === "string" && PACK_ID.test(p.id))
    .map(p => ({
      id: p.id,
      label: typeof p.label === "string" && p.label ? p.label : p.id,
      employers: (Array.isArray(p.employers) ? p.employers : []).filter(e => typeof e === "string" && e)
    }));
  return { factors, limits, reach: reach.length ? reach : Object.keys(REACH_WORDS), steps: steps.length ? steps : [...STEPS], packs };
}

/** The catalogue from Job Hound, or the app's own copy (no packs) when it can't be read. */
export async function loadCatalog() {
  try {
    const cat = normCatalog(await api("/api/setup/catalog"));
    // From now on a change saved here drops a pack Job Hound no longer has.
    setKnownPacks(cat.packs.map(p => p.id));
    return cat;
  } catch {
    return { ...normCatalog(null), offline: true };
  }
}

// ---------- keys ----------
const keyMax = limits => {
  const m = /\{\d+,(\d+)\}/.exec(String(limits?.keyPattern || ""));
  return m ? 1 + Number(m[1]) : 24;
};

/** A key Job Hound takes for a factor of the user's own, and not one in `taken`. */
export function validKey(key, taken = [], limits = LIMITS) {
  if (typeof key !== "string") return false;
  let re;
  try { re = new RegExp(limits.keyPattern || LIMITS.keyPattern); } catch { re = new RegExp(LIMITS.keyPattern); }
  return re.test(key) && !BUILT_IN.some(b => b.key === key) && !(limits.reservedKeys || LIMITS.reservedKeys).includes(key)
    && !(key in Object.prototype) && !taken.includes(key);
}

/**
 * A factor's name → its key: lower-case letters, digits and underscores,
 * starting with a letter, never one that is taken (a built-in factor, a name
 * Job Hound's location record uses for itself, a name every object answers
 * to, or one in `taken`). Made once, when the factor is made: renaming the
 * factor later keeps the key, so its stored scores keep matching.
 */
export function keyFromName(name, taken = [], limits = LIMITS) {
  const max = keyMax(limits);
  let base = String(name ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^[^a-z]+/, "").replace(/_+$/, "");
  if (!base) base = "factor";
  if (base.length < 2) base += "_factor";
  base = base.slice(0, max).replace(/_+$/, "");
  if (validKey(base, taken, limits)) return base;
  for (let n = 2; n < 1000; n++) {
    const tail = `_${n}`;
    const key = base.slice(0, max - tail.length).replace(/_+$/, "") + tail;
    if (validKey(key, taken, limits)) return key;
  }
  return "factor_" + Date.now().toString(36).slice(-6);
}

/** Which part of a role the data keeps a key's scores in: "role", "metro", or null (only in weights). */
export function keyHome(key) {
  let home = null;
  for (const j of state?.jobs || []) {
    if (j.deleted) continue;
    if (j.scores && Object.hasOwn(j.scores, key)) return "role";
    const L = j.loc_ || {};
    if ((L.ls && Object.hasOwn(L.ls, key)) || (typeof L[key] === "string" && L[key])) home = "metro";
  }
  return home;
}

// ---------- the factor form's checks ----------
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// What a person pastes as a website → its host name, or null.
function hostOf(raw) {
  let s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try { s = new URL(s).hostname; } catch { return null; }
  } else {
    s = s.split(/[/?#]/)[0].replace(/:\d+$/, "");
  }
  // Kept without "www.", as Job Hound keeps it (a source's address is matched without it).
  const bare = s.replace(/^www\./, "");
  return HOST.test(s) && HOST.test(bare) ? bare : null;
}

const oneLine = v => String(v ?? "").replace(/\s+/g, " ").trim();

/**
 * The factor form's values → { ok: true, factor } shaped as the setup keeps
 * it, or { ok: false, error, field } with a sentence and the id of the field
 * to fix. The same rules Job Hound's check holds, from the catalogue's
 * limits. `existing` is the factor being changed: what the form doesn't show
 * (its note, its own distance table, a second place) is kept.
 */
export function checkFactorForm(form, { limits = LIMITS, existing = null, adopt = false } = {}) {
  const f = isObj(form) ? form : {};
  const kind = f.kind === "manual" ? "manual" : f.kind === "place" ? "place" : "";
  if (!kind) return { ok: false, error: "Say whether it's a place nearby or something you score yourself.", field: "fe-kind-place" };
  const label = oneLine(f.label);
  if (chars(label) < 1 || chars(label) > limits.labelMax) {
    return { ok: false, error: `Give it a name of 1 to ${limits.labelMax} characters.`, field: "fe-label" };
  }
  if (!validKey(f.key, [], limits)) {
    // Naming a key found in the data: the name isn't what is wrong, the key is.
    if (adopt) return { ok: false, error: `"${String(f.key)}" can't be the key of a factor of your own, so it can't be named here.`, field: "fe-label" };
    return { ok: false, error: "Job Hound couldn't make a key from that name; try another name.", field: "fe-label" };
  }
  const same = existing && existing.kind === kind ? existing : null;
  const tip = same && typeof same.tip === "string" ? same.tip : "";
  if (kind === "manual") {
    const scope = same ? same.scope : f.scope;
    if (scope !== "role" && scope !== "metro") return { ok: false, error: "Say whether you score it per role or per city.", field: "fe-scope-role" };
    return { ok: true, factor: { key: f.key, kind, scope, label, tip } };
  }
  const look_for = oneLine(f.look_for);
  if (chars(look_for) < limits.lookForMin || chars(look_for) > limits.lookForMax) {
    return { ok: false, error: `Say what Job Hound should look for, in ${limits.lookForMin} to ${limits.lookForMax} characters.`, field: "fe-look" };
  }
  const site = hostOf(f.site);
  if (site === null || chars(site) > (limits.siteMax || 253)) {
    return { ok: false, error: "That website doesn't look right: give its address, like example.org, or leave it empty.", field: "fe-site" };
  }
  if (!Object.hasOwn(REACH_WORDS, f.reach)) return { ok: false, error: "Choose how close counts as close.", field: "fe-reach-near" };
  return {
    ok: true,
    factor: {
      key: f.key, kind, scope: "metro", label, tip, look_for, site, reach: f.reach,
      bands: same ? same.bands ?? null : null, also: same ? same.also ?? null : null
    }
  };
}

// ---------- the factor editor ----------
// One line each: what the factor means, for the switch beside it.
const MEANING = {
  comp: "Pay against the range in your profile.",
  rolefit: "How well your background matches what the posting asks for.",
  affordability: "Living costs and housing prices where the job is.",
  schools: "How good the public schools are where the job is.",
  airport: "How close and well connected the nearest major airport is.",
  wlb: "Reasonable hours, from what people who work there say.",
  turnover: "Whether people stay at the employer.",
  pace: "Fast and flat rather than slow and bureaucratic.",
  mobility: "How quickly strong people get promoted.",
  raise: "The chance of a big pay rise within about three years.",
  springboard: "How much the job helps the roles you want next.",
  startup: "Whether the skills would help you start or join a young company."
};

const describe = c => (c.kind === "place"
  ? `${c.look_for} · ${(REACH_WORDS[c.reach] || REACH_WORDS.town).label.toLowerCase()}${c.site ? ` · only from ${c.site}` : ""}`
  : `You score it yourself, ${c.scope === "metro" ? "per city" : "per role"}.`);

const radio = (name, id, value, checked, label, data = "") =>
  `<label class="check" for="${id}"><input type="radio" name="${name}" id="${id}"${data} value="${esc(value)}"${checked ? " checked" : ""}> ${label}</label>`;

/**
 * The factor editor shared by the walk-through's step 4 and the Setup panel:
 * a switch for each built-in factor, housing while affordability is on, and
 * the user's own factors (add, change, remove).
 *   createFactorEditor({ setup, catalog, onChange }) → {
 *     mount(root)     draw into root and listen there (once per root)
 *     act(action, d)  what a click or change does (on, bedrooms, tenure,
 *                     add-place, add-manual, adopt, edit, kind, cancel, save,
 *                     remove, remove-yes, remove-no)
 *     draft()         the setup with the editor's changes
 *     set(setup)      start again from this setup (after a refused save)
 *     rebase(setup)   a newer setup arrived: show it with the changes not saved yet on top
 *     patchOver(cur)  the changes not saved yet, made on `cur` → { off, housing, custom }
 *     saved(change?)  that change (or all of them) is saved: forget it
 *     drop(change, setup)  that change was refused: forget it and show `setup` with the rest
 *   }
 * onChange(draft, change) is called after each change the user made, not
 * while a form is open. `change` is a function of a setup → the fields it
 * changes, so a caller can make the same change on the setup Job Hound holds
 * now rather than on the copy this editor started from (which another window
 * or the import command may have changed since).
 * `showKeys: false` leaves the factors' keys out (the walk-through).
 */
export function createFactorEditor({ setup, catalog, onChange, showKeys = true } = {}) {
  const cat = catalog && catalog.limits ? catalog : normCatalog(catalog);
  const limits = cat.limits;
  let base = structuredClone(setup || getSetup());
  let off = [...(base.off || [])];
  let housing = { ...(base.housing || { bedrooms: 3, tenure: "both" }) };
  let custom = structuredClone(base.custom || []);
  let form = null;      // { mode: "add" | "edit" | "adopt", kind, key?, scope?, lockScope?, values }
  let confirm = "";     // the key whose removal is being asked about
  let root = null;
  let pending = [];     // the changes made here and not saved yet, oldest first

  const full = () => custom.length >= limits.customFactors;
  function draft() { return structuredClone({ ...base, off, housing, custom }); }

  // Each change is kept as what it does, not as the lists it left behind, so
  // it can be made again on a newer setup. Each one sets a value (a switch
  // on or off, a factor saved or removed by key), so making it twice is the
  // same as once.
  function take(next) {
    if (next.off) off = next.off;
    if (next.housing) housing = next.housing;
    if (next.custom) custom = next.custom;
  }
  const current = () => structuredClone({ off, housing, custom });
  function change(fn) {
    pending.push(fn);
    take(fn(current()));
    if (typeof onChange === "function") onChange(draft(), fn);
  }
  function replay(from) {
    let s = { off: [...(from.off || [])], housing: { ...(from.housing || { bedrooms: 3, tenure: "both" }) }, custom: structuredClone(from.custom || []) };
    for (const fn of pending) s = { ...s, ...fn(structuredClone(s)) };
    return s;
  }

  function builtinRow(b) {
    const name = esc(b.label);
    if (!b.switchable) {
      return `<div class="ferow fixed"><span class="fealways">Always on</span><span class="fetext"><b>${name}</b>` +
        `<span class="femean" id="fe-mean-${b.key}">${esc(MEANING[b.key] || "")} Always on; weigh it at 0 in ⚖ Priorities if it shouldn't count.</span></span></div>`;
    }
    const isOn = !off.includes(b.key);
    return `<div class="ferow"><input type="checkbox" id="fe-on-${b.key}" data-fe="on" data-key="${b.key}"${isOn ? " checked" : ""} aria-describedby="fe-mean-${b.key}">` +
      `<label class="fetext" for="fe-on-${b.key}"><b>${name}</b><span class="femean" id="fe-mean-${b.key}">${esc(MEANING[b.key] || "")}</span></label></div>`;
  }

  function housingHTML() {
    const opts = [1, 2, 3, 4, 5].map(n => `<option value="${n}"${housing.bedrooms === n ? " selected" : ""}>${n === 5 ? "5 or more" : n}</option>`).join("");
    const t = [["rent", "Rent"], ["buy", "Buy"], ["both", "Both"]]
      .map(([v, l]) => `<label class="check" for="fe-tenure-${v}"><input type="radio" name="fe-tenure" id="fe-tenure-${v}" data-fe="tenure" value="${v}"${housing.tenure === v ? " checked" : ""}> ${l}</label>`).join("");
    return `<div class="fehousing"><p class="femean">The housing affordability is researched for.</p>
      <label for="fe-bedrooms">Bedrooms</label> <select class="edit" id="fe-bedrooms" data-fe="bedrooms">${opts}</select>
      <fieldset class="feradios"><legend>Rent, buy or both</legend>${t}</fieldset></div>`;
  }

  function ownRow(c) {
    if (confirm === c.key) {
      return `<div class="ferow own feconfirm" role="group" aria-labelledby="fe-confirm-${c.key}">
        <p id="fe-confirm-${c.key}">Remove <b>${esc(c.label)}</b>? Job Hound stops researching and showing it. Scores already stored for it stay on your roles, so ${showKeys ? `adding a factor with the key <code>${esc(c.key)}</code> again` : "adding it again under the same name"} brings them back.</p>
        <button class="btn tiny ghost" type="button" id="fe-remove-no" data-fe="remove-no">Keep it</button>
        <button class="btn tiny danger" type="button" id="fe-remove-yes" data-fe="remove-yes" data-key="${esc(c.key)}">Remove it</button></div>`;
    }
    return `<div class="ferow own"><span class="fetext"><b>${esc(c.label)}</b>${showKeys ? ` <code>${esc(c.key)}</code>` : ""}<span class="femean">${esc(describe(c))}</span></span>
      <button class="btn tiny ghost" type="button" id="fe-edit-${esc(c.key)}" data-fe="edit" data-key="${esc(c.key)}" aria-label="Change ${esc(c.label)}">Change</button>
      <button class="btn tiny ghost danger" type="button" data-fe="remove" data-key="${esc(c.key)}" aria-label="Remove ${esc(c.label)}">Remove</button></div>`;
  }

  function formHTML() {
    const v = form.values;
    const existing = form.mode === "edit" ? custom.find(c => c.key === form.key) : null;
    const title = form.mode === "edit" ? `Change ${esc(existing ? existing.label : form.key)}`
      : form.mode === "adopt" ? `Name the factor <code>${esc(form.key)}</code>`
        : form.kind === "place" ? "Add something you want nearby" : "Add a factor you score yourself";
    const keyLine = !showKeys && form.mode !== "adopt" ? ""
      : form.mode === "add"
        ? `<p class="hint">Job Hound makes its key from the name when you save it; the key never changes after that.</p>`
        : `<p class="hint">Its key is <code>${esc(form.key)}</code>. The key doesn't change, so scores already stored for it keep matching.</p>`;
    let kindPart = "";
    if (form.mode === "adopt" && !form.lockKind) {
      kindPart = `<fieldset class="feradios"><legend>What kind of factor is it?</legend>
        ${radio("fe-kind", "fe-kind-place", "place", form.kind === "place", "A place I want nearby (Job Hound looks it up for each city)", ' data-fe="kind"')}
        ${radio("fe-kind", "fe-kind-manual", "manual", form.kind === "manual", "Something I score myself", ' data-fe="kind"')}</fieldset>`;
    }
    const name = `<label for="fe-label">Name</label>
      <input class="edit" id="fe-label" maxlength="${limits.labelMax}" value="${esc(v.label ?? "")}" placeholder="${form.kind === "place" ? "e.g. Climbing gym" : "e.g. Commute"}" autocomplete="off">`;
    let rest;
    if (form.kind === "place") {
      const reach = v.reach || "town";
      rest = `<label for="fe-look">What to look for</label>
        <input class="edit" id="fe-look" maxlength="${limits.lookForMax}" value="${esc(v.look_for ?? "")}" placeholder="e.g. the nearest indoor climbing gym" autocomplete="off">
        <fieldset class="feradios"><legend>How close counts as close</legend>
          ${cat.reach.map(r => radio("fe-reach", `fe-reach-${r}`, r, reach === r, `${REACH_WORDS[r].label} <span class="hint">(${REACH_WORDS[r].detail})</span>`)).join("")}</fieldset>
        <label for="fe-site">Only trust this website <span class="hint">(optional; leave empty to let Job Hound look anywhere)</span></label>
        <input class="edit" id="fe-site" maxlength="${limits.siteMax || 253}" value="${esc(v.site ?? "")}" placeholder="e.g. example.org" autocomplete="off">`;
    } else if (form.mode === "edit" || form.lockScope) {
      const scope = form.mode === "edit" ? existing?.scope : form.scope;
      rest = `<p class="hint">You score it yourself, ${scope === "metro" ? "per city: every role in a city shares the score" : "per role: each role gets its own score"}. That can't change once it is made.</p>`;
    } else {
      rest = `<fieldset class="feradios"><legend>Scored</legend>
        ${radio("fe-scope", "fe-scope-role", "role", v.scope === "role", "Per role: each role gets its own score")}
        ${radio("fe-scope", "fe-scope-metro", "metro", v.scope === "metro", "Per city: every role in a city shares the score")}</fieldset>`;
    }
    return `<div class="feform" role="group" aria-labelledby="fe-form-h"><h4 id="fe-form-h">${title}</h4>${keyLine}${kindPart}${name}${rest}
      <p class="feerr" id="fe-err" role="alert"></p>
      <div class="feactions"><button class="btn ghost" type="button" data-fe="cancel">Cancel</button>
        <button class="btn primary" type="button" data-fe="save">Save factor</button></div></div>`;
  }

  function html() {
    const groups = GROUPS.map(g => {
      const rows = BUILT_IN.filter(b => b.group === g.key).map(builtinRow);
      if (g.key === "location" && !off.includes("affordability")) rows.push(housingHTML());
      const own = custom.filter(c => (c.scope === "metro" ? "location" : "yours") === g.key);
      if (own.length) rows.push(...own.map(ownRow));
      if (!rows.length) return "";
      return `<fieldset class="fegroup"><legend>${esc(g.label)}</legend>${rows.join("")}</fieldset>`;
    }).join("");
    const dis = full() ? " disabled" : "";
    const adds = `<div class="feadd">
      <button class="btn" type="button" id="fe-add-place" data-fe="add-place"${dis}>＋ Add something you want nearby</button>
      <button class="btn" type="button" id="fe-add-manual" data-fe="add-manual"${dis}>＋ Add a factor you score yourself</button></div>
      ${full() ? `<p class="hint">${limits.customFactors} factors of your own, the most Job Hound keeps. Remove one to add another.</p>` : ""}`;
    return `<div class="fe"><p class="hint">Switch off what doesn't matter to you: Job Hound stops researching it and leaves it out of the match.</p>${groups}${adds}${form ? formHTML() : ""}</div>`;
  }

  function redraw(focusId = "") {
    if (!root) return;
    const keep = focusId || (document.activeElement && document.activeElement.id) || "";
    root.innerHTML = html();
    if (keep) { const el = $(keep); if (el && typeof el.focus === "function") el.focus(); }
  }

  // What the open form holds now, so drawing it again (another kind) keeps it.
  function capture() {
    if (!form) return;
    const val = id => { const el = $(id); return el ? el.value : undefined; };
    const pick = (ids) => { for (const id of ids) { const el = $(id); if (el && el.checked) return el.value; } return undefined; };
    const v = form.values;
    for (const [k, id] of [["label", "fe-label"], ["look_for", "fe-look"], ["site", "fe-site"]]) {
      const got = val(id);
      if (got !== undefined) v[k] = got;
    }
    const reach = pick(cat.reach.map(r => `fe-reach-${r}`));
    if (reach) v.reach = reach;
    const scope = pick(["fe-scope-role", "fe-scope-metro"]);
    if (scope) v.scope = scope;
  }

  function openForm(next) {
    form = next;
    confirm = "";
    redraw("fe-label");
  }

  function save() {
    capture();
    const v = form.values;
    const existing = form.mode === "edit" ? custom.find(c => c.key === form.key) : null;
    const taken = custom.map(c => c.key);
    const key = form.mode === "add" ? keyFromName(v.label, taken, limits) : form.key;
    const scope = form.mode === "edit" ? existing?.scope : form.lockScope ? form.scope : v.scope;
    const res = checkFactorForm({ kind: form.kind, key, label: v.label, look_for: v.look_for, site: v.site, reach: v.reach || "town", scope }, { limits, existing, adopt: form.mode === "adopt" });
    if (!res.ok || (form.mode !== "edit" && full())) {
      const error = res.ok ? `${limits.customFactors} factors of your own is the most Job Hound keeps. Remove one to add another.` : res.error;
      const err = $("fe-err");
      if (err) err.textContent = error;
      const field = $(res.field || "fe-label");
      if (field && typeof field.focus === "function") field.focus();
      return false;
    }
    const factor = res.factor;
    form = null;
    // Saved by key: in place where a factor has it, else added at the end.
    change(s => ({ custom: s.custom.some(c => c.key === factor.key) ? s.custom.map(c => (c.key === factor.key ? factor : c)) : [...s.custom, factor] }));
    redraw(`fe-edit-${key}`);
    return true;
  }

  function act(action, d = {}) {
    switch (action) {
      case "on": {
        const b = BUILT_IN.find(x => x.key === d.key);
        if (!b || !b.switchable) return;
        const isOff = !d.checked;
        change(s => {
          const now = new Set(s.off);
          if (isOff) now.add(b.key); else now.delete(b.key);
          return { off: BUILT_IN.filter(x => now.has(x.key)).map(x => x.key) };
        });
        redraw();
        return;
      }
      case "bedrooms": {
        const n = Math.round(Number(d.value));
        if (!Number.isFinite(n)) return;
        const bedrooms = Math.max(limits.bedroomsMin, Math.min(limits.bedroomsMax, n));
        change(s => ({ housing: { ...s.housing, bedrooms } }));
        return;
      }
      case "tenure": {
        if (d.checked === false || !["rent", "buy", "both"].includes(d.value)) return;
        const tenure = d.value;
        change(s => ({ housing: { ...s.housing, tenure } }));
        return;
      }
      case "add-place":
      case "add-manual":
        if (full()) return;
        openForm({ mode: "add", kind: action === "add-place" ? "place" : "manual", values: { reach: "town" } });
        return;
      case "adopt": {
        if (!d.key || custom.some(c => c.key === d.key) || full()) return;
        const home = keyHome(d.key);
        // Scores kept per role can only be a factor scored by hand, per role;
        // scores kept per city can be a place or a factor scored per city.
        openForm({
          mode: "adopt", key: d.key, kind: home === "role" ? "manual" : "place",
          lockKind: home === "role", scope: home || "", lockScope: !!home, values: { reach: "town" }
        });
        return;
      }
      case "kind":
        if (!form || (d.value !== "place" && d.value !== "manual") || form.kind === d.value) return;
        capture();
        form.kind = d.value;
        redraw();
        return;
      case "edit": {
        const c = custom.find(x => x.key === d.key);
        if (!c) return;
        openForm({ mode: "edit", key: c.key, kind: c.kind, values: { label: c.label, look_for: c.look_for || "", site: c.site || "", reach: c.reach || "town", scope: c.scope } });
        return;
      }
      case "cancel": {
        const back = form && form.mode === "edit" ? `fe-edit-${form.key}` : "fe-add-place";
        form = null;
        redraw(back);
        return;
      }
      case "save":
        if (form) save();
        return;
      case "remove":
        if (!custom.some(c => c.key === d.key)) return;
        confirm = d.key;
        redraw("fe-remove-no");
        return;
      case "remove-no": {
        const back = `fe-edit-${confirm}`;
        confirm = "";
        redraw(back);
        return;
      }
      case "remove-yes": {
        const key = d.key || confirm;
        confirm = "";
        if (!custom.some(c => c.key === key)) { redraw(); return; }
        if (form && form.key === key) form = null;
        change(s => ({ custom: s.custom.filter(c => c.key !== key) }));
        redraw("fe-add-place");
        return;
      }
      default:
    }
  }

  // A newer setup arrived (saved here, in another window, or by the import
  // command): show it, with the changes not saved yet made on top. An open
  // form keeps what was typed in it.
  function rebase(next) {
    capture();
    base = structuredClone(next || getSetup());
    take(replay(base));
    if (form && form.mode === "edit" && !custom.some(c => c.key === form.key)) form = null;
    if (confirm && !custom.some(c => c.key === confirm)) confirm = "";
    redraw();
  }

  // Clicks for the buttons, changes for the switches and choices: a
  // checkbox fires both, and must act once.
  const CLICKS = new Set(["add-place", "add-manual", "adopt", "edit", "cancel", "save", "remove", "remove-yes", "remove-no", "kind"]);
  const CHANGES = new Set(["on", "bedrooms", "tenure", "kind"]);
  function onClick(e) {
    const t = e.target && typeof e.target.closest === "function" ? e.target.closest("[data-fe]") : null;
    if (!t || t.disabled || !CLICKS.has(t.dataset.fe)) return;
    act(t.dataset.fe, { ...t.dataset, value: t.dataset.value ?? t.value });
  }
  function onChangeEvent(e) {
    const t = e.target;
    const fe = t && t.dataset ? t.dataset.fe : "";
    if (!CHANGES.has(fe)) return;
    act(fe, { key: t.dataset.key, value: t.value, checked: t.checked });
  }
  // Enter in a text field of the form saves it, as a form would.
  function onKey(e) {
    if (e.key !== "Enter" || !form) return;
    const id = e.target && e.target.id;
    if (id === "fe-label" || id === "fe-look" || id === "fe-site") { e.preventDefault(); save(); }
  }

  return {
    mount(el) {
      if (root === el) { redraw(); return; }
      root = el;
      el.addEventListener("click", onClick);
      el.addEventListener("change", onChangeEvent);
      el.addEventListener("keydown", onKey);
      redraw();
    },
    act,
    draft,
    set(next) {
      base = structuredClone(next || getSetup());
      off = [...(base.off || [])];
      housing = { ...(base.housing || housing) };
      custom = structuredClone(base.custom || []);
      pending = [];
      form = null;
      confirm = "";
      redraw();
    },
    rebase,
    patchOver: cur => replay(isObj(cur) ? cur : {}),
    saved(fn) { pending = fn ? pending.filter(x => x !== fn) : []; },
    drop(fn, next) {
      pending = pending.filter(x => x !== fn);
      rebase(next);
    },
    /** Whether a factor form is open (the walk-through asks before leaving the step). */
    busy: () => !!form,
    /** Save the open form as Save factor would. → true when it was saved (or none was open). */
    saveForm: () => (form ? save() : true),
    /** Close the open form without saving it, as Cancel would. */
    cancelForm() { if (form) act("cancel"); }
  };
}

// ---------- employer packs ----------
/** The starter packs with the employers in each, as checkboxes (`prefix-pack-<id>`, data-pack). */
export function packsHTML(packs, chosen = [], { prefix = "su", readOnly = false } = {}) {
  if (!packs.length) {
    return `<p class="hint">The employer lists couldn't be read from Job Hound just now. Close this and open it again to see them.</p>`;
  }
  const rows = packs.map(p => {
    const id = `${prefix}-pack-${p.id}`;
    const on = chosen.includes(p.id);
    const who = p.employers.length ? esc(p.employers.join(", ")) : "No employers listed yet.";
    if (readOnly) return `<li><b>${esc(p.label)}</b>: ${on ? "on" : "off"}<span class="supackwho">${who}</span></li>`;
    return `<div class="supack"><input type="checkbox" id="${id}" data-pack="${esc(p.id)}"${on ? " checked" : ""} aria-describedby="${id}-who">` +
      `<label for="${id}"><b>${esc(p.label)}</b><span class="supackwho" id="${id}-who">${who}</span></label></div>`;
  }).join("");
  return (readOnly ? `<ul class="supacks">${rows}</ul>` : `<div class="supacks">${rows}</div>`) +
    `<p class="hint">Each pack adds those employers' job boards to every search. Whatever you pick, your agent also searches the open web for roles in any field.</p>`;
}

/**
 * A pack ticked or unticked → the new list of packs, in the catalogue's
 * order. A pack the catalogue no longer has is dropped (Job Hound would refuse
 * the whole setup for it); with no catalogue (it couldn't be read) nothing is.
 */
export function togglePack(chosen, id, on, packs) {
  const set = new Set(chosen);
  if (on) set.add(id); else set.delete(id);
  const order = packs.map(p => p.id);
  if (order.length) return order.filter(x => set.has(x));
  return [...set];
}

// ---------- setup files ----------
const FILE_FIELDS = ["v", "housing", "off", "custom", "packs", "glossary"];
const WALK_FIELDS = ["done", "skipped", "step"];

/** The setup as a file: the choices, not where the walk-through stands on this computer. */
export function setupFileText(setup) {
  const s = isObj(setup) ? setup : {};
  const out = {};
  for (const k of FILE_FIELDS) out[k] = k === "v" ? 1 : structuredClone(s[k] ?? (k === "housing" ? { bedrooms: 3, tenure: "both" } : []));
  return JSON.stringify(out, null, 2) + "\n";
}

/**
 * A setup file's text → { ok: true, setup } ready to save, or { ok: false,
 * error }. Takes a setup file or a whole export (its `setup`). Where the
 * walk-through stands is kept from `current`: loading a file changes the
 * choices, not this computer's walk-through. Job Hound's check still decides
 * whether the choices can be used.
 */
export function readSetupFile(text, current = getSetup()) {
  let data;
  try { data = JSON.parse(String(text ?? "")); } catch {
    return { ok: false, error: "That file isn't a setup file: Job Hound couldn't read it." };
  }
  const src = isObj(data) && isObj(data.setup) ? data.setup : data;
  if (!isObj(src) || !Object.keys(src).some(k => FILE_FIELDS.includes(k) || WALK_FIELDS.includes(k))) {
    return { ok: false, error: "That file has no setup in it. Choose a setup file saved from Job Hound, or an export." };
  }
  const setup = {};
  for (const [k, v] of Object.entries(src)) if (!WALK_FIELDS.includes(k)) setup[k] = v;
  const cur = isObj(current) ? current : {};
  setup.done = cur.done === true;
  setup.skipped = cur.skipped === true;
  setup.step = typeof cur.step === "string" ? cur.step : "";
  return { ok: true, setup };
}

// A setup file is a few kilobytes; an export file (every role with its
// research) can run to a few megabytes. Anything bigger is not one of them.
export const SETUP_FILE_MAX = 20 * 1024 * 1024;

/**
 * The setup an ↑ Import file carries (an export has one) → a sentence to add
 * to the import's message ("" when the file has none). It goes the way a
 * setup file does (readSetupFile): the choices are the file's, where the
 * walk-through stands stays this computer's, and Job Hound's check decides.
 */
export async function importSetup(data, current = getSetup()) {
  const s = isObj(data) ? data.setup : null;
  if (!isObj(s)) return "";
  const read = readSetupFile(JSON.stringify({ setup: s }), current);
  if (!read.ok) return ` Your setup was not imported: ${read.error}`;
  try {
    await saveSetup(read.setup);
    return " Your setup (factors, housing and glossary) came with it.";
  } catch (err) {
    return ` Your setup was not imported: ${err?.message || "Job Hound could not be reached."}`;
  }
}

/** Offer the setup as a file to keep, through the browser's own download. */
export function downloadSetupFile(setup = getSetup()) {
  const blob = new Blob([setupFileText(setup)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "job-hound-setup.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 0);
}

/**
 * Load the file the person chose → { ok, setup?, error? }. Saved through Job
 * Hound's check; a refusal is its sentence. `current` says where the
 * walk-through stands (the walk-through passes the step it is on).
 */
export async function loadSetupFile(file, current = getSetup()) {
  if (!file) return { ok: false, error: "No file was chosen." };
  // Checked before it is read: a file chosen by mistake can be far bigger
  // than this page should hold in memory.
  if (typeof file.size === "number" && file.size > SETUP_FILE_MAX) {
    return { ok: false, error: `That file is too big to be a setup file or an export (over ${SETUP_FILE_MAX / 1024 / 1024} MB). Choose a setup file saved from Job Hound.` };
  }
  let text;
  try { text = await file.text(); } catch { return { ok: false, error: "That file couldn't be opened." }; }
  const read = readSetupFile(text, current);
  if (!read.ok) return read;
  try {
    return { ok: true, setup: await saveSetup(read.setup) };
  } catch (err) {
    return { ok: false, error: errorText(err) };
  }
}

// ---------- the Setup panel ----------
const STEP_NAMES = {
  welcome: "the welcome", work: "the work you want", where: "where", factors: "what matters to you",
  employers: "employers", ai: "connecting an AI", resume: "your resume", done: "the summary"
};

function statusHTML() {
  const s = getSetup();
  if (!hasSetupRow()) {
    return `<p>Setup was never reviewed: your data is from before Job Hound had a setup, so it uses the defaults below. Change anything here, or run the walk-through.</p>`;
  }
  if (s.done) return `<p>The walk-through is finished. Change anything here at any time; each change is saved as you make it.</p>`;
  if (s.skipped || s.step) {
    return `<p>The walk-through isn't finished: it stopped at ${esc(STEP_NAMES[s.step] || "the start")}. What you chose so far is saved.</p>`;
  }
  return `<p>Your setup is saved. Each change here is saved as you make it.</p>`;
}

function unknownHTML(computer, full, limits = LIMITS) {
  const keys = unknownKeysInData();
  if (!keys.length) return "";
  const list = keys.map(k => `<code>${esc(k)}</code>`).join(", ");
  const where = k => ({ role: "scores kept per role", metro: "scores kept per city" })[keyHome(k)] || "only in your weights";
  const taken = getSetup().custom.map(c => c.key);
  // "Add it" only where a factor of the user's own could have that key; for
  // any other key the form could only refuse, so say so instead.
  const row = k => (validKey(k, taken, limits)
    ? `<div class="surow"><code>${esc(k)}</code> <span class="hint">${where(k)}</span> ` +
      `<button class="btn tiny" type="button" data-su="adopt" data-key="${esc(k)}"${full ? " disabled" : ""}>Add it</button></div>`
    : `<div class="surow"><code>${esc(k)}</code> <span class="hint">${where(k)}; it can't be the key of a factor of your own (it is too short or too long, has characters a key can't have, or Job Hound uses it for itself), so these scores stay as they are.</span></div>`);
  const rows = computer ? keys.map(row).join("") : "";
  return `<div class="sunotice"><p>Your data has scores for ${list}, which your setup doesn't name. They are kept as they are, but nothing shows or uses them until a factor of yours has that key.${computer && full ? " Remove one of your own factors first to add one." : ""}</p>${rows}</div>`;
}

function readOnlyFactors(s) {
  const off = new Set(s.off);
  const on = BUILT_IN.filter(b => !off.has(b.key)).map(b => esc(b.label));
  const offList = BUILT_IN.filter(b => off.has(b.key)).map(b => esc(b.label));
  const own = s.custom.map(c => `<li><b>${esc(c.label)}</b> <code>${esc(c.key)}</code>: ${esc(describe(c))}</li>`).join("");
  return `<p><b>On:</b> ${on.join(", ")}.</p>${offList.length ? `<p><b>Off:</b> ${offList.join(", ")}.</p>` : ""}
    ${off.has("affordability") ? "" : `<p><b>Housing:</b> ${s.housing.bedrooms === 5 ? "5 or more" : s.housing.bedrooms} bedrooms, ${s.housing.tenure === "both" ? "rent or buy" : s.housing.tenure}.</p>`}
    ${own ? `<ul class="suown">${own}</ul>` : `<p class="hint">No factors of your own.</p>`}`;
}

/**
 * The Setup panel: the factors, employers and setup file, each change saved
 * as it is made. On a paired phone it only shows the setup: it can only be
 * changed on the computer Job Hound runs on. `back` returns to the panel
 * that opened it (⚙ Agent).
 */
export async function openSetupPanel({ back } = {}) {
  const stillShown = modal(`<h2 id="su-h" tabindex="-1">Setup</h2><p class="hint">Loading…</p>`, { wide: true });
  const [computer, catalog] = await Promise.all([onThisComputer().catch(() => false), loadCatalog()]);
  try { await refreshSetup(); } catch { /* the copy this browser keeps */ }
  if (!stillShown()) return;   // closed (or replaced) while loading
  const s = getSetup();
  const backBtn = typeof back === "function" ? `<button class="btn ghost" type="button" id="su-back">← ⚙ Agent</button>` : "";
  const actions = `<p class="suerr" id="su-err" role="alert"></p>
    <div class="modalactions">${backBtn}<button class="btn primary" type="button" data-action="close-modal">Close</button></div>`;
  const links = `<div class="susection"><h3>The work you want, where, and the AI</h3>
      <p class="hint">Job titles, pay, places and the citizenship question are in your profile. The AI Job Hound uses and your resume are in ⚙ Agent.</p>
      <div class="agrow"><button class="btn" type="button" id="su-profile">👤 Open your profile</button>${backBtn ? "" : `<button class="btn" type="button" id="su-agent">⚙ Open Agent</button>`}</div></div>`;
  const saveFile = `<button class="btn" type="button" id="su-save">↓ Save a setup file</button>`;

  if (!computer) {
    // A window on the computer that Job Hound no longer lets in cannot tell it
    // is on the computer: it is told how to get back in, not that it is a phone.
    const note = connectionState() === "locked"
      ? `${NOT_LET_IN_HERE} Below is the setup as this browser last saw it.`
      : "The setup can only be changed on the computer Job Hound runs on, not from a phone. This is what it is set to.";
    modal(`<h2 id="su-h" tabindex="-1">Setup</h2>
      <p class="agnote">${note}</p>
      <div id="su-status">${statusHTML()}</div>
      <div id="su-unknown">${unknownHTML(false, true)}</div>
      <div class="susection"><h3>What matters to you</h3>${readOnlyFactors(s)}</div>
      <div class="susection"><h3>Employers</h3>${packsHTML(catalog.packs, s.packs, { readOnly: true })}</div>
      <div class="susection"><h3>Setup file</h3><p class="hint">Keep your choices in a file, to load on another computer.</p><div class="agrow">${saveFile}</div></div>
      ${links}${actions}`, { wide: true });
    wireCommon({ back });
    return;
  }

  const unfinished = hasSetupRow() && !s.done && (s.skipped || !!s.step);
  modal(`<h2 id="su-h" tabindex="-1">Setup</h2>
    <div id="su-status" role="status"></div>
    <div class="agrow"><button class="btn" type="button" id="su-again">${unfinished ? "Finish the walk-through" : "Run the walk-through again"}</button></div>
    <div id="su-unknown"></div>
    <div class="susection"><h3>What matters to you</h3>
      <div id="su-factors"></div>
      <p class="hint" id="su-fmsg" role="status"></p></div>
    <div class="susection"><h3>Employers</h3><div id="su-packs"></div></div>
    <div class="susection"><h3>Setup file</h3>
      <p class="hint">Keep your choices in a file, or load one saved on another computer (an export file works too). Loading one replaces your factors, housing and employers with the file's; Job Hound checks it first.</p>
      <div class="agrow">${saveFile}
        <button class="btn" type="button" id="su-load">↑ Load a setup file</button>
        <input type="file" id="su-file" accept=".json,application/json" aria-label="Setup file to load" hidden>
        <span class="hint" id="su-filemsg" role="status"></span></div></div>
    ${links}${actions}`, { wide: true });

  const say = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  const showError = text => {
    say("su-err", text);
    const el = $("su-err");
    if (text && el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  };
  const refreshAround = () => {
    const st = $("su-status");
    if (st) st.innerHTML = statusHTML();
    const un = $("su-unknown");
    if (un) un.innerHTML = unknownHTML(true, getSetup().custom.length >= catalog.limits.customFactors, catalog.limits);
  };

  // Each change is saved at once, made on the setup Job Hound holds now (the
  // import command or another window may have saved one since this panel
  // opened); a refused one says why and puts back what is stored.
  async function saveChange(patch, { putBack, done } = {}) {
    say("su-err", "");
    say("su-fmsg", "Saving…");
    try {
      await updateSetup(patch);
      if (done) done();
      say("su-fmsg", "Saved.");
      refreshAround();
    } catch (err) {
      say("su-fmsg", "");
      showError(errorText(err));
      if (putBack) putBack();
    }
  }

  // The parts that change are drawn into their own containers, here and
  // after each save, so the rest of the panel (and the focus) stays put.
  const drawPacks = () => {
    const keep = document.activeElement && document.activeElement.id;
    $("su-packs").innerHTML = packsHTML(catalog.packs, getSetup().packs);
    const el = keep ? $(keep) : null;
    if (el && typeof el.focus === "function") el.focus();
  };
  refreshAround();
  drawPacks();
  const editor = createFactorEditor({
    setup: s, catalog,
    onChange: (_draft, change) => saveChange(cur => change(cur), {
      done: () => editor.saved(change),
      putBack: () => editor.drop(change, getSetup())
    })
  });
  const host = $("su-factors");
  editor.mount(host);

  // A setup saved while the panel is open (here, in another window, by the
  // import command) shows at once. Once the panel is gone, stop listening.
  const follow = () => {
    if ($("su-factors") !== host) { unlisten("setup", follow); return; }
    editor.rebase(getSetup());
    drawPacks();
    refreshAround();
  };
  on("setup", follow);

  $("su-unknown").addEventListener("click", e => {
    const b = e.target && typeof e.target.closest === "function" ? e.target.closest("[data-su]") : null;
    if (!b || b.disabled || b.dataset.su !== "adopt") return;
    editor.act("adopt", { key: b.dataset.key });
  });

  $("su-packs").addEventListener("change", e => {
    const t = e.target;
    const id = t && t.dataset ? t.dataset.pack : "";
    if (!id) return;
    const ticked = !!t.checked;
    saveChange(cur => ({ packs: togglePack(cur.packs, id, ticked, catalog.packs) }), { putBack: drawPacks });
  });

  // A button opens the file picker, so the keyboard reaches it like any other.
  $("su-load").addEventListener("click", () => $("su-file").click());
  $("su-file").addEventListener("change", async e => {
    const input = (e && e.target) || $("su-file");
    const file = input.files && input.files[0];
    if (!file) return;
    showError("");
    say("su-filemsg", "Loading…");
    const res = await loadSetupFile(file);
    try { input.value = ""; } catch { /* some browsers keep the name; no harm */ }
    if (!res.ok) { say("su-filemsg", ""); showError(res.error); return; }
    editor.set(getSetup());     // the file replaces the factors: nothing typed here before it stays
    drawPacks();
    refreshAround();
    say("su-filemsg", `Loaded ${file.name || "the file"}: your factors, housing and employers are now the ones in it.`);
  });

  $("su-again").addEventListener("click", async () => {
    try {
      const walk = await import("./onboarding.js");
      await walk.startWalkthrough({ again: !unfinished });
    } catch (err) {
      showError(errorText(err));
    }
  });

  wireCommon({ back });
}

// The buttons both versions of the panel have.
function wireCommon({ back }) {
  const on = (id, fn) => { const el = $(id); if (el) el.addEventListener("click", fn); };
  on("su-save", () => {
    try { downloadSetupFile(getSetup()); } catch (err) { const el = $("su-err"); if (el) el.textContent = errorText(err); }
  });
  on("su-back", () => back());
  on("su-profile", async () => { (await import("./profile.js")).openProfileModal(); });
  on("su-agent", async () => { (await import("./agent.js")).openAgentPanel(); });
  const h = $("su-h");
  if (h && typeof h.focus === "function") h.focus();
}
