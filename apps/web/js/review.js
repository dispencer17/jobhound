// Review lane — the middle lane between active and deprecated.
//
// WHY THIS EXISTS
// Before this, the agent had exactly two things it could do with a role it
// wasn't sure about: guess, or drop it. Guessing corrupted data (a salary
// estimate overwriting a posted range). Dropping it lost real leads — the
// interesting finds ended up as prose in a chat summary that nothing durable
// ever read again, so the next run rediscovered and re-rejected the same role
// forever. The review lane is the third option: park it, say exactly why, and
// let the human answer once.
//
// Every decision here is also a training signal. It goes to settings.decisions,
// which the agent reads at the top of each run — and when a decision
// contradicts the user's own stated profile, profile.js offers to fix the
// profile rather than silently letting the two drift apart.
import { reviewJobs, decideReview, setReviewFeedback, getJob, REVIEW_REASONS, ui, saveUI } from "./state.js";
import { updateSetting } from "./api.js";
import { modal, closeModal } from "./modals.js";
import { esc, fmtDate, emit, inTurn } from "./util.js";
import { offerProfileUpdate } from "./profile.js";
import { agentInboxItems, agentInboxRow } from "./applyui.js";
import { cleanupNudge, snoozeNudge, openCleanup } from "./cleanup.js";

const $ = id => document.getElementById(id);

// ---------- feedback vocabulary ----------
// Multiple-choice reasons the user can tick when answering the agent. Codes are
// stable (Job Hound's search puts them into its scoring prompt); labels are free to
// change. Grouped by what the user is doing: dismissing, keeping, or just
// commenting on a role that's still undecided.
export const FEEDBACK_CHOICES = {
  dismissed: [
    ["wrong-domain",   "Wrong field / domain for me"],
    ["level-mismatch", "Level mismatch (too junior or too senior)"],
    ["pay-too-low",    "Pay is too low"],
    ["location-no",    "Location won't work"],
    ["company-no",     "Not this company"],
    ["hard-req-fail",  "I don't meet a hard requirement"],
    ["not-open",       "Posting is closed or the link is dead"],
    ["duplicate",      "Already tracking this one"]
  ],
  accepted: [
    ["domain-fits",     "Field fits better than the agent thought"],
    ["pay-ok",          "Pay is acceptable — my floor is softer than that"],
    ["location-ok",     "Location is fine"],
    ["stretch-ok",      "Willing to stretch on the requirement"],
    ["company-interest","Company / mission interests me"],
    ["confirmed-open",  "I confirmed the posting is open"]
  ],
  none: [
    ["more-like-this",  "More like this, please"],
    ["fewer-like-this", "Fewer like this"],
    ["detail-wrong",    "A detail shown here is wrong"],
    ["need-info",       "I need more information to decide"]
  ]
};
export const FEEDBACK_LABEL = Object.fromEntries(Object.values(FEEDBACK_CHOICES).flat());

const FEEDBACK_HINT = {
  dismissed: "What would have ruled it out up front? e.g. “no sales roles”, “nothing under $60K”, “no relocation”",
  accepted:  "What did the agent under-weight? e.g. “coordinator titles count when the work is the same”, “remote is fine”, “less pay is OK at a small nonprofit”",
  none:      "What would help it decide next time? e.g. “find out if this needs a clearance”, “I care about the team, not the title”"
};

// ---------- settings.decisions / settings.corrections ----------
// Job Hound's searches write these two rows as well (proposals into
// `decisions`, resolutions into `corrections`), so every change here is a
// read-modify-write of the row as it is NOW (api.js updateSetting), never of a
// copy read earlier, and this window's own changes to one row go one after
// another (changeSetting). If the read fails nothing is written: writing a
// list we couldn't read would replace everything in it with one item.
const asObject = v => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const listOf = v => (Array.isArray(v) ? v : []);
// The same turn name as profile.js uses, so the two never interleave on a row.
const changeSetting = (key, change) => inTurn(`setting:${key}`, () => updateSetting(key, change));

/** decisions payload + one entry at the top (capped at 60, cheap to put in a prompt). */
export function withDecision(cur, entry) {
  const c = asObject(cur);
  return { ...c, items: [entry, ...listOf(c.items)].slice(0, 60) };
}

/** decisions payload with the newest item for `id` patched (or the patch added, so nothing is lost). */
export function withAmendment(cur, id, patch) {
  const c = asObject(cur);
  const items = [...listOf(c.items)];
  const i = items.findIndex(x => x && x.id === id);
  if (i >= 0) items[i] = { ...items[i], ...patch };
  else items.unshift({ id, ...patch });
  return { ...c, items: items.slice(0, 60) };
}

