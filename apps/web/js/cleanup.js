// Cleanup — which roles to archive, which to keep.
//
// Two layers, so it always works and gets smarter with your agent:
//   1. RULES (here, instant, offline): engagement since logging began (detail
//      opens, posting clicks, edits, search hits, time with it open, days it
//      was on screen without being opened), status, deadline, fit, age,
//      when the posting was last checked.
//   2. YOUR AGENT (a "cleanup" task on Job Hound on your computer, when it can
//      be reached): reads the roles side by side and may overrule the rules —
//      "you never open these, but it's your best match and closes Friday".
// Nothing is archived without a click, archiving is reversible (roles move to
// Archived & closed), and roles with an application in flight are never
// suggested.
import { activeJobs, state, archiveJob, ui, saveUI } from "./state.js";
import { matchPct } from "./scoring.js";
import { engagementFor, trackingSince, recentSearches } from "./engage.js";
import { getApplication } from "./kv.js";
import { agentAvailability, unavailableSentence, createTask, getTask } from "./bridge.js";
import { logDecision } from "./review.js";
import { modal, closeModal, alertModal } from "./modals.js";
import { esc, fmtDate, todayISO, emit } from "./util.js";

const $ = id => document.getElementById(id);
const DAY = 864e5;
const daysSince = iso => iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso.length === 10 ? iso + "T12:00" : iso)) / DAY)) : null;
const PIPELINE = /^(Applied|Phone screen|Interview|Offer)$/;

// ---------- signals ----------
function signalsFor(j) {
  const e = engagementFor(j.id);
  const lastStatus = j.history.length ? j.history[j.history.length - 1].date : "";
  const lastTouch = [e.last, lastStatus].filter(Boolean).sort().pop() || "";
  const rec = getApplication(j.id);
  return {
    id: j.id, company: j.company, role: j.role, loc: j.loc, status: j.status,
    match: matchPct(j, state.weights), rolefit: j.scores?.rolefit ?? null,
    ageDays: daysSince(j.addedDate || j.foundDate),
    opens: e.opens, clicks: e.clicks, edits: e.edits, searchHits: e.searchHits,
    minutesOpen: Math.round(e.seconds / 60), daysSeen: e.daysSeen, idleDays: daysSince(lastTouch),
    notes: !!j.notes.trim(), stars: j.priority,
    deadline: j.deadline, deadlinePassed: !!j.deadline && j.deadline < todayISO(),
    verifiedDaysAgo: daysSince(j.verifiedAt), source: j.source,
    agentWork: rec && !rec.hidden ? rec.stage : "",
    tailored: !!rec?.docs?.files?.length
  };
}

// ---------- rules ----------
/** @returns {{action:"archive"|"keep"|"unsure", reason:string, confidence:number}} */
export function judge(s, trackedDays) {
  if (PIPELINE.test(s.status)) return { action: "keep", reason: `Status is ${s.status} — in progress.`, confidence: 1 };
  if (s.agentWork && !["cancelled", "stopped", "failed"].includes(s.agentWork)) return { action: "keep", reason: "Your agent is working on this one.", confidence: 0.95 };
  if (s.status === "Rejected" || s.status === "Declined") return { action: "archive", reason: `Status is ${s.status} — archiving keeps its history but clears your list.`, confidence: 0.9 };
  if (s.deadlinePassed) return { action: "archive", reason: `Deadline passed (${fmtDate(s.deadline)}) and you haven't applied.`, confidence: 0.85 };

  // Signals recorded before a counter existed read as 0, never NaN.
  for (const k of ["opens", "clicks", "edits", "searchHits", "minutesOpen", "daysSeen"]) s = { ...s, [k]: Number(s[k]) || 0 };
  const interest = s.opens + 2 * s.clicks + s.edits + s.searchHits + Math.min(3, s.minutesOpen) +
    (s.notes ? 3 : 0) + 2 * (s.stars || 0) + (s.tailored ? 3 : 0);
  const age = s.ageDays ?? 0;
  const enoughData = trackedDays >= 14;   // silence before tracking began proves nothing
  const stale = s.verifiedDaysAgo != null && s.verifiedDaysAgo > 45;
  // A role not scored yet (match null) is neither a strong nor a weak match.
  const scored = typeof s.match === "number";
  const low = n => scored && s.match < n;

  if (s.stars >= 3 || s.notes || s.tailored || (s.idleDays != null && s.idleDays <= 7))
    return { action: "keep", reason: s.stars >= 3 ? `You gave it ${s.stars} stars.` : s.notes ? "You've written notes on it." : s.tailored ? "You've tailored documents for it." : "You looked at it this week.", confidence: 0.8 };
  if (scored && s.match >= 75 && interest === 0)
    return { action: "keep", reason: `Strong match (${s.match}) you haven't opened yet — worth a look before archiving.`, confidence: 0.6 };
  if (s.rolefit != null && s.rolefit <= 3 && interest <= 1)
    return { action: "archive", reason: `Your agent rated fit ${s.rolefit}/10 and you haven't engaged with it.`, confidence: 0.75 };
  if (low(40) && interest <= 1 && age >= 14)
    return { action: "archive", reason: `Low match (${s.match}) and little interest in ${age} days.`, confidence: 0.7 };
  if (interest === 0 && s.daysSeen >= 7)
    return { action: "archive", reason: `On your screen on ${s.daysSeen} days and never opened.`, confidence: low(55) ? 0.8 : 0.65 };
  if (enoughData && interest === 0 && age >= 21)
    return { action: "archive", reason: `Not opened once in ${Math.min(age, trackedDays)} days.`, confidence: low(55) ? 0.75 : 0.6 };
  if (stale && interest <= 1)
    return { action: "archive", reason: `Posting not checked for ${s.verifiedDaysAgo} days, and little interest.`, confidence: 0.6 };
  if (interest >= 4) return { action: "keep", reason: `You've opened it ${s.opens}×, followed the link ${s.clicks}×` + (s.searchHits ? `, searched for it ${s.searchHits}×` : "") + ".", confidence: 0.7 };
  return { action: "unsure", reason: enoughData ? `Some interest (${s.opens} open${s.opens === 1 ? "" : "s"}), ${scored ? `middling match (${s.match})` : "not scored yet"}.` : "Not enough history yet to judge.", confidence: 0.4 };
}

