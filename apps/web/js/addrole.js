// Add a role: paste the posting's link, your agent fills in the rest.
//
// Adding a role used to mean typing company, title, location and pay by hand.
// Now the link is enough:
//   1. The role is added at once, with whatever the link gives away for free
//      (Greenhouse, Lever and Ashby publish a posting's title and location,
//      which Job Hound reads for the page; anything else gets a company name
//      from the web address).
//   2. A "lookup" (kv.js, synced) asks your agent to read the posting and fill
//      in the details and the fit score — an "addrole" task on Job Hound on
//      your computer, with the models chosen in ⚙ Agent → AI providers & models.
// Any open window (the computer's browser or a paired phone) starts and
// follows lookups; the task belongs to the computer. Fields you typed
// yourself are never overwritten.
import { addJob, getJob, updateJob, findByUrl } from "./state.js";
import { renderAll } from "./render.js";
import { modal, closeModal, alertModal } from "./modals.js";
import {
  agentAvailability, unavailableSentence, bridgeCan, startTaskReply, getTask, findActiveTask,
  isLostTask, isConnectionError, wasInterrupted
} from "./bridge.js";
import { api, onConnection, getSettingRow } from "./api.js";
import { getLookup, allLookups, putLookup, applyRemoteKv } from "./kv.js";
import { toast } from "./applyui.js";
import { esc, on, emit, httpUrl } from "./util.js";

const $ = id => document.getElementById(id);
export const PENDING_FIT = "Your agent is filling this in from the posting…";
// endsWith: roles saved before 2026-12 have the same text behind an emoji.
const isPending = fit => String(fit || "").endsWith(PENDING_FIT);
const FIELDS = ["company", "role", "loc", "salary"];

// ---------- free details straight from the link ----------
const titleCase = s => s.replace(/[-_]+/g, " ").replace(/\b\w/g, c => c.toUpperCase()).trim();
export function companyFromUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase().replace(/^www\./, "");
    const seg = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (/greenhouse\.io$|jobs\.lever\.co$|jobs\.ashbyhq\.com$|smartrecruiters\.com$/.test(h) && seg[0] && seg[0] !== "embed") return titleCase(seg[0]);
    const wd = h.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
    if (wd) return titleCase(wd[1]);
    const parts = h.split(".");
    const core = parts.length > 2 && /^(careers|jobs|apply|boards|job-boards|talent|work)$/.test(parts[0]) ? parts[1] : parts[0];
    return titleCase(core);
  } catch { return ""; }
}

/**
 * Title and location for a link on an ATS that publishes them (Greenhouse,
 * Lever, Ashby), looked up by Job Hound on the computer (POST
 * /api/postings/peek). The page never asks the job board itself: that request
 * would carry this browser's own User-Agent, and from a paired phone the
 * phone's own network address. Best effort: anything that goes wrong gives {}
 * and the agent fills the same fields.
 */
export async function peek(url) {
  const link = httpUrl(url);
  if (!link) return {};
  try {
    const got = await api("/api/postings/peek", { body: { url: link }, timeoutMs: 8000 });
    const out = {};
    for (const f of ["role", "loc", "company"]) {
      const v = typeof got?.[f] === "string" ? got[f].trim() : "";
      if (v) out[f] = v;
    }
    return out;
  } catch { return {}; }   // the agent will read it properly
}

// ---------- the dialog ----------
export async function openAddRole() {
  modal(`<h2>Add a role</h2>
    <p>Your agent fills in the rest from the posting.</p>
    <label class="noteslabel" for="a-link">Job posting link</label>
    <input class="edit" id="a-link" type="url" placeholder="https://…" autocomplete="off">
    <p class="hint" id="a-status"><span class="spin"></span> Checking your agent…</p>
    <details class="addmanual"><summary>Or type the details yourself</summary>
      <div class="editgrid">
        <div><label>Company</label><input class="edit" id="a-co"></div>
        <div><label>Role</label><input class="edit" id="a-role"></div>
        <div><label>Location</label><input class="edit" id="a-loc"></div>
        <div><label>Salary</label><input class="edit" id="a-sal" placeholder="optional"></div>
      </div>
      <p class="hint">Anything you type here is kept — your agent only fills in what's blank.</p>
    </details>
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Cancel</button>
      <button class="btn primary" id="a-add">Add role</button>
    </div>`);
  $("a-link").focus();
  $("a-link").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); add(); } });
  $("a-add").addEventListener("click", add);
  const av = await agentAvailability();
  if ($("a-status")) $("a-status").innerHTML = statusLine(av, av.ok && (av.health.capabilities || []).includes("addrole"));
}

