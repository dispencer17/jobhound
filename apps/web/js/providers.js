// "AI providers & models" — the Agent panel section that says which AI
// program on the computer does the work, and which of its models each step
// uses. It talks to the server Job Hound runs on:
//
//   GET /api/providers[?refresh=1] → { providers, models, fetchedAt, config }
//   PUT /api/providers/:id           { enabled } | { binaryPath }  → { id, config }
//   GET /api/models                  → { models: { primary, stages } }
//   PUT /api/models                  { primary } | { stages: { <stage>: … } } → { models }
//
// providersSection() → { html, wire(rootEl) }. agent.js puts `html` in the
// panel and calls wire() once it is on the page; from then on the section
// loads and refreshes itself. Everything that turns the server's JSON into
// HTML or into a request body is a plain function (tested in Node without a
// DOM); wire() only attaches listeners. Nothing here runs at import time.
import { api, onThisComputer } from "./api.js";
import { esc, bus } from "./util.js";

/** The steps a different model can be chosen for, in the order the work happens. */
export const STAGES = Object.freeze([
  Object.freeze({ id: "discover", label: "Finding roles" }),
  Object.freeze({ id: "score", label: "Scoring" }),
  Object.freeze({ id: "tailor", label: "Tailoring" }),
  Object.freeze({ id: "apply", label: "Applying" })
]);
const SLOTS = ["primary", ...STAGES.map(s => s.id)];

const LEAD = "Job Hound uses an AI program you already pay for and are signed in to on your computer. Pick which one does the work.";
const GONE = "no longer available";

const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const arr = v => (Array.isArray(v) ? v : []);
const text = v => (typeof v === "string" ? v.trim() : "");
const errText = err => text(err?.message) || String(err || "Something went wrong.");

/** Escaped text in which `backtick spans` (the hints use them for commands) become <code>. */
export function richText(s) {
  return esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
}

// ---------- providers ----------

/** A provider Job Hound can be told to use right now: switched on, signed in, with models. */
export function usable(p) {
  return isObj(p) && p.enabled !== false && p.status === "ready" && arr(p.models).length > 0;
}

/** The model a provider offers first: the one it calls its default, else the first. */
export function defaultModel(p) {
  const models = arr(p?.models);
  return models.find(m => m?.isDefault) || models[0] || null;
}

/**
 * A provider's state in plain words.
 * → { label, kind: "good" | "warn" | "bad" | "", detail } — detail is raw text
 *   (it may hold `backtick` commands; show it with richText()).
 */
export function statusOf(p) {
  const status = p?.enabled === false ? "disabled" : String(p?.status || "");
  const err = text(p?.error);
  // The error often already carries the hint ("X isn't signed in. Run `x`…"):
  // say each thing once.
  const join = (...parts) => {
    const out = [];
    for (const part of parts.map(text).filter(Boolean)) if (!out.some(o => o.includes(part))) out.push(part);
    return out.join(" ");
  };
  switch (status) {
    case "ready": {
      const n = arr(p?.models).length;
      return { label: "Ready", kind: "good", detail: `Signed in. ${n === 1 ? "1 model" : `${n} models`} to choose from.` };
    }
    case "not_installed":
      // Found, but older than Job Hound can use safely (the driver says so).
      if (p?.needsUpdate === true) return { label: "Installed, needs an update", kind: "warn", detail: join(err, p?.installHint) };
      return { label: "Not installed", kind: "", detail: join(err, p?.installHint) };
    case "auth_required":
      return { label: "Installed, sign-in needed", kind: "warn", detail: join(err, p?.loginHint) };
    case "disabled":
      return { label: "Switched off", kind: "", detail: "Job Hound won't use it until you switch it on." };
    case "no_models":
      return {
        label: "Signed in, no models listed", kind: "warn",
        detail: join(err, "It can't be picked below because it lists no models. “Choose for me” still uses it when no other program is ready.")
      };
    case "installed":
      return { label: "Installed, not checked yet", kind: "", detail: "Press “Check again” to see whether you're signed in." };
    case "checking":
      return { label: "Checking…", kind: "", detail: "" };
    default:
      return { label: "Couldn't check", kind: "bad", detail: err || "Press “Check again” to try once more." };
  }
}

