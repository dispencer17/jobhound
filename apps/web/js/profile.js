// Search profile — friendly editor + the contradiction prompt system.
//
// TWO JOBS
// 1. openProfileModal() gives the profile a real UI. It used to be a raw JSON
//    textarea in the Agent panel, which is fine for the person who wrote the
//    schema and hostile to everyone else.
// 2. offerProfileUpdate() watches for the user's decisions contradicting their
//    own stated profile and offers to fix the profile. This matters because the
//    contradiction is the interesting signal: a user who keeps accepting roles
//    below their stated pay floor doesn't have a $95K floor, and every run that
//    scores against the stale number is quietly wrong.
//
// The agent NEVER edits these values on its own. It may propose (see
// renderProposals) and the user approves. Silent self-tuning was rejected
// deliberately: drift would show up only as good roles mysteriously not
// appearing, with no undo and nothing to point at.
import { getSetting, putSetting, updateSetting } from "./api.js";
import { modal, closeModal } from "./modals.js";
import { esc, emit, inTurn } from "./util.js";

const $ = id => document.getElementById(id);
// One change to a row at a time from this window (review.js uses the same
// turn names for `decisions`), each reading what the one before it saved.
const changeSetting = (key, change) => inTurn(`setting:${key}`, () => updateSetting(key, change));

export const DEFAULT_RUN = { min_fit_to_add: 6, bubble_band: 2, max_new_roles_per_run: 8 };

export const splitList = v => String(v || "").split(/[,;\n]/).map(s => s.trim()).filter(Boolean);
export const joinList = a => (Array.isArray(a) ? a : []).join(", ");
export const usd = n => (Number(n) > 0 ? "$" + Math.round(Number(n) / 1000) + "K" : "—");

/**
 * A list of places as typed → one entry per place. Semicolons and new lines
 * always part them; a comma does too, except before a two-letter state, which
 * stays with the city before it ("Riverbend, KS, remote" → two places).
 */
export function splitPlaces(v) {
  const out = [];
  for (const part of String(v || "").split(/[;\n]/)) {
    const first = out.length;              // a state never joins a place from another part
    for (const bit of part.split(",").map(s => s.trim()).filter(Boolean)) {
      const prev = out.length > first ? out[out.length - 1] : null;
      if (prev !== null && /^[A-Za-z]{2}$/.test(bit) && !/,\s*[A-Za-z]{2}$/.test(prev)) out[out.length - 1] = `${prev}, ${bit}`;
      else out.push(bit);
    }
  }
  return out;
}
/** Places written back for the form: semicolons, so each reads back as one place. */
export const joinPlaces = a => (Array.isArray(a) ? a : []).join("; ");

// ---------- citizenship and clearance ----------
// Asked, never assumed: some employers can hire only U.S. citizens, or need a
// security clearance. The answer is kept as profile.clearance (the tailoring
// step passes it on). "Rather not say" keeps nothing, so nothing is filtered
// on it. The setup walk-through asks the same question with these words.
export const CLEARANCE_QUESTION = "Are jobs that need U.S. citizenship or a security clearance open to you?";
export const CLEARANCE_CHOICES = Object.freeze([["yes", "Yes"], ["no", "No"], ["", "Rather not say"]]);

/** The stored answer: "yes", "no", or "" when there is none. */
export function clearanceChoice(p) {
  const c = p && typeof p === "object" ? p.clearance : null;
  if (c && typeof c === "object" && c.us_person === true) return "yes";
  if (c && typeof c === "object" && c.us_person === false) return "no";
  return "";
}

/**
 * The profile with this answer kept. The same answer as stored, or no answer
 * at all (undefined), changes nothing; "" (rather not say) removes it, and the
 * clearance entry with it when nothing else is in it.
 */
