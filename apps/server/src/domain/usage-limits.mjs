// How full the user's plans are: read when asked for, and around the tasks
// Job Hound runs, so that domain/usage-estimate.mjs has something to learn
// from. Readings run in the background: a task never waits for one, and one
// that fails only means there is nothing to learn from that task.
import { randomUUID } from "node:crypto";
import { HttpError } from "../http/util.mjs";
import { riseOf } from "./usage-estimate.mjs";

const REUSE_MS = 5 * 60000;     // for the page
const NEAR_MS = 15000;          // for a task that starts as another ends
const ACTIVE = new Set(["queued", "running", "waiting"]);
const KINDS = ["session", "weekly"];
const RESET_KEY = "usage-reset:", PLAN_KEY = "usage-plan:";

/** The window that counts everything on the plan, of a kind. */
const windowOf = (reading, kind) => reading?.windows?.find(w => w.kind === kind && w.scope === "all") || null;

/**
 * @param {object} deps
 * @param {object} deps.runtime  limits(id), useResetCredit(id, {requestId}), catalog(), providerNames()
 * @param {object} deps.usage    core/usage-store.mjs
 * @param {object} deps.store    getMeta / setMeta
 * @param {() => string[]} deps.inUse   the providers a task started now would use
 * @param {(call: object) => number | null} deps.costOf
 */
