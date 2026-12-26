// People on the page: the Trail on a role (the ways into its company, as a
// short road from you to the role), the People list, one person, and the form.
// Everything here is typed in or kept by the user and stays in Job Hound's own
// data; no agent is given it. Finding new people is wayin.js.
import { esc, httpUrl, todayISO, fmtDate, setMark } from "./util.js";
import { WARMTH, companyKey, ago, turnOf, turnLine, needsYou, isDue, routesTo, nextStep } from "./people.js";
import { allPeople, getPerson, putPerson, logPerson, unlogPerson, removePerson, removeAllPeople } from "./kv.js";
import { getJob, activeJobs } from "./state.js";
import { findButton, wayInHTML, linkedIn } from "./wayin.js";
import { modal, closeModal, confirmModal } from "./modals.js";

const $ = id => document.getElementById(id);
const LANES = 3;   // routes drawn; the rest are a click away
const SAID = [["out", "I messaged them"], ["in", "They replied"], ["met", "We talked"]];
const DID = { out: "You wrote", in: "They replied", met: "You talked" };
const LINE = { well: "well", met: "met", stranger: "new" };

const logButtons = id => SAID.map(([dir, words]) => `<button type="button" class="btn" data-pa="log" data-dir="${dir}" data-person="${esc(id)}">${words}</button>`).join("");

// ---------- the Trail ----------
// Lines are drawn in a square that is stretched to the space between two
// columns, so they meet the stops however tall the stops are.
const laneY = (i, n) => ((i + 0.5) / n) * 100;
const roads = (lanes, toRole) => `<div class="tr-lines" aria-hidden="true"><svg viewBox="0 0 100 100" preserveAspectRatio="none">${lanes.map((cls, i) => {
  const y = laneY(i, lanes.length), [a, b] = toRole ? [y, 50] : [50, y];
  return `<path class="${cls}" d="M0,${a.toFixed(2)} C50,${a.toFixed(2)} 50,${b.toFixed(2)} 100,${b.toFixed(2)}"/>`;
}).join("")}</svg>${toRole ? lanes.map((cls, i) => (cls.includes("gap") ? `<i style="top:${((laneY(i, lanes.length) + 50) / 2).toFixed(2)}%"></i>` : "")).join("") : ""}</div>`;

function stop({ person: p, kind }, first, today) {
  const t = turnOf(p, today);
  const place = kind === "intro" ? "Could introduce you there" : [p.title, kind === "linked" ? p.company : ""].filter(Boolean).join(", ") || (kind === "linked" ? "Linked to this role" : "Works there");
  return `<li><button type="button" class="tr-stop${first ? " first" : ""}" data-pa="open" data-person="${esc(p.id)}">
    <b>${esc(p.name)}</b><span>${esc(place)}</span><span>${WARMTH[p.warmth]}</span>
    <span class="${needsYou(p, today) ? "tr-turn" : ""}">${esc(isDue(p, today) ? "Your reminder is due" : turnLine(p, today).split(". ")[0].replace(/\.$/, ""))}${t.state === "yours" ? ", your turn" : ""}</span></button></li>`;
}

/** The inside of a role's Trail section. */
export function trailInner(job, people = allPeople(), today = todayISO()) {
  const routes = routesTo(job, people, today), shown = routes.slice(0, LANES), rest = routes.length - shown.length;
  const at = esc(job.id), known = routes.length > 0;
  const lead = known ? nextStep(routes[0], job, today) : `You don't know anyone at ${job.company} yet. Someone who works there, or who knows someone there, is a way in.`;
  // The old free-text box, kept as it is until the user makes it a person.
  const note = String(job.contacts || "").trim();
  const made = note && people.some(p => p.roles.includes(job.id) && p.notes.includes(note));
  return `<h3>Your way in</h3>
    <div class="trail">
      <div class="tr-you">You</div>
      ${roads(known ? shown.map(r => LINE[r.person.warmth]) : ["gap"], false)}
      <ol class="tr-stops">${known ? shown.map((r, i) => stop(r, i === 0, today)).join("") : `<li><button type="button" class="tr-stop empty" data-pa="add" data-job="${at}"><b>Nobody yet</b><span>Add someone</span></button></li>`}</ol>
      ${roads(known ? shown.map(r => (r.kind === "intro" ? "gap" : LINE[r.person.warmth])) : ["gap"], true)}
      <div class="tr-goal"><b>${esc(job.role)}</b><span>${esc(job.company)}</span></div>
    </div>
    <p class="tr-next">${known ? "<b>Next:</b> " : ""}${esc(lead)}</p>
    <div class="tr-acts">${known ? logButtons(routes[0].person.id) : ""}${findButton(job)}
      <button type="button" class="btn ghost" data-pa="add" data-job="${at}">Add someone</button>
      ${rest > 0 ? `<button type="button" class="btn ghost" data-pa="list" data-q="${esc(job.company)}" data-job="${at}">${rest} more</button>` : ""}
      ${companyKey(job.company) ? `<a class="btn ghost" href="${esc(linkedIn(job.company))}" target="_blank" rel="noopener noreferrer">Search LinkedIn for people there ↗</a>` : ""}</div>
    ${wayInHTML(job)}
    ${note ? `<p class="hint">Your earlier contacts note: “${esc(note)}”${made ? "" : ` <button type="button" class="linkbtn" data-pa="add" data-job="${at}" data-note="1">Make this a person</button>`}</p>` : ""}`;
}
export const trailHTML = job => `<div class="section" data-trail="${esc(job.id)}">${trailInner(job)}</div>`;

