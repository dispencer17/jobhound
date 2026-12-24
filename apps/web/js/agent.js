// ⚙ Agent panel — everything about the user's agent in one place:
//   · one status line: Job Hound on the user's computer, and which AI model
//     each step uses
//   · "Applying for you" defaults + the details forms are filled with
//   · resume / CV uploads, and which file is which
//   · what the user has told the agent about their skills
//   · the search: on/off, how often, Run now, recent runs
//   · AI providers & models (providers.js), then Phone access (phone.js), last
//   · advanced: the raw search-profile JSON (👤 Profile is the friendly editor)
// All of it lives in Job Hound on the user's computer (its settings and its
// documents folder), so every window — the computer's own browser or a paired
// phone — shows the same thing.
//
// "Run now" starts a search on that computer straight away and follows it;
// if one is already running, it follows that one instead.
import { modal, closeModal, alertModal } from "./modals.js";
import { esc, fmtDate, on } from "./util.js";
import { getSetting, putSetting, updateSetting, listDocumentFiles, putDocument, deleteDocument } from "./api.js";
import { agentAvailability, unavailableSentence, getTask, startTaskReply, findActiveTask, isActiveTask, isConnectionError, isLostTask, PAIR_URL } from "./bridge.js";
import { getPrefs, setPrefs, getApplicant, setApplicant, allFacts, removeFact } from "./kv.js";
import { browserChoice } from "./apply.js";

const $ = id => document.getElementById(id);
const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);

// Generic starter profile shown when none exists yet, so the panel is never
// blank. Kept generic so the app ships no personal data. Citizenship and
// clearance are left out: they are asked (👤 Profile, the setup
// walk-through), never assumed.
const STARTER_PROFILE = {
  headline: "", based_in: "", open_to_relocation: true, available_from: "",
  target_titles: [], seniority: [], industries: [], core_skills: [], software: [],
  target_total_comp_usd: { min: 0, target: 0, max: 0 },
  locations: { preferred: [], open_metros: [], constraints: "" },
  avoid: [], notes: ""
};

// ---------- the search schedule ----------
// How often a search is due, and how long after the last one Job Hound
// counts it as due again (the same hours as the server's isDue: a little short
// of the period, so a search that ran late doesn't skip a whole period).
export const CADENCES = [["daily", "Daily"], ["weekly", "Weekly"], ["biweekly", "Every two weeks"]];
const DUE_AFTER_HOURS = { daily: 20, weekly: 6 * 24, biweekly: 13 * 24 };

/** The `agent` setting as the panel shows it. With no row at all, nothing
 *  searches on a schedule, so the switch shows OFF. */
export function normAgent(a) {
  const row = isObj(a) ? a : null;
  return {
    exists: !!row,
    enabled: row ? row.enabled !== false : false,
    cadence: CADENCES.some(([v]) => v === row?.cadence) ? row.cadence : "weekly",
    last_run: row?.last_run || null,
    run_requested: row?.run_requested || null
  };
}

/** When the next search is due, in words. */
export function nextDueLabel(a, now = Date.now()) {
  if (!a.enabled) return "only when you press Run now";
  if (a.run_requested && (!a.last_run || a.run_requested > a.last_run)) return "now";
  if (!a.last_run) return "now";
  const due = Date.parse(a.last_run) + DUE_AFTER_HOURS[a.cadence] * 3600000;
  if (!Number.isFinite(due) || due <= now) return "now";
  return fmtDate(new Date(due).toISOString());
}

/**
 * Save part of the `agent` setting. Read fresh and merged, never written back
 * from what the panel loaded: the search itself stamps `last_run` meanwhile.
 * A row created here starts OFF, as the switch showed it.
 * @returns the saved payload
 */
export function saveAgent(patch) {
  return updateSetting("agent", cur => ({ ...(isObj(cur) ? cur : { enabled: false, cadence: "weekly" }), ...patch }));
}

// ---------- the status line ----------
const STAGE_LABEL = { discover: "Finding roles", score: "Scoring", tailor: "Tailoring", apply: "Applying" };
const choice = s => (isObj(s) && s.model ? `${s.provider ? `${s.provider} · ` : ""}${s.model}${s.effort ? ` (${s.effort})` : ""}` : "");

/** Which model each step uses, in words (plain text — escape before use).
 *  No primary choice is "Choose for me": Job Hound then uses the first AI
 *  program that is ready (the AI providers & models section says the same). */
