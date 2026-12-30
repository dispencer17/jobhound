// ProviderRegistry — T3-Code-inspired registry separating static driver
// definitions from per-user provider configuration and live model discovery.
// Zero hardcoded model IDs live here: every available model comes straight from
// querying the user's installed/authenticated provider runtimes.
import { ClaudeDriver } from "./drivers/claude.mjs";
import { AntigravityDriver, GeminiCliDriver } from "./drivers/antigravity.mjs";
import { CodexDriver } from "./drivers/codex.mjs";
import { RuntimeError } from "./contracts.mjs";

/**
 * THE DRIVER CONTRACT — what a provider driver must offer and what it is given.
 * (The built-in drivers follow it; a host may register its own.)
 *
 * A driver is a plain object:
 *   id, displayName, protocol, installHint, loginHint   — strings
 *   installer?       — { [process.platform]: { url, from, env? } }: the maker's own
 *       installer, a PowerShell script at a fixed https address (so "win32" is
 *       the only system that can have one); from: its host, to show to the user;
 *       env: variables it wants. See AgentRuntime.startSetup().
 *   pathVariable?    — the environment variable that sets the program's path. In
 *       force, it is used and nothing else, so an install would change nothing.
 *   apiKeyVars?      — the API-key variables kept from the maker's installer and
 *       the program's update and sign-in.
 *   signInTakesCode? — true when loginCommand reads a pasted code from its input.
 *   offered?         — false: do not suggest it to someone who does not have it.
 *   inspect(config) → { installed: boolean, binaryPath?: string, error?: string,
 *       loginCommand?: Command | null, updateCommand?: Command | null, ... }
 *       Cheap and local: is the CLI / SDK on this machine? May be async. Must
 *       not start the CLI. `error` explains a problem the user can fix (for
 *       example locateBinary()'s "Custom path not found: ..."); it is shown
 *       as the catalog entry's `error`. A throw becomes status "error".
 *       Command is { command, args, env? }: what signs the user in to the
 *       program found, and what updates it (with needsUpdate: true, when it is
 *       too old to use). canInstall: false when the installer would not help.
 *   create(config) → adapter   (may be async; `config` is the host's settings
 *       for this provider, as given to ProviderRegistry.configure)
 *
 * The adapter:
 *   listModels({ signal, timeoutMs }) → { authenticated: boolean, models: Model[], error?: string }
 *       No tokens spent. `signal` aborts when the registry gives up on this
 *       check (after probeHardTimeoutMs, also passed as `timeoutMs`): stop and
 *       close the CLI. Models have the shape normalizeModel() returns. Report
 *       authenticated: false (or throw RuntimeError kind "auth") when signed
 *       out — never authenticated: true merely because the handshake worked.
 *   structured(opts) → { text?: string, data?: any, model?: string, effort?: string, costUsd?: number, usage?: object }
 *       opts: model, effort ("" = the CLI's default), system, prompt, schema,
 *       webSearch, permissionPolicy ("deny-all" | "allow-web"), permissionHandler
 *       (always null), allowBuiltinTools ([]), mcpServers ([]), mcpServerNames
 *       ([]), cwd, timeoutMs, signal, onEvent, onSpend.
 *       Return the model's answer as `text`, and as `data` when the provider
 *       has native structured output. The runtime validates it either way.
 *   runAgent(opts) → { text?: string, ... }
 *       opts: model, effort, system, prompt, mcpServers (normalized, see
 *       normalizeMcpServers), mcpServerNames, allowBuiltinTools,
 *       permissionPolicy (one of PERMISSION_POLICIES), permissionHandler
 *       (function or null), cwd, maxTurns, timeoutMs, signal, onEvent, onSpend.
 *   readLimits({ signal, timeoutMs }) → how full the plan is (limits.mjs). Optional. No tokens spent.
 *   useResetCredit({ requestId, signal }) → an outcome (runtime.mjs). Optional.
 *
 * Rules for both calls:
 *   - Every tool / permission request is answered through decidePermission()
 *     (contracts.mjs) with exactly the policy, allowBuiltinTools,
 *     mcpServerNames and permissionHandler received. No driver-own policy.
 *   - timeoutMs 0 means no limit. Honour timeoutMs and `signal` (throw
 *     RuntimeError kind "timeout" / "cancelled" and stop the CLI); the runtime
 *     enforces both again from outside, 500 ms later, as a backstop.
 *   - Throw RuntimeError with a `kind`; never return a failed turn as a result.
 *   - Call onSpend once when a session that reached a model ends, however it ends (spend.mjs).
 */

