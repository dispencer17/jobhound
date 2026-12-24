// Agent work on a role — the user-facing half: the Apply / Tailor dialogs, the
// dialogs for each thing the agent can pause on, the documents review, the
// "Apply with your agent" section on every role, and the inbox rows.
// The engine (records, tasks on Job Hound, documents) is apply.js.
import { getJob, archiveJob } from "./state.js";
import { getApplication, allApplications, getPrefs, setPrefs } from "./kv.js";
import { agentAvailability, unavailableSentence, fetchTaskFile } from "./bridge.js";
import {
  STAGE, TERMINAL, needsUser, progressOf, startWork, respond, approveDocs, reviseDocs, discardDocs,
  cancelWork, dismiss, docBlob, docTextAt, pumpSoon, browserChoice
} from "./apply.js";
import { modal, closeModal, alertModal, confirmModal } from "./modals.js";
import { logDecision } from "./review.js";
import { esc, fmtDate, emit } from "./util.js";

const $ = id => document.getElementById(id);
const box = () => $("modalbox");

// ---------- small helpers ----------
export function toast(html, ms = 6000) {
  let t = $("agtoast");
  if (!t) {
    t = document.createElement("div");
    t.id = "agtoast"; t.className = "agtoast"; t.setAttribute("role", "status");
    document.body.appendChild(t);
  }
  t.innerHTML = html;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), ms);
}

// Where agent work stands from this window. `av` is bridge.js agentAvailability().
export function agentLine(av, { applying = false } = {}) {
  if (av?.ok) {
    const browser = browserChoice() === "msedge" ? "Edge" : "Chrome";
    return `<p class="agbridge on">● Job Hound on your computer is ready${applying ? ` · it will open ${browser} there when it's time to fill in the form` : ""}.</p>`;
  }
  return `<p class="agbridge off">○ ${unavailableSentence(av?.reason, { queued: true })}</p>`;
}

// A phone that isn't paired can't start anything: say how to pair, and stop.
function pairFirst() {
  modal(`<h2>Pair this phone first</h2>
    <p>${unavailableSentence("unpaired")}</p>
    <div class="modalactions"><button class="btn primary" data-action="close-modal">OK</button></div>`);
}

// Nor can a window on the computer that Job Hound did not let in (or no
// longer does): only Job Hound can open it again.
function letInFirst() {
  modal(`<h2>Open Job Hound again first</h2>
    <p>${unavailableSentence("locked")}</p>
    <div class="modalactions"><button class="btn primary" data-action="close-modal">OK</button></div>`);
}

// ---------- documents: shown and saved from blob: addresses ----------
// A document comes through api() like every other request, so it carries
// this window's page token, and the page hands the browser a blob: address
// made from its bytes. An /api address loaded by the browser itself (a frame,
// a link, a new window) would go without that token, and Job Hound would
// refuse it.

/**
 * Save a stored document under `name` (the file's own name when there is
 * none), through the browser's own download. Rejects with the reason when it
 * cannot be fetched. `get`, `doc` and `urls` are for tests.
 */
export async function saveDocument(path, name, { get = docBlob, doc = globalThis.document, urls = globalThis.URL } = {}) {
  const blob = await get(path);
  const href = urls.createObjectURL(blob);
  const a = doc.createElement("a");
  a.href = href;
  a.download = String(name || "").trim() || String(path || "").split("/").pop() || "document";
  a.rel = "noopener";
  a.hidden = true;
  doc.body?.appendChild?.(a);
  a.click();
  a.remove?.();
  // Some browsers read the address only after click() returns: let it go a
  // little later. (unref: under Node, where the tests run, the wait must not
  // keep the process up; a browser's timer has no such method.)
  const later = setTimeout(() => { try { urls.revokeObjectURL(href); } catch { /* already gone */ } }, 60_000);
  later?.unref?.();
}

function download(path, name) {
  saveDocument(path, name).catch(err =>
    toast(`⚠ Couldn't download <b>${esc(name || "the document")}</b>: ${esc(err?.message || String(err))}`, 10000));
}

/**
 * The tailored-documents dialog's preview: one stored page at a time, in a
 * frame with sandbox="" (no scripts, no forms, no navigation, an origin of its
 * own), from a blob: address. Job Hound sends its stored pages with a sandbox
 * policy of its own, but a blob: page gets no policy from it, so the frame's
 * sandbox is what holds. The address shown before is let go when the preview
 * changes; a preview asked for while another was loading wins, and the late
 * one is dropped. `get`, `doc` and `urls` are for tests.
 * → { show(path, title) → Promise<boolean> (false: overtaken), clear() }
 */
export function createPreview(pane, { get = docBlob, doc = globalThis.document, urls = globalThis.URL } = {}) {
  let shown = "";
  let turn = 0;
  const release = () => {
    if (!shown) return;
    try { urls.revokeObjectURL(shown); } catch { /* already gone */ }
    shown = "";
  };
  return {
    async show(path, title = "Preview") {
      const mine = ++turn;
      let blob;
      try { blob = await get(path); }
      catch (err) {
        if (mine !== turn) return false;
        release();
        throw err;
      }
      if (mine !== turn) return false;
      release();
      shown = urls.createObjectURL(blob);
      const frame = doc.createElement("iframe");
      frame.className = "agframe";
      frame.setAttribute("sandbox", "");
      frame.setAttribute("title", title);
      frame.src = shown;
      pane.innerHTML = "";
      pane.appendChild(frame);
      return true;
    },
    /** Something else takes the pane (the change list), or a new dialog opens. */
    clear() { turn++; release(); }
  };
}
// The preview of the dialog open now: a new dialog lets the last one's address go.
let openPreview = null;

/** One sentence naming the files that couldn't be copied into your documents
 *  (an older copy open in another program, usually). "" when there are none. */
export function notSavedHTML(list) {
  const items = (Array.isArray(list) ? list : []).filter(x => x && x.name);
  if (!items.length) return "";
  return `<div class="agwarn"><b>${items.length === 1 ? "One file wasn't" : `${items.length} files weren't`} saved to your documents:</b> ${items.map(x => `${esc(x.name)}${x.error ? ` — ${esc(x.error)}` : ""}`).join("; ")}</div>`;
}

