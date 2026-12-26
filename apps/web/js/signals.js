// "Hiring soon": companies in the news for growth that may need the user's kind
// of work, often before the jobs are posted. Job Hound opens each article
// itself and keeps only what it really says (server: pipelines/signals.mjs);
// the finds are the synced `signals` row. They wait here and on the map until
// the user follows one up, which makes it a role like any other, or says no.
import { esc, emit, on, fmtDate, httpUrl, setMark } from "./util.js";
import { allSignals, lastLook, setSignal, putLookup, putPerson } from "./kv.js";
import { addJob, activeJobs, findByUrl } from "./state.js";
import { companyKey } from "./people.js";
import { findWayIn } from "./wayin.js";
import { pumpSoon, PENDING_FIT } from "./addrole.js";
import { modal, closeModal } from "./modals.js";
import { agentAvailability, unavailableSentence, startTaskReply, getTask, listTasks, cancelTask, isActiveTask, isLostTask } from "./bridge.js";
import { toast } from "./applyui.js";

const $ = id => document.getElementById(id);
export const KIND = { opening: "Opening a new site", expansion: "Expanding", contract: "Won new work", funding: "New funding", leader: "New team leader", post: "Says they're hiring" };
const NO_POSTING = " (no posting yet)";
// One look around and one pasted text may run side by side: slot → { taskId, words } or { error }.
const looks = { find: null, paste: null };
const changed = () => { drawBody(); emit("signals"); };

/** The finds still waiting for an answer, newest news first. */
export const waitingSignals = () => allSignals().filter(s => s.state === "new").sort((a, b) => (b.date || b.at).localeCompare(a.date || a.at));

