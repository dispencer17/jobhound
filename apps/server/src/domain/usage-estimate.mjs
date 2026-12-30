// How much of a plan's limit one task used, as an estimate.
//
// A provider says only how full the whole plan is. So while Job Hound's tasks
// run, the rise of the limit is set against what those tasks cost at API
// prices, and that gives "percent per dollar" (domain/usage-limits.mjs takes
// the readings). Anything else done on the plan meanwhile makes the rise
// larger and never smaller, so a low sample is nearer the truth than an
// average one: the rate is the lower quartile of the latest samples.

export const RISE = 2;          // points of the limit that make one sample: readings can be whole numbers
export const NEEDED = 3;
export const LATEST = 20;

/** Stretches of one plan and kind of limit, oldest first → samples of percent per dollar. */
export function samplesFrom(stretches) {
  const out = [];
  let rise = 0, cost = 0;
  for (const s of stretches) {
    // Nothing of ours ran, or not in a way that can be priced: not our rise.
    if (!(s.cost > 0) || !(s.rise >= 0)) continue;
    rise += s.rise;
    cost += s.cost;
    if (rise >= RISE) { out.push(rise / cost); rise = cost = 0; }
  }
  return out;
}

/** → { rate, samples }: rate is null until there are enough samples. */
export function rateFrom(stretches) {
  const latest = samplesFrom(stretches).slice(-LATEST);
  const sorted = [...latest].sort((a, b) => a - b);
  return { rate: sorted.length >= NEEDED ? sorted[Math.floor((sorted.length - 1) / 4)] : null, samples: sorted.length };
}

/**
 * How far a limit rose between two readings of one plan, or null when they
 * cannot be compared: the window started again in between, or fell.
 */
export function riseOf(before, after) {
  if (!before || !after) return null;
  const a = Date.parse(before.resetsAt), b = Date.parse(after.resetsAt);
  // A window nobody has used yet starts with the first call: until then it has
  // no end, or one that moves with the clock.
  const fresh = before.usedPercent === 0;
  if (!fresh && !(Number.isFinite(a) ? Math.abs(a - b) <= 120000 : !Number.isFinite(b))) return null;
  // At the limit the figure stops, whatever is still used.
  if (after.usedPercent >= 100) return null;
  const rise = after.usedPercent - before.usedPercent;
  return rise >= 0 ? rise : null;
}