/** The agent reports a submit the user never approved in Job Hound (review
 *  was on): say so plainly, and where to look. "" for any other record. */
const unapproved = r => !!r && r.stage === "submitted" && r.applied?.notApproved === true;
function unapprovedHTML(r) {
  if (!unapproved(r)) return "";
  return `<div class="agwarn"><b>Submitted without your approval in Job Hound.</b> You asked to review this application before it was sent, but your agent reports it was submitted without your OK here — the employer's site may have sent it on its own. Check the employer's site, or your email, to see what was sent.</div>`;
}

function lowFitBanner(job, prefs) {
  const fit = job.scores?.rolefit;
  if (fit == null || fit >= prefs.lowFitThreshold) return "";
  const why = job.why?.rolefit?.note;
  return `<div class="agwarn"><b>Fit looks low — ${esc(fit)}/10.</b> ${why ? esc(why) : ""}
    <br>Your agent will check the posting against your resume first and tell you plainly before going further.</div>`;
}

const yes = v => v === "yes";
const pick = (v, dflt) => (v === "ask" || v == null ? dflt : v);

// ---------- Apply / Tailor dialogs ----------
export async function openApplyDialog(jobId) {
  const job = getJob(jobId);
  if (!job) return;
  if (!job.link) { alertModal("No posting link", "Add the posting's link to this role first (open it → Job link). Your agent applies through the employer's own page."); return; }
  const prefs = getPrefs();
  const rec = getApplication(jobId);
  if (rec && !TERMINAL.has(rec.stage) && !rec.hidden) { openAgentDialog(jobId); return; }
  const av = await agentAvailability();
  if (av.reason === "unpaired") { pairFirst(); return; }
  if (av.reason === "locked") { letInFirst(); return; }

  // Defaults set for everything and nothing to warn about → straight in.
  const allSet = ["docs", "reviewDocs", "reviewApp", "cover", "includeCv"].every(k => prefs[k] !== "ask");
  const lowFit = (job.scores?.rolefit ?? 10) < prefs.lowFitThreshold;
  if (allSet && !lowFit) {
    const choices = {
      docs: prefs.docs, reviewDocs: yes(prefs.reviewDocs), reviewApp: yes(prefs.reviewApp),
      cover: yes(prefs.cover), cv: yes(prefs.includeCv)
    };
    startWork(jobId, "apply", choices);
    toast(`🚀 Applying to <b>${esc(job.company)}</b> with your defaults — ${choices.docs === "tailored" ? "tailored documents" : "your original documents"}${choices.reviewApp ? ", and you'll approve the form before it's sent" : ""}.${av.ok ? "" : ` ${unavailableSentence(av.reason, { queued: true })}`} <button class="btn tiny" data-ag="open" data-job="${esc(jobId)}">Details</button>`, av.ok ? 6000 : 10000);
    return;
  }

  const approved = rec?.docs?.status === "approved" ? rec.docs : null;
  const docsDefault = pick(prefs.docs, "tailored");
  modal(`<h2>🚀 Apply with your agent</h2>
    <p class="hint"><b>${esc(job.role)}</b> — ${esc(job.company)}${job.loc ? ` · ${esc(job.loc)}` : ""}</p>
    ${agentLine(av, { applying: true })}
    ${lowFitBanner(job, prefs)}
    <div class="agform">
      <fieldset><legend>Which documents?</legend>
        <label class="radio"><input type="radio" name="apDocs" value="tailored" ${docsDefault === "tailored" && !approved ? "checked" : ""}> Tailor them to this posting
          <span class="hint">— emphasis only, never new claims; every change is shown to you</span></label>
        ${approved ? `<label class="radio"><input type="radio" name="apDocs" value="reuse" checked> Use the tailored set from ${esc(fmtDate(approved.createdAt))} <span class="hint">(you approved it)</span></label>` : ""}
        <label class="radio"><input type="radio" name="apDocs" value="original" ${docsDefault === "original" && !approved ? "checked" : ""}> My originals, as uploaded</label>
      </fieldset>
      <fieldset><legend>Also</legend>
        <label class="check"><input type="checkbox" id="apCover" ${yes(prefs.cover) ? "checked" : ""}> Write a tailored cover letter</label>
        <label class="check"><input type="checkbox" id="apCv" ${yes(prefs.includeCv) ? "checked" : ""}> Tailor my CV too, and attach it if the form asks for one</label>
      </fieldset>
      <fieldset><legend>Before anything is sent</legend>
        <label class="check"><input type="checkbox" id="apRevDocs" ${pick(prefs.reviewDocs, "yes") === "yes" ? "checked" : ""}> Let me review tailored documents first</label>
        <label class="check"><input type="checkbox" id="apRevApp" ${pick(prefs.reviewApp, "yes") === "yes" ? "checked" : ""}> Let me review the filled-in application before it's submitted</label>
        <p class="agwarn" id="apNoReview" hidden>Without this, your agent <b>submits the application in your name</b> as soon as the form is complete. It still asks you anything your documents and details don't answer.</p>
      </fieldset>
      <label class="check remember"><input type="checkbox" id="apRemember"> Make these my defaults and skip this step next time <span class="hint">(change them in ⚙ Agent)</span></label>
    </div>
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Cancel</button>
      <button class="btn primary" id="apGo">🚀 Start</button>
    </div>`);

  const noRev = () => { $("apNoReview").hidden = $("apRevApp").checked; };
  $("apRevApp").addEventListener("change", noRev);
  noRev();
  $("apGo").addEventListener("click", () => {
    const docsSel = box().querySelector('input[name="apDocs"]:checked')?.value || "tailored";
    const choices = {
      docs: docsSel === "original" ? "original" : "tailored",
      cover: $("apCover").checked, cv: $("apCv").checked,
      reviewDocs: $("apRevDocs").checked, reviewApp: $("apRevApp").checked
    };
    if ($("apRemember").checked) {
      setPrefs({
        docs: choices.docs, cover: choices.cover ? "yes" : "no", includeCv: choices.cv ? "yes" : "no",
        reviewDocs: choices.reviewDocs ? "yes" : "no", reviewApp: choices.reviewApp ? "yes" : "no"
      });
    }
    closeModal();
    startWork(jobId, "apply", choices, { retailor: docsSel === "tailored" });
    toast(`🚀 Started on <b>${esc(job.company)}</b>. Progress shows in the role's <b>Apply with your agent</b> section; anything it needs from you lands in <b>Needs your input</b>.`);
  });
}

