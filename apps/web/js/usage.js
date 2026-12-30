// The Usage page: opened from More, it loads what Job Hound's tasks used and
// how full the plans are, and draws them with js/usageview.js.
//
// The layout and keys follow T3 Code's usage page (see js/usageview.js).
import { api } from "./api.js";
import { modal, confirmModal } from "./modals.js";
import { toast } from "./applyui.js";
import { esc } from "./util.js";
import { TABS, RANGES, pageHTML, tipHTML, firstDir } from "./usageview.js";

const $ = id => document.getElementById(id);
const KEY = "jobdash_usage_v1";
const SAID = {
  reset: "Your limits were reset.",
  nothing_to_reset: "There was nothing to reset, so no reset was used.",
  no_credit: "There is no reset left to use.",
  already_used: "That reset was already used."
};

const s = {
  tab: "cost", days: 7, by: "model", sort: { key: "when", dir: -1 }, open: new Set(),
  usage: null, limits: null, loading: false, error: "", note: "", resetting: "", now: new Date()
};
let shown = () => false;     // whether the page is still the open dialog
let asked = 0;               // the latest load: an answer to an earlier one is not drawn

function remember() { try { localStorage.setItem(KEY, JSON.stringify({ tab: s.tab, days: s.days })); } catch { /* storage is off */ } }
function recall() {
  let kept = null;
  try { kept = JSON.parse(localStorage.getItem(KEY)); } catch { /* none, or damaged */ }
  if (TABS.some(([k]) => k === kept?.tab)) s.tab = kept.tab;
  if (RANGES.some(([d]) => d === kept?.days)) s.days = kept.days;
}

function draw() {
  if (!shown()) return;
  const box = $("usage"), dialog = $("modalbox"), had = document.activeElement?.dataset, top = dialog.scrollTop;
  s.now = new Date();
  box.innerHTML = pageHTML(s);
  // The button that was pressed is a new one now: the focus goes on it.
  if (had?.us) box.querySelector(`[data-us="${CSS.escape(had.us)}"]${had.v === undefined ? "" : `[data-v="${CSS.escape(had.v)}"]`}`)?.focus({ preventScroll: true });
  if (!dialog.contains(document.activeElement)) box.querySelector(".ustabs [aria-pressed=true]")?.focus({ preventScroll: true });
  dialog.scrollTop = top;
}

async function load(refresh = false) {
  const mine = ++asked, limits = s.tab === "limits", days = s.days;
  s.loading = true; s.error = "";
  draw();
  let got = null, error = "";
  try { got = await api(limits ? `/api/usage/limits${refresh ? "?refresh=1" : ""}` : `/api/usage?days=${days}`); }
  catch (e) { error = e?.message || "The usage could not be read."; }
  if (mine !== asked) return;
  s.loading = false; s.error = error;
  if (got && limits) s.limits = got;
  else if (got) s.usage = got.usage;
  draw();
}

function show(tab) {
  if (s.tab !== tab) { s.tab = tab; s.note = ""; $("modalbox").scrollTop = 0; }
  remember();
  load();
}

export function openUsage(tab) {
  recall();
  if (tab) s.tab = tab;
  shown = modal(`<div id="usage"><h2 id="modal-h">Usage</h2></div>`, { wide: true });
  $("modalbox").classList.add("usage");
  load();
}

// Only this ever uses a reset, and only after the user said yes. The time of
// the reading they saw goes along: the server refuses when it has a newer one.
async function useReset(id) {
  const p = s.limits?.providers.find(x => x.id === id);
  if (!p || s.resetting) return;
  const ok = await confirmModal(`Use a ${p.name} reset?`, `This starts ${p.name}'s limits again for your whole plan, not only Job Hound. It uses one of your ${p.resetCredits.count} saved and can't be undone.`, "Use reset");
  // Back to the page, unless something else was opened over the question.
  if (!ok) { if (!$("overlay").classList.contains("open")) openUsage("limits"); return; }
  s.resetting = id; s.note = "";
  shown = modal(`<div id="usage"><h2 id="modal-h">Usage</h2></div>`, { wide: true });
  $("modalbox").classList.add("usage");
  draw();
  let said;
  try {
    const r = await api(`/api/usage/limits/${encodeURIComponent(id)}/reset`, { method: "POST", body: { checkedAt: p.checkedAt } });
    said = SAID[r.outcome] || "The reset was sent.";
  } catch (e) { said = e?.message || "The reset could not be used."; }
  s.resetting = "";
  if (!shown()) { toast(esc(said)); return; }
  await load();
  // After the reading, so that it is not taken for old news.
  if (s.error) s.error = `${said} ${s.error}`; else s.note = said;
  draw();
}

function press(b) {
  const { us, v } = b.dataset;
  if (us === "tab") show(v);
  else if (us === "days") { s.days = Number(v); remember(); load(); }
  else if (us === "by") { s.by = v; draw(); }
  else if (us === "refresh" && !s.loading) { s.note = ""; load(true); }
  else if (us === "sort") { s.sort = s.sort.key === v ? { key: v, dir: -s.sort.dir } : { key: v, dir: firstDir(v) }; draw(); }
  else if (us === "row") { if (!s.open.delete(v)) s.open.add(v); draw(); }
  else if (us === "reset") useReset(v);
}

// The crosshair and what it says: the column nearest the pointer.
function point(e) {
  const plot = e.target.closest?.("[data-us-plot]");
  document.querySelectorAll("[data-us-plot]").forEach(p => { if (p !== plot) p.querySelectorAll(".uscross,.ustip").forEach(x => { x.hidden = true; }); });
  if (!plot || !s.usage) return;
  const r = plot.getBoundingClientRect(), n = s.usage.buckets.length;
  const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))));
  const cross = plot.querySelector(".uscross"), tip = plot.querySelector(".ustip"), x = (i / (n - 1)) * r.width;
  cross.hidden = tip.hidden = false;
  cross.style.left = `${x}px`;
  tip.innerHTML = tipHTML(s.usage, s.tab, i);
  tip.style.left = `${Math.max(0, Math.min(r.width - tip.offsetWidth, x > r.width / 2 ? x - tip.offsetWidth - 12 : x + 12))}px`;
}

export function initUsage() {
  $("usagebtn")?.addEventListener("click", () => { s.note = ""; openUsage(); });
  document.addEventListener("click", e => { const b = e.target.closest?.("[data-us]"); if (b && shown()) press(b); });
  document.addEventListener("pointermove", e => { if (shown()) point(e); });
  document.addEventListener("pointerdown", e => { if (shown()) point(e); });
  document.addEventListener("keydown", e => {
    if (!shown() || e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
    const tab = TABS.find(([, , key]) => key.toLowerCase() === String(e.key).toLowerCase());
    if (tab) { e.preventDefault(); show(tab[0]); }
  });
}
