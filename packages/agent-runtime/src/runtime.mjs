// AgentRuntime — high-level execution facade over ProviderRegistry.
// Any host app (Job Hound or future tools) calls just two primitives:
//   - runtime.structured({ selection, system, prompt, schema, webSearch, retries, signal })
//   - runtime.runAgent({ selection, system, prompt, mcpServers, cwd, signal, onEvent })
// and, to get a provider's program ready for the user:
//   - runtime.startSetup(providerId, "install" | "update" | "signin", { signal, onUrl })
// Neither method hardcodes any provider or model name.
import { ProviderRegistry } from "./registry.mjs";
import { RuntimeError, normalizeSelection, normalizeMcpServers, PERMISSION_POLICIES } from "./contracts.mjs";
import { noLimits } from "./limits.mjs";
import { SETUP_ACTIONS, runCommand, runInstaller } from "./setup.mjs";
import { extractJSONForSchema, validateJsonSchema, assertSchemaSupported, buildRepairPrompt } from "./json.mjs";

const NO_SELECTION = Object.freeze({ provider: "", model: "", effort: "" });

/** Default time limit for one structured() attempt (10 minutes). */
export const DEFAULT_STRUCTURED_TIMEOUT_MS = 600000;

// How long the runtime waits for a driver to report a timeout or a cancel in
// its own words (it knows more: stderr, which request stalled) before the
// runtime's backstop answers for it.
const BACKSTOP_GRACE_MS = 500;

// How long startSetup() waits for its look at the provider: longer than an
// inspect() may take to ask a program that was just installed for its version.
const SETUP_LOOK_TIMEOUT_MS = 20000;

// Reading a plan's limits starts the provider's program and asks one thing.
const LIMITS_TIMEOUT_MS = 30000;

// The host's onSpend, with the provider filled in (see spend.mjs).
const spendOf = (onSpend, provider) => (typeof onSpend === "function" ? report => onSpend({ provider, ...report }) : undefined);

const configError = (message, cause) => new RuntimeError(message, { kind: "config", ...(cause ? { cause } : {}) });

function checkTimeout(timeoutMs, where) {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw configError(`${where}: timeoutMs must be a number of milliseconds, 0 or more (0 means no limit).`);
  }
}

const isReady = p => p.enabled !== false && p.status === "ready" && p.authenticated === true && p.models.length > 0;

/**
 * What a host calls: structured() for one schema-checked answer, runAgent()
 * for a tool-using agent run, catalog() for the Settings screen. Picks the
 * provider and model (resolveSelection), checks the call's inputs (schema,
 * permission policy, MCP servers) before any provider is contacted, and
 * enforces the time limits; the drivers do the talking.
 */
export class AgentRuntime {
  /**
   * @param {{
   *   registry?: ProviderRegistry,
   *   defaultSelection?: { provider?: string, model?: string, effort?: string },
   *   drivers?: Array<object>,
   *   configs?: Record<string, object>
   * }} [opts]
   */
  constructor({ registry, defaultSelection = null, drivers, configs } = {}) {
    this.registry = registry || new ProviderRegistry({ drivers, configs });
    this._defaultSelection = null;
    this.setDefaultSelection(defaultSelection);
  }

  /**
   * Set (or clear, with null) the saved default selection: `{ provider, model,
   * effort }` or "provider:model". Used when a call names no provider and no
   * model; see resolveSelection().
   * @returns {this}
   */
  setDefaultSelection(sel) {
    this._defaultSelection = sel
      ? normalizeSelection(sel, { providerIds: this.registry.listDriverIds() })
      : null;
    return this;
  }

  /** A copy of the saved default selection, or null. */
  getDefaultSelection() {
    return this._defaultSelection ? { ...this._defaultSelection } : null;
  }

  /**
   * Live provider + model catalog for UI pickers and diagnostics. Never
   * rejects; a provider that fails or hangs shows up with status "error".
   * @param {{ refresh?: boolean, probeModels?: boolean, probeTimeoutMs?: number }} [opts]
   */
  catalog(opts = {}) {
    return this.registry.catalog(opts);
  }