/** The drivers a ProviderRegistry gets when none are given, in preference order. */
export const BUILT_IN_DRIVERS = [
  AntigravityDriver,
  ClaudeDriver,
  CodexDriver,
  GeminiCliDriver
];

/**
 * Every status a catalog entry can have.
 *   "disabled"      — turned off in the host's settings.
 *   "not_installed" — the CLI / SDK is not on this machine.
 *   "installed"     — found, but not asked for its models yet (a quick catalog).
 *   "ready"         — signed in and offering at least one model.
 *   "no_models"     — signed in, but it listed no models.
 *   "auth_required" — installed, not signed in.
 *   "error"         — the check failed or ran out of time; see `error`.
 */
export const PROVIDER_STATUSES = Object.freeze([
  "disabled", "not_installed", "installed", "ready", "no_models", "auth_required", "error"
]);

const TIMED_OUT = Symbol("timed out");

const cloneCommand = c => c && { ...c, args: [...(c.args || [])], ...(c.env ? { env: { ...c.env } } : {}) };

function cloneEntry(entry) {
  // A fresh copy for every caller, so nobody can change the cached one.
  return {
    ...entry,
    loginCommand: cloneCommand(entry.loginCommand),
    updateCommand: cloneCommand(entry.updateCommand),
    models: entry.models.map(m => ({ ...m }))
  };
}

// Has the user said where the program is, in the settings or with the driver's
// variable? Then that is the only place looked, whether it is right or not.
function hasOwnPath(driver, cfg) {
  const set = value => typeof value === "string" && value.trim() !== "";
  return set(cfg.binaryPath) || (!!driver.pathVariable && set(process.env[driver.pathVariable]));
}

/**
 * The provider drivers, each provider's settings, and the cached live catalog
 * (what is installed, signed in, and which models it offers). Never throws
 * while looking: every failure becomes a catalog entry with a status.
 */
export class ProviderRegistry {
  /**
   * @param {{
   *   drivers?: Array<object>,
   *   configs?: Record<string, object>,
   *   catalogTtlMs?: number,
   *   errorTtlMs?: number,
   *   probeTimeoutMs?: number,
   *   probeHardTimeoutMs?: number
   * }} [opts]
   *   catalogTtlMs (60 s): how long a provider's catalog entry is reused.
   *   errorTtlMs (5 min): how long a SLOW failure (a check that ran out of time)
   *     is reused, so one hung CLI is not waited for again on every call.
   *   probeTimeoutMs (10 s): how long one catalog/inspect call waits for one
   *     provider before reporting status "error". The check keeps running in the
   *     background and corrects the cache when it finishes. A provider's own
   *     config may carry `probeTimeoutMs` to override this for that provider.
   *   probeHardTimeoutMs (60 s): when a background check is given up on: its
   *     AbortSignal fires and a later call may start a new one.
   */
  constructor({
    drivers = BUILT_IN_DRIVERS,
    configs = {},
    catalogTtlMs = 60000,
    errorTtlMs = 300000,
    probeTimeoutMs = 10000,
    probeHardTimeoutMs = 60000
  } = {}) {
    this._drivers = new Map();
    this._configs = new Map();
    this._catalogTtlMs = catalogTtlMs;
    this._errorTtlMs = errorTtlMs;
    this._probeTimeoutMs = probeTimeoutMs;
    this._probeHardTimeoutMs = probeHardTimeoutMs;
    // providerId → { gen, seq, full, quick, running }
    //   gen: bumped by configure()/register(); a check started under an older
    //        gen may not write the cache (its answer describes the old config).
    //   full / quick: cache slots { at, ttl, entry, seq, final }. "full" holds an
    //        entry that needs no further checking; "quick" one whose models were
    //        not asked for. A quick entry never answers a full request.
    //   running: mode → the check in flight, shared by concurrent callers.
    this._state = new Map();

    for (const d of drivers) this.register(d);
    for (const [id, cfg] of Object.entries(configs || {})) this.configure(id, cfg);
  }

