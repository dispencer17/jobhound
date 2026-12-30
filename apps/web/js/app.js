// Boot order matters: render from the copy this browser keeps (localStorage)
// immediately, so the page is usable at once, even while Job Hound on the
// computer can't be reached; then bring up sync and the service worker.
// There is no sign-in step: this page is served by Job Hound itself, which
// answers a paired phone and, on the computer it runs on, a window or browser
// it opened itself.
import { loadState } from "./state.js";
import { renderWeights, renderAll, renderKPIs, showPeople, showSignals } from "./render.js";
import { renderReview } from "./review.js";
import { initEvents } from "./events.js";
import { initSync } from "./sync.js";
import { initAgentWork } from "./apply.js";
import { initLookups } from "./addrole.js";
import { initEngagement } from "./engage.js";
import { initAgentUI, refreshAgentViews, noticeWaiting } from "./applyui.js";
import { initPeople } from "./peopleui.js";
import { initUsage } from "./usage.js";
import { initReleases } from "./releases.js";
import { initWayIn } from "./wayin.js";
import { initSignals } from "./signals.js";
import { on } from "./util.js";
import { versionLine, footLine, APP_NOTE } from "./version.js";
import { watchForUpdate } from "./update.js";
import { initAppUpdate } from "./appupdate.js";

// The same lines index.html carries; render.js puts the server's own version
// in the header once it answers.
document.getElementById("verline").textContent = versionLine();
document.getElementById("verfoot").textContent = footLine();
document.getElementById("verfoot").title = APP_NOTE;

loadState();
renderWeights();
renderAll();
initEvents();
initAgentUI();
initPeople();
initUsage();
initReleases();
initWayIn();
initSignals();

// Agent work (tailoring, applying): records change as tasks progress — repaint
// just the pieces that show them, never the whole list (a full re-render would
// steal focus from whatever the user is typing in an open card).
on("kv-change", e => {
  if (e.detail !== "applications") return;
  refreshAgentViews();
  renderReview();
  renderKPIs();
  noticeWaiting();
});
on("kv-change", e => { if (["people", "suggestions"].includes(e.detail)) showPeople(); });
on("way-in", () => showPeople());
on("kv-change", e => { if (e.detail === "signals") showSignals(); });
on("signals", () => showSignals());
on("agent-progress", e => refreshAgentViews(e.detail));

on("remote-change", () => {
  // Don't yank the rug out from under active typing — reapply on blur instead.
  if (document.activeElement && document.activeElement.matches("input.edit, textarea")) {
    document.activeElement.addEventListener("blur", () => { renderWeights(); renderAll(); }, { once: true });
    return;
  }
  renderWeights();
  renderAll();
});

// Review-lane decisions and feedback re-render right away (the row must
// vanish on the click, not on the next unrelated repaint).
on("review-changed", () => renderAll());

// Sync with Job Hound: it pulls the newest data, keeps the status chip
// current, and emits "remote-change", "kv-change" and "session" for the rest
// of the app. If it fails to start, the page still works from this browser's
// copy, so log it and carry on.
const syncFailed = err => console.error("Job Hound: sync did not start.", err);
try { Promise.resolve(initSync()).catch(syncFailed); } catch (err) { syncFailed(err); }
initAgentWork();
initLookups();
initEngagement();
noticeWaiting();

// ---------- service worker + updates ----------
// Updates must actually reach people. On every page, update.js offers the
// Refresh notice once Job Hound serves a newer app than this page's. It only
// offers: the button reloads. (Its first question goes out with the live
// feed, which cannot open before this module has run to its end.)
//
// A service worker exists only on a secure page: https, or http://localhost
// and http://127.0.0.1 on the computer itself. A phone or another computer on
// a plain http address simply runs without one (no offline copy, no reload by
// itself); nothing else in the app depends on it. The worker serves the
// newest files whenever Job Hound can be reached (sw.js) and a new worker
// takes over as soon as it installs. This page then reloads itself the moment
// it isn't in the way (in the background, or right away if no dialog is open)
// and otherwise shows the same notice. An installed app can stay open for
// days, so the check for a new worker also runs whenever it comes back to the
// foreground.
let reloading = false;
const reload = () => { if (!reloading) { reloading = true; location.reload(); } };
const showUpdated = () => {
  document.getElementById("updatemsg").textContent = "Job Hound was updated.";
  document.getElementById("updatetoast").classList.add("show");
};
document.getElementById("updatebtn").addEventListener("click", reload);
watchForUpdate({ show: showUpdated });
// A new release of the program itself: the desktop program tells its own page.
initAppUpdate();

if (window.isSecureContext && "serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let pending = false;
  const busy = () => !!document.querySelector(".overlay.open, input:focus, textarea:focus, select:focus");

  navigator.serviceWorker.register("sw.js").then(reg => {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") reg.update().catch(() => {});
    });
  }).catch(err => console.warn("Job Hound: the offline copy could not be set up.", err));
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) return;             // first install: this page is already current
    if (document.hidden || !busy()) return reload();
    pending = true;
    showUpdated();
  });
  document.addEventListener("visibilitychange", () => { if (pending && document.hidden) reload(); });
}