export function createUsageLimits({ runtime, usage, store, inUse, costOf, now = () => new Date(), log = () => {} }) {
  const kept = new Map();       // provider → its last reading, with checkedAt
  const busy = new Map();       // provider → the reading under way
  const resets = new Map();     // provider → the reset under way
  const active = new Map();     // task id → true
  let stretch = null;
  const stop = new AbortController();
  const can = typeof runtime?.limits === "function";

  function read(id, reuseMs = 0) {
    if (busy.has(id)) return busy.get(id);
    const had = kept.get(id);
    const age = had ? now().getTime() - Date.parse(had.checkedAt) : Infinity;
    if (age >= 0 && age <= reuseMs && reuseMs) return Promise.resolve(had);
    const p = (async () => runtime.limits(id, { signal: stop.signal }))()
      .catch(e => ({ supported: false, plan: "", windows: [], resetCredits: null, error: String(e?.message || "The limits could not be read.") }))
      .then(r => {
        // Never the time of the reading before, which is how a reset pressed on an old page is told apart.
        const at = Math.max(now().getTime(), had ? Date.parse(had.checkedAt) + 1 : 0);
        const reading = { ...r, checkedAt: new Date(at).toISOString() };
        kept.set(id, reading);
        try { if (r.supported && !stop.signal.aborted && store.getMeta(PLAN_KEY + id) !== r.plan) store.setMeta(PLAN_KEY + id, r.plan); }
        catch (e) { log(`usage: the plan could not be kept (${e?.message || e})`); }
        return reading;
      })
      .finally(() => busy.delete(id));
    busy.set(id, p);
    return p;
  }

  // ── Around the tasks ─────────────────────────────────────────────────────
  function open() {
    let ids = [];
    try { ids = [...new Set(inUse())]; } catch { /* nothing to learn from this one */ }
    stretch = { from: now().toISOString(), spoiled: false, before: new Map(ids.map(id => [id, read(id, NEAR_MS).then(reading => ({ reading, done: now().toISOString() }))])) };
  }

  async function close(s) {
    const to = now().toISOString();
    if (s.spoiled) return;
    for (const [id, asked] of s.before) {
      const { reading: before, done } = await asked;
      if (!before.supported || stop.signal.aborted) continue;
      const calls = usage.callsBetween(id, s.from, to);
      // A reading that came back after a call had ended may already count it:
      // the rise would look too small.
      if (!calls.length || calls[0].at < done) continue;
      const after = await read(id);
      if (!after.supported || after.plan !== before.plan || stop.signal.aborted) continue;
      const costs = calls.map(c => (c.partial ? null : costOf(c)));
      if (costs.includes(null)) continue;
      const cost = costs.reduce((a, b) => a + b, 0);
      if (!(cost > 0)) continue;
      for (const kind of KINDS) {
        const rise = riseOf(windowOf(before, kind), windowOf(after, kind));
        if (rise !== null) usage.addStretch({ provider: id, plan: before.plan, kind, rise, cost });
      }
    }
  }

  return {
    /** The engine's "task" event. */
    onTask({ id, state }) {
      if (!can || stop.signal.aborted) return;
      if (state === "running") {
        if (!active.size) open();
        active.set(id, true);
      } else if (state === "waiting") {
        // The user may be using the plan meanwhile.
        if (stretch) stretch.spoiled = true;
      } else if (!ACTIVE.has(state) && active.delete(id) && stretch) {
        // A cancelled session can report what it used after its task has ended.
        if (state === "cancelled") stretch.spoiled = true;
        if (active.size) return;
        const s = stretch;
        stretch = null;
        close(s).catch(e => log(`usage: nothing learned from the last task (${e?.message || e})`));
      }
    },

    /** The plan as last read, "" when it is not known. */
    planOf: id => store.getMeta(PLAN_KEY + id) || "",

    /** The last reading held no limit a task's share could be learned from. Not known (no reading yet) is false. */
    cannotLearn: id => { const r = kept.get(id); return r !== undefined && !KINDS.some(kind => windowOf(r, kind)); },

    /** Every provider that is on and installed, with its limits. Never rejects. */
    async all({ refresh = false } = {}) {
      if (!can) return [];
      let list = null;
      try { list = (await runtime.catalog())?.providers; } catch { /* asked one by one below */ }
      const names = runtime.providerNames();
      return Promise.all(names.filter(({ id }) => {
        const entry = Array.isArray(list) ? list.find(p => p?.id === id) : null;
        return !entry || (entry.enabled !== false && entry.status !== "not_installed" && entry.status !== "disabled");
      }).map(async ({ id, name }) => {
        const entry = Array.isArray(list) ? list.find(p => p?.id === id) : null;
        if (entry?.status === "auth_required") return { id, name, supported: false, plan: "", windows: [], resetCredits: null, error: `${name} isn't signed in.`, checkedAt: null };
        return { id, name, ...(await read(id, refresh ? 0 : REUSE_MS)) };
      }));
    },

    /**
     * Spend one banked reset. `checkedAt` is the reading the user saw when
     * they pressed: with any other, the page is old and nothing is spent. A
     * second press while one is under way gets that one's answer. The request
     * id is kept until an answer came, also over a restart, so trying again
     * after a lost answer cannot spend another.
     */
    useReset(id, checkedAt) {
      if (resets.has(id)) return resets.get(id);
      const reading = kept.get(id);
      if (!can || !reading || reading.checkedAt !== checkedAt) return Promise.reject(new HttpError(409, "The limits have changed since this page read them. Look at them again first."));
      if (!(reading.resetCredits?.count > 0)) return Promise.reject(new HttpError(409, "There is no reset to use."));
      const p = (async () => {
        const earlier = store.getMeta(RESET_KEY + id);
        const requestId = earlier || randomUUID();
        store.setMeta(RESET_KEY + id, requestId);
        let outcome;
        try { outcome = await runtime.useResetCredit(id, { requestId }); }
        catch (e) {
          // Refused before anything was sent: a new try is a new request. Not so
          // when an earlier try's answer is still missing: that one may have gone through.
          if (!earlier && (e?.kind === "config" || e?.kind === "not_installed")) store.setMeta(RESET_KEY + id, "");
          throw new HttpError(502, `${String(e?.message || "The reset could not be used.")} If you try again, no second reset is used.`);
        }
        store.setMeta(RESET_KEY + id, "");
        // A reading that was under way may show the limits before the reset.
        await busy.get(id);
        return { outcome, limits: await read(id) };
      })().finally(() => resets.delete(id));
      resets.set(id, p);
      return p;
    },

    close() { stop.abort(); }
  };
}