  _stateOf(providerId) {
    let st = this._state.get(providerId);
    if (!st) {
      st = { gen: 0, seq: 0, full: null, quick: null, running: new Map() };
      this._state.set(providerId, st);
    }
    return st;
  }

  // Forget what is known about a provider: cached entries and checks in flight.
  _invalidate(providerId) {
    const st = this._stateOf(providerId);
    st.gen++;
    st.full = null;
    st.quick = null;
    st.running.clear();
  }

  /** Register a built-in or custom provider driver. */
  register(driver) {
    if (!driver?.id || typeof driver.create !== "function") {
      throw new Error("Driver must have an `id` and `create(config)` function");
    }
    this._drivers.set(driver.id, driver);
    this._invalidate(driver.id);
    return this;
  }

  /**
   * Update runtime configuration for one provider (e.g. custom binaryPath,
   * enabled flag, probeTimeoutMs). The patch is merged into what is there, and
   * everything cached about the provider is discarded (a check still running
   * for the old configuration can no longer write the cache).
   * @param {string} providerId
   * @param {object} [patch]
   * @returns {this}
   */
  configure(providerId, patch = {}) {
    const prev = this._configs.get(providerId) || {};
    this._configs.set(providerId, { ...prev, ...patch });
    this._invalidate(providerId);
    return this;
  }

  /** A copy of one provider's configuration ({} when none was set). */
  getConfig(providerId) {
    return { ...(this._configs.get(providerId) || {}) };
  }

  /** The registered driver for an id, or null. */
  getDriver(providerId) {
    return this._drivers.get(providerId) || null;
  }

  /** Registered provider ids, in registration (= preference) order. */
  listDriverIds() {
    return [...this._drivers.keys()];
  }

  /**
   * Instantiate a live adapter for `providerId`. Throws RuntimeError kind
   * "provider" for an unknown or disabled provider; the driver's create() may
   * throw kind "not_installed".
   */
  async getAdapter(providerId) {
    const driver = this._drivers.get(providerId);
    if (!driver) {
      throw new RuntimeError(`Unknown provider "${providerId}". Available: ${this.listDriverIds().join(", ")}`, {
        kind: "provider", provider: providerId
      });
    }
    const cfg = this.getConfig(providerId);
    if (cfg.enabled === false) {
      throw new RuntimeError(`Provider "${driver.displayName}" is disabled in settings.`, {
        kind: "provider", provider: providerId
      });
    }
    return driver.create(cfg);
  }

  _freshSlot(st, probeModels, stale = false) {
    const now = Date.now();
    const ok = slot => slot && (stale || now - slot.at < slot.ttl);
    if (ok(st.full)) return st.full;
    if (!probeModels && ok(st.quick)) return st.quick;
    return null;
  }

  _store(st, entry, { seq, final, slow = false }) {
    const key = entry.probed ? "full" : "quick";
    const slot = st[key];
    // A newer check has already written; or this is the "ran out of time"
    // placeholder and the check it stands in for has since finished.
    if (slot && (slot.seq > seq || (slot.seq === seq && slot.final && !final))) return;
    st[key] = {
      at: Date.now(),
      ttl: slow ? Math.max(this._errorTtlMs, this._catalogTtlMs) : this._catalogTtlMs,
      entry,
      seq,
      final
    };
  }

  _baseEntry(driver, cfg, base = {}) {
    const enabled = cfg.enabled !== false;
    const installer = driver.installer?.[process.platform] || null;
    return {
      displayName: driver.displayName || driver.id,
      protocol: driver.protocol || "",
      installed: false,
      binaryPath: "",
      installHint: driver.installHint || "",
      loginHint: driver.loginHint || "",
      ...base,
      loginCommand: base.loginCommand || null,
      updateCommand: base.updateCommand || null,
      canInstall: !!installer && base.canInstall !== false && !hasOwnPath(driver, cfg),
      installFrom: installer?.from || "",
      offered: driver.offered !== false,
      signInTakesCode: driver.signInTakesCode === true,
      id: driver.id,
      enabled,
      status: !enabled ? "disabled" : !base.installed ? "not_installed" : "installed",
      authenticated: false,
      models: [],
      // A driver's inspect() may explain itself here ("Custom path not found: ...").
      error: typeof base.error === "string" ? base.error : "",
      probed: false,
      timedOut: false
    };
  }

