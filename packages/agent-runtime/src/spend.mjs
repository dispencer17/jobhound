// What one session used, in one shape for every provider.
//
// A driver calls `onSpend({ partial, models })` once for each session it
// started, however that session ended: tokens are used up by a call that fails
// or is cancelled too, and such a call has no return value to carry them.
//
//   models   [{ model, input, cachedInput, cacheWrite, output, costUsd }]
//            Counts that do not overlap: `input` is what was neither read from
//            nor written to the cache, `output` includes reasoning. costUsd is
//            what the provider itself says, or null.
//            [] when the provider reported no counts.
//   partial  the session was cut off, so there may be more than is counted.

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const count = v => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
const isCount = v => typeof v === "number" && Number.isFinite(v) && v >= 0;
const total = m => m.input + m.cachedInput + m.cacheWrite + m.output;

/**
 * Claude. `modelUsage` on the result is the SDK's field for accounting: every
 * model call of the session, by model. Without a result (cancelled, timed out)
 * what the assistant messages seen so far carried is added up instead.
 * @param {object | null} result  the SDK result message, if one arrived
 * @param {Map<string, { model: string, usage: object }>} [seen]  by message id
 */
export function claudeSpend(result, seen = new Map()) {
  if (isObject(result?.modelUsage)) {
    const models = Object.entries(result.modelUsage).filter(([, u]) => isObject(u)).map(([model, u]) => ({
      model,
      input: count(u.inputTokens), cachedInput: count(u.cacheReadInputTokens),
      cacheWrite: count(u.cacheCreationInputTokens), output: count(u.outputTokens),
      costUsd: isCount(u.costUSD) ? u.costUSD : null
    })).filter(m => total(m) > 0);
    if (models.length) return models;
  }
  const byModel = new Map();
  for (const { model, usage } of seen.values()) {
    if (!isObject(usage)) continue;
    const m = byModel.get(model) || { model, input: 0, cachedInput: 0, cacheWrite: 0, output: 0, costUsd: null };
    m.input += count(usage.input_tokens);
    m.cachedInput += count(usage.cache_read_input_tokens);
    m.cacheWrite += count(usage.cache_creation_input_tokens);
    m.output += count(usage.output_tokens);
    byModel.set(model, m);
  }
  return [...byModel.values()].filter(m => total(m) > 0);
}

/** Codex. Its inputTokens include the cached ones, its outputTokens the reasoning. */
export function codexSpend(tokenUsage, model = "") {
  const t = tokenUsage?.total;
  if (!isObject(t)) return [];
  const cachedInput = count(t.cachedInputTokens), cacheWrite = count(t.cacheWriteInputTokens);
  const m = {
    model, cachedInput, cacheWrite,
    input: Math.max(0, count(t.inputTokens) - cachedInput - cacheWrite),
    output: count(t.outputTokens), costUsd: null
  };
  return total(m) > 0 ? [m] : [];
}

/**
 * An ACP agent: the `usage` of its answer to session/prompt. A `usage_update`
 * during the turn says how full the context window is ({ used, size }), which
 * is not what was used, so only real token counts are taken.
 * Whether cached and thought tokens are inside the input and output counts is
 * the agent's choice; its own total tells which.
 */
export function acpSpend(usage, model = "") {
  if (!isObject(usage) || !isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return [];
  const cachedInput = count(usage.cachedReadTokens), cacheWrite = count(usage.cachedWriteTokens), thought = count(usage.thoughtTokens);
  let input = count(usage.inputTokens), output = count(usage.outputTokens);
  const all = count(usage.totalTokens), cached = cachedInput + cacheWrite;
  // Each way the counts can overlap; the one that adds up to the total is the
  // agent's. With no total, or none that fits, nothing overlaps.
  const ways = [[0, thought], [cached, thought], [0, 0], [cached, 0]].filter(([less]) => less <= input);
  const [less, more] = ways.find(([l, m]) => input - l + cached + output + m === all) || ways[0];
  input -= less;
  output += more;
  const m = { model, input, cachedInput, cacheWrite, output, costUsd: null };
  return total(m) > 0 ? [m] : [];
}

/** Call a host's onSpend; what it throws never reaches the session. */
export function reportSpend(onSpend, report) {
  if (typeof onSpend !== "function") return;
  try { onSpend(report); } catch { /* the host's record is not the session's business */ }
}
