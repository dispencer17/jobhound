// The provider catalog (registry.mjs): caching, sharing one check between
// concurrent callers, and not letting one hung CLI hold everything up.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime, ProviderRegistry, RuntimeError, PROVIDER_STATUSES, S } from "../src/index.mjs";

const wait = ms => new Promise(r => setTimeout(r, ms));

const model = (provider, id) => ({
  id, provider, displayName: id, description: "", efforts: [], defaultEffort: "",
  isDefault: false, capabilities: { webSearch: true, mcp: true, structuredOutput: false }
});

// A driver whose listModels can be made slow, failing or never-ending.
function mockDriver(id, opts = {}) {
  const state = {
    installed: true,
    authenticated: true,
    delayMs: 0,
    hang: false,
    listError: null,
    inspectError: null,
    listCalls: 0,
    inspectCalls: 0,
    signals: [],
    ...opts
  };
  const driver = {
    id,
    displayName: id.toUpperCase(),
    protocol: "mock",
    installHint: `install ${id}`,
    loginHint: `login ${id}`,
    // The same fields the built-in drivers' inspect() returns.
    inspect(cfg) {
      state.inspectCalls++;
      if (state.inspectError) throw state.inspectError;
      const entry = {
        id: this.id, displayName: this.displayName, protocol: this.protocol,
        installed: state.installed, binaryPath: cfg.binaryPath || `/bin/${id}`,
        installHint: this.installHint, loginHint: this.loginHint
      };
      // Some inspect() calls are async (the Claude driver imports the SDK).
      return state.inspectDelayMs ? wait(state.inspectDelayMs).then(() => entry) : entry;
    },
    create: (cfg) => ({
      listModels: async ({ signal } = {}) => {
        state.listCalls++;
        state.signals.push(signal);
        const delay = cfg.delayMs ?? state.delayMs;
        if (state.hang) await new Promise(() => {});
        if (delay) await wait(delay);
        if (state.listError) throw state.listError;
        return state.authenticated
          ? { authenticated: true, models: [model(id, `${id}-${cfg.binaryPath || "1"}`)] }
          : { authenticated: false, models: [], error: `login ${id}` };
      },
      structured: async ({ model: m }) => ({ text: JSON.stringify({ picked: m }), model: m }),
      runAgent: async () => ({ text: "ok" })
    })
  };
  return { driver, state };
}

describe("catalog({ probeModels: false }) does not poison the cache", () => {
  it("a quick catalog followed by a full one still asks each provider for its models", async () => {
    const alpha = mockDriver("alpha", { authenticated: false });
    const beta = mockDriver("beta");
    const registry = new ProviderRegistry({ drivers: [alpha.driver, beta.driver] });

    const quick = await registry.catalog({ probeModels: false });
    assert.deepEqual(quick.providers.map(p => [p.id, p.status, p.probed]), [["alpha", "installed", false], ["beta", "installed", false]]);
    assert.equal(alpha.state.listCalls + beta.state.listCalls, 0);

    const full = await registry.catalog();
    assert.deepEqual(full.providers.map(p => [p.id, p.status, p.authenticated, p.models.length]), [
      ["alpha", "auth_required", false, 0],
      ["beta", "ready", true, 1]
    ]);
    assert.equal(alpha.state.listCalls, 1);
    assert.equal(beta.state.listCalls, 1);
  });

  it("an un-probed provider is never called 'ready', and auto-selection skips the signed-out one", async () => {
    const alpha = mockDriver("alpha", { authenticated: false });
    const beta = mockDriver("beta");
    const registry = new ProviderRegistry({ drivers: [alpha.driver, beta.driver] });
    const runtime = new AgentRuntime({ registry });
    const quick = await runtime.catalog({ probeModels: false });
    assert.ok(quick.providers.every(p => p.status !== "ready"));
    assert.ok(PROVIDER_STATUSES.includes("installed"));
    assert.deepEqual(await runtime.resolveSelection(), { provider: "beta", model: "beta-1", effort: "" });
  });

  it("the runtime itself also requires authenticated: true, whatever status a registry reports", async () => {
    // A host may hand AgentRuntime its own registry; one that still files an
    // un-probed or signed-out provider as "ready" (the old quick-catalog bug)
    // must not get a call routed to that provider.
    class LenientRegistry extends ProviderRegistry {
      async catalog(opts) {
        const cat = await super.catalog(opts);
        for (const p of cat.providers) if (p.id === "alpha") p.status = "ready";
        return cat;
      }
    }
    const alpha = mockDriver("alpha", { authenticated: false });
    const beta = mockDriver("beta");
    const runtime = new AgentRuntime({ registry: new LenientRegistry({ drivers: [alpha.driver, beta.driver] }) });
    // Nothing cached yet, so selection has to go through the lenient catalog().
    assert.deepEqual(await runtime.resolveSelection(), { provider: "beta", model: "beta-1", effort: "" });
    assert.equal((await runtime.catalog()).providers[0].status, "ready", "the registry really does claim alpha is ready");
  });

  it("a full entry still answers a later quick request, and a quick refresh does not discard it", async () => {
    const alpha = mockDriver("alpha");
    const registry = new ProviderRegistry({ drivers: [alpha.driver] });
    await registry.catalog();
    const quick = await registry.catalog({ probeModels: false });
    assert.equal(quick.providers[0].status, "ready");
    await registry.catalog({ probeModels: false, refresh: true });
    assert.equal((await registry.catalog()).providers[0].status, "ready");
    assert.equal(alpha.state.listCalls, 1);
  });

  it("a caller cannot change the cache through the entry it was given", async () => {
    const alpha = mockDriver("alpha");
    const registry = new ProviderRegistry({ drivers: [alpha.driver] });
    const first = await registry.inspectProvider("alpha");
    first.status = "error";
    first.models.length = 0;
    const second = await registry.inspectProvider("alpha");
    assert.equal(second.status, "ready");
    assert.equal(second.models.length, 1);
    assert.equal(await registry.inspectProvider("nope"), null);
  });
});

