// The first-launch walk-through: eight steps,
// each saved as it is left, that set up the profile the searches read, the
// setup (which factors count, housing, the user's own factors, employers) and
// the weights, and switch the weekly search on at the end.
//
// When it shows: on the computer Job Hound runs on, when there is no setup
// row, no profile and no other data (a new install). With a profile, roles or
// weights and no setup row (data from before setup existed) it does not show;
// the Setup panel says setup was never reviewed. A walk-through left without "Finish later" (the window
// closed) opens again at its step. "Finish later" keeps the step and a small
// "Finish setup" bar until it is done. A paired device never shows it: the
// setup can only be changed on the computer Job Hound runs on, so a device
// says in one line when it isn't finished there.
//
// In the desktop program the first step also links to another computer's Job
// Hound (CONNECT_PATH below).
//
// Also keeps the "not-empty empty state" (#emptystate) so a fresh dashboard
// reads as "agent pending", not "broken".
//
// Nothing here fetches at import time, and it loads with no page at all.
import { modal, closeModal, alertModal, onModalReplaced } from "./modals.js";
import { getSetting, getSettingRow, updateSetting, serverHealth, onThisComputer, listDocumentFiles, connectionState, NOT_LET_IN_HERE } from "./api.js";
import { liveJobs, state, setWeights, replaceWeights, weightsChosen, matchingPreset } from "./state.js";
import { PRESETS } from "./glossary.js";
import { on, emit, esc, inTurn } from "./util.js";
import { STEPS, BUILT_IN, getSetup, hasSetupRow, refreshSetup, updateSetup } from "./setup-store.js";
import { createFactorEditor, packsHTML, togglePack, loadCatalog, loadSetupFile, errorText } from "./setup.js";
import { splitList, joinList, splitPlaces, joinPlaces, CLEARANCE_QUESTION, clearanceChoice, clearanceRadiosHTML, checkedClearance, withClearance, parseMoney } from "./profile.js";
import { createProvidersModel, providerListHTML, shownProviders, setupOffers, usable, autoPick, holdFocus, keepFresh, wireSetup } from "./providers.js";
import { getPrefs } from "./kv.js";

const $ = id => document.getElementById(id);
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);

// ---------- empty state ----------
// Also runs once as this module loads, so it must cope with no page (tests)
// and with the tracker not loaded yet.
function refreshEmptyState() {
  const el = typeof document !== "undefined" ? $("emptystate") : null;
  if (!el || !state) return;
  el.hidden = liveJobs().length > 0;
}
on("remote-change", refreshEmptyState);
on("dirty", refreshEmptyState);
refreshEmptyState();

// ---------- who sees it ----------
/** No profile at all, or only the mark the old first-run wizard left when it was skipped. */
export function profileIsEmpty(p) {
  return !isObj(p) || Object.keys(p).every(k => k === "skipped_wizard");
}

/**
 * Whether the walk-through opens, at which step, and which bar shows.
 *   { onComputer, hasRow, setup, profile, hasData } → { show, step, bar: "" | "finish" | "phone" }
 * On the computer it opens for a new install (no setup row, no profile, and
 * no roles or weights: `hasData`) and when one was left mid-way without
 * "Finish later"; after "Finish later" the bar offers to finish it. The old
 * wizard's skip mark alone counts as no profile, but not when roles or
 * weights are there too: that is data from before setup. A phone never opens
 * it; it says the computer hasn't finished setup yet.
 */
export function firstRun({ onComputer = false, hasRow = false, setup = null, profile = null, hasData = false } = {}) {
  const s = isObj(setup) ? setup : {};
  const fresh = !hasRow && profileIsEmpty(profile) && !hasData;
  const unfinished = hasRow && s.done !== true && (s.skipped === true || !!s.step);
  const at = STEPS.includes(s.step) ? s.step : "welcome";
  if (!onComputer) return { show: false, step: "", bar: fresh || unfinished ? "phone" : "" };
  if (fresh) return { show: true, step: "welcome", bar: "" };
  if (unfinished && s.skipped !== true) return { show: true, step: at, bar: "" };
  return { show: false, step: unfinished ? at : "", bar: unfinished ? "finish" : "" };
}

// ---------- what the steps save ----------
/** Done switches the search on. `agent` is also written by Job Hound itself
 *  (the time of the last search), so it is changed as stored, not replaced;
 *  a cadence chosen before is kept. */
export function switchSearchOn() {
  return updateSetting("agent", cur => {
    const a = isObj(cur) ? cur : {};
    return { ...a, enabled: true, cadence: typeof a.cadence === "string" && a.cadence ? a.cadence : "weekly" };
  });
}

