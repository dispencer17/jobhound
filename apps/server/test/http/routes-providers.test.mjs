// http/routes/providers.mjs: the provider list, turning a provider on or off,
// where its program is, and which model does which stage.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import { boot, fakeRuntime, defaultProviders, until, T0 } from "./core-helpers.mjs";
import { withSetup, setupProviders } from "../domain/provider-setup-fakes.mjs";
import { applyProviderConfig, namesLocalPath, STAGES } from "../../src/http/routes/providers.mjs";

const EMPTY_MODELS = { primary: null, stages: { discover: null, score: null, tailor: null, apply: null } };

describe("GET /api/providers", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  test("answers with the runtime's catalog and the stored config", async () => {
    const res = await app.request("GET", "/api/providers");
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.providers.map(p => p.id), ["alpha", "beta"]);
    assert.deepEqual(res.json.models.map(m => m.id), ["alpha-large", "alpha-small", "beta-one"]);
    assert.equal(res.json.fetchedAt, "2026-12-08T10:00:00.000Z");
    assert.deepEqual(res.json.config, {});
    assert.deepEqual(app.runtime.catalogCalls.at(-1), { refresh: false });
  });

  test("?refresh=1 asks the runtime to look again and tells the open windows", async () => {
    const feed = await app.feed();
    try {
      await feed.next("hello");
      const res = await app.request("GET", "/api/providers?refresh=1");
      assert.equal(res.status, 200);
      assert.deepEqual(app.runtime.catalogCalls.at(-1), { refresh: true });
      assert.deepEqual((await feed.next("providers")).data, { changed: "catalog" });
    } finally { feed.close(); }
    for (const [query, refresh] of [["?refresh=0", false], ["?refresh=false", false], ["?refresh=", false], ["?refresh=true", true]]) {
      await app.request("GET", `/api/providers${query}`);
      assert.deepEqual(app.runtime.catalogCalls.at(-1), { refresh }, query);
    }
  });

  test("a stored config is passed through; a broken one reads as empty", async () => {
    app.store.setSetting("providers", { alpha: { enabled: false } });
    assert.deepEqual((await app.request("GET", "/api/providers")).json.config, { alpha: { enabled: false } });
    app.store.setSetting("providers", ["not", "a", "map"]);
    assert.deepEqual((await app.request("GET", "/api/providers")).json.config, {});
    app.store.setSetting("providers", {});
  });

  test("the list is read-only", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await app.request(method, "/api/providers", { json: {} });
      assert.equal(res.status, 405, method);
      assert.equal(res.json.ok, false);
    }
  });
});

// Signing in to a provider's program outside Job Hound changes no setting.
// The next read of the list finds it ready, and that is announced: the other
// windows read the list again, and the scheduler can start a search that was
// waiting for a provider (scheduler.mjs).
describe("GET /api/providers when the set of ready providers changed", () => {
  let app;
  const providers = defaultProviders();
  Object.assign(providers[0], { status: "auth_required", authenticated: false });
  const heard = [];
  before(async () => {
    app = await boot({ runtime: fakeRuntime(providers) });
    app.events.listen((type, data) => { if (type === "providers") heard.push(data); });
  });
  after(() => app.close());

  test("the first read announces the list; the same list again announces nothing", async () => {
    assert.equal((await app.request("GET", "/api/providers")).status, 200);
    assert.deepEqual(heard, [{ changed: "catalog" }]);
    await app.request("GET", "/api/providers");
    await app.request("GET", "/api/providers", { headers: { "x-who": "paired" } });
    assert.equal(heard.length, 1, "a window reading because of the event does not set off another");
  });

  test("a provider found signed in is announced once", async () => {
    Object.assign(providers[0], { status: "ready", authenticated: true });
    await app.request("GET", "/api/providers");
    assert.equal(heard.length, 2);
    await app.request("GET", "/api/providers");
    assert.equal(heard.length, 2);
  });

  test("so is one that is no longer ready, or switched off", async () => {
    Object.assign(providers[1], { status: "auth_required", authenticated: false });
    await app.request("GET", "/api/providers");
    assert.equal(heard.length, 3);
    app.runtime.registry.configure("alpha", { enabled: false });
    await app.request("GET", "/api/providers");
    assert.equal(heard.length, 4);
  });

  test("Check again (refresh) is announced even when nothing changed", async () => {
    await app.request("GET", "/api/providers?refresh=1");
    assert.equal(heard.length, 5);
    assert.deepEqual(heard.at(-1), { changed: "catalog" });
  });
});

