// The parts of the Usage page put together: what is recorded (core/usage-store),
// prices, limits, and the estimate. app.mjs makes one and puts it on ctx.
import path from "node:path";
import { createUsageStore } from "../core/usage-store.mjs";
import { currentTask } from "../tasks/scope.mjs";
import { createPrices, priceCall } from "./usage-prices.mjs";
import { createUsageLimits } from "./usage-limits.mjs";
import { rateFrom, NEEDED } from "./usage-estimate.mjs";
import { bucketsFor, summarize } from "./usage-summary.mjs";
import { STEPS } from "../pipelines/llm.mjs";

const ENDED = new Set(["done", "failed", "cancelled"]);
const FIRST_PRICES_MS = 4000;     // the first page waits this long for the price list, no more

export function createUsage({ db, paths, runtime, store, engine, fetch, now, log, inUse }) {
  const records = createUsageStore(db, { now });
  records.closeInterrupted();
  records.prune();
  const prices = createPrices({ file: path.join(paths.root, "model-prices.json"), fetch, now, log });
  const costOf = call => priceCall(call, prices.rateFor(call.model)).cost;
  const limits = createUsageLimits({
    runtime, usage: records, store, costOf, now, log,
    // What is chosen, and what was used lately: with nothing chosen the runtime picks.
    inUse: () => [...inUse(), ...records.recentProviders()]
  });
  let closed = false;
  // Recording is never the task's business: whatever goes wrong is a line in the log.
  const quietly = fn => { if (closed) return; try { fn(); } catch (e) { log(`usage: could not be recorded (${e?.message || e})`); } };

  engine.on("task", summary => quietly(() => {
    if (ENDED.has(summary.state)) {
      const made = engine.get(summary.id)?.result?.job;
      if (made) records.nameTask(summary.id, made);
    }
    records.setTaskState(summary.id, summary.state);
    limits.onTask(summary);
  }));

  // plan and kind → rate, for one page: a hundred tasks ask for the same few.
  function rates() {
    const all = records.stretches(), seen = new Map();
    const find = (provider, plan, kind) => {
      const key = [provider, plan, kind].join("\n");
      if (!seen.has(key)) seen.set(key, rateFrom(all.filter(s => s.provider === provider && s.plan === plan && s.kind === kind)));
      return seen.get(key);
    };
    // A call made before the plan was first read is taken to be on the plan read since.
    return (provider, plan, kind) => find(provider, plan || limits.planOf(provider), kind).rate;
  }

  return {
    limits, records, prices,
    /** What the model layer calls when a session ends (pipelines/llm.mjs). */
    record({ step, provider, models, partial }) {
      const task = currentTask();
      if (!task) return;
      quietly(() => records.addCall({ task, step, provider, plan: limits.planOf(provider), models, partial }));
      prices.refresh();
    },
    async summary(days) {
      const since = new Date(bucketsFor(days, now())[0]).toISOString();
      const calls = records.calls(since);
      if (calls.length) {
        const fetched = prices.refresh();
        if (!prices.ready) { let t; await Promise.race([fetched, new Promise(r => { t = setTimeout(r, FIRST_PRICES_MS); })]); clearTimeout(t); }
      }
      return {
        ...summarize({
          calls, tasks: records.tasks(since), days, now: now(), rateFor: prices.rateFor, percentPerDollar: rates(),
          cannotLearn: limits.cannotLearn,
          providers: typeof runtime?.providerNames === "function" ? runtime.providerNames() : [],
          stepName: s => (Object.hasOwn(STEPS, s) ? STEPS[s] : "Other")
        }),
        samplesNeeded: NEEDED
      };
    },
    close() { closed = true; limits.close(); prices.close(); }
  };
}
