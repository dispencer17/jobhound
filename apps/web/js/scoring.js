import { activeFactors } from "./setup-store.js";

// Until the user chooses weights, every active factor weighs the same.
export const DEFAULT_WEIGHT = 5;

/** A factor's weight: the one chosen, else the equal default. Own keys only,
 *  so a factor named like an object property never reads the prototype. */
export function weightOf(weights, key) {
  if (weights && typeof weights === "object" && Object.hasOwn(weights, key)) {
    const n = Number(weights[key]);
    if (Number.isFinite(n)) return n;
  }
  return DEFAULT_WEIGHT;
}

// Per-role sub-scores live on j.scores; per-city ones on j.loc_.ls (shared by
// roles in the same metro). Merge for scoring/sorting.
export function allScores(j) {
  return { ...(j.scores || {}), ...(j.loc_?.ls || {}) };
}

/** One factor's 1–10 score on a role, or null when it has none. */
export function scoreOf(j, key) {
  const s = allScores(j);
  return Object.hasOwn(s, key) && Number.isFinite(s[key]) ? s[key] : null;
}

/**
 * Weighted average of the role's 1–10 sub-scores over the factors that are
 * on, rescaled 0–100. A factor with no score is left out of both sides. When
 * nothing counted (no score, or every scored factor weighted 0) the role is
 * not scored yet: null, never a 0 that reads as a poor match.
 */
export function matchPct(j, weights, factors = activeFactors()) {
  const s = allScores(j);
  let num = 0, den = 0;
  for (const f of factors) {
    if (!Object.hasOwn(s, f.key)) continue;
    const sc = Number(s[f.key]);
    if (!Number.isFinite(sc)) continue;
    const wt = weightOf(weights, f.key);
    num += sc * wt; den += wt;
  }
  return den ? Math.round((num / den) * 10) : null;
}

export function scoreColor(v) {
  return v >= 8 ? "var(--good)" : v >= 6 ? "var(--okay)" : v >= 4 ? "var(--bad)" : "var(--poor)";
}