export async function openTailorDialog(jobId) {
  const job = getJob(jobId);
  if (!job) return;
  const prefs = getPrefs();
  const rec = getApplication(jobId);
  if (rec && !TERMINAL.has(rec.stage) && !rec.hidden) { openAgentDialog(jobId); return; }
  const av = await agentAvailability();
  if (av.reason === "unpaired") { pairFirst(); return; }
  if (av.reason === "locked") { letInFirst(); return; }
  modal(`<h2>📝 Tailor documents for this role</h2>
    <p class="hint"><b>${esc(job.role)}</b> — ${esc(job.company)}. Nothing is sent anywhere — you get the files, and a list of every change and why.</p>
    ${agentLine(av)}
    ${lowFitBanner(job, prefs)}
    <div class="agform">
      <fieldset><legend>Make</legend>
        <label class="check"><input type="checkbox" id="tlResume" checked> Resume</label>
        <label class="check"><input type="checkbox" id="tlCv" ${yes(prefs.includeCv) ? "checked" : ""}> CV</label>
        <label class="check"><input type="checkbox" id="tlCover" ${yes(prefs.cover) ? "checked" : ""}> Cover letter</label>
      </fieldset>
      <fieldset><legend>How</legend>
        <label class="check"><input type="checkbox" id="tlAsk" ${prefs.askQuestions ? "checked" : ""}> Ask me first about skills the posting wants that my documents don't show</label>
        <label class="check"><input type="checkbox" id="tlReview" ${pick(prefs.reviewDocs, "yes") === "yes" ? "checked" : ""}> Show me the changes to approve</label>
      </fieldset>
    </div>
    <p class="hint">The agent rewords and reorders what's already true about you. Anything it can't back with your resume, CV or your own answers is removed by a fact-check before you see it.</p>
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Cancel</button>
      <button class="btn primary" id="tlGo">📝 Tailor</button>
    </div>`);
  $("tlGo").addEventListener("click", () => {
    const choices = { docs: "tailored", cover: $("tlCover").checked, cv: $("tlCv").checked, reviewDocs: $("tlReview").checked, reviewApp: true };
    if (!$("tlResume").checked && !choices.cover && !choices.cv) return;
    if ($("tlAsk").checked !== prefs.askQuestions) setPrefs({ askQuestions: $("tlAsk").checked });
    closeModal();
    startWork(jobId, "tailor", choices, { skipQuestions: !$("tlAsk").checked });
    toast(`📝 Tailoring for <b>${esc(job.company)}</b> — usually 2–4 minutes.`);
  });
}

// ---------- the agent dialog: whatever this role's record needs ----------
export function openAgentDialog(jobId) {
  const job = getJob(jobId);
  const r = getApplication(jobId);
  if (!job || !r) return;
  if (r.stage === "waiting" && r.waiting) {
    const w = r.waiting;
    if (w.type === "questions") return questionsDialog(job, r, w);
    if (w.type === "low-fit") return lowFitDialog(job, r, w);
    if (w.type === "question") return agentQuestionDialog(job, r, w);
    if (w.type === "user-action") return userActionDialog(job, r, w);
    if (w.type === "review-application") return appReviewDialog(job, r, w);
    if (w.type === "handoff") return handoffDialog(job, r, w);
  }
  if (r.stage === "review-docs" || ((r.stage === "tailored" || r.stage === "submitted") && r.docs)) return docsReviewDialog(job, r);
  return statusDialog(job, r);
}

// What a dialog answers: the task and the question it showed, as the record
// held them when it opened. respond() refuses the answer once the record has
// moved on (answered elsewhere, a new question, a new attempt).
const askedOf = (r, w) => ({ taskId: r.taskId || "", since: w?.since || "" });

async function send(jobId, input, asked, after) {
  try {
    await respond(jobId, input, asked);
    closeModal();
    if (after) after();
  } catch (e) {
    alertModal("Couldn't send that to your agent", e.message || String(e));
  }
}

function header(title, job) {
  return `<h2>${title}</h2><p class="hint"><b>${esc(job.role)}</b> — ${esc(job.company)}</p>`;
}

function fitBlock(fit) {
  if (!fit) return "";
  const cls = fit.score >= 8 ? "good" : fit.score >= 6 ? "okay" : fit.score >= 4 ? "bad" : "poor";
  const verdict = String(fit.verdict || "");
  return `<div class="agfit"><span class="agfitscore ${cls}">${esc(fit.score)}<small>/10</small></span>
    <div><b>${esc(verdict.charAt(0).toUpperCase() + verdict.slice(1))} fit</b> — ${esc(fit.summary || "")}</div></div>`;
}

function questionsDialog(job, r, w) {
  const asked = askedOf(r, w);
  const qs = w.questions || [];
  modal(`${header("A few questions before I edit anything", job)}
    ${fitBlock(w.fit)}
    <p>The posting asks for things your documents don't show. If you have them, I can bring them forward; if not, "No" is a useful answer — it keeps them out. Your answers are saved under <b>⚙ Agent → What you've told your agent</b> and reused for future roles.</p>
    <div class="agqs">${qs.map(q => `
      <div class="agq" data-q="${esc(q.id)}">
        <div class="agqq">${esc(q.question)}</div>
        ${q.why ? `<div class="hint">${esc(q.why)}</div>` : ""}
        <div class="fbchips" role="radiogroup">${(q.options || []).map(o => `<button type="button" class="fbchip" data-opt="${esc(o)}" aria-pressed="false">${esc(o)}</button>`).join("")}
          <button type="button" class="fbchip skip" data-opt="skip" aria-pressed="false">Skip</button></div>
        <input class="edit" data-detail placeholder="Detail (optional) — where, how much, which tools">
      </div>`).join("")}</div>
    <div class="modalactions">
      <button class="btn ghost" id="qsSkip">Skip all — tailor with what you have</button>
      <button class="btn primary" id="qsSend">Send answers</button>
    </div>`);
  box().querySelector(".agqs").addEventListener("click", e => {
    const c = e.target.closest(".fbchip");
    if (!c) return;
    c.parentElement.querySelectorAll(".fbchip").forEach(x => { x.classList.toggle("on", x === c); x.setAttribute("aria-pressed", String(x === c)); });
  });
  $("qsSkip").addEventListener("click", () => send(job.id, { type: "questions", answers: qs.map(q => ({ id: q.id, answer: "skip" })) }, asked));
  $("qsSend").addEventListener("click", () => {
    const answers = [...box().querySelectorAll(".agq")].map(el => ({
      id: el.dataset.q,
      answer: el.querySelector(".fbchip.on")?.dataset.opt || (el.querySelector("[data-detail]").value.trim() ? "Yes" : "skip"),
      detail: el.querySelector("[data-detail]").value.trim()
    }));
    send(job.id, { type: "questions", answers }, asked);
  });
}

