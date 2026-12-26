// "AI providers & models" — the Agent panel section that says which AI
// program on the computer does the work, and which of its models each step
// uses. It talks to the server Job Hound runs on:
//
//   GET /api/providers[?refresh=1] → { providers, models, fetchedAt, config, setup? }
//   PUT /api/providers/:id           { enabled } | { binaryPath }  → { id, config }
//   POST /api/providers/:id/setup    { action: "install" | "update" | "signin" } → { id, setup }
//                                    (setup null: nothing to do, it is there already)
//   DELETE /api/providers/:id/setup  → { id, setup: null }
//   POST /api/providers/:id/setup/code { code } → { id }
//   GET /api/models                  → { models: { primary, stages } }
//   PUT /api/models                  { primary } | { stages: { <stage>: … } } → { models }
//
// providersSection() → { html, wire(rootEl) }. agent.js puts `html` in the
// panel and calls wire() once it is on the page; from then on the section
// loads and refreshes itself. Everything that turns the server's JSON into
// HTML or into a request body is a plain function (tested in Node without a
// DOM); wire() only attaches listeners. Nothing here runs at import time.
//
// The walk-through's "Connect an AI" (onboarding.js) draws the same list and
// listens to it with the same wireSetup(), and keeps it up to date with the
// same keepFresh().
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

const LEAD = "Job Hound does its work with an AI program on your computer, on the plan you already pay for. One is enough. With more than one, pick below which does the work.";
const GONE = "no longer available";
// A check that ran out of time: it goes on in the background, and the page looks again (keepFresh).
const SLOW = "It is slow to answer, as a program can be the first time. This page looks again by itself. If it still says this in a few minutes, press “Check again”.";
// What a phone or another computer is told where this one has a button.
const ELSEWHERE = "on the computer Job Hound runs on, in Agent there.";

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
      if (p?.timedOut === true) return { label: "Couldn't check yet", kind: "warn", detail: SLOW };
      return { label: "Couldn't check", kind: "bad", detail: err || "Press “Check again” to try once more." };
  }
}

// The walk-through's words for the same states (plainStatusOf): "connect"
// rather than "sign in", and what to do next in a sentence. The program's own
// hint (a command to run) is kept, behind "Show the command", and what went
// wrong with a check behind "Details".
const PLAIN = {
  ready: () => ({ label: "Ready", kind: "good", detail: "Connected. Nothing more to do here." }),
  update: () => ({ label: "Needs an update", kind: "warn", detail: "It is too old for Job Hound. Update it, then press “Check again”." }),
  not_installed: () => ({ label: "Not installed", kind: "", detail: "Install it, open it once and connect it to your plan, then press “Check again”." }),
  auth_required: () => ({ label: "Installed, not connected yet", kind: "warn", detail: "Open it once and connect it to your plan, then press “Check again”." }),
  no_models: () => ({ label: "Connected, no models listed", kind: "warn", detail: "It lists no models yet. Job Hound still uses it when no other program is ready." }),
  installed: () => ({ label: "Installed, not checked yet", kind: "", detail: "Press “Check again” to see whether it is connected." })
};

/** statusOf in the walk-through's plain words → { label, kind, detail, command, problem } (the last two: raw text, or ""). */
export function plainStatusOf(p) {
  const st = statusOf(p);
  const status = p?.enabled === false ? "disabled" : String(p?.status || "");
  const err = text(p?.error);
  const hint = status === "auth_required" ? text(p?.loginHint) : status === "not_installed" ? text(p?.installHint) : "";
  const command = [err, hint].filter(Boolean).filter((x, i, all) => !all.some((o, j) => j < i && o.includes(x))).join(" ");
  if (status === "not_installed") return { ...(p?.needsUpdate === true ? PLAIN.update() : PLAIN.not_installed()), command, problem: "" };
  if (PLAIN[status]) return { ...PLAIN[status](), command: status === "auth_required" ? command : "", problem: "" };
  if (status === "disabled" || status === "checking") return { ...st, command: "", problem: "" };
  return { ...st, detail: p?.timedOut === true ? st.detail : "Press “Check again” to try once more.", command: "", problem: err };
}

// ---------- Install, Update and Sign in ----------