// The walk-through's words for the same states (plainStatusOf): "connect"
// rather than "sign in", and what to do next in a sentence. The program's own
// hint (a command to run) is kept, behind "Show the command".
const PLAIN = {
  ready: n => ({ label: "Ready", kind: "good", detail: `Connected. ${n === 1 ? "1 model" : `${n} models`} to choose from.` }),
  update: () => ({ label: "Needs an update", kind: "warn", detail: "It is too old for Job Hound. Update it, then press “Check again”." }),
  not_installed: () => ({ label: "Not installed", kind: "", detail: "Install it, open it once and connect it to your plan, then press “Check again”." }),
  auth_required: () => ({ label: "Installed, not connected yet", kind: "warn", detail: "Open it once and connect it to your plan, then press “Check again”." }),
  no_models: () => ({ label: "Connected, no models listed", kind: "warn", detail: "It lists no models yet. Job Hound still uses it when no other program is ready." }),
  installed: () => ({ label: "Installed, not checked yet", kind: "", detail: "Press “Check again” to see whether it is connected." })
};

/** statusOf in the walk-through's plain words → { label, kind, detail, command } (command: raw text, or ""). */
export function plainStatusOf(p) {
  const st = statusOf(p);
  const status = p?.enabled === false ? "disabled" : String(p?.status || "");
  const err = text(p?.error);
  const hint = status === "auth_required" ? text(p?.loginHint) : status === "not_installed" ? text(p?.installHint) : "";
  const command = [err, hint].filter(Boolean).filter((x, i, all) => !all.some((o, j) => j < i && o.includes(x))).join(" ");
  if (status === "ready") return { ...PLAIN.ready(arr(p?.models).length), command: "" };
  if (status === "not_installed") return { ...(p?.needsUpdate === true ? PLAIN.update() : PLAIN.not_installed()), command };
  if (PLAIN[status]) return { ...PLAIN[status](), command: status === "auth_required" ? command : "" };
  if (status === "disabled" || status === "checking") return { ...st, command: "" };
  return { label: "Couldn't check", kind: "bad", detail: "Press “Check again” to try once more.", command: err };
}

function msgHTML(msg, id = "") {
  if (!msg || !text(msg.text)) return "";
  return `<span class="pvmsg ${esc(msg.kind || "")}"${id ? ` id="${esc(id)}"` : ""} role="status">${esc(msg.text)}</span>`;
}

/** One provider: name, status in plain words, on/off, and (on the computer) where its program is. */
export function providerRowHTML(p, { onComputer = false, config = {}, msg = null, draft, pathOpen = false, pendingOn, plain = false } = {}) {
  const id = String(p?.id || "");
  const name = text(p?.displayName) || id;
  const st = plain ? plainStatusOf(p) : statusOf(p);
  const command = plain && st.command
    ? `<details class="pvmore"><summary>Show the command</summary><div class="pvdetail">${richText(st.command)}</div></details>`
    : "";
  // A program that is not on the computer (or is too old to use) can't be
  // used whatever the stored flag says, and the server reports that flag as
  // on for every program it knows. So its switch shows off and can't be
  // moved: switching it off would be remembered, and the program would then
  // stay off after the user installs it. The stored flag is left alone.
  const absent = p?.status === "not_installed" && p?.enabled !== false;
  const blocked = absent ? (p?.needsUpdate === true ? "Update it first" : "Install it first") : "";
  // While a switch is being saved it stays where the user put it.
  const on = !absent && (typeof pendingOn === "boolean" ? pendingOn : p?.enabled !== false);
  const saved = isObj(config?.[id]) && typeof config[id].binaryPath === "string" ? config[id].binaryPath : "";
  const value = typeof draft === "string" ? draft : saved;
  // Where a program Job Hound found by itself came from, when the provider says
  // (Claude: the user's own install, or the copy built into Job Hound).
  const source = { path: "your own install", bundled: "the copy that came with Job Hound" }[p?.binarySource];
  const found = text(p?.binaryPath) ? `Found by itself${source ? ` (${source})` : ""}: ${p.binaryPath}` : "Found by itself";
  const path = onComputer
    ? `<details class="pvmore" data-pv="pathbox" data-id="${esc(id)}"${pathOpen ? " open" : ""}>
        <summary>Program location</summary>
        <div class="pvpath">
          <label>Only needed when Job Hound can't find the program. Leave it empty and Job Hound looks for it itself.
            <input class="edit" type="text" data-pv="path" data-id="${esc(id)}" value="${esc(value)}" placeholder="${esc(found)}" spellcheck="false" autocomplete="off"></label>
          <button class="btn tiny" data-pv="savepath" data-id="${esc(id)}">Save</button>
        </div>
      </details>`
    : "";
  return `<div class="pvrow" data-pv-row="${esc(id)}">
      <div class="pvtop">
        <span class="pvname">${esc(name)}</span>
        <span class="pvstatus ${st.kind}">${esc(st.label)}</span>
        <label class="switch" title="${blocked || (on ? "Switch off" : "Switch on")}"><input type="checkbox" data-pv="toggle" data-id="${esc(id)}" aria-label="Use ${esc(name)}"${on ? " checked" : ""}${blocked ? " disabled" : ""}><span class="track"></span></label>
      </div>
      ${st.detail ? `<div class="pvdetail">${richText(st.detail)}</div>` : ""}
      ${command}
      ${path}
      ${msgHTML(msg)}
    </div>`;
}