/** The line under the link box: whether the agent can read the posting now. */
export function statusLine(av, ready) {
  if (ready) return "Your agent will fill in the details in about a minute.";
  if (av?.reason === "unpaired") return `${unavailableSentence("unpaired")} The role is added now; your agent fills in the details once this device is paired.`;
  if (av?.reason === "locked") return `${unavailableSentence("locked")} The role is added now; your agent fills in the details once Job Hound is open again.`;
  if (av?.ok) return "This version of Job Hound can't read postings. The role is added now; fill in the details yourself.";
  return `Can't reach Job Hound on your computer. The role is added now and filled in as soon as Job Hound is running there again.`;
}

async function add() {
  const g = id => ($(id)?.value || "").trim();
  const raw = g("a-link");
  const link = raw ? httpUrl(raw) : "";
  const typed = { company: g("a-co"), role: g("a-role"), loc: g("a-loc"), salary: g("a-sal") };
  if (raw && !link) { alertModal("That isn't a web link", "Paste the full address of the posting, starting with https://"); return; }
  if (!link && !(typed.company && typed.role)) { alertModal("Nothing to add", "Paste the posting's link — or type at least the company and the role."); return; }
  const dup = link ? findByUrl(link) : null;
  if (dup) {
    alertModal("Already tracked", `That posting is already in your tracker as “${dup.role} — ${dup.company}”` +
      (dup.listing === "deprecated" ? " (in Archived)." : ".") + " Nothing was added.");
    return;
  }
  const btn = $("a-add");
  if (btn) { btn.disabled = true; btn.textContent = "Adding…"; }
  const free = link ? await peek(link) : {};
  const job = addJob({
    company: typed.company || free.company || companyFromUrl(link) || "—",
    role: typed.role || free.role || "—",
    loc: typed.loc || free.loc || "—",
    salary: typed.salary || "TBD",
    link, status: "Saved",
    fit: link ? PENDING_FIT : "Added by hand."
  });
  if (link) {
    putLookup(job.id, { url: link, stage: "queued", userFields: FIELDS.filter(f => typed[f]), error: "" });
    pumpSoon(0);
  }
  renderAll();
  closeModal();
  toast(link ? `Added <b>${esc(job.role === "—" ? job.company : job.role)}</b> — your agent is filling in the details.` : "Role added.");
}

// ---------- the lookup queue ----------
let timer = null, running = false;
export function pumpSoon(ms = 3000) { clearTimeout(timer); timer = setTimeout(pump, ms); }

/** One pass over the lookups: start what's queued, follow what's running.
 *  Exported for the tests; the app runs it through pumpSoon(). */
export async function pump() {
  if (running) return;
  running = true;
  try {
    const active = allLookups().filter(r => r.stage === "queued" || r.stage === "working");
    // Unreachable, closing, or a phone that isn't paired: nothing starts here.
    if (!active.length || !(await bridgeCan("addrole"))) return;
    for (const { jobId } of active) {
      // Read again: catching up on an earlier lookup may have brought newer copies of the rest.
      const r = getLookup(jobId);
      if (!r || !(r.stage === "queued" || r.stage === "working")) continue;
      const job = getJob(r.jobId);
      if (!job || job.deleted) { putLookup(r.jobId, { stage: "cancelled" }); continue; }
      if (r.stage === "queued") await start(r);
      else await follow(r);
    }
  } catch (e) {
    console.warn("lookup loop:", e);
  } finally {
    running = false;
    if (allLookups().some(r => r.stage === "queued" || r.stage === "working")) pumpSoon(typeof document !== "undefined" && document.hidden ? 30000 : 3000);
  }
}

// Job Hound's copy of the lookups, merged into this window's (newest stamp wins
// per role, as the sync does). A window that wasn't listening for a while — a
// phone waking up — must not redo, or undo with a fresh stamp, what another
// window recorded since. False when Job Hound couldn't be asked: then nothing
// is written and the next pass tries again.
async function catchUp() {
  try {
    const row = await getSettingRow("lookups");
    if (row) applyRemoteKv(row);
    return true;
  } catch { return false; }
}

/** The lookup, if — after catching up — it still follows r's task. */
async function stillOn(r) {
  if (!(await catchUp())) return null;
  const cur = getLookup(r.jobId);
  return cur && cur.stage === "working" && cur.taskId === r.taskId ? cur : null;
}

async function start(queued) {
  if (!(await catchUp())) return;
  const r = getLookup(queued.jobId);
  if (!r || r.stage !== "queued") return;                  // another window took it meanwhile
  putLookup(r.jobId, { stage: "working", taskId: "" });   // claim it, so this window's next pass doesn't start it twice
  try {
    // Another window (a phone, a second tab) may have started it already:
    // Job Hound's own list is the referee.
    const other = await findActiveTask("addrole", r.jobId);
    if (other) { putLookup(r.jobId, { taskId: other.id }); return; }
    // The profile is left out: Job Hound reads the saved one itself. It may
    // answer with the lookup another window started for this role a moment
    // ago (`already`): that task is followed here too, the same as a new one.
    const { task } = await startTaskReply({ kind: "addrole", job: { id: r.jobId, link: r.url }, url: r.url });
    putLookup(r.jobId, { taskId: task.id });
  } catch (e) {
    if (isConnectionError(e)) { putLookup(r.jobId, { stage: "queued" }); return; }   // try again later
    fail(r.jobId, e.message || String(e));
  }
}