export function modelsText(models) {
  const primary = choice(models?.primary);
  const stages = isObj(models?.stages) ? models.stages : {};
  const own = Object.keys(STAGE_LABEL)
    .filter(k => choice(stages[k]) && choice(stages[k]) !== primary)
    .map(k => `${STAGE_LABEL[k]}: ${choice(stages[k])}`);
  const auto = "chosen for you — the first AI program that is ready does the work (change it below)";
  if (!primary && !own.length) return `AI model: ${auto}.`;
  if (!primary) return `AI model — ${own.join(" · ")}; every other step: ${auto}.`;
  return own.length ? `AI model: ${primary} · ${own.join(" · ")}` : `AI model for every step: ${primary}`;
}

/** The status block from agentAvailability(): one line, plus where the data
 *  lives when this is the computer itself, plus — while a scheduled search is
 *  due but held back because no AI model can be reached — the server's own
 *  sentence saying so (health `schedule.needsModel` / `schedule.reason`). */
export function statusHTML(av) {
  if (!av?.ok) return `<p class="agbridge off">○ ${unavailableSentence(av?.reason)}</p>`;
  const h = av.health || {};
  const t = isObj(h.tasks) ? h.tasks : null;
  const held = isObj(h.schedule) && h.schedule.needsModel === true && typeof h.schedule.reason === "string" && h.schedule.reason;
  return `<p class="agbridge on">● Job Hound on your computer is running${h.version ? ` — v${esc(h.version)}` : ""}${t ? ` · ${Number(t.running) || 0} working, ${Number(t.waiting) || 0} waiting on you` : ""} · ${esc(modelsText(h.models))}</p>` +
    (held ? `<p class="hint warn">${esc(h.schedule.reason)}</p>` : "") +
    (h.dataDir ? `<p class="hint">Your data is kept on this computer in <code>${esc(h.dataDir)}</code> — tailored documents in its <code>documents/tailored</code> folder.</p>` : "");
}

// ---------- the two sections other modules own ----------
// Each module exports a function returning { html, wire(panelEl) }. They are
// loaded when the panel opens, so a section that fails to load or to build
// costs one sentence in its place, never the panel (or the app).
const SECTIONS = [
  { key: "providers", file: "./providers.js", name: "providersSection", title: "AI providers & models" },
  { key: "phone", file: "./phone.js", name: "phoneSection", title: "Phone access" }
];
const brokenSectionHTML = title =>
  `<div class="agsection"><h3>${esc(title)}</h3><p class="hint">This part of the panel couldn't be shown. Close the panel and open it again to retry.</p></div>`;

/** Build both sections. `load` is replaceable for the tests. */
export async function loadSections(load = file => import(file)) {
  return Promise.all(SECTIONS.map(async s => {
    try {
      const mod = await load(s.file);
      const built = await mod[s.name]();
      return { key: s.key, title: s.title, html: String(built?.html ?? ""), wire: typeof built?.wire === "function" ? built.wire : null };
    } catch (e) {
      console.warn(`${s.title} section:`, e);
      return { key: s.key, title: s.title, html: brokenSectionHTML(s.title), wire: null };
    }
  }));
}
const sectionSlot = (sections, key) => {
  const s = sections.find(x => x.key === key);
  return s ? `<div data-agsec="${esc(s.key)}">${s.html}</div>` : "";
};
/** Wire each section once its HTML is in the page. One that throws is
 *  replaced by a sentence; the others carry on. */
export function wireSections(sections, panelEl) {
  for (const s of sections) {
    if (!s.wire) continue;
    try { s.wire(panelEl); }
    catch (e) {
      console.warn(`${s.title} section:`, e);
      const slot = panelEl?.querySelector?.(`[data-agsec="${s.key}"]`);
      if (slot) slot.innerHTML = brokenSectionHTML(s.title);
    }
  }
}

// ---------- the search ("Run now") ----------
/** Start a search, or join the one already under way: { task, already }.
 *  Job Hound decides, in the same step as the start, so two presses (or the
 *  computer and a phone at once) can't both start one. It also knows what the
 *  task list doesn't show: a search whose cancel was asked is not joined, and
 *  a running search wins over one the schedule queued behind it. The list
 *  (findActiveTask) is only for re-attaching when the panel is reopened. */
export function startSearch() {
  return startTaskReply({ kind: "search", job: {} });
}

/** What the panel shows for a search task: its progress lines, a status
 *  sentence (HTML) and whether it is still going. */
