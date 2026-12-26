// http/routes/health.mjs: what the server tells the app about itself, and the
// one thing it tells a phone that has not been paired yet.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";

import { boot, until } from "./core-helpers.mjs";
import { APP_NAME, API_VERSION } from "../../src/http/routes/health.mjs";
import { proofFor } from "../../src/core/runfile.mjs";

describe("who is answering: app and api", () => {
  test("named in one place: the app's name and a whole-number API version", () => {
    assert.equal(APP_NAME, "job-hound");
    // 2: a caller on this computer must prove it holds the data folder's key.
    // A desktop app built for 1 would call without it and be refused.
    assert.equal(API_VERSION, 2);
    assert.ok(Number.isInteger(API_VERSION) && API_VERSION >= 1);
  });

  test("in every answer: this computer, a paired phone and a device that is not paired", async () => {
    const app = await boot();
    try {
      for (const who of ["trusted", "paired", "stranger", "locked", "cookie-only"]) {
        const res = await app.request("GET", "/api/health", { headers: { "x-who": who } });
        assert.equal(res.status, 200, who);
        assert.equal(res.json.app, APP_NAME, who);
        assert.equal(res.json.api, API_VERSION, who);
      }
    } finally { await app.close(); }
  });

  test("still there when the model picker and the scheduler fail", async () => {
    const app = await boot({ llm: { describe() { throw new Error("No provider is signed in."); } }, extra: { scheduler: { status() { throw new Error("broken"); } } } });
    try {
      const res = await app.request("GET", "/api/health");
      assert.equal(res.json.app, "job-hound");
      assert.equal(res.json.api, 2);
    } finally { await app.close(); }
  });
});

