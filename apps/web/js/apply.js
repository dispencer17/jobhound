// Agent work on a role: tailoring documents and applying — the engine.
// (The dialogs, inbox rows and card section live in applyui.js.)
//
// THE RECORD IS THE SOURCE OF TRUTH, THE TASK IS THE WORK
// Every piece of agent work on a role is an "application record" (kv.js,
// settings row `applications`), synced like everything else. The work itself
// is a task on Job Hound on the user's computer: this module starts tasks for
// queued records, mirrors their progress and pauses ("waiting for you") into
// the record, and records their results. A task belongs to the computer, not
// to the window that started it, so ANY open window — the computer's browser
// or a paired phone — follows any task, and an answer typed on the phone goes
// straight to it.
//
// Because several windows may follow the same task, finishing must give the
// same record however many of them do it: everything finish() writes comes
// from the task and the stored record, it stops early once the record shows
// this task finished, and the "Applied …" line is added to the notes once.
// Before a window writes the end of a step (or starts a queued one) it first
// takes Job Hound's copy of the records: a window that wasn't listening for a
// while — a phone waking up — must not undo, with a fresh stamp, what another
// window recorded since.
//
// One application, as a sequence of tasks:
//   tailor ─► (you review the documents) ─► apply ─► (you approve the form) ─► submitted
// Either side can be skipped by the user's choices: originals skip tailoring,
// "don't review" skips the pauses. The fit check runs once either way.
import { getJob, updateJob } from "./state.js";
import { getApplication, putApplication, allApplications, getPrefs, getApplicant, allFacts, addFacts, applyRemoteKv } from "./kv.js";
import {
  bridgeCan, startTaskReply, getTask, sendInput, cancelTask, fetchTaskFile, findActiveTask,
  isLostTask, isConnectionError
} from "./bridge.js";
import { listDocumentFiles, putDocument, getDocument, docPath, onConnection, getSettingRow } from "./api.js";
import { emit, on, todayISO } from "./util.js";

// ---------- stages ----------
export const STAGE = {
  queued: "Queued for your agent",
  working: "Agent working",
  waiting: "Waiting for you",
  "review-docs": "Documents ready for review",
  tailored: "Tailored documents ready",
  submitted: "Applied",
  stopped: "Stopped",
  blocked: "Couldn't finish",
  "not-submitted": "Not submitted",
  failed: "Failed",
  cancelled: "Cancelled"
};
export const TERMINAL = new Set(["tailored", "submitted", "stopped", "blocked", "not-submitted", "failed", "cancelled"]);
export const needsUser = r => !!r && (r.stage === "waiting" || r.stage === "review-docs");

/** How the role's notes record a submit the user never approved in Job Hound
 *  ("Applied <day> — <this>."). */
export const UNAPPROVED_NOTE = "submitted without your approval in Job Hound; check the employer's site for what was sent";

/** What the record says when Job Hound no longer has the task it was following. */
export const LOST_TASK = "Job Hound on your computer no longer has this work (it may have restarted). Nothing more was done on it — use Try again to start it again.";

// Live progress — per window, never synced (it changes every few seconds and
// only matters to whoever is watching).
const progress = new Map();
export const progressOf = jobId => progress.get(jobId) || null;

// ---------- documents ----------
/** A stored document's bytes, as a Blob, fetched like every other request (so
 *  with this window's page token). The page shows or saves it from a blob:
 *  address (applyui.js); there is no address for the browser to load it by
 *  itself, which would go without the token. */
export function docBlob(path) { return getDocument(path); }
export async function docTextAt(path) { return (await getDocument(path)).text(); }

/** The user's uploaded originals, with which one is the resume and which the CV. */
export async function sourceFiles() {
  const files = await listDocumentFiles("");          // newest first
  const names = files.map(f => f.name);
  const prefs = getPrefs().sources;
  const pick = (want, re) => (want && names.includes(want)) ? want
    : names.filter(n => re.test(n)).sort((a, b) => (/\.docx$/i.test(b) ? 1 : 0) - (/\.docx$/i.test(a) ? 1 : 0))[0] || "";
  return { files, resume: pick(prefs.resume, /resume|résumé/i), cv: pick(prefs.cv, /\bcv\b|curriculum|vitae/i) };
}