export function searchView(t) {
  const lines = (Array.isArray(t?.progress) ? t.progress : []).map(p => p?.line).filter(Boolean);
  if (!t) return { lines, active: false, html: "" };
  if (t.state === "queued") return { lines, active: true, html: "Waiting to start…" };
  if (t.state === "running" || t.state === "waiting") return { lines, active: true, html: "Running… (this takes a few minutes)" };
  const message = String(t.result?.message || "");
  if (t.state === "done" && t.result?.ok === false) return { lines, active: false, html: `<b class="warn">Search skipped.</b> ${esc(message)}` };
  if (t.state === "done") return { lines, active: false, html: `<b class="good">✓ Search finished.</b> ${esc(message)} Reopen this panel to see it in Recent runs.` };
  if (t.state === "cancelled") return { lines, active: false, html: "The search was cancelled." };
  return { lines, active: false, html: `<b class="bad">The search failed.</b> ${esc(t.error || "No reason was given.")}` };
}

/** What the panel says when it can't read the search it follows (plain text). */
export function searchTroubleText(e) {
  if (isConnectionError(e)) return "Lost contact with Job Hound on your computer — trying again…";
  if (isLostTask(e)) return "Job Hound on your computer no longer has this search. Reopen this panel to see it in Recent runs.";
  return e?.message || String(e);
}

let followToken = 0;   // the panel follows one search at a time; reopening it starts over

function followSearch(task) {
  const token = ++followToken;
  const st = $("agRunStatus"), btn = $("agRunNow"), prog = $("agProgress"), plog = $("agProgressLog");
  if (!st) return;
  btn.disabled = true;
  prog.hidden = false;
  const show = t => {
    const v = searchView(t);
    if (v.lines.length) { plog.textContent = v.lines.join("\n"); plog.scrollTop = plog.scrollHeight; }
    st.innerHTML = v.html;
    if (!v.active) btn.disabled = false;
    return v.active;
  };
  const tick = async () => {
    if (token !== followToken || !$("agRunStatus")) return;    // panel closed, or following another
    let t;
    try { t = await getTask(task.id); }
    catch (e) {
      if (token !== followToken || !$("agRunStatus")) return;
      st.textContent = searchTroubleText(e);
      if (isConnectionError(e)) { setTimeout(tick, 5000); return; }
      btn.disabled = false;
      return;
    }
    if (token !== followToken || !$("agRunStatus")) return;
    if (show(t)) setTimeout(tick, 2000);
  };
  if (show(task)) setTimeout(tick, 1500);
}

// ---------- open ----------
// `opts.section` ("providers" or "phone") scrolls to that section once it is
// drawn (the setup walk-through's AI step opens the panel there). The ⚙ Agent
// button passes its click event, which has no such field.
export async function openAgentPanel(opts) {
  const section = opts && typeof opts === "object" && typeof opts.section === "string" ? opts.section : "";
  modal(`<h2>⚙ Your agent</h2>
    <div id="agentbody"><p class="hint">Loading…</p></div>
    <div class="modalactions"><button class="btn primary" data-action="close-modal">Close</button></div>`, { wide: true });
  followToken++;   // a search followed by an earlier opening stops updating

  const body = $("agentbody");
  try {
    const [profileRaw, agentRaw, log, files, sections] = await Promise.all([
      getSetting("profile"), getSetting("agent"), getSetting("agent_log"), listDocumentFiles(""), loadSections()
    ]);
    if ($("agentbody") !== body) return;   // closed (or replaced) while loading
    const agent = normAgent(agentRaw);
    const profileEmpty = !profileRaw || (typeof profileRaw === "object" && Object.keys(profileRaw).length === 0);
    body.innerHTML = panelHTML(profileRaw, profileEmpty, agent, log, files, sections);
    wirePanel();
    wireSections(sections, body);
    renderStatus();
    if (section) {
      const slot = body.querySelector?.(`[data-agsec="${section}"]`);
      slot?.scrollIntoView?.({ block: "start" });
      const head = slot?.querySelector?.("h3");
      if (head) { head.setAttribute("tabindex", "-1"); head.focus({ preventScroll: true }); }
    }
    // A search already running (started here, on the phone, or by the
    // schedule) is followed as if Run now had been pressed.
    findActiveTask("search").then(t => {
      if (!t || !$("agRunStatus")) return;
      followSearch(t);
      $("agRunStatus").textContent = "A search is running — following it.";
    }).catch(() => { /* nothing to attach to */ });
  } catch (err) {
    body.innerHTML = loadFailedHTML(err);
  }
}

/** What the panel says when its settings couldn't be loaded: a phone that
 *  isn't paired gets the pairing link; a window on the computer that Job Hound
 *  doesn't let in (any more) is told to open Job Hound again, which no link
 *  here can do. */