/** The list of providers, or why it could not be loaded. `state.plain`: the walk-through's words. */
export function providerListHTML(state) {
  const top = state.loadError
    ? `<div class="agnote bad pvload"><b>Couldn't check the AI programs.</b> ${esc(state.loadError)}</div>`
    : "";
  if (!state.loaded) return top || `<span class="pvmsg">Checking which AI programs are on your computer…</span>`;
  const list = arr(state.providers);
  const rows = list.length
    ? list.map(p => providerRowHTML(p, {
      onComputer: state.onComputer, config: state.config, msg: state.rowMsg?.[p?.id],
      draft: state.pathDraft?.[p?.id], pathOpen: !!state.pathOpen?.[p?.id], pendingOn: state.pendingOn?.[p?.id], plain: !!state.plain
    })).join("")
    : `<span class="pvmsg">Job Hound doesn't know any AI programs yet.</span>`;
  return `${top}<div class="pvlist">${rows}</div>`;
}

// ---------- model choices ----------

const emptyStages = () => Object.fromEntries(STAGES.map(s => [s.id, null]));

/** GET/PUT /api/models' `models`, always in the full shape. */
export function normModels(m) {
  const out = { primary: null, stages: emptyStages() };
  if (!isObj(m)) return out;
  if (isSel(m.primary)) out.primary = cleanSel(m.primary);
  if (isObj(m.stages)) for (const s of STAGES) if (isSel(m.stages[s.id])) out.stages[s.id] = cleanSel(m.stages[s.id]);
  return out;
}

function isSel(sel) { return isObj(sel) && !!text(sel.provider); }
function cleanSel(sel) { return { provider: text(sel.provider), model: text(sel.model), effort: text(sel.effort) }; }

/** The saved choice for "primary" or a stage id ({ provider, model, effort } or null). */
export function slotSelection(models, slot) {
  const m = normModels(models);
  return slot === "primary" ? m.primary : (m.stages[slot] ?? null);
}

export function sameSel(a, b) {
  if (!a || !b) return !a && !b;
  return a.provider === b.provider && a.model === b.model && (a.effort || "") === (b.effort || "");
}

/** What one control of a choice shows for a selection ("" = Choose for me / Same as above / Not set). */
export function fieldOf(sel, field) {
  if (!isSel(sel)) return "";
  return field === "provider" ? text(sel.provider) : field === "model" ? text(sel.model) : field === "effort" ? text(sel.effort) : "";
}

/** Said when the user picked something from a list that has since gone out of date. */
export const STALE = "That choice isn't offered any more, so nothing was changed. The lists have been brought up to date; pick again.";

/**
 * The three option lists for one choice, from the saved selection and the live
 * catalog. A saved choice that is no longer offered stays selected, marked
 * "(no longer available)", so nothing changes behind the user's back; `gone`
 * says which part it is.
 *   → { providers: [opt], models: [opt] | null, efforts: [opt] | null,
 *       gone: "" | "provider" | "model" | "effort" }   opt = { value, label, selected }
 * models is null when nothing is chosen; efforts is null when the model offers none.
 */
