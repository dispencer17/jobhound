import { state, ui, liveJobs, activeJobs, deprecatedJobs, listPresets, matchingPreset } from "./state.js";
import { renderReview, FEEDBACK_LABEL, inboxCount } from "./review.js";
import { kitHTML, appChip } from "./applyui.js";
import { allApplications } from "./kv.js";
import { TERMINAL } from "./apply.js";
import { allScores, matchPct, scoreColor, scoreOf, weightOf } from "./scoring.js";
import { gloss, GLOSSARY, METHOD_MATCH, STATUSES, GROUPS, PRESETS } from "./glossary.js";
import { activeFactors, factorOf, housing } from "./setup-store.js";
import { versionLine, footLine } from "./version.js";
import { esc, todayISO, fmtDate } from "./util.js";
import { NEVER_EDITED_ISO } from "./seed.js";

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
const NOT_SCORED_TIP = "Not scored yet: none of the factors you weigh has a score for this role. Your agent's research fills them in, or give it scores yourself with ✎ Edit scores.";
const UNWEIGHTED = "Nothing weighted";
const UNWEIGHTED_TIP = "Every factor this role has a score for is weighted 0, so nothing counts in its match. Give some of them weight in ⚖ Priorities.";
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

export function renderKPIs() {
  const jobs = activeJobs();
  const byS = {};
  jobs.forEach(x => byS[x.status] = (byS[x.status] || 0) + 1);
  const best = jobs.filter(j => matchPct(j, state.weights) != null).sort(byMatch)[0];
  const active = jobs.filter(x => !["Rejected", "Declined"].includes(x.status)).length;
  const pipeline = (byS["Applied"] || 0) + (byS["Phone screen"] || 0) + (byS["Interview"] || 0) + (byS["Offer"] || 0);
  const nd = nextDeadline();
  const waiting = inboxCount();
  const working = allApplications().filter(r => !r.hidden && !TERMINAL.has(r.stage) && r.stage !== "waiting" && r.stage !== "review-docs").length;
  $("kpis").innerHTML = `
    <div class="kpi"><div class="n">${jobs.length}</div><div class="l">Roles tracked</div></div>
    <div class="kpi"><div class="n">${active}</div><div class="l">Active</div></div>
    <div class="kpi"><div class="n">${pipeline}</div><div class="l">In pipeline</div></div>
    ${waiting || working ? `<button class="kpi kpi-btn${waiting ? " need" : ""}" data-action="goto-inbox" title="Jump to Needs your input">
      <div class="n">${waiting || working}</div><div class="l">${waiting ? "Need your input" : "Agent working"}</div></button>` : ""}
    <div class="kpi wide"><div class="n" style="color:var(--accent)">${best ? matchPct(best, state.weights) : "–"}</div>
      <div class="l">Top match${best ? ` · <span class="kpi-sub">${esc(best.role.split(",")[0])} — ${esc(best.company)}</span>` : ""}</div></div>
    ${nd ? `<div class="kpi wide"><div class="n kpi-date soon">${esc(fmtDate(nd.deadline))}</div><div class="l">Next deadline · ${esc(nd.company)}</div></div>` : ""}`;
}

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
  row.innerHTML = `<span class="presets-label">Presets:</span>${builtins}` +
    (custom ? `<span class="preset-sep" aria-hidden="true"></span>${custom}` : "") +
    `<span class="preset-sep" aria-hidden="true"></span>
     <button class="btn sm" data-action="preset-save" title="Save the current sliders as a named preset">💾 Save as…</button>
     <button class="btn sm ghost" data-preset="zero" title="Set every weight to 0">Clear</button>`;
}

// One slider per active factor. A weight never chosen shows the equal weight
// every factor has until the user chooses (scoring.js DEFAULT_WEIGHT).
export function renderWeights() {
  renderPresets();
  $("wgrid").innerHTML = factorGroups().map(g =>
    `<div class="catlabel">${esc(g.label)}</div>` +
    g.factors.map(f => {
      const w = weightOf(state.weights, f.key);
      return `<div class="wrow">
      <div class="wtop"><span class="wname tip" tabindex="0" data-tip="${esc(f.tip)}">${esc(f.label)}</span><span class="wval" id="wv-${esc(f.key)}">${w}</span></div>
      <input type="range" min="0" max="10" value="${w}" data-k="${esc(f.key)}" aria-label="${esc(f.label)} weight">
    </div>`;
    }).join("")
  ).join("");
}