export function withClearance(p, choice) {
  if (choice !== "yes" && choice !== "no" && choice !== "") return p;
  if (choice === clearanceChoice(p)) return p;
  const out = { ...p };
  const cur = out.clearance && typeof out.clearance === "object" && !Array.isArray(out.clearance) ? { ...out.clearance } : {};
  if (choice === "yes") out.clearance = { ...cur, us_person: true, itar_eligible: true };
  else if (choice === "no") out.clearance = { ...cur, us_person: false, itar_eligible: false };
  else {
    delete cur.us_person;
    delete cur.itar_eligible;
    if (Object.values(cur).some(v => v !== "" && v !== null && v !== undefined)) out.clearance = cur;
    else delete out.clearance;
  }
  return out;
}

/** The three choices as radio buttons (`name` and ids start with `prefix`). */
export function clearanceRadiosHTML(prefix, choice) {
  const id = v => `${prefix}${v === "yes" ? "Yes" : v === "no" ? "No" : "Skip"}`;
  return CLEARANCE_CHOICES.map(([v, label]) =>
    `<label class="check" for="${id(v)}"><input type="radio" name="${prefix}" id="${id(v)}" value="${v}"${choice === v ? " checked" : ""}> ${esc(label)}</label>`).join("");
}

/** Which of those radio buttons is checked: "yes", "no", "", or undefined when none is. */
export function checkedClearance(prefix, get = id => document.getElementById(id)) {
  for (const [v] of CLEARANCE_CHOICES) {
    if (get(`${prefix}${v === "yes" ? "Yes" : v === "no" ? "No" : "Skip"}`)?.checked === true) return v;
  }
  return undefined;
}

// Pay given by the hour ("$35/hr", "25-30 an hour", "$22 hourly"). Read as
// thousands it would be a year's pay of $35K; it is a year at full time.
const HOURLY = /\/\s*h(?:r|our)?\b|\b(?:per|an|a)\s+(?:hr|hour)\b|\bhourly\b/i;
export const HOURS_A_YEAR = 2080;

/** The amounts of a year's pay in some text, in dollars, smallest first ("70-90k" → [70000, 90000]). */
export function parseMoney(v) {
  const s = String(v || "");
  const hourly = HOURLY.test(s);
  const nums = (s.match(/\d[\d,.]*\s*k?/gi) || []).map(m => {
    const k = /k$/i.test(m.trim());
    let n = parseFloat(m.replace(/[,\s]/g, "").replace(/k$/i, ""));
    if (hourly && !k && n < 1000) n *= HOURS_A_YEAR;
    else if (k || n < 1000) n *= 1000;
    return Math.round(n);
  }).filter(n => n >= 10000 && n < 5000000);
  return nums.sort((a, b) => a - b);
}

// Pull comparable numbers out of a stored salary string or a verbatim quote.
function salaryNums(job) {
  return parseMoney(job.salaryQuote || job.salary || "");
}

// ---------- the stored profile ----------
// The profile lives in Job Hound on the user's computer (settings "profile"),
// where every search reads it. Saves go through api.js: a save made here
// always lands. Changes built on what is stored use updateSetting, which reads
// the row as it is now and saves only over that same row (if it changed
// meanwhile, the change is made again on the newer one), so nothing written
// meanwhile (on another device, or by Job Hound's searches into `decisions`)
// is undone.

/** The search profile, or null when there is none or Job Hound can't be reached. */
export async function getProfile() {
  try { return await getSetting("profile"); } catch { return null; }
}