  // One full look at a provider. Never rejects: every failure becomes an entry.
  async _probe(driver, cfg, probeModels, signal) {
    let base;
    try {
      base = await driver.inspect(cfg);
      if (!base || typeof base !== "object") throw new Error("the driver's inspect() returned nothing");
    } catch (err) {
      const entry = this._baseEntry(driver, cfg, {});
      if (entry.enabled) {
        entry.status = "error";
        entry.error = `Could not check ${entry.displayName}: ${err?.message || String(err)}`;
      }
      entry.probed = true;
      return entry;
    }

    const entry = this._baseEntry(driver, cfg, base);
    if (entry.status !== "installed") {
      entry.probed = true; // disabled or not installed: asking for models would add nothing
      return entry;
    }
    if (!probeModels) return entry;

    try {
      const adapter = await driver.create(cfg);
      // signal fires when this check is given up on; a driver that honours it
      // can stop a hung handshake instead of leaving the CLI running.
      const res = await adapter.listModels({ signal, timeoutMs: this._probeHardTimeoutMs });
      entry.authenticated = !!res?.authenticated;
      entry.models = Array.isArray(res?.models) ? res.models : [];
      if (res?.error) entry.error = String(res.error);
      entry.status = entry.authenticated
        ? (entry.models.length ? "ready" : "no_models")
        : "auth_required";
    } catch (err) {
      entry.authenticated = false;
      entry.models = [];
      entry.error = err?.message || String(err);
      entry.status = err?.kind === "auth" ? "auth_required"
        : err?.kind === "not_installed" ? "not_installed"
        : "error";
    }
    entry.probed = true;
    return entry;
  }

  _startProbe(providerId, driver, st, mode, softMs) {
    const gen = st.gen;
    const seq = ++st.seq;
    const cfg = this.getConfig(providerId);
    const controller = new AbortController();
    const startedAt = Date.now();
    const run = { gen, seq, cfg, mode, promise: null };

    const giveUp = setTimeout(() => {
      controller.abort();
      if (st.running.get(mode) === run) st.running.delete(mode);
    }, this._probeHardTimeoutMs);
    giveUp.unref?.();

    run.promise = this._probe(driver, cfg, mode === "full", controller.signal).then(entry => {
      clearTimeout(giveUp);
      if (st.running.get(mode) === run) st.running.delete(mode);
      if (controller.signal.aborted && entry.status === "error") {
        // The driver stopped because this registry gave up on it. Its own words
        // for that ("cancelled") would sit in Settings for the long error time
        // without saying what happened.
        entry.error = `${entry.displayName} did not answer within ` +
          `${Math.round(this._probeHardTimeoutMs / 100) / 10} s, so the check was stopped. ` +
          "It may be hung; try again, or check that it starts from a terminal.";
        entry.timedOut = true;
      }
      // Written only if the provider was not reconfigured while this ran.
      if (st.gen === gen) {
        const slow = entry.status === "error" && softMs > 0 && Date.now() - startedAt >= softMs;
        this._store(st, entry, { seq, final: true, slow });
      }
      return entry;
    });
    st.running.set(mode, run);
    return run;
  }