// ---------- cards ----------
// Per-factor row: name (tooltip = job-specific reasoning if present, else what
// the factor measures), score, optional source link, an inline edit input
// (shown in Edit-scores mode), and the bar. A factor with no score has no
// row, except in Edit scores, where its empty box gives the role a first score.
function metricRow(j, f, v) {
  if (v == null && !ui.editScores) return "";
  const k = f.key;
  const w = j.why && Object.hasOwn(j.why, k) ? j.why[k] : null;
  const tip = w && w.note ? w.note : f.tip;
  const src = w && w.src ? ` <a class="msrc" href="${esc(w.src)}" target="_blank" rel="noopener" title="Source" data-stop="1">🔗</a>` : "";
  const color = v == null ? "var(--muted2)" : scoreColor(v);
  return `<div class="metric">
    <div class="mtop">
      <span class="mname tip" tabindex="0" data-tip="${esc(tip)}">${esc(f.label)}</span>
      <span class="mright">
        <span class="mscore" style="color:${color}">${v == null ? "—" : v}</span>${src}
        <input class="scorein" type="number" min="1" max="10" step="1" value="${v == null ? "" : v}" data-action="scoreedit" data-k="${esc(k)}" data-stop="1" aria-label="${esc(f.label)} score">
      </span>
    </div>
    <div class="bar"><span style="width:${(v || 0) * 10}%;background:${color}"></span></div></div>`;
}