export function choiceOptions(sel, providers, { emptyLabel = "Choose for me" } = {}) {
  const all = arr(providers);
  const ready = all.filter(usable);
  const cur = isSel(sel) ? cleanSel(sel) : null;
  const out = { providers: [{ value: "", label: emptyLabel, selected: !cur }], models: null, efforts: null, gone: "" };
  for (const p of ready) out.providers.push({ value: p.id, label: text(p.displayName) || p.id, selected: !!cur && cur.provider === p.id });
  if (!cur) return out;

  const entry = ready.find(p => p.id === cur.provider);
  if (!entry) {
    // Switched off, signed out, uninstalled or unknown: show it as it was saved.
    const known = all.find(p => p?.id === cur.provider);
    const knownModel = arr(known?.models).find(m => m?.id === cur.model);
    out.gone = "provider";
    out.providers.push({ value: cur.provider, label: `${text(known?.displayName) || cur.provider} (${GONE})`, selected: true });
    out.models = [{ value: cur.model, label: text(knownModel?.displayName) || cur.model, selected: true }];
    out.efforts = cur.effort ? [{ value: cur.effort, label: cur.effort, selected: true }] : null;
    return out;
  }

  const models = arr(entry.models);
  const model = models.find(m => m?.id === cur.model);
  out.models = models.map(m => ({ value: m.id, label: text(m.displayName) || m.id, selected: !!model && m.id === model.id }));
  if (!model) {
    out.gone = "model";
    out.models.push({ value: cur.model, label: `${cur.model} (${GONE})`, selected: true });
    out.efforts = cur.effort ? [{ value: cur.effort, label: cur.effort, selected: true }] : null;
    return out;
  }

  const efforts = arr(model.efforts).map(String);
  if (!efforts.length && !cur.effort) return out;           // a model with no effort levels: no effort control
  out.efforts = efforts.map(e => ({ value: e, label: e === model.defaultEffort ? `${e} (usual)` : e, selected: e === cur.effort }));
  if (cur.effort && !efforts.includes(cur.effort)) {
    out.gone = "effort";
    out.efforts.push({ value: cur.effort, label: `${cur.effort} (${GONE})`, selected: true });
  } else if (!cur.effort) {
    out.efforts.unshift({ value: "", label: "Not set (the program decides)", selected: true });
  }
  return out;
}

/**
 * The selection after the user changed one control. Changing the program picks
 * its usual model and that model's usual effort; changing the model keeps the
 * effort when the new model has it. → { provider, model, effort } or null
 * ("Choose for me" / "Same as above").
 */
export function nextSelection(cur, field, value, providers) {
  const ready = arr(providers).filter(usable);
  const current = isSel(cur) ? cleanSel(cur) : null;
  const effortFor = (m, keep) => {
    const efforts = arr(m?.efforts).map(String);
    if (keep && efforts.includes(keep)) return keep;
    return efforts.includes(m?.defaultEffort) ? m.defaultEffort : "";
  };
  if (field === "provider") {
    if (!value) return null;
    if (current && value === current.provider) return current;
    const p = ready.find(x => x.id === value);
    if (!p) return current;                    // not offered: nothing changes
    const m = defaultModel(p);
    return { provider: p.id, model: m ? m.id : "", effort: effortFor(m, "") };
  }
  if (!current) return null;
  if (field === "model") {
    const p = ready.find(x => x.id === current.provider);
    const m = arr(p?.models).find(x => x?.id === value);
    if (!m) return current;
    return { provider: current.provider, model: m.id, effort: effortFor(m, current.effort) };
  }
  if (field === "effort") return { ...current, effort: text(value) };
  return current;
}

/** The body for PUT /api/models that saves one choice (null clears it). */
export function modelsBody(slot, sel) {
  const value = isSel(sel) ? cleanSel(sel) : null;
  return slot === "primary" ? { primary: value } : { stages: { [slot]: value } };
}

/** The body for PUT /api/providers/:id: { enabled } or { binaryPath }. */
export function providerBody(change) {
  if (typeof change?.enabled === "boolean") return { enabled: change.enabled };
  return { binaryPath: text(change?.binaryPath) };
}