export function loadFailedHTML(err) {
  const why = err?.locked ? unavailableSentence("locked")
    : `${esc(err?.message || String(err))}${err?.needsPairing ? ` <a href="${PAIR_URL}">Pair this phone</a>.` : ""}`;
  return `<div class="agnote bad"><b>Couldn't load agent settings.</b> ${why}</div>`;
}

// ---------- documents ----------
function guessRole(name, prefs) {
  if (prefs.sources.resume === name) return "resume";
  if (prefs.sources.cv === name) return "cv";
  return "";
}

function fileRow(f, prefs) {
  const kb = f.size ? Math.max(1, Math.round(f.size / 1024)) + " KB" : "";
  const role = guessRole(f.name, prefs);
  const docx = /\.docx$/i.test(f.name);
  return `<div class="filerow"><span class="fn" title="${esc(f.name)}">${esc(f.name)}</span>
    ${docx ? "" : `<span class="fmeta warn" title="Tailoring edits a .docx in place; other formats can only be sent as they are">not .docx</span>`}
    <span class="fmeta">${esc(kb)}</span>
    <select class="fsel" data-action="filerole" data-name="${esc(f.name)}" aria-label="Use ${esc(f.name)} as">
      <option value="">—</option>
      <option value="resume" ${role === "resume" ? "selected" : ""}>My resume</option>
      <option value="cv" ${role === "cv" ? "selected" : ""}>My CV</option>
    </select>
    <button class="btn tiny ghost danger" data-action="delfile" data-name="${esc(f.name)}">Remove</button></div>`;
}
const filesHTML = files => files.length ? files.map(f => fileRow(f, getPrefs())).join("") : '<p class="hint">No documents uploaded yet.</p>';

/**
 * Upload one document to Job Hound's documents folder. The first upload whose
 * name says resume (or CV) is marked as the resume (or CV) when none is marked
 * yet; otherwise the user picks in the list. Used here and by the setup
 * walk-through's resume step. → "resume", "cv" or "" (what was marked).
 */
export async function uploadDocument(file) {
  await putDocument(file.name, file);
  const p = getPrefs();
  const kind = /resume|résumé/i.test(file.name) ? "resume" : /\bcv\b|curriculum|vitae/i.test(file.name) ? "cv" : "";
  if (!kind || p.sources[kind]) return "";
  setPrefs({ sources: { ...p.sources, [kind]: file.name } });
  return kind;
}

async function refreshFiles() {
  const files = await listDocumentFiles("");
  if ($("agFiles")) $("agFiles").innerHTML = filesHTML(files);
}

// ---------- HTML ----------
const sel = (id, value, opts) => `<select class="edit" id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${String(value) === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;

function prefsHTML(p) {
  return `
    <div class="agprefs">
      <label>Documents ${sel("pfDocs", p.docs, [["ask", "Ask each time"], ["tailored", "Tailor for each role"], ["original", "Send my originals"]])}</label>
      <label>Cover letter ${sel("pfCover", p.cover, [["ask", "Ask each time"], ["yes", "Always write one"], ["no", "Never"]])}</label>
      <label>Tailor my CV too ${sel("pfCv", p.includeCv, [["ask", "Ask each time"], ["yes", "Yes"], ["no", "No — resume only"]])}</label>
      <label>Review tailored documents ${sel("pfRevDocs", p.reviewDocs, [["ask", "Ask each time"], ["yes", "Always show me"], ["no", "Use them without asking"]])}</label>
      <label>Review the application before it's submitted ${sel("pfRevApp", p.reviewApp, [["ask", "Ask each time"], ["yes", "Always — I approve every submit"], ["no", "No — submit when complete"]])}</label>
      <label>Push back when fit is below ${sel("pfLowFit", String(p.lowFitThreshold), [3, 4, 5, 6, 7].map(n => [String(n), `${n} / 10`]))}</label>
      <label>Browser for filling in forms ${sel("pfBrowser", browserChoice(p), [["chrome", "Google Chrome"], ["msedge", "Microsoft Edge"]])}</label>
    </div>
    <label class="check"><input type="checkbox" id="pfAsk" ${p.askQuestions ? "checked" : ""}> Let the agent ask me about skills a posting wants that my documents don't show</label>
    <p class="agwarn" id="pfNoReview" ${p.reviewApp === "no" ? "" : "hidden"}>Your agent will <b>submit applications in your name</b> without showing you the form first.</p>`;
}

function factsHTML() {
  const facts = allFacts();
  if (!facts.length) return `<p class="hint">Nothing yet. When a posting asks for something your documents don't show, your agent asks you — and your answers are kept here, so it never asks twice and never claims more than you said.</p>`;
  const ans = { yes: "✓ yes", some: "≈ some", no: "✗ no" };
  return `<div class="facts">${facts.map(f => `<div class="factrow">
      <span class="fans ${esc(f.answer)}">${esc(ans[f.answer] || f.answer)}</span>
      <span class="ftopic"><b>${esc(f.topic)}</b>${f.detail ? ` — ${esc(f.detail)}` : ""}${f.company ? ` <span class="hint">(${esc(f.company)}, ${esc(f.at)})</span>` : ""}</span>
      <button class="btn tiny ghost" data-action="delfact" data-id="${esc(f.id)}" title="Forget this — the agent may ask again">Forget</button>
    </div>`).join("")}</div>`;
}