export function analyzeRoles() {
  const since = trackingSince();
  const trackedDays = since ? daysSince(since) : 0;
  const snooze = ui.cleanupSnooze || {};
  const now = Date.now();
  return {
    trackedDays,
    items: activeJobs().map(j => {
      const s = signalsFor(j);
      const v = judge(s, trackedDays);
      if (v.action === "archive" && snooze[j.id] && Date.parse(snooze[j.id]) > now) return { s, v: { action: "keep", reason: "You chose to keep it last time.", confidence: 0.5 }, job: j };
      return { s, v, job: j };
    })
  };
}

// The inbox nudge: only when there's real clutter and it's been a while.
export function cleanupNudge() {
  const last = ui.cleanupAt ? Date.parse(ui.cleanupAt) : 0;
  const snoozed = ui.cleanupNudgeUntil && Date.parse(ui.cleanupNudgeUntil) > Date.now();
  if (snoozed || Date.now() - last < 14 * DAY) return null;
  const n = analyzeRoles().items.filter(x => x.v.action === "archive" && x.v.confidence >= 0.7).length;
  return n >= 4 ? { count: n } : null;
}
export function snoozeNudge(days = 14) {
  ui.cleanupNudgeUntil = new Date(Date.now() + days * DAY).toISOString();
  saveUI();
}

// ---------- the dialog ----------
let current = null;  // { items, agent: Map(id → suggestion), summary }

export async function openCleanup() {
  const { items, trackedDays } = analyzeRoles();
  current = { items, agent: new Map(), summary: "", trackedDays };
  modal(`<h2>🧹 Clean up your roles</h2>
    <p class="hint">Suggestions from how you've engaged with each role${trackedDays ? ` — opens, posting clicks, edits, searches, time spent and days it sat on screen unopened, logged for the last ${trackedDays} day${trackedDays === 1 ? "" : "s"} (since ${esc(fmtDate(trackingSince()))})` : " (engagement logging has just started, so early suggestions lean on fit, age and deadlines)"} — plus its fit, age, deadline and whether the posting is still live. Archiving moves a role to <b>Archived &amp; closed</b> — <b>Restore</b> brings it back.</p>
    <div id="clAgent" class="clagent"></div>
    <div id="clList"></div>
    <div class="modalactions wrap">
      <button class="btn ghost" data-action="close-modal">Close</button>
      <button class="btn primary" id="clGo">Archive selected</button>
    </div>`);
  renderList();
  $("clGo").addEventListener("click", archiveSelected);
  $("clList").addEventListener("change", updateCount);
  ui.cleanupAt = new Date().toISOString();
  saveUI();
  emit("review-changed"); // the inbox nudge goes away
  askAgent();
}

function merged() {
  return current.items.map(x => {
    const a = current.agent.get(x.job.id);
    return a ? { ...x, v: { action: a.action, reason: a.reason, confidence: a.confidence, agent: true } } : x;
  });
}

function rowHTML(x, checked) {
  const s = x.s;
  const meta = [s.match == null ? "not scored yet" : `match ${s.match}`, s.rolefit != null ? `fit ${s.rolefit}/10` : "", s.status,
    s.ageDays != null ? `added ${s.ageDays}d ago` : "", `${s.opens} open${s.opens === 1 ? "" : "s"} · ${s.clicks} posting click${s.clicks === 1 ? "" : "s"}`,
    s.searchHits ? `${s.searchHits} search hit${s.searchHits === 1 ? "" : "s"}` : "", s.edits ? `${s.edits} edit${s.edits === 1 ? "" : "s"}` : "",
    s.minutesOpen ? `${s.minutesOpen} min open` : "", s.daysSeen ? `seen ${s.daysSeen} day${s.daysSeen === 1 ? "" : "s"}` : ""]
    .filter(Boolean).join(" · ");
  return `<label class="clrow">
    <input type="checkbox" data-id="${esc(x.job.id)}" ${checked ? "checked" : ""} ${PIPELINE.test(s.status) ? "disabled" : ""}>
    <span class="clmain"><span><b>${esc(x.job.role)}</b> — ${esc(x.job.company)}</span>
      <span class="clmeta">${esc(meta)}</span>
      <span class="clwhy">${x.v.agent ? "🤖 " : ""}${esc(x.v.reason)}</span></span>
  </label>`;
}