/** corrections payload + one flagged field at the top (capped at 40). */
export function withCorrection(cur, item) {
  const c = asObject(cur);
  return { ...c, items: [item, ...listOf(c.items)].slice(0, 40) };
}

// Append-only-ish log of what the user decided and why the agent had asked.
export async function logDecision(entry) {
  if (!entry) return;
  try { await changeSetting("decisions", cur => withDecision(cur, entry)); }
  catch (err) { console.warn("Job Hound: the decision was saved on the role but not in your agent's decision log:", err?.message || err); }
}

// ---------- rendering ----------
function reasonLine(r) {
  const label = REVIEW_REASONS[r.code] || "Needs a look";
  const detail = r.detail ? ` — ${esc(r.detail)}` : "";
  const src = r.src ? ` <a href="${esc(r.src)}" target="_blank" rel="noopener" title="Source">↗</a>` : "";
  return `<li><b>${esc(label)}</b>${detail}${src}</li>`;
}

function feedbackLine(j) {
  const f = j.review?.feedback;
  if (!f || (!f.tags.length && !f.note)) return "";
  const bits = [...f.tags.map(t => FEEDBACK_LABEL[t] || t), f.note].filter(Boolean);
  return `<div class="revfb" title="Sent to your agent${f.at ? " " + esc(fmtDate(f.at)) : ""}">💬 You told the agent: ${esc(bits.join(" · "))}</div>`;
}

function rowHTML(j) {
  const reasons = (j.review?.reasons || []);
  const since = j.review?.since ? `flagged ${esc(fmtDate(j.review.since))}` : "";
  const fit = j.scores?.rolefit != null ? `match ${j.scores.rolefit}/10` : "";
  const meta = [j.loc, j.salary, fit, since].filter(Boolean).map(esc).join(" · ");
  return `
  <div class="revrow" data-id="${esc(j.id)}">
    <div class="revmain">
      <div class="revrole">${esc(j.role)}
        ${j.source === "agent" ? '<span class="pill agent" title="Found by your agent">🤖</span>' : ""}</div>
      <div class="revco">${esc(j.company)} · <span class="revmeta">${meta}</span></div>
      <ul class="revreasons">${reasons.length ? reasons.map(reasonLine).join("") : "<li>Needs a look</li>"}</ul>
      ${feedbackLine(j)}
    </div>
    <div class="revactions">
      ${j.link ? `<a class="btn tiny" href="${esc(j.link)}" target="_blank" rel="noopener">Open&nbsp;↗</a>` : ""}
      <button class="btn tiny primary" data-action="rev-accept" title="Track this role — it moves into your active list">Keep&nbsp;it</button>
      <button class="btn tiny ghost" data-action="rev-dismiss" title="Not interested — moves to deprecated, and the agent won't raise it again">Not&nbsp;for&nbsp;me</button>
      <button class="btn tiny ghost" data-action="rev-feedback" title="Leave it here for now, but tell the agent something about it">💬&nbsp;Tell&nbsp;agent</button>
    </div>
  </div>`;
}

// ---------- the inbox: "Needs your input" ----------
// Everything that's waiting on the user, in one place: what the agent needs to
// carry on with an application, a cleanup nudge, and roles it couldn't decide.
// COLLAPSIBLE, but a collapsed inbox still shows its count and what's in it,
// and it re-opens by itself when something new arrives — an unanswered
// question the user never sees is the same as no question.
export function inboxCount() {
  return reviewJobs().length + agentInboxItems().length;
}

