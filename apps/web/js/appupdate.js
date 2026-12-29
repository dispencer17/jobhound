// "Job Hound 0.3.0 is ready": a new release of the program itself, offered in
// the page. (update.js is about something else: a page left open that is older
// than the app Job Hound serves.)
//
// Only the desktop program's own window gets this. The program calls
// window.__JH_UPDATES__ with what there is to say, and takes `true` as "the
// page shows it"; without that answer it asks in a window of its own. The page
// can call nothing in the program: it answers by going to one of two
// addresses, which the program catches and never loads. A phone or a browser
// is never told anything, so nothing here shows there.
//
// The program's window may also show the Job Hound of another computer, the
// main one: then the page, and the version at its foot, are the main
// computer's, and each computer is updated on its own. The foot names both
// versions, and a card says so when the main computer is behind.
//
// What the program says: { ready, notes, said, asked, here, elsewhere }
//   ready   the version downloaded, checked and waiting, or ""
//   notes   the address of its "What's new" page, or ""
//   said    how what the user asked for went, in words ("" clears the line);
//           null when this is no answer: the program also speaks each time
//           the web view reports a page as loaded, which it does after an
//           address it caught, too
//   asked   the user asked just now, so "Later" no longer counts
//   here    the program's own version (programs before 0.4.0 leave it out)
//   elsewhere  the page is another computer's
import { esc } from "./util.js";

const RESTART = "/desktop/update-restart";
const CHECK = "/desktop/update-check";
const LATER_KEY = "jobdash_update_later";
const SEEN_KEY = "jobdash_behind_seen";

const version = v => (typeof v === "string" && /^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(v) ? v : "");
const notesLink = u => (typeof u === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/tag\/v[\w.+-]+$/.test(u) ? u : "");

/** Whether version `a` is older than `b`, by their three numbers. */
export function olderThan(a, b) {
  if (!version(a) || !version(b)) return false;
  const [x, y] = [a, b].map(v => v.match(/^(\d+)\.(\d+)\.(\d+)/).slice(1).map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] < y[i];
}

/** The card's inside, for a version that waits. */
export function updateCardHTML(ready, notes = "", elsewhere = false) {
  return `<p><b>Job Hound ${esc(ready)} is ready${elsewhere ? " for this computer" : ""}</b></p>
    <p>Restart to update. It takes about a minute, and your data stays as it is.${elsewhere ? " Your main computer is updated separately." : ""}</p>
    <div class="agrow"><button class="btn primary" type="button" data-update="restart">Restart now</button>
      <button class="btn" type="button" data-update="later">Later</button>
      ${notes ? `<a href="${esc(notes)}" target="_blank" rel="noopener">What's new</a>` : ""}</div>`;
}

/** The card's inside when the main computer has an older version than this one. */
export function behindCardHTML(main, here) {
  return `<p><b>Your main computer needs an update</b></p>
    <p>It has Job Hound ${esc(main)}, and this computer has ${esc(here)}. Your list comes from the main computer, so new features show up here once it is updated.</p>
    <p>On the main computer, open Job Hound and choose <b>Check for updates</b> at the foot of the page.</p>
    <div class="agrow"><button class="btn" type="button" data-update="seen">OK</button></div>`;
}

// The version the page's own server reports, and what to do when it is known.
let mainVersion = "";
let redraw = () => {};
/** The server answered with its version (events.js). */
export function setMainVersion(v) {
  mainVersion = version(v);
  redraw();
}

/** Start listening to the program. `go` is for tests. */
export function initAppUpdate({ go = path => { location.href = path; } } = {}) {
  const card = document.getElementById("appupdate");
  const link = document.getElementById("appupdatelink");
  const line = document.getElementById("appupdatesaid");
  if (!card || !link || !line) return;
  let ready = "";
  let restarting = false;
  // Kept for this window only: the next time Job Hound is opened, it asks again.
  let later = "";
  try { later = sessionStorage.getItem(LATER_KEY) || ""; } catch { /* not kept */ }

  // This program's own version, when the page is another computer's.
  let here = "";
  let seen = "";
  try { seen = sessionStorage.getItem(SEEN_KEY) || ""; } catch { /* not kept */ }
  const pair = () => `${mainVersion} ${here}`;
  let offering = false;   // the card holds a waiting update, which comes first

  const drawVersions = () => {
    const both = document.getElementById("verhere"), one = document.getElementById("verline");
    const known = !!here && !!mainVersion;
    if (both && one) {
      both.textContent = known ? `Job Hound: main computer ${mainVersion}, this computer ${here}` : "";
      both.hidden = !known;
      one.hidden = known;
    }
    if (offering) return;
    const behind = known && olderThan(mainVersion, here) && seen !== pair();
    if (behind) card.innerHTML = behindCardHTML(mainVersion, here);
    card.hidden = !behind;
  };
  redraw = drawVersions;

  const restart = () => {
    restarting = true;
    for (const b of card.querySelectorAll("button")) b.disabled = true;
    line.textContent = "Restarting to update.";
    go(RESTART);
  };

  globalThis.__JH_UPDATES__ = msg => {
    if (!msg || typeof msg !== "object") return false;
    const answer = typeof msg.said === "string";
    if (restarting && !answer) return true;   // it is under way: leave the card as it is
    restarting = false;
    ready = version(msg.ready);
    here = msg.elsewhere === true ? version(msg.here) : "";
    if (answer) line.textContent = msg.said.slice(0, 400);
    link.hidden = false;
    link.textContent = ready ? `Restart to update to ${ready}` : "Check for updates";
    const show = !!ready && (msg.asked === true || later !== ready);
    offering = show;
    if (show) card.innerHTML = updateCardHTML(ready, notesLink(msg.notes), msg.elsewhere === true);
    card.hidden = !show;
    drawVersions();
    return true;
  };

  link.addEventListener("click", () => {
    if (ready) return restart();
    line.textContent = "Checking for updates.";
    go(CHECK);
  });
  card.addEventListener("click", e => {
    const what = e.target.closest("[data-update]")?.dataset.update;
    if (what === "restart") restart();
    if (what === "later") {
      later = ready;
      try { sessionStorage.setItem(LATER_KEY, later); } catch { /* not kept */ }
      offering = false;
      card.hidden = true;
      drawVersions();
      link.focus();
    }
    if (what === "seen") {
      seen = pair();
      try { sessionStorage.setItem(SEEN_KEY, seen); } catch { /* not kept */ }
      card.hidden = true;
      link.focus();
    }
  });
}
