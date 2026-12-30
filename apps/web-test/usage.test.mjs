// The Usage page as drawn (js/usageview.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtTokens, fmtUsd, fmtEstimate, fmtWait, fmtShare, smoothPath, paceOf, sortTasks, firstDir, tasksHTML, limitsHTML, overviewHTML, pageHTML, taskName, tipHTML } from "../web/js/usageview.js";

const sub = (o = {}) => ({ id: "claude", name: "Claude", tokens: 100, cost: 1, session: 4, weekly: 1, ...o });
const task = (id, o = {}) => ({ id, kind: "tailor", company: "Beta Foods", role: "Engineer", at: `2026-12-08T0${id}:00:00.000Z`, state: "done", subs: [sub()], steps: [], ...o });
const ids = (list, key, dir = firstDir(key)) => sortTasks(list, { key, dir }).map(t => t.id).join("");
const BAD = `<img src=x onerror="1">`;

test("figures are short, and an estimate never looks like a reading", () => {
  assert.deepEqual([0, 999, 1000, 1234, 210000, 999999, 1.3e6].map(fmtTokens), ["0", "999", "1K", "1.23K", "210K", "1M", "1.3M"]);
  assert.deepEqual([0, 0.001, 1234.5].map(fmtUsd), ["$0.00", "<$0.01", "$1,234.50"]);
  assert.deepEqual([null, 0, 0.04, 0.5, 4, 19.4].map(fmtEstimate), ["–", "<0.1%", "<0.1%", "≈0.5%", "≈4%", "≈19%"]);
  assert.deepEqual([30e3, 90 * 60e3, 50 * 3600e3].map(fmtWait), ["1m", "1h 30m", "2d 2h"]);
  assert.equal(fmtShare(1), "100%");
});

test("tasks sort by recent, usage, task and sub; those with no percentage come last, by tokens, both ways", () => {
  const list = [
    task("1", { kind: "search", company: "", subs: [sub({ weekly: 3 })] }),
    task("2", { subs: [sub({ weekly: null, tokens: 5 })] }),
    task("3", { subs: [sub({ id: "codex", name: "Codex", weekly: 0.5 })] }),
    task("4", { kind: "apply", subs: [sub({ weekly: null, tokens: 50 })] })
  ];
  assert.equal(ids(list, "when"), "4321");
  assert.equal(ids(list, "when", 1), "1234");
  assert.equal(ids(list, "weekly"), "1342");
  assert.equal(ids(list, "weekly", 1), "3142");
  assert.equal(ids(list, "task"), "4132");
  assert.equal(ids(list, "sub"), "4213");
  assert.equal(ids([task("1", { subs: [sub({ weekly: 1 }), sub({ weekly: 9 })] }), task("2", { subs: [sub({ weekly: 5 })] })], "weekly"), "12", "two subscriptions are not added: the larger one counts");
});

test("a row names its task, says how it ended, and opens to its steps", () => {
  const step = { step: "Rewording", provider: "claude", model: "m1", calls: 2, cost: 1, priced: true, counted: true, partial: true, input: 10, cachedInput: 0, cacheWrite: 0, output: 5 };
  const u = { days: 7, tasks: [task("1", { state: "failed", steps: [step] })] };
  const shut = tasksHTML(u, { key: "when", dir: -1 }, new Set());
  assert.match(shut, /Tailor resume · Beta Foods/);
  assert.match(shut, /<em>Failed<\/em>/);
  assert.match(shut, /aria-sort="descending"/);
  assert.doesNotMatch(shut, /Rewording/);
  const open = tasksHTML(u, { key: "when", dir: -1 }, new Set(["1"]));
  assert.match(open, /Rewording/);
  assert.match(open, /cut off/);
  assert.equal(taskName({ kind: "search", company: "" }), "Search");
});

