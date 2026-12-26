// "Find a way in" on a role: starts the search for people to write to, follows
// it, and shows whom it found. Job Hound opens each person's page itself and
// sends only those the page shows at the company (server: pipelines/people.mjs);
// what it found is the synced `suggestions` row. Nobody joins the user's people
// until they press Keep, and nothing is ever sent to anyone.
import { esc, emit, on, fmtDate, httpUrl } from "./util.js";
import { suggestionsFor, dropSuggestion, putPerson } from "./kv.js";
import { getJob } from "./state.js";
import { companyKey } from "./people.js";
import { agentAvailability, unavailableSentence, startTaskReply, getTask, listTasks, cancelTask, isActiveTask, isLostTask } from "./bridge.js";
import { toast } from "./applyui.js";

const looks = new Map();   // job id → { taskId, words } while looking, { error } after a failure
const KIND = { common: "Something in common", manager: "May lead the team", team: "On the team", recruiter: "Recruiter" };
// A search the user opens in their own browser; Job Hound never reads LinkedIn.
export const linkedIn = words => `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(words)}`;
const changed = () => emit("way-in");

export function findButton(job) {
  const look = looks.get(job.id);
  if (!companyKey(job.company)) return "";
  if (look && !look.error) return `<button type="button" class="btn ghost" data-wi="stop" data-job="${esc(job.id)}">Stop looking</button>`;
  return `<button type="button" class="btn" data-wi="find" data-job="${esc(job.id)}">${suggestionsFor(job.id) ? "Look again" : "Find a way in"}</button>`;
}

function person(p, job) {
  const at = `data-job="${esc(job.id)}" data-who="${esc(p.id)}"`, url = httpUrl(p.url);
  const years = p.date ? Math.floor((Date.now() - Date.parse(p.date)) / (365.25 * 86400000)) : 0;
  const check = years >= 3 ? `. <b class="wi-old">That was ${years} years ago, so look them up first.</b>` : p.own ? "" : ". Check they still work there.";
  const proof = p.own ? `On ${job.company}'s own site` : `Named with ${job.company}, ${p.date ? fmtDate(p.date) : "undated"}`;
  return `<li><div class="wi-who"><b>${esc(p.name)}</b><span class="wi-kind">${KIND[p.kind] || ""}</span></div>
    ${p.title ? `<p>${esc(p.title)}</p>` : ""}<p>${esc(p.why)}</p>
    <p class="wi-proof">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(proof)} ↗</a>` : esc(proof)}${check}</p>
    <blockquote>${esc(p.seen)}</blockquote>
    <div class="tr-acts"><button type="button" class="btn" data-wi="keep" ${at}>Keep</button>
      <a class="btn ghost" href="${esc(linkedIn(`${p.name} ${job.company}`))}" target="_blank" rel="noopener noreferrer">Look up on LinkedIn ↗</a>
      <button type="button" class="btn ghost" data-wi="refuse" ${at} aria-label="Not for me: ${esc(p.name)}">Not for me</button></div></li>`;
}

/** What the last look found, or how the one under way is doing. */
export function wayInHTML(job) {
  const look = looks.get(job.id), row = suggestionsFor(job.id);
  const now = look?.error ? `<p class="hint perr" role="alert">${look.error}</p>`
    : look ? `<p class="hint" role="status">${esc(look.words || `Looking for people at ${job.company}`)} This can take a few minutes, and you can keep working.</p>` : "";
  if (!row) return now;
  const left = row.dropped ? ` ${row.dropped} more ${row.dropped === 1 ? "was" : "were"} left out because no current page confirmed them.` : "";
  if (!row.people.length) {
    // Everyone kept or turned down: nothing more to say.
    return now + (row.found ? "" : `<p class="hint">Looked on ${esc(fmtDate(row.at.slice(0, 10)))} and couldn't confirm anyone at ${esc(job.company)}.${left}${row.looked.length ? ` Searched: ${esc(row.looked.join("; "))}.` : ""} A smaller company often names nobody online. LinkedIn or a mutual friend is the better way in then.</p>`);
  }
  return `${now}<h4 class="wi-head">People you could write to</h4><p class="hint">Job Hound opened each page and found them named with ${esc(job.company)}.${left}</p><ul class="wi-list">${row.people.map(p => person(p, job)).join("")}</ul>`;
}