/**
 * What "Choose for me" picks right now, by the runtime's own rule: the first
 * ready program and its usual model; failing that, the first signed-in program
 * that lists no models, with whatever model it uses by itself (model "").
 */
export function autoPick(providers) {
  const list = arr(providers);
  const p = list.find(usable);
  if (p) {
    const m = defaultModel(p);
    return { provider: text(p.displayName) || p.id, model: m ? (text(m.displayName) || m.id) : "" };
  }
  const bare = list.find(x => isObj(x) && x.enabled !== false && x.status === "no_models" && x.authenticated === true);
  return bare ? { provider: text(bare.displayName) || String(bare.id || ""), model: "" } : null;
}

function goneNote(o, sel, providers) {
  if (!o.gone) return "";
  const p = arr(providers).find(x => x?.id === sel?.provider);
  const pname = text(p?.displayName) || sel.provider;
  const why = o.gone === "provider"
    ? `${pname} is switched off or not ready on your computer.`
    : o.gone === "model"
      ? `${pname} no longer offers the model “${sel.model}”.`
      : `This model no longer offers the “${sel.effort}” effort.`;
  return `<div class="pvgone">The saved choice is ${GONE}: ${esc(why)} Pick another one.</div>`;
}

const optionHTML = o => `<option value="${esc(o.value)}"${o.selected ? " selected" : ""}>${esc(o.label)}</option>`;

/** The controls for one choice ("primary" or a stage id), with its message. */
export function slotHTML(slot, state) {
  const primary = slot === "primary";
  // While a choice is being saved the controls show it, not the old one.
  const pending = state.pendingSel && Object.hasOwn(state.pendingSel, slot);
  const sel = pending ? (isSel(state.pendingSel[slot]) ? cleanSel(state.pendingSel[slot]) : null) : slotSelection(state.models, slot);
  const o = choiceOptions(sel, state.providers, { emptyLabel: primary ? "Choose for me" : "Same as above" });
  const select = (field, label, opts) =>
    `<label>${label}<select id="pv-${slot}-${field}" data-pv="choice" data-slot="${slot}" data-field="${field}">${opts.map(optionHTML).join("")}</select></label>`;
  let note = goneNote(o, sel, state.providers);
  if (primary && !sel) {
    const pick = autoPick(state.providers);
    note = pick
      ? `<div class="pvnote">Right now that is <b>${esc(pick.provider)}</b>${pick.model ? ` · ${esc(pick.model)}.` : ", with its own usual model."}</div>`
      : `<div class="pvgone">No AI program is ready yet. Install one of the programs above and sign in to it, then press “Check again”.</div>`;
  }
  return `<div class="agsched pvsel">${select("provider", "AI program", o.providers)}${o.models ? select("model", "Model", o.models) : ""}${o.efforts ? select("effort", "Effort", o.efforts) : ""}</div>
    ${note}${msgHTML(state.slotMsg?.[slot], `pv-${slot}-msg`)}`;
}

/** "Model for everything" and the collapsed per-step choices. */
export function modelsAreaHTML(state) {
  const m = normModels(state.models);
  const anyStage = STAGES.some(s => m.stages[s.id]);
  const steps = STAGES.map(s => `<div class="pvstep"><div class="pvstepname">${esc(s.label)}</div><div class="pvslot" id="pv-slot-${s.id}">${slotHTML(s.id, state)}</div></div>`).join("");
  return `<div class="pvblock">
      <div class="pvh">Model for everything</div>
      <div class="pvlead">Used for every step unless you pick a different one below. “Choose for me” uses the first program that is ready.</div>
      <div class="pvslot" id="pv-slot-primary">${slotHTML("primary", state)}</div>
    </div>
    <details class="agadv pvsteps" id="pv-steps"${anyStage ? " open" : ""}>
      <summary>Use a different model for one step</summary>
      <div class="pvlead">For example a quicker model for finding roles and a stronger one for tailoring. “Same as above” uses the model for everything.</div>
      ${steps}
    </details>`;
}

// ---------- state and the requests that change it ----------

