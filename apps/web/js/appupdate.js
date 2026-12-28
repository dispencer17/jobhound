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
// What the program says: { ready, notes, said, asked }
//   ready   the version downloaded, checked and waiting, or ""
//   notes   the address of its "What's new" page, or ""
//   said    how what the user asked for went, in words ("" clears the line);
//           null when this is no answer: the program also speaks each time
//           the web view reports a page as loaded, which it does after an
//           address it caught, too
//   asked   the user asked just now, so "Later" no longer counts
import { esc } from "./util.js";

const RESTART = "/desktop/update-restart";
const CHECK = "/desktop/update-check";
const LATER_KEY = "jobdash_update_later";

const version = v => (typeof v === "string" && /^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(v) ? v : "");
const notesLink = u => (typeof u === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/tag\/v[\w.+-]+$/.test(u) ? u : "");

/** The card's inside, for a version that waits. */
export function updateCardHTML(ready, notes = "") {
  return `<p><b>Job Hound ${esc(ready)} is ready</b></p>
    <p>Restart to update. It takes about a minute, and your data stays as it is.</p>
    <div class="agrow"><button class="btn primary" type="button" data-update="restart">Restart now</button>
      <button class="btn" type="button" data-update="later">Later</button>
      ${notes ? `<a href="${esc(notes)}" target="_blank" rel="noopener">What's new</a>` : ""}</div>`;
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
    if (answer) line.textContent = msg.said.slice(0, 400);
    link.hidden = false;
    link.textContent = ready ? `Restart to update to ${ready}` : "Check for updates";
    const show = !!ready && (msg.asked === true || later !== ready);
    if (show) card.innerHTML = updateCardHTML(ready, notesLink(msg.notes));
    card.hidden = !show;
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
      card.hidden = true;
      link.focus();
    }
  });
}
