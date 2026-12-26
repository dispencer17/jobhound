import { state, ui, liveJobs, activeJobs, deprecatedJobs, listPresets, matchingPreset, saveUI } from "./state.js";
import { renderReview, FEEDBACK_LABEL } from "./review.js";
import { kitHTML, appChip } from "./applyui.js";
import { allScores, matchPct, scoreColor, scoreOf, weightOf } from "./scoring.js";
import { gloss, STATUSES, GROUPS, PRESETS } from "./glossary.js";
import { activeFactors, factorOf, housing } from "./setup-store.js";
import { versionLine, footLine } from "./version.js";
import { esc, todayISO, fmtDate } from "./util.js";
import { NEVER_EDITED_ISO } from "./seed.js";
import { renderMap, leaveMap } from "./map.js";
import { refreshSignals, waitingSignals, signalCard } from "./signals.js";
import { trailHTML, knowsSomeone, refreshPeople } from "./peopleui.js";

const $ = id => document.getElementById(id);

// Everything that lists factors is built from the setup's active factors
// (setup-store.js), in the groups glossary.js shows them in. A group with
// none on is left out.
function factorGroups() {
  const fs = activeFactors();
  return GROUPS.map(g => ({ ...g, factors: fs.filter(f => f.group === g.key) })).filter(g => g.factors.length);
}

// A role with nothing scored has no match yet (null). It shows as a dash in
// a neutral colour, never as a red 0, and sorts after every scored role.
const NOT_SCORED = "Not scored yet";
const NOT_SCORED_TIP = "Not scored yet: none of the factors you weigh has a score for this role. Your agent's research fills them in, or score it yourself with Edit.";
const UNWEIGHTED = "Nothing weighted";
const UNWEIGHTED_TIP = "Every factor this role has a score for is weighted 0, so nothing counts in its match. Give some of them weight in Priorities.";
// Why a role has no match: no score on any factor that is on, or scores whose
// factors all weigh 0 (after Clear, say). The second is not "not scored yet".
const blankWhy = j => (activeFactors().some(f => scoreOf(j, f.key) != null)
  ? { label: UNWEIGHTED, tip: UNWEIGHTED_TIP } : { label: NOT_SCORED, tip: NOT_SCORED_TIP });
const byMatch = (a, b) => {
  const ma = matchPct(a, state.weights), mb = matchPct(b, state.weights);
  if (ma == null || mb == null) return (ma == null) - (mb == null);
  return mb - ma;
};

// ---------- KPIs ----------
function nextDeadline() {
  const today = todayISO();
  const upcoming = activeJobs()
    .filter(j => j.deadline && j.deadline >= today && !["Rejected", "Declined"].includes(j.status))
    .sort((a, b) => a.deadline.localeCompare(b.deadline));
  return upcoming[0] || null;
}

/** One line replaces the tiles: only what changes what you do next. */
export function renderKPIs() { renderCountbar(); }

// ---------- weights panel ----------
const BUILTIN_PRESETS = [
  { key: "balanced", label: "Balanced" },
  { key: "location", label: "Location-first" },
  { key: "career", label: "Career-first" },
  { key: "comp", label: "Comp-first" }
];

// Built-in presets, then the user's saved ones (each with a ✕ to remove it),
// then Save as… / Clear. Whichever preset the sliders currently equal is
// highlighted, so "did I already save this?" is answered at a glance.
export function renderPresets() {
  const row = $("presetrow");
  if (!row) return;
  const active = matchingPreset(PRESETS);
  const isOn = (kind, id) => active && active.kind === kind && active.id === id;
  const builtins = BUILTIN_PRESETS.map(p =>
    `<button class="btn sm${isOn("builtin", p.key) ? " on" : ""}" data-preset="${p.key}" aria-pressed="${isOn("builtin", p.key)}">${esc(p.label)}</button>`).join("");
  const custom = listPresets().map(p =>
    `<span class="upreset${isOn("custom", p.id) ? " on" : ""}" data-preset-id="${esc(p.id)}">
      <button class="btn sm apply" data-action="preset-apply" title="Apply “${esc(p.name)}”" aria-pressed="${isOn("custom", p.id)}">${esc(p.name)}</button><button class="del" data-action="preset-del" title="Delete preset “${esc(p.name)}”" aria-label="Delete preset ${esc(p.name)}">✕</button>
    </span>`).join("");
  row.innerHTML = `<h2>Priorities</h2>${builtins}${custom}
     <button class="btn sm ghost" data-action="preset-save">Save as preset</button>
     <button class="btn sm ghost" data-preset="zero">Set all to 0</button>`;
}