describe("GET /api/providers from a paired phone", () => {
  // What a lost or borrowed phone could learn about the computer: where each
  // program is installed and what a failed check said, which can name folders.
  const LOCAL = "C:\\Users\\someone\\AppData\\Roaming\\npm\\alpha.cmd";
  let app;
  before(async () => {
    const providers = defaultProviders();
    providers[0].binaryPath = LOCAL;
    providers[0].error = `Custom path not found: ${LOCAL}`;
    providers[1].binaryPath = "/home/someone/.local/bin/beta";
    providers[1].error = "Beta did not answer within 60 s, so the check was stopped. See https://example.com/help/beta for help.";
    providers.push({ id: "gamma", displayName: "Gamma", status: "error", installed: true, binaryPath: "/usr/local/bin/gamma",
      error: "spawn /usr/local/bin/gamma EACCES", models: [] });
    providers.push({ id: "delta", displayName: "Delta", status: "error", installed: true, binaryPath: "",
      error: "Could not open ~/.delta/config.json", models: [] });
    providers.push({ id: "omega", displayName: "Omega", status: "error", installed: true, binaryPath: "",
      error: "Failed to start \\\\fileserver\\tools\\omega.exe", models: [] });
    app = await boot({ runtime: fakeRuntime(providers) });
    app.store.setSetting("providers", { alpha: { enabled: true, binaryPath: LOCAL }, beta: { enabled: false } });
  });
  after(() => app.close());

  test("the computer itself still sees every path and every error as it is", async () => {
    const res = await app.request("GET", "/api/providers");
    assert.equal(res.json.providers[0].binaryPath, LOCAL);
    assert.equal(res.json.providers[0].error, `Custom path not found: ${LOCAL}`);
    assert.equal(res.json.config.alpha.binaryPath, LOCAL);
  });

  test("a phone gets no program paths, and an error that names a local file becomes a sentence", async () => {
    const res = await app.request("GET", "/api/providers", { headers: { "x-who": "paired" } });
    assert.equal(res.status, 200);
    for (const p of res.json.providers) assert.equal(Object.hasOwn(p, "binaryPath"), false, p.id);
    assert.deepEqual(res.json.config, { alpha: { enabled: true }, beta: { enabled: false } });
    for (const secret of [LOCAL, "AppData", "/home/someone", "/usr/local/bin", "~/.delta", "fileserver"]) {
      assert.ok(!res.text.includes(secret.replace(/\\/g, "\\\\")) && !res.text.includes(secret), secret);
    }
    const byId = Object.fromEntries(res.json.providers.map(p => [p.id, p]));
    for (const id of ["alpha", "gamma", "delta", "omega"]) {
      assert.match(byId[id].error, /^[A-Z].*\.$/, id);
      assert.match(byId[id].error, /on the computer/, id);
    }
    assert.equal(byId.beta.error, "Beta did not answer within 60 s, so the check was stopped. See https://example.com/help/beta for help.",
      "an error with no local path in it (a web address is not one) is passed on as it is");
    // Everything else about a provider is still there for the phone to show.
    assert.equal(byId.alpha.displayName, "Alpha");
    assert.deepEqual(byId.alpha.models.map(m => m.id), ["alpha-large", "alpha-small"]);
    assert.deepEqual(res.json.models.map(m => m.id), ["alpha-large", "alpha-small", "beta-one"]);
  });

  test("where a program came from is shown on both; the command that signs in to it, with its path, only on the computer", async () => {
    // What the runtime reports for a program found in the user's own install
    // folder: its source ("custom", "bundled", "path" or "none") and the
    // command a host could run to sign in, which names the program's path.
    const providers = defaultProviders();
    Object.assign(providers[0], {
      binaryPath: LOCAL, binarySource: "path",
      loginCommand: { command: LOCAL, args: ["auth", "login"] },
      loginHint: `Sign in with your account: in PowerShell run & "${LOCAL}" auth login.`
    });
    Object.assign(providers[1], { binarySource: "none", loginCommand: null, loginHint: "Run `beta auth login` in a terminal." });
    const own = await boot({ runtime: fakeRuntime(providers) });
    try {
      const mine = await own.request("GET", "/api/providers");
      assert.equal(mine.json.providers[0].binarySource, "path");
      assert.deepEqual(mine.json.providers[0].loginCommand, { command: LOCAL, args: ["auth", "login"] });

      const phone = await own.request("GET", "/api/providers", { headers: { "x-who": "paired" } });
      const [alpha, beta] = phone.json.providers;
      assert.equal(alpha.binarySource, "path", "the source is a word, not a place");
      assert.equal(Object.hasOwn(alpha, "loginCommand"), false, "a phone cannot run a program on the computer, and its path names a folder");
      assert.equal(Object.hasOwn(alpha, "loginHint"), false, "a hint naming the program's path is left out");
      assert.equal(beta.binarySource, "none");
      assert.equal(beta.loginHint, "Run `beta auth login` in a terminal.");
      assert.ok(!phone.text.includes("AppData"), phone.text);
      // The models a phone chooses from are passed on whole, whatever their descriptions say.
      assert.deepEqual(alpha.models.map(m => m.id), ["alpha-large", "alpha-small"]);
    } finally { await own.close(); }
  });

  test("nor does a phone get the command that updates a program", async () => {
    const providers = defaultProviders();
    Object.assign(providers[0], { needsUpdate: true, updateCommand: { command: LOCAL, args: ["update"] }, canInstall: true, installFrom: "alpha.example" });
    const own = await boot({ runtime: fakeRuntime(providers) });
    try {
      assert.deepEqual((await own.request("GET", "/api/providers")).json.providers[0].updateCommand, { command: LOCAL, args: ["update"] });
      const phone = await own.request("GET", "/api/providers", { headers: { "x-who": "paired" } });
      assert.equal(Object.hasOwn(phone.json.providers[0], "updateCommand"), false);
      assert.ok(!phone.text.includes("AppData"), phone.text);
    } finally { await own.close(); }
  });

  test("a model whose description happens to look like a path is still listed for a phone", async () => {
    const providers = defaultProviders();
    providers[0].models[0].description = "Fast and cheap /quick replies";
    const own = await boot({ runtime: fakeRuntime(providers) });
    try {
      const phone = await own.request("GET", "/api/providers", { headers: { "x-who": "paired" } });
      assert.deepEqual(phone.json.providers[0].models.map(m => m.id), ["alpha-large", "alpha-small"]);
    } finally { await own.close(); }
  });

  test("namesLocalPath tells a local path from a web address or ordinary words", () => {
    for (const text of [
      "Custom path not found: C:\\tools\\a.exe", "Missing D:/apps/a", "spawn /usr/bin/a ENOENT", "at \\\\server\\share",
      "Could not open ~/.config/a", "see file:///home/me/log.txt", "(/opt/a/b)", "%APPDATA%\\npm\\a.cmd", "\"/etc/a\" is unreadable"
    ]) assert.equal(namesLocalPath(text), true, text);
    for (const text of [
      "Alpha is not signed in. Run its login command, then refresh.", "See https://example.com/help/a for help.",
      "and/or", "60 s/min", "The config file: not found.", "It did not answer within 60 s, so the check was stopped.", "", undefined, null, 5
    ]) assert.equal(namesLocalPath(text), false, String(text));
  });

  test("the answer to a phone's PUT carries no program paths either", async () => {
    const res = await app.request("PUT", "/api/providers/beta", { json: { enabled: true }, headers: { "x-who": "paired" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.config, { alpha: { enabled: true }, beta: { enabled: true } });
    assert.ok(!res.text.includes("AppData"));
    assert.equal(app.store.getSetting("providers").alpha.binaryPath, LOCAL, "what is stored is not changed by trimming the answer");
  });
});

describe("PUT /api/providers/:id", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  const put = (id, json, headers) => app.request("PUT", `/api/providers/${id}`, { json, headers });

  test("turning a provider off saves the setting, configures the runtime and tells the open windows", async () => {
    const feed = await app.feed();
    try {
      await feed.next("hello");
      const res = await put("alpha", { enabled: false });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { ok: true, id: "alpha", config: { alpha: { enabled: false } } });
      assert.deepEqual(app.store.getSetting("providers"), { alpha: { enabled: false } });
      assert.deepEqual(app.runtime.registry.getConfig("alpha"), { enabled: false, binaryPath: "" });
      assert.deepEqual((await feed.next("providers")).data, { changed: "providers", id: "alpha" });
      // The catalog now shows it off.
      const list = await app.request("GET", "/api/providers");
      assert.equal(list.json.providers.find(p => p.id === "alpha").enabled, false);
    } finally { feed.close(); }
  });

  test("a program path is saved and handed to the runtime; an empty one goes back to finding it", async () => {
    const res = await put("beta", { binaryPath: "  C:/Tools/beta/beta.exe  " });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.config.beta, { binaryPath: "C:/Tools/beta/beta.exe" });
    assert.deepEqual(res.json.config.alpha, { enabled: false }, "the other provider is kept");
    assert.equal(app.runtime.registry.getConfig("beta").binaryPath, "C:/Tools/beta/beta.exe");

    const both = await put("beta", { enabled: true, binaryPath: "C:/Tools/beta/beta2.exe" });
    assert.deepEqual(both.json.config.beta, { enabled: true, binaryPath: "C:/Tools/beta/beta2.exe" });

    for (const cleared of ["", null]) {
      await put("beta", { binaryPath: "C:/x.exe" });
      const res2 = await put("beta", { binaryPath: cleared });
      assert.equal(res2.status, 200);
      assert.deepEqual(res2.json.config.beta, { enabled: true }, String(cleared));
      assert.equal(app.runtime.registry.getConfig("beta").binaryPath, "");
    }
  });

  test("a paired phone may switch a provider but may not choose a program for the computer to run", async () => {
    const before = app.store.getSetting("providers");
    const configured = app.runtime.configured.length;
    for (const body of [{ binaryPath: "C:/evil.exe" }, { enabled: true, binaryPath: "C:/evil.exe" }, { binaryPath: "" }]) {
      const res = await put("beta", body, { "x-who": "paired" });
      assert.equal(res.status, 403, JSON.stringify(body));
      assert.match(res.json.error, /only be changed on the computer/);
    }
    assert.deepEqual(app.store.getSetting("providers"), before);
    assert.equal(app.runtime.configured.length, configured, "the runtime was not touched");

    const toggled = await put("beta", { enabled: false }, { "x-who": "paired" });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.json.config.beta.enabled, false);
    await put("beta", { enabled: true });
  });

  test("an unpaired device cannot change anything", async () => {
    const res = await put("alpha", { enabled: true }, { "x-who": "stranger" });
    assert.equal(res.status, 401);
    assert.equal(app.store.getSetting("providers").alpha.enabled, false);
  });

  test("a provider this computer does not have is a 404", async () => {
    for (const id of ["gamma", "constructor", "__proto__", "%E0%A4%A", "a%2Fb"]) {
      const res = await put(id, { enabled: true });
      assert.equal(res.status, 404, id);
      assert.equal(res.json.ok, false);
    }
    assert.equal(Object.hasOwn(app.store.getSetting("providers"), "gamma"), false);
  });

  test("a body that is not a change is a 400 that says what to send", async () => {
    const before = app.store.getSetting("providers");
    for (const [body, pattern] of [
      [[], /"enabled"/],
      [{}, /Nothing to change/],
      [{ enabled: "yes" }, /true or false/],
      [{ enabled: 1 }, /true or false/],
      [{ binaryPath: 5 }, /as text/],
      [{ binaryPath: ["a"] }, /as text/],
      [{ binaryPath: "C:/a\u0000.exe" }, /not valid/],
      [{ binaryPath: "C:/a\n.exe" }, /not valid/],
      [{ binaryPath: `C:/${"a".repeat(1100)}.exe` }, /not valid/],
      [{ enabled: true, args: ["--danger"] }, /"args" is not something/]
    ]) {
      const res = await put("alpha", body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
      assert.match(res.json.error, pattern);
    }
    const broken = await app.request("PUT", "/api/providers/alpha", { body: "{nope", headers: { "content-type": "application/json" } });
    assert.equal(broken.status, 400);
    assert.deepEqual(app.store.getSetting("providers"), before);
  });

  test("a provider is only changed with PUT", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await app.request(method, "/api/providers/alpha", { json: method === "GET" ? undefined : { enabled: true } });
      assert.equal(res.status, 405, method);
    }
    assert.equal((await app.request("PUT", "/api/providers/alpha/extra", { json: { enabled: true } })).status, 404);
  });
});