/** "60-80k", "$120,000", "at least 90k", "$35/hr" → { min, target, max } a year, in dollars (zeros when none). */
export function parsePay(v) {
  // The profile's own reading (profile.js parseMoney): pay by the hour is a year at full time.
  const nums = parseMoney(v ?? "");
  if (!nums.length) return { min: 0, target: 0, max: 0 };
  const min = nums[0], max = nums[nums.length - 1];
  return { min, target: Math.round((min + max) / 2), max };
}

/** { min, max } → "$70K–$90K", "$70K", or "" when there is none. */
export function payText(pay) {
  const k = n => "$" + Math.round(Number(n) / 1000) + "K";
  const min = Number(pay?.min) || 0, max = Number(pay?.max) || 0;
  if (min && max && min !== max) return `${k(min)}–${k(max)}`;
  return min || max ? k(min || max) : "";
}

// The profile without the old wizard's skip mark (the walk-through replaces it).
const cleanProfile = p => {
  if (!isObj(p)) return {};
  const { skipped_wizard: _skip, ...rest } = p;
  return rest;
};

// A list or text field is written when it has something in it, or when the
// profile already had it (so clearing it is saved too).
function put(out, cur, key, value) {
  const empty = Array.isArray(value) ? !value.length : !value;
  if (!empty || Object.hasOwn(cur, key)) out[key] = value;
}

/** Step 2's answers on top of the stored profile; everything else in it is kept. */
export function workPatch(cur, { titles = [], pay = "", avoid = [] } = {}) {
  const out = { ...cur };
  put(out, cur, "target_titles", titles);
  if (!cur.headline && titles.length) out.headline = titles[0];
  const had = cur.target_total_comp_usd;
  if (pay && pay === payText(had)) out.target_total_comp_usd = had;
  else if (pay) out.target_total_comp_usd = parsePay(pay);
  else if (had) out.target_total_comp_usd = { min: 0, target: 0, max: 0 };
  put(out, cur, "avoid", avoid);
  return out;
}

const REMOTE = "remote OK";
// The "remote OK" note in locations.constraints, added or taken out; the rest
// of what the user wrote there stays. Only that exact note means remote roles
// count: "no remote work" mentions remote too, and must not tick the box.
const notes = constraints => String(constraints || "").split(/\s*;\s*/).map(x => x.trim()).filter(Boolean);
export const remoteOK = constraints => notes(constraints).some(x => /^remote ok$/i.test(x));
function withRemote(constraints, remote) {
  const parts = notes(constraints).filter(x => !/^remote ok$/i.test(x));
  if (remote) parts.push(REMOTE);
  return parts.join("; ");
}

/** Step 3's answers on top of the stored profile. `clearance` is "yes", "no", "" (rather not say) or undefined (not asked). */
export function wherePatch(cur, { home = "", places = [], remote = false, move = true, clearance } = {}) {
  const out = { ...cur };
  put(out, cur, "based_in", home);
  out.open_to_relocation = !!move;
  const L = isObj(cur.locations) ? cur.locations : {};
  const named = places.some(w => /remote/i.test(w));
  out.locations = { ...L, preferred: places.filter(w => !/remote/i.test(w)), constraints: withRemote(L.constraints, remote || named) };
  return withClearance(out, clearance);
}

// ---------- the walk-through ----------
export const DONE_TITLE = "You're set";
export const DONE_TEXT = "Finish switches on the weekly search. Your agent's first search starts as soon as an AI provider is connected — see AI providers & models in Agent. " +
  "After that it searches every week while Job Hound is running on your computer, and its finds appear here, scored and sourced. " +
  "Change any of this later in Agent → Setup, and add roles yourself with Add role.";

const TITLES = {
  welcome: "Welcome to Job Hound", work: "The work you want", where: "Where you live and work",
  factors: "What matters to you", employers: "Employers", ai: "Connect an AI", resume: "Your resume", done: DONE_TITLE
};
const SHORT = { welcome: "Welcome", work: "Work", where: "Where", factors: "Factors", employers: "Employers", ai: "AI", resume: "Resume", done: "Done" };

const WEIGH = [
  ["balanced", "Balanced", "A bit of everything."],
  ["location", "Location first", "Living costs, schools and getting around count most."],
  ["career", "Career first", "Growth and what the job leads to count most."],
  ["comp", "Pay first", "Pay counts most."],
  ["self", "I'll set these myself", "Priorities opens when you finish."],
  ["keep", "Keep the weights I have", "Nothing changes."]
];

const PHONE_LINE = "Setup isn't finished yet. Finish it on the computer Job Hound runs on; it can't be changed from this device.";

// For someone who has Job Hound on another computer already: the desktop
// program can open that one here instead. It says so in the page of this
// computer's own Job Hound (window.__JH_DESKTOP__), and catches a visit to
// this address to open its own page for it. The server has no such address,
// so the link is there only when the program said it can. Later on, the same
// thing is in the menu of the program's icon by the clock.
const CONNECT_PATH = "/desktop/connect";
const canConnect = () => globalThis.__JH_DESKTOP__?.connect === true;