describe("one hung provider does not hold up the others", () => {
  it("the catalog returns at the per-provider deadline with the hung one marked 'error'", async () => {
    const hung = mockDriver("hung", { hang: true });
    const healthy = mockDriver("healthy");
    const registry = new ProviderRegistry({ drivers: [hung.driver, healthy.driver], probeTimeoutMs: 150 });

    const started = Date.now();
    const cat = await registry.catalog();
    const took = Date.now() - started;
    assert.ok(took < 2000, `catalog took ${took} ms`);
    const [h, ok] = cat.providers;
    assert.equal(h.status, "error");
    assert.equal(h.timedOut, true);
    assert.match(h.error, /HUNG did not answer within 0\.2 s/);
    assert.equal(ok.status, "ready");
  });

  it("a call with no selection reaches the healthy provider without waiting for the hung one's own timeout", async () => {
    const hung = mockDriver("hung", { hang: true });
    const healthy = mockDriver("healthy");
    const registry = new ProviderRegistry({ drivers: [hung.driver, healthy.driver], probeTimeoutMs: 150 });
    const runtime = new AgentRuntime({ registry });

    const started = Date.now();
    const out = await runtime.structured({ prompt: "hi", schema: S.obj({ picked: S.str() }) });
    assert.equal(out.provider, "healthy");
    assert.ok(Date.now() - started < 2000);

    // The stall is not repeated: the hung provider's state is remembered.
    const again = Date.now();
    await runtime.structured({ prompt: "hi", schema: S.obj({ picked: S.str() }) });
    assert.ok(Date.now() - again < 100, "second call must not wait on the hung provider again");
    assert.equal(hung.state.listCalls, 1, "and must not launch it again");
  });

  it("a timed-out result outlives the normal cache time, so the wait is not paid every minute", async () => {
    const hung = mockDriver("hung", { hang: true });
    const registry = new ProviderRegistry({ drivers: [hung.driver], probeTimeoutMs: 60, catalogTtlMs: 40, errorTtlMs: 60000 });
    assert.equal((await registry.inspectProvider("hung")).timedOut, true);
    await wait(120); // past catalogTtlMs
    const started = Date.now();
    assert.equal((await registry.inspectProvider("hung")).timedOut, true);
    assert.ok(Date.now() - started < 40, "served from the cache");
    assert.equal(hung.state.listCalls, 1);
  });

  it("a slow provider that answers after the deadline corrects the cache by itself", async () => {
    const slow = mockDriver("slow", { delayMs: 250 });
    const registry = new ProviderRegistry({ drivers: [slow.driver], probeTimeoutMs: 60 });
    const first = await registry.inspectProvider("slow");
    assert.equal(first.status, "error");
    assert.equal(first.timedOut, true);
    await wait(350);
    const later = await registry.inspectProvider("slow");
    assert.equal(later.status, "ready");
    assert.equal(later.timedOut, false);
    assert.equal(slow.state.listCalls, 1, "the background check finished the job; nothing was launched twice");
  });

  it("a QUICK look that runs out of time never stands in for a full check", async () => {
    // The "did not answer" placeholder of a quick look (probeModels: false) says
    // nothing about sign-in or models. Filed as a full answer it would be served
    // to every full catalog() for the long error time, models never asked for.
    const slow = mockDriver("slow", { inspectDelayMs: 120 });
    const registry = new ProviderRegistry({ drivers: [slow.driver], probeTimeoutMs: 40 });
    const quick = await registry.inspectProvider("slow", { probeModels: false });
    assert.equal(quick.timedOut, true);
    assert.equal(quick.probed, false, "a quick look never asked for models");
    await wait(200); // the quick look finishes in the background
    const full = await registry.inspectProvider("slow", { probeTimeoutMs: 2000 });
    assert.equal(full.status, "ready");
    assert.equal(full.timedOut, false);
    assert.equal(slow.state.listCalls, 1);
  });

  it("the wait can be set per call and per provider", async () => {
    const slow = mockDriver("slow", { delayMs: 200 });
    const registry = new ProviderRegistry({ drivers: [slow.driver], probeTimeoutMs: 20 });
    assert.equal((await registry.inspectProvider("slow", { probeTimeoutMs: 2000 })).status, "ready");
    registry.configure("slow", { probeTimeoutMs: 2000 });
    assert.equal((await registry.inspectProvider("slow")).status, "ready");
    registry.configure("slow", { probeTimeoutMs: 20 });
    assert.equal((await registry.inspectProvider("slow")).status, "error");
  });

  it("a check that is given up on has its signal aborted, and a later call may start a new one", async () => {
    const hung = mockDriver("hung", { hang: true });
    const registry = new ProviderRegistry({ drivers: [hung.driver], probeTimeoutMs: 30, probeHardTimeoutMs: 120 });
    await registry.inspectProvider("hung");
    assert.equal(hung.state.signals[0].aborted, false, "still running in the background");
    await registry.inspectProvider("hung", { refresh: true });
    assert.equal(hung.state.listCalls, 1, "a refresh joins the check already in flight");
    await wait(200);
    assert.equal(hung.state.signals[0].aborted, true);
    await registry.inspectProvider("hung", { refresh: true });
    assert.equal(hung.state.listCalls, 2);
  });

  it("a check that is given up on says so, instead of the driver's own 'cancelled'", async () => {
    // A driver that honours the signal stops with its usual cancel error. That
    // answer replaces the "did not answer" placeholder for the long error time,
    // so Settings would just say "cancelled" with no hint of why.
    const obedient = {
      id: "slowpoke", displayName: "Slowpoke", installHint: "", loginHint: "",
      inspect: () => ({ installed: true, binaryPath: "/bin/slowpoke" }),
      create: () => ({
        listModels: ({ signal }) => new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new RuntimeError("cancelled", { kind: "cancelled", provider: "slowpoke" })), { once: true });
        })
      })
    };
    const registry = new ProviderRegistry({ drivers: [obedient], probeTimeoutMs: 20, probeHardTimeoutMs: 100 });
    assert.equal((await registry.inspectProvider("slowpoke")).timedOut, true);
    await wait(350); // well past probeHardTimeoutMs: the check was stopped and its answer stored
    const entry = await registry.inspectProvider("slowpoke");
    assert.equal(entry.status, "error");
    assert.equal(entry.timedOut, true);
    assert.match(entry.error, /Slowpoke did not answer within 0\.1 s, so the check was stopped/);
    assert.doesNotMatch(entry.error, /^cancelled$/);
  });

  it("a driver whose inspect() throws becomes an 'error' entry; the catalog still resolves", async () => {
    const broken = mockDriver("broken", { inspectError: new Error("inspect blew up") });
    const healthy = mockDriver("healthy");
    const registry = new ProviderRegistry({ drivers: [broken.driver, healthy.driver] });
    const cat = await registry.catalog();
    assert.equal(cat.providers[0].status, "error");
    assert.match(cat.providers[0].error, /Could not check BROKEN: inspect blew up/);
    assert.equal(cat.providers[1].status, "ready");
    assert.equal(cat.models.length, 1);
  });

  it("statuses: disabled, not installed, signed out, failed, and a driver's own explanation is kept", async () => {
    const off = mockDriver("off");
    const missing = mockDriver("missing", { installed: false });
    const signedOut = mockDriver("signedout", { listError: new RuntimeError("not signed in", { kind: "auth" }) });
    const failing = mockDriver("failing", { listError: new Error("spawn ENOENT") });
    const custom = {
      id: "custom", displayName: "Custom", create: () => { throw new Error("unreachable"); },
      inspect: () => ({ installed: false, binaryPath: "", error: "Custom path not found: C:\\typo\\x.exe" })
    };
    const registry = new ProviderRegistry({
      drivers: [off.driver, missing.driver, signedOut.driver, failing.driver, custom],
      configs: { off: { enabled: false } }
    });
    const cat = await registry.catalog();
    assert.deepEqual(cat.providers.map(p => p.status), ["disabled", "not_installed", "auth_required", "error", "not_installed"]);
    assert.equal(cat.providers[3].error, "spawn ENOENT");
    assert.equal(cat.providers[4].error, "Custom path not found: C:\\typo\\x.exe");
    // An inspect() that returns only what it found still yields a complete entry.
    assert.deepEqual(
      { id: cat.providers[4].id, displayName: cat.providers[4].displayName, enabled: cat.providers[4].enabled, models: cat.providers[4].models },
      { id: "custom", displayName: "Custom", enabled: true, models: [] }
    );
    assert.ok(cat.providers.every(p => PROVIDER_STATUSES.includes(p.status) && p.probed === true));
    assert.equal(off.state.listCalls + missing.state.listCalls, 0);
  });
});