// ============================================================
// 1. The editor
// ============================================================
function editorHTML(p) {
  const pay = p.target_total_comp_usd || {};
  const loc = p.locations || {};
  const run = { ...DEFAULT_RUN, ...(p.run || {}) };
  return `<h2>👤 Your search profile</h2>
  <p class="hint">This is what your agent matches roles against every run. Plain language is fine — be specific where it matters to you and leave the rest blank.</p>

  <div class="pfsec"><h3>What you're looking for</h3>
    <label class="noteslabel" for="pfTitles">Job titles</label>
    <p class="hint">The agent searches for these. Comma-separated.</p>
    <textarea class="edit" id="pfTitles" rows="2" placeholder="operations analyst, project coordinator">${esc(joinList(p.target_titles))}</textarea>

    <label class="noteslabel" for="pfSkills">Key skills</label>
    <p class="hint">Used to spot a good match even when the title is unusual.</p>
    <textarea class="edit" id="pfSkills" rows="2" placeholder="budgeting, scheduling, spreadsheets, vendor management">${esc(joinList(p.core_skills))}</textarea>

    <label class="noteslabel" for="pfInd">Industries</label>
    <input class="edit" id="pfInd" value="${esc(joinList(p.industries))}" placeholder="healthcare, logistics, education">
  </div>

  <div class="pfsec"><h3>Where</h3>
    <label class="noteslabel" for="pfLocs">Places you'd work</label>
    <p class="hint">Cities or metros, separated by semicolons or commas. Add "remote" if that counts.</p>
    <textarea class="edit" id="pfLocs" rows="2" placeholder="the cities you'd work in, and remote if it counts">${esc(joinPlaces(loc.preferred))}</textarea>
    <label class="noteslabel" for="pfHome">Where you live now</label>
    <p class="hint">City and state. The cost of living in each role's city is compared with it. Optional.</p>
    <input class="edit" id="pfHome" value="${esc(typeof p.based_in === "string" ? p.based_in : "")}" placeholder="your city, two-letter state" autocomplete="address-level2">
    <label class="check" for="pfMove"><input type="checkbox" id="pfMove"${p.open_to_relocation === false ? "" : " checked"}> I'd move for the right role</label>
    <label class="noteslabel" for="pfLocNote">Anything else about location</label>
    <input class="edit" id="pfLocNote" value="${esc(loc.constraints || "")}" placeholder="would relocate for the right role; no more than 20% travel">
  </div>

  <div class="pfsec"><h3>Citizenship and clearance</h3>
    <fieldset class="pfask"><legend>${esc(CLEARANCE_QUESTION)}</legend>
      <div class="pfradios">${clearanceRadiosHTML("pfClear", clearanceChoice(p))}</div>
      <p class="hint">Optional. Some employers can only hire U.S. citizens or people who hold a clearance. With “Rather not say”, nothing is kept and nothing is filtered on it.</p>
    </fieldset>
  </div>

  <div class="pfsec"><h3>Pay</h3>
    <p class="hint">Total compensation you're targeting. The agent scores every role against this — and tells you when a role you liked falls outside it.</p>
    <div class="pfgrid">
      <div><label for="pfMin">Floor</label><input class="edit" id="pfMin" value="${pay.min ? usd(pay.min) : ""}" placeholder="$60K"></div>
      <div><label for="pfTgt">Target</label><input class="edit" id="pfTgt" value="${pay.target ? usd(pay.target) : ""}" placeholder="$75K"></div>
      <div><label for="pfMax">Stretch</label><input class="edit" id="pfMax" value="${pay.max ? usd(pay.max) : ""}" placeholder="$90K"></div>
    </div>
  </div>

  <div class="pfsec"><h3>Hard nos</h3>
    <label class="noteslabel" for="pfAvoid">Skip anything matching</label>
    <textarea class="edit" id="pfAvoid" rows="2" placeholder="night shifts, commission-only pay, 10+ years required">${esc(joinList(p.avoid))}</textarea>
  </div>

  <div class="pfsec"><h3>How picky should the agent be?</h3>
    <div class="pfgrid3">
      <div>
        <label for="pfMinFit">Add roles matching at least</label>
        <input class="edit" id="pfMinFit" type="number" min="1" max="10" value="${run.min_fit_to_add}">
        <p class="hint">out of 10</p>
      </div>
      <div>
        <label for="pfBubble">Ask you about anything within</label>
        <input class="edit" id="pfBubble" type="number" min="0" max="5" value="${run.bubble_band}">
        <p class="hint">points below that — these land in <b>Needs your input</b> instead of being dropped</p>
      </div>
      <div>
        <label for="pfMaxNew">Max new roles per run</label>
        <input class="edit" id="pfMaxNew" type="number" min="1" max="25" value="${run.max_new_roles_per_run}">
        <p class="hint">keeps a busy week manageable</p>
      </div>
    </div>
  </div>

  <div class="pfsec"><h3>Anything else worth knowing</h3>
    <label class="noteslabel" for="pfNotes">Notes for your agent</label>
    <textarea class="edit" id="pfNotes" rows="3" placeholder="e.g. a shorter commute matters more to me than a bigger title">${esc(p.notes || "")}</textarea>
  </div>

  <div id="pferr" role="alert" style="color:var(--bad);font-size:13px;margin-top:8px"></div>
  <div class="modalactions">
    <button class="btn ghost" data-action="close-modal">Cancel</button>
    <button class="btn primary" id="pfSave">Save profile</button>
  </div>`;
}

