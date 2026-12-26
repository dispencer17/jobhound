import { esc, copyText, COPY_UNAVAILABLE, rowFocus } from "./util.js";
import { glossaryEntries } from "./glossary.js";
import { activeFactors, getSetup } from "./setup-store.js";

const overlay = () => document.getElementById("overlay");
const box = () => document.getElementById("modalbox");

// ---------- the dialog ----------
// One dialog at a time (#modalbox on #overlay, role="dialog" aria-modal).
// It is named by its first heading (aria-labelledby), Tab and Shift+Tab stay
// inside it, and when it closes the focus goes back to what had it before it
// opened, so a keyboard or screen reader user is not dropped at the top of
// the page.
let opener = null;      // what had the focus when the dialog opened
let guard = null;       // called once if another dialog replaces the one open now
let trapping = false;

const FOCUSABLE = "a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])";

/**
 * Where Tab should go so the focus stays in the dialog: `list` is what can
 * take the focus inside it, in order; `active` has it now; `back` is Shift;
 * `inside` says `active` is in the dialog (a heading that took the focus,
 * say: from there the browser's own order is right).
 * → the element to focus, or null to let the browser move on by itself.
 */
export function trapTab(list, active, back, inside = false) {
  if (!list.length) return null;
  const first = list[0], last = list[list.length - 1];
  if (!list.includes(active)) return inside ? null : back ? last : first;
  if (back && active === first) return last;
  if (!back && active === last) return first;
  return null;
}

function onTrapKey(e) {
  if (e.key !== "Tab" || !overlay().classList.contains("open")) return;
  const b = box();
  // What is shown: a hidden control (a file input behind its button, say) has no boxes.
  const shown = el => !el.hidden && (typeof el.getClientRects !== "function" || el.getClientRects().length > 0);
  const list = [...(b.querySelectorAll(FOCUSABLE) || [])].filter(shown);
  const active = document.activeElement;
  const inside = !!active && typeof b.contains === "function" && b.contains(active);
  const to = trapTab(list, active, !!e.shiftKey, inside);
  if (!to) return;
  e.preventDefault();
  to.focus();
}

// The first heading names the dialog; one with no id is given one.
function labelled(html) {
  const m = /<h2\b([^>]*)>/.exec(html);
  if (!m) return { html, id: "" };
  const has = /\sid="([^"]+)"/.exec(m[1]);
  if (has) return { html, id: has[1] };
  return { html: html.slice(0, m.index) + `<h2 id="modal-h"${m[1]}>` + html.slice(m.index + m[0].length), id: "modal-h" };
}

/**
 * Whoever opened the dialog that is open now can ask to hear if another one
 * replaces it (the walk-through keeps its step that way). `fn` runs once,
 * before the new dialog's HTML goes in, so the old one can still be read.
 * Closing the dialog, or opening another, forgets it.
 */
export function onModalReplaced(fn) { guard = typeof fn === "function" ? fn : null; }

// `wide` gives panels with tables and previews more room; every call resets
// it, so one wide dialog doesn't leave the next one wide too.
//
// Returns stillShown(): false once this dialog was closed or replaced. A
// dialog that loads something asks it before drawing the rest, so one the user
// closed while it said "Loading…" doesn't come back.
let shown = 0;
let refocus = null;     // finds the opener's row again when a redraw replaced it
let pending = null;     // settles the confirmation that is open, however it goes away
const settle = () => { const f = pending; pending = null; if (f) f(); };
// The page behind a dialog takes no clicks and is not read out.
const setBehind = inert => document.querySelectorAll?.("body > *:not(.overlay):not(.toast):not(.agtoast):not(script)")
  ?.forEach(x => { x.inert = inert; });
