// A made-up AI runtime that can install, update and sign in to its made-up
// programs: startSetup() starts nothing, it records the call and ends when
// the test says so.

/**
 * Give a fake runtime (test/http/core-helpers.mjs fakeRuntime) startSetup()
 * and registry.inspectProvider(). `providers` is the list the runtime was
 * made with: a test changes an entry there and the next look finds it.
 *
 * → the runtime, with
 *   setups   every startSetup() call: { id, action, signal, onUrl, scriptDir, codes, finish(out) }.
 *            Aborting the signal ends it as "cancelled", unless call.deaf.
 *   looks    every inspectProvider() call: { id, opts }
 *   onSetup  (call) => null to refuse it, a throw to fail it, or a promise to
 *            answer late; anything else accepts it. For a test to replace.
 *   onLook   (id, entry, opts) => the entry to answer with. For a test to replace.
 */
export function withSetup(runtime, providers) {
  const { registry } = runtime;
  runtime.setups = [];
  runtime.looks = [];
  runtime.onSetup = () => {};
  runtime.onLook = (id, entry) => entry;

  registry.inspectProvider = async (id, opts = {}) => {
    runtime.looks.push({ id, opts });
    const found = providers.find(p => p.id === id);
    return runtime.onLook(id, found ? { ...found } : null, opts);
  };

  runtime.startSetup = async (id, action, { signal, onUrl, scriptDir }) => {
    const over = Promise.withResolvers();
    const call = {
      id, action, signal, onUrl, scriptDir, codes: [], deaf: false, takesCode: action === "signin", reads: true,
      ended: false,
      finish(out = {}) { call.ended = true; over.resolve({ ok: false, reason: "", detail: "", ...out }); }
    };
    runtime.setups.push(call);
    signal.addEventListener("abort", () => { if (!call.deaf) call.finish({ reason: "cancelled" }); }, { once: true });
    if (await runtime.onSetup(call) === null) return null;
    return {
      takesCode: call.takesCode,
      sendCode(text) {
        if (!call.reads || call.ended) return false;
        call.codes.push(text);
        return true;
      },
      done: over.promise
    };
  };
  return runtime;
}

/** Two made-up programs: Alpha not installed yet, Beta installed and not signed in. */
export function setupProviders() {
  return [
    { id: "alpha", displayName: "Alpha", status: "not_installed", authenticated: false, installed: false, binaryPath: "",
      canInstall: true, installFrom: "alpha.example", offered: true, models: [] },
    { id: "beta", displayName: "Beta", status: "auth_required", authenticated: false, installed: true, binaryPath: "",
      canInstall: true, installFrom: "beta.example", offered: true, signInTakesCode: true, models: [] }
  ];
}
