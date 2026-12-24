// Profile proposals — turning a pattern of decisions into one question.
//
// The app already asks about a SINGLE contradiction the moment it happens
// ("you kept a role paying under your floor — lower the floor?"). That handles
// one-offs. This file handles the other case: a user who keeps overriding the
// same setting without ever accepting the offer to change it, or whose accepts
// drift somewhere their profile never described.
//
// HARD RULE: this only ever PROPOSES. Job Hound never writes a threshold, a
// comp band, or a location into a user's profile on its own. Silent self-tuning
// was considered and rejected — its failure mode is good roles quietly ceasing
// to appear, with nothing to point at and no undo. A proposal the user ignores
// costs nothing; a wrong auto-edit costs them the search.
import { utcDay, toMs } from "./clock.mjs";
import { postingIdentity, reqKey } from "./boards.mjs";
import { jobIdFor } from "./search-prompts.mjs";

const MIN_EVIDENCE = 3; // consistent decisions before we say anything
// A proposal the user said no to is not filed again from the same evidence for
// this long. The evidence only grows, so without a pause the same question
// came back on the very next run.
export const DISMISSED_PROPOSAL_DAYS = 60;

const money = s => ((String(s || "").match(/\$?\s?\d[\d,]*(?:\.\d+)?\s*[kK]?/g) || [])
  .map(m => { let n = parseFloat(m.replace(/[$,\s]/g, "")); if (/k/i.test(m) || n < 1000) n *= 1000; return n; })
  .filter(n => n >= 20000 && n < 3000000));
const usd = n => "$" + Math.round(n / 1000) + "K";
// Settings are user-edited JSON. A list that arrives as an object or a string
// must read as "no entries", not throw and take the whole run down with it.
const listOf = v => (Array.isArray(v) ? v : []);
const textOf = v => (typeof v === "string" ? v : "");

/**
 * @param {{items:Array, proposals:Array}} decisions  settings.decisions
 * @param {object} profile                            settings.profile
 * @param {Date|number|(() => Date)} [now]            the clock; defaults to the wall clock
 * @returns {Array} new proposals to append (already de-duplicated against open ones)
 */
export function buildProposals(decisions, profile, now) {
  const items = listOf(decisions?.items).filter(d => d && d.decision === "accepted");
  const open = listOf(decisions?.proposals).filter(p => p && !p.decision);
  const out = [];
  const has = kind => open.some(p => p.kind === kind) || out.some(p => p.kind === kind);
  // The UTC day, as the app stamps it — see clock.mjs for why it
  // must not be the machine's local day.
  const today = utcDay(now);
  // The suggestions the user said no to lately, as "kind|change" keys.
  const since = toMs(now) - DISMISSED_PROPOSAL_DAYS * 86400000;
  const declined = new Set(listOf(decisions?.proposals)
    .filter(p => p && p.decision === "dismissed" && Date.parse(textOf(p.decidedAt) || textOf(p.filed)) >= since)
    .map(p => `${p.kind}|${changeOf(p.suggest)}`));
  const saidNo = (kind, suggest) => declined.has(`${kind}|${changeOf(suggest)}`);
  const push = p => { if (saidNo(p.kind, p.suggest)) return false; out.push(p); return true; };

  // ---- 1. Pay floor ----
  const floor = Number(profile?.target_total_comp_usd?.min) || 0;
  if (floor > 0 && !has("comp_floor")) {
    const under = items
      .map(d => ({ d, ns: money(d.salaryQuote || d.salary) }))
      .filter(x => x.ns.length && Math.max(...x.ns) < floor);
    if (under.length >= MIN_EVIDENCE) {
      const ceilings = under.map(x => Math.max(...x.ns));
      const lowest = Math.min(...ceilings);
      const suggested = Math.floor(lowest / 5000) * 5000;
      push({
        id: `pr-comp-${today}`,
        kind: "comp_floor",
        observation: `you've kept ${under.length} roles paying below your ${usd(floor)} floor — ` +
          under.slice(0, 3).map(x => `${x.d.company} (${usd(Math.max(...x.ns))})`).join(", "),
        question: `Lower your pay floor to ${usd(suggested)} so roles like these stop being filtered out?`,
        suggest: { path: "target_total_comp_usd.min", from: floor, to: suggested },
        filed: today, decision: null
      });
    }
  }

  // ---- 2. Match threshold ----
  const minFit = Number(profile?.run?.min_fit_to_add) || 6;
  if (!has("min_fit")) {
    const below = items.filter(d => Number.isFinite(d.rolefit) && d.rolefit < minFit);
    if (below.length >= MIN_EVIDENCE) {
      const lowest = Math.min(...below.map(d => d.rolefit));
      push({
        id: `pr-fit-${today}`,
        kind: "min_fit",
        observation: `you've kept ${below.length} roles scoring under your ${minFit}/10 threshold ` +
          `(lowest: ${lowest}/10 at ${below.find(d => d.rolefit === lowest)?.company || "—"})`,
        question: `Lower the threshold to ${lowest}/10 so these arrive in your list directly?`,
        suggest: { path: "run.min_fit_to_add", from: minFit, to: lowest },
        filed: today, decision: null
      });
    }
  }

  // ---- 3. A metro that keeps coming up ----
  const preferred = listOf(profile?.locations?.preferred);
  const prefs = preferred.map(textOf).filter(Boolean).map(s => s.toLowerCase());
  if (prefs.length && !has("location")) {
    const counts = new Map();
    for (const d of items) {
      const loc = String(d.loc || "").trim();
      if (!loc || loc === "—") continue;
      if (prefs.some(p => loc.toLowerCase().includes(p))) continue;
      counts.set(loc, (counts.get(loc) || 0) + 1);
    }
    const [metro, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] || [];
    if (metro && n >= MIN_EVIDENCE) {
      push({
        id: `pr-loc-${today}`,
        kind: "location",
        observation: `${n} of the roles you've kept are in ${metro}, which isn't on your locations list`,
        question: `Add ${metro} to the places you'd work?`,
        suggest: { path: "locations.preferred", from: preferred, to: [...preferred, metro] },
        filed: today, decision: null
      });
    }
  }

  // ---- 4. An avoid term that isn't really a hard no ----
  // Only terms longer than three letters are weighed: "IT" or "SAP" is inside
  // too many role titles to count as evidence. But the proposal's `to` is
  // written straight into the profile when the user says yes (the web app's
  // profile.js), so it is the WHOLE stored list minus the one term. The
  // script built it from the long terms alone, and accepting "drop Sales"
  // silently dropped every short term on the list as well.
  const stored = listOf(profile?.avoid);
  const avoid = stored.filter(a => textOf(a).length > 3);
  if (avoid.length && !has("avoid")) {
    for (const term of avoid) {
      const t = term.toLowerCase();
      const hits = items.filter(d => `${d.role} ${d.company} ${d.loc}`.toLowerCase().includes(t));
      if (hits.length >= MIN_EVIDENCE) {
        const filed = push({
          id: `pr-avoid-${today}`,
          kind: "avoid",
          observation: `“${term}” is on your avoid list, but you've kept ${hits.length} roles matching it`,
          question: `Drop “${term}” from your avoid list?`,
          suggest: { path: "avoid", from: stored, to: stored.filter(a => a !== term) },
          filed: today, decision: null
        });
        // One at a time — but a term the user just said to keep is no reason
        // to stay quiet about the next one.
        if (filed) break;
      }
    }
  }

  return out;
}