export function modal(html, { wide = false } = {}) {
  const g = guard;
  guard = null;
  if (g) { try { g(); } catch { /* the new dialog opens anyway */ } }
  const b = box();
  settle();                                    // a dialog replacing a confirmation cancels it
  const ov = overlay();
  if (!ov.classList.contains("open")) { opener = document.activeElement || null; refocus = rowFocus(opener); }
  const named = labelled(String(html));
  b.className = "modal" + (wide ? " wide" : "");
  b.innerHTML = named.html;
  if (named.id) b.setAttribute("aria-labelledby", named.id); else b.removeAttribute("aria-labelledby");
  ov.classList.add("open");
  setBehind(true);
  if (!trapping && typeof document.addEventListener === "function") { document.addEventListener("keydown", onTrapKey); trapping = true; }
  const f = b.querySelector("input:not([type=hidden]):not([type=radio]):not([type=checkbox]),textarea,select,button");
  if (f) f.focus();
  const mine = ++shown;
  return () => mine === shown;
}
export function closeModal() {
  guard = null;
  shown++;
  overlay().classList.remove("open");
  box().innerHTML = "";
  setBehind(false);
  const back = opener, find = refocus;
  opener = refocus = null;
  if (back && back.isConnected !== false && typeof back.focus === "function") back.focus({ preventScroll: true });
  else if (back) find?.();                     // the row was redrawn or removed meanwhile
  settle();
}

// Resolves false however it is dismissed: Cancel, Escape, the backdrop, or
// another dialog taking its place.
export function confirmModal(title, message, confirmLabel = "Confirm") {
  return new Promise(resolve => {
    modal(`<h2>${esc(title)}</h2><p>${esc(message)}</p>
      <div class="modalactions">
        <button class="btn ghost" data-action="close-modal">Cancel</button>
        <button class="btn primary" id="confirmok">${esc(confirmLabel)}</button>
      </div>`);
    let ok = false;
    pending = () => resolve(ok);
    box().querySelector("#confirmok").addEventListener("click", () => { ok = true; closeModal(); });
  });
}

export function alertModal(title, message) {
  modal(`<h2>${esc(title)}</h2><p>${esc(message)}</p>
    <div class="modalactions"><button class="btn primary" data-action="close-modal">OK</button></div>`);
}

// Save the current sliders as a named preset. Typing an existing name updates
// that preset (the datalist makes the existing names one keystroke away).
export function savePresetModal(existing, max) {
  const names = (existing || []).map(p => `<option value="${esc(p.name)}"></option>`).join("");
  const n = (existing || []).length;
  modal(`<h2>Save preset</h2>
    <label class="noteslabel" for="presetName">Preset name</label>
    <input class="edit" id="presetName" list="presetNames" maxlength="32" autocomplete="off">
    <datalist id="presetNames">${names}</datalist>
    <p class="hint" id="presetErr" role="alert"></p>
    ${n ? `<p class="hint">Using an existing name replaces that preset.</p>` : ""}
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Cancel</button>
      <button class="btn primary" id="presetSave">Save preset</button>
    </div>`);
}

export function importModal() {
  modal(`<h2>Import data</h2>
    <p>Load a previously exported file, or paste JSON below — either a full export (<code>{"jobs":[…],"weights":{…}}</code>) or an array of job objects from a research chat.</p>
    <label class="filebtn btn">Choose .json file <input type="file" id="impfile" accept=".json,application/json" hidden></label>
    <p class="hint" id="impfilename"></p>
    <textarea id="imp" rows="9" placeholder='{"jobs":[…],"weights":{…}}  — or —  [ {job}, {job} ]'></textarea>
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Cancel</button>
      <button class="btn primary" id="impgo">Import</button>
    </div>`);
}