// ---------- one find ----------
/** One company: what is growing, where that is said, and what to do about it. */
export function signalCard(s, { head = "h3" } = {}) {
  const at = `data-sg-id="${esc(s.id)}"`, url = httpUrl(s.url), posting = httpUrl(s.posting);
  const mine = activeJobs().filter(j => companyKey(j.company) === companyKey(s.company)).length;
  const when = s.date ? fmtDate(s.date) : "";
  const source = s.pasted ? `From what you pasted${when ? `, ${when}` : ""}` : `Reported ${when}`;
  return `<div class="sig"><div class="wi-who"><${head}>${esc(s.company)}</${head}><span class="wi-kind">${KIND[s.kind] || KIND.expansion}</span></div>
    <p class="sig-role">${esc([s.role, s.place].filter(Boolean).join(", "))}</p>
    ${s.why ? `<p>${esc(s.why)}</p>` : ""}
    <blockquote>“${esc(s.quote)}”</blockquote>
    <p class="wi-proof">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(source)} ↗</a>` : esc(source)}</p>
    ${s.who ? `<p>Named there: <b>${esc(s.who)}</b>${s.whoTitle ? `, ${esc(s.whoTitle)}` : ""} <button type="button" class="linkbtn" data-sg="person" ${at}>Add to People</button></p>` : ""}
    <p>${posting ? `<a href="${esc(posting)}" target="_blank" rel="noopener noreferrer">A posting they have open ↗</a>` : "No posting seen. Their careers page may have one."}${mine ? ` You already track ${mine === 1 ? "a role" : `${mine} roles`} there.` : ""}</p>
    <div class="tr-acts">${posting ? `<button type="button" class="btn" data-sg="post" ${at}>Add this role</button>` : `<button type="button" class="btn" data-sg="way" ${at}>Find a way in</button><button type="button" class="btn" data-sg="save" ${at}>Save for later</button>`}
      <button type="button" class="btn ghost" data-sg="no" ${at} aria-label="Not for me: ${esc(s.company)}">Not for me</button></div></div>`;
}

// ---------- the window ----------
const PASTE_HINT = "Paste the text of a post or article, or a link to an article. For LinkedIn, paste the text: Job Hound never opens LinkedIn.";
function bodyHTML() {
  const list = waitingSignals(), last = lastLook(), look = looks.find, busy = look && !look.error;
  const left = last?.dropped ? ` ${last.dropped} more ${last.dropped === 1 ? "was" : "were"} left out because the page didn't confirm ${last.dropped === 1 ? "it" : "them"}.` : "";
  const status = look?.error ? `<p class="hint perr" role="alert">${look.error}</p>`
    : busy ? `<p class="hint" role="status">${esc(look.words || "Starting.")} This can take several minutes, and you can close this and keep working.</p>`
      : last ? `<p class="hint">Last looked ${esc(fmtDate(last.at.slice(0, 10)))}: ${last.found ? `${last.found} found.` : "nothing new that could be confirmed."}${left}${last.looked.length ? ` Searched: ${esc(last.looked.join("; "))}.` : ""}</p>` : "";
  return `<div class="tr-acts">${busy ? `<button type="button" class="btn" data-sg="stop">Stop looking</button>` : `<button type="button" class="btn primary" data-sg="find">${last ? "Look again" : "Look for companies"}</button>`}
      ${list.some(s => s.place) ? `<button type="button" class="btn" data-sg="map">See them on the map</button>` : ""}</div>${status}
    ${list.length ? `<ul class="wi-list sig-list">${list.map(s => `<li>${signalCard(s)}</li>`).join("")}</ul>` : last || busy ? "" : `<p class="empty">Nothing here yet. Looking uses your own AI program and the job titles, industries and places in your Profile.</p>`}`;
}
function pasteStatus() {
  const p = looks.paste;
  return p?.error ? `<span class="perr" role="alert">${p.error}</span>` : p ? esc(p.words || "Reading it.") : PASTE_HINT;
}
function drawBody() {
  const el = $("sgBody");
  if (el) {
    const was = document.activeElement, mark = el.contains(was) ? { ...was.dataset } : null;
    el.innerHTML = bodyHTML();
    if (mark?.sg) ([...el.querySelectorAll("[data-sg]")].find(b => b.dataset.sg === mark.sg && b.dataset.sgId === mark.sgId) || el.querySelector("[data-sg]"))?.focus({ preventScroll: true });
  }
  if ($("sgPasteSay")) { $("sgPasteSay").innerHTML = pasteStatus(); $("sgPasteGo").disabled = !!looks.paste && !looks.paste.error; }
}
export function openSignals() {
  modal(`<h2>Hiring soon</h2>
    <p>Companies in the news for growth that may need your kind of work, often before the jobs are posted. Job Hound opens each article and keeps only what it really says, from the last 12 months.</p>
    <div id="sgBody">${bodyHTML()}</div>
    <details class="addmanual"><summary>Saw something yourself? Paste it here</summary>
      <textarea id="sgPaste" rows="4" maxlength="12000" aria-label="Post, article or link" aria-describedby="sgPasteSay"></textarea>
      <p class="hint" id="sgPasteSay">${pasteStatus()}</p>
      <button type="button" class="btn" data-sg="paste" id="sgPasteGo">Read it</button></details>
    <div class="modalactions"><button type="button" class="btn ghost" data-action="close-modal">Close</button></div>`, { wide: true });
}
export function refreshSignals() {
  drawBody();
  setMark("signalsbtn", "Hiring soon", waitingSignals().length);
}

// ---------- looking ----------
const WORDS = { searching: "Searching the news.", checking: "Opening each article to check it.", reading: "Reading it." };
function end(slot, taskId, error) {
  if (looks[slot]?.taskId !== taskId) return;
  looks[slot] = error ? { error } : null;
  changed();
}
async function follow(slot, taskId, mine) {
  if (looks[slot]?.taskId === taskId) return;
  looks[slot] = { taskId, words: looks[slot]?.words || "" };
  changed();
  for (let misses = 0; misses < 40;) {
    let t = null;
    try { t = await getTask(taskId); misses = 0; }
    catch (e) { if (isLostTask(e)) return end(slot, taskId, "Job Hound lost track of this. Try again."); misses++; }
    const look = looks[slot];
    if (look?.taskId !== taskId) return;                       // stopped, or a newer one
    if (t && !isActiveTask(t)) {
      end(slot, taskId, t.state === "failed" ? esc(t.error || "It stopped.") : "");
      if (mine && t.state === "done") {
        const n = t.result?.found;
        if (slot === "paste" && $("sgPaste")) $("sgPaste").value = "";
        toast(slot === "paste" ? "Read and added to <b>Hiring soon</b>." : n ? `<b>${n} ${n === 1 ? "company" : "companies"}</b> that may hire soon.` : "Nothing new that could be confirmed this time.");
      }
      return;
    }
    const words = WORDS[t?.phase] || (t?.state === "queued" ? "Waiting its turn." : look.words);
    if (words !== look.words) { look.words = words; changed(); }
    await new Promise(r => setTimeout(r, 2500));
  }
  end(slot, taskId, "Can't reach Job Hound on your computer. What it finds will show here once it can be reached again.");
}