function lowFitDialog(job, r, w) {
  const asked = askedOf(r, w);
  const fit = w.fit || {};
  const apply = w.mode === "apply";
  const unmet = (w.requirements || []).filter(x => x.kind === "must" && (x.met === "no" || x.met === "unknown")).slice(0, 6);
  modal(`${header(w.again ? "Still looks like a long shot" : "This looks like a long shot", job)}
    ${fitBlock(fit)}
    <p>${esc(w.comment || "")}</p>
    ${(fit.dealbreakers || []).length ? `<div class="agwarn"><b>Likely dealbreakers:</b> ${esc(fit.dealbreakers.join("; "))}</div>` : ""}
    ${unmet.length ? `<p class="hint"><b>Must-haves your documents don't show:</b></p><ul class="agul">${unmet.map(x => `<li>${esc(x.text)}</li>`).join("")}</ul>` : ""}
    <label class="noteslabel" for="lfNote">Is the agent missing something? Tell it (optional)</label>
    <textarea class="edit" id="lfNote" rows="2" placeholder="e.g. I ran that kind of project myself for two years; the posting's 'clearance' is only preferred"></textarea>
    <div class="modalactions wrap">
      <button class="btn ghost danger" id="lfSkip" title="Moves it to Deprecated and tells your agent you're not interested">Not for me — archive it</button>
      <button class="btn ghost" id="lfStop">Stop here</button>
      ${apply ? `<button class="btn" id="lfTailor">Just tailor documents</button>` : ""}
      <button class="btn" id="lfNoteBtn">Re-check with my note</button>
      <button class="btn primary" id="lfGo">${apply ? "Apply anyway" : "Tailor anyway"}</button>
    </div>`);
  $("lfStop").addEventListener("click", () => send(job.id, { type: "low-fit", decision: "stop" }, asked));
  $("lfGo").addEventListener("click", () => send(job.id, { type: "low-fit", decision: "proceed" }, asked));
  $("lfTailor")?.addEventListener("click", () => send(job.id, { type: "low-fit", decision: "tailor-only" }, asked));
  $("lfNoteBtn").addEventListener("click", () => {
    const note = $("lfNote").value.trim();
    if (!note) { $("lfNote").focus(); return; }
    send(job.id, { type: "low-fit", decision: "note", note }, asked);
  });
  $("lfSkip").addEventListener("click", () => send(job.id, { type: "low-fit", decision: "skip" }, asked, () => archiveRole(job, "not a fit — you passed after the agent's fit check", ["low-fit"])));
}

function agentQuestionDialog(job, r, w) {
  const asked = askedOf(r, w);
  modal(`${header("Your agent has a question", job)}
    <p class="agqq">${esc(w.question)}</p>
    ${w.why ? `<p class="hint">${esc(w.why)}</p>` : ""}
    ${w.field ? `<p class="hint">For the form field: <b>${esc(w.field)}</b></p>` : ""}
    ${(w.options || []).length ? `<div class="fbchips">${w.options.map(o => `<button type="button" class="fbchip" data-opt="${esc(o)}">${esc(o)}</button>`).join("")}</div>` : ""}
    <input class="edit" id="aqAnswer" placeholder="Your answer">
    <p class="hint">Answer as you would on the form yourself — it's entered as written.</p>
    <div class="modalactions">
      <button class="btn ghost" id="aqNone">I'd rather not answer</button>
      <button class="btn primary" id="aqSend">Send</button>
    </div>`);
  box().querySelector(".fbchips")?.addEventListener("click", e => {
    const c = e.target.closest(".fbchip");
    if (c) send(job.id, { type: "question", answer: c.dataset.opt }, asked);
  });
  $("aqNone").addEventListener("click", () => send(job.id, { type: "question", answer: "" }, asked));
  $("aqSend").addEventListener("click", () => {
    const a = $("aqAnswer").value.trim();
    if (!a) { $("aqAnswer").focus(); return; }
    send(job.id, { type: "question", answer: a }, asked);
  });
  $("aqAnswer").addEventListener("keydown", e => { if (e.key === "Enter") $("aqSend").click(); });
}

function userActionDialog(job, r, w) {
  const asked = askedOf(r, w);
  modal(`${header("Your agent needs you in the browser", job)}
    <div class="agstep">${esc(w.instruction)}</div>
    <p class="hint">Look for the browser window your agent opened on the computer Job Hound runs on. Your agent never types passwords or solves CAPTCHAs — that part is yours. It carries on from where it stopped once you confirm.</p>
    <div class="modalactions">
      <button class="btn ghost" id="uaNo">I can't — stop</button>
      <button class="btn primary" id="uaYes">Done — carry on</button>
    </div>`);
  $("uaNo").addEventListener("click", () => send(job.id, { type: "user-action", done: false }, asked));
  $("uaYes").addEventListener("click", () => send(job.id, { type: "user-action", done: true }, asked));
}

async function appReviewDialog(job, r, w) {
  const asked = askedOf(r, w);
  const fields = w.fields || [];
  modal(`${header("Review before it's submitted", job)}
    <p>${esc(w.summary || "")}</p>
    <div class="agshot" id="arShot"><span class="hint">${w.screenshot ? "Loading screenshot…" : ""}</span></div>
    <table class="agfields"><tbody>${fields.map(f => `<tr><th>${esc(f.label)}</th><td>${esc(f.value)}</td></tr>`).join("") || `<tr><td class="hint">No field list was provided.</td></tr>`}</tbody></table>
    ${(w.documents || []).length ? `<p class="hint">Attached: ${esc(w.documents.join(" · "))}</p>` : ""}
    ${w.notes ? `<p class="hint">Agent's notes: ${esc(w.notes)}</p>` : ""}
    <p class="hint">The form is still open in the browser on your computer if you'd like to look at it there.</p>
    <label class="noteslabel" for="arNote">What should change? (for "Request changes")</label>
    <textarea class="edit" id="arNote" rows="2" placeholder="e.g. Salary expectation should be $85,000; leave 'How did you hear' blank"></textarea>
    <div class="modalactions wrap">
      <button class="btn ghost danger" id="arCancel">Cancel application</button>
      <button class="btn ghost" id="arManual" title="The agent stops and leaves the form open for you">I'll finish it myself</button>
      <button class="btn" id="arChanges">Request changes</button>
      <button class="btn primary" id="arApprove">✓ Approve &amp; submit</button>
    </div>`, { wide: true });
  $("arApprove").addEventListener("click", () => send(job.id, { type: "review-application", decision: "approve" }, asked,
    () => toast(`✓ Approved — your agent is submitting to <b>${esc(job.company)}</b>.`)));
  $("arChanges").addEventListener("click", () => {
    const note = $("arNote").value.trim();
    if (!note) { $("arNote").focus(); return; }
    send(job.id, { type: "review-application", decision: "changes", note }, asked);
  });
  $("arManual").addEventListener("click", () => send(job.id, { type: "review-application", decision: "manual" }, asked));
  $("arCancel").addEventListener("click", () => send(job.id, { type: "review-application", decision: "cancel" }, asked));
  if (w.screenshot && r.taskId) {
    try {
      const url = URL.createObjectURL(await fetchTaskFile(r.taskId, w.screenshot));
      const el = $("arShot");
      if (el) el.innerHTML = `<a href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="Screenshot of the filled-in application"></a>`;
    } catch {
      const el = $("arShot");
      if (el) el.innerHTML = `<span class="hint">The screenshot couldn't be loaded. The form is still open in the browser on the computer Job Hound runs on.</span>`;
    }
  }
}