// The open walk-through, or null:
// { step, catalog, profile, editor, weigh, appliedWeigh, hadWeights, snapshot,
//   packs, ai, busy, replaced, connect }
let wt = null;
// What the last check found: { computer, profile, hasData }; the bar needs it.
let seen = null;

const live = () => !!wt && typeof document !== "undefined" && !!$("wt");
const say = (id, text) => { const el = $(id); if (el) el.textContent = text; };

function showErr(text, field) {
  say("wt-err", text || "");
  const el = field ? $(field) : null;
  if (el && typeof el.focus === "function") el.focus();
}

function setButtons(disabled) {
  for (const id of ["wt-next", "wt-back", "wt-later"]) { const b = $(id); if (b) b.disabled = disabled; }
}

function initialWeigh() {
  if (!weightsChosen()) return "balanced";
  const m = matchingPreset(PRESETS);
  return m && m.kind === "builtin" ? m.id : "keep";
}

/** The names of the AI programs a search can use now: the ready ones, else the one “Choose for me” falls back on. */
function connectedNames(providers) {
  const ready = providers.filter(usable).map(p => p.displayName || p.id);
  const last = ready.length ? null : autoPick(providers);
  return last ? [last.provider] : ready;
}

/** The line above step 6's list: which AI programs are ready, or what to do next. `state`: the providers model's. */
export function aiSummaryHTML(state) {
  const ready = connectedNames(state.providers);
  if (ready.length) return `<b>${esc(ready.join(", "))}</b> ${ready.length === 1 ? "is" : "are"} connected and ready. That is all this step needs: press Next.`;
  if (!shownProviders(state).length) return "No AI program was found on this computer. Install one of the three named above and connect it to your plan, then press Check again.";
  const offers = setupOffers(state);
  if (offers.running) return "None is ready yet. The line of the one you started says what happens now, and changes by itself.";
  if (offers.any) return "None is ready yet. Press the button beside the one your plan is with, and do what its line says until it says Ready.";
  return "None is ready yet. Each one below says what it needs; press Check again once it is done.";
}