function renderList() {
  const all = merged();
  const arch = all.filter(x => x.v.action === "archive").sort((a, b) => b.v.confidence - a.v.confidence);
  const unsure = all.filter(x => x.v.action === "unsure");
  const keep = all.filter(x => x.v.action === "keep");
  $("clList").innerHTML = (arch.length ? `<h4>Suggest archiving (${arch.length})</h4>${arch.map(x => rowHTML(x, true)).join("")}` : `<p class="empty">Nothing looks stale — your list is in good shape.</p>`) +
    (unsure.length ? `<details class="cldet"><summary>Your call (${unsure.length})</summary>${unsure.map(x => rowHTML(x, false)).join("")}</details>` : "") +
    (keep.length ? `<details class="cldet"><summary>Keep (${keep.length})</summary>${keep.map(x => rowHTML(x, false)).join("")}</details>` : "") +
    (current.summary ? `<p class="hint">🤖 ${esc(current.summary)}</p>` : "");
  updateCount();
}

function updateCount() {
  const n = document.querySelectorAll("#clList input[type=checkbox]:checked").length;
  const b = $("clGo");
  if (b) { b.textContent = n ? `Archive selected (${n})` : "Archive selected"; b.disabled = !n; }
}

async function askAgent() {
  const el = $("clAgent");
  if (!el) return;
  if (!current.items.length) { el.innerHTML = ""; return; }
  const av = await agentAvailability();
  if (!$("clAgent")) return;                          // dialog closed meanwhile
  if (!av.ok || !(av.health.capabilities || []).includes("cleanup")) {
    el.innerHTML = `<p class="hint">○ Quick rule-based suggestions. ${av.ok
      ? "Your agent can't review them with this version of Job Hound."
      : av.reason === "unpaired" ? unavailableSentence("unpaired")
      : av.reason === "locked" ? unavailableSentence("locked")
      : "When Job Hound on your computer can be reached, your agent reviews these too and can overrule the rules."}</p>`;
    return;
  }
  el.innerHTML = `<p class="hint"><span class="spin"></span> Asking your agent for a second opinion…</p>`;
  try {
    // The profile is left out: Job Hound reads the saved one itself.
    let t = await createTask({
      kind: "cleanup", job: {}, trackingDays: current.trackedDays,
      searches: recentSearches(20).map(q => q.q),
      roles: current.items.map(x => ({ ...x.s, heuristic: { action: x.v.action, reason: x.v.reason } }))
    });
    for (let i = 0; i < 120 && !["done", "failed", "cancelled"].includes(t.state); i++) {
      await new Promise(r => setTimeout(r, 2000));
      if (!$("clAgent")) return;                       // dialog closed
      t = await getTask(t.id);
    }
    if (t.state !== "done") throw new Error(t.error || "the agent didn't finish");
    for (const sgn of t.result?.suggestions || []) current.agent.set(sgn.id, sgn);
    current.summary = t.result?.summary || "";
    if (!$("clAgent")) return;
    $("clAgent").innerHTML = `<p class="hint">🤖 Your agent reviewed these — its reasons are marked 🤖.</p>`;
    renderList();
  } catch (e) {
    if ($("clAgent")) $("clAgent").innerHTML = `<p class="hint">Your agent couldn't review these (${esc(e.message || String(e))}) — showing the rule-based suggestions.</p>`;
  }
}

function archiveSelected() {
  const boxes = [...document.querySelectorAll("#clList input[type=checkbox]")];
  const chosen = new Set(boxes.filter(b => b.checked).map(b => b.dataset.id));
  const all = merged();
  const day = todayISO();
  let n = 0;
  for (const x of all) {
    if (!chosen.has(x.job.id)) {
      // Suggested but kept → don't suggest it again for a month.
      if (x.v.action === "archive") { ui.cleanupSnooze = { ...(ui.cleanupSnooze || {}), [x.job.id]: new Date(Date.now() + 30 * DAY).toISOString() }; }
      continue;
    }
    archiveJob(x.job.id, `archived in cleanup — ${x.v.reason}`);
    logDecision({
      id: x.job.id, link: x.job.link || "", company: x.job.company, role: x.job.role, loc: x.job.loc, decision: "dismissed",
      reasons: [], salary: x.job.salary, salaryQuote: x.job.salaryQuote, rolefit: x.s.rolefit,
      decidedAt: day, tags: ["archived-in-cleanup"], note: x.v.reason, kind: "cleanup"
    });
    n++;
  }
  saveUI();
  closeModal();
  emit("review-changed");
  if (n) alertModal("Archived", `${n} role${n === 1 ? "" : "s"} moved to Archived & closed. Restore any of them from there if you change your mind.`);
}