function handoffDialog(job, r, w) {
  const asked = askedOf(r, w);
  modal(`${header(w.outcome === "blocked" ? "Your agent stopped" : "Over to you", job)}
    <p>${esc(w.summary || "")}</p>
    <p class="hint">The application is still open in the browser on your computer. Finish it there if you like — then tell Job Hound what happened so your tracker stays right.</p>
    <div class="modalactions">
      <button class="btn ghost" id="hoNo">I didn't submit it</button>
      <button class="btn primary" id="hoYes">I submitted it</button>
    </div>`);
  $("hoNo").addEventListener("click", () => send(job.id, { type: "handoff", submitted: false }, asked));
  $("hoYes").addEventListener("click", () => send(job.id, { type: "handoff", submitted: true }, asked));
}

// ---------- documents review ----------
const DOC_LABEL = { resume: "Resume", cv: "CV", cover: "Cover letter" };

async function docsReviewDialog(job, r) {
  const d = r.docs || {};
  const files = d.files || [];
  const docs = files.filter(f => DOC_LABEL[f.kind]);
  const draft = d.status === "draft" && r.stage === "review-docs";
  const cn = d.counts || {};
  const c = { changes: Number(cn.changes) || 0, softened: Number(cn.softened) || 0, dropped: Number(cn.dropped) || 0 };   // numbers only into the page
  modal(`${header(draft ? "Review your tailored documents" : "Tailored documents", job)}
    ${unapprovedHTML(r)}
    ${fitBlock(r.fit)}
    ${d.strategy ? `<p><b>What I emphasised:</b> ${esc(d.strategy)}</p>` : ""}
    ${(d.warnings || []).map(w => `<div class="agwarn">${esc(w)}</div>`).join("")}
    ${notSavedHTML(d.notSaved)}
    <p class="hint">${c.changes} change${c.changes === 1 ? "" : "s"} made${c.softened ? ` · ${c.softened} toned down by the fact-check` : ""}${c.dropped ? ` · ${c.dropped} removed by the fact-check` : ""}. Highlighted lines in the preview are the ones that changed.</p>
    <div class="agtabs" role="tablist">${docs.map((f, i) => `<button class="agtab${i ? "" : " on"}" role="tab" data-preview="${esc(f.kind)}">${esc(DOC_LABEL[f.kind])}</button>`).join("")}
      <button class="agtab" role="tab" data-preview="changes">What changed</button></div>
    <div class="agpane" id="dvPane"><p class="hint">Loading…</p></div>
    <div class="agdl">${docs.map(f => `<button class="btn tiny" data-dl="${esc(f.path)}" data-name="${esc(f.name)}">⬇ ${esc(f.name)}</button>`).join("")}</div>
    ${draft ? `<label class="noteslabel" for="dvNote">Want changes? Tell the agent</label>
    <textarea class="edit" id="dvNote" rows="2" placeholder="e.g. Keep the leadership section; don't lead with the HACCP bullet"></textarea>` : ""}
    <div class="modalactions wrap">
      ${draft ? `<button class="btn ghost danger" id="dvDiscard">Discard</button>
      <button class="btn" id="dvRevise">Revise with my note</button>
      <button class="btn primary" id="dvApprove">✓ Approve${r.intent === "apply" ? " &amp; continue to the application" : ""}</button>`
      : `<button class="btn primary" data-action="close-modal">Close</button>`}
    </div>`, { wide: true });

  const pane = $("dvPane");
  const changesPath = files.find(f => f.kind === "changes")?.path;
  let changesData = null;
  openPreview?.clear();
  const preview = openPreview = createPreview(pane);
  // The tab chosen last wins: a slow change list never covers a preview
  // chosen after it (the preview drops its own late loads).
  let turn = 0;
  const show = async kind => {
    const mine = ++turn;
    box().querySelectorAll(".agtab").forEach(t => t.classList.toggle("on", t.dataset.preview === kind));
    pane.innerHTML = `<p class="hint">Loading…</p>`;
    try {
      if (kind === "changes") {
        preview.clear();
        if (!changesData && changesPath) changesData = JSON.parse(await docTextAt(changesPath));
        if (mine === turn) pane.innerHTML = changesHTML(changesData);
        return;
      }
      const prev = files.find(f => f.kind === `${kind}-preview` && f.path);
      if (!prev) { preview.clear(); pane.innerHTML = `<p class="hint">No preview for this one — download it to read it.</p>`; return; }
      await preview.show(prev.path, `${DOC_LABEL[kind]} preview`);
    } catch (e) {
      if (mine === turn) pane.innerHTML = `<p class="hint">Couldn't load it: ${esc(e.message || String(e))}</p>`;
    }
  };
  box().querySelector(".agtabs").addEventListener("click", e => { const t = e.target.closest("[data-preview]"); if (t) show(t.dataset.preview); });
  box().querySelector(".agdl").addEventListener("click", e => {
    const b = e.target.closest("[data-dl]");
    if (b) download(b.dataset.dl, b.dataset.name);
  });
  show(docs[0]?.kind || "changes");

  if (!draft) return;
  // The set this dialog shows. Another window may revise, approve or discard
  // it while this one is open: then the buttons here are refused (apply.js).
  const shown = { taskId: d.taskId || "", createdAt: d.createdAt || "" };
  const act = (fn, after) => {
    try { fn(); }
    catch (e) { alertModal("Couldn't do that", e.message || String(e)); return; }
    if (after) after();
  };
  $("dvApprove").addEventListener("click", () => act(() => approveDocs(job.id, shown), () => {
    closeModal();
    toast(r.intent === "apply" ? `✓ Approved — your agent moves on to the application for <b>${esc(job.company)}</b>.` : "✓ Approved — they're in the role's documents.");
  }));
  $("dvRevise").addEventListener("click", () => {
    const note = $("dvNote").value.trim();
    if (!note) { $("dvNote").focus(); return; }
    act(() => reviseDocs(job.id, note, shown), () => {
      closeModal();
      toast("📝 Revising with your note — this takes a couple of minutes.");
    });
  });
  $("dvDiscard").addEventListener("click", async () => {
    if (r.intent === "apply") {
      const orig = await confirmModal("Discard the tailored documents?", "Apply with your original documents instead? (Cancel stops this application.)", "Use my originals");
      act(() => discardDocs(job.id, { applyWithOriginals: orig, shown }));
    } else act(() => discardDocs(job.id, { shown }), closeModal);
  });
}