// ---------- each step's page ----------
const BODY = {
  welcome: () => `<p>Job Hound finds job openings that fit you, scores each one on what matters to you, and helps you apply.</p>
    <p>Your data is kept on this computer; what your AI reads is sent to the AI service you connect. The searching and scoring run on your own AI subscription, the one you already pay for.</p>
    <p>It takes about five minutes. Each step is saved when you leave it, and “Finish later” keeps your place.</p>
    <div class="wtfile"><p><b>Have a setup file?</b> Load it to bring your factors, housing and employers from another computer.</p>
      <div class="agrow"><button class="btn" type="button" id="wt-load">Load a setup file</button>
        <input type="file" id="wt-file" accept=".json,application/json" aria-label="Setup file to load" hidden>
        <span class="hint" id="wt-filemsg" role="status"></span></div></div>${wt.connect ? `
    <p class="wtconnect"><a href="${CONNECT_PATH}" id="wt-connect">I already use Job Hound on another computer</a> <span class="hint">(this computer can then show the same list)</span></p>` : ""}`,

  work: () => {
    const p = wt.profile;
    return `<label class="wtlabel" for="wt-titles"><b>Job titles you want</b> <span class="hint">(needed; separate them with commas)</span></label>
      <textarea class="edit" id="wt-titles" rows="2" placeholder="e.g. operations analyst, project coordinator">${esc(joinList(p.target_titles))}</textarea>
      <label class="wtlabel" for="wt-pay"><b>Pay that makes a move worth it</b> <span class="hint">(optional; rough is fine. It scores pay, and goes to your AI program only if you let the apply step answer salary questions with it)</span></label>
      <input class="edit" id="wt-pay" value="${esc(payText(p.target_total_comp_usd))}" placeholder="e.g. $70–90K, or at least 60K" autocomplete="off">
      <label class="wtlabel" for="wt-avoid"><b>Hard noes</b> <span class="hint">(optional; roles with these are left out)</span></label>
      <textarea class="edit" id="wt-avoid" rows="2" placeholder="e.g. night shifts, commission-only pay, more than 20% travel">${esc(joinList(p.avoid))}</textarea>`;
  },

  where: () => {
    const p = wt.profile;
    const L = isObj(p.locations) ? p.locations : {};
    const remote = remoteOK(L.constraints);
    return `<label class="wtlabel" for="wt-home"><b>Where you live now</b> <span class="hint">(optional; living costs elsewhere are compared with it)</span></label>
      <input class="edit" id="wt-home" value="${esc(p.based_in || "")}" placeholder="your city, two-letter state" autocomplete="off">
      <label class="wtlabel" for="wt-places"><b>Where you'd work</b> <span class="hint">(cities or regions, separated by semicolons or commas)</span></label>
      <textarea class="edit" id="wt-places" rows="2" placeholder="the cities you'd work in">${esc(joinPlaces(L.preferred))}</textarea>
      <label class="check" for="wt-remote"><input type="checkbox" id="wt-remote"${remote ? " checked" : ""}> Remote roles count too</label>
      <label class="check" for="wt-move"><input type="checkbox" id="wt-move"${p.open_to_relocation === false ? "" : " checked"}> I'm open to moving for the right role</label>
      <fieldset class="pfask"><legend>${esc(CLEARANCE_QUESTION)} <span class="hint">(optional)</span></legend>
        <div class="pfradios">${clearanceRadiosHTML("wtClear", clearanceChoice(p))}</div></fieldset>
      <p class="hint">Location research covers U.S. cities for now.</p>`;
  },

  factors: () => {
    const choices = WEIGH.filter(([id]) => id !== "keep" || wt.hadWeights)
      .map(([id, label, what]) => `<label class="check" for="wt-weigh-${id}"><input type="radio" name="wt-weigh" id="wt-weigh-${id}" value="${id}"${wt.weigh === id ? " checked" : ""}> <b>${esc(label)}</b> <span class="hint">${esc(what)}</span></label>`).join("");
    return `<p class="hint">Every role gets a 1–10 score on each factor that is on. Switch off what doesn't matter to you, and add your own.</p>
      <div id="wt-factors"></div>
      <fieldset class="wtweigh"><legend>How to weigh them</legend>${choices}</fieldset>
      <p class="hint">You can fine-tune each weight in Priorities at any time.</p>`;
  },

  employers: () => `<p>Starter packs add employers' job boards to every search. All are off until you pick them.</p>
    <div id="wt-packs">${packsHTML(wt.catalog.packs, wt.packs, { prefix: "wt" })}</div>`,

  ai: () => `<p>Job Hound does its searching and scoring with an AI program on this computer that runs on your own plan: Claude Code for a Claude plan, OpenAI's Codex for a ChatGPT plan, Google's Antigravity for a Google AI plan. One is enough: pick the one your plan is with, and its line below says what it still needs. You can do this now or later.</p>
    <div id="wt-aisum" class="agnote" role="status"></div>
    <div id="wt-ai"><span class="pvmsg">Looking for AI programs on this computer…</span></div>
    <div class="agrow"><button class="btn tiny" type="button" id="wt-aicheck">Check again</button>
      <button class="btn tiny" type="button" id="wt-aipanel">Open AI providers &amp; models</button></div>
    <p class="hint">Not needed to carry on: searches wait until one is connected.</p>`,

  resume: () => `<p>Your agent reads your resume or CV to judge how well each role fits you, and tailors a copy for each application. A <b>.docx</b> is best: tailoring edits it in place, so the layout survives.</p>
    <p>Add one now, or later in Agent.</p>
    <div class="agrow"><button class="btn" type="button" id="wt-docbtn">Upload a resume or CV</button>
      <input type="file" id="wt-doc" accept=".pdf,.doc,.docx" aria-label="Resume or CV to upload" hidden>
      <span class="hint" id="wt-docmsg" role="status"></span></div>
    <div class="hint" id="wt-docs"></div>`,

  done: () => {
    const p = wt.profile;
    const s = getSetup();
    const L = isObj(p.locations) ? p.locations : {};
    const where = [...(Array.isArray(L.preferred) ? L.preferred : []), remoteOK(L.constraints) ? "remote" : ""].filter(Boolean).join(", ");
    const weigh = (WEIGH.find(([id]) => id === wt.weigh) || WEIGH[0])[1];
    const packs = wt.catalog.packs.filter(x => s.packs.includes(x.id)).map(x => x.label);
    const rows = [
      ["Looking for", joinList(p.target_titles) || "No job titles yet: add them in Profile"],
      ["Pay", payText(p.target_total_comp_usd) || "Not given"],
      ["Where", where || "Not given"],
      ["Living in", p.based_in || "Not given"],
      ["Switched off", BUILT_IN.filter(b => s.off.includes(b.key)).map(b => b.label).join(", ") || "Nothing"],
      ["Your own factors", s.custom.map(c => c.label).join(", ") || "None"],
      ["Weights", weigh],
      ["Employers", packs.join(", ") || "No packs: the open web only"]
    ];
    if (typeof wt.aiReady === "string") rows.push(["AI", wt.aiReady || "None connected yet: searches wait until one is"]);
    return `<dl class="wtsum">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl><p>${esc(DONE_TEXT)}</p>`;
  }
};

