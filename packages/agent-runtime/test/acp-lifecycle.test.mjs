// ACP adapter: starting, signing in, failing, cancelling and stopping the
// agent process: a sign-in error is classified as one, the process never
// outlives the call, a cancel reaches the agent, and Gemini CLI is started
// with the flag its release accepts, from an npm install on Windows too.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpAdapter, ProviderRegistry, AntigravityDriver, GeminiCliDriver } from "../src/index.mjs";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-server.mjs", import.meta.url));
const onWindows = process.platform === "win32";
const wait = ms => new Promise(r => setTimeout(r, ms));

let scratch;
before(() => { scratch = mkdtempSync(join(tmpdir(), "acp-lifecycle-")); });
after(() => { rmSync(scratch, { recursive: true, force: true }); });

let seq = 0;
function scratchFile(name) {
  return join(scratch, `${++seq}-${name}`);
}

function fakeEnv({ flavor = "antigravity", mode = "", permissions = [], log = "", pidfile = "" } = {}) {
  return {
    FAKE_ACP_FLAVOR: flavor,
    FAKE_ACP_MODE: mode,
    FAKE_ACP_PERMISSIONS: JSON.stringify(permissions),
    FAKE_ACP_LOG: log,
    FAKE_ACP_PIDFILE: pidfile
  };
}

function fakeAdapter(opts = {}, cfg = {}) {
  return createAcpAdapter({
    providerId: "antigravity",
    binary: process.execPath,
    args: [FAKE_ACP],
    extraEnv: fakeEnv(opts),
    loginHint: AntigravityDriver.loginHint,
    ...cfg
  });
}

function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitGone(pid, ms = 4000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isAlive(pid)) return true;
    await wait(50);
  }
  return !isAlive(pid);
}

async function pidFrom(file, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (existsSync(file)) {
      const pid = Number(readFileSync(file, "utf8"));
      if (pid) return pid;
    }
    await wait(20);
  }
  throw new Error("the fake agent never started");
}