// Radar chart over a group's factors (v5 parity: one per section).
function radarSVG(j, factors, color) {
  const s = allScores(j);
  const keys = factors.map(f => f.key);
  const present = keys.filter(k => s[k] != null);
  if (present.length < 3) return "";
  const n = keys.length, cx = 100, cy = 100, R = 66;
  const pt = (i, r) => {
    const a = -Math.PI / 2 + i * 2 * Math.PI / n;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  let grid = "";
  [0.25, 0.5, 0.75, 1].forEach(f =>
    grid += `<polygon points="${keys.map((_, i) => pt(i, R * f).map(x => x.toFixed(1)).join(",")).join(" ")}" class="rgrid"/>`);
  let axes = "", labels = "";
  factors.forEach((f, i) => {
    const [x, y] = pt(i, R);
    axes += `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="raxis"/>`;
    const [lx, ly] = pt(i, R + 13);
    const anchor = Math.abs(lx - cx) < 8 ? "middle" : (lx < cx ? "end" : "start");
    labels += `<text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(1)}" text-anchor="${anchor}" class="rlabel">${esc(f.label)}</text>`;
  });
  const dpts = keys.map((k, i) => pt(i, R * ((s[k] || 0) / 10)).map(x => x.toFixed(1)).join(",")).join(" ");
  return `<div class="radar"><svg viewBox="0 0 200 200">${grid}${axes}
    <polygon points="${dpts}" class="rarea" style="fill:${esc(color)}33;stroke:${esc(color)}"/>${labels}</svg></div>`;
}

function deadlinePill(j) {
  if (!j.deadline) return "";
  const today = todayISO();
  if (j.deadline < today) return `<span class="pill dl past">deadline passed</span>`;
  const days = Math.round((new Date(j.deadline + "T12:00") - new Date(today + "T12:00")) / 864e5);
  if (days <= 7) return `<span class="pill dl soon">due ${days === 0 ? "today" : "in " + days + "d"}</span>`;
  return "";
}

// "NEW" if the agent added this within the last 8 days.
function isNew(j) {
  if (j.source !== "agent" || !j.foundDate) return false;
  const days = Math.round((new Date(todayISO() + "T12:00") - new Date(j.foundDate + "T12:00")) / 864e5);
  return days >= 0 && days <= 8;
}

// Table cells get the figure only. Salary strings carry trailing prose —
// "(est. - not stated on req; Glassdoor's ... adjusted down for locality)"
// runs to 170 chars — which, with white-space:nowrap, dragged the table to
// ~2000px and pushed Weighted score off the right edge. The full string stays
// in the card body; the provenance chip carries posted-vs-estimate.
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
function salaryProv(j) {
  if (j.salarySource === "posted") {
    const tip = `Copied verbatim from the posting: ${j.salaryQuote}` +
      (j.verifiedAt ? ` · checked ${fmtDate(j.verifiedAt)}` : "");
    return `<span class="prov posted tip" tabindex="0" data-tip="${esc(tip)}" data-stop="1">posted</span>`;
  }
  if (j.salarySource === "estimate") {
    return `<span class="prov est tip" tabindex="0" data-stop="1"
      data-tip="An estimate — the posting states no range. Hover the Compensation factor for what informed it.">est.</span>`;
  }
  return `<span class="prov unk tip" tabindex="0" data-stop="1"
    data-tip="Provenance unknown — written before the agent recorded whether a salary was read off the posting or estimated. Treat with caution until the next agent run re-verifies it.">?</span>`;
}

// Gate failures the agent recorded against this job (e.g. a link it couldn't reach).
const FLAG_TEXT = {
  "unverified-link": "The agent could not load this posting (bot check, login wall, or timeout). It was left active rather than wrongly closed — worth a manual click.",
  "gate-G": "The agent could not source a real figure for one or more location details, so it left the field blank rather than filling it with a guess. Cost of living, rent and buy figures for this metro are unconfirmed."
};
function flagBadges(j, compact) {
  if (!j.flags || !j.flags.length) return "";
  return j.flags.map(f =>
    `<span class="prov flag tip" tabindex="0" data-stop="1" data-tip="${esc(FLAG_TEXT[f] || f)}">⚠${compact ? "" : " " + esc(f)}</span>`).join("");
}

function sourceBadge(j) {
  let out = "";
  if (j.source === "agent") out += `<span class="pill agent tip" tabindex="0" data-tip="Found automatically by your job agent's search${j.foundDate ? " on " + esc(fmtDate(j.foundDate)) : ""}. Review it like any other role.">🤖 agent</span>`;
  if (isNew(j)) out += `<span class="pill new">NEW</span>`;
  return out;
}

// Citations the agent attached (public sources for the scored entry).
function agentSourcesHTML(j) {
  if (!j.sources || !j.sources.length) return "";
  const links = j.sources.map(s => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)} ↗</a>`).join("");
  return `<div class="section"><h3>Agent sources — where these figures came from</h3>
    <div class="links">${links}</div>
    ${j.verifiedAt
      ? `<p class="hint">Last checked: ${esc(fmtDate(j.verifiedAt))}${j.httpStatus ? ` (HTTP ${esc(String(j.httpStatus))})` : ""}.</p>`
      : `<p class="hint warn">This posting has never been verified by the agent — the link was not checked when the role was added.</p>`}</div>`;
}

// What the user told the agent when this role went through "Needs your input".
function feedbackNoteHTML(j) {
  const f = j.review?.feedback;
  if (!f || (!f.tags.length && !f.note)) return "";
  const bits = [...f.tags.map(t => FEEDBACK_LABEL[t] || t), f.note].filter(Boolean);
  const when = j.review?.decision ? ` when you ${j.review.decision === "accepted" ? "kept" : "dismissed"} it` : "";
  return `<div class="cardfb">💬 You told the agent${when}: ${esc(bits.join(" · "))}</div>`;
}

function historyHTML(j) {
  if (!j.history.length) return "";
  return `<div class="hist">${j.history.map(h =>
    `<span class="hstep"><b>${esc(h.status)}</b> ${esc(fmtDate(h.date))}</span>`).join('<span class="harr">→</span>')}</div>`;
}

// The expandable detail body. Shared by the card view AND the table view's
// inline detail row, so the two never drift apart.
// The role's location text, for the factors scored per city that are on:
// the housing figures for the bedrooms and tenure in the setup when
// affordability is on, then one line per other city factor (a factor the
// user scores themselves only when it has text). None on: no section.
const housingLabel = (kind, h) => `Housing — ${kind} (${h.bedrooms}BR)`;
function locationDetailHTML(j) {
  const metro = activeFactors().filter(f => f.scope === "metro");
  if (!metro.length) return "";
  const L = j.loc_ || {}, h = housing();
  const text = k => (Object.hasOwn(L, k) && typeof L[k] === "string" ? L[k] : "");
  const row = (k, v) => `<span class="k">${esc(k)}</span><span class="v">${v || "—"}</span>`;
  const rows = [];
  for (const f of metro) {
    if (f.key === "affordability") {
      rows.push(row("Cost of living", gloss(text("col"))));
      if (h.tenure !== "buy") rows.push(row(housingLabel("rent", h), esc(text("rent"))));
      if (h.tenure !== "rent") rows.push(row(housingLabel("buy", h), esc(text("buy"))));
    } else if (f.kind !== "manual" || text(f.key)) {
      rows.push(row(f.label, gloss(text(f.key))));
    }
  }
  return `<div class="section"><h3>Location detail (metro: ${esc(j.loc)})</h3>
        <div class="kv">
          ${rows.join("\n          ")}
        </div>
      </div>`;
}

export function cardBody(j) {
  const netLinks = j.net.map(n => `<a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.name)} ↗</a>`).join("");
  const techTags = j.tech.map(t => `<span class="tag${(ui.tags || []).includes(t) ? " active" : ""}" data-action="tagfilter" data-tag="${esc(t)}" data-stop="1" role="button" tabindex="0" title="Filter by this skill">${gloss(t)}</span>`).join("");
  return `
      ${j.fit ? `<div class="fitnote">${gloss(j.fit)}</div>` : ""}

      ${kitHTML(j)}

      <div class="detailgrid">${factorGroups().map(g => `<div class="section groupcol"><h3>${esc(g.label)}</h3>
        ${radarSVG(j, g.factors, g.color)}
        <div class="metrics">${g.factors.map(f => metricRow(j, f, scoreOf(j, f.key))).join("")}</div>
      </div>`).join("")}</div>

      <div class="section"><h3>Compensation &amp; equity</h3>
        <div class="kv">
          <span class="k">Salary</span><span class="v">${esc(j.salary)} ${salaryProv(j)}${flagBadges(j)}${
            j.salarySource === "posted" && j.salaryQuote
              ? `<div class="quoted">Posting states: <b>${esc(j.salaryQuote)}</b></div>` : ""}</span>
          ${j.why && j.why.comp && j.why.comp.note
            ? `<span class="k">How this figure was reached</span><span class="v prose">${gloss(j.why.comp.note)}${
                j.why.comp.src ? ` <a href="${esc(j.why.comp.src)}" target="_blank" rel="noopener" data-stop="1">source ↗</a>` : ""}</span>` : ""}
          <span class="k">Level</span><span class="v">${gloss(j.level) || "—"}</span>
          <span class="k">Equity / extras</span><span class="v">${gloss(j.equity) || "—"}</span>
          ${j.verifiedAt
            ? `<span class="k">Posting checked</span><span class="v">${esc(fmtDate(j.verifiedAt))}${
                j.httpStatus ? ` · <span class="muted2">HTTP ${esc(String(j.httpStatus))}</span>` : ""}</span>` : ""}
        </div>
        ${salaryHistoryHTML(j)}
      </div>

      ${locationDetailHTML(j)}

      ${techTags ? `<div class="section"><h3>Technical prep — what to study for the interview</h3>
        <div class="tags">${techTags}</div></div>` : ""}

      ${netLinks ? `<div class="section"><h3>Networking — public profiles &amp; team pages</h3>
        <div class="links">${netLinks}</div>
        <p class="hint">Links only — reach out yourself. Search the company team page for the specific hiring manager.</p>
      </div>` : ""}

      ${agentSourcesHTML(j)}

      <div class="section"><h3>Your tracking (saves as you type)</h3>
        ${historyHTML(j)}
        ${feedbackNoteHTML(j)}
        <div class="editgrid">
          <div><label id="prio-${esc(j.id)}">Priority</label>
            <div class="stars" role="slider" tabindex="0" aria-labelledby="prio-${esc(j.id)}"
                 aria-valuemin="0" aria-valuemax="5" aria-valuenow="${j.priority}" data-action="stars">
              ${[1, 2, 3, 4, 5].map(n => `<span class="${n <= j.priority ? "on" : ""}" data-action="star" data-n="${n}">★</span>`).join("")}
            </div></div>
          <div><label>Deadline</label><input class="edit" type="date" value="${esc(j.deadline)}" data-action="field" data-field="deadline"></div>
          <div><label>Deadline note</label><input class="edit" type="text" value="${esc(j.deadlineNote)}" placeholder="e.g. posting closes" data-action="field" data-field="deadlineNote"></div>
          <div><label>Contacts</label><input class="edit" type="text" value="${esc(j.contacts)}" placeholder="Recruiter, referral…" data-action="field" data-field="contacts"></div>
          <div><label>Job link</label><input class="edit" type="url" value="${esc(j.link)}" data-action="field" data-field="link"></div>
        </div>
        <label class="noteslabel">Notes</label>
        <textarea rows="3" placeholder="Interview notes, questions to ask, impressions…" data-action="field" data-field="notes">${esc(j.notes)}</textarea>
        <div class="cardactions">
          ${j.link ? `<a class="btn" href="${esc(j.link)}" target="_blank" rel="noopener" data-track="click">Open posting ↗</a>` : ""}
          <button class="btn ghost" data-action="flagfield" title="Tell the agent a detail here looks wrong — it re-checks against the posting on its next run">⚑ Flag a detail</button>
          <button class="btn ghost" data-action="deprecate" title="Out of your list, but kept — Restore brings it back">Archive</button>
          <button class="btn ghost danger" data-action="delete">Delete role</button>
        </div>
      </div>`;
}

// The match block of a card or a table row: the score and its bar, or a dash
// and "Not scored yet".
function cardScore(m, j) {
  if (m == null) {
    const why = blankWhy(j);
    return `<div class="scoreblock unscored">
        <div class="stop"><span class="sv" style="color:var(--muted2)">—</span></div>
        <div class="sbar"><i style="width:0%"></i></div>
        <div class="sl tip" tabindex="0" data-tip="${esc(why.tip)}">${why.label}</div>
      </div>`;
  }
  return `<div class="scoreblock">
        <div class="stop"><span class="sv" style="color:${scoreColor(m / 10)}">${m}</span><span class="sden">/100</span></div>
        <div class="sbar"><i style="width:${m}%;background:${scoreColor(m / 10)}"></i></div>
        <div class="sl tip" tabindex="0" data-tip="${esc(METHOD_MATCH)}">Match</div>
      </div>`;
}

function card(j, rank) {
  const m = matchPct(j, state.weights);
  const open = !!ui.open[j.id];
  const inCompare = ui.compare.includes(j.id);
  const initials = j.company.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase() || "?";
  return `<div class="card ${open ? "open" : ""}" data-id="${esc(j.id)}">
    <div class="chead" data-action="toggle" role="button" tabindex="0" aria-expanded="${open}">
      <div class="rank">${rank ?? "—"}</div>
      <div class="badge" style="background:${esc(j.color)}">${esc(initials)}</div>
      <div class="meta">
        <div class="role">${esc(j.role)} ${j.itar ? `<span class="tip itarflag" tabindex="0" data-tip="${esc(GLOSSARY.ITAR)}">⚑ ITAR</span>` : ""} ${sourceBadge(j)} ${deadlinePill(j)} ${appChip(j)}</div>
        <div class="co">${esc(j.company)} · <span class="loc">${esc(j.loc)}</span> · ${esc(j.salary)}</div>
      </div>
      <div class="statwrap" data-stop="1">
        <select class="status" data-action="status" aria-label="Application status">
          ${STATUSES.map(s2 => `<option ${s2 === j.status ? "selected" : ""}>${esc(s2)}</option>`).join("")}
        </select>
      </div>
      ${cardScore(m, j)}
      <label class="cmp" data-stop="1" title="Select to compare"><input type="checkbox" data-action="compare" ${inCompare ? "checked" : ""} aria-label="Compare ${esc(j.role)}"><span>⇄</span></label>
      <div class="chev" aria-hidden="true">▶</div>
    </div>
    <div class="cbody">${cardBody(j)}</div>
  </div>`;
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

// Shared filter + sort used by both the card list and the table view.
function filteredSorted() {
  const q = ($("search").value || "").toLowerCase();
  const fc = $("fCompany").value;
  const fs = $("fStatus").value;
  const sort = $("sort").value;
  const tags = ui.tags || [];
  const dir = ui.sortDir === "asc" ? 1 : -1;
  const jobs = activeJobs();

  const list = jobs.filter(j => {
    if (fc && j.company !== fc) return false;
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

  // Rank is global (vs all active jobs by match), computed locally. A role
  // not scored yet has no rank.
  const ranked = jobs.filter(j => matchPct(j, state.weights) != null).sort(byMatch);
  const rankById = new Map(ranked.map((j, i) => [j.id, i + 1]));
  return { list, total: jobs.length, rankById };
}

function renderCountbar(shown, total) {
  const el = $("countText");
  if (!el) return;
  const tags = ui.tags || [];
  const tagchips = tags.map(t => `<button class="tagchip" data-action="untag" data-tag="${esc(t)}">${esc(t)} ✕</button>`).join("");
  el.innerHTML = `Showing <b>${shown}</b> of ${total} roles` + (tags.length ? ` · filtered by ${tagchips} <button class="tagchip clear" data-action="cleartags">clear</button>` : "");
}

/** Ids of the roles the current search + filters show (engagement logging). */
export function shownIds() { return filteredSorted().list.map(j => j.id); }

// ---------- the sort menu ----------
// The fixed sorts around one per active factor. Rebuilt when the factors
// change (or the menu is new); a sort whose factor was switched off falls
// back to Best match.
const SORT_FIRST = [["match", "Best match"], ["salary", "Salary"]];
const SORT_LAST = [["company", "Company"], ["role", "Role"], ["location", "Location"], ["status", "Status"], ["deadline", "Deadline"], ["added", "Date added"]];
let sortBuiltFor = { el: null, factors: null, value: "" };
export function renderSortOptions() {
  const el = $("sort");
  if (!el) return;
  const fs = activeFactors();
  if (sortBuiltFor.el === el && sortBuiltFor.factors === fs && sortBuiltFor.value === el.value) return;
  const opts = [...SORT_FIRST, ...fs.map(f => [f.key, f.label]), ...SORT_LAST];
  const cur = opts.some(([v]) => v === el.value) ? el.value : "match";
  el.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>Sort: ${esc(label)}</option>`).join("");
  el.value = cur;
  sortBuiltFor = { el, factors: fs, value: cur };
}

