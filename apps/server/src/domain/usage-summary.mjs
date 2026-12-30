// The Usage page's figures, from the recorded calls. Pure: everything it needs
// is handed to it.
import { priceCall } from "./usage-prices.mjs";

export const RANGES = Object.freeze([1, 7, 30, 90]);

/** The chart's columns, oldest first, in this computer's own time: 24 hours, or whole days ending today. */
export function bucketsFor(days, now) {
  const out = [];
  if (days === 1) {
    const hour = new Date(now); hour.setMinutes(0, 0, 0);
    // By the clock's milliseconds, so an hour that is skipped or repeated when the clocks change is right.
    for (let i = 23; i >= 0; i--) out.push(hour.getTime() - i * 3600000);
  } else {
    for (let i = days - 1; i >= 0; i--) out.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i).getTime());
  }
  return out;
}

const tokensOf = c => c.input + c.cachedInput + c.cacheWrite + c.output;
const TYPES = ["input", "cachedInput", "cacheWrite", "output"];
const zero = () => ({ cost: 0, tokens: 0, unpriced: 0 });   // unpriced: calls with no known price
const get = (map, key, make) => { if (!map.has(key)) map.set(key, make()); return map.get(key); };

/**
 * @param {object} a
 * @param {object[]} a.calls, a.tasks  core/usage-store.mjs calls() and tasks()
 * @param {number} a.days              one of RANGES
 * @param {Date} a.now
 * @param {(model: string) => number[] | null} a.rateFor  usage-prices.mjs
 * @param {(provider: string, plan: string, kind: string) => number | null} a.percentPerDollar
 * @param {{ id: string, name: string }[]} a.providers  in the order they are shown
 * @param {(step: string) => string} a.stepName
 * @param {(provider: string) => boolean} [a.cannotLearn]
 */
export function summarize({ calls, tasks, days, now, rateFor, percentPerDollar, providers: known, stepName, cannotLearn = () => false }) {
  const starts = bucketsFor(days, now);
  const from = starts[0], end = now.getTime();
  const nameOf = new Map(known.map(p => [p.id, p.name]));
  const buckets = starts.map(start => ({ start: new Date(start).toISOString(), ...zero(), by: {} }));
  const totals = {
    ...zero(), tasks: 0, input: 0, cachedInput: 0, cacheWrite: 0, output: 0, saved: 0, savedKnown: true,
    unpricedTokens: 0, uncounted: 0, calls: 0, byType: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, other: 0 }
  };
  const providers = new Map(), models = new Map(), perTask = new Map(), counted = new Set();
  const addTo = (o, cost, tokens) => { o.cost += cost || 0; o.tokens += tokens; if (cost === null) o.unpriced++; };

  for (const c of calls) {
    const { cost, byType, saved } = priceCall(c, c.counted ? rateFor(c.model) : null);
    const tokens = tokensOf(c);

    // The task's own account: all of its calls, also those before the range.
    const t = get(perTask, c.taskId, () => ({ parts: new Map(), steps: new Map() }));
    const part = get(t.parts, c.provider, () => ({ ...zero(), priced: true, counted: true, session: 0, weekly: 0 }));
    addTo(part, cost, tokens);
    if (!c.counted) part.counted = false;
    if (cost === null) part.priced = false;
    else for (const kind of ["session", "weekly"]) {
      const rate = percentPerDollar(c.provider, c.plan, kind);
      part[kind] = rate === null || part[kind] === null ? null : part[kind] + cost * rate;
    }
    const step = get(t.steps, `${c.step}\n${c.provider}\n${c.model}`, () => ({
      step: stepName(c.step), provider: c.provider, model: c.model, calls: 0, cost: 0, priced: true, counted: true, partial: false, input: 0, cachedInput: 0, cacheWrite: 0, output: 0
    }));
    if (c.first) step.calls++;
    step.cost += cost || 0;
    if (cost === null) step.priced = false;
    if (!c.counted) step.counted = false;
    if (c.partial) step.partial = true;
    for (const k of TYPES) step[k] += c[k];

    const at = Date.parse(c.at);
    if (!(at >= from)) continue;
    // A call stamped a moment ahead (the clock was set back) belongs to the last column.
    let i = starts.length - 1;
    while (i > 0 && at < starts[i]) i--;
    counted.add(c.taskId);
    addTo(buckets[i], cost, tokens);
    addTo(buckets[i].by[c.provider] ||= zero(), cost, tokens);
    addTo(totals, cost, tokens);
    if (c.first) totals.calls++;
    if (cost === null) totals.unpricedTokens += tokens;
    if (!c.counted) totals.uncounted++;
    for (const k of TYPES) totals[k] += c[k];
    for (const k of Object.keys(byType)) totals.byType[k] += byType[k];
    if (c.cachedInput) { if (saved === null) totals.savedKnown = false; else totals.saved += saved; }
    const p = get(providers, c.provider, () => ({ id: c.provider, name: nameOf.get(c.provider) || c.provider, ...zero(), tasks: new Set() }));
    addTo(p, cost, tokens);
    p.tasks.add(c.taskId);
    if (c.counted) {
      const m = get(models, `${c.provider}\n${c.model}`, () => ({ provider: c.provider, model: c.model, ...zero() }));
      addTo(m, cost, tokens);
    }
  }
  totals.tasks = counted.size;
  const order = id => { const i = known.findIndex(p => p.id === id); return i < 0 ? known.length : i; };

  return {
    days, hourly: days === 1, from: new Date(from).toISOString(), until: new Date(end).toISOString(),
    buckets, totals: { ...totals, saved: totals.savedKnown ? totals.saved : null, savedKnown: undefined },
    providers: [...providers.values()].map(p => ({ ...p, tasks: p.tasks.size })).sort((a, b) => order(a.id) - order(b.id)),
    models: [...models.values()].sort((a, b) => b.cost - a.cost || b.tokens - a.tokens),
    tasks: tasks.filter(t => perTask.has(t.id)).map(t => {
      const { parts, steps } = perTask.get(t.id);
      return {
        ...t,
        subs: [...parts].map(([id, p]) => ({
          id, name: nameOf.get(id) || id, tokens: p.counted || p.tokens ? p.tokens : null, cost: p.priced ? p.cost : null,
          cannotLearn: cannotLearn(id) === true, session: p.priced ? p.session : null, weekly: p.priced ? p.weekly : null
        })).sort((a, b) => order(a.id) - order(b.id)),
        steps: [...steps.values()].sort((a, b) => b.cost - a.cost || tokensOf(b) - tokensOf(a))
      };
    }).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  };
}
