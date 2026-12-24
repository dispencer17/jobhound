import { esc, escRe } from "./util.js";

// General terms a job posting or an offer uses, whatever the field. The
// user's own terms (their field's acronyms) live in their setup (setup-store.js
// glossaryTerms) and are added to these by setUserTerms; one of theirs with
// the same name wins.
export const GLOSSARY = {
  "ITAR": "International Traffic in Arms Regulations — U.S. export-control law. These roles require U.S. person status (citizen, green-card holder, refugee/asylee).",
  "RSU": "Restricted Stock Unit — company equity that vests over time; for private firms, only sellable via tender offers or secondary markets.",
  "ESPP": "Employee Stock Purchase Plan — buying company stock through payroll, usually at a discount.",
  "PTO": "Paid time off — vacation, sick and personal days.",
  "OTE": "On-target earnings — base pay plus the bonus or commission paid when targets are met.",
  "COL": "Cost of Living — index vs U.S. average = 100.",
  "WLB": "Work-Life Balance.",
  "ATS": "Applicant tracking system — the software an employer posts jobs and takes applications through."
};

// The matcher: one regex over every term, longest first, matched against the
// text as written, before it is escaped. Matching the escaped text instead
// found a user's term "amp" or "lt" inside "&amp;" and "&lt;" and cut those
// apart. The text between matches and each match are escaped on their own,
// and inserted data-tip text is never scanned again, so a term inside another
// term's definition cannot inject a second tip into the attribute.
let terms = { ...GLOSSARY };
let termRe = null;

function rebuild() {
  const alts = Object.keys(terms).sort((a, b) => b.length - a.length).map(escRe);
  termRe = alts.length ? new RegExp("(?<![\\w-])(" + alts.join("|") + ")(?![\\w-])", "g") : null;
}
rebuild();

/** Use the user's own terms ([{ term, means }]) beside the general ones. */
export function setUserTerms(list) {
  const next = { ...GLOSSARY };
  for (const t of Array.isArray(list) ? list : []) {
    if (t && typeof t.term === "string" && t.term && typeof t.means === "string" && t.means) next[t.term] = t.means;
  }
  terms = next;
  rebuild();
}

/** Every term the help lists, as [term, meaning] pairs: the general ones, then the user's. */
export function glossaryEntries() { return Object.entries(terms); }

export function gloss(t) {
  if (!t) return "";
  const text = String(t);
  if (!termRe) return esc(text);
  let out = "", at = 0;
  for (const m of text.matchAll(termRe)) {
    out += esc(text.slice(at, m.index)) + `<span class="tip" tabindex="0" data-tip="${esc(terms[m[0]])}">${esc(m[0])}</span>`;
    at = m.index + m[0].length;
  }
  return out + esc(text.slice(at));
}

// What each built-in factor measures. A factor of the user's own carries its
// own note in the setup.
export const METHOD = {
  comp: "Estimated total comp vs the pay target in your 👤 Profile. Sources: posted ranges first, then levels.fyi ladders, Glassdoor percentiles and startup benchmarks.",
  rolefit: "How closely your background matches the posting's must-haves — scored by your agent against your profile and resume.",
  affordability: "Cost-of-living index vs U.S.=100 and vs your home city, plus the cost of housing the size you chose in Setup. Higher = more affordable. Source: BestPlaces, Zillow/Redfin.",
  schools: "Public district ratings (Niche/GreatSchools) plus private & charter options nearby. Higher = better.",
  airport: "Distance & hub quality of the nearest major airport. Higher = closer/better connected.",
  wlb: "Work-life balance from Glassdoor sub-ratings & review text. Higher = better balance / fewer forced long hours.",
  turnover: "Employee stability — higher = lower attrition / longer tenure. Source: Glassdoor/Comparably sentiment, reported departures.",
  pace: "How fast & engaging vs slow & bureaucratic. 10 = flat, high-autonomy, fast. Source: culture reviews & org structure.",
  mobility: "Speed of promotion / internal advancement for strong performers. Source: Glassdoor 'career opportunities'.",
  raise: "How well the employer supports a large comp jump by about year 3.",
  springboard: "Resume/brand value & how well it sets up future roles. Source: alumni-founder datasets, brand prestige.",
  startup: "How well skills learned equip you to found or join an early company in a high-demand industry."
};

export const METRIC_LABELS = {
  comp: "Compensation", rolefit: "Role fit", affordability: "Affordability", schools: "Schools",
  airport: "Airport", wlb: "Work-life balance", turnover: "Stability (low turnover)",
  pace: "Pace (non-bureaucratic)", mobility: "Upward mobility", raise: "Raise by year 3",
  springboard: "Springboard", startup: "Startup potential"
};

export const METHOD_MATCH = "Weighted average of this role's 1–10 sub-scores using your Priorities sliders, rescaled to 0–100. Tap ⚖ Priorities to adjust.";

// How factors are grouped on screen (the Priorities panel, the radar
// sections, the role's detail), in this order. `keys` are the built-in
// factors of each group; setup-store.js adds the user's own: a factor scored
// per city joins "Location & home", one scored per role joins "Yours".
export const GROUPS = [
  { key: "career", label: "Career & Compensation", color: "#7c93f9", keys: ["comp", "rolefit", "raise", "springboard", "startup", "mobility"] },
  { key: "location", label: "Location & home", color: "#f6ad55", keys: ["affordability", "schools", "airport"] },
  { key: "company", label: "Company & Culture", color: "#4fd1c5", keys: ["wlb", "turnover", "pace"] },
  { key: "yours", label: "Yours", color: "#b794f4", keys: [] }
];

// Priority presets: templates over the built-in factors only. Applying one
// leaves the weights of the user's own factors as they are.
export const PRESETS = {
  balanced: { comp: 8, rolefit: 8, wlb: 6, turnover: 4, pace: 4, mobility: 6, raise: 6, springboard: 8, startup: 6, affordability: 7, schools: 7, airport: 4 },
  location: { comp: 8, rolefit: 6, wlb: 8, turnover: 6, pace: 2, mobility: 4, raise: 6, springboard: 4, startup: 2, affordability: 9, schools: 8, airport: 6 },
  career:   { comp: 8, rolefit: 8, wlb: 6, turnover: 6, pace: 8, mobility: 8, raise: 8, springboard: 10, startup: 10, affordability: 4, schools: 4, airport: 4 },
  comp:     { comp: 10, rolefit: 6, wlb: 4, turnover: 4, pace: 4, mobility: 6, raise: 8, springboard: 6, startup: 4, affordability: 8, schools: 6, airport: 2 }
};

export const STATUSES = ["Not applied", "Researching", "Applied", "Phone screen", "Interview", "Offer", "Rejected", "Declined", "Saved"];