export function renderCards() {
  const view = ui.view === "table" ? "table" : "cards";
  const { list, total, rankById } = filteredSorted();
  const cardsEl = $("cards"), tableEl = $("tableWrap");

  cardsEl.classList.toggle("editing", !!ui.editScores);
  cardsEl.style.display = view === "cards" ? "" : "none";
  if (tableEl) tableEl.style.display = view === "table" ? "" : "none";

  if (view === "table") {
    renderTable(list, rankById);
    cardsEl.innerHTML = "";
  } else {
    cardsEl.innerHTML = list.map(j => card(j, rankById.get(j.id))).join("") ||
      `<div class="empty">No roles match your filters.</div>`;
  }
  renderCountbar(list.length, total);
  renderCompareBar();
}

// ---------- table view ----------
// v5 parity: rank · badge · company/role · location · salary · status dropdown ·
// weighted score + bar · Details/Hide expander. Expanding opens the SAME detail
// body the card view uses, inline, instead of throwing you into card view.
function rowScore(m, j) {
  if (m == null) {
    const why = blankWhy(j);
    return `<td class="scorecell unscored" title="${esc(why.tip)}"><div class="scorenum" style="color:var(--muted2)">—</div>
      <div class="sden">${why.label}</div></td>`;
  }
  return `<td class="scorecell"><div class="scorenum" style="color:${scoreColor(m / 10)}">${m}<span class="sden">/100</span></div>
      <div class="scorebar"><i style="width:${m}%;background:${scoreColor(m / 10)}"></i></div></td>`;
}