export function helpModal() {
  // The general terms and the user's own (from their setup).
  const gloss = glossaryEntries().map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("");
  modal(`<h2>Help and glossary</h2>
    <ol class="steps">
      <li><b>Agent</b><span class="d">Under <b>AI providers &amp; models</b>, choose the AI program your agent uses (Claude Code, OpenAI's Codex or Google's Antigravity). It runs on your own plan. Upload your resume and CV as .docx, set how often it searches, and choose what it asks before applying.</span></li>
      <li><b>Profile</b><span class="d">Titles, skills, places and pay the agent searches for, and what to skip.</span></li>
      <li><b>Priorities</b><span class="d">Weight each factor from 0 to 10. Match is the average of a role's 1–10 scores under those weights, out of 100.</span></li>
      <li><b>Apply with agent</b><span class="d">Tailors your documents, fills in the form in a browser on your computer, and waits for your approval before submitting. It only uses facts from your documents and answers.</span></li>
      <li><b>Needs your input</b><span class="d">Questions, documents to review, filled forms to approve, and roles the agent couldn't decide on.</span></li>
      <li><b>Your phone or another computer</b><span class="d">In Agent, on the computer Job Hound runs on, switch on <b>Phones and other computers</b> and choose <b>Pair a device</b>. On a phone, scan the QR code, or open the address and enter the 6-digit code. On another computer with Job Hound, choose <b>Connect to another computer…</b> in the menu of its icon by the clock.</span></li>
    </ol>
    <p class="hint">Job Hound runs on your own computer: your roles, documents and settings stay there, and nothing needs an account. Your agent works there too, so anything you ask for while Job Hound is closed waits until it is open. Check pay and posting status on the employer's page before you act on them.</p>
    <h3 style="margin-top:20px">Glossary</h3>
    <dl class="gloss">${gloss}</dl>
    <div class="modalactions"><button class="btn primary" data-action="close-modal">Close</button></div>`);
}

// The context line comes from the user's own search profile — this prompt used
// to carry one user's background and pay target for every account.
function promptContext(p) {
  if (!p || p.skipped_wizard) return "<one or two lines about your background, what matters to you, and your target pay>";
  const pay = p.target_total_comp_usd || {};
  const k = n => "$" + Math.round(n / 1000) + "K";
  const bits = [
    p.headline || (p.target_titles || []).slice(0, 3).join(" / "),
    (p.core_skills || []).length ? `Key skills: ${p.core_skills.slice(0, 8).join(", ")}` : "",
    p.notes || "",
    pay.min || pay.max ? `Target total comp ${pay.min ? k(pay.min) : ""}${pay.min && pay.max ? "-" : ""}${pay.max ? k(pay.max) : ""}` : ""
  ].filter(Boolean);
  if (!bits.length) return promptContext(null);
  return bits.join(". ").replace(/\.\./g, ".") + ".";
}

// The city the cost of living is compared with: the first part of where the
// user lives (profile.based_in, "Springfield, IL" → "Springfield"), or none.
function homeCity(p) {
  const b = p && typeof p.based_in === "string" ? p.based_in.trim() : "";
  return b.split(",")[0].trim();
}

// What "higher is better" means for the factors that are not obvious.
const HIGHER_MEANS = { wlb: "more balance", turnover: "more stable", pace: "faster/less bureaucratic", affordability: "cheaper" };

/**
 * The copy-paste research prompt, built from the setup: the factors that are
 * on (a factor the user scores by hand is never asked for), the housing they
 * research, their own places and the city they live in. Examples use a
 * made-up metro so no one's own city is in them.
 */