const searchHeading = enabled => `Automatic search is ${enabled ? '<span class="good">ON</span>' : '<span class="bad">OFF</span>'}`;

/** One "Recent runs" row (exported for the tests). */
export function runRowHTML(r) {
  return `<div class="runrow"><span class="rd">${esc(r.date ? fmtDate(r.date) : "—")}</span>
        <span class="rc"><b class="good">+${Number(r.added) || 0}</b> added · <b class="warn">${Number(r.deprecated) || 0}</b> deprecated · ${Number(r.verified) || 0} verified${r.to_review ? ` · ${Number(r.to_review)} to review` : ""}${r.resurrected ? ` · ${Number(r.resurrected)} restored` : ""}${r.review_deferred ? ` · ${Number(r.review_deferred)} held back (review list full)` : ""}</span>
        ${r.notes ? `<span class="rn">${esc(r.notes)}</span>` : ""}</div>`;
}

export function panelHTML(profileRaw, profileEmpty, a, log, files, sections = []) {
  const runs = (Array.isArray(log?.runs) ? log.runs : []).slice(0, 6);
  const profileText = profileEmpty ? JSON.stringify(STARTER_PROFILE, null, 2) : JSON.stringify(profileRaw, null, 2);
  const lastRun = a.last_run ? fmtDate(a.last_run) : "never";
  const prefs = getPrefs();
  const runLog = runs.length ? runs.map(runRowHTML).join("") : `<p class="hint">No searches yet. The first one will appear here.</p>`;

  return `
  <div class="agsection">
    <h3>Job Hound on your computer</h3>
    <div id="agStatus"><p class="hint">Checking…</p></div>
  </div>

  <div class="agsection">
    <h3>Setup</h3>
    <p class="hint">What Job Hound scores roles on (the factors you have on, your own ones, the housing it looks up), which employers it starts from, and a setup file to keep or move your choices. You can also run the setup walk-through again from there.</p>
    <div class="agrow"><button class="btn" id="agSetup" type="button">Open setup…</button></div>
  </div>

  <div class="agsection">
    <h3>Applying for you</h3>
    <p class="hint">What 🚀 Apply does by default. Leave anything on <b>Ask each time</b> to choose per role; set them all and Apply starts in one click. The browser opens on the computer Job Hound runs on.</p>
    ${prefsHTML(prefs)}
    <div class="agrow"><button class="btn" id="agApplicant">Your application details…</button>
      <span class="hint">Contact info, work authorization, salary and the standard questions forms ask.</span></div>
  </div>

  <div class="agsection">
    <h3>Resume &amp; CV</h3>
    <p class="hint">Your originals. Mark which is your resume and which your CV — a <b>.docx</b> is best: tailoring edits it in place so the layout survives. Tailored versions are saved per role in your documents, in the <b>tailored</b> folder.</p>
    <label class="filebtn btn">＋ Upload document <input type="file" id="agFile" accept=".pdf,.doc,.docx" hidden></label>
    <span class="hint" id="agUpStatus"></span>
    <div class="filelist" id="agFiles">${files.length ? files.map(f => fileRow(f, prefs)).join("") : '<p class="hint">No documents uploaded yet.</p>'}</div>
  </div>

  <div class="agsection">
    <h3>What you've told your agent</h3>
    <div id="agFacts">${factsHTML()}</div>
  </div>

  <div class="agsection">
    <div class="agtoggle">
      <div><h3 id="agSearchHead">${searchHeading(a.enabled)}</h3>
        <p class="hint">Finds and scores new roles on a schedule. When OFF, nothing searches unless you press Run now.</p></div>
      <label class="switch"><input type="checkbox" id="agEnabled" ${a.enabled ? "checked" : ""}><span class="track"></span></label>
    </div>
    <div class="agsched">
      <label>How often ${sel("agCadence", a.cadence, CADENCES)}</label>
      <span class="hint" id="agSchedStatus"></span>
    </div>
    <div class="agstat">
      <span>Next search due: <b id="agNextRun">${esc(nextDueLabel(a))}</b></span><span>Last search: <b id="agLastRun">${esc(lastRun)}</b></span>
    </div>
    <p class="hint">A search starts when one is due and Job Hound is running on your computer.</p>
    <div class="agtoggle">
      <p class="hint"><b>Run now</b> starts a full search straight away, on your computer, whether the schedule is on or off.</p>
      <button class="btn primary" id="agRunNow">▶ Run now</button>
    </div>
    <div class="agprogress" id="agProgress" hidden><div class="agpbar"><i></i></div><pre id="agProgressLog"></pre></div>
    <span class="hint" id="agRunStatus"></span>
  </div>

  <div class="agsection">
    <h3>Recent runs</h3>
    <div class="runlog">${runLog}</div>
  </div>

  ${sectionSlot(sections, "providers")}

  <details class="agsection agadv">
    <summary>Advanced — search profile as JSON</summary>
    <p class="hint">${profileEmpty
      ? "Starter template below — 👤 Profile is the easier way to fill it in."
      : "Exactly what your agent searches for. 👤 Profile edits the same thing with a form. Must be valid JSON."}</p>
    <textarea id="agProfile" rows="12" spellcheck="false">${esc(profileText)}</textarea>
    <div class="agrow">
      <button class="btn" id="agSaveProfile">Save profile</button>
      <span class="hint" id="agProfileStatus"></span>
    </div>
  </details>

  ${sectionSlot(sections, "phone")}`;
}