export function renderReview() {
  const wrap = $("reviewwrap");
  if (!wrap) return;
  const jobs = reviewJobs().sort((a, b) =>
    (b.review?.since || "").localeCompare(a.review?.since || "") ||
    (b.scores?.rolefit || 0) - (a.scores?.rolefit || 0));
  const agent = agentInboxItems();
  const nudge = cleanupNudge();
  const total = jobs.length + agent.length + (nudge ? 1 : 0);
  if (!total) { wrap.innerHTML = ""; return; }

  const keys = [...agent.map(x => `a:${x.r.jobId}:${x.r.stage}:${x.r.waiting?.type || ""}`), ...jobs.map(j => "r:" + j.id), ...(nudge ? ["n"] : [])];
  if (ui.inboxOpen === false && keys.some(k => !(ui.inboxSeen || []).includes(k))) {
    ui.inboxOpen = true;     // something new since it was collapsed
    saveUI();
  }
  const open = ui.inboxOpen !== false;
  const parts = [agent.length ? `${agent.length} from your agent` : "", nudge ? "cleanup suggestion" : "", jobs.length ? `${jobs.length} role${jobs.length === 1 ? "" : "s"} to decide` : ""].filter(Boolean);
  wrap.dataset.keys = JSON.stringify(keys);
  wrap.innerHTML = `
    <div class="review ${open ? "open" : ""}">
      <div class="revhead" data-action="inbox-toggle" role="button" tabindex="0" aria-expanded="${open}">
        <span class="chev" aria-hidden="true">▶</span>
        <h2>Needs your input <span class="revcount">${agent.length + jobs.length + (nudge ? 1 : 0)}</span></h2>
        <span class="revsum">${esc(parts.join(" · "))}</span>
      </div>
      <div class="revbody">
        ${agent.length ? `<div class="revgroup"><h3 class="revgh">From your agent</h3>
          <div class="revlist">${agent.map(agentInboxRow).join("")}</div></div>` : ""}
        ${nudge ? `<div class="revgroup"><div class="revrow agrow">
          <div class="revmain"><div class="revrole">🧹 ${nudge.count} roles look stale</div>
            <div class="agwhat">Not opened in weeks, low match, past a deadline, or a posting that's gone quiet.</div></div>
          <div class="revactions"><button class="btn tiny primary" data-action="cleanup-open">Review</button>
            <button class="btn tiny ghost" data-action="cleanup-snooze">Not now</button></div></div></div>` : ""}
        ${jobs.length ? `<div class="revgroup"><h3 class="revgh">Roles your agent couldn't decide on</h3>
          <p class="revhint"><b>Keep it</b> adds the role to your list; <b>Not for me</b> files it away for good. You'll get a quick chance to say why — that's what teaches your agent. <b>💬 Tell agent</b> sends a note without deciding.</p>
          <div class="revlist">${jobs.map(rowHTML).join("")}</div></div>` : ""}
      </div>
    </div>`;
}

function toggleInbox() {
  const wrap = $("reviewwrap");
  ui.inboxOpen = ui.inboxOpen === false;
  // Remember what was here when it was collapsed, so only NEW items re-open it.
  if (!ui.inboxOpen) { try { ui.inboxSeen = JSON.parse(wrap.dataset.keys || "[]"); } catch { ui.inboxSeen = []; } }
  saveUI();
  renderReview();
}

// Patch the most recent settings.decisions item for `id` (used when feedback
// arrives after the decision itself was already logged). Falls back to a plain
// append if there is no such item, so nothing is ever lost.
export async function amendDecision(id, patch) {
  try { await changeSetting("decisions", cur => withAmendment(cur, id, patch)); }
  catch (err) { console.warn("Job Hound: the feedback was saved on the role but not in your agent's decision log:", err?.message || err); }
}

// ---------- decisions ----------
// The decision is applied and rendered IMMEDIATELY (the row disappears on the
// click); the "why?" dialog comes after and is optional. Before this the row
// sat there until the next unrelated re-render, which read as a broken button.
async function decide(id, decision) {
  const job = getJob(id);
  const entry = decideReview(id, decision, "");
  if (!entry) return;
  emit("review-changed");          // app.js → renderAll(): row gone now
  const logged = logDecision(entry);
  // The decision cleared the reasons on the job, so the dialog is told which
  // ones the agent gave (the entry was built before the decision).
  feedbackModal(job, decision, async () => {
    await logged;
    // Only an ACCEPT can contradict the profile — dismissing a role the profile
    // already disliked is agreement, not conflict.
    if (decision === "accepted") offerProfileUpdate(entry, job);
  }, entry.reasons);
}

