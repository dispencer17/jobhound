import { state, ui, getJob, updateJob, setWeight, setWeights, setJobScore, addJob, removeJob, restoreOriginals, exportBlob, applyImport, saveUI, clearDeprecated, activeJobs, findByUrl, listPresets, savePreset, deletePreset, MAX_PRESETS, archiveJob, restoreJob } from "./state.js";
import { renderAll, renderKPIs, renderCards, refreshFilters, renderWeights, renderPresets, renderFooter, renderDeprecated, compareHTML, shownIds, refreshForSetup, renderMethodology, renderVersion } from "./render.js";
import { modal, closeModal, confirmModal, alertModal, importModal, researchPromptModal, helpModal, savePresetModal } from "./modals.js";
import { openAgentPanel } from "./agent.js";
import { initReview, flagFieldModal, renderReview } from "./review.js";
import { openProfileModal, getProfile } from "./profile.js";
import { openCleanup } from "./cleanup.js";
import { trackOpen, trackClose, trackClick, trackTouch, trackSearch, watchImpressions } from "./engage.js";
import { openAddRole } from "./addrole.js";
import { PRESETS } from "./glossary.js";
import { activeFactors } from "./setup-store.js";
import { importSetup } from "./setup.js";
import { serverHealth } from "./api.js";
import { todayISO, httpUrl, on } from "./util.js";

const $ = id => document.getElementById(id);

// ---------- helpers ----------
// Works in the card view (.card[data-id]) and the table view (tr[data-id]) alike,
// so one delegated handler set can serve both.
function cardId(el) { return el.closest("[data-id]")?.dataset.id; }

const fieldTimers = new Map();
function debouncedField(id, field, value) {
  const key = id + "|" + field;
  clearTimeout(fieldTimers.get(key));
  fieldTimers.set(key, setTimeout(() => {
    fieldTimers.delete(key);
    if (field === "link") value = httpUrl(value);
    updateJob(id, { [field]: value });
    trackTouch(id);
    renderFooter();
  }, 400));
}

function setStatus(id, status) {
  const j = getJob(id);
  if (!j || j.status === status) return;
  updateJob(id, { status, history: [...j.history, { status, date: todayISO() }] });
  trackTouch(id);
  renderKPIs(); refreshFilters(); renderCards(); renderFooter();
}

function setPriority(id, n) {
  const j = getJob(id);
  if (!j) return;
  const v = j.priority === n ? n - 1 : n; // tap the current star to clear it
  updateJob(id, { priority: Math.max(0, Math.min(5, v)) });
  trackTouch(id);
  const w = document.querySelector(`.card[data-id="${CSS.escape(id)}"] .stars`);
  if (w) {
    [...w.querySelectorAll("[data-action=star]")].forEach((s, i) => s.classList.toggle("on", i < v));
    w.setAttribute("aria-valuenow", String(Math.max(0, v)));
  }
  renderFooter();
}

function setAllOpen(open) {
  activeJobs().forEach(j => { ui.open[j.id] = open; });
  saveUI();
  renderCards(); // the table expands inline now — no need to bounce to card view
  syncExpandLabel();
}

// One toggle instead of two buttons: it offers whichever action applies.
function allOpen() { const jobs = activeJobs(); return jobs.length > 0 && jobs.every(j => ui.open[j.id]); }
function syncExpandLabel() {
  const b = $("expandToggle");
  if (b) b.textContent = allOpen() ? "⤡ Collapse all" : "⤢ Expand all";
}

function toggleCard(id) {
  ui.open[id] = !ui.open[id];
  if (ui.open[id]) trackOpen(id);   // a deliberate look — the cleanup review counts these
  else trackClose(id);              // …and how long it stayed open
  saveUI();
  syncExpandLabel();
  // In the table view the detail row has to be created/removed, so re-render.
  if (ui.view === "table") { renderCards(); return; }
  const c = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  if (c) {
    c.classList.toggle("open", !!ui.open[id]);
    c.querySelector(".chead")?.setAttribute("aria-expanded", String(!!ui.open[id]));
  }
}

function toggleCompare(id, checked) {
  ui.compare = checked ? [...new Set([...ui.compare, id])] : ui.compare.filter(x => x !== id);
  saveUI();
  renderCards();
}