function rowHTML(j, rank) {
  const m = matchPct(j, state.weights);
  const open = !!ui.open[j.id];
  const initials = j.company.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase() || "?";
  let html = `<tr class="job${open ? " open" : ""}" data-id="${esc(j.id)}" data-action="rowtoggle">
    <td class="t-rank">${rank ?? "—"}</td>
    <td><div class="t-badge" style="background:${esc(j.color)}">${esc(initials)}</div></td>
    <td class="co-role"><span class="role">${esc(j.role)}</span><span class="co">${esc(j.company)}${j.itar ? ' <span class="flag">⚑ ITAR</span>' : ""}${j.source === "agent" ? ' <span class="pill agent">🤖</span>' : ""}${isNew(j) ? ' <span class="pill new">NEW</span>' : ""} ${appChip(j)}</span></td>
    <td class="t-loc">${esc(j.loc)}</td>
    <td class="t-sal" title="${esc(j.salary)}">${esc(salaryShort(j.salary))} ${salaryProv(j)}${flagBadges(j, true)}</td>
    <td class="t-status" data-stop="1">
      <select class="status" data-action="status" aria-label="Application status for ${esc(j.role)}">
        ${STATUSES.map(s2 => `<option ${s2 === j.status ? "selected" : ""}>${esc(s2)}</option>`).join("")}
      </select>
    </td>
    <td class="t-added">${fmtDate(j.addedDate)}</td>
    ${rowScore(m, j)}
    <td class="t-exp"><button class="expandbtn" data-action="rowtoggle" aria-expanded="${open}">${open ? "▲ Hide" : "▼ Details"}</button></td>
  </tr>`;
  if (open) html += `<tr class="detail${ui.editScores ? " editing" : ""}" data-id="${esc(j.id)}"><td colspan="9"><div class="cbody open">${cardBody(j)}</div></td></tr>`;
  return html;
}