/** Someone at the company you have at least met (the map's star). */
export function knowsSomeone(job, people = allPeople()) {
  const key = companyKey(job.company);
  return !!key && people.some(p => p.warmth !== "stranger" && companyKey(p.company) === key);
}

// Redraw inside `el`, and give the keyboard focus back to the same control.
function redraw(el, html) {
  const was = document.activeElement, mark = el.contains(was) ? { ...was.dataset } : null;
  el.innerHTML = html;
  if (mark?.pa || mark?.wi) focusOn(el, mark);
}
const same = (a, b) => ["pa", "wi", "who", "person", "dir", "job"].every(k => a[k] === b[k]);
function focusOn(root, mark) { [...root.querySelectorAll("[data-pa], [data-wi]")].find(x => same(x.dataset, mark))?.focus({ preventScroll: true }); }

/** People changed: the Trails on the page and the button's mark. Only those are redrawn, so nothing being typed on a card is lost. */
export function refreshPeople() {
  for (const el of document.querySelectorAll("[data-trail]")) {
    const job = getJob(el.dataset.trail);
    if (job) redraw(el, trailInner(job));
  }
  const n = allPeople().filter(p => needsYou(p)).length, b = $("peoplebtn");
  setMark("peoplebtn", "People", n, " wait");
  if (b) b.title = n ? `${n} ${n === 1 ? "person is" : "people are"} waiting for you` : "People you know, and who to write to next";
}

// ---------- the list ----------
let list = { q: "", show: "all" };
const SHOW = { all: () => true, you: p => needsYou(p), them: p => ["waiting", "quiet", "stop"].includes(turnOf(p).state), none: p => turnOf(p).state === "none" };
function rows() {
  const q = list.q.toLowerCase(), key = companyKey(list.q);
  const hit = p => !q || [p.name, p.title, p.company, p.how, p.notes, ...p.canIntroduce].join(" ").toLowerCase().includes(q)
    || (key && [p.company, ...p.canIntroduce].some(c => companyKey(c) === key));
  const found = allPeople().filter(p => hit(p) && SHOW[list.show](p)).sort((a, b) => needsYou(b) - needsYou(a));
  if (!found.length) return `<p class="empty">${allPeople().length ? "Nobody matches." : "Nobody here yet. Start with three people you would be glad to hear from: old coworkers, classmates, a recruiter who wrote to you."}</p>`;
  return found.map(p => `<button type="button" class="prow" data-pa="open" data-person="${esc(p.id)}">
    <span class="pr-who"><b>${esc(p.name)}</b><span>${esc([p.title, p.company].filter(Boolean).join(", ") || "No company given")}</span></span>
    <span class="pr-warm">${WARMTH[p.warmth]}</span>
    <span class="pr-turn${needsYou(p) ? " tr-turn" : ""}">${esc(isDue(p) ? `Reminder: ${p.next.what || "get in touch"}` : turnLine(p))}</span></button>`).join("");
}
export function openPeople(q = "", show = "all") {
  list = { q, show };
  const opt = (v, words) => `<option value="${v}"${list.show === v ? " selected" : ""}>${words}</option>`;
  modal(`<h2>People</h2>
    <p>Who you know, and whose turn it is. This stays with Job Hound on your computer and the devices you pair. Your AI program is not shown it.</p>
    <div class="ptools"><input class="edit" type="text" id="pSearch" placeholder="Search name, company, notes" aria-label="Search people" value="${esc(q)}">
      <select class="edit" id="pShow" aria-label="Show">${opt("all", "Everyone")}${opt("you", "Waiting for you")}${opt("them", "Waiting for them")}${opt("none", "Not written to yet")}</select>
      <button type="button" class="btn primary" data-pa="add">Add someone</button></div>
    <div id="pRows">${rows()}</div>
    <div class="modalactions"><button type="button" class="btn ghost" data-action="close-modal">Close</button></div>`, { wide: true });
  $("pSearch").addEventListener("input", e => { list.q = e.target.value.trim(); $("pRows").innerHTML = rows(); });
  $("pShow").addEventListener("change", e => { list.show = e.target.value; $("pRows").innerHTML = rows(); });
}