describe("GET /api/health", () => {
  let app;
  let release;
  const describeCalls = [];

  before(async () => {
    app = await boot({
      llm: {
        describe() {
          describeCalls.push(1);
          return { primary: { provider: "alpha", model: "alpha-large", effort: "medium" }, stages: { tailor: null } };
        }
      },
      pipelines: {
        tailor: () => new Promise(resolve => { release = resolve; }),
        addrole: task => task.wait("skills", { question: "Which?" }),
        notAFunction: "x"
      },
      importLegacy: () => ({ jobs: 0, settings: 0 })
    });
  });
  after(() => app.close());

  test("this computer gets the full picture", async () => {
    const res = await app.request("GET", "/api/health");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, {
      ok: true,
      app: "job-hound",
      api: 2,
      version: "9.9.9",
      capabilities: ["data", "documents", "events", "tasks", "providers", "models", "tailor", "addrole", "import"],
      tasks: { running: 0, waiting: 0 },
      models: { primary: { provider: "alpha", model: "alpha-large", effort: "medium" }, stages: { tailor: null } },
      trusted: true,
      dataDir: app.paths.root,
      remote: { enabled: false }
    });
    assert.equal(res.headers["cache-control"], "no-store");
  });

  test("trusted is a real true only for this computer, a real false for a paired phone", async () => {
    // The app hides phone access on/off and pairing on a phone by this flag
    // alone (api.js onThisComputer), so it must be a boolean, never missing.
    assert.equal((await app.request("GET", "/api/health")).json.trusted, true);
    assert.equal((await app.request("GET", "/api/health", { headers: { "x-who": "paired" } })).json.trusted, false);
  });

  test("the task counts follow the engine", async () => {
    await app.request("POST", "/api/tasks", { json: { kind: "tailor", job: {} } });
    const asking = (await app.request("POST", "/api/tasks", { json: { kind: "addrole", job: {} } })).json.task.id;
    await until(() => app.engine.get(asking).state === "waiting", "the task to ask");
    assert.deepEqual((await app.request("GET", "/api/health")).json.tasks, { running: 1, waiting: 1 });
    release({});
    app.engine.get(asking).cancel();
    await until(() => app.engine.counts().running === 0 && app.engine.counts().waiting === 0, "the tasks to end");
    assert.deepEqual((await app.request("GET", "/api/health")).json.tasks, { running: 0, waiting: 0 });
  });

  test("phone access shows as on only when the setting says exactly that", async () => {
    for (const [payload, enabled] of [[{ enabled: true, bind: "tailscale" }, true], [{ enabled: "yes" }, false], ["on", false], [{ enabled: false }, false]]) {
      app.store.setSetting("remote", payload);
      assert.deepEqual((await app.request("GET", "/api/health")).json.remote, { enabled }, JSON.stringify(payload));
    }
  });

  test("a paired phone gets the picture, but not where the data folder is on the computer", async () => {
    const res = await app.request("GET", "/api/health", { headers: { "x-who": "paired" } });
    assert.equal(res.status, 200);
    assert.equal(Object.hasOwn(res.json, "dataDir"), false, "a folder on the computer is no business of a phone");
    assert.ok(!res.text.includes(app.paths.root));
    assert.equal(res.json.version, "9.9.9");
    assert.ok(res.json.capabilities.includes("tasks"));
    assert.deepEqual(Object.keys(res.json).sort(), ["api", "app", "capabilities", "models", "ok", "remote", "tasks", "trusted", "version"]);
    assert.equal(res.json.trusted, false);
  });

  test("the web app's build number goes to this computer and to a paired phone, and to nobody else", async () => {
    // The page compares it with its own (apps/web/js/update.js). `version`
    // would not do: two builds of the web app can carry the same one.
    let build = "41";
    const app = await boot({ extra: { webBuild: async () => build } });
    try {
      const health = async who => (await app.request("GET", "/api/health", { headers: { "x-who": who } })).json;
      assert.equal((await health("trusted")).webBuild, "41");
      assert.equal((await health("paired")).webBuild, "41");
      build = "42";
      assert.equal((await health("paired")).webBuild, "42", "as it is now, not as it was at the start");
      assert.deepEqual(await health("stranger"), { ok: true, app: "job-hound", api: 2, needsPairing: true });
      assert.deepEqual(await health("locked"), { ok: true, app: "job-hound", api: 2, locked: true });
      build = "";
      assert.equal(Object.hasOwn(await health("paired"), "webBuild"), false, "left out when it is not known");
    } finally { await app.close(); }
    const broken = await boot({ extra: { webBuild: async () => { throw new Error("broken"); } } });
    try {
      const res = await broken.request("GET", "/api/health");
      assert.equal(res.status, 200);
      assert.equal(Object.hasOwn(res.json, "webBuild"), false);
    } finally { await broken.close(); }
  });

  test("a model chosen while the build number is being read is the one in the answer", async () => {
    // A window that hears of the change while its question is still open takes
    // that answer (api.js serverHealth), so the answer may not hold the old one.
    let model = "alpha-large";
    const slow = await boot({
      extra: {
        webBuild: async () => { model = "alpha-small"; return "41"; },
        llm: { describe: async () => ({ primary: model }) }
      }
    });
    try {
      const res = await slow.request("GET", "/api/health");
      assert.equal(res.json.webBuild, "41");
      assert.deepEqual(res.json.models, { primary: "alpha-small" });
    } finally { await slow.close(); }
  });

  test("a device that is not paired learns only that it has to pair", async () => {
    const calls = describeCalls.length;
    const res = await app.request("GET", "/api/health", { headers: { "x-who": "stranger" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, app: "job-hound", api: 2, needsPairing: true }, "not even whether it is trusted");
    assert.ok(!res.text.includes(app.paths.root));
    assert.equal(describeCalls.length, calls, "nothing was worked out for it");
  });

  test("a caller on this computer without the key learns only that it is locked", async () => {
    const calls = describeCalls.length;
    for (const who of ["locked", "cookie-only"]) {
      const res = await app.request("GET", "/api/health", { headers: { "x-who": who } });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { ok: true, app: "job-hound", api: 2, locked: true }, who);
      assert.ok(!res.text.includes(app.paths.root));
    }
    assert.equal(describeCalls.length, calls, "nothing was worked out for it");
  });

  test("it is read with GET only", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await app.request(method, "/api/health", { json: {} });
      assert.equal(res.status, 405, method);
    }
  });
});

