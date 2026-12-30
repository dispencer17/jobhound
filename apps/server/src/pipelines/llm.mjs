// Every model call in the server goes through here, by STAGE name.
//
// A pipeline never says which model it wants. It says what kind of work the
// step is — "discover", "score", "tailor", "apply" — and this module looks up
// what the user picked for that kind of work in Settings. That is the whole
// reason the file exists: no pipeline has to change when the user switches
// subscription or model, and no model or provider name is written anywhere in
// apps/server.
//
// The choice is read from the `models` setting on EVERY call, never cached, so
// a change made in the app applies to the very next step of a task that is
// already running.
import { normalizeSelection } from "@job-hound/agent-runtime";

// discover — web search, fact extraction, liveness verdicts
// score    — fit scoring, cleanup
// tailor   — fit analysis, edit plan, audit
// apply    — the browser agent
export const STAGES = Object.freeze(["discover", "score", "tailor", "apply"]);

// What a call was for, in the words the Usage page shows for it. Every call in
// the pipelines names one of these (test/pipelines/llm.test.mjs holds that).
export const STEPS = Object.freeze({
  scanning: "Scanning sites", reading: "Reading postings", open: "Checking a posting is still open",
  scoring: "Scoring", company: "Researching a company", place: "Researching a place",
  list: "Reviewing your list", people: "Looking for people", signals: "Looking for hiring signs", posts: "Reading posts you pasted",
  comparing: "Comparing with your background", rewording: "Rewording", checking: "Checking the edits", applying: "Filling in an application"
});

const NONE = Object.freeze({ provider: "", model: "", effort: "" });

// How a stage is named to the user (the app's Providers & Models section uses
// the same words).
const STAGE_WORDS = Object.freeze({ discover: "finding roles", score: "scoring", tailor: "tailoring", apply: "applying" });

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

// A catalog entry the runtime would hand a call to: switched on, signed in,
// and either listing models or signed in with none listed (some agents have
// no model picker; the runtime then uses the program's own default model).
// The same test as AgentRuntime's own choice of a provider.
const canAnswer = p => isObject(p) && p.enabled !== false && p.authenticated === true && (p.status === "ready" || p.status === "no_models");
const nameOf = p => (typeof p?.displayName === "string" && p.displayName) || (typeof p?.id === "string" && p.id) || "A provider";

// Why a provider cannot be used, in a few plain words. The provider's own
// error text is left out on purpose: it can name folders on the computer, and
// this sentence is also shown to a paired phone.
function notReadyWords(p) {
  if (p.enabled === false || p.status === "disabled") return "turned off";
  if (p.status === "not_installed") return "not installed";
  if (p.status === "auth_required" || (p.status === "ready" && p.authenticated !== true)) return "not signed in";
  if (p.status === "error") return "could not be checked";
  return "not ready";
}

/**
 * @param {object} deps
 * @param {object} deps.runtime  an AgentRuntime (structured / runAgent), or a fake in tests
 * @param {object} deps.store    core/store.mjs — only getSetting("models") is read
 * @param {(spend: {step: string, provider: string, models: object[], partial: boolean}) => void} [deps.onSpend]
 *   called as each session ends, however it ended, with what it used
 * @returns {{selectionFor, structured, runAgent, describe, usable}}
 */
