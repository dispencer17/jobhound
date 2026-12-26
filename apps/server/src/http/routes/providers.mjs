// Providers and models: which AI subscriptions on this computer Job Hound may
// use, and which model does which stage of the work.
//
//   GET /api/providers[?refresh=1]   → { providers, models, fetchedAt, config, setup }
//   PUT /api/providers/:id           { enabled?, binaryPath? } → { id, config }
//   POST /api/providers/:id/setup    { action: "install" | "update" | "signin" } → 202 { id, setup },
//                                    or 200 { id, setup: null } when it is done already
//   DELETE /api/providers/:id/setup  → { id, setup: null }
//   POST /api/providers/:id/setup/code  { code } → { id }
//   GET /api/models                  → { models: { primary, stages } }
//   PUT /api/models                  { primary?, stages? } → { models }
//
// A paired phone gets the same answers without program paths, and with any
// error that names a local file replaced by a sentence (providerForPhone).
// The setup routes, and `setup` in the list, are only for the computer Job
// Hound runs on: they start programs there (domain/provider-setup.mjs).
//
// Nothing here knows the name of a provider or a model. The list of both is
// whatever the runtime finds installed and signed in on this machine, and a
// choice is only saved if it is on that list right now.
import { HttpError, sendJson, sendOk, readJson } from "../util.mjs";

// The stages a model can be chosen for (pipelines/llm.mjs resolves them).
export const STAGES = Object.freeze(["discover", "score", "tailor", "apply"]);

const PROVIDER_ROUTE = /^\/api\/providers\/([^/]+)$/;
const SETUP_ROUTE = /^\/api\/providers\/([^/]+)\/setup(\/code)?$/;
const MAX_PATH = 1024;
// An action, or a pasted code: a few thousand characters at most.
const SMALL_BODY = 64 * 1024;

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

const emptyModels = () => ({ primary: null, stages: Object.fromEntries(STAGES.map(stage => [stage, null])) });

// What is stored may be older than this code, or hand-edited: read it into the
// full shape so every stage is always present.
function modelsOf(stored) {
  const out = emptyModels();
  if (!isObject(stored)) return out;
  if (isObject(stored.primary)) out.primary = stored.primary;
  if (isObject(stored.stages)) {
    for (const stage of STAGES) if (isObject(stored.stages[stage])) out.stages[stage] = stored.stages[stage];
  }
  return out;
}

// What a paired phone is shown. A phone may switch providers on and off and
// pick models, but where a program is installed, and an error that names a
// file or folder on the computer, tell a lost or borrowed phone about the
// user's machine and help nobody holding it: the phone cannot fix a path.