// ---------- wiring ----------
export function initEvents() {
  // controls row
  // Searches are logged too (what you look for, and which roles it turned up)
  // once you've paused typing — the cleanup review and the agent's search read them.
  let searchTimer = null;
  $("search").addEventListener("input", () => {
    renderCards();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => trackSearch($("search").value, shownIds()), 1500);
  });
  watchImpressions($("cards"));
  watchImpressions($("tableWrap"));
  $("fCompany").addEventListener("change", renderCards);
  $("fStatus").addEventListener("change", renderCards);
  $("sort").addEventListener("change", renderCards);
  $("wbtn").addEventListener("click", () => {
    const open = $("wpanel").classList.toggle("open");
    $("wbtn").setAttribute("aria-expanded", String(open));
    $("wbtn").classList.toggle("on", open);
  });
  $("addbtn").addEventListener("click", openAddRole);
  $("agentbtn").addEventListener("click", openAgentPanel);
  $("profilebtn")?.addEventListener("click", openProfileModal);
  $("cleanupbtn").addEventListener("click", openCleanup);
  initReview();
  $("promptbtn").addEventListener("click", async () => researchPromptModal(await getProfile()));
  $("helpbtn").addEventListener("click", helpModal);

  // ⋯ More: a <details> menu — close it after a choice or a click elsewhere.
  const more = $("moremenu");
  more.addEventListener("click", e => { if (e.target.closest(".menuitem")) more.open = false; });
  document.addEventListener("click", e => { if (more.open && !more.contains(e.target)) more.open = false; });

  // KPI tile → the inbox, opened.
  $("kpis").addEventListener("click", e => {
    if (!e.target.closest('[data-action="goto-inbox"]')) return;
    ui.inboxOpen = true; saveUI(); renderReview();
    $("reviewwrap").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  // Following a posting link out to the employer = a strong interest signal.
  document.addEventListener("click", e => {
    const a = e.target.closest('a[data-track="click"]');
    const id = a && a.closest("[data-id]")?.dataset.id;
    if (id) trackClick(id);
  });

  // view / sort / expand / edit-scores toolbar
  $("sortDir").addEventListener("click", () => {
    ui.sortDir = ui.sortDir === "asc" ? "desc" : "asc"; saveUI();
    $("sortDir").textContent = ui.sortDir === "asc" ? "▲" : "▼";
    renderCards();
  });
  $("viewToggle").addEventListener("click", () => {
    ui.view = ui.view === "table" ? "cards" : "table"; saveUI();
    $("viewToggle").textContent = ui.view === "table" ? "▤ Card view" : "▦ Table view";
    renderCards();
  });
  $("expandToggle").addEventListener("click", () => { setAllOpen(!allOpen()); });
  $("editScores").addEventListener("click", () => {
    ui.editScores = !ui.editScores; saveUI();
    $("editScores").classList.toggle("on", ui.editScores);
    $("editScores").setAttribute("aria-pressed", String(ui.editScores));
    renderCards();
  });

  // priority presets — built-in, saved, save-as, delete
  $("wpanel").addEventListener("click", e => {
    const p = e.target.closest("[data-preset]");
    if (p) {
      // Clear sets every factor that is on to 0, the user's own included; a
      // built-in template sets only the built-in factors.
      const id = p.dataset.preset;
      setWeights(id === "zero" ? Object.fromEntries(activeFactors().map(f => [f.key, 0])) : (PRESETS[id] || {}));
      renderWeights(); renderKPIs(); renderCards();
      return;
    }
    const act = e.target.closest("[data-action]");
    if (!act) return;
    const pid = e.target.closest("[data-preset-id]")?.dataset.presetId;
    switch (act.dataset.action) {
      case "preset-apply": {
        const pr = listPresets().find(x => x.id === pid);
        if (!pr) return;
        setWeights(pr.weights);
        renderWeights(); renderKPIs(); renderCards();
        break;
      }
      case "preset-del": {
        const pr = listPresets().find(x => x.id === pid);
        if (!pr) return;
        confirmModal(`Delete preset “${pr.name}”?`, "Your current sliders stay as they are. Only the saved preset goes away.", "Delete")
          .then(ok => { if (ok) { deletePreset(pid); renderPresets(); } });
        break;
      }
      case "preset-save": {
        savePresetModal(listPresets(), MAX_PRESETS);
        const go = () => {
          const name = document.getElementById("presetName").value.trim();
          if (!name) { document.getElementById("presetName").focus(); return; }
          const existing = listPresets().find(x => x.name.toLowerCase() === name.toLowerCase());
          if (!existing && listPresets().length >= MAX_PRESETS) {
            document.getElementById("presetErr").textContent = `You can keep up to ${MAX_PRESETS} presets — delete one first.`;
            return;
          }
          const saved = savePreset(name);
          if (!saved) { document.getElementById("presetErr").textContent = "Couldn't save that name."; return; }
          closeModal(); renderPresets();
        };
        document.getElementById("presetSave").addEventListener("click", go);
        document.getElementById("presetName").addEventListener("keydown", ev => { if (ev.key === "Enter") { ev.preventDefault(); go(); } });
        break;
      }
    }
  });

  // count-bar tag chips (untag / clear)
  document.querySelector(".countbar").addEventListener("click", e => {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    if (el.dataset.action === "untag") ui.tags = (ui.tags || []).filter(t => t !== el.dataset.tag);
    if (el.dataset.action === "cleartags") ui.tags = [];
    saveUI(); renderCards();
  });

  // click a table column header to sort by it (toggles direction on the same column)
  $("jobTable").addEventListener("click", e => {
    const th = e.target.closest("th[data-sort]");
    if (!th) return;
    const key = th.dataset.sort;
    const sortEl = $("sort");
    if (sortEl.value === key) ui.sortDir = ui.sortDir === "asc" ? "desc" : "asc";
    else { sortEl.value = key; ui.sortDir = "desc"; }
    saveUI();
    $("sortDir").textContent = ui.sortDir === "asc" ? "▲" : "▼";
    renderCards();
  });

  $("importbtn").addEventListener("click", () => { importModal(); wireImportModal(); });
  $("exportbtn").addEventListener("click", doExport);
  $("resetbtn").addEventListener("click", async () => {
    const ok = await confirmModal("Start fresh?",
      "This removes ALL roles from Job Hound, on your computer and on any phone you've paired, and resets your priorities to defaults. It can't be undone — use ↓ Export first if you might want this data back.", "Remove everything");
    if (ok) { restoreOriginals(); renderWeights(); renderAll(); }
  });

  // weights sliders (panel is re-rendered rarely; delegate on the grid)
  $("wgrid").addEventListener("input", e => {
    const k = e.target.dataset?.k;
    if (!k) return;
    setWeight(k, +e.target.value);
    $("wv-" + k).textContent = e.target.value;
    renderPresets(); // the "which preset am I on" highlight
    renderKPIs(); renderCards();
  });

  // compare bar
  $("comparebtn").addEventListener("click", () => modal(compareHTML()));

  // One delegated listener set, applied to BOTH the card list and the table.
  // The table's inline detail row renders the same markup as a card body, so
  // every control (status, stars, notes, score edits, deprecate, delete) behaves
  // identically in either view.
  ["cards", "tableWrap"].forEach(containerId => wireJobContainer($(containerId)));

  // deprecated section — restore / clear / clear-all / toggle
  $("deprecatedwrap").addEventListener("click", e => {
    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const id = e.target.closest(".deprow")?.dataset.id;
    switch (actEl.dataset.action) {
      case "dep-toggle":
        if (e.target.closest("[data-stop]")) return;
        ui.depOpen = !ui.depOpen; saveUI(); renderDeprecated(); break;
      case "restore":
        restoreJob(id);
        renderAll(); break;
      case "clear-one":
        confirmModal("Clear this listing?", "It will be permanently removed from Job Hound.", "Clear")
          .then(ok => { if (ok) { removeJob(id); renderAll(); } });
        break;
      case "clear-all":
        confirmModal("Clear all deprecated listings?", "Every deprecated listing will be permanently removed from Job Hound. Active roles are untouched.", "Clear all")
          .then(ok => { if (ok) { clearDeprecated(); renderAll(); } });
        break;
    }
  });
  $("deprecatedwrap").addEventListener("keydown", e => {
    if (e.target.matches(".dephead") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault(); ui.depOpen = !ui.depOpen; saveUI(); renderDeprecated();
    }
  });
  // tooltips: tap/click toggles (touch has no hover); Enter toggles via focus
  document.addEventListener("click", e => {
    const tip = e.target.closest(".tip");
    document.querySelectorAll(".tip.show").forEach(t => { if (t !== tip) t.classList.remove("show"); });
    if (tip) tip.classList.toggle("show");
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      closeModal();
      document.querySelectorAll(".tip.show").forEach(t => t.classList.remove("show"));
    }
    if (e.target.classList?.contains("tip") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault(); e.target.classList.toggle("show");
    }
  });

  // modal plumbing: overlay click + any [data-action=close-modal] button
  $("overlay").addEventListener("click", e => {
    if (e.target.id === "overlay") closeModal();
    const el = e.target.closest("[data-action]");
    if (!el) return;
    if (el.dataset.action === "close-modal") closeModal();
    if (el.dataset.action === "clear-compare") {
      ui.compare = []; saveUI(); renderCards(); closeModal();
    }
  });

  // The setup changed (saved here, in another tab, or on the computer while
  // this is a phone): everything built from the factor list is drawn again.
  // Not while the user is typing in a card: that waits for the field to lose
  // focus, as other changes from elsewhere do (app.js "remote-change").
  on("setup", () => {
    const typing = document.activeElement?.matches?.("input.edit, textarea");
    if (typing) { document.activeElement.addEventListener("blur", refreshForSetup, { once: true }); return; }
    refreshForSetup();
  });
  // Job Hound answered: the header shows the version it reports.
  on("session", async () => {
    const h = await serverHealth();
    if (h && h.version) renderVersion(String(h.version));
  });
  renderMethodology();

  // restore toolbar button state from saved UI
  if (ui.view === "table") $("viewToggle").textContent = "▤ Card view";
  $("sortDir").textContent = ui.sortDir === "asc" ? "▲" : "▼";
  $("editScores").classList.toggle("on", !!ui.editScores);
  $("editScores").setAttribute("aria-pressed", String(!!ui.editScores));
  syncExpandLabel();
}

