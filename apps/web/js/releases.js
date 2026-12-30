// The update history: what changed in each release of Job Hound, opened from
// "What's new" at the foot of the page. It is part of the app, so it works
// offline and nothing is fetched for it.
//
// Every release adds an entry at the top, with the date it comes out.
// apps/web-test/releases.test.mjs fails while the newest entry is not
// PRODUCT_VERSION (js/version.js).
import { esc } from "./util.js";
import { modal } from "./modals.js";

export const RELEASES = [
  {
    version: "0.5.0", date: "2026-12-30", title: "See what Job Hound uses",
    notes: [
      "Usage, under More, shows the cost and tokens of Job Hound's AI work over time.",
      "Limits shows how full your plans are and when they start again.",
      "By Task lists each task with its estimated part of your limit. Sort it by time, usage, task or subscription.",
      "A saved Codex limit reset can be used from Limits, on the computer Job Hound runs on. It always asks first.",
      "What's new, at the foot of the page, lists what changed in every version.",
      "Usage is counted from this version on. The estimates appear after a few tasks."
    ]
  },
  {
    version: "0.4.0", date: "2026-12-28", title: "Clearer on two computers",
    notes: [
      "A computer connected to your main one shows both versions at the foot of the page.",
      "When the main computer has an older version, a card says so and how to update it.",
      "An offered update says when it is for this computer only.",
      "Long flags in the list no longer run over the location and salary."
    ]
  },
  {
    version: "0.3.0", date: "2026-12-27", title: "Updates inside the app",
    notes: [
      "When a new version is ready, a card tells you, with Restart now and Later.",
      "Check for updates is at the foot of the page, as well as in the menu by the clock.",
      "Job Hound looks for a new version every four hours instead of once a day."
    ]
  },
  {
    version: "0.2.0", date: "2026-12-26", title: "A calmer look",
    notes: [
      "One list of roles, with plain wording and one accent colour.",
      "People keeps track of your contacts, and each role shows your way in.",
      "The map shows your roles, career pay and living costs.",
      "Hiring soon finds companies likely to hire before a job is posted.",
      "The app can connect to Job Hound running on another computer."
    ]
  },
  {
    version: "0.1.0", date: "2026-12-24", title: "The first version",
    notes: [
      "Job Hound finds roles, scores them on what matters to you, tailors your resume and fills in applications.",
      "It runs on your own computer, with the AI program you already have."
    ]
  }
];

const day = iso => new Date(`${iso}T12:00:00`).toLocaleDateString([], { year: "numeric", month: "long", day: "numeric" });

/** The history as HTML. `current` is the version in use, marked in the list. */
export function historyHTML(current) {
  return `<div class="relhead"><h2 id="modal-h">What's new</h2><button type="button" class="btn ghost sm" data-action="close-modal">Close</button></div>
    ${RELEASES.map(r => `<section class="rel"><p class="hint">${esc(r.version)}, <time datetime="${r.date}">${esc(day(r.date))}</time>${r.version === current ? " <b>Your version</b>" : ""}</p>
      <h3>${esc(r.title)}</h3><ul>${r.notes.map(n => `<li>${esc(n)}</li>`).join("")}</ul></section>`).join("")}`;
}

export function initReleases() {
  // The foot names the version of the Job Hound that serves this page.
  document.getElementById("whatsnewbtn")?.addEventListener("click", () =>
    modal(historyHTML(/\d+\.\d+\.\d+/.exec(document.getElementById("verline")?.textContent)?.[0])));
}