function changesHTML(ch) {
  if (!ch) return `<p class="hint">No change list was saved.</p>`;
  const op = { rewrite: "Reworded", insert: "Added", remove: "Removed", reorder: "Reordered", "move-section": "Moved section", "remove-section": "Removed section" };
  const block = (title, list) => !list?.length ? "" : `<h4>${esc(title)}</h4><ol class="agchanges">${list.map(c => `
    <li><b>${esc(op[c.op] || c.op)}</b>${c.why ? ` — ${esc(c.why)}` : ""}
      ${c.op === "rewrite" ? `<div class="was">${esc(c.before)}</div><div class="now">${esc(c.after)}</div>`
        : c.op === "insert" ? `<div class="now">${esc(c.after)}</div>`
        : c.op === "remove" ? `<div class="was">${esc(c.before)}</div>` : ""}
      ${c.evidence?.length ? `<div class="hint">Backed by ${esc(c.evidence.join(", "))}</div>` : ""}</li>`).join("")}</ol>`;
  const soft = (ch.softened || []).map(s => `<li>${esc(s.issue)}<div class="was">${esc(s.from)}</div><div class="now">${esc(s.to)}</div></li>`).join("");
  const drop = (ch.dropped || []).map(d => `<li>${esc(d.reason)}${d.text ? `<div class="was">${esc(d.text)}</div>` : ""}</li>`).join("");
  return block("Resume", ch.changes?.resume) + block("CV", ch.changes?.cv) +
    (soft ? `<h4>Toned down by the fact-check</h4><ul class="agchanges">${soft}</ul>` : "") +
    (drop ? `<details class="agdrop"><summary>${(ch.dropped || []).length} proposed change${(ch.dropped || []).length === 1 ? "" : "s"} removed by the fact-check</summary><ul class="agchanges">${drop}</ul></details>` : "") +
    ((ch.requirements || []).length ? `<details class="agdrop"><summary>How the posting's requirements map to your background</summary><ul class="agul">${ch.requirements.map(q => `<li><b>${esc(q.met)}</b> · ${esc(q.kind)} — ${esc(q.text)}</li>`).join("")}</ul></details>` : "");
}

// ---------- status (running / finished / failed) ----------
function statusDialog(job, r) {
  const p = progressOf(job.id);
  const lines = (p?.lines || []).map(l => esc(l.line)).join("\n");
  const running = !TERMINAL.has(r.stage);
  const a = r.applied;
  modal(`${header(`${esc(STAGE[r.stage] || r.stage)}`, job)}
    ${fitBlock(r.fit)}
    ${r.comment && r.stage === "stopped" ? `<p>${esc(r.comment)}</p>` : ""}
    ${r.error ? `<div class="agwarn">${esc(r.error)}</div>` : ""}
    ${unapprovedHTML(r)}
    ${a ? `<p>${unapproved(r) ? "⚠ Submitted, says your agent" : a.outcome === "submitted" || a.outcome === "submitted-by-you" ? "✓ Submitted" : "Outcome: " + esc(a.outcome)} · ${esc(fmtDate(a.at))}</p>
      ${a.confirmation ? `<p class="hint">Confirmation: ${esc(a.confirmation)}</p>` : ""}
      ${(a.files || []).length ? `<div class="agdl">${a.files.map(f => `<button class="btn tiny" data-dl="${esc(f.path)}" data-name="${esc(f.name)}">⬇ ${esc(f.name)}</button>`).join("")}</div>` : ""}
      ${notSavedHTML(a.notSaved)}` : ""}
    ${running ? `<pre class="aglog">${lines || (r.stage === "queued" ? "Waiting for Job Hound on your computer to start this…" : "Starting…")}</pre>` : ""}
    <div class="modalactions wrap">
      ${running ? `<button class="btn ghost danger" id="stCancel">Cancel</button>` : `<button class="btn ghost" id="stDismiss">Clear from view</button>`}
      ${["failed", "blocked", "cancelled", "not-submitted", "stopped"].includes(r.stage) ? `<button class="btn" id="stRetry">Try again</button>` : ""}
      <button class="btn primary" data-action="close-modal">Close</button>
    </div>`);
  $("stCancel")?.addEventListener("click", async () => { closeModal(); afterCancel(await cancelWork(job.id)); });
  $("stDismiss")?.addEventListener("click", () => { dismiss(job.id); closeModal(); });
  $("stRetry")?.addEventListener("click", () => {
    closeModal();
    (r.intent === "tailor" ? openTailorDialog : openApplyDialog)(job.id);
  });
  box().querySelector(".agdl")?.addEventListener("click", e => {
    const b = e.target.closest("[data-dl]");
    if (b) download(b.dataset.dl, b.dataset.name);
  });
}