// Text that names something on this computer's disk: a drive ("C:\", "D:/"),
// a network share or any other backslash path, a home folder ("~/"), a file
// address ("file:///…"), or an absolute path ("/usr/local/bin/x"). Web
// addresses are taken out first, so "https://example.com/help" in an error
// is not mistaken for a folder.
const WEB_ADDRESS = /\bhttps?:\/\/[^\s]+/gi;
const LOCAL_PATH = /[A-Za-z]:[\\/]|\\|\bfile:\/|(?:^|[\s"'`(=:[,])~[\\/]|(?:^|[\s"'`(=:[,])\/[^\s/]/i;

export function namesLocalPath(text) {
  return typeof text === "string" && LOCAL_PATH.test(text.replace(WEB_ADDRESS, ""));
}

const HIDDEN_ERROR = "This provider reported a problem that names files on the computer, so the details are shown only on the computer Job Hound runs on.";

// Text anywhere in a value (a string, or the strings inside a list or an
// object: a sign-in command is { command: "<the program's full path>", args }) that
// names a local path. The models list is a few levels deep at most.
function mentionsLocalPath(value, depth = 0) {
  if (typeof value === "string") return namesLocalPath(value);
  if (depth > 4 || value === null || typeof value !== "object") return false;
  return Object.values(value).some(v => mentionsLocalPath(v, depth + 1));
}

// One catalog entry as a phone sees it: no program path, and no text that
// names a local file. Everything else (name, status, where the program came
// from, models) is unchanged.
function providerForPhone(entry) {
  if (!isObject(entry)) return entry;
  const out = [];
  for (const [key, value] of Object.entries(entry)) {
    if (key === "binaryPath") continue;
    if (key === "error" && namesLocalPath(value)) { out.push([key, HIDDEN_ERROR]); continue; }
    // Anything else a driver added (a hint, a version line, the command that
    // signs in to its program) that names a local path is left out rather
    // than reworded: it is not needed to choose, and a phone cannot run it.
    // The models are what a phone chooses from, and hold no paths: kept whole.
    if (key === "models") { out.push([key, value]); continue; }
    if (key !== "error" && key !== "id" && key !== "displayName" && mentionsLocalPath(value)) continue;
    out.push([key, value]);
  }
  // fromEntries, not assignment: a key called "__proto__" stays a plain key.
  return Object.fromEntries(out);
}

// The stored `providers` setting as a phone sees it: on or off, no paths.
function configForPhone(config) {
  if (!isObject(config)) return {};
  return Object.fromEntries(Object.entries(config).map(([id, entry]) => {
    if (!isObject(entry)) return [id, entry];
    const { binaryPath, ...rest } = entry;
    return [id, rest];
  }));
}

/**
 * A settings row as a paired phone may see it. The `providers` row is the
 * same setting this file serves, so it gets the same trimming wherever it
 * leaves the server (GET /api/settings, the live feed); every other row is
 * returned as it is, the very same object.
 */
export function settingRowForPhone(row) {
  if (!isObject(row) || row.key !== "providers") return row;
  return { ...row, payload: configForPhone(row.payload) };
}

// The two things a provider can be told: whether to use it, and where its
// program is when it is not in the usual place.
function configOf(entry) {
  const cfg = isObject(entry) ? entry : {};
  return { enabled: cfg.enabled !== false, binaryPath: typeof cfg.binaryPath === "string" ? cfg.binaryPath.trim() : "" };
}

/**
 * Make the runtime's provider registry match the `providers` setting.
 * app.mjs calls this at start and whenever the setting changes; the PUT route
 * calls it too, so the change is in force before the route answers.
 *
 * Every registered provider is looked at, not just the ones in the setting: a
 * provider whose entry was removed must go back to "on, found automatically".
 * Only a provider whose configuration really differs is touched, because
 * configuring one throws away what the runtime knows about it (its model
 * list), and the next look would start its program again for nothing.
 * → the ids that changed
 */
export function applyProviderConfig(runtime, setting) {
  const registry = runtime?.registry;
  if (!registry || typeof registry.configure !== "function" || typeof registry.listDriverIds !== "function") return [];
  const all = isObject(setting) ? setting : {};
  const changed = [];
  for (const id of registry.listDriverIds()) {
    const want = configOf(Object.hasOwn(all, id) ? all[id] : null);
    const have = configOf(typeof registry.getConfig === "function" ? registry.getConfig(id) : null);
    if (want.enabled === have.enabled && want.binaryPath === have.binaryPath) continue;
    registry.configure(id, want);
    changed.push(id);
  }
  return changed;
}

/**
 * applyProviderConfig(), and what goes with it: an install or sign-in under
 * way for a provider that was switched off or given another program is
 * stopped. Not waited for: the feed says when it is gone.
 */
export function followProviderConfig({ runtime, providerSetup }, setting) {
  const changed = applyProviderConfig(runtime, setting);
  const jobs = changed.length ? providerSetup.all() : {};
  for (const id of changed) if (jobs[id]?.state === "running") providerSetup.cancel(id);
  return changed;
}

// The providers in a catalog that could answer a call now (switched on and
// signed in). The same test as pipelines/llm.mjs canAnswer, which the search
// and the scheduler use.
const readyIds = providers => providers
  .filter(p => isObject(p) && p.enabled !== false && p.authenticated === true && (p.status === "ready" || p.status === "no_models"))
  .map(p => String(p.id)).sort();

export function routes(ctx) {
  const { store, runtime, events, providerSetup } = ctx;
  // Which providers were ready when the list was last read here (null: not
  // read yet). See the GET below.
  let lastReady = null;

  const providerIds = () => (typeof runtime?.registry?.listDriverIds === "function" ? runtime.registry.listDriverIds() : []);

  // One selection from a request body → what is stored, or a 400 that says
  // which choice is wrong and what the user can do about it.
  function checkSelection(sel, where, catalog) {
    if (sel === null) return null;
    if (!isObject(sel)) throw new HttpError(400, `The model for ${where} must be { provider, model, effort } or null.`);
    const provider = typeof sel.provider === "string" ? sel.provider.trim() : "";
    const model = typeof sel.model === "string" ? sel.model.trim() : "";
    if (sel.effort !== undefined && sel.effort !== null && typeof sel.effort !== "string") {
      throw new HttpError(400, `The effort for ${where} must be text.`);
    }
    const effort = typeof sel.effort === "string" ? sel.effort.trim() : "";
    if (!provider || !model) throw new HttpError(400, `The model for ${where} needs both a provider and a model.`);

    const entry = (Array.isArray(catalog?.providers) ? catalog.providers : []).find(p => p?.id === provider);
    if (!entry) throw new HttpError(400, `The provider chosen for ${where} ("${provider}") is not available on this computer.`);
    const name = entry.displayName || provider;
    if (entry.enabled === false) throw new HttpError(400, `${name} is turned off, so it cannot be chosen for ${where}. Turn it on first.`);
    const found = (Array.isArray(entry.models) ? entry.models : []).find(m => m?.id === model);
    if (!found) {
      throw new HttpError(400, `${name} does not list a model called "${model}" right now, so it cannot be chosen for ${where}. ` +
        "Refresh the list and pick again.");
    }
    const efforts = Array.isArray(found.efforts) ? found.efforts : [];
    if (effort && !efforts.includes(effort)) {
      throw new HttpError(400, efforts.length
        ? `"${effort}" is not an effort level of ${found.displayName || model}. Choose one of: ${efforts.join(", ")}.`
        : `${found.displayName || model} has no effort levels, so leave the effort for ${where} empty.`);
    }
    return { provider, model, effort };
  }

  async function putModels(req, res) {
    const body = await readJson(req);
    if (!isObject(body)) throw new HttpError(400, "Send the model choices as { \"primary\": ..., \"stages\": { ... } }.");
    for (const key of Object.keys(body)) {
      if (key !== "primary" && key !== "stages") throw new HttpError(400, `"${key}" is not part of the model choices (primary, stages).`);
    }
    if (body.stages !== undefined && !isObject(body.stages)) throw new HttpError(400, "The stages must be an object of { stage: choice }.");
    for (const stage of Object.keys(body.stages || {})) {
      if (!STAGES.includes(stage)) throw new HttpError(400, `"${stage}" is not a stage. The stages are ${STAGES.join(", ")}.`);
    }

    // The live list, never a remembered one: a model that has since gone
    // would be saved and then fail in the middle of a search.
    const catalog = await runtime.catalog();
    const next = {};
    if (body.primary !== undefined) next.primary = checkSelection(body.primary, "everyday use", catalog);
    const stages = {};
    for (const [stage, sel] of Object.entries(body.stages || {})) stages[stage] = checkSelection(sel, `the "${stage}" stage`, catalog);

    // Whatever the request left out keeps the value it had; null clears one.
    const row = store.updateSetting("models", stored => {
      const models = modelsOf(stored);
      if (next.primary !== undefined) models.primary = next.primary;
      Object.assign(models.stages, stages);
      return models;
    }, emptyModels());
    events.publish("providers", { changed: "models" });
    sendOk(res, { models: modelsOf(row.payload) });
  }

  async function putProvider(req, res, id, who) {
    if (!providerIds().includes(id)) throw new HttpError(404, `There is no provider called "${id}" on this computer.`);
    const body = await readJson(req);
    if (!isObject(body)) throw new HttpError(400, "Send the change as { \"enabled\": true or false, \"binaryPath\": \"...\" }.");
    for (const key of Object.keys(body)) {
      if (key !== "enabled" && key !== "binaryPath") throw new HttpError(400, `"${key}" is not something a provider can be told (enabled, binaryPath).`);
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new HttpError(400, "\"enabled\" must be true or false.");
    if (body.binaryPath !== undefined && body.binaryPath !== null && typeof body.binaryPath !== "string") {
      throw new HttpError(400, "\"binaryPath\" must be the path of the provider's program, as text.");
    }
    if (body.enabled === undefined && body.binaryPath === undefined) throw new HttpError(400, "Nothing to change: send \"enabled\", \"binaryPath\" or both.");

    const binaryPath = body.binaryPath === undefined ? undefined : String(body.binaryPath ?? "").trim();
    if (binaryPath !== undefined) {
      // That path is a program this computer will start. Choosing it is for
      // the person sitting at the computer, not for a paired phone — a lost
      // phone must not be able to make the PC run a file of its choosing.
      if (!who?.trusted) throw new HttpError(403, "A provider's program path can only be changed on the computer Job Hound runs on.");
      if (binaryPath.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(binaryPath)) throw new HttpError(400, "That program path is not valid.");
    }

    const row = store.updateSetting("providers", stored => {
      const all = isObject(stored) ? stored : {};
      const entry = { ...(isObject(all[id]) ? all[id] : {}) };
      if (body.enabled !== undefined) entry.enabled = body.enabled;
      if (binaryPath !== undefined) {
        if (binaryPath) entry.binaryPath = binaryPath;
        else delete entry.binaryPath;         // empty means "find it yourself again"
      }
      return { ...all, [id]: entry };
    }, {});
    // Also done by app.mjs when the setting's change event arrives; repeated
    // here so the route works the same wherever it is mounted. The second
    // call finds nothing left to change.
    followProviderConfig(ctx, row.payload);
    events.publish("providers", { changed: "providers", id });
    sendOk(res, { id, config: who?.trusted ? row.payload : configForPhone(row.payload) });
  }

  // The one field a setup request may carry. Anything else is refused: which
  // program is fetched, and from where, is never the browser's to say.
  async function oneField(req, name) {
    const body = await readJson(req, SMALL_BODY);
    if (!isObject(body)) throw new HttpError(400, `Send this as { "${name}": "..." }.`);
    for (const key of Object.keys(body)) {
      if (key !== name) throw new HttpError(400, `"${key.slice(0, 40)}" is not something this can be told ("${name}").`);
    }
    return body[name];
  }

  // Installing, updating or signing in to a provider's program.
  async function setupRoute(req, res, name, forCode, who) {
    const { method } = req;
    if (forCode ? method !== "POST" : method !== "POST" && method !== "DELETE") {
      throw new HttpError(405, forCode ? "A sign-in code is sent with POST." : "Setting up a program is started with POST and stopped with DELETE.");
    }
    // Before anything else is said: these start programs on this computer.
    if (!who?.trusted) throw new HttpError(403, "An AI program can only be installed or signed in to on the computer Job Hound runs on.");
    let id;
    try { id = decodeURIComponent(name); } catch { id = null; }
    if (!providerIds().includes(id)) throw new HttpError(404, "There is no provider with that name on this computer.");

    if (forCode) {
      providerSetup.sendCode(id, await oneField(req, "code"));
      sendOk(res, { id });
    } else if (method === "POST") {
      const setup = await providerSetup.start(id, await oneField(req, "action"));
      sendJson(res, setup ? 202 : 200, { ok: true, id, setup });
    } else {
      await providerSetup.cancel(id);
      sendOk(res, { id, setup: null });
    }
  }

  return async function providerRoutes(req, res, url, who) {
    const { pathname } = url;
    const { method } = req;

    if (pathname === "/api/providers") {
      if (method !== "GET") throw new HttpError(405, "The provider list can only be read. Change one provider with PUT /api/providers/<id>.");
      const asked = url.searchParams.get("refresh");
      const refresh = asked !== null && asked !== "" && asked !== "0" && asked !== "false";
      // Never rejects: a provider that fails or hangs is in the list with its reason.
      const catalog = await runtime.catalog({ refresh });
      const config = store.getSetting("providers", {});
      const providers = Array.isArray(catalog.providers) ? catalog.providers : [];
      // A fresh look may have found something new (the user just signed in):
      // other open windows are told to read the list again. So is a plain
      // read that finds a different set of providers ready than the last one
      // did — the runtime looks again by itself once its list is a minute
      // old, so signing in to a provider's program outside Job Hound and then
      // opening this list is enough. The scheduler hears the same event and
      // can start a search that was waiting for a provider. A window that
      // reads the list because of this event finds the same set, so it does
      // not set off another.
      const readyNow = readyIds(providers);
      const ready = readyNow.join("\n");
      if (refresh || ready !== lastReady) events.publish("providers", { changed: "catalog" });
      lastReady = ready;
      // An install or sign-in that failed, for a provider that is ready after
      // all (the user did it another way): there is nothing left to report.
      const jobs = providerSetup.all();
      for (const id of readyNow) if (jobs[id]?.state === "failed") providerSetup.cancel(id);
      sendOk(res, who?.trusted
        ? { providers, models: catalog.models, fetchedAt: catalog.fetchedAt, config: isObject(config) ? config : {}, setup: providerSetup.all() }
        : { providers: providers.map(providerForPhone), models: catalog.models, fetchedAt: catalog.fetchedAt, config: configForPhone(config) });
      return true;
    }

    const s = SETUP_ROUTE.exec(pathname);
    if (s) {
      await setupRoute(req, res, s[1], Boolean(s[2]), who);
      return true;
    }

    const m = PROVIDER_ROUTE.exec(pathname);
    if (m) {
      if (method !== "PUT") throw new HttpError(405, "A provider is changed with PUT.");
      let id;
      try { id = decodeURIComponent(m[1]); }
      catch { throw new HttpError(404, "There is no provider with that name on this computer."); }
      await putProvider(req, res, id, who);
      return true;
    }

    if (pathname === "/api/models") {
      if (method === "GET") {
        sendOk(res, { models: modelsOf(store.getSetting("models", null)) });
        return true;
      }
      if (method === "PUT") {
        await putModels(req, res);
        return true;
      }
      throw new HttpError(405, "The model choices can be read with GET or saved with PUT.");
    }

    return false;
  };
}