/**
 * The section's data and the calls that change it. Every call resolves (a
 * refusal becomes a message in `state`) and leaves `state` showing what the
 * server has saved, so the page re-rendered from it shows the saved value.
 */
export function createProvidersModel({ request = api, isComputer = onThisComputer } = {}) {
  const state = {
    loaded: false, loadError: "", onComputer: false,
    providers: [], config: {}, fetchedAt: "",
    models: normModels(null),
    slotMsg: {}, rowMsg: {}, pathDraft: {}, pathOpen: {}, checkMsg: null,
    // What is being saved right now, so the controls don't jump back meanwhile.
    pendingSel: {}, pendingOn: {}
  };

  // Saves made while a look is under way. A look waits for both answers, and
  // the catalog can take seconds (a program being checked), so its copy of the
  // choices or the switches may be older than a save that ended meanwhile: the
  // save's answer is kept then.
  let modelSaves = 0, configSaves = 0;

  async function load({ refresh = false } = {}) {
    const atModels = modelSaves, atConfig = configSaves;
    const [cat, mod, comp] = await Promise.allSettled([
      request(refresh ? "/api/providers?refresh=1" : "/api/providers"),
      request("/api/models"),
      isComputer()
    ]);
    if (comp.status === "fulfilled") state.onComputer = !!comp.value;
    let problem = "";
    if (cat.status === "fulfilled") {
      const found = arr(cat.value?.providers).filter(isObj);
      if (configSaves === atConfig) state.config = isObj(cat.value?.config) ? cat.value.config : {};
      else {
        // A switch was saved during this look: show it as saved, not as the
        // look found it (the next look checks it properly).
        for (const p of found) {
          const on = state.config?.[p.id]?.enabled !== false;
          if ((p.enabled !== false) !== on) { p.enabled = on; p.status = on ? "checking" : "disabled"; }
        }
      }
      state.providers = found;
      state.fetchedAt = text(cat.value?.fetchedAt);
    } else problem = errText(cat.reason);
    if (mod.status === "fulfilled") { if (modelSaves === atModels) state.models = normModels(mod.value?.models); }
    else problem = problem || errText(mod.reason);
    state.loadError = problem;
    if (!problem) state.loaded = true;
    return !problem;
  }

  // Marks the change as pending before its first await, so a caller that
  // draws right after calling shows the new value while it is saved.
  async function saveSlot(slot, sel) {
    state.pendingSel[slot] = isSel(sel) ? cleanSel(sel) : null;
    try {
      const res = await request("/api/models", { method: "PUT", body: modelsBody(slot, sel) });
      state.models = normModels(res?.models);
      modelSaves += 1;
      state.slotMsg[slot] = { text: "✓ Saved", kind: "good" };
      return true;
    } catch (err) {
      state.slotMsg[slot] = { text: errText(err), kind: "bad" };
      return false;
    } finally {
      delete state.pendingSel[slot];
    }
  }

  async function putProvider(id, change) {
    const res = await request(`/api/providers/${encodeURIComponent(id)}`, { method: "PUT", body: providerBody(change) });
    if (isObj(res?.config)) { state.config = res.config; configSaves += 1; }
    return res;
  }

  async function setEnabled(id, enabled) {
    state.pendingOn[id] = !!enabled;
    try {
      await putProvider(id, { enabled });
      const p = state.providers.find(x => x.id === id);
      // Until the next look says otherwise: off is certain, on needs checking.
      if (p) { p.enabled = enabled; p.status = enabled ? "checking" : "disabled"; }
      delete state.rowMsg[id];
      return true;
    } catch (err) {
      state.rowMsg[id] = { text: errText(err), kind: "bad" };
      return false;
    } finally {
      delete state.pendingOn[id];
    }
  }

  async function savePath(id, path) {
    try {
      await putProvider(id, { binaryPath: path });
      delete state.pathDraft[id];
      const p = state.providers.find(x => x.id === id);
      if (p && p.enabled !== false) p.status = "checking";
      state.rowMsg[id] = { text: "✓ Saved", kind: "good" };
      return true;
    } catch (err) {
      delete state.pathDraft[id];            // the field shows the saved location again
      state.rowMsg[id] = { text: errText(err), kind: "bad" };
      return false;
    }
  }

  return { state, load, saveSlot, setEnabled, savePath };
}