// The desktop app attaches only to a server that proves it uses the app's own
// data folder: it sends a fresh nonce, and the server answers with an HMAC of
// it keyed by the secret in <data folder>/run.json (core/runfile.mjs).
describe("GET /api/health?proof=<nonce>: proving which data folder this server uses", () => {
  const SECRET = "deb75be9d2be4f36a922d7b3d88225993961cb2fb89e5e506c7714228c4cf64f";
  const NONCE = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
  // Worked out with Node's crypto; the desktop app's tests use the same pair
  // (apps/desktop/test/fixtures/server-identity.json).
  const PROOF = "b00aac43702c20e19fecebc040e304eb097f2b6212cf5cebcbcd0c396a0d53b1";
  let app;
  before(async () => { app = await boot({ extra: { proof: nonce => proofFor(SECRET, nonce) } }); });
  after(() => app.close());

  test("this computer gets the proof for the nonce it sent", async () => {
    const res = await app.request("GET", `/api/health?proof=${NONCE}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.proof, PROOF);
    assert.equal(res.json.app, "job-hound");
    assert.equal(res.json.api, 2);
    const upper = await app.request("GET", `/api/health?proof=${NONCE.slice(0, 32).toUpperCase()}`);
    assert.equal(upper.json.proof, proofFor(SECRET, NONCE.slice(0, 32).toUpperCase()), "the nonce as sent, upper case included");
  });

  test("a malformed nonce gets no proof field, and is not an error", async () => {
    for (const bad of ["", "abc", "f".repeat(31), "f".repeat(129), `${"f".repeat(31)}g`, "0x" + "f".repeat(32), "%20" + "f".repeat(32)]) {
      const res = await app.request("GET", `/api/health?proof=${bad}`);
      assert.equal(res.status, 200, bad);
      assert.equal(res.json.ok, true, bad);
      assert.equal(Object.hasOwn(res.json, "proof"), false, bad);
    }
    // Asked twice in one address: not a nonce either.
    const twice = await app.request("GET", `/api/health?proof=${NONCE}&proof=${NONCE}`);
    assert.equal(twice.status, 200);
    assert.equal(Object.hasOwn(twice.json, "proof"), false);
  });

  test("without ?proof the answer is as it always was", async () => {
    const res = await app.request("GET", "/api/health");
    assert.equal(Object.hasOwn(res.json, "proof"), false);
  });

  test("a caller on this computer without the key gets the proof too, and nothing more", async () => {
    // The proof is an HMAC of the caller's own nonce under a secret it cannot
    // read: it tells nothing to anyone who cannot read run.json. The desktop
    // app checks it before it holds a key header of its own to send.
    const res = await app.request("GET", `/api/health?proof=${NONCE}`, { headers: { "x-who": "locked" } });
    assert.deepEqual(res.json, { ok: true, app: "job-hound", api: 2, locked: true, proof: PROOF });
  });

  test("a paired phone and a device that is not paired never get a proof", async () => {
    for (const who of ["paired", "stranger"]) {
      const res = await app.request("GET", `/api/health?proof=${NONCE}`, { headers: { "x-who": who } });
      assert.equal(res.status, 200, who);
      assert.equal(Object.hasOwn(res.json, "proof"), false, who);
      assert.ok(!res.text.includes(PROOF), who);
    }
  });

  test("the secret itself is in no answer", async () => {
    for (const who of ["trusted", "paired", "stranger", "locked"]) {
      for (const query of ["", `?proof=${NONCE}`, `?proof=${SECRET}`, "?proof=bad"]) {
        const res = await app.request("GET", `/api/health${query}`, { headers: { "x-who": who } });
        assert.ok(!res.text.toLowerCase().includes(SECRET), `${who} ${query}`);
      }
    }
  });

  test("a server with no run file (no proof function) answers without a proof", async () => {
    const plain = await boot();
    try {
      const res = await plain.request("GET", `/api/health?proof=${NONCE}`);
      assert.equal(res.status, 200);
      assert.equal(Object.hasOwn(res.json, "proof"), false);
    } finally { await plain.close(); }
    const broken = await boot({ extra: { proof: () => { throw new Error("broken"); } } });
    try {
      const res = await broken.request("GET", `/api/health?proof=${NONCE}`);
      assert.equal(res.status, 200, "a proof that cannot be made is no proof, not a failed health check");
      assert.equal(Object.hasOwn(res.json, "proof"), false);
    } finally { await broken.close(); }
  });
});

describe("GET /api/health when parts are missing or failing", () => {
  test("a model picker that fails still gives an answer, with no models", async () => {
    for (const llm of [
      { describe() { throw new Error("No provider is signed in."); } },
      { describe: async () => { throw new Error("No provider is signed in."); } },
      { describe: () => undefined },
      {}
    ]) {
      const app = await boot({ llm });
      try {
        const res = await app.request("GET", "/api/health");
        assert.equal(res.status, 200);
        assert.equal(res.json.ok, true);
        assert.equal(res.json.models, null);
      } finally { await app.close(); }
    }
  });

  test("an async describe is awaited", async () => {
    const app = await boot({ llm: { describe: async () => ({ primary: null, stages: { apply: null } }) } });
    try {
      assert.deepEqual((await app.request("GET", "/api/health")).json.models, { primary: null, stages: { apply: null } });
    } finally { await app.close(); }
  });

  test("without an importer or phone access those are not listed as capabilities", async () => {
    const app = await boot({ pipelines: {} });
    try {
      assert.deepEqual((await app.request("GET", "/api/health")).json.capabilities, ["data", "documents", "events", "tasks", "providers", "models"]);
    } finally { await app.close(); }
    const withRemote = await boot({ extra: { remote: { status: () => ({}) } } });
    try {
      assert.ok((await withRemote.request("GET", "/api/health")).json.capabilities.includes("remote"));
    } finally { await withRemote.close(); }
  });
});

// The setup wizard says the first search "starts as soon as an AI provider is
// connected". Until then the scheduler holds the search back, and the app
// shows why from here (scheduler.mjs status()).
describe("GET /api/health: what the scheduler's last check found", () => {
  const waiting = {
    checkedAt: "2026-12-08T10:00:20.000Z", started: false, needsModel: true,
    reason: "No AI provider is ready yet (Alpha: not signed in). The search is due and starts by itself as soon as a model can be reached."
  };

  test("shown to this computer and to a paired phone alike", async () => {
    const app = await boot({ extra: { scheduler: { status: () => ({ ...waiting }) } } });
    try {
      for (const who of ["trusted", "paired"]) {
        const res = await app.request("GET", "/api/health", { headers: { "x-who": who } });
        assert.deepEqual(res.json.schedule, waiting, who);
      }
      const stranger = await app.request("GET", "/api/health", { headers: { "x-who": "stranger" } });
      assert.equal(stranger.json.schedule, undefined, "a device that is not paired learns nothing about it");
    } finally { await app.close(); }
  });

  test("a phone gets the reason only while a search waits for a model; any other reason is for this computer", async () => {
    const failed = {
      checkedAt: "2026-12-08T10:00:20.000Z", started: false, needsModel: false,
      reason: "The check failed: ENOSPC: no space left on device, mkdir 'C:\\Users\\someone\\AppData\\Roaming\\job-hound\\tasks\\abc'"
    };
    const app = await boot({ extra: { scheduler: { status: () => ({ ...failed }) } } });
    try {
      assert.deepEqual((await app.request("GET", "/api/health", { headers: { "x-who": "trusted" } })).json.schedule, failed);
      const phone = await app.request("GET", "/api/health", { headers: { "x-who": "paired" } });
      assert.deepEqual(phone.json.schedule, { ...failed, reason: "" });
      assert.doesNotMatch(phone.text, /someone|Users/);
    } finally { await app.close(); }
  });

  test("left out with no scheduler, before its first check, or when it fails; odd fields are tidied", async () => {
    for (const scheduler of [null, {}, { status: () => null }, { status: () => { throw new Error("broken"); } }]) {
      const app = await boot({ extra: { scheduler } });
      try {
        const res = await app.request("GET", "/api/health");
        assert.equal(res.status, 200);
        assert.equal(Object.hasOwn(res.json, "schedule"), false);
      } finally { await app.close(); }
    }
    const app = await boot({ extra: { scheduler: { status: () => ({ started: "yes", reason: 7, needsModel: 1, extra: "x" }) } } });
    try {
      assert.deepEqual((await app.request("GET", "/api/health")).json.schedule, { checkedAt: "", started: false, reason: "", needsModel: false });
    } finally { await app.close(); }
  });
});