export function researchPrompt(profile, setup = getSetup(), factors = activeFactors()) {
  const researched = factors.filter(f => f.kind !== "manual");
  const role = researched.filter(f => f.scope === "role");
  const metro = researched.filter(f => f.scope === "metro");
  const on = key => metro.some(f => f.key === key);
  const { bedrooms: br, tenure } = setup.housing;
  const home = homeCity(profile);
  const places = setup.custom.filter(c => c.kind === "place" && on(c.key));

  // The location text fields, in the order the shapes below are given.
  const housingFields = on("affordability") ? ["col", ...(tenure !== "buy" ? ["rent"] : []), ...(tenure !== "rent" ? ["buy"] : [])] : [];
  const textFields = [...housingFields, ...metro.filter(f => f.key !== "affordability").map(f => f.key)];
  const shapes = [];
  if (housingFields.includes("col")) shapes.push(`  "col":     "COL 88.4 (US=100)${home ? `; -2% vs ${home} 90.2` : ""} — BestPlaces Jul 2026"`);
  if (housingFields.includes("rent")) shapes.push(`  "rent":    "${br}BR median $1,650/mo — Columbus metro, Zillow Jun 2026"`);
  if (housingFields.includes("buy")) shapes.push(`  "buy":     "${br}BR median $330K; ~$2,200/mo PITI @6.6% — Redfin Jun 2026"`);
  if (on("schools")) shapes.push(`  "schools": "Upper Arlington Schools, Niche A+ / GreatSchools 9 of 10"`);
  if (on("airport")) shapes.push(`  "airport": "CMH 7 mi / 12 min; ~45 nonstop destinations"`);
  for (const c of places) {
    const also = c.also ? `, plus the distance to "${c.also.look_for}" (${c.also.label})` : "";
    const site = c.site ? ` Look it up on ${c.site}.` : "";
    shapes.push(`  "${c.key}": the nearest one of: "${c.look_for}" (${c.label})${also}, written as "<name>, 3.1 mi / 9 min${c.also ? `; ${c.also.label} 24 mi` : ""}".${site}`);
  }

  const guide = [...role, ...metro].filter(f => HIGHER_MEANS[f.key]).map(f => `${f.key}=${HIGHER_MEANS[f.key]}`);
  if (places.length) guide.push(`${places.map(c => c.key).join("/")}=closer`);
  const why = ["comp", ...metro.map(f => f.key)].map(k => `"${k}":{"note":"","src":""}`).join(",");

  const loc = metro.length
    ? `\n "loc_":{${textFields.map(k => `"${k}":""`).join(",")},\n   "ls":{${metro.map(f => `"${f.key}":1-10`).join(",")}}},`
    : "";
  const locRules = metro.length ? `

The "loc_" strings are DATA FIELDS, not commentary. Each must carry a real, sourced figure and the month it is from, under 80 characters. Copy these shapes exactly:
${shapes.join("\n")}
Never write "near the U.S. average", "broadly mid-market", "attainable", "good schools" or anything else that has no number in it — these fields sit side by side in a comparison table, and a sentence true of every metro ranks nothing. All comparison and judgement goes in the matching "why" note${housingFields.length ? ` (affordability covers ${housingFields.join("/")})` : ""}, which is what the tooltip shows. If you cannot source a figure, leave that field "" rather than filling it with an impression.` : "";

  return `I'm tracking jobs in a dashboard. Research this posting and return ONE JSON object (no prose) matching this schema so I can import it. Use public sources; estimate where needed and note it in "fit".

PASTE JOB LINK HERE: <url>

Context about me: ${promptContext(profile)}

Schema:
{"company":"","role":"","loc":"City, ST","link":"","salary":"","level":"","itar":false,"color":"#3b5bdb",
 "tech":["interview-prep skills"],"fit":"1-3 sentence fit assessment for my background",
 "equity":"stock/options/bonus notes",
 "scores":{${role.map(f => `"${f.key}":1-10`).join(",")}},${loc}
 "why":{${why}}}

Score guide: higher=better for every field${guide.length ? ` (${guide.join(", ")})` : ""}.${locRules}`;
}

export function researchPromptModal(profile) {
  const tmpl = researchPrompt(profile);
  modal(`<h2>Research prompt</h2><p>Paste this into a chat with the AI you use, with a job link. Bring the JSON back with More, Import data.</p>
    <textarea id="tmpl" rows="12" readonly>${esc(tmpl)}</textarea>
    <p class="hint" id="copynote" role="status"></p>
    <div class="modalactions">
      <button class="btn ghost" data-action="close-modal">Close</button>
      <button class="btn primary" id="copytmpl">Copy</button>
    </div>`);
  const btn = box().querySelector("#copytmpl");
  btn.addEventListener("click", async () => {
    const field = document.getElementById("tmpl");
    const copied = await copyText(field.value, { field });
    if (copied) btn.textContent = "Copied";
    const note = document.getElementById("copynote");
    if (note) note.textContent = copied ? "" : COPY_UNAVAILABLE;
  });
}

export { copyText, COPY_UNAVAILABLE };