// ---------- the section ----------

const SECTION_HTML = `<div class="agsection pvsection" id="pv-section">
    <h3>AI providers &amp; models</h3>
    <div class="pvlead">${esc(LEAD)}</div>
    <div id="pv-providers"><span class="pvmsg">Checking which AI programs are on your computer…</span></div>
    <div class="agrow"><button class="btn tiny" id="pv-refresh" data-pv="refresh">Check again</button><span class="pvmsg" id="pv-check-status" role="status"></span></div>
    <div id="pv-models"></div>
  </div>`;

/** { html, wire(rootEl) } — the contract with agent.js. */
export function providersSection() {
  return { html: SECTION_HTML, wire: rootEl => { wireProviders(rootEl); } };
}

// ---------- keeping the keyboard focus across a redraw ----------

// Drawing a part of the section again replaces its controls, and the browser
// then drops the keyboard focus on the page itself: someone who changed a
// select with the arrow keys would have to find it again after every step.
const focusKey = el => [
  el?.id || "", el?.tagName || "", el?.dataset?.pv ?? el?.dataset?.ph ?? "", el?.dataset?.id ?? "",
  el?.dataset?.slot ?? "", el?.dataset?.field ?? "", el?.type === "radio" ? el.value : ""
].join("\u0001");

/** draw(), then give the focus back to the control that had it, if draw() replaced it. */
export function holdFocus(section, doc, draw) {
  const had = doc?.activeElement;
  const mark = had && had !== doc.body && section?.contains?.(had) ? focusKey(had) : null;
  draw();
  if (!mark) return;
  const now = doc.activeElement;
  if (now && now !== doc.body && section.contains?.(now)) return;      // it was not replaced
  const again = [...(section.querySelectorAll?.("input,select,button,summary,textarea") || [])].find(el => focusKey(el) === mark);
  again?.focus?.({ preventScroll: true });
}

// ---------- wiring ----------

// A program whose check ran out of time is still being checked in the
// background (the runtime waits 10 s, then up to a minute more). The server
// sends nothing when that check ends, so the section looks again a few times.
export const RELOOK_MS = 15000;
const RELOOKS = 4;

// Sections already wired, so wire() called twice does not attach everything twice.
const wired = new WeakMap();

/**
 * Attach the section inside rootEl and load it. The dependencies are there for
 * the tests; the page uses the defaults. Returns the model (or null when the
 * section is not in rootEl). Calling it again for the same section returns
 * the same model and attaches nothing more.
 */