function frameHTML() {
  const i = STEPS.indexOf(wt.step);
  const dots = STEPS.map((s, n) => `<li class="${n < i ? "past" : n === i ? "now" : ""}"${n === i ? ' aria-current="step"' : ""}>${SHORT[s]}</li>`).join("");
  return `<div class="wt" id="wt">
    <button class="wtclose" type="button" id="wt-close" aria-label="Finish later" title="Finish later">✕</button>
    <p class="wtprog" id="wt-prog">Step ${i + 1} of ${STEPS.length}</p>
    <ol class="wtsteps" aria-label="Steps">${dots}</ol>
    <h2 id="wt-h" tabindex="-1">${esc(TITLES[wt.step])}</h2>
    <div class="wtbody">${BODY[wt.step]()}</div>
    <p class="wterr" id="wt-err" role="alert"></p>
    <div class="modalactions wtactions">
      <button class="btn ghost" type="button" id="wt-later">Finish later</button>
      <span class="spacer"></span>
      ${i > 0 ? `<button class="btn" type="button" id="wt-back">Back</button>` : ""}
      <button class="btn primary" type="button" id="wt-next">${wt.step === "done" ? "Finish" : i === 0 ? "Start" : "Next"}</button>
    </div></div>`;
}

function draw() {
  stopAI();
  // Its own next step is not "another dialog": forget the hook before drawing it.
  onModalReplaced(null);
  modal(frameHTML(), { wide: true });
  onModalReplaced(onReplaced);
  wire();
  // Each step's heading takes the focus, so a screen reader says where you are.
  const h = $("wt-h");
  if (h && typeof h.focus === "function") h.focus();
}

// ---------- leaving a step ----------
// This step's fields → what to save. Going forward, what the step needs must
// be there; going back or finishing later saves what is there.
// → { ok, error?, field?, profile?(cur) → next, setup?: patch }
function readStep(step, strict) {
  const val = id => String($(id)?.value ?? "");
  switch (step) {
    case "work": {
      const titles = splitList(val("wt-titles"));
      const pay = val("wt-pay").trim();
      if (strict && !titles.length) return { ok: false, error: "Add at least one job title: it's what your agent searches for.", field: "wt-titles" };
      if (strict && pay && !parsePay(pay).max) {
        return { ok: false, error: "Job Hound couldn't read a pay figure there. Try “$70–90K” or “at least 60K”, or leave it empty.", field: "wt-pay" };
      }
      const avoid = splitList(val("wt-avoid"));
      return { ok: true, profile: cur => workPatch(cur, { titles, pay, avoid }) };
    }
    case "where": {
      if (!$("wt-home")) return { ok: true };
      const answers = {
        home: val("wt-home").trim(), places: splitPlaces(val("wt-places")),
        remote: !!$("wt-remote")?.checked, move: !!$("wt-move")?.checked, clearance: checkedClearance("wtClear")
      };
      return { ok: true, profile: cur => wherePatch(cur, answers) };
    }
    case "factors": {
      if (strict && wt.editor && wt.editor.busy()) {
        return { ok: false, error: "Save or cancel the factor you're adding first.", field: "fe-label" };
      }
      for (const [id] of WEIGH) if ($(`wt-weigh-${id}`)?.checked) wt.weigh = id;
      // The changes made in this step, made on the setup Job Hound holds when
      // it is saved, not on the copy the step opened with (another window or
      // the import command may have saved one since).
      const editor = wt.editor;
      return { ok: true, setup: editor ? cur => editor.patchOver(cur) : {} };
    }
    case "employers":
      return { ok: true, setup: { packs: [...wt.packs] } };
    default:
      return { ok: true };
  }
}

async function saveProfile(change) {
  const saved = await inTurn("setting:profile", () => updateSetting("profile", cur => {
    const base = cleanProfile(cur);
    const next = change(base);
    // Nothing changed and nothing to tidy: write nothing.
    if (JSON.stringify(next) === JSON.stringify(base) && !(isObj(cur) && Object.hasOwn(cur, "skipped_wizard"))) return undefined;
    return next;
  }));
  wt.profile = cleanProfile(saved);
  if (seen) seen.profile = saved;
  emit("profile-saved", saved);
}

// A template chosen in step 4 sets the built-in factors' weights (the user's
// own keep theirs), once per choice, and only going forward from step 4: Back
// and Finish later change no weights. "Keep the weights I have" (offered
// whenever there were weights before the walk-through opened) puts back the
// weights it opened with. The page draws itself again on "remote-change" as
// it does for weights from elsewhere.
function applyWeights() {
  const id = wt.weigh;
  if (id === wt.appliedWeigh) return;
  if (id === "keep" && wt.snapshot) replaceWeights(wt.snapshot);
  else if (PRESETS[id]) setWeights(PRESETS[id]);
  else return;      // "I'll set these myself": as they are
  wt.appliedWeigh = id;
  emit("remote-change");
}

/**
 * Leave the step for `to` (a step) or "later" (Finish later). → true when it
 * left. `replaced`: another dialog is taking the walk-through's place
 * (onReplaced); what the step holds is saved as Finish later, and that other
 * dialog stays.
 */