  /**
   * Inspect one provider: installation state, authentication state, and live
   * discovered model list. Never throws on missing binaries, auth failures, a
   * driver that throws or a CLI that hangs — returns a structured status object
   * ready for a Settings UI (a copy: changing it does not change the cache).
   *
   * Concurrent calls for the same provider share one check. A call waits at
   * most `probeTimeoutMs` for it; after that it returns status "error" with
   * `timedOut: true` while the check carries on in the background.
   *
   * @param {string} providerId
   * @param {{ refresh?: boolean, probeModels?: boolean, probeTimeoutMs?: number }} [opts]
   *   refresh: ignore the cache. probeModels false: only look for the install
   *   (fast; status "installed" instead of "ready"). probeTimeoutMs: override
   *   the wait for this call.
   * @returns {Promise<object | null>} null for an unknown provider id. Entry:
   *   `{ id, displayName, protocol, installed, binaryPath, installHint, loginHint,
   *      canInstall, installFrom, offered, loginCommand, updateCommand, signInTakesCode,
   *      enabled, status, authenticated, models, error, probed, timedOut }`
   *   and whatever else the driver's inspect() adds.
   *   canInstall: there is an installer for this system, and the user has not
   *   set a path of their own. installFrom: the host it comes from, or "".
   *   loginCommand / updateCommand: `{ command, args, env? }`, or null.
   *   offered, signInTakesCode: see the driver contract above.
   *   status: one of PROVIDER_STATUSES. probed: the entry answers a full check
   *   (models were asked for, or there was nothing more to ask because the
   *   provider is disabled, not installed or could not be inspected); false for
   *   a quick look. timedOut: this call stopped waiting; see `error`.
   */
  async inspectProvider(providerId, { refresh = false, probeModels = true, probeTimeoutMs } = {}) {
    const driver = this._drivers.get(providerId);
    if (!driver) return null;
    const st = this._stateOf(providerId);

    if (!refresh) {
      const slot = this._freshSlot(st, probeModels);
      if (slot) return cloneEntry(slot.entry);
    }

    const cfg = this.getConfig(providerId);
    const asked = probeTimeoutMs ?? cfg.probeTimeoutMs ?? this._probeTimeoutMs;
    const softMs = Number.isFinite(asked) && asked > 0 ? asked : 0;

    // A quick request never joins a full check in flight: it must stay quick
    // even when the provider's CLI is hung.
    const mode = probeModels ? "full" : "quick";
    const run = st.running.get(mode) || this._startProbe(providerId, driver, st, mode, softMs);

    let timer = null;
    const outcome = softMs > 0
      ? await Promise.race([
        run.promise,
        new Promise(resolve => { timer = setTimeout(() => resolve(TIMED_OUT), softMs); })
      ])
      : await run.promise;
    if (timer) clearTimeout(timer);
    if (outcome !== TIMED_OUT) return cloneEntry(outcome);

    // Keep what an earlier look already established (where the binary is).
    const known = st.gen === run.gen ? (st.quick?.entry || st.full?.entry || null) : null;
    const entry = this._baseEntry(driver, run.cfg, known
      ? {
        installed: known.installed, binaryPath: known.binaryPath, protocol: known.protocol,
        loginCommand: known.loginCommand, updateCommand: known.updateCommand, canInstall: known.canInstall
      }
      : {});
    if (entry.enabled) entry.status = "error";
    entry.error = `${entry.displayName} did not answer within ${Math.round(softMs / 100) / 10} s. ` +
      "It may be starting slowly or hung; it is still being checked in the background.";
    // Filed in the slot of the check it stands in for: a quick look that ran out
    // of time says nothing about sign-in or models, so it must never answer a
    // full request.
    entry.probed = run.mode === "full";
    entry.timedOut = true;
    if (st.gen === run.gen) this._store(st, entry, { seq: run.seq, final: false, slow: true });
    return cloneEntry(entry);
  }

  /**
   * What the cache holds right now, without starting any check: the entries
   * that are still fresh, in driver order. AgentRuntime uses it to pick a ready
   * provider without waiting on the others.
   *
   * @param {{ probed?: boolean, stale?: boolean }} [opts] probed true (default):
   *   only entries whose models were asked for. stale true: also entries past
   *   their reuse time — too old to say whether the provider is signed in right
   *   now, still good for facts that do not change by the minute (which effort
   *   levels a model has). configure() and register() discard them either way.
   * @returns {Array<object>} copies of the cached entries
   */
  cachedProviders({ probed = true, stale = false } = {}) {
    const out = [];
    for (const id of this.listDriverIds()) {
      const slot = this._freshSlot(this._stateOf(id), probed, stale);
      if (slot) out.push(cloneEntry(slot.entry));
    }
    return out;
  }

  /**
   * Inspect all registered providers in parallel and return the live catalog.
   * Never rejects, and takes no longer than the per-provider wait
   * (probeTimeoutMs) however many providers hang.
   *
   * @param {{ refresh?: boolean, probeModels?: boolean, probeTimeoutMs?: number }} [opts]
   * @returns {Promise<{ providers: Array<object>, models: Array<object>, fetchedAt: string }>}
   */
  async catalog({ refresh = false, probeModels = true, probeTimeoutMs } = {}) {
    const ids = this.listDriverIds();
    const providers = (await Promise.all(
      ids.map(id => this.inspectProvider(id, { refresh, probeModels, probeTimeoutMs }))
    )).filter(Boolean);
    const models = providers.flatMap(p => p.models || []);
    return { providers, models, fetchedAt: new Date().toISOString() };
  }
}