// What a suggestion would change, as text two proposals can be compared by:
// the new value for a number, or the entries added and removed for a list
// (so "add Milwaukee" is the same question whatever else the list held then).
function changeOf(suggest) {
  const from = suggest?.from;
  const to = suggest?.to;
  if (!Array.isArray(to)) return JSON.stringify(to ?? null);
  const was = Array.isArray(from) ? from : [];
  const name = v => JSON.stringify(typeof v === "string" ? v.trim().toLowerCase() : v);
  const added = to.filter(v => !was.some(w => name(w) === name(v))).map(name).sort();
  const removed = was.filter(v => !to.some(w => name(w) === name(v))).map(name).sort();
  return `+${added.join(",")}-${removed.join(",")}`;
}

/**
 * Ids and URLs the user has said no to — never surface these again.
 * A role's id is a hash of its link as written, so the same req found under
 * another form of its link has another id. The keys of the link are added
 * too: from the decision itself when it carries one, and from `jobs` (tracked
 * rows, deleted ones included, flat or as the store lists them) whose id was
 * dismissed. Check a URL against the result with isDismissed().
 * @param {{items:Array}} decisions  settings.decisions
 * @param {Array<object>} [jobs]
 * @returns {Set<string>}
 */
export function dismissedKeys(decisions, jobs = []) {
  const ids = new Set();
  const links = [];
  for (const d of listOf(decisions?.items)) {
    if (!d || d.decision !== "dismissed" || !d.id) continue;
    ids.add(d.id);
    for (const link of [d.link, d.url]) if (textOf(link)) links.push(link);
  }
  for (const j of listOf(jobs)) {
    const link = j?.payload?.link ?? j?.link;
    if (j && ids.has(j.id) && textOf(link)) links.push(link);
  }
  const out = new Set(ids);
  for (const link of links) {
    const identity = postingIdentity(link);
    const key = reqKey(link);
    if (identity) out.add(identity);
    if (key) out.add(key);
  }
  return out;
}

/**
 * Did the user say no to the role at `url`? By its id, by its link with the
 * tracking noise taken out, or by its req on the employer's board.
 * @param {Set<string>} keys  dismissedKeys()
 * @param {string} url
 */
export function isDismissed(keys, url) {
  if (!(keys instanceof Set) || !keys.size || !textOf(url)) return false;
  if (keys.has(jobIdFor(url))) return true;
  const identity = postingIdentity(url);
  const key = reqKey(url);
  return (!!identity && keys.has(identity)) || (!!key && keys.has(key));
}