// A launcher for the fake agent that a driver can be pointed at as if it were
// the real CLI: a .cmd shim on Windows (as npm writes), an sh script elsewhere.
function writeLauncher(dir, name) {
  mkdirSync(dir, { recursive: true });
  if (onWindows) {
    const file = join(dir, `${name}.cmd`);
    writeFileSync(file, `@echo off\r\n"${process.execPath}" "${FAKE_ACP}" %*\r\n`);
    return file;
  }
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("the real \"Authentication required\" error is a sign-in problem", () => {
  it("listModels() returns authenticated:false with a login hint naming a real command (agy: -32000)", async () => {
    const res = await fakeAdapter({ mode: "auth_error" }).listModels();
    assert.equal(res.authenticated, false);
    assert.deepEqual(res.models, []);
    assert.match(res.error, /isn't signed in/);
    assert.match(res.error, /`agy`/);
    assert.match(res.error, /`agy acp --login`/);
    assert.deepEqual(res.authMethods.map(m => m.id), ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
  });

  it("Gemini CLI's -32000 \"Authentication required.\" is the same", async () => {
    const res = await fakeAdapter({ flavor: "gemini", mode: "auth_error" }, { providerId: "gemini-cli", loginHint: GeminiCliDriver.loginHint }).listModels();
    assert.equal(res.authenticated, false);
    assert.match(res.error, /`gemini`/);
  });

  it("the registry shows the provider as auth_required, not error", async () => {
    const driver = {
      id: "antigravity", displayName: "Antigravity (fake)", protocol: "acp", installHint: "", loginHint: AntigravityDriver.loginHint,
      inspect: () => ({ installed: true, binaryPath: process.execPath }),
      create: () => fakeAdapter({ mode: "auth_error" })
    };
    const entry = await new ProviderRegistry({ drivers: [driver] }).inspectProvider("antigravity");
    assert.equal(entry.status, "auth_required");
  });

  it("a run that hits it fails with kind auth", async () => {
    await assert.rejects(fakeAdapter({ mode: "auth_error" }).runAgent({ prompt: "hi" }), err => err.kind === "auth");
  });

  it("an error with no code is not taken for a sign-in problem", async () => {
    await assert.rejects(fakeAdapter({ mode: "error_no_code" }).listModels(),
      err => err.kind === "provider" && /Internal error/.test(err.message));
    await assert.rejects(fakeAdapter({ mode: "error_no_code" }).runAgent({ prompt: "hi" }), err => err.kind === "provider");
  });

  it("only the agent's own -32000, or its own words with no code, mean 'not signed in'", async () => {
    // A coded error that mentions authentication is about something else
    // (here an MCP server's own sign-in), not the agent's.
    await assert.rejects(fakeAdapter({ mode: "mcp_auth_message" }).listModels(),
      err => err.kind === "provider" && /github/.test(err.message));
    const res = await fakeAdapter({ mode: "auth_words_no_code" }).listModels();
    assert.equal(res.authenticated, false);
    assert.match(res.error, /isn't signed in/);
  });
});

describe("the agent process is never left running", () => {
  it("is stopped when initialize times out (listModels)", async () => {
    const pidfile = scratchFile("pid");
    await assert.rejects(
      fakeAdapter({ mode: "init_hang", pidfile }, { initTimeoutMs: 600 }).listModels(),
      err => err.kind === "timeout"
    );
    assert.equal(await waitGone(await pidFrom(pidfile)), true, "the hung agent must be stopped");
  });

  it("is stopped when initialize times out (runAgent)", async () => {
    const pidfile = scratchFile("pid");
    await assert.rejects(
      fakeAdapter({ mode: "init_hang", pidfile }, { initTimeoutMs: 600 }).runAgent({ prompt: "hi" }),
      err => err.kind === "timeout"
    );
    assert.equal(await waitGone(await pidFrom(pidfile)), true);
  });

  it("is stopped when initialize returns an error, and its stderr is in the error", async () => {
    const pidfile = scratchFile("pid");
    await assert.rejects(
      fakeAdapter({ mode: "init_error", pidfile }).listModels(),
      err => err.kind === "provider" && /could not load the agent backend/.test(err.detail)
    );
    assert.equal(await waitGone(await pidFrom(pidfile)), true);
  });

  it("honours an abort during initialize (the registry gives up on a hung check)", async () => {
    const pidfile = scratchFile("pid");
    const controller = new AbortController();
    const started = Date.now();
    const call = fakeAdapter({ mode: "init_hang", pidfile }, { initTimeoutMs: 20000 }).listModels({ signal: controller.signal });
    const pid = await pidFrom(pidfile);
    controller.abort();
    await assert.rejects(call, err => err.kind === "cancelled");
    assert.ok(Date.now() - started < 10000, "cancelled, not left to time out");
    assert.equal(await waitGone(pid), true);
  });

  it("is stopped after a normal run", async () => {
    const pidfile = scratchFile("pid");
    await fakeAdapter({ pidfile }).runAgent({ prompt: "RETURN_ECHO_JSON" });
    assert.equal(await waitGone(await pidFrom(pidfile)), true);
  });
});

describe("errors are classified from the JSON-RPC error, not from stderr noise", () => {
  it("a 429 from a CLI that logged 'Loaded cached credentials.' is a rate limit, not 'not signed in'", async () => {
    await assert.rejects(
      fakeAdapter({ mode: "stderr_credentials,rate_limit" }).runAgent({ prompt: "hi" }),
      err => err.kind === "rate_limit"
    );
  });

  it("an invalid-params error with the same stderr line is a provider error", async () => {
    await assert.rejects(
      fakeAdapter({ mode: "stderr_credentials,unknown_model_error" }).runAgent({ prompt: "hi" }),
      err => err.kind === "provider" && /unknown model/.test(err.message)
    );
  });

  it("quota detail carried only in error.data is a rate limit", async () => {
    await assert.rejects(
      fakeAdapter({ mode: "quota_in_data" }).runAgent({ prompt: "hi" }),
      err => err.kind === "rate_limit"
    );
  });

  it("a CLI that exits before answering, saying it is not signed in, is an auth problem; any other exit is not", async () => {
    const signedOut = await fakeAdapter({ mode: "exit_on_start:Error: not logged in. Please sign in first." }).listModels();
    assert.equal(signedOut.authenticated, false);
    await assert.rejects(
      fakeAdapter({ mode: "exit_on_start:Error: not logged in. Please sign in first." }).runAgent({ prompt: "hi" }),
      err => err.kind === "auth"
    );
    await assert.rejects(
      fakeAdapter({ mode: "exit_on_start:fatal: config file is broken (oauth section)" }).listModels(),
      err => err.kind === "provider"
    );
  });
});

describe("a cancel reaches the agent as session/cancel and is given time", () => {
  it("sends session/cancel, waits for the agent's 'cancelled' answer, then closes stdin", async () => {
    const log = scratchFile("log.jsonl");
    const controller = new AbortController();
    const call = fakeAdapter({ mode: "wait_cancel,cancel_delay:400", log }).runAgent({
      prompt: "work for a long time",
      signal: controller.signal,
      onEvent: ev => { if (ev.type === "thought") setTimeout(() => controller.abort(), 50); }
    });
    await assert.rejects(call, err => err.kind === "cancelled");
    await wait(300);
    const entries = readLog(log);
    const at = (pred) => entries.findIndex(pred);
    const cancel = at(e => e.event === "recv" && e.method === "session/cancel");
    const answered = at(e => e.event === "prompt-answered" && e.result?.stopReason === "cancelled");
    const stdinEnd = at(e => e.event === "stdin-end");
    assert.ok(cancel >= 0, "session/cancel was sent");
    assert.ok(answered > cancel, "the agent was given time to answer the prompt with stopReason cancelled");
    assert.ok(stdinEnd > answered, "the process was closed only after that, by closing its input");
  });

  it("answers a permission request still open at cancel time with 'cancelled'", async () => {
    const log = scratchFile("log.jsonl");
    const controller = new AbortController();
    const call = fakeAdapter({
      mode: "wait_cancel",
      log,
      permissions: [{ toolCall: { toolCallId: "pending-1", kind: "fetch", title: "Fetch" }, options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] }]
    }).runAgent({
      prompt: "x",
      permissionPolicy: "allow-all",
      // A handler that never answers: the request stays open until the cancel.
      permissionHandler: () => new Promise(() => {}),
      signal: controller.signal,
      onEvent: ev => { if (ev.type === "tool_call") setTimeout(() => controller.abort(), 50); }
    });
    await assert.rejects(call, err => err.kind === "cancelled");
    await wait(200);
    const answered = readLog(log).find(e => e.event === "permission-answered");
    assert.equal(answered?.answer, "cancelled");
  });

  it("a prompt timeout also sends session/cancel and reports kind timeout", async () => {
    const log = scratchFile("log.jsonl");
    await assert.rejects(
      fakeAdapter({ mode: "wait_cancel", log }).runAgent({ prompt: "x", timeoutMs: 1500 }),
      err => err.kind === "timeout"
    );
    assert.ok(readLog(log).some(e => e.event === "recv" && e.method === "session/cancel"));
  });
});

describe("Gemini CLI is started with --acp, and --experimental-acp only for a release that refuses it", () => {
  it("starts a current Gemini CLI with --acp", async () => {
    const log = scratchFile("log.jsonl");
    const binaryPath = writeLauncher(join(scratch, `gemini-new-${++seq}`), "gemini");
    const res = await GeminiCliDriver.create({ binaryPath, env: fakeEnv({ flavor: "gemini", log }) }).listModels();
    assert.equal(res.authenticated, true);
    const starts = readLog(log).filter(e => e.event === "start");
    assert.deepEqual(starts.map(s => s.argv), [["--acp"]]);
  });

  it("retries once with --experimental-acp when an older release answers 'Unknown argument: acp'", async () => {
    const log = scratchFile("log.jsonl");
    const binaryPath = writeLauncher(join(scratch, `gemini-old-${++seq}`), "gemini");
    const res = await GeminiCliDriver.create({ binaryPath, env: fakeEnv({ flavor: "gemini", mode: "old_cli", log }) }).listModels();
    assert.equal(res.authenticated, true);
    assert.deepEqual(readLog(log).filter(e => e.event === "start").map(s => s.argv), [["--acp"], ["--experimental-acp"]]);
  });

  it("does not retry for any other start-up failure", async () => {
    const log = scratchFile("log.jsonl");
    const binaryPath = writeLauncher(join(scratch, `gemini-broken-${++seq}`), "gemini");
    await assert.rejects(
      GeminiCliDriver.create({ binaryPath, env: fakeEnv({ flavor: "gemini", mode: "exit_on_start:fatal: out of memory", log }) }).listModels(),
      err => err.kind === "provider"
    );
    assert.equal(readLog(log).filter(e => e.event === "start").length, 1);
  });

  it("an initialize failure of a CLI that is still running is not taken for a refused flag or a sign-out", async () => {
    // The adapter stops the process itself before reporting; that exit must
    // not pass for the CLI having quit on its own.
    const adapterFor = (mode, log) => createAcpAdapter({
      providerId: "gemini-cli",
      binary: process.execPath,
      args: [FAKE_ACP, "--acp"],
      fallbackArgs: [FAKE_ACP, "--experimental-acp"],
      useFallback: stderr => /unknown argument/i.test(stderr),
      extraEnv: fakeEnv({ flavor: "gemini", mode, log }),
      loginHint: GeminiCliDriver.loginHint,
      initTimeoutMs: 800
    });
    for (const mode of ["init_error,stderr:Unknown argument: --foo", "init_hang,stderr:Unknown argument: --foo"]) {
      const log = scratchFile("log.jsonl");
      await assert.rejects(adapterFor(mode, log).listModels(), err => err.kind !== "auth", mode);
      assert.equal(readLog(log).filter(e => e.event === "start").length, 1, `${mode}: started once, no retry`);
    }
    const log = scratchFile("log.jsonl");
    await assert.rejects(
      adapterFor("init_error,stderr:Error: not logged in", log).listModels(),
      err => err.kind === "provider"
    );
  });

  it("describes itself with the current flag", () => {
    assert.match(GeminiCliDriver.description, /--acp/);
    assert.doesNotMatch(GeminiCliDriver.description, /experimental/);
  });
});

describe("Gemini CLI starts from a standard npm install on Windows, in a folder with a space", { skip: !onWindows && "Windows only" }, () => {
  it("picks gemini.cmd (not npm's extensionless sh shim) and starts it through a path with a space", async () => {
    // What `npm install -g @google/gemini-cli` leaves in %APPDATA%\npm.
    const dir = join(scratch, "John Smith", "AppData", "Roaming", "npm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "gemini"), "#!/bin/sh\nexec node \"$basedir/node_modules/@google/gemini-cli/dist/index.js\" \"$@\"\n");
    writeFileSync(join(dir, "gemini.ps1"), "#!/usr/bin/env pwsh\n");
    writeLauncher(dir, "gemini");

    const inspected = GeminiCliDriver.inspect({ binaryPath: join(dir, "gemini") });
    assert.equal(inspected.installed, true);
    assert.match(inspected.binaryPath, /gemini\.cmd$/);

    const log = scratchFile("log.jsonl");
    const res = await GeminiCliDriver.create({ binaryPath: join(dir, "gemini"), env: fakeEnv({ flavor: "gemini", log }) }).listModels();
    assert.equal(res.authenticated, true);
    assert.equal(res.models.length, 2);
    assert.deepEqual(readLog(log).find(e => e.event === "start").argv, ["--acp"]);
  });

  it("reports a wrong configured path as such", () => {
    const inspected = GeminiCliDriver.inspect({ binaryPath: join(scratch, "nowhere", "gemini") });
    assert.equal(inspected.installed, false);
    assert.match(inspected.error, /Custom path not found/);
  });
});

describe("installing and signing in, as the drivers describe them", () => {
  it("Antigravity: its own installer, `agy login`, which reads a pasted code", () => {
    assert.deepEqual(AntigravityDriver.installer, { win32: { url: "https://antigravity.google/cli/install.ps1", from: "antigravity.google" } });
    assert.equal(AntigravityDriver.signInTakesCode, true);
    assert.deepEqual(AntigravityDriver.inspect({ binaryPath: process.execPath }).loginCommand, { command: process.execPath, args: ["login"] });
    assert.equal(AntigravityDriver.inspect({ binaryPath: join(scratch, "nowhere", "agy.exe") }).loginCommand, null);
  });

  it("Gemini CLI: nothing a host can run, and no longer offered to someone who does not have it", async () => {
    assert.equal(GeminiCliDriver.installer, undefined);
    assert.equal(GeminiCliDriver.inspect({ binaryPath: process.execPath }).loginCommand, null);
    const reg = new ProviderRegistry({ drivers: [GeminiCliDriver, AntigravityDriver], configs: { "gemini-cli": { binaryPath: process.execPath } } });
    const { providers: [gemini, antigravity] } = await reg.catalog({ probeModels: false });
    assert.deepEqual([gemini.offered, gemini.canInstall, gemini.installFrom], [false, false, ""]);
    assert.equal(antigravity.offered, true);
  });
});