export function createLlm({ runtime, store, onSpend } = {}) {
  // The runtime's methods are checked when a call needs them, not here: a
  // runtime that can only list providers (a test's stand-in, say) still gets a
  // working describe() for /api/health, and nothing is asked of it at boot.
  if (!runtime || typeof runtime !== "object") throw new TypeError("createLlm needs the runtime (structured, runAgent).");
  if (!store || typeof store.getSetting !== "function") throw new TypeError("createLlm needs the store (getSetting).");

  // A stage name that is not one of ours is a mistake in the calling code, not
  // something a user did — so it throws rather than quietly using the default.
  function checkStage(stage) {
    if (!STAGES.includes(stage)) {
      throw new TypeError(`llm: unknown stage ${JSON.stringify(stage ?? null)} (the stages are ${STAGES.join(", ")})`);
    }
  }

  function spendOf(step) {
    if (step !== undefined && !Object.hasOwn(STEPS, step)) throw new TypeError(`llm: unknown step ${JSON.stringify(step)}`);
    return typeof onSpend === "function" ? { onSpend: spend => onSpend({ ...spend, step: step || "" }) } : {};
  }

  // Also a mistake in the calling code (app.mjs handed over something that is
  // not an AgentRuntime), so it is a TypeError like the one above.
  function method(name) {
    if (typeof runtime[name] !== "function") throw new TypeError(`llm: the runtime has no ${name}() method, so no model can be asked.`);
    return runtime[name].bind(runtime);
  }

  // What the caller or the settings row holds → { provider, model, effort },
  // or null when it names nothing. "provider:model" is split only when the
  // text before the colon really is a provider the runtime knows, because a
  // model id may carry a colon of its own.
  function toSelection(raw) {
    if (typeof raw !== "string" && !isObject(raw)) return null;
    let providerIds;
    try { providerIds = runtime.registry?.listDriverIds?.(); } catch { providerIds = undefined; }
    const sel = normalizeSelection(raw, Array.isArray(providerIds) ? { providerIds } : {});
    // An effort on its own chooses nothing: it would be applied to whatever
    // model the next level down names, which may not offer it.
    return sel.provider || sel.model ? sel : null;
  }

  // The `models` setting as stored, tolerating a row that is missing or was
  // written in some other shape.
  function saved() {
    const models = store.getSetting("models", null);
    const m = isObject(models) ? models : {};
    return { primary: toSelection(m.primary), stages: isObject(m.stages) ? m.stages : {} };
  }

  function pick(stage, override) {
    const s = saved();
    return toSelection(override) || toSelection(s.stages[stage]) || s.primary;
  }

  /**
   * Which provider, model and effort a step of this stage will ask for.
   * Order: the task's own choice (`override`) → the stage's setting → the
   * primary setting → nothing, which lets the runtime pick (the first
   * signed-in provider's default model). Blank fields mean "not chosen".
   */
  async function selectionFor(stage, override) {
    checkStage(stage);
    return { ...(pick(stage, override) || NONE) };
  }

  /**
   * One reasoning step that must return JSON matching `schema`.
   * No tool is ever available to it except web search, and that only when
   * `webSearch` is exactly true.
   * @returns {Promise<{data:any, costUsd:number, provider:string, model:string}>}
   */
  async function structured({ stage, step, system, prompt, schema, webSearch = false, signal, override, timeoutMs } = {}) {
    const selection = await selectionFor(stage, override);
    const spend = spendOf(step);
    const ask = method("structured");
    // A RuntimeError from here is passed on untouched: its message is already
    // a sentence written for the user ("Your plan's usage limit was reached…").
    const r = await ask({
      selection, system, prompt, schema, webSearch: webSearch === true, signal,
      // Left out unless given, so the runtime's own default limit applies.
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...spend
    });
    return { data: r.data, costUsd: Number(r.costUsd) || 0, provider: r.provider || "", model: r.model || "" };
  }

  /**
   * The multi-turn, tool-using agent (the browser agent that applies).
   * Everything except `stage`, `step` and `override` goes to the runtime as given —
   * mcpServers, cwd, signal, onEvent, maxTurns, and the permission options the
   * apply pipeline sets (allowBuiltinTools, permissionPolicy, …).
   * @returns the adapter's result, unchanged
   */
  async function runAgent({ stage = "apply", step, override, ...rest } = {}) {
    const selection = await selectionFor(stage, override);
    return method("runAgent")({ ...rest, selection, ...spendOf(step) });
  }

  /**
   * What each stage is set to, for /api/health and run logs. Reads settings
   * only: no provider is contacted and no model is called. `null` means
   * nothing was chosen, so the runtime will pick when the step runs.
   * @returns {{primary: object|null, stages: Record<string, object|null>}}
   */
  function describe() {
    const s = saved();
    const stages = {};
    for (const stage of STAGES) stages[stage] = toSelection(s.stages[stage]) || s.primary;
    return { primary: s.primary, stages };
  }

  // Why a step of `stage` with this selection could not reach a model, given
  // the catalog's providers → a sentence, or "" when it can. The same choices
  // AgentRuntime.resolveSelection makes, read against the catalog instead of
  // made: nothing chosen → any provider that can answer; a provider named →
  // that one, which must also list the model when one is named and it lists
  // any; a model named alone → a provider that can answer and lists it.
  function whyNot(stage, sel, providers) {
    const words = STAGE_WORDS[stage];
    if (!sel || (!sel.provider && !sel.model)) {
      if (providers.some(canAnswer)) return "";
      if (!providers.length) return "No AI provider is set up on this computer yet.";
      return `No AI provider is ready yet (${providers.map(p => `${nameOf(p)}: ${notReadyWords(p)}`).join("; ")}).`;
    }
    if (sel.provider) {
      const entry = providers.find(p => p?.id === sel.provider);
      if (!entry) return `The AI provider chosen for ${words} ("${sel.provider}") is not available on this computer.`;
      // A provider named outright is called whatever its last check said, so
      // only what is certain to fail holds it back. A check that failed or ran
      // out of time ("error") says nothing about the call: the call finds out.
      if (!canAnswer(entry) && entry.status === "error" && entry.enabled !== false) return "";
      if (!canAnswer(entry)) return `${nameOf(entry)}, chosen for ${words}, is ${notReadyWords(entry)}.`;
      const models = Array.isArray(entry.models) ? entry.models : [];
      if (sel.model && models.length && !models.some(m => m?.id === sel.model)) {
        return `${nameOf(entry)} no longer offers the model chosen for ${words} ("${sel.model}").`;
      }
      return "";
    }
    const owner = providers.find(p => canAnswer(p) && Array.isArray(p.models) && p.models.some(m => m?.id === sel.model));
    return owner ? "" : `No connected AI provider offers the model chosen for ${words} ("${sel.model}").`;
  }

  /**
   * Could a step of each of these stages reach a model right now? Read from
   * the runtime's catalog — which the runtime keeps for a minute, and which
   * never rejects — so no model is called and nothing is spent. The search
   * asks this before it starts work, and the scheduler before it starts a
   * search, so that "no AI provider yet" stops a search before it begins
   * instead of recording an empty run.
   * @param {string[] | string} [stages]  default: every stage
   * @param {*} [override]  the task's own choice, as structured() takes it
   * @returns {Promise<{ok: true, checked: boolean} | {ok: false, stage: string, reason: string}>}
   *   checked: false when the runtime cannot say (no catalog): the steps find out for themselves.
   */
  async function usable(stages = STAGES, override) {
    const list = Array.isArray(stages) ? stages : [stages];
    list.forEach(checkStage);
    if (typeof runtime.catalog !== "function") return { ok: true, checked: false };
    let providers = null;
    try {
      const cat = await runtime.catalog();
      if (Array.isArray(cat?.providers)) providers = cat.providers.filter(isObject);
    } catch { providers = null; }
    if (!providers) return { ok: true, checked: false };
    for (const stage of list) {
      const reason = whyNot(stage, pick(stage, override), providers);
      if (reason) return { ok: false, stage, reason };
    }
    return { ok: true, checked: true };
  }

  return { selectionFor, structured, runAgent, describe, usable };
}