export async function openProfileModal() {
  const stillShown = modal('<h2>👤 Your search profile</h2><p class="hint">Loading…</p>');
  let p;
  try { p = (await getSetting("profile")) || {}; }
  catch (err) {
    if (!stillShown()) return;
    // Not a blank form: saving one would replace the real profile with it.
    modal(`<h2>👤 Your search profile</h2>
      <p>Couldn't load your profile: ${esc(err?.message || String(err))}</p>
      <div class="modalactions"><button class="btn primary" data-action="close-modal">Close</button></div>`);
    return;
  }
  if (!stillShown()) return;   // closed (or replaced) while loading
  if (typeof p !== "object" || Array.isArray(p)) p = {};
  if (p.skipped_wizard) p = {};
  modal(editorHTML(p));
  renderProposals();

  $("pfSave").addEventListener("click", async () => {
    const min = parseMoney($("pfMin").value)[0] || 0;
    const tgt = parseMoney($("pfTgt").value)[0] || 0;
    const max = parseMoney($("pfMax").value)[0] || 0;
    const titles = splitList($("pfTitles").value);
    if (!titles.length) { $("pferr").textContent = "At least one job title is needed — it's what the agent searches for."; return; }
    const locs = splitPlaces($("pfLocs").value);
    const move = $("pfMove").checked;
    const next = withClearance({
      ...p,
      based_in: String($("pfHome").value ?? "").trim(),
      ...(typeof move === "boolean" ? { open_to_relocation: move } : {}),
      target_titles: titles,
      core_skills: splitList($("pfSkills").value),
      industries: splitList($("pfInd").value),
      locations: {
        ...(p.locations || {}),
        preferred: locs.filter(l => !/^remote$/i.test(l)),
        constraints: $("pfLocNote").value.trim() ||
          (locs.some(l => /remote/i.test(l)) ? "remote OK" : (p.locations?.constraints || ""))
      },
      target_total_comp_usd: {
        min, max,
        target: tgt || (min && max ? Math.round((min + max) / 2) : (min || max || 0))
      },
      avoid: splitList($("pfAvoid").value),
      run: {
        min_fit_to_add: Math.max(1, Math.min(10, Number($("pfMinFit").value) || DEFAULT_RUN.min_fit_to_add)),
        bubble_band: Math.max(0, Math.min(5, Number($("pfBubble").value) || 0)),
        max_new_roles_per_run: Math.max(1, Math.min(25, Number($("pfMaxNew").value) || DEFAULT_RUN.max_new_roles_per_run))
      },
      notes: $("pfNotes").value.trim()
    }, checkedClearance("pfClear"));
    delete next.skipped_wizard;
    $("pfSave").disabled = true;
    try {
      await putSetting("profile", next);
      closeModal();
      emit("profile-saved", next);
    } catch (err) {
      $("pfSave").disabled = false;
      $("pferr").textContent = "Couldn't save: " + (err.message || String(err));
    }
  });
}