// What a button can start: its label, what the row says while it runs, and
// what the person has to do meanwhile.
const SETUP = Object.freeze({
  install: { label: "Install", running: "Installing… this can take a few minutes.", meanwhile: "Nothing to do until it is done. Signing in comes next." },
  update: { label: "Update", running: "Updating… this can take a few minutes.", meanwhile: "Nothing to do until it is done." },
  signin: {
    label: "Sign in", running: "Waiting for you to sign in…",
    meanwhile: "Sign in on the page that opens in your browser, with the account your plan is on, then come back here. This changes by itself."
  }
});
const isAction = a => typeof a === "string" && Object.hasOwn(SETUP, a);
// Read one program's part of a map kept by program id.
const at = (map, id) => (isObj(map) && Object.hasOwn(map, id) ? map[id] : undefined);

/** What the program's button would start now: "install", "update", "signin", or "" (no button). */
export function setupAction(p) {
  if (!isObj(p) || p.enabled === false) return "";
  if (p.status === "not_installed") {
    if (p.needsUpdate === true && isObj(p.updateCommand)) return "update";
    return p.canInstall === true ? "install" : "";
  }
  return p.status === "auth_required" && isObj(p.loginCommand) ? "signin" : "";
}

/**
 * The server's job for a program, when there is one to show, else null. A
 * failure is not shown once the program has what the job was for (the user
 * did it another way), nor while the program is switched off.
 */
export function setupJob(job, p) {
  if (!isObj(job) || !isAction(job.action)) return null;
  if (job.state === "running") return job;
  if (job.state !== "failed" || p?.enabled === false) return null;
  const done = job.action === "signin" ? p?.status === "ready" || p?.status === "no_models" : p?.status !== "not_installed";
  return done ? null : job;
}

/** The programs the list shows: one no longer offered only when it is there, was located by the user, or is a saved choice. */
export function shownProviders(state) {
  const m = normModels(state?.models);
  const chosen = new Set([m.primary, ...Object.values(m.stages)].filter(Boolean).map(sel => sel.provider));
  return arr(state?.providers).filter(p => {
    if (p?.offered !== false) return true;
    const there = p.status !== "not_installed" && !(p.status === "disabled" && p.installed === false);
    return there || !!text(at(state.config, p.id)?.binaryPath) || chosen.has(p.id);
  });
}

/** Whether any program in the list has a button, and whether something runs now. → { any, running } */
export function setupOffers(state) {
  const out = { any: false, running: false };
  if (!state?.onComputer) return out;
  for (const p of shownProviders(state)) {
    const job = setupJob(at(state.setup, p?.id), p);
    if (job?.state === "running" || isAction(at(state.setupBusy, p?.id))) out.running = true;
    if (job || setupAction(p)) out.any = true;
  }
  return out;
}

// A sign-in address, only when it is a whole https one; else "".
function httpsUrl(u) {
  if (typeof u !== "string") return "";
  try { const url = new URL(u.trim()); return url.protocol === "https:" ? url.href : ""; } catch { return ""; }
}

// What stands under each button.
function setupWords(action, p) {
  if (action === "signin") return "Your browser opens on the sign-in page. Use the account your plan is on.";
  if (action === "update") return "It is too old for Job Hound. Job Hound updates it for you. Nothing to type.";
  const from = text(p?.installFrom);
  return `${from ? `Job Hound gets it from ${from} and installs it.` : "Job Hound installs it for you."} Nothing to type.`;
}

/**
 * What a program's row shows of all this, or null when it shows none of it.
 *   → { status: "" | what happens now, meanwhile: what to do meanwhile, job: the job or null, failed, action,
 *       button: { label, do: an action or "stop", off, primary } }
 */
function setupView(p, job, busy) {
  const now = setupJob(job, p);
  // Pressed, and the server has not answered yet.
  if (isAction(busy)) return { status: "Starting…", job: null, failed: false, action: busy, button: { label: SETUP[busy].label, do: busy, off: true, primary: true } };
  if (now?.state === "running") {
    const stopping = busy === "stop";
    return {
      status: stopping ? "Stopping…" : SETUP[now.action].running, meanwhile: stopping ? "" : SETUP[now.action].meanwhile, job: stopping ? null : now, failed: false, action: now.action,
      button: { label: "Cancel", do: "stop", off: stopping, primary: false }
    };
  }
  if (now) return { status: "", job: now, failed: true, action: now.action, button: { label: "Try again", do: now.action, off: false, primary: true } };
  const action = setupAction(p);
  return action ? { status: "", job: null, failed: false, action, button: { label: SETUP[action].label, do: action, off: false, primary: true } } : null;
}

