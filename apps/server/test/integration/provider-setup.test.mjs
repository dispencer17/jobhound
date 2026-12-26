// Installing and signing in to an AI program, from the app's requests down to
// the programs: the real server with the REAL AI runtime. Made up are only the
// provider (its installer is a two-line script, its program a small Node
// script that plays a sign-in) and the network the installer comes from. No
// maker's installer runs and no browser opens.
//
// Run: node --test "apps/server/test/integration/provider-setup.test.mjs"
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AgentRuntime, ProviderRegistry } from "@job-hound/agent-runtime";
import { boot, tempDir, removeDir, until } from "./helpers.mjs";

const PROGRAM = fileURLToPath(new URL("../../../../packages/agent-runtime/test/fixtures/fake-sign-in.mjs", import.meta.url));
const INSTALLER = "https://get.demo.example/install.ps1";
const CODE = "good-code-123#st4te-secret";

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const quoted = text => `'${text.replace(/'/g, "''")}'`;

describe("setting up an AI program with the real runtime", () => {
  // The user's folder has a name that is hard on quoting and on code pages.
  const base = path.join(tempDir(), "Zoë O'Brien");
  const dataDir = path.join(base, "Job Hound");
  const installed = path.join(base, "installed.txt");
  const record = path.join(base, "record.json");
  const how = { signIn: "code" };
  let h, feed;

  const demo = {
    id: "demo", displayName: "Demo", protocol: "mock",
    installer: { win32: { url: INSTALLER, from: "get.demo.example" } }, signInTakesCode: true,
    inspect: () => {
      const there = fs.existsSync(installed);
      return {
        installed: there, binaryPath: there ? process.execPath : "",
        loginCommand: there ? { command: process.execPath, args: [PROGRAM, "login"], env: { FAKE_SIGN_IN: how.signIn, FAKE_RECORD: record } } : null
      };
    },
    create: () => ({
      listModels: async () => (readJson(record)?.code === CODE
        ? { authenticated: true, models: [{ id: "demo-1", provider: "demo", displayName: "Demo One", efforts: [], defaultEffort: "", isDefault: true }] }
        : { authenticated: false, models: [] })
    })
  };

  before(async () => {
    fs.mkdirSync(path.join(dataDir, "tmp", "setup", "jobhound-setup-killed"), { recursive: true });
    h = await boot({ dataDir, runtime: new AgentRuntime({ registry: new ProviderRegistry({ drivers: [demo] }) }) });
    feed = await h.feed();
  });
  after(async () => { feed?.close(); await h?.cleanup(); removeDir(path.dirname(base)); });

  const list = async () => (await h.get("/api/providers")).json;
  const job = async () => (await list()).setup.demo;
  const over = async () => {
    await until(async () => { const j = await job(); assert.notEqual(j?.state, "failed", `${j?.message}\n${j?.detail}`); return !j; }, "the job to be over");
    return (await list()).providers[0];
  };

  test("install: the script is fetched, run from the data folder and found to have worked", { skip: process.platform !== "win32" && "needs Windows PowerShell" }, async t => {
    const scripts = path.join(dataDir, "tmp", "setup");
    assert.equal(fs.existsSync(scripts), false, "what a killed Job Hound left was cleared at the start");
    const asked = [];
    t.mock.method(globalThis, "fetch", async url => {
      asked.push(String(url));
      return new Response(`Set-Content -LiteralPath ${quoted(installed)} -Value $PSCommandPath -Encoding UTF8\nWrite-Output 'done'\n`, { headers: { "content-type": "text/plain" } });
    });
    const [before] = (await list()).providers;
    assert.deepEqual([before.status, before.canInstall, before.installFrom], ["not_installed", true, "get.demo.example"]);

    const started = await h.post("/api/providers/demo/setup", { action: "install" });
    assert.equal(started.status, 202, started.text);
    assert.equal(started.json.setup.state, "running");
    assert.equal((await over()).status, "auth_required");
    assert.deepEqual(asked, [INSTALLER]);
    const script = fs.readFileSync(installed, "utf8").replace("\uFEFF", "").trim();
    assert.ok(script.toLowerCase().startsWith(path.join(scripts, "jobhound-setup-").toLowerCase()), script);
    assert.deepEqual(fs.readdirSync(scripts), []);

    // Done already: nothing is fetched or run again, and it is no error.
    const again = await h.post("/api/providers/demo/setup", { action: "install" });
    assert.deepEqual([again.status, again.json], [200, { ok: true, id: "demo", setup: null }]);
    assert.equal(asked.length, 1);
  });

  test("sign in: the address, the code, and the program's own word that it is signed in", async () => {
    fs.writeFileSync(installed, "");
    const started = await h.post("/api/providers/demo/setup", { action: "signin" });
    assert.equal(started.status, 202, started.text);
    assert.equal(started.json.setup.takesCode, true);
    const { url } = await until(async () => { const j = await job(); return j?.url && j; }, "the address");
    assert.match(url, /^https:\/\/sign-in\.example\.com\/oauth\/authorize\?.*code_challenge=ch4llenge$/);
    const sent = await h.post("/api/providers/demo/setup/code", { code: ` ${CODE} ` });
    assert.equal(sent.status, 200, sent.text);
    const now = await over();
    assert.deepEqual([now.status, now.authenticated], ["ready", true]);
    assert.ok(feed.events.some(e => e.event === "providers" && e.data.changed === "setup" && e.data.id === "demo"));
    assert.ok(!JSON.stringify([feed.events, h.logged]).match(/st4te|good-code|sign-in\.example/), "neither the feed nor the log has the address or the code");
  });

  test("cancel: the answer comes once the program has ended, and another can start", async () => {
    fs.writeFileSync(installed, "");
    fs.rmSync(record, { force: true });
    how.signIn = "no-line-end";
    assert.equal((await h.post("/api/providers/demo/setup", { action: "signin" })).status, 202);
    const { pid } = await until(() => readJson(record), "the program");
    assert.ok(alive(pid));
    const stopped = await h.request("DELETE", "/api/providers/demo/setup");
    assert.deepEqual([stopped.status, stopped.json], [200, { ok: true, id: "demo", setup: null }]);
    await until(() => !alive(pid), "the program to be gone", 2000);
    assert.equal(await job(), undefined);

    // Closing Job Hound ends one that still waits.
    fs.rmSync(record, { force: true });
    assert.equal((await h.post("/api/providers/demo/setup", { action: "signin" })).status, 202);
    const second = await until(() => readJson(record), "the second program");
    await h.stop();
    await until(() => !alive(second.pid), "the second program to be gone", 2000);
  });
});