// One slider per active factor. A weight never chosen shows the equal weight
// every factor has until the user chooses (scoring.js DEFAULT_WEIGHT).
export function renderWeights() {
  renderPresets();
  $("wgrid").innerHTML = factorGroups().map(g => `<div class="wcol"><h3>${esc(g.label)}</h3>${g.factors.map(f => {
    const w = weightOf(state.weights, f.key);
    return `<div class="wrow">
      <span><span class="tip" tabindex="0" data-tip="${esc(f.tip)}">${esc(f.label)}</span></span>
      <input type="range" min="0" max="10" value="${w}" data-k="${esc(f.key)}" aria-label="${esc(f.label)} weight">
      <span class="wval" id="wv-${esc(f.key)}">${w}</span></div>`;
  }).join("")}</div>`).join("");
}

// ---------- cards ----------
// Per-factor row: name (tooltip = job-specific reasoning if present, else what
// the factor measures), optional source link, the bar, an inline edit input
// (shown in Edit-scores mode) and the score. A factor with no score has no
// row, except in Edit scores, where its empty box gives the role a first score.
const LOW = 4; // numbers this low turn amber; the bars carry the full color scale
function metricRow(j, f, v) {
  if (v == null && !ui.editScores) return "";
  const k = f.key;
  const w = j.why && Object.hasOwn(j.why, k) ? j.why[k] : null;
  const tip = w && w.note ? w.note : f.tip;
  const src = w && w.src ? ` <a href="${esc(w.src)}" target="_blank" rel="noopener" data-stop="1" aria-label="Source for ${esc(f.label)}">↗</a>` : "";
  return `<div class="score${v != null && v <= LOW ? " low" : ""}">
    <span><span class="tip" tabindex="0" data-tip="${esc(tip)}">${esc(f.label)}</span>${src}</span>
    <span class="bar">${v == null ? "" : `<span style="width:${v * 10}%;background:${scoreColor(v)}"></span>`}</span>
    <input class="scorein" type="number" min="1" max="10" step="1" value="${v == null ? "" : v}" data-action="scoreedit" data-k="${esc(k)}" data-stop="1" aria-label="${esc(f.label)} score">
    <b>${v == null ? "—" : v}</b></div>`;
}

// Radar chart of one factor group: the role's shape at a glance. Off until asked
// for ("Show charts" beside Scores), then remembered on this device.
function radarSVG(j, factors, label) {
  const s = allScores(j);
  const keys = factors.map(f => f.key);
  if (keys.filter(k => s[k] != null).length < 3) return "";
  const n = keys.length, c = 100, R = 62;
  const pt = (i, r) => {
    const a = -Math.PI / 2 + i * 2 * Math.PI / n;
    return [c + r * Math.cos(a), c + r * Math.sin(a)].map(x => x.toFixed(1));
  };
  const ring = r => keys.map((_, i) => pt(i, r(i)).join(",")).join(" ");
  const grid = [0.25, 0.5, 0.75, 1].map(f => `<polygon points="${ring(() => R * f)}"/>`).join("");
  const axes = keys.map((_, i) => { const [x, y] = pt(i, R); return `<line x1="${c}" y1="${c}" x2="${x}" y2="${y}"/>`; }).join("");
  const labels = factors.map((f, i) => {
    const [x, y] = pt(i, R + 11).map(Number);
    const anchor = Math.abs(x - c) < 8 ? "middle" : x < c ? "end" : "start";
    return `<text x="${x}" y="${y + 3}" text-anchor="${anchor}">${esc(f.label.split(" ")[0])}</text>`;
  }).join("");
  return `<svg class="radar" viewBox="0 0 200 200" role="img" aria-label="${esc(label)} chart. The same scores are listed below.">
    <g class="rgrid">${grid}${axes}</g><polygon class="rarea" points="${ring(i => R * (s[keys[i]] || 0) / 10)}"/>${labels}</svg>`;
}