export function wireProviders(rootEl, {
  request = api, isComputer = onThisComputer, events = bus, doc = globalThis.document,
  later = (fn, ms) => setTimeout(fn, ms)
} = {}) {
  const section = rootEl?.querySelector?.("#pv-section");
  if (!section) return null;
  if (wired.has(section)) return wired.get(section);
  const model = createProvidersModel({ request, isComputer });
  wired.set(section, model);
  const { state } = model;
  const find = sel => section.querySelector(sel);
  const alive = () => section.isConnected !== false && rootEl.isConnected !== false;
  let built = false;

  function renderCheck() {
    const el = find("#pv-check-status");
    if (!el) return;
    el.className = `pvmsg ${state.checkMsg?.kind || ""}`;
    el.textContent = state.checkMsg?.text || "";
  }
  function render() {
    if (!alive()) return;
    holdFocus(section, doc, () => {
      const list = find("#pv-providers");
      if (list) list.innerHTML = providerListHTML(state);
      const area = find("#pv-models");
      if (area) {
        if (!state.loaded) { area.innerHTML = ""; built = false; }
        else if (!built) { area.innerHTML = modelsAreaHTML(state); built = true; }
        else {
          // Only the controls: an open "different model for one step" stays open.
          for (const slot of SLOTS) { const el = find(`#pv-slot-${slot}`); if (el) el.innerHTML = slotHTML(slot, state); }
        }
      }
      renderCheck();
    });
    planRelook();
  }

  let relooks = 0, relookPlanned = false;
  function planRelook() {
    if (relookPlanned || relooks >= RELOOKS || !alive()) return;
    if (!state.providers.some(p => p?.timedOut === true && p?.enabled !== false)) return;
    relooks += 1;
    relookPlanned = true;
    later(() => { relookPlanned = false; reload(); }, RELOOK_MS);
  }

  // One look at a time; a request for another while one runs is folded into one more.
  let inflight = null, again = false;
  function reload() {
    if (!alive()) return Promise.resolve();
    if (inflight) { again = true; return inflight; }
    inflight = model.load().then(render, render).finally(() => {
      inflight = null;
      if (again) { again = false; reload(); }
    });
    return inflight;
  }

  // Saves run one after another, each worked out from what is saved by then.
  let queue = Promise.resolve();
  const serial = fn => (queue = queue.then(fn, fn).catch(err => { console.warn("AI providers & models:", err); }));

  section.addEventListener("change", e => {
    const t = e.target;
    const kind = t?.dataset?.pv;
    if (kind === "choice") {
      const { slot, field } = t.dataset;
      const value = String(t.value ?? "");
      serial(async () => {
        const cur = slotSelection(state.models, slot);
        const next = nextSelection(cur, field, value, state.providers);
        if (sameSel(cur, next)) {
          // The list the user picked from was out of date (the program was
          // switched off or signed out meanwhile): say so rather than
          // quietly putting the old value back, and bring the lists up to date.
          if (value !== fieldOf(cur, field)) {
            state.slotMsg[slot] = { text: STALE, kind: "bad" };
            render();
            reload();
          } else render();
          return;
        }
        state.slotMsg[slot] = { text: "Saving…", kind: "" };
        const saving = model.saveSlot(slot, next);
        render();
        const ok = await saving;
        render();
        // Refused: what the server checked against may differ from these lists.
        // Not waited for: a look can take seconds and the next save need not wait.
        if (!ok) reload();
      });
    } else if (kind === "toggle") {
      const id = t.dataset.id;
      const enabled = !!t.checked;
      serial(async () => {
        state.rowMsg[id] = { text: "Saving…", kind: "" };
        const saving = model.setEnabled(id, enabled);
        render();
        const ok = await saving;
        render();
        if (ok) reload();
      });
    }
  });

  section.addEventListener("input", e => {
    const t = e.target;
    if (t?.dataset?.pv === "path") state.pathDraft[t.dataset.id] = t.value;
  });

  // <details> "toggle" does not bubble, so listen while it travels down.
  section.addEventListener("toggle", e => {
    const t = e.target;
    if (t?.dataset?.pv === "pathbox") state.pathOpen[t.dataset.id] = !!t.open;
  }, true);

  section.addEventListener("click", e => {
    const t = e.target?.closest ? e.target.closest("[data-pv]") : e.target;
    const kind = t?.dataset?.pv;
    if (kind === "savepath") {
      const id = t.dataset.id;
      const box = t.closest ? t.closest(".pvpath") : null;
      const input = box ? box.querySelector("input") : null;
      const value = input ? input.value : (state.pathDraft[id] ?? "");
      serial(async () => {
        state.rowMsg[id] = { text: "Saving…", kind: "" };
        render();
        const ok = await model.savePath(id, value);
        render();
        if (ok) reload();
      });
    } else if (kind === "refresh") {
      if (t.disabled) return;
      t.disabled = true;                  // at once: a second tap meanwhile would start a second check
      serial(async () => {
        if (!alive()) return;
        state.checkMsg = { text: "Checking… this can take a few seconds.", kind: "" };
        renderCheck();
        const ok = await model.load({ refresh: true });
        state.checkMsg = ok ? { text: "✓ Checked just now", kind: "good" } : null;
        t.disabled = false;
        relooks = 0;
        render();
      });
    }
  });

  // Another window (or the phone) changed something: the server says so on its
  // live feed, which the app passes on as the "providers" event.
  const onFeed = () => { if (!alive()) { events?.removeEventListener?.("providers", onFeed); return; } reload(); };
  events?.addEventListener?.("providers", onFeed);
  const onVisible = () => {
    if (!alive()) { doc?.removeEventListener?.("visibilitychange", onVisible); return; }
    if (!doc.hidden) reload();
  };
  doc?.addEventListener?.("visibilitychange", onVisible);

  reload();
  return model;
}
