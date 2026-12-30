// What Job Hound's AI calls used: one row per call and model, kept apart from
// the tasks table because that keeps only the last tasks, and this a year.
//
//   usage_tasks      what the task was, as it was named when it ran
//   usage_calls      the tokens of each call; all null when none were reported
//   usage_stretches  how far a plan's limit rose while tasks ran, and what
//                    those tasks cost: what domain/usage-estimate.mjs learns from
import { canonicalTime } from "./store.mjs";

export const KEEP_DAYS = 365;
const DAY = 86400000;
const text = (v, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const count = v => (Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{ now?: () => Date }} [opts]
 */
export function createUsageStore(db, { now = () => new Date() } = {}) {
  const q = {
    task: db.prepare("INSERT INTO usage_tasks (task_id, kind, company, role, started_at, state) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (task_id) DO NOTHING"),
    call: db.prepare(`INSERT INTO usage_calls (at, task_id, first, step, provider, plan, model, input, cached_input, cache_write, output, cost_usd, partial)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    state: db.prepare("UPDATE usage_tasks SET state = ?1 WHERE task_id = ?2 AND state <> ?1"),
    name: db.prepare("UPDATE usage_tasks SET company = ?, role = ? WHERE task_id = ? AND company = '' AND role = ''"),
    cut: db.prepare("UPDATE usage_tasks SET state = 'failed' WHERE state IN ('queued', 'running', 'waiting')"),
    calls: db.prepare("SELECT * FROM usage_calls WHERE task_id IN (SELECT task_id FROM usage_calls WHERE at >= ?) ORDER BY id"),
    between: db.prepare("SELECT * FROM usage_calls WHERE provider = ? AND at >= ? AND at <= ? ORDER BY id"),
    tasks: db.prepare("SELECT * FROM usage_tasks WHERE task_id IN (SELECT task_id FROM usage_calls WHERE at >= ?)"),
    recent: db.prepare("SELECT DISTINCT provider FROM usage_calls WHERE at >= ?"),
    stretch: db.prepare("INSERT INTO usage_stretches (at, provider, plan, kind, rise, cost_usd) VALUES (?, ?, ?, ?, ?, ?)"),
    stretches: db.prepare("SELECT provider, plan, kind, rise, cost_usd AS cost FROM usage_stretches ORDER BY id"),
    prune: ["usage_calls", "usage_stretches"].map(t => db.prepare(`DELETE FROM ${t} WHERE at < ?`)),
    pruneTasks: db.prepare("DELETE FROM usage_tasks WHERE task_id NOT IN (SELECT task_id FROM usage_calls)")
  };
  const iso = () => now().toISOString();
  const tx = fn => {
    db.exec("BEGIN IMMEDIATE");
    try { fn(); db.exec("COMMIT"); } catch (e) { try { db.exec("ROLLBACK"); } catch { /* ended already */ } throw e; }
  };
  const callOf = r => ({
    at: r.at, taskId: r.task_id, first: r.first === 1, step: r.step, provider: r.provider, plan: r.plan, model: r.model,
    counted: r.input !== null, input: r.input ?? 0, cachedInput: r.cached_input ?? 0, cacheWrite: r.cache_write ?? 0, output: r.output ?? 0,
    costUsd: r.cost_usd, partial: r.partial === 1
  });

  return {
    /** Record one call. `task` needs id, kind, job and createdAt; `models` is a driver's report (agent-runtime spend.mjs). */
    addCall({ task, step = "", provider, plan = "", models = [], partial = false }) {
      const at = iso();
      tx(() => {
        q.task.run(task.id, text(task.kind, 40), text(task.job?.company), text(task.job?.role), canonicalTime(task.createdAt) || at,
          // A cancelled task can end before its last session has said what it used.
          text(task.state, 20) || "running");
        const add = (m, i) => q.call.run(at, task.id, i === 0 ? 1 : 0, step, text(provider, 80), text(plan, 80), text(m?.model, 120),
          ...(m ? [count(m.input), count(m.cachedInput), count(m.cacheWrite), count(m.output)] : [null, null, null, null]),
          m && typeof m.costUsd === "number" && Number.isFinite(m.costUsd) && m.costUsd >= 0 ? m.costUsd : null, partial ? 1 : 0);
        if (models.length) models.forEach(add); else add(null, 0);
      });
    },
    setTaskState(id, state) { q.state.run(state, id); },
    /** A role found from its link has no name until the task has read it. */
    nameTask(id, { company, role }) { q.name.run(text(company), text(role), id); },
    /** Tasks that were under way when the server last stopped. */
    closeInterrupted() { q.cut.run(); },
    /** Every call of each task that made one since then: a task's total is whole even when it began earlier. */
    calls: since => q.calls.all(since).map(callOf),
    callsBetween: (provider, from, to) => q.between.all(provider, from, to).map(callOf),
    tasks: since => q.tasks.all(since).map(r => ({ id: r.task_id, kind: r.kind, company: r.company, role: r.role, at: r.started_at, state: r.state })),
    /** Those used in the last week. */
    recentProviders: () => q.recent.all(new Date(now().getTime() - 7 * DAY).toISOString()).map(r => r.provider),
    addStretch({ provider, plan, kind, rise, cost }) { q.stretch.run(iso(), provider, plan, kind, rise, cost); },
    stretches: () => q.stretches.all(),
    prune() {
      const old = new Date(now().getTime() - KEEP_DAYS * DAY).toISOString();
      tx(() => { for (const s of q.prune) s.run(old); q.pruneTasks.run(); });
    }
  };
}
