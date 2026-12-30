// How full the user's plan is, in one shape for every provider.
//
//   { supported, plan, windows, resetCredits, error }
//   windows       [{ id, kind, label, minutes, usedPercent, resetsAt, scope }]
//                 kind: "session" | "weekly" | "monthly" | "other"
//                 resetsAt: ISO time, or "" when the provider gives none
//                 scope: "all" counts everything on the plan; "model" only some models
//   resetCredits  { count, nextExpiresAt } | null
//
// The shapes read here follow T3 Code's readers of the same answers
// (MIT, Copyright (c) 2026 T3 Tools Inc.; see THIRD-PARTY-NOTICES.md).
// All of them may change without notice, so each field is checked on its own.

const SESSION = 5 * 60, WEEK = 7 * 24 * 60, MONTH = 30 * 24 * 60;
const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const isNumber = v => typeof v === "number" && Number.isFinite(v);
const percent = v => Math.min(100, Math.max(0, v));
const isoOf = v => {
  const ms = isNumber(v) ? (v > 0 ? v * 1000 : NaN) : typeof v === "string" && v ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : "";
};
const textOf = v => (typeof v === "string" ? v.trim().slice(0, 60) : "");

export const noLimits = (error = "") => ({ supported: false, plan: "", windows: [], resetCredits: null, error });

/** The Claude Agent SDK's usage answer (get_usage). */
export function claudeLimits(answer) {
  const r = answer?.rate_limits;
  if (answer?.rate_limits_available !== true || !isObject(r)) return noLimits("Claude reports no plan limits for this sign-in.");
  const windows = [];
  const add = (id, w, kind, label, minutes, scope) => {
    if (!isObject(w)) return;
    const used = isNumber(w.utilization_precise) && w.utilization !== 100 ? w.utilization_precise : w.utilization;
    if (isNumber(used)) windows.push({ id, kind, label, minutes, usedPercent: percent(used), resetsAt: isoOf(w.resets_at), scope });
  };
  add("five_hour", r.five_hour, "session", "Session", SESSION, "all");
  add("seven_day", r.seven_day, "weekly", "Weekly", WEEK, "all");
  for (const w of Array.isArray(r.model_scoped) ? r.model_scoped : []) {
    const name = textOf(w?.display_name);
    if (name) add(`weekly:${name}`, w, "weekly", `Weekly, ${name}`, WEEK, "model");
  }
  const extra = r.extra_usage;
  if (isObject(extra) && extra.is_enabled === true) {
    const used = isNumber(extra.used_credits) && isNumber(extra.monthly_limit) && extra.monthly_limit > 0
      ? extra.used_credits / extra.monthly_limit * 100 : extra.utilization;
    if (isNumber(used)) windows.push({ id: "monthly_spend", kind: "monthly", label: "Monthly spend", minutes: MONTH, usedPercent: percent(used), resetsAt: "", scope: "model" });
  }
  if (!windows.length) return noLimits("Claude's answer about its limits could not be read.");
  return { supported: true, plan: textOf(answer.subscription_type), windows, resetCredits: null, error: "" };
}

/** Codex app-server, account/rateLimits/read. */
export function codexLimits(answer) {
  const s = isObject(answer?.rateLimitsByLimitId?.codex) ? answer.rateLimitsByLimitId.codex : answer?.rateLimits;
  if (!isObject(s)) return noLimits("Codex's answer about its limits could not be read.");
  const plan = textOf(s.planType);
  const windows = [];
  // primary and secondary are positions, not lengths. Older versions leave
  // the length out: paid plans then have 5 hours and a week, free ones a month.
  const add = (id, w, fallback) => {
    if (!isObject(w) || !isNumber(w.usedPercent)) return;
    const minutes = isNumber(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : fallback;
    const [kind, label] = minutes >= MONTH ? ["monthly", "Monthly"] : minutes >= WEEK ? ["weekly", "Weekly"] : ["session", "Session"];
    windows.push({ id, kind, label, minutes, usedPercent: percent(w.usedPercent), resetsAt: isoOf(w.resetsAt), scope: "all" });
  };
  add("primary", s.primary, plan === "free" || plan === "go" ? MONTH : SESSION);
  add("secondary", s.secondary, WEEK);
  if (isObject(s.individualLimit) && isNumber(s.individualLimit.remainingPercent)) {
    windows.push({ id: "individual", kind: "monthly", label: "Monthly credits", minutes: MONTH, usedPercent: percent(100 - s.individualLimit.remainingPercent), resetsAt: isoOf(s.individualLimit.resetsAt), scope: "model" });
  }
  const c = answer.rateLimitResetCredits;
  let resetCredits = null;
  if (isObject(c) && isNumber(c.availableCount)) {
    const ends = (Array.isArray(c.credits) ? c.credits : []).filter(x => x?.status === "available" && isNumber(x.expiresAt)).map(x => x.expiresAt);
    resetCredits = { count: Math.max(0, Math.floor(c.availableCount)), nextExpiresAt: ends.length ? isoOf(Math.min(...ends)) : "" };
  }
  if (!windows.length) return noLimits("Codex reports no plan limits for this sign-in.");
  return { supported: true, plan, windows, resetCredits, error: "" };
}

const CODEX_OUTCOMES = Object.freeze({ reset: "reset", nothingToReset: "nothing_to_reset", noCredit: "no_credit", alreadyRedeemed: "already_used" });

/** account/rateLimitResetCredit/consume's answer → an outcome, or "" for one not known. */
export const codexResetOutcome = answer => (Object.hasOwn(CODEX_OUTCOMES, String(answer?.outcome)) ? CODEX_OUTCOMES[answer.outcome] : "");

const AGY_WINDOWS = Object.freeze({ "5h": ["session", "Session", SESSION], weekly: ["weekly", "Weekly", WEEK] });

/** What `agy usage --json` printed. Groups of models (Gemini, Claude and GPT) have limits of their own. */
export function antigravityLimits(stdout) {
  let answer;
  try { answer = JSON.parse(String(stdout)); } catch { answer = null; }
  const groups = answer?.status === "SUCCESS" ? answer.command?.data?.groups : null;
  if (!Array.isArray(groups)) return noLimits("Antigravity's answer about its limits could not be read.");
  const windows = [];
  for (const g of groups) {
    const family = textOf(g?.name).replace(/\s+models$/i, "") || "Antigravity";
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (!isNumber(b?.remaining_fraction) || !textOf(b.id)) continue;
      const [kind, name, minutes] = Object.hasOwn(AGY_WINDOWS, String(b.window)) ? AGY_WINDOWS[b.window] : ["other", textOf(b.name) || "Quota", 0];
      const resetsAt = isoOf(b.reset_time);
      windows.push({
        id: textOf(b.id), kind, label: `${name}, ${family}`, minutes, usedPercent: percent((1 - b.remaining_fraction) * 100),
        // One that has not started yet says 1970.
        resetsAt: resetsAt.startsWith("1970-") ? "" : resetsAt, scope: "model"
      });
    }
  }
  if (!windows.length) return noLimits("Google does not say how much is left for this account.");
  return { supported: true, plan: "", windows, resetCredits: null, error: "" };
}