describe("concurrent callers share one check", () => {
  it("two catalog() and three resolveSelection() calls at once launch each provider once", async () => {
    const alpha = mockDriver("alpha", { delayMs: 40 });
    const beta = mockDriver("beta", { delayMs: 40 });
    const registry = new ProviderRegistry({ drivers: [alpha.driver, beta.driver] });
    const runtime = new AgentRuntime({ registry });
    await Promise.all([
      runtime.catalog(), runtime.catalog(),
      runtime.resolveSelection(), runtime.resolveSelection(), runtime.resolveSelection()
    ]);
    assert.equal(alpha.state.listCalls, 1);
    assert.equal(beta.state.listCalls, 1);
  });

  it("a check started before configure() cannot overwrite the cache with the old config's answer", async () => {
    const alpha = mockDriver("alpha");
    const registry = new ProviderRegistry({ drivers: [alpha.driver], configs: { alpha: { binaryPath: "old", delayMs: 150 } } });

    const oldProbe = registry.inspectProvider("alpha");
    await wait(10);
    registry.configure("alpha", { binaryPath: "new", delayMs: 0 });
    const fresh = await registry.inspectProvider("alpha");
    assert.equal(fresh.binaryPath, "new");
    assert.equal(fresh.models[0].id, "alpha-new");

    const stale = await oldProbe; // the caller who asked before the change gets what it asked about
    assert.equal(stale.binaryPath, "old");
    await wait(30);
    const cached = await registry.inspectProvider("alpha");
    assert.equal(cached.binaryPath, "new", "the cache must hold the answer for the current config");
    assert.equal(cached.models[0].id, "alpha-new");
    assert.equal(alpha.state.listCalls, 2);
  });

  it("an old check that lands after configure(), with nobody asking again in between, is not cached", async () => {
    // Without a newer check to outrank it, only the configuration generation
    // keeps the old answer out of the cache.
    const alpha = mockDriver("alpha");
    const registry = new ProviderRegistry({ drivers: [alpha.driver], configs: { alpha: { binaryPath: "old", delayMs: 80 } } });
    const oldProbe = registry.inspectProvider("alpha");
    await wait(10);
    registry.configure("alpha", { binaryPath: "new", delayMs: 0 });
    assert.equal((await oldProbe).binaryPath, "old");
    assert.deepEqual(registry.cachedProviders(), [], "nothing is known about the new configuration yet");
    const fresh = await registry.inspectProvider("alpha");
    assert.equal(fresh.binaryPath, "new");
    assert.equal(fresh.models[0].id, "alpha-new");
    assert.equal(alpha.state.listCalls, 2);
  });

  it("configure() and register() both make the next call look again", async () => {
    const alpha = mockDriver("alpha");
    const registry = new ProviderRegistry({ drivers: [alpha.driver] });
    await registry.catalog();
    await registry.catalog();
    assert.equal(alpha.state.listCalls, 1);
    registry.configure("alpha", { enabled: false });
    assert.equal((await registry.catalog()).providers[0].status, "disabled");
    registry.configure("alpha", { enabled: true });
    assert.equal((await registry.catalog()).providers[0].status, "ready");
    registry.register(alpha.driver);
    await registry.catalog();
    assert.equal(alpha.state.listCalls, 3);
    await registry.catalog({ refresh: true });
    assert.equal(alpha.state.listCalls, 4);
  });

  it("cachedProviders() shows what is known without starting any check", async () => {
    const alpha = mockDriver("alpha");
    const beta = mockDriver("beta");
    const registry = new ProviderRegistry({ drivers: [alpha.driver, beta.driver] });
    assert.deepEqual(registry.cachedProviders(), []);
    await registry.inspectProvider("beta");
    await registry.inspectProvider("alpha", { probeModels: false });
    assert.deepEqual(registry.cachedProviders().map(p => p.id), ["beta"]);
    assert.deepEqual(registry.cachedProviders({ probed: false }).map(p => [p.id, p.status]), [["alpha", "installed"], ["beta", "ready"]]);
    assert.equal(alpha.state.listCalls, 0);
  });
});

