// The Usage page as HTML: what js/usage.js loaded goes in, a string comes out.
// Nothing here fetches, keeps state or touches the page.
//
// The layout, the smooth chart and the pace mark follow T3 Code's usage page
// (MIT, Copyright (c) 2026 T3 Tools Inc.; see THIRD-PARTY-NOTICES.md).
import { esc } from "./util.js";

export const TABS = [["cost", "Cost", "C"], ["tokens", "Tokens", "T"], ["limits", "Limits", "L"], ["tasks", "By Task", "B"]];
export const RANGES = [[1, "Past 24h"], [7, "7 days"], [30, "30 days"], [90, "90 days"]];

// ---------- figures ----------
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const fmtUsd = v => (v > 0 && v < 0.005 ? "<$0.01" : usd.format(v));
export function fmtTokens(v) {
  const n = Math.round(v);
  if (n < 1000) return String(n);
  let unit = 0;
  // The unit is chosen after rounding, so 999,999 reads 1M and not 1000K.
  while (n / 1000 ** (unit + 1) >= 999.5 && unit < 3) unit++;
  const x = n / 1000 ** (unit + 1);
  return `${x.toFixed(x < 9.995 ? 2 : x < 99.95 ? 1 : 0).replace(/\.0+$|(\.\d*[1-9])0+$/, "$1")}${"KMBT"[unit]}`;
}
export const fmtShare = v => (v > 0 && v < 0.001 ? "<0.1%" : `${(v * 100).toFixed(1).replace(/\.0$/, "")}%`);
/** A task's estimated part of a limit. "≈" says it is not a reading. */
export const fmtEstimate = v => (v === null || v === undefined ? "–" : v < 0.1 ? "<0.1%" : `≈${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)}%`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function fmtWait(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}
function fmtAgo(ms) {
  const m = Math.floor(ms / 60000);
  return m < 1 ? "just now" : m < 60 ? `${plural(m, "minute")} ago` : m < 1440 ? `${plural(Math.floor(m / 60), "hour")} ago` : `${plural(Math.floor(m / 1440), "day")} ago`;
}
const hour = d => d.toLocaleTimeString([], { hour: "numeric" });
const clock = d => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const day = d => d.toLocaleDateString([], { month: "short", day: "numeric" });
export function fmtWhen(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  return `${days === 0 ? "Today" : days === 1 ? "Yesterday" : day(d)} ${clock(d)}`;
}

// ---------- subscriptions ----------
// Each has its own colour (css/usage.css), always with its name beside it.
const KNOWN = new Set(["claude", "codex", "antigravity", "gemini-cli"]);
const color = id => `var(--us-${KNOWN.has(id) ? id : "other"})`;
const dot = id => `<i class="usdot" style="background:${color(id)}"></i>`;

// ---------- Cost and Tokens ----------
const TYPES = [["cachedInput", "Cached input", "var(--us-t1)"], ["input", "Uncached input", "var(--us-t2)"], ["cacheWrite", "Cache writes", "var(--us-t3)"], ["output", "Output", "var(--us-t4)"], ["other", "Not split", "var(--line-strong)"]];

function niceScale(peak, minStep) {
  if (!(peak > 0)) return { max: 0, ticks: [0] };
  const raw = peak / 4, mag = 10 ** Math.floor(Math.log10(raw)), n = raw / mag;
  const step = Math.max((n > 5 ? 10 : n > 2 ? 5 : n > 1 ? 2 : 1) * mag, minStep);
  const max = Math.ceil(peak / step - 1e-9) * step, ticks = [];
  for (let v = 0; v <= max + step * 1e-6; v += step) ticks.push(v);
  return { max, ticks };
}

// A smooth line that never rises above or falls below its points.
export function smoothPath(points) {
  if (points.length < 2) return "";
  const slope = points.slice(1).map((p, i) => (p.y - points[i].y) / (p.x - points[i].x));
  const t = points.map((_, i) => (i === 0 ? slope[0] : i === slope.length ? slope[i - 1] : slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2));
  slope.forEach((s, i) => {
    if (s === 0) { t[i] = t[i + 1] = 0; return; }
    const a = t[i] / s, b = t[i + 1] / s, m = a * a + b * b;
    if (m > 9) { const k = 3 / Math.sqrt(m); t[i] = k * a * s; t[i + 1] = k * b * s; }
  });
  const f = v => v.toFixed(2);
  return points.slice(1).reduce((d, p, i) => {
    const q = points[i], dx = (p.x - q.x) / 3;
    return `${d} C${f(q.x + dx)},${f(q.y + t[i] * dx)} ${f(p.x - dx)},${f(p.y - t[i + 1] * dx)} ${f(p.x)},${f(p.y)}`;
  }, `M${f(points[0].x)},${f(points[0].y)}`);
}

export const bucketLabel = (usage, b) => { const d = new Date(b.start); return usage.hourly ? `${day(d)}, ${hour(d)}` : day(d); };

// A cost with use in it that has no known price never reads as the whole cost.
const amount = (o, metric) => (!o || (!o.tokens && !o.cost) ? "–" : metric !== "cost" ? fmtTokens(o.tokens) : o.unpriced ? (o.cost > 0 ? `${fmtUsd(o.cost)}+` : "Unpriced") : fmtUsd(o.cost));
// A subscription that reported no tokens has no line to draw.
const drawn = usage => usage.providers.filter(p => p.tokens > 0 || p.cost > 0);


export function chartHTML(usage, metric) {
  const value = (b, id) => b.by[id]?.[metric] || 0, fmt = metric === "cost" ? fmtUsd : fmtTokens;
  const W = 960, H = 240, top = 8, n = usage.buckets.length;
  const { max, ticks } = niceScale(Math.max(0, ...usage.buckets.flatMap(b => drawn(usage).map(p => value(b, p.id)))), metric === "cost" ? 0.01 : 1);
  const y = v => (max ? H - (v / max) * (H - top) : H);
  const lines = drawn(usage).sort((a, b) => b[metric] - a[metric]).map(p => {
    const d = smoothPath(usage.buckets.map((b, i) => ({ x: (i * W) / (n - 1), y: y(value(b, p.id)) })));
    return `<path d="${d} L${W},${H} L0,${H} Z" fill="${color(p.id)}" fill-opacity=".12"/><path d="${d}" fill="none" stroke="${color(p.id)}" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
  }).join("");
  const labels = [0, 1, 2, 3].map(i => Math.round((i * (n - 1)) / 3));
  return `<div class="uschart"><div class="usplot" data-us-plot>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${metric === "cost" ? "Cost" : "Tokens"} by ${usage.hourly ? "hour" : "day"}. The same figures are in the table below, under ${usage.hourly ? "Hour" : "Day"}.">
        ${ticks.map(t => `<line x1="0" x2="${W}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)" vector-effect="non-scaling-stroke"/>`).join("")}${lines}</svg>
      ${ticks.slice(1).map(t => `<span class="ustick" style="top:${((y(t) / H) * 100).toFixed(2)}%">${esc(fmt(t))}</span>`).join("")}
      <i class="uscross" hidden></i><div class="ustip" hidden></div></div>
    <div class="usx" aria-hidden="true">${labels.map(i => `<span>${esc(usage.hourly ? hour(new Date(usage.buckets[i].start)) : day(new Date(usage.buckets[i].start)))}</span>`).join("")}</div></div>`;
}

/** What the chart says under the pointer, for one column. */
export function tipHTML(usage, metric, i) {
  const b = usage.buckets[i];
  const row = (mark, name, v) => `<div>${mark}<span>${esc(name)}</span><b>${esc(v)}</b></div>`;
  return `<p>${esc(bucketLabel(usage, b))}</p>${drawn(usage).map(p => row(dot(p.id), p.name, amount(b.by[p.id], metric))).join("")}${drawn(usage).length > 1 ? row("", "Total", amount(b, metric)) : ""}`;
}

const segs = (label, key, value, options) => `<div class="usseg" role="group" aria-label="${label}">${options.map(([v, words]) =>
  `<button type="button" class="btn sm${v === value ? " on" : ""}" data-us="${key}" data-v="${v}" aria-pressed="${v === value}">${words}</button>`).join("")}</div>`;

function shareBar(usage, metric) {
  const from = metric === "cost" ? usage.totals.byType : usage.totals, fmt = metric === "cost" ? fmtUsd : fmtTokens;
  const parts = TYPES.map(([k, label, c]) => ({ label, c, v: from[k] || 0 })).filter(p => p.v > 0);
  const sum = parts.reduce((a, p) => a + p.v, 0);
  if (!sum) return "";
  return `<section><h3>${metric === "cost" ? "Cost" : "Tokens"} by type</h3>
    <div class="usbar" aria-hidden="true">${parts.map(p => `<i style="flex:${((p.v / sum) * 100).toFixed(3)} 1 0;background:${p.c}" title="${p.label}, ${esc(fmtShare(p.v / sum))}"></i>`).join("")}</div>
    <ul class="uslegend">${parts.map(p => `<li><i class="usdot" style="background:${p.c}"></i>${p.label} <b>${esc(fmt(p.v))}</b><span>${esc(fmtShare(p.v / sum))}</span></li>`).join("")}</ul></section>`;
}

function breakdown(usage, metric, by) {
  const total = usage.totals[metric], share = v => (total > 0 ? v / total : 0);
  const unit = usage.hourly ? "Hour" : "Day";
  const model = () => {
    const rows = [...usage.models].sort((a, b) => b[metric] - a[metric] || b.tokens - a.tokens);
    return `<thead><tr><th class="r n">#</th><th>Model</th><th class="r">Cost</th><th class="r">Share</th><th class="r">Tokens</th></tr></thead><tbody>${rows.map((m, i) =>
      `<tr><td class="r">${i + 1}</td><td>${dot(m.provider)}${esc(m.model || "Not named")}<span class="usmini"><i style="width:${(share(m[metric]) * 100).toFixed(1)}%;background:${color(m.provider)}"></i></span></td><td class="r">${esc(amount(m, "cost"))}</td><td class="r">${esc(fmtShare(share(m[metric])))}</td><td class="r">${esc(fmtTokens(m.tokens))}</td></tr>`).join("")}</tbody>`;
  };
  const time = () => {
    const rows = usage.buckets.filter(b => b.tokens > 0 || b.cost > 0).reverse();
    return `<thead><tr><th>${unit}</th>${usage.providers.map(p => `<th class="r">${dot(p.id)}${esc(p.name)}</th>`).join("")}<th class="r">Total</th>${metric === "cost" ? `<th class="r">Tokens</th>` : ""}</tr></thead><tbody>${rows.map(b =>
      `<tr><td>${esc(bucketLabel(usage, b))}</td>${usage.providers.map(p => `<td class="r">${esc(amount(b.by[p.id], metric))}</td>`).join("")}<td class="r">${esc(amount(b, metric))}</td>${metric === "cost" ? `<td class="r">${esc(fmtTokens(b.tokens))}</td>` : ""}</tr>`).join("")}</tbody>`;
  };
  return `<section><div class="ushead"><h3>Breakdown</h3>${segs("Break down by", "by", by, [["model", "Model"], ["time", unit]])}</div>
    <div class="usscroll"><table class="ustable">${by === "time" ? time() : model()}</table></div></section>`;
}

const rangeWords = days => (days === 1 ? "the past 24 hours" : `the last ${days} days`);

export function overviewHTML(usage, metric, by) {
  const t = usage.totals, cost = metric === "cost";
  if (!t.tasks) return `<p class="usnone">No AI use in ${rangeWords(usage.days)}. What Job Hound's tasks use is counted here from now on.</p>`;
    const stat = (label, v) => `<div><dt>${label}</dt><dd>${esc(v)}</dd></div>`;
  return `<div class="usover"><div class="usleft">
      <p class="usbig">${esc(amount(t, metric))}</p>
      <p class="hint">${plural(t.tasks, "task")} in ${rangeWords(usage.days)}${cost ? ". An estimate at API prices, not what your plan charges." : ""}</p>
      ${cost && t.unpricedTokens ? `<p class="hint">${fmtTokens(t.unpricedTokens)} tokens have no known price, so they aren't in the cost.</p>` : ""}
      ${t.uncounted ? `<p class="hint">${plural(t.uncounted, "call")} reported no tokens, so ${t.uncounted === 1 ? "it isn't" : "they aren't"} counted.</p>` : ""}
      <ul class="ussubs">${usage.providers.map(p => `<li>${dot(p.id)}<span><b>${esc(p.name)}</b><small>${plural(p.tasks, "task")}</small></span><b>${esc(amount(p, metric))}</b><small>${esc(fmtShare(t[metric] > 0 ? p[metric] / t[metric] : 0))}</small></li>`).join("")}</ul>
    </div>${chartHTML(usage, metric)}</div>
    <dl class="ustotals">${stat("Processed tokens", fmtTokens(t.tokens))}${stat("Cached input", fmtTokens(t.cachedInput))}${stat("Uncached input", fmtTokens(t.input))}${stat("Output", fmtTokens(t.output))}${stat("Cache savings", t.saved === null || t.saved === undefined ? "–" : fmtUsd(t.saved))}</dl>
    ${shareBar(usage, metric)}${breakdown(usage, metric, by)}`;
}

// ---------- Limits ----------
/** How a window's use compares with the time gone: { word, left } with left the time left in percent, or null. */
export function paceOf(w, now) {
  const end = Date.parse(w.resetsAt), length = w.minutes * 60000;
  if (!Number.isFinite(end) || !(length > 0) || end <= now || end - now > length) return null;
  const left = ((end - now) / length) * 100, gap = w.usedPercent - (100 - left);
  return { left, word: gap > 5 ? "Ahead of an even pace" : gap < -5 ? "Below an even pace" : "At an even pace" };
}

function limitRow(w, now) {
  const left = Math.max(0, Math.min(100, 100 - w.usedPercent)), pace = paceOf(w, now), end = Date.parse(w.resetsAt);
  const words = left > 0 && left < 1 ? "<1%" : `${Math.round(left)}%`;
  return `<div class="uslim"><div><span>${esc(w.label)}</span><b>${words} left</b></div>
    <div class="usmeter${left < 10 ? " low" : ""}"><i style="width:${left.toFixed(1)}%"></i>${pace ? `<u style="left:${pace.left.toFixed(1)}%" title="Where an even pace would be"></u>` : ""}</div>
    <div class="hint"><span>${pace ? pace.word : ""}</span><span>${Number.isFinite(end) ? (end > now ? `Resets in ${esc(fmtWait(end - now))}` : "Has reset since") : ""}</span></div></div>`;
}

export function limitsHTML(limits, now, busy = "") {
  if (!limits.providers.length) return `<p class="usnone">No subscription is connected yet. Connect one under Agent.</p>`;
  return `<p class="hint">These cover everything you do on each plan, not only Job Hound. The mark on a bar is where an even pace would be.</p><div class="uslims">${limits.providers.map(p => {
    const c = p.resetCredits, n = c?.count || 0;
    return `<section class="uscard"><div class="ushead"><h3>${dot(p.id)}${esc(p.name)}</h3><span class="hint">${esc(p.plan ? p.plan[0].toUpperCase() + p.plan.slice(1) : "")}</span></div>
      ${p.supported ? p.windows.map(w => limitRow(w, now)).join("") : `<p class="hint">${esc(p.error || `${p.name} doesn't say how full its plan is.`)}</p>`}
      ${c ? `<div class="usreset"><span>${n ? `${plural(n, "reset")} saved${c.nextExpiresAt ? `, ${n === 1 ? "expires" : "the next expires"} ${esc(day(new Date(c.nextExpiresAt)))}` : ""}` : "No resets saved"}</span>${n && limits.canReset
    ? `<button type="button" class="btn sm" data-us="reset" data-v="${esc(p.id)}"${busy ? " disabled" : ""}>${busy === p.id ? "Using it…" : "Use reset"}</button>` : ""}</div>${n && !limits.canReset ? `<p class="hint">Resets can be used on the computer Job Hound runs on.</p>` : ""}` : ""}
      ${p.checkedAt ? `<p class="hint">Checked ${esc(fmtAgo(now - Date.parse(p.checkedAt)))}</p>` : ""}</section>`;
  }).join("")}</div>`;
}

// ---------- By Task ----------
const KIND = { tailor: "Tailor resume", apply: "Apply", search: "Search", addrole: "Add role", cleanup: "Clean up list", people: "Find a way in", signals: "Hiring soon" };
const STATE = { queued: "Waiting to start", running: "Running now", waiting: "Waiting for you", failed: "Failed", cancelled: "Cancelled" };
export const taskName = t => [KIND[t.kind] || t.kind, t.company].filter(Boolean).join(" · ");

export const COLUMNS = [["when", "When"], ["task", "Task"], ["sub", "Sub"], ["session", "Session"], ["weekly", "Weekly"], ["tokens", "Tokens"]];
/** What a first press on a heading does: words from A, everything else from the top. */
export const firstDir = key => (key === "task" || key === "sub" ? 1 : -1);

const most = (t, key) => t.subs.reduce((a, s) => (s[key] === null || s[key] === undefined ? a : Math.max(a ?? 0, s[key])), null);
const allTokens = t => t.subs.reduce((a, s) => a + (s.tokens || 0), 0);

export function sortTasks(tasks, { key, dir }) {
  const newest = (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);
  const name = key === "task" ? taskName : t => t.subs.map(s => s.name).join(", ");
  return [...tasks].sort((a, b) => {
    if (key === "when") return dir * -newest(a, b);
    if (key === "task" || key === "sub") return dir * name(a).localeCompare(name(b)) || newest(a, b);
    const x = most(a, key), y = most(b, key);
    // Rows with no figure come last whichever way it is sorted, the largest first.
    if (x === null || y === null) return (x === null) - (y === null) || allTokens(b) - allTokens(a) || newest(a, b);
    return dir * (x - y) || newest(a, b);
  });
}

function stepsHTML(t) {
  const cell = (s, k) => (s.counted || s[k] ? fmtTokens(s[k]) : "–");
  const cut = t.steps.some(s => s.partial);
  return `<div class="usscroll"><table class="ustable"><thead><tr><th>Step</th><th>Model</th><th class="r">Calls</th><th class="r">Uncached input</th><th class="r">Cached input</th><th class="r">Cache writes</th><th class="r">Output</th><th class="r">Cost at API prices</th></tr></thead><tbody>${t.steps.map(s =>
    `<tr><td>${esc(s.step)}</td><td>${dot(s.provider)}${esc(s.model || "Not named")}</td><td class="r">${s.calls || "–"}</td>${["input", "cachedInput", "cacheWrite", "output"].map(k => `<td class="r">${cell(s, k)}</td>`).join("")}<td class="r">${s.priced ? esc(fmtUsd(s.cost)) : s.cost > 0 ? `${esc(fmtUsd(s.cost))}+` : "–"}</td></tr>`).join("")}</tbody></table></div>${cut ? `<p class="hint">A call was cut off, so the figures can be a little low.</p>` : ""}`;
}

export function tasksHTML(usage, sort, open, now = new Date()) {
  if (!usage.tasks.length) return `<p class="usnone">No tasks in ${rangeWords(usage.days)}. Each task Job Hound runs from now on is listed here.</p>`;
  const subs = usage.tasks.flatMap(t => t.subs), names = list => [...new Set(list.map(s => s.name))].join(" and ");
  // "Not yet" is said only while some subscription can still be learned and none has been.
  const learning = !subs.some(s => s.weekly !== null || s.session !== null) && subs.some(s => !s.cannotLearn);
  const never = names(subs.filter(s => s.cannotLearn && s.weekly === null && s.session === null));
  const silent = names(subs.filter(s => s.tokens === null));
  const lines = (t, fn) => t.subs.map(s => `<span>${fn(s)}</span>`).join("");
  return `<p class="hint">Percentages are estimates of your plan's limit.${learning ? " They appear after a few more tasks, once Job Hound has seen how fast the limit moves." : ""}</p>
    ${never ? `<p class="hint">Job Hound can't read a session or weekly limit for ${esc(never)}, so those tasks have no percentage.</p>` : ""}
    ${silent ? `<p class="hint">${esc(silent)} didn't report tokens for some tasks, so those show a dash.</p>` : ""}
    <table class="ustable ustasks"><thead><tr>${COLUMNS.map(([k, words], i) => { const on = sort.key === k; return `<th${i > 2 ? ` class="r"` : ""} aria-sort="${on ? (sort.dir > 0 ? "ascending" : "descending") : "none"}"><button type="button" data-us="sort" data-v="${k}">${words}${on ? (sort.dir > 0 ? " ▴" : " ▾") : ""}</button></th>`; }).join("")}</tr></thead>
    <tbody>${sortTasks(usage.tasks, sort).map(t => { const on = open.has(t.id); return `<tr class="ustask${on ? " open" : ""}">
      <td class="uswhen">${esc(fmtWhen(t.at, now))}</td>
      <td class="usname"><button type="button" class="rolebtn" data-us="row" data-v="${esc(t.id)}" aria-expanded="${on}">${esc(taskName(t))}</button>${t.role || STATE[t.state] ? `<small>${[t.role && esc(t.role), STATE[t.state] && `<em>${STATE[t.state]}</em>`].filter(Boolean).join(", ")}</small>` : ""}</td>
      <td class="usub">${lines(t, s => dot(s.id) + esc(s.name))}</td>
      <td class="r" data-l="Session">${lines(t, s => esc(fmtEstimate(s.session)))}</td>
      <td class="r" data-l="Weekly">${lines(t, s => esc(fmtEstimate(s.weekly)))}</td>
      <td class="r" data-l="Tokens">${lines(t, s => (s.tokens === null ? "–" : esc(fmtTokens(s.tokens))))}</td></tr>${on ? `<tr class="ussteps"><td colspan="6">${stepsHTML(t)}</td></tr>` : ""}`; }).join("")}</tbody></table>`;
}

// ---------- the page ----------
export function pageHTML(s) {
  const has = s.tab === "limits" ? s.limits : s.usage;
  const body = s.error && !has ? "" : !has ? `<p class="usnone">Loading…</p>`
    : s.tab === "limits" ? limitsHTML(s.limits, s.now.getTime(), s.resetting)
      : s.tab === "tasks" ? tasksHTML(s.usage, s.sort, s.open, s.now) : overviewHTML(s.usage, s.tab, s.by);
  return `<div class="ustop"><h2 id="modal-h">Usage</h2><button type="button" class="btn ghost sm" data-us="refresh"${s.loading ? ` aria-disabled="true"` : ""}>${s.loading ? "Refreshing…" : "Refresh"}</button><button type="button" class="btn ghost sm" data-us="close" data-action="close-modal">Close</button></div>
    <div class="usnav"><div class="ustabs" role="group" aria-label="Show">${TABS.map(([k, words, key]) => `<button type="button" data-us="tab" data-v="${k}" aria-pressed="${s.tab === k}" aria-keyshortcuts="${key}" title="Key ${key}">${words}</button>`).join("")}</div>
      ${s.tab === "limits" ? "" : segs("Time range", "days", s.days, RANGES)}</div>
    <p class="usnote${s.error ? " bad" : ""}" role="status">${esc(s.error || s.note || "")}</p>
    <div class="usbody">${body}</div>`;
}