test("until something was learned the list says when percentages come, and a silent subscription is named", () => {
  const html = tasksHTML({ days: 7, tasks: [task("1", { subs: [sub({ session: null, weekly: null, tokens: null })] })] }, { key: "when", dir: -1 }, new Set());
  assert.match(html, /appear after a few more tasks/);
  assert.match(html, /Claude didn&#39;t report tokens|Claude didn't report tokens/);
  assert.doesNotMatch(tasksHTML({ days: 7, tasks: [task("1")] }, { key: "when", dir: -1 }, new Set()), /few more tasks/);
});

const NOW = Date.parse("2026-12-08T10:00:00Z");
const win = (o = {}) => ({ id: "5h", kind: "session", label: "Session", minutes: 300, usedPercent: 40, resetsAt: "2026-12-08T12:30:00Z", scope: "all", ...o });
const prov = (o = {}) => ({ id: "codex", name: "Codex", supported: true, plan: "pro", windows: [win()], resetCredits: null, error: "", checkedAt: "2026-12-08T09:56:00Z", ...o });

test("a limit shows what is left, the even pace and when it resets", () => {
  assert.deepEqual(paceOf(win(), NOW), { left: 50, word: "Below an even pace" });
  assert.equal(paceOf(win({ usedPercent: 80 }), NOW).word, "Ahead of an even pace");
  assert.equal(paceOf(win({ resetsAt: "" }), NOW), null);
  const html = limitsHTML({ providers: [prov()], canReset: true }, NOW);
  assert.match(html, /60% left/); assert.match(html, /Resets in 2h 30m/); assert.match(html, /Checked 4 minutes ago/);
  assert.doesNotMatch(html, /Use reset/);
});

test("a reset is offered only when one is saved, and only on the computer", () => {
  const providers = [prov({ resetCredits: { count: 2, nextExpiresAt: "2026-12-30T12:00:00Z" } })];
  assert.match(limitsHTML({ providers, canReset: true }, NOW), /data-us="reset" data-v="codex">Use reset/);
  assert.match(limitsHTML({ providers, canReset: true }, NOW, "codex"), /disabled>Using it/);
  assert.doesNotMatch(limitsHTML({ providers, canReset: false }, NOW), /data-us="reset"/);
  assert.doesNotMatch(limitsHTML({ providers: [prov({ resetCredits: { count: 0, nextExpiresAt: "" } })], canReset: true }, NOW), /data-us="reset"/);
});

const usage = (o = {}) => ({
  days: 7, hourly: false, buckets: Array.from({ length: 7 }, (_, i) => ({ start: new Date(2026, 11, 2 + i).toISOString(), cost: i, tokens: i * 10, by: i ? { claude: { cost: i, tokens: i * 10 } } : {} })),
  totals: { cost: 21, tokens: 210, tasks: 2, input: 100, cachedInput: 60, cacheWrite: 0, output: 50, saved: 1, unpriced: 0, calls: 3, byType: { input: 10, cachedInput: 1, cacheWrite: 0, output: 10, other: 0 } },
  providers: [{ id: "claude", name: "Claude", cost: 21, tokens: 210, tasks: 2 }], models: [{ provider: "claude", model: "m1", cost: 21, tokens: 210, priced: true }], tasks: [], ...o
});

test("cost and tokens draw their totals, chart and tables, with no broken number", () => {
  for (const metric of ["cost", "tokens"]) for (const by of ["model", "time"]) {
    const html = overviewHTML(usage(), metric, by);
    assert.doesNotMatch(html, /NaN|undefined|Infinity/);
    assert.match(html, metric === "cost" ? /\$21\.00/ : />210</);
  }
  const none = usage(); none.totals = { ...none.totals, cost: 0, unpriced: 3, byType: {} };
  none.buckets.forEach(b => { b.cost = 0; b.by = {}; });
  const html = overviewHTML(none, "cost", "model");
  assert.match(html, /Unpriced/); assert.doesNotMatch(html, /NaN|undefined/);
});

test("use with no known price never reads as free", () => {
  const u = usage(), last = u.buckets[6];
  Object.assign(last, { cost: 0, unpriced: 1 }); Object.assign(last.by.claude, { cost: 0, unpriced: 1 });
  u.totals.unpricedTokens = 5010;
  assert.match(tipHTML(u, "cost", 6), /Unpriced/);
  assert.match(overviewHTML(u, "cost", "time"), /<td class="r">Unpriced<\/td>/);
  assert.match(overviewHTML(u, "cost", "time"), /5\.01K tokens have no known price/);
});

test("percentages are not promised for a subscription whose limits can't be read", () => {
  const none = sub({ session: null, weekly: null, cannotLearn: true });
  const html = tasksHTML({ days: 7, tasks: [task("1", { subs: [none] })] }, { key: "when", dir: -1 }, new Set());
  assert.doesNotMatch(html, /few more tasks/); assert.match(html, /can't read a session or weekly limit for Claude/);
});

test("the line keeps between its points", () => {
  const ys = [...smoothPath([{ x: 0, y: 10 }, { x: 1, y: 10 }, { x: 2, y: 0 }, { x: 3, y: 10 }]).matchAll(/,(-?[\d.]+)/g)].map(m => Number(m[1]));
  assert.ok(Math.min(...ys) >= 0 && Math.max(...ys) <= 10);
});

test("names from postings and programs are shown as text", () => {
  const all = [
    tasksHTML({ days: 7, tasks: [task("1", { id: `"${BAD}`, company: BAD, role: BAD, subs: [sub({ name: BAD, tokens: null })], steps: [{ step: BAD, model: BAD, provider: BAD, input: 0 }] })] }, { key: "when", dir: -1 }, new Set([`"${BAD}`])),
    limitsHTML({ providers: [prov({ id: BAD, name: BAD, plan: BAD, windows: [win({ label: BAD })] }), prov({ supported: false, error: BAD })], canReset: true }, NOW),
    overviewHTML(usage({ providers: [{ id: BAD, name: BAD, cost: 1, tokens: 1, tasks: 1 }], models: [{ provider: BAD, model: BAD, cost: 1, tokens: 1 }] }), "cost", "model")
  ];
  for (const html of all) assert.doesNotMatch(html, /<img/);
});

test("the page says what went wrong, and the range is not offered on Limits", () => {
  const s = { tab: "limits", days: 7, by: "model", sort: { key: "when", dir: -1 }, open: new Set(), usage: null, limits: null, loading: false, error: "Can't reach Job Hound.", note: "", resetting: "", now: new Date(NOW) };
  const html = pageHTML(s);
  assert.match(html, /reach Job Hound/); assert.doesNotMatch(html, /Past 24h|Loading…/);
  assert.match(pageHTML({ ...s, tab: "tasks", error: "" }), /Past 24h/);
});