// ---------- the status section ----------
async function renderStatus() {
  if (!$("agStatus")) return;
  const av = await agentAvailability(true);
  const el = $("agStatus");
  if (el) el.innerHTML = statusHTML(av);
}

// ---------- the application-details form ----------
export function openApplicantModal(back) {
  const a = getApplicant();
  const eeo = a.eeo || {};
  const extra = (a.extra || []).map(x => `${x.q} | ${x.a}`).join("\n");
  const s = (id, v, opts) => sel(id, v || "", opts);
  modal(`<h2>Your application details</h2>
    <p class="hint">What your agent types into application forms. Anything left blank, it asks you for (or takes from your resume's header). Kept in Job Hound on your computer.</p>
    <div class="pfsec"><h3>Contact</h3><div class="editgrid">
      <div><label>Full name</label><input class="edit" id="apName" value="${esc(a.name || "")}" autocomplete="name"></div>
      <div><label>Email</label><input class="edit" id="apEmail" value="${esc(a.email || "")}" autocomplete="email"></div>
      <div><label>Phone</label><input class="edit" id="apPhone" value="${esc(a.phone || "")}" autocomplete="tel"></div>
      <div><label>City, state</label><input class="edit" id="apLoc" value="${esc(a.location || "")}"></div>
      <div><label>LinkedIn</label><input class="edit" id="apLinkedin" value="${esc(a.linkedin || "")}" placeholder="https://linkedin.com/in/…"></div>
      <div><label>Website / portfolio</label><input class="edit" id="apSite" value="${esc(a.website || "")}"></div>
    </div></div>
    <div class="pfsec"><h3>Eligibility &amp; logistics</h3><div class="editgrid">
      <div><label>Work authorization</label>${s("apAuth", a.workAuth, [["", "Ask me"], ["U.S. citizen", "U.S. citizen"], ["U.S. permanent resident", "U.S. permanent resident"], ["Authorized to work in the U.S. without sponsorship", "Authorized, no sponsorship needed"], ["Will need visa sponsorship", "Will need visa sponsorship"]])}</div>
      <div><label>Need sponsorship now or later?</label>${s("apSpons", a.sponsorship, [["", "Ask me"], ["No", "No"], ["Yes", "Yes"]])}</div>
      <div><label>Willing to relocate?</label>${s("apReloc", a.relocate, [["", "Ask me"], ["Yes", "Yes"], ["No", "No"]])}</div>
      <div><label>Earliest start</label><input class="edit" id="apStart" value="${esc(a.startDate || "")}" placeholder="e.g. March 1, or 2 weeks' notice"></div>
      <div><label>Salary questions</label>${s("apSalary", a.salaryAnswer, [["", "Ask me each time"], ["target", "Use my target from 👤 Profile"], ["posted", "Use the posted range"], ["decline", "Leave blank where optional"]])}</div>
      <div><label>"How did you hear about us?"</label><input class="edit" id="apSource" value="${esc(a.source || "")}" placeholder="Company website"></div>
    </div></div>
    <div class="pfsec"><h3>Voluntary self-identification</h3>
      <p class="hint">Blank = "Decline to answer" wherever a form offers it. Fill in only what you want shared.</p>
      <div class="editgrid">
        <div><label>Gender</label><input class="edit" id="apGender" value="${esc(eeo.gender || "")}" placeholder="Decline to answer"></div>
        <div><label>Race / ethnicity</label><input class="edit" id="apRace" value="${esc(eeo.race || "")}" placeholder="Decline to answer"></div>
        <div><label>Veteran status</label><input class="edit" id="apVet" value="${esc(eeo.veteran || "")}" placeholder="Decline to answer"></div>
        <div><label>Disability</label><input class="edit" id="apDis" value="${esc(eeo.disability || "")}" placeholder="Decline to answer"></div>
      </div></div>
    <div class="pfsec"><h3>Standard answers</h3>
      <p class="hint">Questions forms keep asking. One per line: <code>question | answer</code></p>
      <textarea class="edit" id="apExtra" rows="4" placeholder="Are you willing to work onsite five days a week? | Yes&#10;Do you have a non-compete? | No">${esc(extra)}</textarea></div>
    <div class="modalactions">
      <button class="btn ghost" id="apBack">${back ? "Back" : "Cancel"}</button>
      <button class="btn primary" id="apSave">Save</button>
    </div>`);
  const v = id => $(id).value.trim();
  $("apBack").addEventListener("click", () => (back ? back() : closeModal()));
  $("apSave").addEventListener("click", () => {
    setApplicant({
      name: v("apName"), email: v("apEmail"), phone: v("apPhone"), location: v("apLoc"),
      linkedin: v("apLinkedin"), website: v("apSite"), workAuth: v("apAuth"), sponsorship: v("apSpons"),
      relocate: v("apReloc"), startDate: v("apStart"), salaryAnswer: v("apSalary"), source: v("apSource"),
      eeo: { gender: v("apGender"), race: v("apRace"), veteran: v("apVet"), disability: v("apDis") },
      extra: v("apExtra").split("\n").map(l => l.split("|")).filter(x => x.length >= 2 && x[0].trim() && x[1].trim())
        .map(([q, ...rest]) => ({ q: q.trim(), a: rest.join("|").trim() })).slice(0, 40)
    });
    if (back) back(); else closeModal();
  });
}