function deadlineFact(j) {
  if (!j.deadline || ["Rejected", "Declined"].includes(j.status)) return "";
  const today = todayISO();
  if (j.deadline < today) return `<span class="fact warn">deadline passed</span>`;
  const days = Math.round((new Date(j.deadline + "T12:00") - new Date(today + "T12:00")) / 864e5);
  return days <= 7 ? `<span class="fact warn">due ${days === 0 ? "today" : days === 1 ? "tomorrow" : "in " + days + " days"}</span>` : "";
}

// "NEW" if the agent added this within the last 8 days.
function isNew(j) {
  if (j.source !== "agent" || !j.foundDate) return false;
  const days = Math.round((new Date(todayISO() + "T12:00") - new Date(j.foundDate + "T12:00")) / 864e5);
  return days >= 0 && days <= 8;
}

// Rows get the figure only. Salary strings carry trailing prose —
// "(est. - not stated on req; Glassdoor's ... adjusted down for locality)"
// runs to 170 chars — which, with white-space:nowrap, would push
// the match score off the row. The full string stays in the open role.
const MONEY = "~?\\$\\s*[\\d,]+(?:\\.\\d+)?\\s*[KkMm]?";
const RANGE_RE = new RegExp(`(${MONEY})\\s*(?:[-–—]|to)\\s*(~?\\$?\\s*[\\d,]+(?:\\.\\d+)?\\s*[KkMm]?)`);
const ONE_RE = new RegExp(MONEY);
export function salaryShort(s) {
  const str = String(s || "").trim();
  if (!str || str === "TBD") return "TBD";
  const tidy = x => x.replace(/\s+/g, "").replace(/USD/i, "");
  const m = str.match(RANGE_RE);
  if (m) {
    let hi = tidy(m[2]);
    if (!hi.startsWith("$") && !hi.startsWith("~$")) hi = "$" + hi.replace(/^~/, "");
    return `${tidy(m[1])}–${hi}`;
  }
  const one = str.match(ONE_RE);
  if (one) return tidy(one[0]);
  return str.length > 24 ? str.slice(0, 23) + "…" : str;
}

// Field corrections the agent (or an audit) has made to this job. Showing the
// trail is the point: a number you can watch being fixed is one you can trust.
function salaryHistoryHTML(j) {
  if (!j.dataHistory || !j.dataHistory.length) return "";
  const rows = j.dataHistory.slice(-5).reverse().map(h => `<li>
    <b>${esc(fmtDate(h.date) || h.date)}</b> — <code>${esc(h.field)}</code> corrected${
      h.from ? ` from <span class="was">${esc(h.from)}</span>` : ""}${
      h.to ? ` to <span class="now">${esc(h.to)}</span>` : ""}${
      h.reason ? `<div class="why">${esc(h.reason)}</div>` : ""}</li>`).join("");
  return `<details class="corrections"><summary>Correction history (${j.dataHistory.length})</summary>
    <ul>${rows}</ul></details>`;
}

// Where did this salary come from? Every job must say.
// "posted" is only ever shown when salaryQuote holds the verbatim range —
// state.js downgrades an unquoted "posted" to "estimate" on load.
// A posted range is the normal case and gets no mark; the exceptions say so.
function salaryBasis(j) {
  if (j.salarySource === "posted") return `Posted range${j.verifiedAt ? ", checked " + fmtDate(j.verifiedAt) : ""}`;
  if (j.salarySource === "estimate") return "Estimate. The posting gives no range.";
  return "Unknown. Recorded before sources were tracked.";
}
const salaryMark = j => j.salarySource === "posted" || j.salary === "TBD" ? "" : j.salarySource === "estimate" ? " <small>est.</small>" : " <small>unverified</small>";

// Gate failures the agent recorded against this job (e.g. a link it couldn't reach).
const FLAG_TEXT = {
  "unverified-link": "The agent could not load this posting (bot check, login wall, or timeout). It was left active rather than wrongly closed — worth a manual click.",
  "gate-G": "The agent could not source a real figure for one or more location details, so it left the field blank rather than filling it with a guess. Cost of living, rent and buy figures for this metro are unconfirmed."
};
const FLAG_LABEL = { "unverified-link": "posting not checked", "gate-G": "location figures missing" };
function flagFacts(j) {
  return (j.flags || []).map(f => `<span class="fact warn">${esc(FLAG_LABEL[f] || f)}</span>`).join("");
}
function flagNotes(j) {
  return (j.flags || []).map(f => `<p class="hint warn">${esc(FLAG_TEXT[f] || f)}</p>`).join("");
}