// ---------- export / import / add ----------
function doExport() {
  const blob = new Blob([exportBlob()], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "job-search-data.json";
  a.click();
  URL.revokeObjectURL(a.href);
}

function wireImportModal() {
  const file = document.getElementById("impfile");
  file.addEventListener("change", () => {
    const f = file.files[0];
    if (!f) return;
    document.getElementById("impfilename").textContent = f.name;
    const r = new FileReader();
    r.onload = () => { document.getElementById("imp").value = r.result; };
    r.readAsText(f);
  });
  document.getElementById("impgo").addEventListener("click", async () => {
    try {
      const data = JSON.parse(document.getElementById("imp").value);
      const n = applyImport(data);
      renderWeights(); renderAll(); closeModal();
      // The file's setup (an export carries it) goes the way a setup file
      // does (setup.js importSetup): its choices, this computer's place in
      // the walk-through, and Job Hound's own check; a refusal leaves the
      // current one.
      const setupNote = await importSetup(data);
      alertModal("Imported", `${n} role${n === 1 ? "" : "s"} imported. They'll be saved to Job Hound on your computer automatically.${setupNote}`);
    } catch (err) {
      alertModal("Import failed", "Could not parse that JSON — check the format and try again.");
    }
  });
}

function wireJobContainer(root) {
  if (!root) return;
  root.addEventListener("click", e => {
    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const id = cardId(actEl);
    switch (actEl.dataset.action) {
      case "toggle":
      case "rowtoggle":
        if (e.target.closest("[data-stop]")) return;
        // Don't hijack clicks on links/inputs inside the row.
        if (e.target.closest("a, input, select, textarea, button") &&
            !e.target.closest(".expandbtn")) return;
        toggleCard(id); break;
      case "star": setPriority(id, +actEl.dataset.n); break;
      case "tagfilter": {
        const t = actEl.dataset.tag;
        ui.tags = ui.tags || [];
        ui.tags = ui.tags.includes(t) ? ui.tags.filter(x => x !== t) : [...ui.tags, t];
        saveUI(); renderCards();
        break;
      }
      case "deprecate":
        archiveJob(id);
        renderAll();
        break;
      case "flagfield": {
        const j = getJob(id);
        if (j) flagFieldModal(j);
        break;
      }
      case "delete":
        confirmModal("Delete this role?", "It will be removed from the tracker.", "Delete")
          .then(ok => { if (ok) { removeJob(id); renderAll(); } });
        break;
    }
  });
  root.addEventListener("change", e => {
    const actEl = e.target.closest("[data-action]");
    if (!actEl) return;
    const id = cardId(actEl);
    if (actEl.dataset.action === "status") setStatus(id, actEl.value);
    if (actEl.dataset.action === "compare") toggleCompare(id, actEl.checked);
    // An emptied box sets nothing (setJobScore says so with null).
    if (actEl.dataset.action === "scoreedit" && setJobScore(id, actEl.dataset.k, actEl.value)) {
      renderKPIs(); renderCards(); renderFooter();
    }
    if (actEl.dataset.action === "field" && actEl.dataset.field === "deadline") {
      updateJob(id, { deadline: actEl.value });
      renderKPIs(); renderFooter();
    }
  });
  root.addEventListener("input", e => {
    const actEl = e.target.closest('[data-action="field"]');
    if (!actEl || actEl.dataset.field === "deadline") return;
    debouncedField(cardId(actEl), actEl.dataset.field, actEl.value);
  });
  root.addEventListener("keydown", e => {
    if (e.target.matches(".chead") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault(); toggleCard(cardId(e.target));
    }
    if (e.target.matches(".stars") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const id = cardId(e.target);
      const j = getJob(id);
      const v = Math.max(0, Math.min(5, j.priority + (e.key === "ArrowRight" ? 1 : -1)));
      updateJob(id, { priority: v });
      [...e.target.querySelectorAll("[data-action=star]")].forEach((s, i) => s.classList.toggle("on", i < v));
      e.target.setAttribute("aria-valuenow", String(v));
    }
  });
}