  /**
   * Install a provider's program, update it, or sign the user in to it, without
   * a terminal: nothing opens but the browser a sign-in needs.
   *
   *   "install" — the maker's own installer (the driver's `installer`), when the
   *               program is not installed and the entry says `canInstall`.
   *   "update"  — the entry's `updateCommand`, when it says `needsUpdate`.
   *   "signin"  — the entry's `loginCommand`, when the program is installed.
   *
   * Which one is possible is decided by a new look at the provider, never by the
   * caller or the cache. What is run is fixed in the driver; the caller only
   * names the provider and the action. Two jobs for one provider at a time are
   * the caller's to prevent.
   *
   * @param {string} id the provider
   * @param {"install" | "update" | "signin"} action
   * @param {{
   *   signal?: AbortSignal,
   *   onUrl?: (url: string) => void,
   *   timeoutMs?: number,
   *   scriptDir?: string,
   *   fetch?: typeof globalThis.fetch
   * }} [opts]
   *   signal: stops the job: an install or update with everything it started, a
   *   sign-in without the browser it opened. onUrl: called at most
   *   once, during a sign-in, with the https address to sign in at, for when the
   *   browser did not open. It belongs to this sign-in: do not log or store it.
   *   timeoutMs: default 15 minutes, 10 for a sign-in. scriptDir: the folder an
   *   installer's script is saved in while it runs, one only the user can write
   *   to; default the temp folder. fetch: for tests.
   * @returns {Promise<null | {
   *   takesCode: boolean,
   *   sendCode: (text: string) => boolean,
   *   done: Promise<{ ok: boolean, reason: string, detail: string }>
   * }>}
   *   null: not possible for this provider now (unknown or switched off, nothing
   *   to install or update, no command for it). Otherwise the job, running.
   *   takesCode: the program reads a code the user copies from the sign-in page.
   *   sendCode: hand it over; false when the job takes none, has ended, or the
   *   text is not one line. done: never rejects. ok: the program ended without an
   *   error; look at the provider again to see whether it is there or signed in
   *   (what the registry remembered about it has been dropped by then). reason:
   *   one of SETUP_REASONS, "" when ok. detail: the last 2,000 characters the
   *   program printed, or why it never ran, as plain text; web addresses in it
   *   have no query, and a code that was sent is taken out.
   */
  async startSetup(id, action, { signal, onUrl, timeoutMs, scriptDir, fetch } = {}) {
    const driver = this.registry.getDriver(id);
    if (!driver || !SETUP_ACTIONS.includes(action)) return null;
    const config = this.registry.getConfig(id);
    if (config.enabled === false) return null;
    const entry = await this.registry.inspectProvider(id, {
      refresh: true, probeModels: false, probeTimeoutMs: SETUP_LOOK_TIMEOUT_MS
    });

    const apiKeyVars = driver.apiKeyVars || [];
    let job = null;
    if (action === "install" && entry.status === "not_installed" && entry.canInstall) {
      job = runInstaller({ installer: driver.installer[process.platform], apiKeyVars, scriptDir, signal, timeoutMs, fetch });
    } else if (action === "update" && entry.enabled && entry.needsUpdate === true && entry.updateCommand) {
      job = runCommand(entry.updateCommand, { apiKeyVars, env: config.env, signal, timeoutMs });
    } else if (action === "signin" && entry.status === "installed" && entry.loginCommand) {
      // With the settings its sessions run with: they can name another folder
      // for the sign-in to be kept in.
      job = runCommand(entry.loginCommand, {
        apiKeyVars, env: config.env, signIn: true, takesCode: entry.signInTakesCode, onUrl, signal, timeoutMs
      });
    }
    if (!job) return null;
    return {
      ...job,
      done: job.done.then(result => {
        // A check that began before the job ended may still be running, and
        // would answer the next look with how things were.
        this.registry.configure(id);
        return result;
      })
    };
  }