// Citations the agent attached (public sources for the scored entry).
function agentSourcesHTML(j) {
  const links = [...j.sources, ...j.net].map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)} ↗</a>`).join("");
  return links ? `<div class="section"><h3>Sources and people</h3><div class="links">${links}</div></div>` : "";
}

// What the user told the agent when this role went through "Needs your input".
function feedbackNoteHTML(j) {
  const f = j.review?.feedback;
  if (!f || (!f.tags.length && !f.note)) return "";
  const bits = [...f.tags.map(t => FEEDBACK_LABEL[t] || t), f.note].filter(Boolean);
  const when = j.review?.decision ? ` when you ${j.review.decision === "accepted" ? "kept" : "dismissed"} it` : "";
  return `<div class="cardfb">You told the agent${when}: ${esc(bits.join(" · "))}</div>`;
}

function historyHTML(j) {
  if (!j.history.length) return "";
  return `<div class="hist">${j.history.map(h =>
    `<span><b>${esc(h.status)}</b> ${esc(fmtDate(h.date))}</span>`).join("")}</div>`;
}

// The role's location text, for the factors scored per city that are on:
// the housing figures for the bedrooms and tenure in the setup when
// affordability is on, then one line per other city factor (a factor the
// user scores themselves only when it has text). None on: no section.
const kv = rows => `<div class="kv">${rows.filter(x => x[1]).map(([k, v]) => `<span class="k">${k}</span><span>${v}</span>`).join("")}</div>`;
function locationDetailHTML(j) {
  const metro = activeFactors().filter(f => f.scope === "metro");
  if (!metro.length) return "";
  const L = j.loc_ || {}, h = housing();
  const text = k => (Object.hasOwn(L, k) && typeof L[k] === "string" ? L[k] : "");
  const rows = [];
  for (const f of metro) {
    if (f.key === "affordability") {
      if (h.tenure !== "buy") rows.push([`Rent (${h.bedrooms}BR)`, esc(text("rent")) || "—"]);
      if (h.tenure !== "rent") rows.push([`Buy (${h.bedrooms}BR)`, esc(text("buy")) || "—"]);
      rows.push(["Cost of living", gloss(text("col")) || "—"]);
    } else if (f.kind !== "manual" || text(f.key)) {
      rows.push([esc(f.label), gloss(text(f.key)) || "—"]);
    }
  }
  return `<div class="section"><h3>${esc(j.loc)}</h3>${kv(rows)}</div>`;
}

export function cardBody(j) {
  const unscored = matchPct(j, state.weights) == null ? blankWhy(j).tip : "";
  const tech = j.tech.map(t => `<span class="tag${(ui.tags || []).includes(t) ? " active" : ""}" data-action="tagfilter" data-tag="${esc(t)}" data-stop="1" role="button" tabindex="0" title="Show roles that ask for this">${gloss(t)}</span>`).join("");
  return `
    ${j.fit ? `<p class="fit">${gloss(j.fit)}</p>` : "<span></span>"}
    <div class="side">
      ${kitHTML(j)}
      <div class="section"><h3>Tracking</h3><div class="stack">
        ${historyHTML(j)}${feedbackNoteHTML(j)}
        <div class="editgrid">
          <div class="stat-mobile"><label>Status</label>${statusSelect(j, "edit")}</div>
          <div><label id="prio-${esc(j.id)}">Priority</label>
            <div class="stars" role="slider" tabindex="0" aria-labelledby="prio-${esc(j.id)}" aria-valuemin="0" aria-valuemax="5" aria-valuenow="${j.priority}" data-action="stars">${[1, 2, 3, 4, 5].map(n => `<span class="${n <= j.priority ? "on" : ""}" data-action="star" data-n="${n}">★</span>`).join("")}</div></div>
          <div><label>Notes</label><textarea rows="3" data-action="field" data-field="notes">${esc(j.notes)}</textarea></div>
          <div><label>Deadline</label><input class="edit" type="date" value="${esc(j.deadline)}" data-action="field" data-field="deadline"></div>
          ${j.deadline || j.deadlineNote ? `<div><label>Deadline note</label><input class="edit" type="text" value="${esc(j.deadlineNote)}" data-action="field" data-field="deadlineNote"></div>` : ""}
          <div><label>Posting link</label><input class="edit" type="url" value="${esc(j.link)}" data-action="field" data-field="link"></div>
        </div>
        <div class="quiet">
          <button class="btn tiny ghost" data-action="flagfield">Report an error</button>
          <button class="btn tiny ghost" data-action="deprecate">Archive</button>
          <button class="btn tiny ghost danger" data-action="delete">Delete</button>
        </div></div></div>
    </div>
    <div class="main">
      <div class="section"><div class="sechead"><h3>Scores</h3><span class="secacts"><button class="linkbtn" data-action="radars" aria-pressed="${!!ui.radars}">${ui.radars ? "Hide charts" : "Show charts"}</button><button class="linkbtn" data-action="editscores">${ui.editScores ? "Done" : "Edit"}</button></span></div>
        ${unscored ? `<p class="hint">${esc(unscored)}</p>` : ""}
        <div class="scores">${factorGroups().map(g => {
          const rows = g.factors.map(f => metricRow(j, f, scoreOf(j, f.key))).join("");
          return rows && `<div><h4>${esc(g.label)}</h4>${ui.radars ? radarSVG(j, g.factors, g.label) : ""}${rows}</div>`;
        }).join("")}</div></div>
      ${trailHTML(j)}
      <div class="pair">
        <div class="section"><h3>Pay</h3>
          ${kv([["Salary", esc(j.salary)], ["Basis", esc(salaryBasis(j))],
            ["Reasoning", j.why?.comp?.note ? gloss(j.why.comp.note) : ""], ["Level", gloss(j.level)], ["Equity and bonus", gloss(j.equity)]])}
          ${flagNotes(j)}${j.verifiedAt ? "" : `<p class="hint warn">The agent has never checked this posting.</p>`}${salaryHistoryHTML(j)}</div>
        ${locationDetailHTML(j)}
      </div>
      ${tech ? `<div class="section"><h3>Skills to prepare</h3><div class="tags">${tech}</div></div>` : ""}
      ${agentSourcesHTML(j)}
      <p class="hint">${j.source === "agent" ? "Found by your agent" : "Added by you"} ${esc(fmtDate(j.addedDate))}${j.verifiedAt ? `. Last checked ${esc(fmtDate(j.verifiedAt))}` : ""}.</p>
    </div>`;
}

function statusSelect(j, cls = "status") {
  return `<select class="${cls}${j.status === "Not applied" ? " idle" : ""}" data-action="status" aria-label="Status of ${esc(j.role)}">${STATUSES.map(x => `<option ${x === j.status ? "selected" : ""}>${esc(x)}</option>`).join("")}</select>`;
}

// The match of a row: the score, or a dash that says why there is none yet.
function matchCell(j) {
  const m = matchPct(j, state.weights);
  if (m != null) return `<div class="match">${m}</div>`;
  const why = blankWhy(j);
  return `<div class="match unscored" title="${esc(`${why.label}. ${why.tip}`)}"><span aria-hidden="true">—</span><span class="sr">${esc(why.label)}</span></div>`;
}

// One row design for every width: columns on a desktop, two lines on a phone.
// The role title is a real button stretched over the row, so the whole row
// opens it and the select and checkbox stay separate controls above it.
function card(j) {
  const open = !!ui.open[j.id];
  return `<div class="card${open ? " open" : ""}" data-id="${esc(j.id)}">
    <div class="chead">
      <label class="cmp up"><input type="checkbox" data-action="compare" ${ui.compare.includes(j.id) ? "checked" : ""} aria-label="Compare ${esc(j.role)}"></label>
      <div class="rolecell"><button class="rolebtn" data-action="toggle" aria-expanded="${open}">${esc(j.role)}</button>
        <div class="co">${esc(j.company)}<span class="loc-inline"> · ${esc(j.loc)}</span>${j.itar ? `<span class="fact">ITAR</span>` : ""}${isNew(j) ? `<span class="fact new">New</span>` : ""}${deadlineFact(j)}${flagFacts(j)}${appChip(j)}</div></div>
      <div class="where">${esc(j.loc)}</div>
      <div class="salary" title="${esc(j.salary)}">${esc(salaryShort(j.salary))}${salaryMark(j)}${j.status === "Not applied" ? "" : `<span class="fact stat-mobile">${esc(j.status)}</span>`}</div>
      <div class="statcell up">${statusSelect(j)}</div>
      ${matchCell(j)}
      <span class="chev" aria-hidden="true"></span>
    </div>
    <div class="cbody">${open ? cardBody(j) : ""}</div>
  </div>`;
}
/** Fill or empty one row's body without redrawing the list. */
export function renderBody(id) {
  const j = liveJobs().find(x => x.id === id), el = document.querySelector(`.card[data-id="${CSS.escape(id)}"] .cbody`);
  if (j && el) el.innerHTML = ui.open[id] ? cardBody(j) : "";
}

const COLS = [["role", "Role", ""], ["location", "Location", "where"], ["salary", "Salary", ""], ["status", "Status", ""], ["match", "Match", "r"]];
function listHead() {
  const cur = $("sort").value, asc = ui.sortDir === "asc";
  return `<div class="lhead"><span></span>${COLS.map(([k, l, c]) =>
    `<button data-sort="${k}" class="${c}" aria-pressed="${k === cur}">${l}${k === cur ? (asc ? " ↑" : " ↓") : ""}</button>`).join("")}<span></span></div>`;
}

// The sorts that are not a factor. A factor's own sort (any active factor's
// key) is its score; a role without one, like a role not scored yet under
// "Best match", sorts after the rest whichever way the list runs.
const SORTS = {
  match: j => matchPct(j, state.weights),
  deadline: j => j.deadline ? -new Date(j.deadline + "T12:00").getTime() : -Infinity,
  added: j => j.addedDate || "",
  company: j => j.company,
  role: j => j.role,
  location: j => j.loc,
  status: j => STATUSES.indexOf(j.status),
  salary: j => salaryNum(j.salary)
};

// Pull a sortable number out of a free-text salary string (e.g. "~$125–165K").
function salaryNum(s) {
  if (!s) return 0;
  const str = String(s).replace(/,/g, "");
  const m = str.match(/\$\s*([\d.]+)/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!isFinite(n)) return 0;
  if (/[kK]/.test(str) && n < 10000) n *= 1000;
  else if (/[mM]/.test(str) && n < 1000) n *= 1000000;
  return n;
}

function filteredSorted() {
  const q = ($("search").value || "").toLowerCase();
  const fs = $("fStatus").value;
  const sort = $("sort").value;
  const tags = ui.tags || [];
  const dir = ui.sortDir === "asc" ? 1 : -1;
  const jobs = activeJobs();

  const list = jobs.filter(j => {
    if (fs && j.status !== fs) return false;
    if (tags.length && !tags.some(t => j.tech.includes(t))) return false;
    if (q) {
      const hay = (j.role + " " + j.company + " " + j.loc + " " + j.tech.join(" ") + " " + j.notes + " " + j.fit).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const keyOf = SORTS[sort] || (factorOf(sort) ? j => scoreOf(j, sort) : SORTS.match);
  list.sort((a, b) => {
    const va = keyOf(a), vb = keyOf(b);
    if (va == null || vb == null) return (va == null) - (vb == null);
    return typeof va === "string" ? dir * va.localeCompare(vb) : dir * (va - vb);
  });

  return { list, total: jobs.length };
}

function renderCountbar() {
  const el = $("countText");
  if (!el) return;
  const { list, total } = filteredSorted();
  const tags = ui.tags || [];
  const nd = nextDeadline();
  const inPlay = activeJobs().filter(j => ["Applied", "Phone screen", "Interview", "Offer"].includes(j.status)).length;
  const bits = [`<b>${list.length === total ? total : `${list.length} of ${total}`}</b> roles`];
  if (inPlay) bits.push(`<b>${inPlay}</b> applied or interviewing`);
  if (nd) bits.push(`next deadline <b>${esc(fmtDate(nd.deadline))}</b>, ${esc(nd.company)}`);
  el.innerHTML = bits.join(" · ") + tags.map(t => ` <button class="tagchip" data-action="untag" data-tag="${esc(t)}" aria-label="Stop filtering by ${esc(t)}">${esc(t)} ✕</button>`).join("");
}

/** Ids of the roles the current search + filters show (engagement logging). */
export function shownIds() { return filteredSorted().list.map(j => j.id); }

// ---------- the sort menu ----------
// The fixed sorts, then one per active factor. Rebuilt when the factors
// change (or the menu is new); a sort whose factor was switched off falls
// back to Best match.
const SORT_FIXED = [["match", "Best match"], ["deadline", "Deadline"], ["added", "Date added"], ["salary", "Salary"],
  ["status", "Status"], ["company", "Company"], ["role", "Role"], ["location", "Location"]];
let sortBuiltFor = { el: null, factors: null, value: "" };
export function renderSortOptions() {
  const el = $("sort");
  if (!el) return;
  const fs = activeFactors();
  if (sortBuiltFor.el === el && sortBuiltFor.factors === fs && sortBuiltFor.value === el.value) return;
  const opts = [...SORT_FIXED, ...fs.map(f => [f.key, f.label])];
  const cur = opts.some(([v]) => v === el.value) ? el.value : "match";
  el.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`).join("");
  el.value = cur;
  sortBuiltFor = { el, factors: fs, value: cur };
}