// Job Hound lost the task (it restarted, or let go of an old one): a lookup
// is cheap and changes nothing you typed, so it simply starts again — up to
// three times, then it is reported.
const MAX_TRIES = 3;
function retry(r, why) {
  const tries = (Number(r.tries) || 0) + 1;
  if (tries >= MAX_TRIES) { fail(r.jobId, why); return; }
  putLookup(r.jobId, { stage: "queued", taskId: "", tries });
}

async function follow(r) {
  if (!r.taskId) {
    // Claimed but never handed over (the window closed mid-start): back in the
    // queue after two minutes — unless another window has handed it over since.
    const stale = x => Date.now() - Date.parse(x.updatedAt || 0) > 120000;
    if (stale(r) && await catchUp()) {
      const cur = getLookup(r.jobId);
      if (cur && cur.stage === "working" && !cur.taskId && stale(cur)) putLookup(r.jobId, { stage: "queued" });
    }
    return;
  }
  let t;
  try { t = await getTask(r.taskId); }
  catch (e) {
    if (!isLostTask(e)) return;
    const cur = await stillOn(r);
    if (cur) retry(cur, "Job Hound on your computer lost track of it more than once");
    return;
  }
  if (!["done", "failed", "cancelled"].includes(t.state)) return;
  const cur = await stillOn(r);   // Job Hound's copy first: another window may have recorded this already
  if (!cur) return;
  if (t.state === "done") finish(cur, t);
  else if (wasInterrupted(t)) retry(cur, t.error);
  else fail(r.jobId, t.error || "your agent stopped");
}

/** Fill the role in from a finished lookup. Safe to run in every window that
 *  follows it: once the lookup shows this task done, nothing more happens. */
export function finish(r, t) {
  const cur = getLookup(r.jobId);
  if (!cur || cur.taskId !== t.id || cur.stage !== "working" || cur.doneTaskId === t.id) return;
  const res = t.result || {};
  const j = getJob(r.jobId), x = res.job;
  if (!j || !x) { fail(r.jobId, "your agent returned nothing"); return; }
  const mine = new Set(r.userFields || []);
  const placeholder = v => !v || v === "—" || v === "TBD";
  const patch = {};
  // The link's free guesses (company from the web address, title from the
  // ATS) yield to what the agent read; what you typed never does.
  for (const f of ["company", "role", "loc"]) if (!mine.has(f) && x[f]) patch[f] = x[f];
  // "posted" only when the agent read it off the employer's own page; a job
  // board's copy comes back as an estimate (marked "(est.)").
  if (!mine.has("salary") && x.salary && placeholder(j.salary)) Object.assign(patch, { salary: x.salary, salaryQuote: x.salaryQuote, salarySource: x.salarySource === "posted" ? "posted" : "estimate" });
  if (isPending(j.fit) || !j.fit) patch.fit = x.fit || "";
  if (!j.level) patch.level = x.level || "";
  if (!j.tech.length) patch.tech = x.tech || [];
  if (!j.deadline && x.deadline) patch.deadline = x.deadline;
  patch.scores = { ...j.scores, ...x.scores };
  patch.why = { ...j.why, ...x.why };
  patch.flags = [...new Set([...(j.flags || []), ...(x.flags || [])])].slice(0, 3);
  if (x.verifiedAt) patch.verifiedAt = x.verifiedAt;
  if (!j.sources?.length) patch.sources = x.sources || [];
  updateJob(r.jobId, patch);
  putLookup(r.jobId, { stage: "done", error: "", closed: !!res.closed, doneTaskId: t.id });
  emit("review-changed");   // app.js repaints everything
  const k = getJob(r.jobId);
  toast(`<b>${esc(k.role)}</b> at ${esc(k.company)} — filled in, fit ${esc(String(x.scores?.rolefit ?? "?"))}/10.${res.closed ? " <b>The posting says it's closed.</b>" : ""}`, 8000);
}

function fail(jobId, msg) {
  putLookup(jobId, { stage: "failed", error: msg });
  const j = getJob(jobId);
  if (j && isPending(j.fit)) updateJob(jobId, { fit: `Your agent couldn't read this posting (${msg}). You can fill in the details in its card.` });
  emit("review-changed");
}

export function initLookups() {
  on("kv-change", e => { if (e.detail === "lookups") pumpSoon(800); });
  on("session", () => pumpSoon(500));
  // Job Hound answering again (after a restart, or a phone back in range).
  onConnection(s => { if (s === "ok") pumpSoon(500); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pumpSoon(300); });
  pumpSoon(2000);
}

export const lookupFor = getLookup;