  /**
   * Work out which provider, model and effort a call will use.
   *
   *   - The request names a provider: that provider is used as asked (an unknown
   *     or disabled one fails when the call starts). The default's model and
   *     effort are filled in only when it is the default provider.
   *   - The request names only a model: the provider that offers that model in
   *     the live catalog is used (the default provider when it offers it too).
   *     A model nobody offers is an error of kind "model"; it is never sent to
   *     some other provider.
   *   - The request names neither: the saved default is used. If the default
   *     provider has been removed, turned off or uninstalled the call FAILS and
   *     says the saved default is the problem — it does not quietly run on a
   *     different subscription.
   *   - No default either: the first signed-in provider in driver order, with
   *     its default model. Never a hardcoded model.
   *
   * The default's effort follows its model: it is inherited only when the call
   * ends up on the default model. An effort the chosen model does not list (as
   * far as the cached catalog knows) is an error of kind "model" when the
   * caller asked for it, and is swapped for the model's own default when it was
   * merely inherited.
   *
   * @param {object | string} [rawSelection] `{ provider, model, effort }`, "provider:model", or a model id
   * @returns {Promise<{ provider: string, model: string, effort: string }>}
   */
  async resolveSelection(rawSelection) {
    const req = normalizeSelection(rawSelection, { providerIds: this.registry.listDriverIds() });
    const def = this._defaultSelection || NO_SELECTION;

    let provider = "";
    let model = "";
    let effort = req.effort;
    let inherited = false;

    if (req.provider) {
      provider = req.provider;
      model = req.model || (provider === def.provider ? def.model : "");
    } else {
      // A default that names a model but no provider behaves like a model-only request.
      model = req.model || (!def.provider ? def.model : "");
      if (model) {
        if (def.provider && def.model === model) {
          await this._requireDefaultProvider(def.provider);
          provider = def.provider;
        } else {
          provider = (await this._findModelOwner(model, def.provider)).id;
        }
      } else if (def.provider) {
        await this._requireDefaultProvider(def.provider);
        provider = def.provider;
        model = def.model;
      } else {
        const ready = await this._firstReadyProvider();
        provider = ready.id;
        const pick = ready.models.find(m => m.isDefault) || ready.models[0];
        if (pick) {
          model = pick.id;
          if (!effort && pick.defaultEffort) { effort = pick.defaultEffort; inherited = true; }
        }
      }
    }

    const onDefaultModel = !!def.effort && model === def.model && (!def.provider || provider === def.provider);
    if (!effort && onDefaultModel) { effort = def.effort; inherited = true; }

    effort = this._checkEffort({ provider, model, effort, inherited });
    return { provider, model, effort };
  }

  // Finding the provider for a call without probing more than needed: walk the
  // drivers in order and stop at the first whose state is not in the cache.
  // Returns the match, null when every provider is cached and none matches, or
  // undefined when the cache cannot answer (so the caller must look for real).
  _fromCache(matches, preferId = "") {
    const cached = new Map(this.registry.cachedProviders().map(p => [p.id, p]));
    if (preferId && this.registry.getDriver(preferId)) {
      const preferred = cached.get(preferId);
      if (!preferred) return undefined;
      if (matches(preferred)) return preferred;
    }
    for (const id of this.registry.listDriverIds()) {
      const p = cached.get(id);
      if (!p) return undefined;
      if (matches(p)) return p;
    }
    return null;
  }

  async _firstReadyProvider() {
    const hit = this._fromCache(isReady);
    if (hit) return hit;
    const cat = await this.registry.catalog();
    const ready = cat.providers.find(isReady)
      // Signed in but listing no models (some agents have no model picker):
      // usable with the CLI's own default model, as a last resort.
      || cat.providers.find(p => p.enabled !== false && p.status === "no_models" && p.authenticated === true);
    if (!ready) throw noProviderError(cat);
    return ready;
  }

  async _findModelOwner(modelId, preferId) {
    const owns = p => isReady(p) && p.models.some(m => m.id === modelId);
    let hit = this._fromCache(owns, preferId);
    let providers = null;
    if (!hit) {
      providers = (await this.registry.catalog()).providers;
      const owners = providers.filter(owns);
      hit = owners.find(p => p.id === preferId) || owners[0] || null;
    }
    if (hit) return hit;
    const checked = providers
      .filter(p => p.enabled !== false)
      .map(p => `${p.displayName} (${p.status === "ready" ? `${p.models.length} models` : p.status.replace(/_/g, " ")})`)
      .join(", ");
    throw new RuntimeError(
      `No connected provider offers a model called "${modelId}". Checked: ${checked || "no providers"}. ` +
      "Pick a model from the current list.",
      { kind: "model" }
    );
  }