/** "chrome" or "msedge": which browser fills in applications. Read defensively,
 *  so a missing or odd value is Chrome. */
export function browserChoice(prefs = getPrefs()) {
  const b = String(prefs?.browser || "").trim().toLowerCase();
  return b === "msedge" || b === "edge" ? "msedge" : "chrome";
}

// ---------- what the task needs to know ----------
// The profile is left out on purpose: Job Hound reads the saved one itself.
function jobBrief(j) {
  return { id: j.id, company: j.company, role: j.role, loc: j.loc, link: j.link, fit: j.fit, tech: j.tech, level: j.level, salary: j.salary };
}
function factsForAgent() {
  return allFacts().map(f => ({ topic: f.topic, answer: f.answer, detail: f.detail }));
}

// Local calendar day of a timestamp (the day a person would write down).
function localDay(iso) {
  const d = new Date(iso || "");
  if (isNaN(d)) return todayISO();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------- Job Hound's copy of the records ----------
/** Merge Job Hound's copy of the records into this window's (newest stamp wins
 *  per role, as the sync does). False when Job Hound couldn't be asked; the
 *  caller then writes nothing and the next pass tries again. */
async function catchUp() {
  try {
    const row = await getSettingRow("applications");
    if (row) applyRemoteKv(row);
    return true;
  } catch { return false; }
}

/** The record, if — after catching up — it still follows this task. */
async function stillOn(r) {
  if (!(await catchUp())) return null;
  const cur = getApplication(r.jobId);
  return cur && cur.taskId === r.taskId && (cur.stage === "working" || cur.stage === "waiting") ? cur : null;
}

// ---------- starting work ----------
/**
 * Start (or restart) agent work on a role.
 * @param {string} jobId
 * @param {"apply"|"tailor"} intent
 * @param {{docs:"tailored"|"original", reviewDocs:boolean, reviewApp:boolean, cover:boolean, cv:boolean}} choices
 */
export function startWork(jobId, intent, choices, extra = {}) {
  const prev = getApplication(jobId);
  const reuse = intent === "apply" && choices.docs === "tailored" && prev?.docs?.status === "approved" && !extra.retailor;
  const needTailor = intent === "tailor" || (choices.docs === "tailored" && !reuse) || (choices.cover && !prev?.docs?.coverText);
  putApplication(jobId, {
    intent, choices, stage: "queued",
    next: needTailor ? "tailor" : "apply",
    fitChecked: reuse ? !!prev?.fitChecked : false,
    docs: prev?.docs || null,
    taskId: "", taskKind: "", waiting: null, pendingInput: null, doneTaskId: "",
    error: "", note: extra.note || "", revise: !!extra.revise, ignoreLowFit: !!extra.ignoreLowFit,
    skipQuestions: !!extra.skipQuestions, applied: intent === "apply" ? null : prev?.applied || null,
    startedAt: new Date().toISOString()
  });
  pumpSoon(0);
}

// A task another window already started for this record — the server's own
// list is the referee, so a phone and the computer don't both start one.
// Only a task made since this record was (re)started counts (a minute's
// leeway for a phone's clock), never one from an earlier, cancelled attempt.
async function alreadyStarted(kind, r) {
  const t = await findActiveTask(kind, r.jobId);
  if (!t || t.id === r.cancelTaskId) return null;     // never the one the user cancelled
  const since = Date.parse(r.startedAt || "");
  return !Number.isFinite(since) || Date.parse(t.createdAt || "") >= since - 60000 ? t : null;
}

async function startNext(queued) {
  // Job Hound's copy first: this window may have been asleep while another
  // one started this step, or the whole application, already.
  if (!(await catchUp())) return;
  const r = getApplication(queued.jobId);
  if (!r || r.hidden || r.stage !== "queued") return;
  const job = getJob(r.jobId);
  if (!job || job.deleted) { putApplication(r.jobId, { stage: "cancelled", error: "The role was deleted." }); return; }
  const kind = r.next === "apply" ? "apply" : "tailor";
  // Claim it first, so this window's next pass doesn't start it twice.
  putApplication(r.jobId, { stage: "working", taskKind: kind, taskId: "", error: "" });
  progress.set(r.jobId, { lines: [{ line: "Handing this to Job Hound on your computer…" }], phase: "starting" });
  emit("agent-progress", r.jobId);
  // Still this window's claim? The user may cancel (here or elsewhere) while
  // the task is being handed over.
  const claimed = () => { const c = getApplication(r.jobId); return !!c && c.stage === "working" && !c.taskId; };
  // `shared`: a task already under way for this step — found in Job Hound's
  // list, or named by its `already` answer — that another window may be
  // following. A new task (202) that isn't wanted any more is a stray.
  const handOver = async (task, shared = false) => {
    const c = getApplication(r.jobId);
    // The task the user stopped, whose stop hasn't reached Job Hound yet: never
    // adopted. Back to the queue; the next pass sends the stop first, and then
    // Job Hound starts this step afresh.
    if (task.id && (task.id === c?.cancelTaskId || task.id === r.cancelTaskId)) {
      if (claimed()) {
        putApplication(r.jobId, { stage: "queued", taskKind: "" });
        progress.delete(r.jobId);
        emit("agent-progress", r.jobId);
      }
      return;
    }
    if (claimed()) { putApplication(r.jobId, { taskId: task.id }); return; }
    // Another window's hand-over reached this one meanwhile: the record already
    // follows a task for this step. A shared task is never stopped for that;
    // only the user stopping the role stops it.
    if (shared && c && !c.hidden && c.stage !== "cancelled") return;
    // Cancelled meanwhile (or a stray): stop the task too, or it would run unwatched.
    try { await cancelTask(task.id); }
    catch (e) { if (isConnectionError(e)) putApplication(r.jobId, { cancelTaskId: task.id }); }
  };
  try {
    const other = await alreadyStarted(kind, r);
    if (other) { await handOver(other, true); return; }

    const src = await sourceFiles();
    if (!src.resume) throw new Error("No resume uploaded yet. Add one in ⚙ Agent → Resume & CV (a .docx is best — tailoring edits it in place).");
    // Documents go by reference: Job Hound reads them from its own documents folder.
    const original = name => ({ path: docPath(src.files.find(f => f.name === name)?.path || name), name });
    const stored = f => ({ path: docPath(f.path), name: f.name });
    const prefs = getPrefs();
    const common = {
      job: jobBrief(job), applicant: getApplicant(), skillFacts: factsForAgent(),
      prefs: { lowFitThreshold: prefs.lowFitThreshold, askQuestions: prefs.askQuestions },
      mode: r.intent, ignoreLowFit: !!r.ignoreLowFit
    };
    let body;
    if (kind === "tailor") {
      const docs = { resume: original(src.resume) };
      if (src.cv) docs.cv = original(src.cv);
      // "Originals + a cover letter" still runs a tailor task — for the letter
      // alone; the resume and CV are only rewritten when tailoring was chosen.
      const tailorDocs = r.intent === "tailor" || r.choices?.docs === "tailored";
      body = {
        kind: "tailor", ...common, docs,
        want: { resume: tailorDocs, cv: tailorDocs && !!r.choices?.cv, cover: !!r.choices?.cover },
        skipQuestions: !!r.skipQuestions, note: r.note || "",
        ...(r.revise ? { previous: { strategy: r.docs?.strategy || "" } } : {})
      };
    } else {
      // apply: the tailored set when chosen and approved, else the originals
      const made = r.docs?.files || [];
      const tailored = r.choices?.docs === "tailored" && made.length;
      const f = k => made.find(x => x.kind === k && x.path);
      const lost = k => (r.docs?.notSaved || []).some(x => x.kind === k);
      const docs = {};
      if (tailored && f("resume")) docs.resume = stored(f("resume"));
      else if (tailored && lost("resume")) throw new Error("The tailored resume for this role was never saved to your documents. Tailor the documents again, or apply with your original documents.");
      else docs.resume = original(src.resume);
      if (tailored && r.choices?.cv && f("cv")) docs.cv = stored(f("cv"));
      else if (src.cv && /\.(docx|pdf)$/i.test(src.cv) && r.choices?.cv) docs.cv = original(src.cv);
      if (r.choices?.cover && f("cover")) docs.cover = stored(f("cover"));
      body = {
        kind: "apply", ...common, docs, browser: browserChoice(prefs),
        reviewApp: r.choices?.reviewApp !== false,
        coverLetterText: r.choices?.cover ? (r.docs?.coverText || "") : "",
        fitChecked: !!r.fitChecked, folder: r.docs?.folder || ""
      };
    }
    // Job Hound may answer with the task another window started for this
    // step a moment ago (`already`): that one is followed, not a new one.
    const { task, already } = await startTaskReply(body);
    await handOver(task, already);
  } catch (e) {
    progress.delete(r.jobId);
    emit("agent-progress", r.jobId);
    if (!claimed()) return;                 // cancelled meanwhile: leave it so
    // Not an answer from Job Hound at all: back in the queue for the next try.
    if (isConnectionError(e)) { putApplication(r.jobId, { stage: "queued", taskKind: "", error: "" }); return; }
    putApplication(r.jobId, { stage: "failed", error: e.message || String(e) });
  }
}

// ---------- following a running task ----------
async function follow(r) {
  if (!r.taskId) {
    // Claimed but never handed over (the window closed mid-start) — after
    // two minutes, put it back in the queue. Unless Job Hound's copy shows
    // another window has handed it over since.
    const stale = rec => Date.now() - Date.parse(rec.updatedAt || 0) > 120000;
    if (stale(r) && await catchUp()) {
      const cur = getApplication(r.jobId);
      if (cur && cur.stage === "working" && !cur.taskId && stale(cur)) putApplication(r.jobId, { stage: "queued" });
    }
    return;
  }
  let t;
  try { t = await getTask(r.taskId); }
  catch (e) {
    if (isLostTask(e) && await stillOn(r)) {
      putApplication(r.jobId, { stage: "failed", waiting: null, pendingInput: null, error: LOST_TASK });
      progress.delete(r.jobId);
      emit("agent-progress", r.jobId);
    }
    return;   // anything else: try again on the next pass
  }
  progress.set(r.jobId, { lines: (t.progress || []).slice(-8), phase: t.phase, state: t.state, files: t.files || [] });
  emit("agent-progress", r.jobId);

  // An answer parked while Job Hound couldn't be reached — delivered only to
  // the question it answers. If that question was answered meanwhile, the
  // parked answer is stale and must not land on the NEXT question.
  if (r.pendingInput) {
    if (t.state === "waiting" && t.waiting?.since === r.pendingInput.since) {
      try { await sendInput(t.id, r.pendingInput); putApplication(r.jobId, { pendingInput: null, stage: "working", waiting: null }); }
      catch (e) {
        if (isConnectionError(e)) return;
        // 409: another window answered it first — nothing is wrong.
        putApplication(r.jobId, { pendingInput: null, ...(e.status === 409 ? {} : { error: e.message || String(e) }) });
      }
      return;
    }
    putApplication(r.jobId, { pendingInput: null });
  }
  if (t.state === "waiting") {
    if (r.stage !== "waiting" || JSON.stringify(r.waiting) !== JSON.stringify(t.waiting)) putApplication(r.jobId, { stage: "waiting", waiting: t.waiting });
  } else if (t.state === "running" || t.state === "queued") {
    if (r.stage !== "working" || r.waiting) putApplication(r.jobId, { stage: "working", waiting: null });
  } else if (t.state === "done") {
    await finish(r, t);
  } else if (t.state === "failed") {
    // Job Hound's own sentence (including "Job Hound restarted while this was
    // in progress…") is shown as it is; "Try again" starts it afresh.
    if (!(await stillOn(r))) return;
    putApplication(r.jobId, { stage: "failed", error: t.error || "Your agent stopped with an error.", waiting: null, pendingInput: null });
    progress.delete(r.jobId);
    emit("agent-progress", r.jobId);
  } else if (t.state === "cancelled") {
    if (!(await stillOn(r))) return;
    putApplication(r.jobId, { stage: "cancelled", waiting: null, pendingInput: null });
    progress.delete(r.jobId);
    emit("agent-progress", r.jobId);
  }
}

const KEEP_FILES = new Set(["resume", "cv", "cover", "resume-preview", "cv-preview", "cover-preview", "changes", "changes-md", "screenshot", "record"]);

/**
 * The task's files, as the record keeps them. A file Job Hound already saved
 * into documents (`docPath`) is recorded where it is. One it didn't (previews,
 * changes.json, screenshots) is copied there now. A copy that fails (the old
 * one open in Word: a 409) doesn't fail the work: it is listed in `notSaved`
 * with Job Hound's sentence, so the user is told which file is missing.
 */
async function importFiles(t, folder) {
  const files = [], notSaved = [];
  for (const f of t.files || []) {
    if (!f || !KEEP_FILES.has(f.kind) || !f.name) continue;
    const entry = { kind: f.kind, name: f.name, path: "", size: Number(f.size) || 0, label: f.label || "" };
    if (f.docPath) { files.push({ ...entry, path: docPath(f.docPath) }); continue; }
    const path = `tailored/${folder}/${f.name}`;
    try {
      await putDocument(path, await fetchTaskFile(t.id, f.name));
      files.push({ ...entry, path });
    } catch (e) {
      if (isConnectionError(e)) throw e;     // nothing is lost: finish again on the next pass
      notSaved.push({ kind: f.kind, name: f.name, error: e.message || String(e) });
    }
  }
  return { files, notSaved };
}

/** True when the stored record no longer needs this task's result: another
 *  window (or this one) already wrote it, or the record has moved on. */
export function finishedAlready(rec, t) {
  if (!rec || !t) return true;
  if (rec.taskId !== t.id) return true;                                  // restarted, or on to the next step
  if (rec.doneTaskId === t.id) return true;
  if (rec.docs?.taskId === t.id && rec.docs.createdAt) return true;     // tailor: documents recorded
  if (rec.applied?.taskId === t.id && rec.applied.at) return true;      // apply: outcome recorded
  return !(rec.stage === "working" || rec.stage === "waiting");          // cancelled, or finished some other way
}

/** Record a finished task. Safe to run in every window that follows it. */
export async function finish(r, t) {
  const fresh = () => getApplication(r.jobId);
  // Another window may have finished this — and moved on — while this one
  // wasn't listening. Without Job Hound's copy, write nothing: try next pass.
  if (!(await catchUp())) return;
  if (finishedAlready(fresh(), t)) { progress.delete(r.jobId); emit("agent-progress", r.jobId); return; }
  const res = t.result || {};
  // When the work finished, and where its files go: the same in every window.
  const at = t.updatedAt || res.at || new Date().toISOString();
  const folder = t.outputFolder || `${localDay(t.createdAt || at)}_${r.jobId}`;
  if (res.newFacts?.length) addFacts(res.newFacts);   // one entry per topic, so a second window changes nothing
  let wrote = false;
  try {
    const rec = fresh();
    const kind = rec.taskKind || r.taskKind || t.kind;
    const stopped = outcome => ({
      stage: "stopped", fit: res.fit || rec.fit || null, comment: res.comment || "", waiting: null, doneTaskId: t.id,
      error: outcome === "skipped" ? "You decided to skip this role." : "Stopped at the fit check."
    });
    if (kind === "tailor") {
      if (res.outcome !== "tailored") { putApplication(r.jobId, stopped(res.outcome)); wrote = true; return; }
      const { files, notSaved } = await importFiles(t, folder);
      const now = fresh();
      if (finishedAlready(now, t)) return;   // another window got there while the files were copied
      const changes = Object.values(res.changes || {}).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
      const docs = {
        folder, files, notSaved, taskId: t.id, status: now.choices?.reviewDocs ? "draft" : "approved", createdAt: at,
        strategy: res.strategy || "", warnings: res.warnings || [], coverText: res.coverText || "",
        counts: { changes, softened: (res.softened || []).length, dropped: (res.dropped || []).length },
        sources: res.sources || {}
      };
      const base = { docs, fit: res.fit || null, comment: res.comment || "", fitChecked: true, waiting: null, revise: false, note: "", doneTaskId: t.id };
      if (now.choices?.reviewDocs) putApplication(r.jobId, { ...base, stage: "review-docs" });
      else if (now.intent === "apply") { putApplication(r.jobId, { ...base, stage: "queued", next: "apply" }); pumpSoon(0); }
      else putApplication(r.jobId, { ...base, stage: "tailored" });
      wrote = true;
    } else {
      // apply
      if (res.outcome === "tailor-only") {
        putApplication(r.jobId, { intent: "tailor", stage: "queued", next: "tailor", ignoreLowFit: true, fit: res.fit || null, waiting: null,
          doneTaskId: t.id, choices: { ...(rec.choices || {}), docs: "tailored" } });
        wrote = true;
        pumpSoon(0);
        return;
      }
      if (res.outcome === "stopped" || res.outcome === "skipped") { putApplication(r.jobId, stopped(res.outcome)); wrote = true; return; }
      const { files, notSaved } = await importFiles(t, folder);
      if (finishedAlready(fresh(), t)) return;
      const done = res.outcome === "submitted" || res.outcome === "submitted-by-you";
      const applied = { at: res.at || at, taskId: t.id, outcome: res.outcome, summary: res.summary || "", confirmation: res.confirmation || "",
        documents: res.documents || [], fields: (res.fields || []).slice(0, 60), files, notSaved };
      // Review was on, yet the agent reports it sent the application with no
      // approval from the user in Job Hound (the site sent it on its own, or
      // the agent is wrong about what happened). The claim is kept, marked, and
      // the user is told to look at what the employer received (applyui.js).
      const unapproved = done && res.outcome === "submitted" && res.notApprovedInJobHound === true;
      if (unapproved) applied.notApproved = true;
      putApplication(r.jobId, {
        stage: done ? "submitted" : res.outcome === "handed-off" ? "not-submitted" : res.outcome === "cancelled" ? "cancelled" : res.outcome === "blocked" ? "blocked" : "failed",
        applied, fit: res.fit || rec.fit || null, waiting: null, error: done ? "" : (res.summary || ""), doneTaskId: t.id
      });
      wrote = true;
      if (done) markApplied(r.jobId, res.outcome === "submitted-by-you" ? "you submitted it from the agent's browser"
        : unapproved ? UNAPPROVED_NOTE : "submitted by your agent", applied.at);
    }
  } catch (e) {
    // Job Hound couldn't be reached part-way: the record still says "working",
    // so the next pass finishes it.
    if (!isConnectionError(e) && !wrote) putApplication(r.jobId, { stage: "failed", error: "Finished, but saving the results failed: " + (e.message || e) });
  } finally {
    progress.delete(r.jobId);
    emit("agent-progress", r.jobId);
  }
}

/** Mark the role Applied, with one "Applied <day> — <how>." line in its notes,
 *  however many windows finish the same application. */
export function markApplied(jobId, how, at) {
  const j = getJob(jobId);
  if (!j) return;
  const day = localDay(at);
  const note = `Applied ${day} — ${how}.`;
  const notes = j.notes || "";
  const has = notes.split("\n").some(l => l.trim() === note);
  if (j.status === "Applied" && has) return;   // nothing to change: leave the role's stamp alone
  updateJob(jobId, {
    status: "Applied",
    history: j.status === "Applied" ? j.history : [...(j.history || []), { status: "Applied", date: day }],
    notes: has ? notes : notes ? `${notes}\n${note}` : note
  });
  emit("review-changed"); // full repaint: status, KPIs, filters
}

// ---------- answering the agent ----------
/** Said when a dialog left open answers something that has moved on since it
 *  opened (answered in another window, a new question, a new attempt). */
export const CHANGED = "This changed in another window — open it again to see what it's asking now.";

/**
 * Deliver the user's answer to the question a dialog showed. `asked` names
 * it as the record held it when the dialog opened: { taskId, since }. A
 * dialog can stay open while the record moves on (another window answers,
 * Apply is started again and fills in a different form), so the answer is
 * sent only while the record still waits on that very question — to that
 * task, naming that question — and otherwise refused with CHANGED. Without
 * `asked`, the question the record waits on now is answered.
 */
export async function respond(jobId, input, asked = null) {
  const r = getApplication(jobId);
  if (!r) return;
  const want = asked || { taskId: r.taskId || "", since: r.waiting?.since || "" };
  if (r.stage !== "waiting" || !r.waiting || (r.taskId || "") !== (want.taskId || "") || (r.waiting.since || "") !== (want.since || "")) {
    throw new Error(CHANGED);
  }
  input = { ...input, since: want.since || "" };   // which question this answers
  if (r.taskId && await bridgeCan("tasks")) {
    try {
      await sendInput(r.taskId, input);            // throws with Job Hound's sentence (409: already answered)
      putApplication(jobId, { stage: "working", waiting: null, pendingInput: null });
      pumpSoon(300);
      return;
    } catch (e) {
      pumpSoon(300);
      if (isLostTask(e)) throw new Error(LOST_TASK);   // the next pass marks the record so
      if (!isConnectionError(e)) throw e;
    }
  }
  // Job Hound can't be reached from here right now: park the answer; the
  // first window that can reach it delivers it.
  putApplication(jobId, { stage: "working", waiting: null, pendingInput: input });
  pumpSoon(300);
}

// ---------- documents review ----------
// Each of these acts on the set the dialog showed — `shown` is
// { taskId, createdAt } of the record's docs when it opened — and only while
// that set is still up for review. Another window may have revised, approved
// or discarded it meanwhile: then CHANGED is thrown and nothing is written.
// Without `shown`, the record's current set is meant.
function docsUnderReview(jobId, shown) {
  const r = getApplication(jobId);
  if (!r) return null;
  if (!shown) return r;
  if (r.stage !== "review-docs" || !r.docs || (r.docs.taskId || "") !== (shown.taskId || "") || (r.docs.createdAt || "") !== (shown.createdAt || "")) {
    throw new Error(CHANGED);
  }
  return r;
}

export function approveDocs(jobId, shown = null) {
  const r = docsUnderReview(jobId, shown);
  if (!r?.docs) return;
  const docs = { ...r.docs, status: "approved", approvedAt: new Date().toISOString() };
  if (r.intent === "apply") { putApplication(jobId, { docs, stage: "queued", next: "apply" }); pumpSoon(0); }
  else putApplication(jobId, { docs, stage: "tailored" });
}

export function reviseDocs(jobId, note, shown = null) {
  const r = docsUnderReview(jobId, shown);
  if (!r) return;
  putApplication(jobId, { stage: "queued", next: "tailor", revise: true, note, ignoreLowFit: true, skipQuestions: true });
  pumpSoon(0);
}

/** Throw the tailored set away; optionally carry on with the originals. */
export function discardDocs(jobId, { applyWithOriginals = false, shown = null } = {}) {
  const r = docsUnderReview(jobId, shown);
  if (!r) return;
  if (applyWithOriginals) {
    putApplication(jobId, { docs: null, stage: "queued", next: "apply", choices: { ...(r.choices || {}), docs: "original", cover: false } });
    pumpSoon(0);
  } else putApplication(jobId, { docs: null, stage: "cancelled", error: "Tailored documents discarded." });
}

/**
 * Stop the work on a role. A cancel that can't reach Job Hound right now is
 * kept on the record (`cancelTaskId`) and sent by the first window that can:
 * otherwise the task would carry on, unwatched, and an application with review
 * switched off could still be submitted after the user said stop.
 * Resolves false when the stop is still waiting to reach Job Hound.
 */
export async function cancelWork(jobId) {
  const r = getApplication(jobId);
  if (!r) return true;
  let unsent = r.cancelTaskId || "";
  if (r.taskId) {
    try { await cancelTask(r.taskId); if (unsent === r.taskId) unsent = ""; }
    catch (e) { if (isConnectionError(e)) unsent = r.taskId; /* else: already gone */ }
  }
  putApplication(jobId, { stage: "cancelled", waiting: null, pendingInput: null, cancelTaskId: unsent });
  progress.delete(jobId);
  emit("agent-progress", jobId);
  return !unsent;
}

// The cancels above that are still waiting to reach Job Hound.
async function sendCancels() {
  for (const r of allApplications().filter(x => x.cancelTaskId)) {
    try { await cancelTask(r.cancelTaskId); }
    catch (e) { if (isConnectionError(e)) return; /* else: already gone — nothing left to stop */ }
    if (getApplication(r.jobId)?.cancelTaskId === r.cancelTaskId) putApplication(r.jobId, { cancelTaskId: "" });
  }
}

/** Clear a finished/failed record from view (documents stay in storage). */
export function dismiss(jobId) {
  const r = getApplication(jobId);
  if (!r) return;
  putApplication(jobId, { hidden: true });
}

// ---------- the loop ----------
let timer = null, running = false;

export function pumpSoon(ms = 3000) {
  clearTimeout(timer);
  timer = setTimeout(pump, ms);
}

/** One pass over the records: start what's queued, follow what's running.
 *  Exported for the tests; the app runs it through pumpSoon(). */
const isActive = r => !TERMINAL.has(r.stage) && !r.hidden;

export async function pump() {
  if (running) return;
  running = true;
  try {
    const active = allApplications().filter(isActive);
    if (!active.length && !allApplications().some(r => r.cancelTaskId)) return;
    // Unreachable, closing, or a phone that isn't paired: nothing starts here.
    if (!(await bridgeCan("tasks"))) return;
    await sendCancels();
    for (const { jobId } of active) {
      // Read again: catching up while handling an earlier role may have
      // brought newer copies of the later ones too.
      const r = getApplication(jobId);
      if (!r || !isActive(r)) continue;
      if (r.stage === "queued") await startNext(r);
      else if (r.stage === "working" || r.stage === "waiting") await follow(r);
    }
  } catch (e) {
    console.warn("agent loop:", e);
  } finally {
    running = false;
    // Poll fast while something is running and the app is visible; otherwise
    // check back occasionally (Job Hound may be reachable again).
    const busy = allApplications().some(r => isActive(r) || r.cancelTaskId);
    if (busy) pumpSoon(typeof document !== "undefined" && document.hidden ? 30000 : 3000);
  }
}

export function initAgentWork() {
  on("session", () => pumpSoon(500));
  on("kv-change", e => { if (e.detail === "applications") pumpSoon(800); });
  // Job Hound answering again (after a restart, or a phone back in range).
  onConnection(s => { if (s === "ok") pumpSoon(500); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pumpSoon(300); });
  pumpSoon(1500);
}