function drawMap(list) {
  const open = list.find(j => j.id === ui.mapRole)?.id || "";
  renderMap($("mapWrap"), { list, pick: ui.mapPick || "", open, score: j => matchPct(j, state.weights), known: j => knowsSomeone(j), today: todayISO(), signals: waitingSignals(), signalHTML: signalCard,
    view: ui.mapView, onView: v => { ui.mapView = v; saveUI(); },
    // Which careers someone looks at stays in this browser: ui is never sent anywhere.
    career: ui.mapCareer, onCareer: c => { ui.mapCareer = c; ui.mapPick = ""; saveUI(); drawMap(filteredSorted().list); } });
}
/** People changed (here or on another device): the Trails, the button and the map's stars. */
export function showPeople() {
  refreshPeople();
  if (ui.view === "map" && $("mapWrap")) drawMap(filteredSorted().list);
}
/** Growing companies changed: their window, the button's mark and the map. */
export function showSignals() {
  refreshSignals();
  if (ui.view === "map" && $("mapWrap")) drawMap(filteredSorted().list);
}
export function renderCards() {
  const { list, total } = filteredSorted();
  const el = $("cards"), mapEl = $("mapWrap"), onMap = ui.view === "map" && !!mapEl;
  // The map, and under it the row of the one role picked on it.
  const role = onMap ? list.find(j => j.id === ui.mapRole) : null;
  el.classList.toggle("editing", !!ui.editScores);
  if (mapEl) mapEl.hidden = !onMap;
  if (onMap) drawMap(list); else leaveMap();
  el.hidden = onMap ? !role : !total;
  el.innerHTML = onMap ? (role ? card(role) : "")
    : listHead() + (list.map(card).join("") || `<div class="empty">No roles match. <button class="linkbtn" data-action="clearfilters">Clear search and filters</button></div>`);
  renderCountbar();
  renderCompareBar();
}