/** Look around, or read `pasted` ({ text } or { url }). */
export async function lookForSignals(pasted = null) {
  const slot = pasted ? "paste" : "find";
  if (looks[slot] && !looks[slot].error) return;
  const mine = looks[slot] = { words: "Starting." };
  changed();
  const can = await agentAvailability(true);
  const no = !can.ok ? unavailableSentence(can.reason) : can.health.capabilities?.includes("signals") ? "" : "Job Hound on your computer is older than this page. Restart it there, then try again.";
  if (no) { looks[slot] = { error: no }; return changed(); }
  try {
    const { task } = await startTaskReply({ kind: "signals", ...(pasted ? { pasted } : {}) });
    if (looks[slot] !== mine) { cancelTask(task.id).catch(() => {}); return; }   // stopped meanwhile
    follow(slot, task.id, true);
  } catch (e) { looks[slot] = { error: esc(e.message || "It could not start.") }; changed(); }
}

// ---------- what the user does with one ----------
/** Make a find a role of the user's own, so notes, people and the Trail work on it. */
export function followUp(s) {
  const url = httpUrl(s.url), posting = httpUrl(s.posting), had = posting && findByUrl(posting);
  const job = had || addJob({
    company: s.company, role: posting ? s.role || "—" : `${s.role || "Future opening"}${NO_POSTING}`, loc: s.place || "—", status: "Saved", link: posting,
    fit: posting ? PENDING_FIT : `No posting yet. ${s.why}`.trim(),
    net: url ? [{ name: "Why they may hire soon", url }] : [],
    notes: `${s.date ? `${fmtDate(s.date)}: ` : ""}“${s.quote}”`
  });
  if (posting && !had) { putLookup(job.id, { url: posting, stage: "queued", userFields: [], error: "" }); pumpSoon(0); }
  setSignal(s.id, { state: "kept", jobId: job.id });
  return job;
}

const join = t => { if (t?.kind === "signals" && isActiveTask(t) && !t.cancelRequested && !looks.find && t.phase !== "reading") follow("find", t.id, false); };

export function initSignals() {
  $("signalsbtn")?.addEventListener("click", openSignals);
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-sg]");
    if (!b) return;
    const { sg, sgId } = b.dataset, s = sgId ? allSignals().find(x => x.id === sgId) : null;
    if (sg === "find") lookForSignals();
    else if (sg === "stop") { const id = looks.find?.taskId; looks.find = null; changed(); if (id) cancelTask(id).catch(() => {}); }
    else if (sg === "map") { closeModal(); emit("show-map"); }
    else if (sg === "paste") {
      const text = $("sgPaste").value.trim();
      if (!text) { $("sgPaste").focus(); return; }
      lookForSignals(/^https?:\/\/\S+$/i.test(text) ? { url: text } : { text });
    }
    else if (!s) return;
    else if (sg === "no") setSignal(s.id, { state: "dismissed" });
    else if (sg === "person") {
      const url = httpUrl(s.url);
      putPerson(null, { name: s.who, title: s.whoTitle, company: s.company, warmth: "stranger", links: url ? [{ name: "Where Job Hound found them", url }] : [], notes: `“${s.quote}”` });
      setSignal(s.id, { who: "", whoTitle: "" });
      toast(`Added <b>${esc(s.who)}</b> to People.`);
    }
    else {
      const job = followUp(s);
      closeModal();
      emit("show-role", job.id);
      toast(`Saved <b>${esc(s.company)}</b> with your roles.`);
      if (sg === "way") findWayIn(job.id);
    }
  });
  on("task", e => join(e.detail));
  on("session", () => { listTasks().then(l => l.forEach(join), () => {}); });
  refreshSignals();
}