// After Cancel: say so when the stop couldn't reach Job Hound yet (apply.js
// keeps it and sends it as soon as it can).
export function afterCancel(sent) {
  if (sent === false) toast("■ Cancelled here. Job Hound on your computer can't be reached right now, so the work there is stopped as soon as it can be.", 10000);
}

// ---------- archive (used by low-fit "not for me" and cleanup) ----------
export function archiveRole(job, reason, tags = []) {
  archiveJob(job.id, reason);
  logDecision({
    id: job.id, link: job.link || "", company: job.company, role: job.role, loc: job.loc, decision: "dismissed",
    reasons: [], salary: job.salary, salaryQuote: job.salaryQuote, rolefit: job.scores?.rolefit ?? null,
    decidedAt: new Date().toISOString().slice(0, 10), tags, note: reason, kind: "agent"
  });
  emit("review-changed");
}

// ---------- the role's "Apply with your agent" section ----------
const CHIP = {
  queued: ["⏳", "queued"], working: ["🤖", "working"], waiting: ["❗", "needs you"], "review-docs": ["❗", "review docs"],
  tailored: ["📝", "tailored"], submitted: ["✓", "applied"], stopped: ["■", "stopped"], blocked: ["⚠", "stuck"],
  "not-submitted": ["■", "not sent"], failed: ["⚠", "failed"], cancelled: ["■", "cancelled"]
};

export function appChip(job) {
  const r = getApplication(job.id);
  if (!r || r.hidden || r.stage === "cancelled") return "";
  const [icon, label] = CHIP[r.stage] || ["🤖", r.stage];
  const cls = needsUser(r) ? "need" : r.stage === "submitted" ? "done" : TERMINAL.has(r.stage) ? "idle" : "busy";
  return `<span class="pill agchip ${cls}" data-appchip="${esc(job.id)}" data-ag="open" data-job="${esc(job.id)}" data-stop="1" role="button" tabindex="0" title="${esc(STAGE[r.stage] || r.stage)}">${icon} ${esc(label)}</span>`;
}

function fileButtons(files) {
  return files.filter(f => DOC_LABEL[f.kind]).map(f =>
    `<button class="btn tiny" data-ag="dl" data-path="${esc(f.path)}" data-name="${esc(f.name)}" title="Download ${esc(f.name)}">⬇ ${esc(DOC_LABEL[f.kind])}</button>`).join("");
}