function renderTable(list, rankById) {
  const tb = $("tbody");
  if (!tb) return;
  tb.innerHTML = list.map(j => rowHTML(j, rankById.get(j.id))).join("") ||
    `<tr><td colspan="9" class="empty">No roles match your filters.</td></tr>`;
  markSortHeaders();
}

// Highlight the active column header + point its arrow with the sort direction.
export function markSortHeaders() {
  const sortKey = $("sort").value;
  const asc = ui.sortDir === "asc";
  document.querySelectorAll('#jobTable thead th[data-sort]').forEach(th => {
    const active = th.dataset.sort === sortKey;
    th.classList.toggle("sorted", active);
    const a = th.querySelector(".arrow");
    if (a) a.textContent = active ? (asc ? "▲" : "▼") : "▼";
  });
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
        <div class="deprole">${esc(j.role)} ${j.source === "agent" ? '<span class="pill agent">🤖</span>' : ""}</div>
        <div class="depco">${esc(j.company)} · ${esc(j.loc)}</div>
        <div class="depreason">${esc(j.deprecatedReason || "marked no longer available")}${j.lastVerified ? " · last checked " + esc(fmtDate(j.lastVerified)) : ""}</div>
      </div>
      <div class="depactions">
        ${j.link ? `<a class="btn tiny" href="${esc(j.link)}" target="_blank" rel="noopener">Open ↗</a>` : ""}
        <button class="btn tiny" data-action="restore" title="False alarm — put it back in the active list">Restore</button>
        <button class="btn tiny ghost danger" data-action="clear-one" title="Remove permanently">Clear</button>
      </div>
    </div>`).join("");
  wrap.innerHTML = `
    <div class="deprecated ${open ? "open" : ""}">
      <div class="dephead" data-action="dep-toggle" role="button" tabindex="0" aria-expanded="${open}">
        <span class="chev" aria-hidden="true">▶</span>
        <h2>Archived &amp; closed <span class="depcount">${dep.length}</span></h2>
        <span class="spacer"></span>
        <button class="btn ghost danger" data-action="clear-all" data-stop="1">Clear all</button>
      </div>
      <p class="dephint">Roles you archived and postings your agent found closed. Kept out of the way, not deleted — <b>Restore</b> puts one back in your list; <b>Clear</b> removes it for good.</p>
      <div class="deplist">${rows}</div>
    </div>`;
}

export function refreshFilters() {
  const cs = [...new Set(activeJobs().map(j => j.company))];
  const fc = $("fCompany"); const cur = fc.value;
  fc.innerHTML = '<option value="">All companies</option>' + cs.map(c => `<option ${c === cur ? "selected" : ""}>${esc(c)}</option>`).join("");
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
    `<th><div class="cbadge" style="background:${esc(j.color)}">${esc(j.company.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase())}</div>
     <div class="cth">${esc(j.role)}</div><div class="cts">${esc(j.company)} · ${esc(j.loc)}</div></th>`).join("")}</tr>`;
  const num = (label, tipText, vals) => `<tr><td class="rl"><span class="tip" tabindex="0" data-tip="${esc(tipText)}">${esc(label)}</span></td>${vals.map(v =>
    v == null ? "<td>—</td>" : `<td><b style="color:${scoreColor(v)}">${v}</b></td>`).join("")}</tr>`;
  const txt = (label, vals) => `<tr><td class="rl">${esc(label)}</td>${vals.map(v => `<td class="tv">${esc(v || "—")}</td>`).join("")}</tr>`;

  let rows = `<tr><td class="rl">Match</td>${jobs.map(j => {
    const m = matchPct(j, state.weights);
    if (m == null) return "<td>—</td>";
    return `<td><b class="cmatch" style="color:${scoreColor(m / 10)}">${m}</b></td>`;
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
  return `<h2>Compare finalists</h2>
    <div class="ctablewrap"><table class="ctable">${head}${rows}</table></div>
    <div class="modalactions">
      <button class="btn ghost" data-action="clear-compare">Clear selection</button>
      <button class="btn primary" data-action="close-modal">Close</button>
    </div>`;
}

// ---------- methodology ----------
// The help under the footer names the factors that are on, by where their
// score comes from.
export function renderMethodology() {
  const el = $("methodfactors");
  if (!el) return;
  const fs = activeFactors();
  const names = list => list.map(f => `<b>${esc(f.label)}</b>`).join(", ");
  const city = fs.filter(f => f.scope === "metro" && f.kind !== "manual");
  const role = fs.filter(f => f.scope === "role" && f.kind === "builtin" && f.key !== "comp");
  const yours = fs.filter(f => f.kind === "manual");
  el.innerHTML = [
    city.length ? `${names(city)} ${city.length === 1 ? "is a location score" : "are location scores"} shared by roles in the same metro (weight ${city.length === 1 ? "it" : "them"} to 0 if ${city.length === 1 ? "it doesn't" : "they don't"} apply to you).<br>` : "",
    role.length ? `${names(role)} ${role.length === 1 ? "is a role or company score" : "are role and company scores"} from the posting, Glassdoor sentiment, tenure signals, alumni-founder data, and funding landscape.<br>` : "",
    yours.length ? `${names(yours)} ${yours.length === 1 ? "is yours" : "are yours"} to score: ✎ Edit scores gives each role a score.<br>` : ""
  ].join("");
}

// ---------- footer ----------
// The header shows the product version Job Hound reports (the one the
// server and the installer carry), the footer this web app's build. Until
// Job Hound answers, the header shows the version this build shipped with.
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
  renderMethodology();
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