// Every one of these buttons has the same data-pv and data-id, so the keyboard
// focus goes from Install to Cancel to Sign in as they take each other's place
// (holdFocus). For the same reason the one just pressed is aria-disabled, not
// disabled: a browser takes the focus away from a disabled button.
function setupButtonHTML(b, id, name) {
  return `<button class="btn tiny${b.primary ? " primary" : ""}" type="button" data-pv="setup" data-do="${b.do}" data-id="${esc(id)}" aria-label="${esc(`${b.label}: ${name}`)}"${b.off ? ' aria-disabled="true"' : ""}>${b.label}</button>`;
}

// A <details> that is as the user left it when the list is drawn again.
function moreHTML(field, id, summary, body, open) {
  return `<details class="pvmore" data-pv="more" data-field="${field}" data-id="${esc(id)}"${open?.[field] ? " open" : ""}><summary>${summary}</summary>${body}</details>`;
}

// While a sign-in waits: the page's address, and a box for the code it may give.
function signInPageHTML(job, id, { open, codeDraft, codeMsg }) {
  const url = job?.action === "signin" ? httpsUrl(job.url) : "";
  if (!url) return "";
  const box = job.takesCode === true
    ? `<div class="pvpath">
          <label>If that page gives you a code, paste it here
            <input class="edit" type="text" data-pv="code" data-id="${esc(id)}" value="${esc(typeof codeDraft === "string" ? codeDraft : "")}" spellcheck="false" autocomplete="off" autocapitalize="off"></label>
          <button class="btn tiny" type="button" data-pv="sendcode" data-id="${esc(id)}">Send</button>
        </div>
        ${msgHTML(codeMsg)}`
    : "";
  // Someone whose page did open and shows a code must find the box too.
  return moreHTML("page", id, job.takesCode === true ? "The page didn't open, or it shows a code?" : "The page didn't open?",
    `<div class="pvdetail"><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open the sign-in page</a></div>
        ${box}`, open);
}

function msgHTML(msg, id = "") {
  if (!msg || !text(msg.text)) return "";
  return `<span class="pvmsg ${esc(msg.kind || "")}"${id ? ` id="${esc(id)}"` : ""} role="status">${esc(msg.text)}</span>`;
}

/**
 * One provider: name, status in plain words, on/off, and (on the computer) the
 * button that installs it, updates it or signs in to it, and where its program
 * is (`locations`: not in the walk-through). `job`, `busy`, `codeDraft`,
 * `codeMsg` and `open` are this program's part of the model's setup,
 * setupBusy, codeDraft, codeMsg and moreOpen.
 */