// Installing, updating and signing in to a provider's program: the routes.
// What a job does from start to end is domain/provider-setup.test.mjs.
describe("/api/providers/:id/setup", () => {
  const phone = { "x-who": "paired" };

  /** An app whose runtime can set programs up (and starts nothing). */
  async function app(t) {
    const providers = setupProviders();
    const runtime = withSetup(fakeRuntime(providers), providers);
    const own = await boot({ runtime });
    t.after(() => own.close());
    return Object.assign(own, {
      providers, runtime,
      post: (id, json, headers) => own.request("POST", `/api/providers/${id}/setup`, { json, headers }),
      stop: (id, headers) => own.request("DELETE", `/api/providers/${id}/setup`, { headers }),
      code: (id, json, headers) => own.request("POST", `/api/providers/${id}/setup/code`, { json, headers }),
      jobs: async () => (await own.request("GET", "/api/providers")).json.setup
    });
  }

  test("a start is a 202 with the job, and the list has it from then on", async t => {
    const own = await app(t);
    assert.deepEqual(await own.jobs(), {});
    const res = await own.post("alpha", { action: "install" });
    assert.equal(res.status, 202);
    const setup = { action: "install", state: "running", startedAt: T0, url: "", takesCode: false, message: "", detail: "" };
    assert.deepEqual(res.json, { ok: true, id: "alpha", setup });
    assert.deepEqual(await own.jobs(), { alpha: setup });
    assert.deepEqual(own.runtime.setups.map(c => [c.id, c.action]), [["alpha", "install"]]);
  });

  test("two starts in the same moment: one 202 and one 409", async t => {
    const own = await app(t);
    const answers = await Promise.all([own.post("alpha", { action: "install" }), own.post("alpha", { action: "install" })]);
    assert.deepEqual(answers.map(r => r.status).sort(), [202, 409]);
    assert.match(answers.find(r => r.status === 409).json.error, /already busy/);
    assert.equal(own.runtime.setups.length, 1);
  });

  test("a body that asks for anything else is a 400, and nothing starts", async t => {
    const own = await app(t);
    for (const [body, pattern] of [
      [{}, /"install", "update" or "signin"/],
      [{ action: "uninstall" }, /"install", "update" or "signin"/],
      [{ action: ["install"] }, /"install", "update" or "signin"/],
      [{ action: "install", url: "https://alpha.example/other.ps1" }, /"url" is not/],
      [[], /"action"/]
    ]) {
      const res = await own.post("alpha", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, pattern);
    }
    const large = await own.post("alpha", { action: "install", more: "x".repeat(100 * 1024) });
    assert.equal(large.status, 413);
    assert.equal(own.runtime.setups.length, 0);
  });

  test("not possible for this program, or with this runtime: 400", async t => {
    const own = await app(t);
    own.runtime.onSetup = () => null;
    const res = await own.post("alpha", { action: "install" });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /can't install Alpha/);

    const old = await boot();
    t.after(() => old.close());
    const none = await old.request("POST", "/api/providers/alpha/setup", { json: { action: "install" } });
    assert.equal(none.status, 400);
    assert.deepEqual((await old.request("GET", "/api/providers")).json.setup, {});
  });

  test("a provider this computer does not have is a 404 on each of them", async t => {
    const own = await app(t);
    for (const id of ["gamma", "constructor", "__proto__", "%E0%A4%A", "a%2Fb"]) {
      assert.equal((await own.post(id, { action: "install" })).status, 404, id);
      assert.equal((await own.stop(id)).status, 404, id);
      assert.equal((await own.code(id, { code: "abc" })).status, 404, id);
    }
  });

  test("other methods are a 405, and nothing else is under a provider", async t => {
    const own = await app(t);
    for (const method of ["GET", "PUT"]) assert.equal((await own.request(method, "/api/providers/alpha/setup")).status, 405, method);
    for (const method of ["GET", "PUT", "DELETE"]) assert.equal((await own.request(method, "/api/providers/alpha/setup/code")).status, 405, method);
    assert.equal((await own.post("alpha/setup", { action: "install" })).status, 404);
  });

  test("a paired device may do none of it and sees none of it; an unpaired one is not let in", async t => {
    const own = await app(t);
    for (const res of [await own.post("alpha", { action: "install" }, phone), await own.stop("alpha", phone), await own.code("alpha", { code: "abc" }, phone)]) {
      assert.equal(res.status, 403);
      assert.match(res.json.error, /only be .* on the computer Job Hound runs on/);
    }
    // Not even whether there is such a provider.
    assert.equal((await own.post("gamma", { action: "install" }, phone)).status, 403);
    assert.equal(own.runtime.setups.length, 0);
    for (const who of ["stranger", "locked"]) assert.equal((await own.post("alpha", { action: "install" }, { "x-who": who })).status, 401, who);

    const feed = await own.feed({ headers: phone });
    try {
      await feed.next("hello");
      await own.post("beta", { action: "signin" });
      own.runtime.setups[0].onUrl("https://beta.example/sign-in?state=abc");
      const list = await own.request("GET", "/api/providers", { headers: phone });
      assert.equal(list.status, 200);
      assert.equal(Object.hasOwn(list.json, "setup"), false);
      own.runtime.setups[0].finish({ reason: "failed", detail: "words of the program" });
      await until(async () => (await own.jobs()).beta.state === "failed", "the job to fail");
      const after = await own.request("GET", "/api/providers", { headers: phone });
      assert.ok(!/sign-in\?|words of the program|didn't finish/.test(list.text + after.text));
      own.events.publish("providers", { changed: "end" });
      await until(() => feed.events.some(e => e.data.changed === "end"), "the feed to catch up");
      const seen = feed.events.filter(e => e.event === "providers" && e.data.changed === "setup");
      assert.deepEqual(seen, [], "it is not told that there was a start, an address or a failure");
      assert.ok(feed.events.some(e => e.event === "providers" && e.data.changed === "catalog"), "but still that the list is a new one");
    } finally { feed.close(); }
  });

  test("the path of an older copy is for the computer alone", async t => {
    const own = await app(t);
    const feed = await own.feed({ headers: phone });
    try {
      await feed.next("hello");
      await own.post("alpha", { action: "update" });
      Object.assign(own.providers[0], { needsUpdate: true, binaryPath: "C:\\Tools\\alpha.cmd", updateCommand: { command: "C:\\Tools\\alpha.cmd", args: ["update"] } });
      own.runtime.setups[0].finish({ ok: true });
      await until(async () => (await own.jobs()).alpha?.state === "failed", "the job to fail");
      assert.match((await own.jobs()).alpha.message, /older copy at C:\\Tools\\alpha\.cmd/);
      const seen = await own.request("GET", "/api/providers", { headers: phone });
      assert.equal(seen.status, 200);
      own.events.publish("providers", { changed: "end" });
      await until(() => feed.events.some(e => e.data.changed === "end"), "the feed to catch up");
      assert.ok(!(seen.text + JSON.stringify(feed.events)).includes("Tools"));
    } finally { feed.close(); }
  });

  test("installed outside Job Hound a moment ago: 200 without a job, and the open windows look again", async t => {
    const own = await app(t);
    await own.jobs();
    const feed = await own.feed();
    try {
      await feed.next("hello");
      Object.assign(own.providers[0], { installed: true, status: "auth_required" });
      own.runtime.onSetup = () => null;
      const res = await own.post("alpha", { action: "install" });
      assert.deepEqual([res.status, res.json], [200, { ok: true, id: "alpha", setup: null }]);
      await until(() => feed.events.some(e => e.event === "providers" && e.data.changed === "catalog"), "the news");
    } finally { feed.close(); }
  });

  test("a sign-in over the feed: the address, the code, the end", async t => {
    const own = await app(t);
    const feed = await own.feed();
    try {
      await feed.next("hello");
      await own.jobs();
      assert.deepEqual((await feed.next("providers")).data, { changed: "catalog" }, "the first read of the list");

      await own.post("beta", { action: "signin" });
      assert.deepEqual((await feed.next("providers")).data, { changed: "setup", id: "beta" });
      assert.equal((await own.jobs()).beta.takesCode, true);

      const [call] = own.runtime.setups;
      call.onUrl("https://beta.example/sign-in?state=abc");
      assert.deepEqual((await feed.next("providers")).data, { changed: "setup", id: "beta" });
      assert.equal((await own.jobs()).beta.url, "https://beta.example/sign-in?state=abc");

      const sent = await own.code("beta", { code: " abc#123 " });
      assert.equal(sent.status, 200);
      assert.deepEqual(sent.json, { ok: true, id: "beta" });
      assert.deepEqual(call.codes, ["abc#123"]);

      Object.assign(own.providers[1], { status: "ready", authenticated: true });
      call.finish({ ok: true });
      assert.deepEqual((await feed.next("providers")).data, { changed: "setup", id: "beta" });
      assert.deepEqual((await feed.next("providers")).data, { changed: "catalog" });
      assert.deepEqual(await own.jobs(), {});
    } finally { feed.close(); }
  });

  test("a code: 400 for what cannot be one, 409 when nothing waits for it", async t => {
    const own = await app(t);
    assert.equal((await own.code("beta", { code: "abc" })).status, 409);
    await own.post("alpha", { action: "install" });
    assert.equal((await own.code("alpha", { code: "abc" })).status, 409, "an installer takes no code");
    await own.post("beta", { action: "signin" });
    for (const body of [{}, [], { code: "" }, { code: 5 }, { code: "a\nb" }, { code: "a\u0000" }, { code: "x".repeat(4097) }, { code: "abc", action: "signin" }]) {
      assert.equal((await own.code("beta", body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal((await own.code("beta", { code: "x".repeat(4096) })).status, 200);
  });

  test("DELETE stops a running job and drops a failed one", async t => {
    const own = await app(t);
    const nothing = await own.stop("alpha");
    assert.equal(nothing.status, 200);
    assert.deepEqual(nothing.json, { ok: true, id: "alpha", setup: null });

    await own.post("alpha", { action: "install" });
    const res = await own.stop("alpha");
    assert.deepEqual([res.status, res.json], [200, { ok: true, id: "alpha", setup: null }]);
    assert.equal(own.runtime.setups[0].signal.aborted, true);
    assert.deepEqual(await own.jobs(), {});

    await own.post("alpha", { action: "install" });
    own.runtime.setups[1].finish({ reason: "offline", detail: "no route" });
    await until(async () => (await own.jobs()).alpha?.state === "failed", "the job to fail");
    assert.deepEqual(await own.jobs(), { alpha: {
      action: "install", state: "failed", startedAt: T0, url: "", takesCode: false,
      message: "Job Hound couldn't reach alpha.example. Check the internet connection and try again.", detail: "no route"
    } });
    assert.equal((await own.stop("alpha")).status, 200);
    assert.deepEqual(await own.jobs(), {});
  });

  test("a failed job goes when the list finds the provider ready after all", async t => {
    const own = await app(t);
    await own.post("beta", { action: "signin" });
    own.runtime.setups[0].finish({ reason: "timeout" });
    await until(async () => (await own.jobs()).beta?.state === "failed", "the job to fail");
    // Still not signed in: it stays, however often the list is read.
    assert.equal((await own.jobs()).beta.state, "failed");
    // Signed in outside Job Hound.
    Object.assign(own.providers[1], { status: "ready", authenticated: true });
    assert.deepEqual(await own.jobs(), {});
    // A running job is not touched by it.
    await own.post("beta", { action: "signin" });
    assert.equal((await own.jobs()).beta.state, "running");
  });

  test("switching the provider off, or giving it another program, stops its running job", async t => {
    const own = await app(t);
    const put = json => own.request("PUT", "/api/providers/alpha", { json });
    await own.post("alpha", { action: "install" });
    await own.post("beta", { action: "signin" });

    await put({ enabled: true });
    assert.equal(own.runtime.setups[0].signal.aborted, false, "nothing changed");

    assert.equal((await put({ enabled: false })).status, 200);
    assert.equal(own.runtime.setups[0].signal.aborted, true);
    await until(async () => !(await own.jobs()).alpha, "the job to be gone");
    const off = await own.post("alpha", { action: "install" });
    assert.equal(off.status, 400);
    assert.match(off.json.error, /switched off/);

    await put({ enabled: true });
    await own.post("alpha", { action: "install" });
    await put({ binaryPath: "C:/Tools/alpha.exe" });
    assert.equal(own.runtime.setups[2].signal.aborted, true);

    assert.equal((await own.jobs()).beta.state, "running", "the other provider's job goes on");
  });

  test("nothing about a job is logged or stored", async t => {
    const own = await app(t);
    await own.post("beta", { action: "signin" });
    own.runtime.setups[0].onUrl("https://beta.example/sign-in?state=secret-state");
    await own.code("beta", { code: "secret-code" });
    own.runtime.setups[0].finish({ reason: "failed", detail: "secret-words" });
    await until(async () => (await own.jobs()).beta?.state === "failed", "the job to fail");
    own.runtime.onSetup = () => { throw new Error("secret-error"); };
    await own.post("alpha", { action: "install" });
    assert.deepEqual(own.logged, []);
    assert.deepEqual(own.store.listSettingRows(), []);
    assert.deepEqual(own.engine.list(), []);
  });
});

describe("/api/models", () => {
  let app;
  before(async () => { app = await boot(); });
  after(() => app.close());

  const putModels = (json, headers) => app.request("PUT", "/api/models", { json, headers });

  test("with nothing chosen every stage is listed as null", async () => {
    const res = await app.request("GET", "/api/models");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, models: EMPTY_MODELS });
    assert.deepEqual(STAGES, ["discover", "score", "tailor", "apply"]);
  });

  test("a choice on the live list is saved, read back and announced", async () => {
    const feed = await app.feed();
    try {
      await feed.next("hello");
      const calls = app.runtime.catalogCalls.length;
      const res = await putModels({
        primary: { provider: "alpha", model: "alpha-large", effort: "high" },
        stages: { tailor: { provider: "beta", model: "beta-one" } }
      });
      assert.equal(res.status, 200);
      const want = {
        primary: { provider: "alpha", model: "alpha-large", effort: "high" },
        stages: { discover: null, score: null, tailor: { provider: "beta", model: "beta-one", effort: "" }, apply: null }
      };
      assert.deepEqual(res.json, { ok: true, models: want });
      assert.deepEqual(app.store.getSetting("models"), want);
      assert.deepEqual((await app.request("GET", "/api/models")).json.models, want);
      assert.equal(app.runtime.catalogCalls.length, calls + 1, "checked against the catalog");
      assert.deepEqual((await feed.next("providers")).data, { changed: "models" });
    } finally { feed.close(); }
  });

  test("what the request leaves out is kept, and null clears a choice", async () => {
    const res = await putModels({ stages: { score: { provider: "alpha", model: "alpha-small", effort: "low" } } });
    assert.equal(res.json.models.primary.model, "alpha-large", "primary kept");
    assert.equal(res.json.models.stages.tailor.model, "beta-one", "tailor kept");
    assert.equal(res.json.models.stages.score.model, "alpha-small");

    const cleared = await putModels({ primary: null, stages: { tailor: null } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.models.primary, null);
    assert.equal(cleared.json.models.stages.tailor, null);
    assert.equal(cleared.json.models.stages.score.model, "alpha-small");

    const nothing = await putModels({});
    assert.equal(nothing.status, 200);
    assert.deepEqual(nothing.json.models, cleared.json.models);
  });

  test("a choice that is not on the live list is refused with a sentence, and nothing is saved", async () => {
    const before = app.store.getSetting("models");
    for (const [body, pattern] of [
      [{ primary: { provider: "gamma", model: "g1" } }, /"gamma"\) is not available/],
      [{ primary: { provider: "alpha", model: "alpha-huge" } }, /Alpha does not list a model called "alpha-huge"/],
      [{ primary: { provider: "alpha", model: "alpha-small", effort: "high" } }, /"high" is not an effort level of Alpha Small\. Choose one of: low, medium\./],
      [{ stages: { tailor: { provider: "beta", model: "beta-one", effort: "low" } } }, /Beta One has no effort levels/],
      [{ primary: { provider: "alpha", model: "alpha-large", effort: 3 } }, /effort .* must be text/],
      [{ primary: { provider: "alpha" } }, /needs both a provider and a model/],
      [{ primary: { model: "alpha-large" } }, /needs both a provider and a model/],
      [{ primary: "alpha:alpha-large" }, /must be \{ provider, model, effort \} or null/],
      [{ primary: [] }, /must be \{ provider, model, effort \} or null/],
      [{ stages: { writing: { provider: "alpha", model: "alpha-large" } } }, /"writing" is not a stage/],
      [{ stages: [] }, /stages must be an object/],
      [{ stages: "tailor" }, /stages must be an object/],
      [{ primary: null, updated_at: "2026-12-08T10:00:00Z" }, /"updated_at" is not part of the model choices/],
      [[], /Send the model choices/],
      // One bad choice in a batch: the good one beside it is not saved either.
      [{ primary: { provider: "beta", model: "beta-one" }, stages: { apply: { provider: "nope", model: "x" } } }, /"nope"/]
    ]) {
      const res = await putModels(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.ok, false);
      assert.match(res.json.error, pattern, JSON.stringify(body));
    }
    assert.deepEqual(app.store.getSetting("models"), before);
  });

  test("a provider that is turned off cannot be chosen", async () => {
    await app.request("PUT", "/api/providers/beta", { json: { enabled: false } });
    const res = await putModels({ primary: { provider: "beta", model: "beta-one" } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /Beta is turned off/);
    await app.request("PUT", "/api/providers/beta", { json: { enabled: true } });
    assert.equal((await putModels({ primary: { provider: "beta", model: "beta-one" } })).status, 200);
  });

  test("a stored value from an older or hand-edited file is read into the full shape", async () => {
    app.store.setSetting("models", { primary: "alpha:alpha-large", stages: { tailor: { provider: "alpha", model: "alpha-large" }, extra: { a: 1 }, score: "x" } });
    const res = await app.request("GET", "/api/models");
    assert.deepEqual(res.json.models, {
      primary: null,
      stages: { discover: null, score: null, tailor: { provider: "alpha", model: "alpha-large" }, apply: null }
    });
    app.store.setSetting("models", "garbage");
    assert.deepEqual((await app.request("GET", "/api/models")).json.models, EMPTY_MODELS);
  });

  test("other methods are refused, and an unpaired device reaches nothing", async () => {
    for (const method of ["POST", "DELETE"]) assert.equal((await app.request(method, "/api/models", { json: {} })).status, 405, method);
    assert.equal((await app.request("GET", "/api/models", { headers: { "x-who": "stranger" } })).status, 401);
    assert.equal((await putModels({ primary: null }, { "x-who": "stranger" })).status, 401);
    assert.equal((await app.request("GET", "/api/models", { headers: { "x-who": "paired" } })).status, 200);
  });
});

describe("a catalog that changes under the user", () => {
  test("a model that has gone since the list was shown is refused", async () => {
    const providers = defaultProviders();
    const runtime = fakeRuntime(providers);
    const app = await boot({ runtime });
    try {
      assert.equal((await app.request("PUT", "/api/models", { json: { primary: { provider: "alpha", model: "alpha-small" } } })).status, 200);
      providers[0].models.pop();
      const res = await app.request("PUT", "/api/models", { json: { primary: { provider: "alpha", model: "alpha-small" } } });
      assert.equal(res.status, 400);
      assert.match(res.json.error, /Refresh the list and pick again/);
    } finally { await app.close(); }
  });
});

describe("applyProviderConfig", () => {
  test("only a provider whose config really differs is configured", () => {
    const runtime = fakeRuntime();
    assert.deepEqual(applyProviderConfig(runtime, {}), [], "nothing stored and nothing set: nothing to do");
    assert.deepEqual(applyProviderConfig(runtime, { alpha: { enabled: false } }), ["alpha"]);
    assert.deepEqual(runtime.configured, [{ id: "alpha", patch: { enabled: false, binaryPath: "" } }]);
    assert.deepEqual(applyProviderConfig(runtime, { alpha: { enabled: false } }), [], "a second time finds nothing to change");
    assert.deepEqual(applyProviderConfig(runtime, { alpha: { enabled: false }, beta: { binaryPath: " /opt/beta " } }), ["beta"]);
    assert.equal(runtime.registry.getConfig("beta").binaryPath, "/opt/beta");
  });

  test("a provider removed from the setting goes back to on, found automatically", () => {
    const runtime = fakeRuntime();
    applyProviderConfig(runtime, { alpha: { enabled: false, binaryPath: "/a" } });
    assert.deepEqual(applyProviderConfig(runtime, {}), ["alpha"]);
    assert.deepEqual(runtime.registry.getConfig("alpha"), { enabled: true, binaryPath: "" });
    // A setting that is not a map at all is the same as an empty one.
    applyProviderConfig(runtime, { alpha: { enabled: false } });
    assert.deepEqual(applyProviderConfig(runtime, "garbage"), ["alpha"]);
  });

  test("ids in the setting that the runtime does not know are ignored", () => {
    const runtime = fakeRuntime();
    assert.deepEqual(applyProviderConfig(runtime, { gamma: { enabled: false }, __proto__: { enabled: false } }), []);
    assert.equal(runtime.configured.length, 0);
  });

  test("a runtime without a registry is left alone", () => {
    assert.deepEqual(applyProviderConfig(null, { alpha: {} }), []);
    assert.deepEqual(applyProviderConfig({}, { alpha: {} }), []);
    assert.deepEqual(applyProviderConfig({ registry: { configure() {} } }, { alpha: {} }), []);
  });
});