describe("what a catalog entry says about installing and signing in", () => {
  const onWindows = process.platform === "win32";
  const installer = { win32: { url: "https://get.example.com/install.ps1", from: "get.example.com" } };
  const PICK = ["canInstall", "installFrom", "offered", "loginCommand", "updateCommand", "signInTakesCode"];
  const said = entry => Object.fromEntries(PICK.map(k => [k, entry[k]]));
  const look = async (more, config = {}, opts = { probeModels: false }) => {
    const { driver } = mockDriver("alpha", { installed: false });
    const registry = new ProviderRegistry({ drivers: [Object.assign(driver, more)], configs: { alpha: config }, probeTimeoutMs: 60 });
    return registry.inspectProvider("alpha", opts);
  };

  it("is always there, also for a driver that says nothing about it", async () => {
    const nothing = { canInstall: false, installFrom: "", offered: true, loginCommand: null, updateCommand: null, signInTakesCode: false };
    assert.deepEqual(said(await look({})), nothing);
    assert.deepEqual(said(await look({}, { enabled: false })), nothing);
    assert.deepEqual(said(await look({ inspect: () => { throw new Error("odd"); } })), nothing);
    assert.deepEqual(said(await look({ inspect: () => new Promise(() => {}) })), nothing, "one that ran out of time");
  });

  it("canInstall: an installer for this system, and no path the user or a variable set", { skip: !onWindows && "the installers are for Windows" }, async () => {
    const more = { installer, pathVariable: "JH_TEST_ALPHA_BINARY", signInTakesCode: true };
    const free = await look(more);
    assert.deepEqual([free.canInstall, free.installFrom, free.signInTakesCode], [true, "get.example.com", true]);
    assert.equal((await look(more, { binaryPath: "C:\\own\\alpha.exe" })).canInstall, false);
    assert.equal((await look(more, { binaryPath: "  " })).canInstall, true);
    process.env.JH_TEST_ALPHA_BINARY = "C:\\own\\alpha.exe";
    try { assert.equal((await look(more)).canInstall, false); } finally { delete process.env.JH_TEST_ALPHA_BINARY; }
    assert.equal((await look({ installer: { darwin: installer.win32 } })).canInstall, false);
    assert.equal((await look({ installer, inspect: () => ({ installed: false, canInstall: false }) })).canInstall, false, "the driver knows it would not help");
    assert.equal((await look({ installer, inspect: () => { throw new Error("odd"); } })).canInstall, true);
  });

  it("the commands are copies: changing one does not change what the next caller gets", async () => {
    const loginCommand = { command: "/bin/alpha", args: ["login"], env: { A: "1" } };
    const { driver } = mockDriver("alpha");
    driver.inspect = () => ({ installed: true, loginCommand, updateCommand: { command: "/bin/alpha", args: ["update"] } });
    const registry = new ProviderRegistry({ drivers: [driver] });
    const first = await registry.inspectProvider("alpha", { probeModels: false });
    first.loginCommand.args.push("--elsewhere");
    first.loginCommand.env.A = "2";
    first.updateCommand.args.length = 0;
    const second = await registry.inspectProvider("alpha", { probeModels: false });
    assert.deepEqual(second.loginCommand, { command: "/bin/alpha", args: ["login"], env: { A: "1" } });
    assert.deepEqual(second.updateCommand, { command: "/bin/alpha", args: ["update"] });
    assert.deepEqual(loginCommand.args, ["login"]);
  });

  it("when a check runs out of time, the commands an earlier look found are kept", async () => {
    const { driver } = mockDriver("alpha", { hang: true });
    driver.inspect = () => ({ installed: true, loginCommand: { command: "/bin/alpha", args: ["login"] } });
    const registry = new ProviderRegistry({ drivers: [driver], probeTimeoutMs: 60 });
    await registry.inspectProvider("alpha", { probeModels: false });
    const entry = await registry.inspectProvider("alpha");
    assert.equal(entry.timedOut, true);
    assert.deepEqual(entry.loginCommand, { command: "/bin/alpha", args: ["login"] });
  });
});