// ============================================================
// 2. Contradiction prompts
// ============================================================
// Compare one accepted role against the stated profile. Returns the conflicts
// worth surfacing, each with a concrete one-tap fix.
export function findConflicts(entry, profile, job) {
  const out = [];
  if (!profile) return out;
  const pay = profile.target_total_comp_usd || {};
  const run = { ...DEFAULT_RUN, ...(profile.run || {}) };

  const nums = job ? salaryNums(job) : parseMoney(entry.salaryQuote || entry.salary || "");
  const ceiling = nums.length ? nums[nums.length - 1] : 0;
  if (pay.min > 0 && ceiling > 0 && ceiling < pay.min) {
    // Round down to the nearest 5K under the accepted ceiling.
    const suggested = Math.floor(ceiling / 5000) * 5000;
    out.push({
      kind: "comp_floor",
      title: "This pays less than your floor",
      detail: `You kept a role topping out at ${usd(ceiling)}, but your profile says you won't go below ${usd(pay.min)}.`,
      question: `Lower your pay floor to ${usd(suggested)}?`,
      apply: p => ({ ...p, target_total_comp_usd: { ...p.target_total_comp_usd, min: suggested } }),
      keepLabel: `Keep ${usd(pay.min)}`
    });
  }

  const fit = entry.rolefit;
  if (fit != null && fit < run.min_fit_to_add) {
    out.push({
      kind: "min_fit",
      title: "This scored below your match threshold",
      detail: `You kept a ${fit}/10 match, but the agent only adds roles at ${run.min_fit_to_add}/10 or better.`,
      question: `Drop your threshold to ${fit}/10 so roles like this come through automatically?`,
      apply: p => ({ ...p, run: { ...DEFAULT_RUN, ...(p.run || {}), min_fit_to_add: fit } }),
      keepLabel: `Keep ${run.min_fit_to_add}/10`
    });
  }

  const prefs = (profile.locations?.preferred || []).map(s => s.toLowerCase());
  const loc = String(entry.loc || "").toLowerCase();
  if (prefs.length && loc && loc !== "—" && !prefs.some(pl => loc.includes(pl) || pl.includes(loc.split(",")[0].trim()))) {
    const metro = String(entry.loc || "").trim();
    out.push({
      kind: "location",
      title: "That's somewhere new",
      detail: `${esc(metro)} isn't on your list of places you'd work.`,
      question: `Add ${esc(metro)} to your locations?`,
      apply: p => ({
        ...p,
        locations: {
          ...(p.locations || {}),
          preferred: [...new Set([...(p.locations?.preferred || []), metro])]
        }
      }),
      keepLabel: "Leave my list alone"
    });
  }

  const avoid = (profile.avoid || []).filter(a => a && a.length > 3);
  const hay = `${entry.role} ${entry.company} ${entry.loc}`.toLowerCase();
  const hit = avoid.find(a => hay.includes(a.toLowerCase()));
  if (hit) {
    out.push({
      kind: "avoid",
      title: "This matches a hard no",
      detail: `Your avoid list has “${esc(hit)}”, and you kept this one anyway.`,
      question: `Remove “${esc(hit)}” from your avoid list?`,
      apply: p => ({ ...p, avoid: (p.avoid || []).filter(a => a !== hit) }),
      keepLabel: "Keep avoiding it"
    });
  }
  return out;
}

// Show one prompt per accept. If several things conflict we ask about the most
// consequential (pay first) and stay quiet about the rest — a wall of questions
// after a single tap is how people learn to dismiss dialogs without reading.
export async function offerProfileUpdate(entry, job) {
  let profile;
  try { profile = await getSetting("profile"); } catch { return; }
  if (!profile || typeof profile !== "object" || profile.skipped_wizard) return;

  const conflicts = findConflicts(entry, profile, job);
  if (!conflicts.length) return;
  const c = conflicts[0];

  modal(`<h2>${esc(c.title)}</h2>
    <p>${c.detail}</p>
    <p class="hint" style="margin-top:10px">Your agent uses these numbers to decide what's worth showing you. Keeping them accurate means fewer near-misses land in <b>Needs your input</b> — and fewer good roles get filtered out before you see them.</p>
    <p style="margin-top:12px"><b>${c.question}</b></p>
    ${conflicts.length > 1 ? `<p class="hint">(${conflicts.length - 1} other difference${conflicts.length > 2 ? "s" : ""} noted — you can adjust everything in 👤 Profile.)</p>` : ""}
    <div class="modalactions">
      <button class="btn ghost" id="pcKeep">${esc(c.keepLabel)}</button>
      <button class="btn primary" id="pcApply">Yes, update it</button>
    </div>`);

  $("pcKeep").addEventListener("click", closeModal);
  $("pcApply").addEventListener("click", async () => {
    $("pcApply").disabled = true;
    try {
      await changeSetting("profile", fresh => c.apply(fresh && typeof fresh === "object" ? fresh : profile));
      closeModal();
      emit("profile-saved");
    } catch (err) {
      $("pcApply").disabled = false;
      $("pcErr")?.remove();
      $("pcApply").closest(".modalactions")?.insertAdjacentHTML("beforebegin",
        `<p class="hint" id="pcErr" style="color:var(--bad)">Not saved: ${esc(err?.message || String(err))}</p>`);
    }
  });
}