async function leave(to, { replaced = false } = {}) {
  if (!wt || wt.busy) return false;
  const mine = wt;
  const later = to === "later";
  const from = wt.step;
  const forward = !later && STEPS.indexOf(to) > STEPS.indexOf(from);
  showErr("");
  // A factor form still open in step 4 is saved as Save factor would save it.
  // One that can't be saved stops Back and Finish later too (closing would
  // lose what was typed), except when another dialog takes the place.
  if (from === "factors" && wt.editor && wt.editor.busy() && !wt.editor.saveForm() && !replaced) {
    showErr("Save or cancel the factor you're adding first.");
    return false;
  }
  const read = readStep(from, forward);
  if (!read.ok) { showErr(read.error, read.field); return false; }
  wt.busy = true;
  setButtons(true);
  // Another dialog took the walk-through's place while this was saving.
  const gone = () => wt !== mine || mine.replaced;
  try {
    if (read.profile) await saveProfile(read.profile);
    if (from === "factors" && forward) applyWeights();
    const patch = read.setup;
    await updateSetup(cur => ({ ...(typeof patch === "function" ? patch(cur) : patch || {}), step: later ? from : to, skipped: later }));
    if (from === "factors" && mine.editor) mine.editor.saved();
  } catch (err) {
    if (gone()) { leftBehind(mine); return true; }
    if (later) {
      // Closing is what was asked for; say what wasn't kept.
      closeWalk();
      alertModal("Setup wasn't saved", `${errorText(err)} The walk-through opens again where it was when Job Hound can save it.`);
      return true;
    }
    wt.busy = false;
    setButtons(false);
    showErr(errorText(err));
    return false;
  }
  if (gone()) {
    // It moved on to `to` but has no dialog now: keep it as Finish later, so
    // the bar offers to come back rather than nothing at all.
    if (!later) { try { await updateSetup({ skipped: true }); } catch { /* it opens at its step next time */ } }
    leftBehind(mine);
    return true;
  }
  if (later) { closeWalk(); return true; }
  wt.busy = false;
  wt.step = to;
  draw();
  return true;
}

async function finish() {
  if (!wt || wt.busy) return;
  const mine = wt;
  showErr("");
  wt.busy = true;
  setButtons(true);
  try {
    await switchSearchOn();
    await updateSetup({ done: true, skipped: false, step: "done" });
  } catch (err) {
    if (wt !== mine || mine.replaced) { leftBehind(mine); return; }
    wt.busy = false;
    setButtons(false);
    showErr(errorText(err));
    return;
  }
  if (wt !== mine || mine.replaced) { leftBehind(mine); return; }
  const self = wt.weigh === "self";
  closeWalk();
  if (self) openPriorities();
}

// Another dialog is opening over the walk-through (a message from elsewhere
// in the app, a panel opened from the page): that is Finish later, so what
// this step holds is saved and the "Finish setup" bar offers to come back.
// Runs before the other dialog's HTML goes in, so this step's fields can
// still be read. While a save is under way, that save finishes the job.
function onReplaced() {
  if (!wt) return;
  wt.replaced = true;
  if (!wt.busy) leave("later", { replaced: true });
}

// The walk-through lost its dialog to another one: forget it (the other
// dialog stays open) and show the bar.
function leftBehind(mine) {
  stopAI();
  if (wt === mine) wt = null;
  drawBar();
}

// "I'll set these myself": open ⚖ Priorities (events.js opens it on its button).
function openPriorities() {
  const panel = $("wpanel");
  if (panel && panel.classList.contains("open")) return;
  const btn = $("wbtn");
  if (btn && typeof btn.click === "function") btn.click();
}

function closeWalk() {
  stopAI();
  wt = null;
  closeModal();
  drawBar();
}

// ---------- wiring a step ----------
function click(id, fn) { const el = $(id); if (el) el.addEventListener("click", fn); }

function wire() {
  const i = STEPS.indexOf(wt.step);
  click("wt-next", () => (wt.step === "done" ? finish() : leave(STEPS[i + 1])));
  click("wt-back", () => leave(STEPS[i - 1]));
  click("wt-later", () => leave("later"));
  click("wt-close", () => leave("later"));
  const step = wt.step;
  if (step === "welcome") wireWelcome();
  if (step === "factors") {
    // No keys here: they matter in the Setup panel, not on a first run.
    wt.editor ||= createFactorEditor({ setup: getSetup(), catalog: wt.catalog, showKeys: false });
    wt.editor.mount($("wt-factors"));
  }
  if (step === "employers") {
    $("wt-packs").addEventListener("change", e => {
      const t = e.target;
      if (!t || !t.dataset || !t.dataset.pack) return;
      wt.packs = togglePack(wt.packs, t.dataset.pack, !!t.checked, wt.catalog.packs);
    });
  }
  if (step === "ai") wireAI();
  if (step === "resume") wireResume();
}