  // The saved default names this provider. If it cannot be used, say that the
  // saved default is the cause rather than failing with a bare driver error.
  async _requireDefaultProvider(providerId) {
    const driver = this.registry.getDriver(providerId);
    if (!driver) {
      throw new RuntimeError(
        `Your saved default provider "${providerId}" is no longer available ` +
        `(available: ${this.registry.listDriverIds().join(", ") || "none"}). Choose another default provider.`,
        { kind: "provider", provider: providerId }
      );
    }
    const name = driver.displayName || providerId;
    if (this.registry.getConfig(providerId).enabled === false) {
      throw new RuntimeError(
        `Your saved default provider, ${name}, is turned off in settings. Turn it back on or choose another default provider.`,
        { kind: "provider", provider: providerId }
      );
    }
    // Looks for the install only (no model handshake), and is cached.
    const entry = await this.registry.inspectProvider(providerId, { probeModels: false });
    if (entry && entry.status === "not_installed") {
      const why = [entry.error, entry.installHint].filter(Boolean).join(" ");
      throw new RuntimeError(
        `Your saved default provider, ${name}, is not installed on this computer. ${why} ` +
        "Install it or choose another default provider.",
        { kind: "not_installed", provider: providerId }
      );
    }
  }

  _checkEffort({ provider, model, effort, inherited }) {
    if (!effort || !model) return effort;
    // Cached catalog only: a call must not launch a CLI just to check a level.
    // An entry past its reuse time will do — a model's levels do not change by
    // the minute — so the check does not quietly stop a minute after start-up.
    const entry = this.registry.cachedProviders({ stale: true }).find(p => p.id === provider);
    const info = entry?.models.find(m => m.id === model);
    if (!info || !Array.isArray(info.efforts) || info.efforts.length === 0) return effort;
    if (info.efforts.includes(effort)) return effort;
    if (inherited) return info.efforts.includes(info.defaultEffort) ? info.defaultEffort : "";
    throw new RuntimeError(
      `Model "${model}" does not support effort "${effort}". Supported: ${info.efforts.join(", ")}.`,
      { kind: "model", provider }
    );
  }

  // Run one driver call with the runtime's own limits around it. The driver is
  // given timeoutMs and a signal and should honour both; this is the backstop
  // for one that does not, so no call can outlive its limit or ignore a cancel.
  _guard(run, { timeoutMs, signal, provider, what }) {
    if (signal?.aborted) {
      return Promise.reject(new RuntimeError("cancelled", { kind: "cancelled", provider }));
    }
    const controller = new AbortController();
    const work = Promise.resolve().then(() => run(controller.signal));

    return new Promise((resolve, reject) => {
      let limit = null;
      let cancelGrace = null;
      let settled = false;
      const finish = (settle, value) => {
        if (settled) return; // a late answer from the driver after the backstop spoke
        settled = true;
        clearTimeout(limit);
        clearTimeout(cancelGrace);
        if (signal) signal.removeEventListener("abort", onAbort);
        settle(value);
      };
      const onAbort = () => {
        controller.abort();
        cancelGrace = setTimeout(
          () => finish(reject, new RuntimeError("cancelled", { kind: "cancelled", provider })),
          BACKSTOP_GRACE_MS
        );
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        limit = setTimeout(() => {
          finish(reject, new RuntimeError(
            `${what} timed out after ${Math.round(timeoutMs / 100) / 10} s.`,
            { kind: "timeout", provider }
          ));
          controller.abort(); // tell the driver to stop and clean up
        }, timeoutMs + BACKSTOP_GRACE_MS);
      }
      work.then(value => finish(resolve, value), err => finish(reject, err));
    });
  }