// ---------- the search ----------
async function follow(jobId, taskId, mine) {
  if (looks.get(jobId)?.taskId === taskId) return;
  looks.set(jobId, { taskId, words: "" });
  changed();
  for (let misses = 0; misses < 40;) {
    let t = null;
    try { t = await getTask(taskId); misses = 0; }
    catch (e) { if (isLostTask(e)) return end(jobId, taskId, "Job Hound lost track of this search. Try again."); misses++; }
    const look = looks.get(jobId);
    if (look?.taskId !== taskId) return;                       // stopped, or a newer one
    if (t && !isActiveTask(t)) {
      end(jobId, taskId, t.state === "failed" ? esc(t.error || "The search stopped.") : "");
      const n = t.result?.found, job = getJob(jobId);
      if (mine && t.state === "done" && job) toast(n ? `<b>${n} ${n === 1 ? "person" : "people"}</b> you could write to at ${esc(job.company)}.` : `Couldn't confirm anyone at ${esc(job.company)} this time.`);
      return;
    }
    const words = { searching: "Searching the public web.", checking: "Opening each page to check." }[t?.phase] || (t?.state === "queued" ? "Waiting its turn." : look.words);
    if (words !== look.words) { look.words = words; changed(); }
    await new Promise(r => setTimeout(r, 2500));
  }
  end(jobId, taskId, "Can't reach Job Hound on your computer. What it finds will show here once it can be reached again.");
}
function end(jobId, taskId, error) {
  if (looks.get(jobId)?.taskId !== taskId) return;
  if (error) looks.set(jobId, { error }); else looks.delete(jobId);
  changed();
}

export async function findWayIn(jobId) {
  const job = getJob(jobId), was = looks.get(jobId);
  if (!job || (was && !was.error)) return;
  looks.set(jobId, { words: "Starting." });
  changed();
  const can = await agentAvailability(true);
  const no = !can.ok ? unavailableSentence(can.reason) : can.health.capabilities?.includes("people") ? "" : "Job Hound on your computer is older than this page. Restart it there, then try again.";
  if (no) { looks.set(jobId, { error: no }); return changed(); }
  try {
    const { task } = await startTaskReply({ kind: "people", job: { id: job.id, company: job.company, role: job.role, loc: job.loc, link: job.link, fit: job.fit } });
    if (!looks.get(jobId)) { cancelTask(task.id).catch(() => {}); return; }   // stopped meanwhile
    follow(jobId, task.id, true);
  } catch (e) { looks.set(jobId, { error: esc(e.message || "The search could not start.") }); changed(); }
}

const join = t => { if (t?.kind === "people" && t.job?.id && isActiveTask(t) && !t.cancelRequested && !looks.has(t.job.id)) follow(t.job.id, t.id, false); };

export function initWayIn() {
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-wi]");
    if (!b) return;
    const { wi, job: jobId, who } = b.dataset;
    if (wi === "find") findWayIn(jobId);
    else if (wi === "stop") { const id = looks.get(jobId)?.taskId; looks.delete(jobId); changed(); if (id) cancelTask(id).catch(() => {}); }
    else {
      const p = suggestionsFor(jobId)?.people.find(x => x.id === who), job = getJob(jobId);
      if (!p || !job) return;
      const url = httpUrl(p.url);
      if (wi === "keep") putPerson(null, { name: p.name, title: p.title, company: job.company, email: p.email, warmth: "stranger", roles: [jobId],
        links: url ? [{ name: "Where Job Hound found them", url }] : [], notes: [p.why, p.seen && `The page says: "${p.seen}"`].filter(Boolean).join("\n") });
      dropSuggestion(jobId, who, wi === "refuse");
    }
  });
  // One started in another window, or before this page was loaded.
  on("task", e => join(e.detail));
  on("session", () => { listTasks().then(l => l.forEach(join), () => {}); });
}