// ============================================================
// 3. Agent-filed proposals
// ============================================================
// The per-decision prompt above catches one-offs. The agent also watches for
// PATTERNS across runs (three accepts below the floor, say) and files a
// proposal into settings.decisions.proposals. Same rule: it proposes, the user
// decides. Rendered at the top of the profile editor.
/** decisions payload with proposal `id` marked decided; null when it is no longer there. */
export function withProposalDecided(d, id, decision, day) {
  const cur = d && typeof d === "object" && !Array.isArray(d) ? d : {};
  const list = Array.isArray(cur.proposals) ? [...cur.proposals] : [];
  const idx = list.findIndex(x => x && x.id === id);
  if (idx < 0) return null;
  list[idx] = { ...list[idx], decision, decidedAt: day };
  return { ...cur, proposals: list };
}

async function renderProposals() {
  let props = [];
  try {
    const d = await getSetting("decisions");
    props = (Array.isArray(d?.proposals) ? d.proposals : []).filter(p => p && !p.decision);
  } catch { return; }
  if (!props.length) return;
  const host = document.querySelector("#modalbox h2");
  if (!host) return;
  const html = props.slice(0, 3).map((p, i) => `
    <div class="pfprop" data-i="${i}">
      <div class="pfpropbody">
        <b>Your agent noticed:</b> ${esc(p.observation || "")}
        <div class="pfpropq">${esc(p.question || "Update your profile to match?")}</div>
      </div>
      <div class="pfpropacts">
        <button class="btn tiny primary" data-prop-apply="${i}">Update</button>
        <button class="btn tiny ghost" data-prop-dismiss="${i}">No thanks</button>
      </div>
    </div>`).join("");
  host.insertAdjacentHTML("afterend", `<div class="pfprops">${html}</div>`);

  const resolve = async (i, decision) => {
    const target = props[i];
    try {
      // Job Hound files proposals into this row itself: change it as it is now.
      await changeSetting("decisions", d =>
        withProposalDecided(d, target.id, decision, new Date().toISOString().slice(0, 10)) ?? undefined);
      if (decision === "accepted" && target.suggest?.path) {
        await changeSetting("profile", fresh =>
          applyPath(fresh && typeof fresh === "object" ? fresh : {}, target.suggest.path, target.suggest.to));
        emit("profile-saved");
      }
    } catch { /* leave it queued for next time */ }
    document.querySelector(`.pfprop[data-i="${i}"]`)?.remove();
  };
  document.querySelectorAll("[data-prop-apply]").forEach(b =>
    b.addEventListener("click", () => resolve(Number(b.dataset.propApply), "accepted")));
  document.querySelectorAll("[data-prop-dismiss]").forEach(b =>
    b.addEventListener("click", () => resolve(Number(b.dataset.propDismiss), "dismissed")));
}

// "target_total_comp_usd.min" → set that nested key, without mutating the input.
function applyPath(obj, path, value) {
  const parts = String(path).split(".");
  const out = { ...obj };
  let cur = out;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = { ...(cur[parts[i]] || {}) };
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return out;
}
