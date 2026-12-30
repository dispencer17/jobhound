// What tokens cost at API prices: an estimate of what the use is worth, not
// what a subscription charges.
//
// The prices are LiteLLM's public list, fetched from GitHub at most once a day
// and only once there is something to price. What is kept is the four prices of
// each model, in the data folder. The request says nothing about the user.
import fs from "node:fs";
import { timeLimit } from "./net.mjs";

export const PRICE_LIST = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const DAY = 86400000, RETRY = 600000, MAX_BYTES = 40e6;
const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const price = v => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** LiteLLM's list → { model: [input, output, cache read, cache write] } in dollars a token. */
export function trimList(list) {
  const out = Object.create(null);
  if (!isObject(list)) return out;
  // "provider/model" is some reseller's price, taken only when the model has none of its own.
  for (const own of [false, true]) {
    for (const [key, v] of Object.entries(list)) {
      if (!isObject(v) || key.includes("/") === own) continue;
      const input = price(v.input_cost_per_token), output = price(v.output_cost_per_token);
      if (input === null || output === null || input + output === 0) continue;
      const read = price(v.cache_read_input_token_cost), write = price(v.cache_creation_input_token_cost);
      const name = key.toLowerCase();
      out[name] = [input, output, read, write];
      if (!own) out[name.split("/").pop()] ??= out[name];
    }
  }
  return out;
}

const namesFor = model => {
  const m = String(model || "").toLowerCase().replace(/\[[^\]]*\]$/, "").trim();
  return [...new Set([m, m.replace(/-latest$/, ""), m.replace(/[-@]\d{8}$/, ""), m.replace(/-\d{4}-\d{2}-\d{2}$/, ""), m.split("/").pop()])];
};

/**
 * One call's cost → { cost, byType: { input, cachedInput, cacheWrite, output, other }, saved }.
 * cost: what the provider said, else worked out; null when neither is known.
 * byType: the list's split, scaled to a cost the provider said ("other" when
 * there is no list price). saved: what the cache saved, null when unknown.
 */
export function priceCall(call, rate) {
  const none = { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, other: 0 };
  if (!call.counted) return { cost: null, byType: none, saved: null };
  if (!rate) return { cost: call.costUsd, byType: { ...none, other: call.costUsd || 0 }, saved: null };
  const [input, output, read, write] = rate;
  const byType = { input: call.input * input, cachedInput: call.cachedInput * (read ?? input), cacheWrite: call.cacheWrite * (write ?? input), output: call.output * output, other: 0 };
  const listed = byType.input + byType.cachedInput + byType.cacheWrite + byType.output;
  const cost = call.costUsd ?? listed;
  if (listed > 0) for (const k of Object.keys(byType)) byType[k] *= cost / listed;
  else byType.other = cost;
  return { cost, byType, saved: read === null && call.cachedInput ? null : call.cachedInput * (input - (read ?? input)) };
}

/**
 * @param {{ file: string, fetch: typeof globalThis.fetch, now?: () => Date, log?: (line: string) => void, url?: string }} deps
 */
export function createPrices({ file, fetch, now = () => new Date(), log = () => {}, url = PRICE_LIST }) {
  let kept = null;                 // { at, rates }
  let tried = 0, busy = null;
  const stop = new AbortController();
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isObject(saved?.rates) && Number.isFinite(saved.at)) kept = { at: saved.at, rates: Object.assign(Object.create(null), saved.rates) };
  } catch { /* none yet, or damaged: fetched again */ }

  async function load() {
    try {
      const res = await fetch(url, { signal: timeLimit(30000, stop.signal) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.text();
      if (body.length > MAX_BYTES) throw new Error("the list is too large");
      const rates = trimList(JSON.parse(body));
      if (!Object.keys(rates).length) throw new Error("no prices in the list");
      if (stop.signal.aborted) return;
      kept = { at: now().getTime(), rates };
      const part = `${file}.part`;
      fs.writeFileSync(part, JSON.stringify(kept));
      fs.renameSync(part, file);
    } catch (e) {
      if (!stop.signal.aborted) log(`usage: the price list could not be fetched (${e?.message || e}); costs stay as they are for now.`);
    }
  }

  return {
    /** Fetch the list if it is missing or a day old. Never rejects; one fetch at a time. */
    refresh() {
      const t = now().getTime();
      if (busy) return busy;
      if (stop.signal.aborted || (kept && t - kept.at < DAY && t >= kept.at) || (tried && t - tried < RETRY && t >= tried)) return Promise.resolve();
      tried = t;
      busy = load().finally(() => { busy = null; });
      return busy;
    },
    /** There is a list, however old. */
    get ready() { return kept !== null; },
    rateFor(model) {
      if (!kept) return null;
      for (const name of namesFor(model)) {
        const r = name && Object.hasOwn(kept.rates, name) ? kept.rates[name] : null;
        if (Array.isArray(r) && r.length === 4 && price(r[0]) !== null && price(r[1]) !== null) return r;
      }
      return null;
    },
    close() { stop.abort(); }
  };
}