export function providerRowHTML(p, {
  onComputer = false, locations = true, config = {}, msg = null, draft, pathOpen = false, pendingOn, plain = false,
  job = null, busy, codeDraft, codeMsg = null, open = {}, followed = false
} = {}) {
  const id = String(p?.id || "");
  const name = text(p?.displayName) || id;
  const st = plain ? plainStatusOf(p) : statusOf(p);
  const setup = onComputer ? setupView(p, job, busy) : null;
  // Where there is a button it is the way, and ⚙ Agent on a phone or another
  // computer says where that is: the command (and the error that names it)
  // goes behind "Show the command" in ⚙ Agent too, for those who prefer it.
  const needsSetup = p?.enabled !== false && (p?.status === "not_installed" || p?.status === "auth_required");
  const elsewhere = needsSetup && !onComputer && !plain;
  const tucked = needsSetup && (!!setup || elsewhere);
  const words = plainStatusOf(p);
  const cmd = tucked || plain ? words.command : "";
  const command = cmd
    ? moreHTML("cmd", id, tucked ? "Prefer to do it by hand? Show the command" : "Show the command", `<div class="pvdetail">${richText(cmd)}</div>`, open)
    : "";
  const problem = words.problem && (plain || p?.timedOut === true)
    ? moreHTML("problem", id, "Details", `<div class="pvdetail">${richText(words.problem)}</div>`, open)
    : "";
  let detail = st.detail ? richText(st.detail) : "";
  if (elsewhere) detail = `This is done ${ELSEWHERE}`;
  else if (setup && (tucked || setup.status)) detail = setup.status ? esc(setup.meanwhile) : setup.failed ? "" : esc(setupWords(setup.action, p));
  const failed = setup?.failed
    ? `${msgHTML({ text: text(setup.job.message) || "That didn't work.", kind: "bad" })}
      ${text(setup.job.detail) ? moreHTML("log", id, "Details", `<pre class="pvlog">${esc(setup.job.detail)}</pre>`, open) : ""}`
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
  const path = onComputer && locations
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
        <span class="pvstatus ${setup?.status ? "" : st.kind}"${setup?.status || followed ? ' role="status"' : ""}>${esc(setup?.status || st.label)}</span>
        ${setup ? setupButtonHTML(setup.button, id, name) : ""}
        <label class="switch" title="${blocked || (on ? "Switch off" : "Switch on")}"><input type="checkbox" data-pv="toggle" data-id="${esc(id)}" aria-label="Use ${esc(name)}"${on ? " checked" : ""}${blocked ? " disabled" : ""}><span class="track"></span></label>
      </div>
      ${detail ? `<div class="pvdetail">${detail}</div>` : ""}
      ${problem}
      ${failed}
      ${setup?.job && !setup.failed ? signInPageHTML(setup.job, id, { open, codeDraft, codeMsg }) : ""}
      ${path}
      ${msgHTML(msg)}
      ${command}
    </div>`;
}

/**
 * The list of providers, or why it could not be loaded. `state.plain`: the
 * walk-through's words; `state.locations` false: without the program locations.
 */
export function providerListHTML(state) {
  const top = state.loadError
    ? `<div class="agnote bad pvload"><b>Couldn't check the AI programs.</b> ${esc(state.loadError)}</div>`
    : "";
  if (!state.loaded) return top || `<span class="pvmsg">Checking which AI programs are on your computer…</span>`;
  const list = shownProviders(state);
  const rows = list.length
    ? list.map(p => providerRowHTML(p, {
      onComputer: !!state.onComputer, locations: state.locations !== false, config: state.config, msg: state.rowMsg?.[p?.id],
      draft: state.pathDraft?.[p?.id], pathOpen: !!state.pathOpen?.[p?.id], pendingOn: state.pendingOn?.[p?.id], plain: !!state.plain,
      job: at(state.setup, p?.id), busy: at(state.setupBusy, p?.id), codeDraft: at(state.codeDraft, p?.id), codeMsg: at(state.codeMsg, p?.id),
      open: at(state.moreOpen, p?.id), followed: at(state.followed, p?.id) === true
    })).join("")
    : `<span class="pvmsg">There is no AI program in Job Hound's list. Restart Job Hound, then press “Check again”.</span>`;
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
      : `<div class="pvgone">No AI program is ready yet. ${!state.onComputer ? `Set one up ${ELSEWHERE}`
        : setupOffers(state).any ? "The buttons above install one and sign in to it."
          : "Install one of the programs above and sign in to it, then press “Check again”."}</div>`;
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
export function createProvidersModel({ request = api, isComputer = onThisComputer, now = () => performance.now() } = {}) {
  const state = {
    loaded: false, loadError: "", onComputer: false,
    providers: [], config: {}, fetchedAt: "",
    models: normModels(null),
    slotMsg: {}, rowMsg: {}, pathDraft: {}, pathOpen: {}, checkMsg: null,
    // What is being saved right now, so the controls don't jump back meanwhile.
    pendingSel: {}, pendingOn: {},
    // Install, Update and Sign in, all by program id. setup: the server's jobs.
    // setupBusy: a press the server has not answered (an action, or "stop").
    // codeDraft, codeMsg: the sign-in page's code. moreOpen: { field: open }.
    // followed: a job was seen here (or asked for), so the row's status is announced.
    setup: {}, setupBusy: {}, codeDraft: {}, codeMsg: {}, moreOpen: {}, followed: {}
  };

  // Saves made while a look is under way. A look waits for both answers, and
  // the catalog can take seconds (a program being checked), so its copy of the
  // choices or the switches may be older than a save that ended meanwhile: the
  // save's answer is kept then. The same goes for a job started or stopped.
  let modelSaves = 0, configSaves = 0, setupSaves = 0;

  // The server's jobs as they are now. What was typed or open for a job that
  // is over, or has made way for another, goes with it.
  function adoptSetup(next) {
    const was = state.setup;
    state.setup = next;
    for (const id of new Set([...Object.keys(was), ...Object.keys(next)])) {
      const a = at(was, id), b = at(next, id);
      if (isObj(b)) state.followed[id] = true;
      if (a?.state === b?.state && a?.action === b?.action && a?.startedAt === b?.startedAt) continue;
      delete state.codeDraft[id];
      delete state.codeMsg[id];
      if (at(state.moreOpen, id)) { delete state.moreOpen[id].page; delete state.moreOpen[id].log; }
      if (b?.state === "running") delete state.rowMsg[id];
    }
  }

  async function load({ refresh = false } = {}) {
    const atModels = modelSaves, atConfig = configSaves, atSetup = setupSaves;
    const [cat, mod, comp] = await Promise.allSettled([
      request(refresh ? "/api/providers?refresh=1" : "/api/providers"),
      request("/api/models"),
      isComputer()
    ]);
    let problem = "";
    if (cat.status === "fulfilled") {
      // The jobs are sent to the computer Job Hound runs on and to nothing
      // else, so a list that has them settles it. isComputer() can still hold
      // the "can't be reached" of a few seconds ago, just after Job Hound came
      // back, and that reads as "not this computer". A look that failed says
      // nothing about it.
      state.onComputer = isObj(cat.value?.setup) || (comp.status === "fulfilled" && !!comp.value);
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
      if (setupSaves === atSetup) adoptSetup(isObj(cat.value?.setup) ? cat.value.setup : {});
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
      state.slotMsg[slot] = { text: "Saved", kind: "good" };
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
      state.rowMsg[id] = { text: "Saved", kind: "good" };
      return true;
    } catch (err) {
      delete state.pathDraft[id];            // the field shows the saved location again
      state.rowMsg[id] = { text: errText(err), kind: "bad" };
      return false;
    }
  }

  // The button that takes another's place stands where that one stood, and the
  // server on this computer answers within a double-click: its second half
  // would cancel what the first started, or start again what it stopped. So a
  // press this soon after the last one for the same program is part of it.
  const pressed = new Map();
  function sameClick(id) {
    const last = pressed.get(id), t = now();
    pressed.set(id, t);
    return last !== undefined && t - last < SAME_CLICK_MS;
  }

  // One press of a program's button. Marked before the first await, so a
  // caller that draws right after calling shows it at once.
  // → null when nothing was sent, else a promise of whether the page now shows
  // what the server has (false: look again).
  function press(id, busy, send) {
    if (sameClick(id) || at(state.setupBusy, id)) return null;
    state.setupBusy[id] = busy;
    delete state.rowMsg[id];
    return (async () => {
      try {
        const res = await send();
        const next = { ...state.setup };
        const started = isObj(res?.setup);
        if (started) next[id] = res.setup; else delete next[id];
        setupSaves += 1;
        adoptSetup(next);
        if (started || busy === "stop") return true;
        // Nothing was started: the program is there already, and this list is
        // the old one. The next look says what it is now.
        const p = state.providers.find(x => x.id === id);
        if (p) p.status = "checking";
        state.followed[id] = true;
        return false;
      } catch (err) {
        // 409: one is running already (another window started it). The look shows it.
        if (err?.status !== 409) state.rowMsg[id] = { text: errText(err), kind: "bad" };
        return false;
      } finally {
        delete state.setupBusy[id];
      }
    })();
  }

  /** Install, update or sign in to a program. → null, or a promise (see press). */
  const startSetup = (id, action) => (isAction(action) ? press(id, action, () => request(`/api/providers/${encodeURIComponent(id)}/setup`, { method: "POST", body: { action } })) : null);
  /** Stop what runs for a program, or put away what failed. → as startSetup. */
  const stopSetup = id => press(id, "stop", () => request(`/api/providers/${encodeURIComponent(id)}/setup`, { method: "DELETE" }));

  const sending = new Set();        // the programs a code is on its way to
  /** Send the code typed for a sign-in. The box is empty while it is sent; refused, the code is back in it. → as startSetup. */
  function sendCode(id) {
    const code = text(at(state.codeDraft, id));
    if (sending.has(id)) return null;
    if (!code) { state.codeMsg[id] = { text: "Paste the code first.", kind: "" }; return Promise.resolve(true); }
    sending.add(id);
    delete state.codeDraft[id];
    state.codeMsg[id] = { text: "Sending…", kind: "" };
    return (async () => {
      try {
        await request(`/api/providers/${encodeURIComponent(id)}/setup/code`, { method: "POST", body: { code } });
        state.codeMsg[id] = { text: "Sent. This row changes by itself. If nothing happens in a minute, copy the code and send it once more.", kind: "" };
        return true;
      } catch (err) {
        if (!text(at(state.codeDraft, id))) state.codeDraft[id] = code;
        state.codeMsg[id] = { text: errText(err), kind: "bad" };
        return false;
      } finally {
        sending.delete(id);
      }
    })();
  }

  return { state, load, saveSlot, setEnabled, savePath, startSetup, stopSetup, sendCode };
}

/** How soon after a press of a program's button another one counts as the same double-click. */
export const SAME_CLICK_MS = 800;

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
const focusKey = el => {
  // A <summary> is told from the others by the <details> it opens.
  const data = (el?.tagName === "SUMMARY" ? el.parentElement?.dataset : null) || el?.dataset;
  return [
    el?.id || "", el?.tagName || "", data?.pv ?? data?.ph ?? "", data?.id ?? "",
    data?.slot ?? "", data?.field ?? "", el?.type === "radio" ? el.value : ""
  ].join("\u0001");
};

/**
 * draw(), then give the focus back to the control that had it, if draw()
 * replaced it, with the caret where it was. When that control is gone, its
 * program's row gets the focus: not the top of the page.
 */
export function holdFocus(section, doc, draw) {
  const had = doc?.activeElement;
  const mark = had && had !== doc.body && section?.contains?.(had) ? focusKey(had) : null;
  const rowId = mark ? had.closest?.("[data-pv-row]")?.dataset?.pvRow : undefined;
  const caret = mark && had.tagName === "INPUT" && had.type === "text" ? [had.selectionStart, had.selectionEnd] : null;
  draw();
  if (!mark) return;
  const now = doc.activeElement;
  if (now && now !== doc.body && section.contains?.(now)) return;      // it was not replaced
  const again = [...(section.querySelectorAll?.("input,select,button,summary,textarea") || [])].find(el => focusKey(el) === mark);
  if (again) {
    again.focus?.({ preventScroll: true });
    if (caret) again.setSelectionRange?.(...caret);
    return;
  }
  const row = rowId === undefined ? null : [...(section.querySelectorAll?.("[data-pv-row]") || [])].find(el => el.dataset?.pvRow === rowId);
  if (!row) return;
  row.tabIndex = -1;
  row.focus?.({ preventScroll: true });
}

// ---------- listening ----------

/** look() one at a time: asked again while one runs, it runs once more after it. */
export function oneAtATime(look, alive) {
  let inflight = null, again = false;
  return function go() {
    if (!alive()) return Promise.resolve();
    if (inflight) { again = true; return inflight; }
    inflight = look().finally(() => {
      inflight = null;
      if (again) { again = false; go(); }
    });
    return inflight;
  };
}

/**
 * Listen, on the element that holds the list, for the Install, Update, Sign in,
 * Cancel and Send buttons, the code box and the <details> in it. `draw` draws
 * the list from the model's state; `look` reads it from the server again.
 */
export function wireSetup(root, { model, draw, look }) {
  const { state } = model;
  const follow = pending => {
    if (!pending) return;
    draw();                             // at once: the button that was pressed stops working
    pending.then(ok => { draw(); if (!ok) look(); });
  };
  root.addEventListener("click", e => {
    const t = e.target?.closest ? e.target.closest("[data-pv]") : e.target;
    const { pv, id, do: what } = t?.dataset || {};
    if (pv === "setup") follow(what === "stop" ? model.stopSetup(id) : model.startSetup(id, what));
    else if (pv === "sendcode") follow(model.sendCode(id));
  });
  root.addEventListener("keydown", e => {
    if (e.key !== "Enter" || e.isComposing || e.target?.dataset?.pv !== "code") return;
    e.preventDefault?.();
    follow(model.sendCode(e.target.dataset.id));
  });
  root.addEventListener("input", e => {
    const t = e.target;
    if (t?.dataset?.pv === "code") state.codeDraft[t.dataset.id] = t.value;
  });
  // <details> "toggle" does not bubble, so listen while it travels down.
  root.addEventListener("toggle", e => {
    const t = e.target;
    if (t?.dataset?.pv === "more") (state.moreOpen[t.dataset.id] ||= {})[t.dataset.field] = !!t.open;
  }, true);
}

// ---------- looking again ----------

// A program whose check ran out of time is still being checked in the
// background (the runtime waits 10 s, then up to a minute more). The server
// sends nothing when that check ends, so the page looks again a few times.
export const RELOOK_MS = 15000;
const RELOOKS = 4;

/**
 * Keep the list up to date by itself, wherever it is drawn. It is read again
 * when the live feed says that the programs changed ("providers"); when the
 * feed is open again ("feed-open": it does not repeat what was said while it
 * was down, a job that ended for one); when the page is shown again; and a few
 * times after a check that ran out of time.
 * `draw` draws the list from the model's state; `alive` says whether it is
 * still on the page. Every listener goes at stop(), or by itself once it is not.
 *   → { look(), checked(), stop() } — look: read it from the server and draw it.
 *     checked: after a look the user asked for, the few times start over.
 */
export function keepFresh({
  model, draw, alive, events = bus, doc = globalThis.document, later = (fn, ms) => setTimeout(fn, ms)
}) {
  let relooks = 0, planned = false;
  const look = oneAtATime(() => model.load().then(drawn, drawn), alive);
  function drawn() { draw(); plan(); }
  function plan() {
    if (!model.state.providers.some(p => p?.timedOut === true && p?.enabled !== false)) { relooks = 0; return; }
    if (planned || relooks >= RELOOKS || !alive()) return;
    relooks += 1;
    planned = true;
    later(() => { planned = false; look(); }, RELOOK_MS);
  }
  const onFeed = () => { if (alive()) look(); else stop(); };
  const onVisible = () => { if (!alive()) stop(); else if (!doc.hidden) look(); };
  function stop() {
    for (const type of ["providers", "feed-open"]) events?.removeEventListener?.(type, onFeed);
    doc?.removeEventListener?.("visibilitychange", onVisible);
  }
  for (const type of ["providers", "feed-open"]) events?.addEventListener?.(type, onFeed);
  doc?.addEventListener?.("visibilitychange", onVisible);
  return { look, checked() { relooks = 0; plan(); }, stop };
}

// ---------- wiring ----------

// Sections already wired, so wire() called twice does not attach everything twice.
const wired = new WeakMap();

/**
 * Attach the section inside rootEl and load it. The dependencies are there for
 * the tests; the page uses the defaults. Returns the model (or null when the
 * section is not in rootEl). Calling it again for the same section returns
 * the same model and attaches nothing more.
 */
export function wireProviders(rootEl, {
  request = api, isComputer = onThisComputer, events, doc = globalThis.document, later, now
} = {}) {
  const section = rootEl?.querySelector?.("#pv-section");
  if (!section) return null;
  if (wired.has(section)) return wired.get(section);
  const model = createProvidersModel({ request, isComputer, now });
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
  }

  // From here on it also follows the feed: another window (or the phone)
  // changed something, or a job moved on.
  const fresh = keepFresh({ model, draw: render, alive, events, doc, later });
  const reload = fresh.look;

  // Not in the queue below: a press must show at once, whatever is being saved or checked.
  wireSetup(section, { model, draw: render, look: reload });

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
        state.checkMsg = ok ? { text: "Checked just now", kind: "good" } : null;
        t.disabled = false;
        render();
        fresh.checked();
      });
    }
  });

  reload();
  return model;
}