export function kitHTML(job) {
  const r = getApplication(job.id);
  const live = r && !r.hidden ? r : null;
  const p = live ? progressOf(job.id) : null;
  const running = live && !TERMINAL.has(live.stage);
  let status = "";
  if (live) {
    const last = p?.lines?.[p.lines.length - 1]?.line;
    const headline = live.stage === "waiting" ? `Your agent ${ASK[live.waiting?.type] || "needs you"}`
      : live.stage === "review-docs" ? "Tailored documents are ready for your review" : (STAGE[live.stage] || live.stage);
    status = `<div class="kitstatus ${needsUser(live) ? "need" : ""}">
      <b>${esc(headline)}</b>${live.intent === "tailor" && !needsUser(live) ? " · tailoring only" : ""}
      ${running && last ? `<span class="kitline">${esc(last)}</span>` : ""}
      ${live.error && !running ? `<span class="kitline">${esc(live.error)}</span>` : ""}
      ${live.applied?.at ? `<span class="kitline">${esc(fmtDate(live.applied.at))}${live.applied.confirmation ? " · " + esc(live.applied.confirmation.slice(0, 120)) : ""}</span>` : ""}
      ${unapproved(live) ? `<span class="kitline">⚠ Submitted without your approval in Job Hound — check the employer's site for what was sent.</span>` : ""}
      <button class="btn tiny${needsUser(live) ? " primary" : ""}" data-ag="open" data-job="${esc(job.id)}">${needsUser(live) ? "Respond" : running ? "Details" : "Open"}</button>
    </div>`;
  }
  const fit = live?.fit;
  const docs = live?.docs?.files?.length ? `<div class="kitdocs"><span class="hint">Tailored ${esc(fmtDate(live.docs.createdAt))}${live.docs.status === "draft" ? " · awaiting your review" : ""}:</span> ${fileButtons(live.docs.files)}
      <button class="btn tiny ghost" data-ag="review" data-job="${esc(job.id)}">What changed</button>
      ${live.docs.notSaved?.length ? `<span class="kitline">Not saved to your documents: ${esc(live.docs.notSaved.map(x => x.name).join(", "))}.</span>` : ""}</div>` : "";
  return `<div class="section kit" data-kit="${esc(job.id)}"><h3>Apply with your agent</h3>
    ${status}
    ${fit ? `<div class="kitfit">Agent's fit check: <b>${esc(fit.score)}/10</b> — ${esc(fit.summary || fit.verdict || "")}</div>` : ""}
    ${docs}
    <div class="cardactions">
      <button class="btn primary" data-ag="apply" data-job="${esc(job.id)}" ${running ? "disabled" : ""} title="Your agent fills in the application in a browser on your computer; you approve before it's submitted">🚀 Apply with agent</button>
      <button class="btn" data-ag="tailor" data-job="${esc(job.id)}" ${running ? "disabled" : ""} title="Tailored resume / CV / cover letter for this role, without applying">📝 Tailor documents</button>
      ${running ? `<button class="btn ghost danger" data-ag="cancel" data-job="${esc(job.id)}">Cancel</button>` : ""}
    </div>
  </div>`;
}

/** Refresh every rendered kit section and chip for one role (or all), in place. */
export function refreshAgentViews(jobId) {
  const sel = jobId ? `[data-kit="${CSS.escape(jobId)}"]` : "[data-kit]";
  document.querySelectorAll(sel).forEach(el => {
    const job = getJob(el.dataset.kit);
    if (job) el.outerHTML = kitHTML(job);
  });
  const csel = jobId ? `[data-appchip="${CSS.escape(jobId)}"]` : "[data-appchip]";
  document.querySelectorAll(csel).forEach(el => {
    const job = getJob(el.dataset.appchip);
    if (job) el.outerHTML = appChip(job) || "";
  });
}

// ---------- inbox rows ("Needs your input") ----------
const ASK = {
  questions: "has a few questions about your skills before it edits anything",
  "low-fit": "thinks this is a long shot and wants your call",
  question: "needs an answer for the application form",
  "user-action": "needs you to do something in the browser (log in, a CAPTCHA, a code)",
  "review-application": "filled in the application — review it before it's submitted",
  handoff: "handed the application back to you — did you submit it?"
};
const UNAPPROVED_ASK = "says it submitted an application you never approved in Job Hound — check the employer's site for what was sent";

// The inbox also keeps a submit the user never approved in Job Hound, until
// they clear it: they need to check what the employer received.
export function agentInboxItems() {
  return allApplications()
    .filter(r => !r.hidden && (needsUser(r) || ["failed", "blocked"].includes(r.stage) || unapproved(r)))
    .map(r => ({ r, job: getJob(r.jobId) }))
    .filter(x => x.job && !x.job.deleted)
    .sort((a, b) => String(b.r.updatedAt).localeCompare(String(a.r.updatedAt)));
}

export function agentInboxRow({ r, job }) {
  const what = r.stage === "review-docs" ? "tailored your documents — review the changes"
    : r.stage === "waiting" ? (ASK[r.waiting?.type] || "needs you")
    : r.stage === "blocked" ? `couldn't finish: ${r.error || "see details"}`
    : unapproved(r) ? UNAPPROVED_ASK
    : `hit a problem: ${r.error || "see details"}`;
  const urgent = needsUser(r);
  return `<div class="revrow agrow" data-job="${esc(job.id)}">
    <div class="revmain">
      <div class="revrole">${esc(job.role)} <span class="pill agchip ${urgent ? "need" : "idle"}">${urgent ? "❗" : "⚠"} ${esc(r.intent === "tailor" ? "tailoring" : "applying")}</span></div>
      <div class="revco">${esc(job.company)}${job.loc ? ` · <span class="revmeta">${esc(job.loc)}</span>` : ""}</div>
      <div class="agwhat">🤖 Your agent ${esc(what)}</div>
    </div>
    <div class="revactions">
      <button class="btn tiny ${urgent ? "primary" : ""}" data-ag="open" data-job="${esc(job.id)}">${urgent ? "Respond" : "Details"}</button>
      ${urgent ? "" : `<button class="btn tiny ghost" data-ag="dismiss" data-job="${esc(job.id)}">Dismiss</button>`}
    </div>
  </div>`;
}

// ---------- wiring ----------
// One delegated listener for every [data-ag] control (cards, table detail
// rows, inbox, toasts).
export function initAgentUI() {
  document.addEventListener("click", async e => {
    const el = e.target.closest("[data-ag]");
    if (!el) return;
    const id = el.dataset.job || el.closest("[data-id]")?.dataset.id || el.closest("[data-kit]")?.dataset.kit;
    const act = el.dataset.ag;
    e.stopPropagation();
    if (act === "apply") openApplyDialog(id);
    else if (act === "tailor") openTailorDialog(id);
    else if (act === "open") openAgentDialog(id);
    else if (act === "review") { const j = getJob(id), r = getApplication(id); if (j && r?.docs) docsReviewDialog(j, r); }
    else if (act === "cancel") { if (await confirmModal("Cancel your agent's work on this role?", "Anything it has saved so far stays. Nothing is submitted.", "Cancel it")) afterCancel(await cancelWork(id)); }
    else if (act === "dismiss") dismiss(id);
    else if (act === "dl") download(el.dataset.path, el.dataset.name);
  });
  document.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".agchip[data-ag]")) { e.preventDefault(); e.target.click(); }
  });
}

// Tell the user when a role starts waiting on them (on this device). What's
// been announced is remembered for the browser session, so a reload doesn't
// repeat it — the inbox and the tab title keep the count either way.
const seenWaiting = (() => { try { return new Set(JSON.parse(sessionStorage.getItem("jobdash_seen_waiting")) || []); } catch { return new Set(); } })();
export function noticeWaiting() {
  const all = allApplications();
  const waiting = all.filter(r => !r.hidden && needsUser(r));
  // A submit the user never approved here: said once, in every window.
  for (const r of all.filter(x => !x.hidden && unapproved(x))) {
    const key = `${r.jobId}:unapproved:${r.applied.taskId || r.applied.at || ""}`;
    if (seenWaiting.has(key)) continue;
    seenWaiting.add(key);
    try { sessionStorage.setItem("jobdash_seen_waiting", JSON.stringify([...seenWaiting].slice(-50))); } catch { /* private mode */ }
    const job = getJob(r.jobId);
    if (!job) continue;
    toast(`⚠ <b>${esc(job.company)}</b>: your agent ${esc(UNAPPROVED_ASK)}. <button class="btn tiny primary" data-ag="open" data-job="${esc(job.id)}">Open</button>`, 15000);
  }
  for (const r of waiting) {
    const key = `${r.jobId}:${r.stage}:${r.waiting?.type || ""}:${r.waiting?.since || r.updatedAt}`;
    if (seenWaiting.has(key)) continue;
    seenWaiting.add(key);
    try { sessionStorage.setItem("jobdash_seen_waiting", JSON.stringify([...seenWaiting].slice(-50))); } catch { /* private mode */ }
    const job = getJob(r.jobId);
    if (!job) continue;
    const what = r.stage === "review-docs" ? "tailored documents are ready for review" : (ASK[r.waiting?.type] || "needs you");
    toast(`❗ <b>${esc(job.company)}</b>: your agent ${esc(what)}. <button class="btn tiny primary" data-ag="open" data-job="${esc(job.id)}">Open</button>`, 12000);
  }
  document.title = waiting.length ? `(${waiting.length}) Job Hound` : "Job Hound";
}
export { pumpSoon };