// ---------- the feedback dialog ----------
// `decision` is "accepted" | "dismissed" | null (Tell agent on an undecided
// row). `after` runs once the dialog closes (submitted OR skipped).
// `askedCodes` are the reason codes the agent gave; without them the job's
// own (still open) reasons are used.
export function feedbackModal(job, decision, after, askedCodes = null) {
  const kind = decision === "accepted" || decision === "dismissed" ? decision : "none";
  const choices = FEEDBACK_CHOICES[kind];
  const prior = job.review?.feedback || { tags: [], note: "" };
  const heading = kind === "accepted" ? "Kept — why was the agent wrong to hesitate?"
    : kind === "dismissed" ? "Not for you — what should have ruled it out?"
    : "Tell your agent about this role";
  const asked = (askedCodes || (job.review?.reasons || []).map(r => r.code)).map(c => REVIEW_REASONS[c] || c);
  let done = false;
  const finish = () => { if (done) return; done = true; closeModal(); if (after) after(); };

  modal(`<h2>${esc(heading)}</h2>
    <p class="hint"><b>${esc(job.company)}</b> — ${esc(job.role)}${asked.length ? `<br>The agent hesitated because: ${esc(asked.join("; "))}.` : ""}</p>
    <p>Optional, but this is exactly what teaches your agent. Tick anything that applies, add a line if you can — it reads these before its next run.</p>
    <div class="fbchips" role="group" aria-label="Reasons">
      ${choices.map(([code, label]) => `<button type="button" class="fbchip${prior.tags.includes(code) ? " on" : ""}" data-tag="${code}" aria-pressed="${prior.tags.includes(code)}">${esc(label)}</button>`).join("")}
    </div>
    <label class="noteslabel" for="fbNote">In your own words</label>
    <textarea class="edit" id="fbNote" rows="3" maxlength="600" placeholder="${esc(FEEDBACK_HINT[kind])}">${esc(prior.note)}</textarea>
    <p class="hint">Concrete beats general — a skill, a number, a place. Your agent reads this before its next run.</p>
    <div class="modalactions">
      <button class="btn ghost" id="fbSkip">${kind === "none" ? "Cancel" : "Skip"}</button>
      <button class="btn primary" id="fbSend">Send to agent</button>
    </div>`);

  const box = document.getElementById("modalbox");
  box.querySelector(".fbchips").addEventListener("click", e => {
    const c = e.target.closest(".fbchip");
    if (!c) return;
    const on = !c.classList.contains("on");
    c.classList.toggle("on", on);
    c.setAttribute("aria-pressed", String(on));
  });
  $("fbSkip").addEventListener("click", finish);
  $("fbSend").addEventListener("click", async () => {
    const tags = [...box.querySelectorAll(".fbchip.on")].map(c => c.dataset.tag);
    const note = $("fbNote").value.trim();
    if (!tags.length && !note) { finish(); return; }   // nothing to send = skip
    $("fbSend").disabled = true;
    const entry = setReviewFeedback(job.id, { tags, note });
    emit("review-changed");                              // "you told the agent…" line
    if (entry) {
      if (kind === "none") await logDecision({ ...entry, decision: null, kind: "feedback" });
      else await amendDecision(job.id, { tags, note });
    }
    finish();
  });
  // Closing via overlay / Escape counts as skip — the decision already stuck.
  const ov = document.getElementById("overlay");
  const mo = new MutationObserver(() => { if (!ov.classList.contains("open")) { mo.disconnect(); finish(); } });
  mo.observe(ov, { attributes: true, attributeFilter: ["class"] });
}

export function initReview() {
  const wrap = $("reviewwrap");
  if (!wrap) return;
  wrap.addEventListener("keydown", e => {
    if (e.target.matches(".revhead") && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleInbox(); }
  });
  wrap.addEventListener("click", e => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "inbox-toggle") { toggleInbox(); return; }
    if (btn.dataset.action === "cleanup-open") { openCleanup(); return; }
    if (btn.dataset.action === "cleanup-snooze") { snoozeNudge(); renderReview(); return; }
    const row = e.target.closest(".revrow");
    if (!row) return;
    const id = row.dataset.id;
    const action = btn.dataset.action;
    if (action === "rev-accept") decide(id, "accepted");
    else if (action === "rev-dismiss") decide(id, "dismissed");
    else if (action === "rev-feedback") { const j = getJob(id); if (j) feedbackModal(j, null); }
  });
}

// ---------- flag a field (the corrections inbox, finally writable) ----------
// settings.corrections is the channel by which a human observation reaches a
// future run. This button writes to it.
export function flagFieldModal(job) {
  const fields = ["salary", "role", "loc", "level", "link", "itar", "other"];
  modal(`<h2>Flag something wrong</h2>
    <p>Tell your agent a detail looks incorrect. It re-checks that field against the employer's posting on its next run and either fixes it or explains why the current value stands.</p>
    <p class="hint"><b>${esc(job.company)}</b> — ${esc(job.role)}</p>
    <label class="noteslabel">Which detail?</label>
    <select class="edit" id="flagField">${fields.map(f => `<option value="${f}">${f}</option>`).join("")}</select>
    <label class="noteslabel">What's wrong with it?</label>
    <textarea class="edit" id="flagNote" rows="3" placeholder="e.g. the posting says $60,000–$75,000 but this shows an estimate"></textarea>
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Cancel</button>
      <button class="btn primary" id="flagSend">Send to agent</button>
    </div>`);
  $("flagSend").addEventListener("click", async () => {
    const field = $("flagField").value;
    const note = $("flagNote").value.trim();
    if (!note) { $("flagNote").focus(); return; }
    $("flagSend").disabled = true;
    $("flagErr")?.remove();
    try {
      const item = { id: job.id, field, note, filed: new Date().toISOString().slice(0, 10), applied: null };
      await changeSetting("corrections", cur => withCorrection(cur, item));
      closeModal();
    } catch (err) {
      $("flagSend").disabled = false;
      $("flagNote").insertAdjacentHTML("afterend",
        `<p class="hint" id="flagErr" style="color:var(--bad)">Not sent: ${esc(err?.message || String(err))} Your note is still here — try again.</p>`);
    }
  });
}