// ---------- one person ----------
let back = null;   // the list to go back to, or null when opened from a role
function openPerson(id, focus = null) {
  const p = getPerson(id);
  if (!p) { back ? openPeople(back.q, back.show) : closeModal(); return; }
  const roles = activeJobs().filter(j => p.roles.includes(j.id) || (companyKey(p.company) && companyKey(j.company) === companyKey(p.company)));
  const facts = [["How you know them", esc(p.how)], ["Could introduce you at", esc(p.canIntroduce.join("; "))], ["Email", esc(p.email)], ["Phone", esc(p.phone)],
    ["Links", p.links.map(l => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.name || l.url)} ↗</a>`).join("<br>")],
    ["Reminder", p.next ? `${esc(fmtDate(p.next.date))}${p.next.what ? `: ${esc(p.next.what)}` : ""} <button type="button" class="linkbtn" data-pa="undate" data-person="${esc(id)}">Done</button>` : ""],
    ["Notes", esc(p.notes).replace(/\n/g, "<br>")],
    ["Roles", roles.map(j => `${esc(j.role)}, ${esc(j.company)}${p.roles.includes(j.id) ? ` <button type="button" class="linkbtn" data-pa="unlink" data-person="${esc(id)}" data-job="${esc(j.id)}" aria-label="Unlink ${esc(j.role)}">Unlink</button>` : ""}`).join("<br>")]
  ].filter(([, v]) => v);
  modal(`<h2>${esc(p.name)}</h2>
    <p>${esc([p.title, p.company].filter(Boolean).join(", "))}${p.title || p.company ? ". " : ""}${WARMTH[p.warmth]}.</p>
    <p class="pturn${needsYou(p) ? " tr-turn" : ""}">${esc(turnLine(p))}</p>
    <div class="ptools"><input class="edit" type="text" id="pWhat" maxlength="500" placeholder="What about? (optional)" aria-label="What about? Optional">
      <input class="edit" type="date" id="pWhen" value="${todayISO()}" max="${todayISO()}" aria-label="When"></div>
    <div class="tr-acts">${logButtons(id)}</div>
    ${p.log.length ? `<ul class="plog">${[...p.log].reverse().map(e => `<li class="${e.dir}"><span><b>${DID[e.dir]}</b> ${esc(ago(e.at))}${e.text ? `: ${esc(e.text)}` : ""}</span>
      <button type="button" class="linkbtn" data-pa="unlog" data-person="${esc(id)}" data-entry="${esc(e.id)}" aria-label="Remove: ${DID[e.dir]} ${esc(ago(e.at))}">Remove</button></li>`).join("")}</ul>` : ""}
    ${facts.length ? `<div class="kv pfacts">${facts.map(([k, v]) => `<span class="k">${k}</span><span class="v">${v}</span>`).join("")}</div>` : ""}
    <div class="modalactions wrap">
      <button type="button" class="btn ghost danger" data-pa="delete" data-person="${esc(id)}">Delete</button>
      <a class="btn ghost" href="${esc(linkedIn(`${p.name} ${p.company}`.trim()))}" target="_blank" rel="noopener noreferrer">Look up on LinkedIn ↗</a>
      <button type="button" class="btn ghost" data-pa="edit" data-person="${esc(id)}">Edit</button>
      ${back ? `<button type="button" class="btn ghost" data-pa="back">Back to people</button>` : ""}
      <button type="button" class="btn primary" data-action="close-modal">Close</button></div>`);
  if (focus) focusOn($("modalbox"), focus);
}

// ---------- add and edit ----------
function personForm({ id = null, job = null, note = "" } = {}) {
  const p = id ? getPerson(id) : null;
  if (id && !p) return;
  let intro = [...(p?.canIntroduce || [])];
  const v = (k, d = "") => esc(p ? p[k] : d);
  const field = (fid, words, html) => `<div><label for="${fid}">${words}</label>${html}</div>`;
  const text = (fid, k, words, more = "", d = "") => field(fid, words, `<input class="edit" type="text" id="${fid}" value="${v(k, d)}" ${more}>`);
  const saved = job ? allPeople().filter(x => !x.roles.includes(job.id)) : [];
  const companies = [...new Set([...activeJobs().map(j => j.company), ...allPeople().map(x => x.company)].filter(c => companyKey(c)))].sort();
  modal(`<h2>${p ? `Edit ${esc(p.name)}` : job ? `Add a way in to ${esc(job.company)}` : "Add someone"}</h2>
    ${saved.length ? `<div class="ptools"><select class="edit" id="pfPick" aria-label="Someone you saved already"><option value="">Someone you saved already…</option>${saved.map(x => `<option value="${esc(x.id)}">${esc(x.name)}${x.company ? `, ${esc(x.company)}` : ""}</option>`).join("")}</select>
      <button type="button" class="btn" id="pfLink">Link to this role</button></div>` : ""}
    <div class="editgrid">
      ${text("pfName", "name", "Name", `maxlength="120" autocomplete="off"`)}
      ${text("pfCompany", "company", "Company they work at", `maxlength="120" list="pfCompanies" autocomplete="off"`, job?.company || "")}
      ${text("pfTitle", "title", "Job title", `maxlength="200"`)}
      ${field("pfWarmth", "How well do you know them?", `<select class="edit" id="pfWarmth">${Object.entries(WARMTH).map(([k, w]) => `<option value="${k}"${(p?.warmth || "met") === k ? " selected" : ""}>${w}</option>`).join("")}</select>`)}
      ${text("pfHow", "how", "How do you know them?", `maxlength="300" placeholder="Worked together, same class…"`)}
      ${field("pfLinkUrl", "Profile or web page", `<input class="edit" type="url" id="pfLinkUrl" value="${esc(p?.links[0]?.url || "")}" placeholder="https://">`)}
      ${text("pfEmail", "email", "Email", `maxlength="200" inputmode="email"`)}
      ${text("pfPhone", "phone", "Phone", `maxlength="60" inputmode="tel"`)}
      ${field("pfDate", "Remind me on", `<input class="edit" type="date" id="pfDate" value="${esc(p?.next?.date || "")}">`)}
      ${field("pfTodo", "Reminder", `<input class="edit" type="text" id="pfTodo" maxlength="200" value="${esc(p?.next?.what || "")}" placeholder="Ask about the new team">`)}
    </div>
    <label class="noteslabel" for="pfIntro">Could they introduce you anywhere?</label>
    <div class="ptools"><input class="edit" type="text" id="pfIntro" maxlength="120" list="pfCompanies" placeholder="A company" autocomplete="off"><button type="button" class="btn" id="pfIntroAdd">Add company</button></div>
    <div class="tags" id="pfIntros"></div>
    <datalist id="pfCompanies">${companies.map(c => `<option value="${esc(c)}"></option>`).join("")}</datalist>
    <label class="noteslabel" for="pfNotes">Notes</label><textarea id="pfNotes" rows="3" maxlength="4000">${p ? v("notes") : esc(note)}</textarea>
    <p class="hint perr" id="pfErr" role="alert"></p>
    <div class="modalactions"><button type="button" class="btn ghost" ${p ? `data-pa="open" data-person="${esc(id)}"` : `data-action="close-modal"`}>Cancel</button>
      <button type="button" class="btn primary" id="pfSave">Save</button></div>`);
  $("pfName").focus();
  const chips = () => { $("pfIntros").innerHTML = intro.map((c, i) => `<button type="button" class="tag" data-intro="${i}" aria-label="Remove ${esc(c)}">${esc(c)} ✕</button>`).join(""); };
  const addIntro = () => {
    const c = $("pfIntro").value.trim();
    if (c && !intro.some(x => companyKey(x) === companyKey(c))) intro.push(c);
    $("pfIntro").value = ""; chips();
  };
  chips();
  $("pfIntroAdd").addEventListener("click", () => { addIntro(); $("pfIntro").focus(); });
  $("pfIntro").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); addIntro(); } });
  $("pfIntros").addEventListener("click", e => { const b = e.target.closest("[data-intro]"); if (b) { intro.splice(+b.dataset.intro, 1); chips(); $("pfIntro").focus(); } });
  const done = pid => { if (job && !p) { closeModal(); toTrail(job.id, pid); } else openPerson(pid); };
  $("pfLink")?.addEventListener("click", () => {
    const x = getPerson($("pfPick").value);
    if (!x) { $("pfPick").focus(); return; }
    putPerson(x.id, { roles: [...x.roles, job.id] });
    done(x.id);
  });
  const fail = (fid, words) => { $("pfErr").textContent = words; $(fid).focus(); };
  $("pfSave").addEventListener("click", () => {
    addIntro();   // a company typed but not added yet still counts
    const val = fid => $(fid).value.trim(), name = val("pfName"), url = val("pfLinkUrl"), date = val("pfDate"), what = val("pfTodo");
    if (!name) return fail("pfName", "Give them a name.");
    const link = url && httpUrl(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
    if (url && !link) return fail("pfLinkUrl", "That web address can't be used. It should start with https://");
    if (what && !date) return fail("pfDate", "Pick a day for the reminder.");
    const patch = { name, company: val("pfCompany"), title: val("pfTitle"), warmth: $("pfWarmth").value, how: val("pfHow"), email: val("pfEmail"), phone: val("pfPhone"),
      links: [...(link ? [{ name: p?.links[0]?.url === link ? p.links[0].name : "", url: link }] : []), ...(p?.links.slice(1) || [])],
      next: date ? { date, what } : null, canIntroduce: intro, notes: $("pfNotes").value.trim() };
    const kept = putPerson(id, p ? patch : { ...patch, roles: job ? [job.id] : [] });
    if (!kept) return fail("pfName", "This person was deleted on another device, so the change could not be saved.");
    done(kept.id);
  });
}

// After adding from a role: the keyboard is back on that role's Trail.
function toTrail(jobId, person) {
  const el = [...document.querySelectorAll("[data-trail]")].find(x => x.dataset.trail === jobId);
  if (el) (el.querySelector(`[data-pa=open][data-person="${CSS.escape(person)}"]`) || el.querySelector("[data-pa=add]"))?.focus({ preventScroll: true });
}

export function deleteAllPeople() {
  const n = allPeople().length;
  confirmModal("Delete all people?", `This removes ${n === 1 ? "the 1 person" : `all ${n} people`} you saved, with your notes and logs about them, on your computer and on any device you've paired. It can't be undone. Export your data first if you might want them back.`, "Delete all people")
    .then(ok => { if (ok) removeAllPeople(); });
}

export function initPeople() {
  $("peoplebtn")?.addEventListener("click", () => openPeople());
  document.addEventListener("click", e => {
    const b = e.target.closest?.("[data-pa]");
    if (!b) return;
    const { pa, person: id, job: jobId } = b.dataset, inDialog = !!b.closest("#modalbox"), job = jobId ? getJob(jobId) : null;
    if (pa === "open") { if (!inDialog) back = null; else if ($("pRows")) back = { ...list }; openPerson(id); }
    else if (pa === "back") openPeople(back?.q, back?.show);
    else if (pa === "list") openPeople(b.dataset.q);
    else if (pa === "add") { back = inDialog ? { ...list } : null; personForm({ job, note: b.dataset.note && job ? job.contacts : "" }); }
    else if (pa === "edit") personForm({ id });
    else if (pa === "log") {
      const day = inDialog ? $("pWhen").value : "", old = day && day < todayISO();
      logPerson(id, { dir: b.dataset.dir, text: inDialog ? $("pWhat").value.trim() : "", ...(old ? { at: new Date(`${day}T12:00:00`).toISOString() } : {}) });
      if (inDialog) openPerson(id, { ...b.dataset });
    }
    else if (pa === "unlog") { unlogPerson(id, b.dataset.entry); openPerson(id); }
    else if (pa === "undate") { putPerson(id, { next: null }); openPerson(id); }
    else if (pa === "unlink") { putPerson(id, { roles: getPerson(id)?.roles.filter(r => r !== jobId) || [] }); openPerson(id); }
    else if (pa === "delete") confirmModal(`Delete ${getPerson(id)?.name || "this person"}?`, "Your notes and log about them go too, on every device. It can't be undone.", "Delete")
      .then(ok => { if (!ok) return openPerson(id); removePerson(id); if (back) openPeople(back.q, back.show); });
  });
  refreshPeople();
}