  /**
   * Execute a schema-validated structured reasoning step on any connected provider.
   *
   * The answer is validated against `schema` here, whatever the provider claims
   * to support. If it does not validate, the model is shown its own answer and
   * the validator's reasons and asked to correct it (`retries` times, default
   * 1) — with web search OFF for that repair when there was a JSON answer to
   * fix, so the research is not paid for twice.
   *
   * No tool is ever enabled except web search: the driver is given permission
   * policy "deny-all" (webSearch false) or "allow-web" (webSearch true), no MCP
   * servers and no permission handler.
   *
   * Fails with RuntimeError kind "config" — before any provider is contacted —
   * for a schema keyword the validator cannot enforce, a missing prompt or a
   * bad retries / timeoutMs value; kind "format" when no attempt validated.
   *
   * @param {{
   *   selection?: object | string,
   *   system?: string,
   *   prompt: string,
   *   schema: object,
   *   webSearch?: boolean,
   *   retries?: number,
   *   cwd?: string,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   onEvent?: (ev: object) => void,
   *   onSpend?: (report: object) => void   // tokens used, once per attempt, failed ones too: spend.mjs
   * }} opts timeoutMs: limit for EACH attempt (default 10 minutes; 0 = none).
   * @returns {Promise<{ data: any, rawText: string, provider: string, model: string,
   *   effort: string, costUsd: number, usage: object | null, attempts: number }>}
   *   model / effort: what the driver reports it ran, else what was sent.
   *   costUsd: the total over all attempts. usage: the last attempt's.
   */
  async structured({
    selection,
    system = "",
    prompt,
    schema,
    webSearch = false,
    retries = 1,
    cwd,
    timeoutMs = DEFAULT_STRUCTURED_TIMEOUT_MS,
    signal,
    onEvent,
    onSpend
  } = {}) {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw configError("structured(): prompt must be a non-empty string.");
    }
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      throw configError("structured(): schema must be a JSON Schema object.");
    }
    try {
      assertSchemaSupported(schema);
    } catch (err) {
      throw configError(`structured(): ${err.message}`, err);
    }
    if (!Number.isInteger(retries) || retries < 0) {
      throw configError("structured(): retries must be a whole number, 0 or more.");
    }
    checkTimeout(timeoutMs, "structured()");

    const resolved = await this.resolveSelection(selection);
    const adapter = await this.registry.getAdapter(resolved.provider);

    let currentPrompt = prompt;
    let useWeb = !!webSearch;
    let totalCostUsd = 0;
    let lastError = "";
    let lastRaw = "";

    for (let attempt = 0; attempt <= retries; attempt++) {
      const res = await this._guard(driverSignal => adapter.structured({
        model: resolved.model,
        effort: resolved.effort,
        system,
        prompt: currentPrompt,
        schema,
        webSearch: useWeb,
        permissionPolicy: useWeb ? "allow-web" : "deny-all",
        permissionHandler: null,
        allowBuiltinTools: [],
        mcpServers: [],
        mcpServerNames: [],
        cwd,
        timeoutMs,
        signal: driverSignal,
        onEvent,
        onSpend: spendOf(onSpend, resolved.provider)
      }), { timeoutMs, signal, provider: resolved.provider, what: "The structured request" });

      totalCostUsd += Number(res?.costUsd) || 0;
      lastRaw = typeof res?.text === "string" ? res.text : "";
      // A provider with native structured output hands the value over directly.
      const native = res?.data ?? null;
      if (!lastRaw.trim() && native !== null) lastRaw = JSON.stringify(native);

      let picked = native !== null && validateJsonSchema(native, schema).ok
        ? { ok: true, found: true, value: native, errors: [] }
        : extractJSONForSchema(lastRaw, schema);

      if (picked.ok) {
        return {
          data: picked.value,
          rawText: lastRaw,
          provider: resolved.provider,
          model: res?.model || resolved.model,
          // A driver that learns the effort was changed on the provider's side
          // (the Claude SDK reports a downgrade) returns it; otherwise what was sent.
          effort: typeof res?.effort === "string" ? res.effort : resolved.effort,
          costUsd: totalCostUsd,
          usage: res?.usage || null,
          attempts: attempt + 1
        };
      }
      lastError = picked.errors.slice(0, 8).join("; ");

      if (attempt < retries) {
        const repair = buildRepairPrompt({ prompt, previousOutput: lastRaw, reason: lastError });
        currentPrompt = repair.prompt;
        // Research again only when there is no complete JSON answer to correct
        // (nothing came back, it was cut off, or it did not fit in the prompt).
        useWeb = !!webSearch && (!picked.found || repair.truncated);
        if (onEvent) {
          try { onEvent({ type: "repair", attempt: attempt + 1, reason: lastError, webSearch: useWeb }); } catch { /* isolate */ }
        }
      }
    }

    throw new RuntimeError(
      `Model output did not match the required JSON schema (${lastError || "parse error"}).`,
      { kind: "format", provider: resolved.provider, detail: lastRaw.slice(0, 500) }
    );
  }

  /**
   * Execute a multi-turn tool-using agent loop with MCP servers and streaming events.
   *
   * What the model may do is set by `permissionPolicy` (one of
   * PERMISSION_POLICIES, default "allow-mcp": only the tools of the MCP servers
   * passed here, plus built-ins named in `allowBuiltinTools`). An unknown
   * policy, or an "mcp__…" name in allowBuiltinTools (MCP tools are allowed by
   * their server, never by name), is a RuntimeError of kind "config". `permissionHandler`, when given,
   * is asked about every request the policy would allow and must answer
   * `{ allow: true }` to let it through — see decidePermission() in
   * contracts.mjs, which every driver uses for the decision.
   *
   * The driver receives, unchanged: `permissionPolicy`, `allowBuiltinTools`,
   * `permissionHandler`, `mcpServers` (normalized, see normalizeMcpServers) and
   * `mcpServerNames` (their names).
   *
   * @param {{
   *   selection?: object | string,
   *   system?: string,
   *   prompt: string,
   *   mcpServers?: Array<object> | Record<string, object>,
   *   allowBuiltinTools?: string[],
   *   permissionPolicy?: "deny-all" | "allow-mcp" | "allow-web" | "allow-all",
   *   permissionHandler?: ((request: object) => Promise<{ allow: boolean, message?: string, updatedInput?: object }>) | null,
   *   cwd?: string,
   *   maxTurns?: number,
   *   timeoutMs?: number,
   *   signal?: AbortSignal,
   *   onEvent?: (ev: object) => void,
   *   onSpend?: (report: object) => void   // tokens used, however the run ended: spend.mjs
   * }} opts timeoutMs: default 0 = no limit, because an agent run may wait on a
   *   person for hours; pass a number to bound it.
   */
  async runAgent({
    selection,
    system = "",
    prompt,
    mcpServers = [],
    allowBuiltinTools = [],
    permissionPolicy = "allow-mcp",
    permissionHandler = null,
    cwd,
    maxTurns = 200,
    timeoutMs = 0,
    signal,
    onEvent,
    onSpend
  } = {}) {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw configError("runAgent(): prompt must be a non-empty string.");
    }
    if (typeof permissionPolicy !== "string" || !PERMISSION_POLICIES.includes(permissionPolicy)) {
      throw configError(
        `runAgent(): unknown permissionPolicy ${JSON.stringify(permissionPolicy ?? null)}. ` +
        `Use one of: ${PERMISSION_POLICIES.join(", ")}.`
      );
    }
    if (!Array.isArray(allowBuiltinTools) || !allowBuiltinTools.every(t => typeof t === "string" && t)) {
      throw configError("runAgent(): allowBuiltinTools must be an array of tool names.");
    }
    // decidePermission never lets an "mcp__…" tool in through this list, so an
    // entry like that could only ever look like a permission it is not.
    const mcpNamed = allowBuiltinTools.find(t => /^mcp__/i.test(t));
    if (mcpNamed) {
      throw configError(
        `runAgent(): allowBuiltinTools names an MCP tool (${JSON.stringify(mcpNamed)}). ` +
        "MCP tools are allowed by passing their server in mcpServers, not here."
      );
    }
    if (permissionHandler !== null && permissionHandler !== undefined && typeof permissionHandler !== "function") {
      throw configError("runAgent(): permissionHandler must be a function or null.");
    }
    checkTimeout(timeoutMs, "runAgent()");
    let servers;
    try {
      servers = normalizeMcpServers(mcpServers, { strict: true });
    } catch (err) {
      throw configError(`runAgent(): ${err.message}.`, err);
    }

    const resolved = await this.resolveSelection(selection);
    const adapter = await this.registry.getAdapter(resolved.provider);
    return this._guard(driverSignal => adapter.runAgent({
      model: resolved.model,
      effort: resolved.effort,
      system,
      prompt,
      mcpServers: servers,
      mcpServerNames: servers.map(s => s.name),
      allowBuiltinTools: [...allowBuiltinTools],
      permissionPolicy,
      permissionHandler: permissionHandler || null,
      cwd,
      maxTurns,
      timeoutMs,
      signal: driverSignal,
      onEvent,
      onSpend: spendOf(onSpend, resolved.provider)
    }), { timeoutMs, signal, provider: resolved.provider, what: "The agent run" });
  }

  /** The providers' ids and short names ("Claude"), in driver order. Nothing is started. */
  providerNames() {
    return this.registry.listDriverIds().map(id => {
      const d = this.registry.getDriver(id);
      return { id, name: d?.shortName || d?.displayName || id };
    });
  }

  /**
   * How full the user's plan with a provider is (see limits.mjs). Spends no
   * tokens and never rejects: what went wrong is a sentence in `error`.
   * `supported: false` with no error: this provider has no such answer.
   * @param {string} id
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
   */
  async limits(id, { signal, timeoutMs = LIMITS_TIMEOUT_MS } = {}) {
    try {
      if (!this.registry.getDriver(id) || this.registry.getConfig(id).enabled === false) return noLimits();
      const adapter = await this.registry.getAdapter(id);
      if (typeof adapter.readLimits !== "function") return noLimits();
      return await this._guard(s => adapter.readLimits({ signal: s, timeoutMs }), { timeoutMs, signal, provider: id, what: "Reading the plan's limits" });
    } catch (err) {
      return noLimits(String(err?.message || "") || "The plan's limits could not be read.");
    }
  }

  /**
   * Spend ONE banked reset credit of the user's plan. Cannot be undone, so a
   * host calls it only for a press the user confirmed. Try again after a
   * failure with the same requestId: it never spends a second one.
   * @returns {Promise<"reset" | "nothing_to_reset" | "no_credit" | "already_used">}
   */
  async useResetCredit(id, { requestId, signal } = {}) {
    if (!this.registry.getDriver(id) || this.registry.getConfig(id).enabled === false) throw configError("useResetCredit(): that provider is not in use.");
    const adapter = await this.registry.getAdapter(id);
    if (typeof adapter.useResetCredit !== "function") throw configError("Resets can't be used from here for this provider.");
    return this._guard(s => adapter.useResetCredit({ requestId, signal: s }), { timeoutMs: LIMITS_TIMEOUT_MS, signal, provider: id, what: "Using the reset" });
  }
}