function wireWelcome() {
  click("wt-load", () => $("wt-file").click());
  $("wt-file").addEventListener("change", async e => {
    const input = (e && e.target) || $("wt-file");
    const f = input.files && input.files[0];
    if (!f || !wt) return;
    showErr("");
    say("wt-filemsg", "Loading…");
    // Saved at this step, so the walk-through opens here again if the window closes.
    const res = await loadSetupFile(f, { ...getSetup(), step: wt.step, skipped: false });
    try { input.value = ""; } catch { /* the name may stay; no harm */ }
    if (!wt) return;
    if (!res.ok) { say("wt-filemsg", ""); showErr(res.error); return; }
    wt.editor = null;
    wt.packs = [...getSetup().packs];
    say("wt-filemsg", `Loaded ${f.name || "the file"}: the next steps start from its choices.`);
  });
}

// Step 6 keeps its list up to date while it is open, as ⚙ Agent does
// (keepFresh): what a program's button started, here or in another window,
// shows by itself as it moves on. stopAI() takes the listeners away when the
// step is left, whichever way.
let stopAI = () => {};

function wireAI() {
  const model = createProvidersModel();
  wt.ai = model;
  const mine = wt;
  const list = $("wt-ai");
  const alive = () => wt === mine && wt.step === "ai" && $("wt-ai") === list;
  let said = "";
  const drawAI = () => {
    if (!alive()) return;
    // The program locations belong in ⚙ Agent; here only what is found, its
    // switch and its button. In plain words: "connect", with any command
    // behind "Show the command".
    holdFocus(list, document, () => { list.innerHTML = providerListHTML({ ...model.state, locations: false, plain: true }); });
    const sum = $("wt-aisum");
    if (!sum) return;
    // Nothing could be read yet: the list says why.
    if (!model.state.loaded) { sum.textContent = ""; return; }
    wt.aiReady = connectedNames(model.state.providers).join(", ");
    // Written only when it says something else: it is read out each time.
    const now = aiSummaryHTML(model.state);
    if (now !== said) sum.innerHTML = said = now;
  };
  const fresh = keepFresh({ model, draw: drawAI, alive });
  const { look } = fresh;
  look();
  stopAI = () => { fresh.stop(); stopAI = () => {}; };
  wireSetup(list, { model, draw: drawAI, look });
  const checked = () => { drawAI(); fresh.checked(); };
  click("wt-aicheck", () => { said = ""; say("wt-aisum", "Checking…"); model.load({ refresh: true }).then(checked, checked); });
  list.addEventListener("change", async e => {
    const t = e.target;
    if (!t || !t.dataset || t.dataset.pv !== "toggle" || !t.dataset.id) return;
    const pending = model.setEnabled(t.dataset.id, !!t.checked);
    drawAI();
    await pending;
    drawAI();
    if (t.checked) look();
  });
  click("wt-aipanel", async () => {
    if (!(await leave("later"))) return;
    try { (await import("./agent.js")).openAgentPanel({ section: "providers" }); } catch (err) { alertModal("Couldn't open Agent", errorText(err)); }
  });
}

function wireResume() {
  const mine = wt;
  const listDocs = async () => {
    let files = [];
    try { files = await listDocumentFiles(""); } catch { return; }
    if (wt !== mine || !$("wt-docs")) return;
    const src = getPrefs().sources || {};
    const mark = name => (src.resume === name ? " (your resume)" : src.cv === name ? " (your CV)" : "");
    $("wt-docs").textContent = files.length ? `In your documents: ${files.map(f => f.name + mark(f.name)).join(", ")}.` : "";
  };
  listDocs();
  click("wt-docbtn", () => $("wt-doc").click());
  $("wt-doc").addEventListener("change", async e => {
    const input = (e && e.target) || $("wt-doc");
    const f = input.files && input.files[0];
    if (!f) return;
    showErr("");
    say("wt-docmsg", `Uploading ${f.name}…`);
    try {
      const { uploadDocument } = await import("./agent.js");
      const marked = await uploadDocument(f);
      say("wt-docmsg", `Uploaded ${f.name}${marked ? `, marked as your ${marked === "cv" ? "CV" : "resume"}` : ""}.`);
      listDocs();
    } catch (err) {
      say("wt-docmsg", "");
      showErr(errorText(err));
    }
    try { input.value = ""; } catch { /* the name may stay; no harm */ }
  });
}

// Escape and a click beside the dialog are "Finish later" while the
// walk-through is open. Caught before events.js closes the dialog, which
// would lose the step. With a factor form open in step 4, Escape closes that
// form instead, as it would any small form, and the walk-through stays.
function onKeyCapture(e) {
  if (e.key !== "Escape" || !live()) return;
  e.stopPropagation();
  if (typeof e.preventDefault === "function") e.preventDefault();
  if (wt.step === "factors" && wt.editor && wt.editor.busy()) { wt.editor.cancelForm(); return; }
  leave("later");
}
function onClickCapture(e) {
  if (!live() || !e.target || e.target.id !== "overlay") return;
  e.stopPropagation();
  leave("later");
}
function listen() {
  if (typeof document === "undefined") return;
  document.removeEventListener("keydown", onKeyCapture, true);
  document.removeEventListener("click", onClickCapture, true);
  document.addEventListener("keydown", onKeyCapture, true);
  document.addEventListener("click", onClickCapture, true);
}