// ---------- wiring ----------
function showSchedule(a) {
  if ($("agSearchHead")) $("agSearchHead").innerHTML = searchHeading(a.enabled);
  if ($("agEnabled")) $("agEnabled").checked = a.enabled;
  if ($("agCadence")) $("agCadence").value = a.cadence;
  if ($("agNextRun")) $("agNextRun").textContent = nextDueLabel(a);
  if ($("agLastRun")) $("agLastRun").textContent = a.last_run ? fmtDate(a.last_run) : "never";
}

function wirePanel() {
  // application defaults — saved as soon as they change
  const pmap = { pfDocs: "docs", pfCover: "cover", pfCv: "includeCv", pfRevDocs: "reviewDocs", pfRevApp: "reviewApp", pfBrowser: "browser" };
  Object.entries(pmap).forEach(([id, key]) => $(id).addEventListener("change", e => {
    setPrefs({ [key]: e.target.value });
    if (id === "pfRevApp") $("pfNoReview").hidden = e.target.value !== "no";
  }));
  $("pfLowFit").addEventListener("change", e => setPrefs({ lowFitThreshold: Number(e.target.value) }));
  $("pfAsk").addEventListener("change", e => setPrefs({ askQuestions: e.target.checked }));
  $("agApplicant").addEventListener("click", () => openApplicantModal(openAgentPanel));
  // Setup is its own panel (setup.js), loaded when asked for; Back returns here.
  $("agSetup").addEventListener("click", async () => {
    try { (await import("./setup.js")).openSetupPanel({ back: openAgentPanel }); }
    catch (err) { alertModal("Couldn't open setup", err?.message || String(err)); }
  });

  // which upload is the resume / the CV
  $("agFiles").addEventListener("change", e => {
    const s = e.target.closest('[data-action="filerole"]');
    if (!s) return;
    const p = getPrefs();
    const sources = { ...p.sources };
    for (const k of ["resume", "cv"]) if (sources[k] === s.dataset.name) sources[k] = "";
    if (s.value) sources[s.value] = s.dataset.name;
    setPrefs({ sources });
    $("agFiles").querySelectorAll('[data-action="filerole"]').forEach(o => {
      if (o !== s && o.value === s.value) o.value = "";
    });
  });

  // forget a fact
  $("agFacts").addEventListener("click", e => {
    const b = e.target.closest('[data-action="delfact"]');
    if (!b) return;
    removeFact(b.dataset.id);
    $("agFacts").innerHTML = factsHTML();
  });

  // the search on/off switch and how often — merged into the freshest row
  $("agEnabled").addEventListener("change", async e => {
    const enabled = e.target.checked;
    try { showSchedule(normAgent(await saveAgent({ enabled }))); }
    catch (err) { e.target.checked = !enabled; alertModal("Couldn't save", err.message || String(err)); }
  });
  $("agCadence").addEventListener("change", async e => {
    const st = $("agSchedStatus");
    st.textContent = "Saving…";
    try { showSchedule(normAgent(await saveAgent({ cadence: e.target.value }))); st.textContent = "✓ Saved"; }
    catch (err) { st.textContent = ""; alertModal("Couldn't save", err.message || String(err)); }
  });

  // run now
  $("agRunNow").addEventListener("click", async () => {
    const st = $("agRunStatus"), btn = $("agRunNow");
    btn.disabled = true;
    st.textContent = "Starting…";
    try {
      const { task, already } = await startSearch();
      if (!$("agRunStatus")) return;
      followSearch(task);
      if (already && isActiveTask(task)) st.textContent = "A search was already running — following it.";
    } catch (err) {
      btn.disabled = false;
      st.textContent = "";
      alertModal("Couldn't start the search", err.message || String(err));
    }
  });

  // upload
  $("agFile").addEventListener("change", async e => {
    const f = e.target.files[0];
    if (!f) return;
    const st = $("agUpStatus");
    st.textContent = "Uploading…";
    try {
      await uploadDocument(f);
      st.textContent = "✓ Uploaded.";
      await refreshFiles();
    } catch (err) { st.textContent = ""; alertModal("Upload failed", err.message || String(err)); }
    finally { e.target.value = ""; }
  });

  // remove a document
  $("agFiles").addEventListener("click", async e => {
    const btn = e.target.closest('[data-action="delfile"]');
    if (!btn) return;
    try {
      await deleteDocument(btn.dataset.name);
      await refreshFiles();
    } catch (err) { alertModal("Couldn't remove", err.message || String(err)); }
  });

  // save profile JSON (advanced)
  $("agSaveProfile").addEventListener("click", async () => {
    const st = $("agProfileStatus");
    const raw = $("agProfile").value.trim();
    let parsed;
    try { parsed = raw ? JSON.parse(raw) : {}; }
    catch { alertModal("Invalid JSON", "The profile must be valid JSON. Fix the syntax and try again."); return; }
    st.textContent = "Saving…";
    try { await putSetting("profile", parsed); st.textContent = "✓ Saved"; }
    catch (err) { st.textContent = ""; alertModal("Couldn't save", err.message || String(err)); }
  });
}

// Keep the "what you've told your agent" list live while the panel is open.
on("kv-change", e => { if (e.detail === "skill_facts" && typeof document !== "undefined" && $("agFacts")) $("agFacts").innerHTML = factsHTML(); });
// The status line names the model each step uses: draw it again when a choice
// in AI providers & models changes (sync.js passes the feed's "providers"
// event on).
on("providers", () => { if (typeof document !== "undefined" && $("agStatus")) renderStatus().catch(() => {}); });
// And when a task starts, waits on the user or ends ("task" from the feed, a
// change of state only): the counts in the line change, and a scheduled search
// that was waiting for a model may just have started. Job Hound's scheduler
// records why it did or didn't start a search a moment AFTER it tells the
// windows the providers changed, so a line drawn on that event alone could
// keep saying the search waits for a model when it is already running.
const taskStates = new Map();
on("task", e => {
  const t = e?.detail;
  if (!isObj(t) || !t.id || taskStates.get(t.id) === t.state) return;
  if (taskStates.size > 500) taskStates.clear();
  taskStates.set(t.id, t.state);
  if (typeof document !== "undefined" && $("agStatus")) renderStatus().catch(() => {});
});