// Why no provider could be picked, in each provider's own words.
function noProviderError(cat) {
  if (!cat.providers.length) {
    return new RuntimeError("No AI provider is registered with this runtime.", { kind: "provider" });
  }
  const enabled = cat.providers.filter(p => p.enabled !== false);
  if (!enabled.length) {
    return new RuntimeError(
      `Every AI provider is turned off in settings (${cat.providers.map(p => p.displayName).join(", ")}). Turn one on.`,
      { kind: "provider" }
    );
  }
  const reason = p => {
    if (p.status === "error") return p.error || "the check failed";
    if (p.status === "auth_required") return `not signed in. ${p.loginHint || p.error || ""}`.trim();
    if (p.status === "not_installed") return `not installed. ${[p.error, p.installHint].filter(Boolean).join(" ")}`.trim();
    if (p.status === "no_models") return "signed in, but it listed no models";
    return p.status.replace(/_/g, " ");
  };
  const anyError = enabled.some(p => p.status === "error");
  const kind = enabled.every(p => p.status === "not_installed") ? "not_installed"
    : enabled.some(p => p.status === "auth_required") && !anyError ? "auth"
    : "provider";
  return new RuntimeError(
    `No AI provider is ready. ${enabled.map(p => `${p.displayName}: ${reason(p)}`).join(" | ")}`,
    { kind, detail: enabled.map(p => `${p.id}=${p.status}`).join(", ") }
  );
}