// ---------- deprecated section ----------
export function renderDeprecated() {
  const wrap = $("deprecatedwrap");
  if (!wrap) return;
  const dep = deprecatedJobs().sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  if (!dep.length) { wrap.innerHTML = ""; return; }
  const open = !!ui.depOpen;
  const rows = dep.map(j => `
    <div class="deprow" data-id="${esc(j.id)}">
      <div class="depmeta">
        <div class="deprole">${j.link ? `<a href="${esc(j.link)}" target="_blank" rel="noopener">${esc(j.role)} ↗</a>` : esc(j.role)}</div>
        <div class="depco">${esc(j.company)} · ${esc(j.deprecatedReason || "no longer available")}${j.lastVerified ? ` · last checked ${esc(fmtDate(j.lastVerified))}` : ""}</div>
      </div>
      <div class="depactions">
        <button class="btn tiny ghost" data-action="clear-one">Delete</button>
        <button class="btn tiny" data-action="restore">Restore</button>
      </div>
    </div>`).join("");
  wrap.innerHTML = `
    <div class="lane ${open ? "open" : ""}">
      <div class="lanehead dephead" data-action="dep-toggle" role="button" tabindex="0" aria-expanded="${open}">
        <span class="chev" aria-hidden="true"></span><h2>Archived <span class="lanecount">${dep.length}</span></h2></div>
      <div class="lanebody">${rows}
        <div class="deprow"><span class="spacer"></span><button class="btn tiny ghost danger" data-action="clear-all">Delete all archived</button></div></div>
    </div>`;
}