/**
 * Open the walk-through: at `step`, at the stored step, or from the start
 * (`again`). Only on the computer Job Hound runs on. → true when it opened.
 */
export async function startWalkthrough({ step = "", again = false } = {}) {
  let computer = false;
  try { computer = await onThisComputer(); } catch { computer = false; }
  if (!computer) {
    // On the computer but not let in (any more): nothing here could be saved.
    // Say how to get back in rather than do nothing.
    if (connectionState() === "locked") alertModal("Setup", NOT_LET_IN_HERE);
    drawBar();
    return false;
  }
  // What Job Hound holds now (the import command or another window may have
  // saved a setup since this page last read one), not this page's copy.
  try { await refreshSetup(); } catch { /* the copy this browser keeps */ }
  const s = getSetup();
  const at = again ? "welcome" : STEPS.includes(step) ? step : STEPS.includes(s.step) ? s.step : "welcome";
  const [catalog, profile] = await Promise.all([loadCatalog(), getSetting("profile").catch(() => null)]);
  const weigh = initialWeigh();
  const had = weightsChosen();
  wt = {
    step: at, catalog, profile: cleanProfile(profile), editor: null, weigh,
    appliedWeigh: weigh === "keep" || had ? weigh : "",
    // The weights it opened with, for "Keep the weights I have".
    hadWeights: had, snapshot: had ? structuredClone(state.weights) : null,
    packs: [...s.packs], ai: null, busy: false, replaced: false,
    // Reached only on the computer Job Hound runs on (checked above).
    connect: canConnect()
  };
  if (!seen) seen = { computer: true, profile, hasData: false };
  listen();
  draw();
  drawBar();
  return true;
}

// ---------- the "Finish setup" bar ----------
function drawBar() {
  const bar = typeof document !== "undefined" ? $("setupbar") : null;
  if (!bar || !seen) return;
  const g = firstRun({ onComputer: seen.computer, hasRow: hasSetupRow(), setup: getSetup(), profile: seen.profile, hasData: !!seen.hasData });
  const show = !!g.bar && !live();
  bar.hidden = !show;
  if (!show) { bar.innerHTML = ""; return; }
  if (g.bar === "phone") { bar.innerHTML = `<span>${esc(PHONE_LINE)}</span>`; return; }
  bar.innerHTML = `<span>Setup isn't finished yet. What you chose so far is saved.</span> <button class="btn sm primary" type="button" id="setupbar-go">Finish setup</button>`;
  click("setupbar-go", () => { startWalkthrough({ step: getSetup().step }); });
}
on("setup", drawBar);
// A setup saved elsewhere while the walk-through is open shows in step 4 at
// once, with the changes made there on top.
on("setup", () => { if (wt && wt.editor) wt.editor.rebase(getSetup()); });

// ---------- when it opens ----------
// Runs once Job Hound has answered (sync.js emits "session" then), and on two
// timers in case that happened before this module loaded. A failed check (Job
// Hound not reachable yet, a phone not paired yet) tries again next time.
// `recheck` looks again even after a check that worked.
let checked = false;
let checking = null;
export function maybeOnboard({ recheck = false } = {}) {
  if (recheck) checked = false;
  if (checked) return Promise.resolve();
  if (checking) return checking;
  checking = (async () => {
    try {
      const h = await serverHealth(true);
      if (!h) return;
      const computer = !!h.trusted;
      const [profile] = await Promise.all([getSetting("profile"), refreshSetup()]);
      // Roles or weights with no setup row and no profile (only the old
      // wizard's skip mark) are data from before setup, not a new install.
      // A weights row is asked for only then: the new app writes none until
      // the user chooses.
      const hasData = !hasSetupRow() && profileIsEmpty(profile) &&
        (liveJobs().length > 0 || weightsChosen() || !!(await getSettingRow("weights").catch(() => null)));
      seen = { computer, profile, hasData };
      checked = true;
      const g = firstRun({ onComputer: computer, hasRow: hasSetupRow(), setup: getSetup(), profile, hasData });
      if (g.show && !live()) await startWalkthrough({ step: g.step });
      else drawBar();
    } catch { /* tried again on the next session or timer */ }
    finally { checking = null; }
  })();
  return checking;
}
on("session", () => { maybeOnboard(); });
setTimeout(() => { maybeOnboard(); }, 1500);
setTimeout(() => { maybeOnboard(); }, 5000);