export function refreshFilters() {
  const fs = $("fStatus"); const cur2 = fs.value;
  fs.innerHTML = '<option value="">All statuses</option>' + STATUSES.map(s => `<option ${s === cur2 ? "selected" : ""}>${esc(s)}</option>`).join("");
}

// ---------- compare ----------
export function renderCompareBar() {
  const bar = $("comparebar");
  ui.compare = ui.compare.filter(id => liveJobs().some(j => j.id === id));
  const n = ui.compare.length;
  bar.classList.toggle("show", n >= 2);
  if (n >= 2) $("comparecount").textContent = n;
}

export function compareHTML() {
  const jobs = ui.compare.map(id => liveJobs().find(j => j.id === id)).filter(Boolean);
  const head = `<tr><th></th>${jobs.map(j =>
    `<th><div class="cth">${esc(j.role)}</div><div class="cts">${esc(j.company)} · ${esc(j.loc)}</div></th>`).join("")}</tr>`;
  const num = (label, tipText, vals) => `<tr><td class="rl"><span class="tip" tabindex="0" data-tip="${esc(tipText)}">${esc(label)}</span></td>${vals.map(v =>
    v == null ? "<td>—</td>" : `<td${v <= LOW ? ' class="low"' : ""}>${v}</td>`).join("")}</tr>`;
  const txt = (label, vals) => `<tr><td class="rl">${esc(label)}</td>${vals.map(v => `<td class="tv">${esc(v || "—")}</td>`).join("")}</tr>`;

  let rows = `<tr><td class="rl">Match</td>${jobs.map(j => {
    const m = matchPct(j, state.weights);
    if (m == null) return "<td>—</td>";
    return `<td><b>${m}</b></td>`;
  }).join("")}</tr>`;
  const fs = activeFactors();
  fs.forEach(f => { rows += num(f.label, f.tip, jobs.map(j => scoreOf(j, f.key))); });
  rows += txt("Salary", jobs.map(j => j.salary));
  // The location text for the city factors that are on: housing as the setup
  // asks for it, then each other city factor's line.
  const loc = (j, k) => (Object.hasOwn(j.loc_ || {}, k) && typeof j.loc_[k] === "string" ? j.loc_[k] : "");
  const h = housing();
  for (const f of fs.filter(x => x.scope === "metro")) {
    if (f.key === "affordability") {
      if (h.tenure !== "buy") rows += txt(`Rent (${h.bedrooms}BR)`, jobs.map(j => loc(j, "rent")));
      if (h.tenure !== "rent") rows += txt(`Buy (${h.bedrooms}BR)`, jobs.map(j => loc(j, "buy")));
      rows += txt("Cost of living", jobs.map(j => loc(j, "col")));
    } else if (f.kind !== "manual" || jobs.some(j => loc(j, f.key))) {
      rows += txt(f.label, jobs.map(j => loc(j, f.key)));
    }
  }
  rows += txt("Status", jobs.map(j => j.status));
  return `<h2>Compare roles</h2>
    <div class="ctablewrap"><table class="ctable">${head}${rows}</table></div>
    <div class="modalactions">
      <button class="btn ghost" data-action="clear-compare">Clear selection</button>
      <button class="btn primary" data-action="close-modal">Close</button>
    </div>`;
}

// ---------- footer ----------
// It shows the product version Job Hound reports (the one the server and the
// installer carry), then this web app's build. Until Job Hound answers, it is the version this build shipped with.
let serverVersion = "";
export function renderVersion(v) {
  if (typeof v === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(v)) serverVersion = v;
  const el = $("verline");
  if (el) el.textContent = versionLine(serverVersion || undefined);
}

export function renderFooter() {
  const last = state.jobs.reduce((m, j) => j.updated_at > m ? j.updated_at : m, "");
  $("lastedited").textContent = last && last > NEVER_EDITED_ISO ? fmtDate(last) : "—";
  renderVersion();
  const foot = $("verfoot");
  if (foot) foot.textContent = footLine();
}

/** The setup changed: redraw everything built from the factor list. */
export function refreshForSetup() {
  renderSortOptions();
  renderWeights();
  renderAll();
}

export function renderAll() {
  renderSortOptions();
  refreshFilters();
  renderKPIs();
  renderCards();
  renderReview();
  renderDeprecated();
  renderFooter();
}
