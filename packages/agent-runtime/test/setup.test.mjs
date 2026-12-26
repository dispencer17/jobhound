// Installing, updating and signing in to a provider's program (setup.mjs and
// AgentRuntime.startSetup). Nothing here is real: a made-up fetch answers with
// tiny scripts, and a made-up program plays the sign-in. The scripts do run in
// the real Windows PowerShell, so those tests need Windows.
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { AgentRuntime, ProviderRegistry, SETUP_ACTIONS, SETUP_REASONS } from "../src/index.mjs";
import { OPENER, harmlessProgram } from "./fixtures/stand-in-browser.mjs";
import {
  runInstaller, runCommand, downloadInstaller, installerEnvironment, nativeArchitecture, machineToStart, refusedByWindows, tidyOutput
} from "../src/setup.mjs";

const onWindows = process.platform === "win32";
const needsPowerShell = { skip: !onWindows && "needs Windows PowerShell" };
const FAKE = fileURLToPath(new URL("./fixtures/fake-sign-in.mjs", import.meta.url));
const INSTALLER = Object.freeze({ url: "https://get.example.com/install.ps1", from: "get.example.com" });
const MB = 1024 * 1024;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The temp folder this process hands out is a private one, so a test can say
// that nothing was left in it. By its long name: TEMP can hold a short one
// (RUNNER~1), and PowerShell reports the long one.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "jh-setup-test-")));
const temp = join(root, "temp");
const saved = {};
before(() => {
  mkdirSync(temp);
  for (const key of ["TEMP", "TMP", "TMPDIR"]) { saved[key] = process.env[key]; process.env[key] = temp; }
});
after(() => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const leftBehind = () => readdirSync(temp).filter(name => name.startsWith("jobhound-setup-"));
// Stops what a failed test left running, which would keep this file from ending.
let cleanup = new AbortController();
const stoppable = signal => (signal ? AbortSignal.any([signal, cleanup.signal]) : cleanup.signal);
afterEach(() => {
  const left = leftBehind();
  cleanup.abort();
  cleanup = new AbortController();
  assert.deepEqual(left, [], "no temp folder is left");
});

let counter = 0;
const newFile = (name = "file") => join(root, `${++counter}-${name}`);

/** Run `fn` with these environment variables set, then put the old ones back. */
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await wait(25);
  }
}
const readJson = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; } };
const end = pid => { try { process.kill(pid); } catch { /* gone */ } };

// A fetch that answers with a script, and counts how often it was asked.
function answering(body, { status = 200, type = "text/plain; charset=utf-8", url = "", headers = {} } = {}) {
  const fetch = async (address, init) => {
    fetch.asked.push({ address: String(address), init });
    const res = new Response(body, { status, headers: { ...(type ? { "content-type": type } : {}), ...headers } });
    if (url) Object.defineProperty(res, "url", { value: url });
    return res;
  };
  fetch.asked = [];
  return fetch;
}
const quoted = text => `'${String(text).replace(/'/g, "''")}'`;

// ─── the download ────────────────────────────────────────────────────────────

describe("downloading an installer", () => {
  const refuses = async (fetch, reason, pattern, opts = {}) => {
    await assert.rejects(downloadInstaller(INSTALLER.url, { fetch, ...opts }), err => {
      assert.equal(err.reason, reason, err.message);
      if (pattern) assert.match(err.message, pattern);
      return true;
    });
  };

  it("gives the bytes of the answer as they were sent", async () => {
    const fetch = answering("Write-Output 'hi'\r\n# é\r\n");
    assert.equal((await downloadInstaller(INSTALLER.url, { fetch })).toString("utf8"), "Write-Output 'hi'\r\n# é\r\n");
    assert.equal(fetch.asked[0].address, INSTALLER.url);
  });

  it("refuses a web page (a hotel's sign-in page), by its type or by how it begins", async () => {
    await refuses(answering("Write-Output 1", { type: "text/html; charset=utf-8" }), "download", /web page/);
    await refuses(answering("Write-Output 1", { type: "application/xhtml+xml" }), "download", /web page/);
    await refuses(answering("\uFEFF \r\n<!DOCTYPE html><title>Welcome</title>"), "download", /web page/);
    await refuses(answering("<html></html>", { type: "" }), "download", /web page/);
  });

  it("a script that opens with a PowerShell comment block is not taken for a web page", async () => {
    const text = "<#\n.SYNOPSIS\n  Installs the demo.\n#>\nWrite-Output 1\n";
    assert.equal((await downloadInstaller(INSTALLER.url, { fetch: answering(text) })).toString("utf8"), text);
  });

  it("refuses an empty answer and any status but success", async () => {
    await refuses(answering(""), "download", /empty/);
    await refuses(answering(" \r\n\t"), "download", /empty/);
    await refuses(answering(null, { status: 204 }), "download", /empty/);
    for (const status of [403, 404, 500, 503]) await refuses(answering("Write-Output 1", { status }), "download", new RegExp(String(status)));
  });

  it("takes 1 MB and not one byte more, and stops reading there", async () => {
    assert.equal((await downloadInstaller(INSTALLER.url, { fetch: answering("#".repeat(MB)) })).length, MB);
    await refuses(answering("#".repeat(MB + 1)), "download", /1 MB/);
    let sent = 0;
    const endless = async () => new Response(new ReadableStream({
      pull(controller) { sent += 64 * 1024; controller.enqueue(new Uint8Array(64 * 1024).fill(35)); }
    }), { status: 200 });
    await refuses(endless, "download", /1 MB/);
    assert.ok(sent < 3 * MB, `read on to ${sent} bytes`);
  });

  it("follows a redirect to https, and none to http, whichever hop it is", async () => {
    const hops = map => {
      const fetch = async (address, init) => {
        fetch.asked.push(String(address));
        assert.equal(init.redirect, "manual", "each hop is looked at before it is followed");
        const to = map[address];
        return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response("Write-Output 1", { status: 200 });
      };
      fetch.asked = [];
      return fetch;
    };
    const good = hops({ [INSTALLER.url]: "/latest/install.ps1", "https://get.example.com/latest/install.ps1": "https://files.example.net/i.ps1" });
    assert.equal((await downloadInstaller(INSTALLER.url, { fetch: good })).toString(), "Write-Output 1");
    assert.deepEqual(good.asked, [INSTALLER.url, "https://get.example.com/latest/install.ps1", "https://files.example.net/i.ps1"]);

    const plain = hops({ [INSTALLER.url]: "http://get.example.com/install.ps1", "http://get.example.com/install.ps1": "https://files.example.net/i.ps1" });
    await refuses(plain, "download", /https/);
    assert.deepEqual(plain.asked, [INSTALLER.url], "the http address is never asked");

    // A fetch that follows redirects by itself says where it ended up.
    await refuses(answering("Write-Output 1", { url: "http://get.example.com/install.ps1" }), "download", /https/);
    await refuses(hops({ [INSTALLER.url]: INSTALLER.url }), "download", /too many/);
    await assert.rejects(downloadInstaller("http://get.example.com/install.ps1", { fetch: answering("x") }), err => err.reason === "download");
  });

  it("a network failure is \"offline\", at the start, half-way, or when nothing ever comes", async () => {
    const down = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }) });
    await refuses(async () => { throw down; }, "offline", /ENOTFOUND/);
    await refuses(() => { throw down; }, "offline", /ENOTFOUND/);
    let pulls = 0;
    const cut = async () => new Response(new ReadableStream({
      pull(controller) { if (pulls++) controller.error(new Error("socket hang up")); else controller.enqueue(new Uint8Array([35])); }
    }));
    await refuses(cut, "offline");
    // Deaf to the signal it is given, too.
    await refuses(() => new Promise(() => {}), "offline", /in time/, { timeoutMs: 80 });
    await refuses(async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })), "offline", /in time/, { timeoutMs: 80 });
  });

  it("a certificate that is not trusted is \"certificate\", not \"offline\"", async () => {
    const failing = code => async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("no"), { code }) }); };
    for (const code of [
      "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT",
      "CERT_HAS_EXPIRED", "CERT_UNTRUSTED", "INVALID_CA", "ERR_TLS_CERT_ALTNAME_INVALID"
    ]) await refuses(failing(code), "certificate", new RegExp(`^get\\.example\\.com .*${code}`));
    for (const code of ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"]) await refuses(failing(code), "offline", new RegExp(code));
  });

  // With the real fetch, against a site on this computer that shows a
  // certificate of its own making.
  const inspected = async system => JSON.parse((await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("./fixtures/inspected-download.mjs", import.meta.url)), system
  ], { env: { ...process.env, NODE_EXTRA_CA_CERTS: "", NODE_TLS_REJECT_UNAUTHORIZED: "" } })).stdout);

  it("believes the certificates the computer trusts as well as Node's own, looked up once", async () => {
    const { out, looked, kept } = await inspected("trusted");
    assert.deepEqual(out, ["Write-Output 1", "Write-Output 1"]);
    assert.equal(looked, 1);
    assert.ok(kept > 100, "Node's own are still there");
  });

  it("a site the computer does not trust either is refused, and so it is when the computer's list cannot be had", async () => {
    for (const system of ["untrusted", "old-node", "broken"]) {
      const { out } = await inspected(system);
      for (const got of out) {
        assert.equal(got.reason, "certificate", system);
        assert.match(got.message, /^localhost .*(SELF_SIGNED|LEAF_SIGNATURE)/);
      }
    }
  });
});

// ─── running an installer ────────────────────────────────────────────────────

// PowerShell is started in one of two ways: directly, or, by an x64 Node on an
// ARM computer, through Windows' own "start" with the kind of program it has to
// run as. The second works on every computer when it names the computer's own.
const OWN_MACHINE = { x64: "amd64", arm64: "arm64" }[process.arch];
const WAYS = [["started directly", {}], ["started as a program of a named kind", { machine: async () => OWN_MACHINE }]];
const startedBy = how => (how.machine || machineToStart(knownNative, process.arch) ? "cmd" : basename(process.execPath, ".exe"));
let knownNative = "";
before(async () => { knownNative = await nativeArchitecture(); });

describe("running an installer in Windows PowerShell", needsPowerShell, () => {
  for (const [way, how] of WAYS) it(`${way}: the script runs as this computer's own programs do, with no PowerShell 7 modules, no API keys and no input`, async () => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Write-Output \"arch=$env:PROCESSOR_ARCHITECTURE;\"",
      "Write-Output \"os=$([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture);\"",
      "$me = Get-CimInstance Win32_Process -Filter \"ProcessId=$PID\"",
      "Write-Output \"parent=$((Get-Process -Id $me.ParentProcessId).ProcessName);\"",
      "Write-Output \"wow=[$env:PROCESSOR_ARCHITEW6432]\"",
      "Write-Output \"modules=[$env:PSModulePath]\"",
      "Write-Output \"keys=[$env:DEMO_API_KEY]\"",
      "Write-Output \"setting=[$env:DEMO_NON_INTERACTIVE]\"",
      "Write-Output \"accent=$([int][char]'é')\"",                       // the file has no BOM as sent
      "Write-Output \"input=[$([Console]::In.ReadToEnd())]\"",            // must not wait
      "Write-Output \"hash=$((Get-FileHash $PSCommandPath).Algorithm)\"", // fails with PowerShell 7's modules
      "Write-Output \"policy=$(Get-ExecutionPolicy -Scope Process)\"",
      "Write-Output \"file=$PSCommandPath\"",
      "Write-Output \"line=$([Environment]::CommandLine)\"",
      "Write-Output \"in=$($PWD.Path)\""
    ].join("\r\n");
    const env = {
      PSModulePath: "C:\\made-up\\PowerShell\\7\\Modules", PROCESSOR_ARCHITEW6432: "x86", DEMO_API_KEY: "sk-demo"
    };
    const result = await withEnv(env, () => runInstaller({
      installer: { ...INSTALLER, env: { DEMO_NON_INTERACTIVE: "1" } }, apiKeyVars: ["DEMO_API_KEY"], fetch: answering(script), ...how
    }).done);
    const out = result.detail;
    assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: true, reason: "" }, out);
    // Installers go by either of these. Both have to be the computer's, also
    // when this Node is of another kind and only runs in Windows' emulation.
    assert.ok(out.includes(`arch=${knownNative};`), out);
    assert.ok(out.includes(`os=${{ AMD64: "X64", ARM64: "Arm64" }[knownNative]};`), out);
    assert.ok(out.includes(`parent=${startedBy(how)};`), out);
    assert.match(out, /wow=\[\]/);
    assert.doesNotMatch(out, /made-up/);
    assert.match(out, /keys=\[\]/);
    assert.match(out, /setting=\[1\]/);
    assert.match(out, /accent=233/);
    assert.match(out, /input=\[\]/);
    assert.match(out, /hash=SHA256/);
    assert.match(out, /policy=Bypass/);
    const file = /^file=(.+install\.ps1)$/m.exec(out)[1];
    assert.equal(existsSync(join(file, "..")), false, "the folder is gone");
    // Windows' own PowerShell by its full path, never the first one on PATH;
    // no profile, which could do anything; and no questions.
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const line = /^line=(.*)$/m.exec(out)[1].replace(/"/g, "").replace(/ +/g, " ");
    assert.equal(line.toLowerCase(), `${powershell} -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${file}`.toLowerCase());
    // The user's own folder: not the server's, which an update replaces.
    assert.notEqual(homedir().toLowerCase(), process.cwd().toLowerCase());
    assert.equal(/^in=(.*)$/m.exec(out)[1].toLowerCase(), homedir().toLowerCase());
  });

  for (const [i, [way, how]] of WAYS.entries()) it(`${way}: the script is run from the folder the host gives, whatever the user is called, and nothing is left in it`, async () => {
    const scriptDir = join(root, `Zoë O'Brien-Ünal [x] & 100% %TEMP% ^(1)! ${i}`, "Job Hound", "setup"); // made when it is not there
    const ran = newFile("ran.txt");
    const script = `Set-Content -LiteralPath ${quoted(ran)} -Value $PSCommandPath -Encoding UTF8\nSet-Content -LiteralPath "$PSScriptRoot\\of-its-own.txt" -Value 1\n`;
    const result = await runInstaller({ installer: INSTALLER, scriptDir, fetch: answering(script), ...how }).done;
    assert.equal(result.ok, true, result.detail);
    const file = readFileSync(ran, "utf8").replace("\uFEFF", "").trim();
    assert.ok(file.startsWith(join(scriptDir, "jobhound-setup-")) && file.endsWith("install.ps1"), file);
    assert.deepEqual(readdirSync(scriptDir), []);
  });

  it("a folder it cannot write to runs nothing", async () => {
    const taken = newFile("a-file");
    writeFileSync(taken, "");
    const result = await runInstaller({ installer: INSTALLER, scriptDir: join(taken, "setup"), fetch: answering("Write-Output 1") }).done;
    assert.equal(result.reason, "start");
    assert.match(result.detail, /could not be saved/);
  });

  for (const [way, how] of WAYS) it(`${way}: a failing script's exit code decides, and what it printed on both streams comes back`, async () => {
    const script = "Write-Output 'Fetching demo 1.2.3'\n[Console]::Error.WriteLine('No room on the disk.')\nexit 7\n";
    const result = await runInstaller({ installer: INSTALLER, fetch: answering(script), ...how }).done;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "failed");
    assert.match(result.detail, /Fetching demo 1\.2\.3/);
    assert.match(result.detail, /No room on the disk\./);
    const thrown = await runInstaller({ installer: INSTALLER, fetch: answering("throw 'It went wrong.'"), ...how }).done;
    assert.equal(thrown.reason, "failed");
    assert.match(thrown.detail, /It went wrong\./);
  });

  it("Windows refusing a script is \"blocked\"", async () => {
    const said = "File C:\\demo.ps1 cannot be loaded because running scripts is disabled on this system.";
    const result = await runInstaller({ installer: INSTALLER, fetch: answering(`Write-Output ${quoted(said)}\nexit 1`) }).done;
    assert.equal(result.reason, "blocked");
    assert.match(result.detail, /disabled on this system/);
  });

  // A script that waits, and starts another program that waits.
  const sleeper = () => {
    const pids = newFile("pids.txt");
    const child = newFile("child.mjs");
    writeFileSync(child, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");\nsetInterval(() => {}, 1000);\n`);
    const script = `Add-Content -Path ${quoted(pids)} -Value $PID\nWrite-Output 'Working on it'\n& ${quoted(process.execPath)} ${quoted(child)}\n`;
    const started = () => { try { const all = readFileSync(pids, "utf8").split(/\s+/).filter(Boolean).map(Number); return all.length === 2 && all; } catch { return null; } };
    return { script, started };
  };

  for (const [way, how] of WAYS) it(`${way}: cancel ends the script and what it started`, async () => {
    const { script, started } = sleeper();
    const controller = new AbortController();
    const job = runInstaller({ installer: INSTALLER, fetch: answering(script), signal: stoppable(controller.signal), ...how });
    const pids = await until(started, "the script and its child");
    assert.ok(pids.every(alive));
    controller.abort();
    const result = await job.done;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "cancelled");
    assert.match(result.detail, /Working on it/);
    await until(() => !pids.some(alive), "both to be gone", 2000);
  });

  it("a time-out ends the script and what it started; of a sign-in only the program itself", async () => {
    const timeoutMs = 4000; // enough for both to have started on a busy computer
    const { script, started } = sleeper();
    const install = runInstaller({ installer: INSTALLER, fetch: answering(script), timeoutMs, signal: stoppable() });
    const login = signIn("waits-with-a-child", { timeoutMs });
    const pids = await until(started, "the script and its child");
    const { pid, childPid } = await until(login.record, "the program");
    try {
      assert.equal((await install.done).reason, "timeout");
      assert.equal((await login.job.done).reason, "timeout");
      await until(() => ![...pids, pid].some(alive), "all three to be gone", 2000);
      assert.ok(alive(childPid), "what the sign-in started is left alone");
    } finally { end(childPid); }
  });
});

describe("an installer that never gets to run", () => {
  const marker = () => {
    const file = newFile("ran.txt");
    return { file, script: `Set-Content -Path ${quoted(file)} -Value ran\n` };
  };

  it("an unusable answer or no network runs nothing, and says which", async () => {
    const { file, script } = marker();
    const cases = [
      ["download", answering(script, { type: "text/html" })],
      ["download", answering(`<p>${script}`)],
      ["download", answering(script, { url: "http://get.example.com/install.ps1" })],
      ["download", answering(script, { status: 302, headers: { location: "http://get.example.com/x.ps1" } })],
      ["download", answering(script + "#".repeat(MB + 1 - script.length))],
      ["download", answering(script, { status: 500 })],
      ["offline", async () => { throw new TypeError("fetch failed"); }]
    ];
    for (const [reason, fetch] of cases) {
      const job = runInstaller({ installer: INSTALLER, fetch });
      assert.equal(job.takesCode, false);
      assert.equal(job.sendCode("x"), false);
      const result = await job.done;
      assert.equal(result.ok, false);
      assert.equal(result.reason, reason, result.detail);
      assert.ok(result.detail.includes("get.example.com"), result.detail);
    }
    assert.equal(existsSync(file), false);
  });

  it("cancelled before it began: nothing is asked for", async () => {
    const fetch = answering("Write-Output 1");
    const result = await runInstaller({ installer: INSTALLER, fetch, signal: AbortSignal.abort() }).done;
    assert.deepEqual(result, { ok: false, reason: "cancelled", detail: "" });
    assert.equal(fetch.asked.length, 0);
  });

  it("cancelled or out of time during the download", async () => {
    const hung = () => new Promise(() => {});
    const controller = new AbortController();
    const job = runInstaller({ installer: INSTALLER, fetch: hung, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    assert.equal((await job.done).reason, "cancelled");
    assert.equal((await runInstaller({ installer: INSTALLER, fetch: hung, timeoutMs: 30 }).done).reason, "timeout");
  });
});

describe("the environment an installer gets", () => {
  it("has what the installer asks for, and nothing that misleads Windows PowerShell or the script", async () => {
    await withEnv({ PSModulePath: "C:\\made-up", PROCESSOR_ARCHITEW6432: "x86", DEMO_API_KEY: "sk-demo" }, () => {
      const env = installerEnvironment({ env: { DEMO: "1" }, apiKeyVars: ["DEMO_API_KEY"] });
      const names = Object.keys(env).map(k => k.toUpperCase());
      assert.deepEqual(["PSMODULEPATH", "PROCESSOR_ARCHITEW6432", "DEMO_API_KEY"].filter(n => names.includes(n)), []);
      assert.equal(env.DEMO, "1");
    });
  });

  it("only an x64 Node on an ARM computer has to say which kind of program it starts", () => {
    assert.equal(machineToStart("ARM64", "x64"), "arm64");
    for (const [native, running] of [["AMD64", "x64"], ["ARM64", "arm64"], ["AMD64", "ia32"], ["ARM64", "ia32"], ["", "x64"]]) {
      assert.equal(machineToStart(native, running), "", `${running} on ${native || "an unknown one"}`);
    }
  });

  it("the computer's architecture is read from Windows itself", needsPowerShell, async () => {
    const native = await nativeArchitecture();
    assert.match(native, /^(AMD64|ARM64|x86)$/);
    await withEnv({ PROCESSOR_ARCHITECTURE: "made-up" }, async () => assert.equal(await nativeArchitecture(), native));
  });
});

// ─── signing in ──────────────────────────────────────────────────────────────

const ADDRESS = "https://sign-in.example.com/oauth/authorize?client_id=demo&state=st4te-secret&code_challenge=ch4llenge";

// Start the made-up program in one of its modes; `urls` is what onUrl was given.
function signIn(mode, opts = {}) {
  const record = newFile("record.json");
  const urls = [];
  const job = runCommand(
    { command: process.execPath, args: [FAKE, "login"] },
    { signIn: true, onUrl: url => urls.push(url), ...opts, signal: stoppable(opts.signal), env: { FAKE_SIGN_IN: mode, FAKE_RECORD: record, ...opts.env } }
  );
  return { job, urls, record: () => readJson(record) };
}

describe("signing in", () => {
  it("shows the whole address once, passes the code on, and tells neither afterwards", async () => {
    const run = await withEnv({ DEMO_API_KEY: "sk-demo" }, async () => {
      const s = signIn("code", { takesCode: true, apiKeyVars: ["DEMO_API_KEY"], env: { DEMO_API_KEY: "sk-again", DEMO_HOME: "/demo" } });
      await until(() => s.urls.length, "the address");
      return s;
    });
    assert.deepEqual(run.urls, [ADDRESS], "in one piece although it came in two, without the colour codes");
    assert.equal(run.job.takesCode, true);
    assert.equal(run.job.sendCode("  good-code-123#st4te-secret \n"), true);
    const result = await run.job.done;
    assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: true, reason: "" }, result.detail);
    const got = run.record();
    assert.equal(got.code, "good-code-123#st4te-secret");
    assert.deepEqual(got.args, ["login"]);
    assert.equal(got.env.DEMO_API_KEY, undefined);
    assert.equal(got.env.DEMO_HOME, "/demo");
    assert.match(result.detail, /Login successful/);
    assert.match(result.detail, /https:\/\/sign-in\.example\.com\/oauth\/authorize$/m);
    assert.doesNotMatch(result.detail, /good-code|st4te|ch4llenge|\u001b/);
    assert.deepEqual(run.urls, [ADDRESS]);
    assert.equal(run.job.sendCode("late"), false, "it has ended");
  });

  it("a wrong code that the program repeats is not in the details", async () => {
    const { job, urls } = signIn("code", { takesCode: true });
    await until(() => urls.length, "the address");
    assert.equal(job.sendCode("wr0ng/code+9#another-part"), true);
    const result = await job.done;
    assert.equal(result.reason, "failed");
    assert.match(result.detail, /Invalid code: /);
    assert.doesNotMatch(result.detail, /wr0ng|another-part|code\+9|x=1/);
  });

  it("only one line can be a code", async () => {
    const { job, urls } = signIn("code", { takesCode: true });
    await until(() => urls.length, "the address");
    for (const bad of ["", "   ", "two\nlines", "nul\0", null, undefined, 7, {}]) assert.equal(job.sendCode(bad), false, JSON.stringify(bad));
    job.sendCode("no");
    assert.equal((await job.done).ok, false);
  });

  it("an address with nothing after it is shown once the program has gone quiet", async () => {
    const controller = new AbortController();
    const { job, urls } = signIn("no-line-end", { signal: controller.signal });
    await until(() => urls.length, "the address");
    assert.deepEqual(urls, [ADDRESS]);
    controller.abort();
    const result = await job.done;
    assert.equal(result.reason, "cancelled");
    assert.equal(result.detail, "Visit https://sign-in.example.com/oauth/authorize");
  });

  it("an http address on this computer is passed over, and a program that takes no code is sent none", async () => {
    const { job, urls } = signIn("local-address-first");
    assert.equal(job.takesCode, false);
    assert.equal(job.sendCode("123456"), false);
    assert.equal((await job.done).ok, true);
    assert.deepEqual(urls, [ADDRESS], "the first https address, and only that one");
  });

  it("a host's onUrl that throws, or no onUrl, changes nothing", async () => {
    assert.equal((await signIn("local-address-first", { onUrl: () => { throw new Error("host"); } }).job.done).ok, true);
    assert.equal((await signIn("local-address-first", { onUrl: undefined }).job.done).ok, true);
  });

  it("cancel ends the program, not what it started, and does not wait for that to close the program's output", async () => {
    const controller = new AbortController();
    const { job, record } = signIn("waits-with-a-child", { signal: controller.signal });
    const { pid, childPid } = await until(record, "the program");
    try {
      assert.ok(alive(pid) && alive(childPid));
      const asked = Date.now();
      controller.abort();
      const result = await job.done;
      assert.ok(Date.now() - asked < 5000, "the child holds the output for 20 s");
      assert.deepEqual(result, { ok: false, reason: "cancelled", detail: "waiting" });
      await until(() => !alive(pid), "the program to be gone", 2000);
      assert.ok(alive(childPid));
    } finally { end(childPid); }
  });

  it("a program behind a .cmd launcher works the same: its code arrives, and cancel ends it all", { skip: !onWindows && "Windows only" }, async () => {
    const shim = newFile("demo.cmd");
    writeFileSync(shim, `@ECHO off\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
    const file = newFile("record.json");
    const urls = [];
    const job = runCommand({ command: shim, args: ["login"] }, { signIn: true, takesCode: true, signal: stoppable(), onUrl: u => urls.push(u), env: { FAKE_SIGN_IN: "code", FAKE_RECORD: file } });
    await until(() => urls.length, "the address");
    job.sendCode("good-code-123#st4te-secret");
    assert.equal((await job.done).ok, true);

    const controller = new AbortController();
    const file2 = newFile("record.json");
    const hung = runCommand({ command: shim, args: ["login"] }, { signIn: true, signal: stoppable(controller.signal), env: { FAKE_SIGN_IN: "sleep", FAKE_RECORD: file2 } });
    const { pid, childPid } = await until(() => readJson(file2), "the program");
    controller.abort();
    assert.equal((await hung.done).reason, "cancelled");
    await until(() => !alive(pid) && !alive(childPid), "both to be gone", 2000);
  });

  // With no browser open yet, the one that shows the sign-in page is started by
  // the sign-in program, and holds all the person's tabs from then on.
  describe("the browser it opened outlives a cancel", { skip: !onWindows && "Windows only" }, () => {
    let browser;
    before(() => { browser = harmlessProgram(join(root, "Browser"), "stand-in-browser.exe"); });

    /** Start `command` as a sign-in, cancel it once the browser is there, and look at who is left. */
    async function cancelled(command, env) {
      const files = { FAKE_RECORD: newFile("record.json"), FAKE_BROWSER_RECORD: newFile("browser.json") };
      const controller = new AbortController();
      const job = runCommand(command, { signIn: true, signal: stoppable(controller.signal), env: { FAKE_SIGN_IN: "opens-browser", FAKE_BROWSER: browser, ...files, ...env } });
      const opened = await until(() => readJson(files.FAKE_BROWSER_RECORD), "the browser", 20000);
      try {
        // PowerShell itself plays the program in one of these, and records nothing more.
        const program = command.command === OPENER.command ? { pid: opened.pid } : await until(() => readJson(files.FAKE_RECORD), "the program");
        assert.ok(alive(opened.browserPid) && alive(program.pid));
        controller.abort();
        assert.equal((await job.done).reason, "cancelled");
        await until(() => !alive(program.pid), "the program to be gone", 2000);
        assert.ok(alive(opened.browserPid), "the browser is still open");
        return program;
      } finally { end(opened.browserPid); end(opened.pid); }
    }

    it("opened by the program itself", async () => {
      await cancelled(OPENER, { FAKE_HELPER: "stays" });
    });

    for (const helper of ["stays", "goes"]) {
      it(`opened by a helper that ${helper}`, async () => {
        await cancelled({ command: process.execPath, args: [FAKE, "login"] }, { FAKE_HELPER: helper });
      });
    }

    it("behind a .cmd launcher, where every program of the launcher's own is ended", async () => {
      // As npm lays one out: the launcher, a script that node runs, and the
      // native program that script starts from its own package.
      const npm = join(root, "Zoë's npm");
      const native = harmlessProgram(join(npm, "node_modules", "@demo", "cli", "vendor"), "demo.exe");
      writeFileSync(join(npm, "node_modules", "@demo", "cli", "cli.mjs"), `import ${JSON.stringify(new URL("./fixtures/fake-sign-in.mjs", import.meta.url).href)};\n`);
      writeFileSync(join(npm, "demo.cmd"), `@ECHO off\r\n"${process.execPath}" "%~dp0\\node_modules\\@demo\\cli\\cli.mjs" %*\r\n`);
      const { nativePid } = await cancelled({ command: join(npm, "demo.cmd"), args: ["login"] }, { FAKE_HELPER: "stays", FAKE_NATIVE: native });
      await until(() => !alive(nativePid), "the native program to be gone", 2000);
    });
  });

  it("does not wait for something the program left running with its output open", async () => {
    const { job, record } = signIn("leaves-a-child");
    const started = Date.now();
    const result = await job.done;
    const { childPid } = record();
    try {
      assert.equal(result.ok, true);
      assert.ok(Date.now() - started < 8000, "the child runs for 20 s");
      assert.match(result.detail, /done/);
    } finally {
      try { process.kill(childPid); } catch { /* gone */ }
    }
  });

  it("a program that cannot be started is \"start\"", async () => {
    const result = await runCommand({ command: join(root, "no-such-program.exe"), args: ["login"] }).done;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "start");
    assert.match(result.detail, /no-such-program/);
  });

  it("bytes that are no text, a letter cut in two and a progress line come out readable", async () => {
    const result = await signIn("odd-bytes").job.done;
    assert.equal(result.reason, "failed");
    const lines = result.detail.split("\n");
    assert.match(lines[0], /^café /);
    assert.equal(lines[1], "100%");
  });

  it("a program that prints without end: the last 2,000 characters are kept, and reading it takes no time", async () => {
    const started = Date.now();
    const result = await signIn("loud").job.done;
    assert.ok(Date.now() - started < 2500);
    assert.equal(result.reason, "failed");
    assert.ok(result.detail.length <= 2000);
    assert.ok(result.detail.endsWith("the last line"));
  });

  it("writes nothing to the console while it runs", async () => {
    const said = [];
    const real = {};
    for (const name of ["log", "info", "warn", "error", "debug"]) { real[name] = console[name]; console[name] = (...a) => said.push([name, ...a]); }
    try {
      const { job, urls } = signIn("code", { takesCode: true });
      await until(() => urls.length, "the address");
      job.sendCode("nope");
      await job.done;
    } finally { Object.assign(console, real); }
    assert.deepEqual(said, []);
  });
});

// ─── the words ───────────────────────────────────────────────────────────────

describe("what a program printed, made fit to show", () => {
  it("web addresses keep only their host and path", () => {
    assert.equal(tidyOutput("see https://a.example.com/x/y?token='abc'#frag, then"), "see https://a.example.com/x/y then");
    assert.equal(tidyOutput("https://me:secret@a.example.com/x"), "https://a.example.com/x");
    assert.equal(tidyOutput("http://localhost:1455/callback?code=abc"), "http://localhost:1455/callback");
    assert.equal(tidyOutput("demo://callback?code=abc"), "demo://callback");
  });

  it("colours, control characters, rewritten lines and runs of empty lines are gone", () => {
    assert.equal(tidyOutput("\u001b[1;32mok\u001b[0m\u0007\r\n 1%\r 2%\r\n\n\n\nend\u0000\n"), "ok\n 2%\n\nend");
  });

  it("is at most 2,000 characters, the last ones", () => {
    const out = tidyOutput(`${"a".repeat(5000)}END`);
    assert.equal(out.length, 2000);
    assert.ok(out.endsWith("END"));
    const started = Date.now();
    tidyOutput("a.b+".repeat(32 * 1024));
    assert.ok(Date.now() - started < 1000);
  });

  it("a pasted code is taken out whole, in its parts, and as an address spells it", () => {
    const text = "bad: ab/cd+ef#ghijkl1; part ghijkl1; sent ab%2Fcd%2Bef";
    assert.doesNotMatch(tidyOutput(text, { codes: ["ab/cd+ef#ghijkl1"] }), /ghijkl1|cd\+ef|%2Fcd/);
    const pasted = "http://localhost:1455/callback?code=4/0Abcdefg&state=zyxwvut";
    assert.doesNotMatch(tidyOutput("exchange of 4/0Abcdefg with zyxwvut failed", { codes: [pasted] }), /0Abcdefg|zyxwvut/);
  });

  it("knows Windows refusing to run something, also when the message is broken over lines", () => {
    for (const said of [
      "File C:\\x.ps1 cannot be loaded because running scripts is disabled on this\r\nsystem. For more information, see",
      "cannot be loaded because running scr\nipts is disabled on this system",
      "    + CategoryInfo          : SecurityError: (:) [], PSSecurityException",
      "    + FullyQualifiedErrorId : UnauthorizedAccess",
      "This program is blocked by group policy. For more information, contact your system administrator.",
      "This app has been blocked by your administrator",
      "At C:\\demo\\install.ps1:1 char:1\nThis script contains malicious content and has been blocked by your antivirus software.",
      "    + FullyQualifiedErrorId : ScriptContainedMaliciousContent",
      "Program 'demo.exe' failed to run: An Application Control policy has blocked this file",
      "Program 'demo.exe' failed to run: An Application Con\r\ntrol policy has blocked this file. Malicious binary reputation.",
      "Operation did not complete successfully because the file contains a virus or potentially unwanted software."
    ]) assert.equal(refusedByWindows(said), true, said);
    for (const said of [
      "", "No room on the disk.", "The remote name could not be resolved", "Scanning the download for viruses... done", "Reading the application control file",
      // The program's own folder could not be written: not a rule against running it.
      "New-Item : Access to the path 'demo' is denied.\n + FullyQualifiedErrorId : CreateDirectoryUnauthorizedAccessError,Microsoft.PowerShell.Commands.NewItemCommand"
    ]) assert.equal(refusedByWindows(said), false, said);
  });
});

// ─── AgentRuntime.startSetup ─────────────────────────────────────────────────

// A driver whose program can be missing, old, or there.
function demoDriver(state = {}, more = {}) {
  const st = { installed: false, needsUpdate: false, looks: 0, ...state };
  const run = args => ({ command: process.execPath, args: [FAKE, ...args] });
  return {
    st,
    id: "demo", displayName: "Demo", protocol: "mock", installHint: "", loginHint: "",
    installer: { win32: { ...INSTALLER } }, pathVariable: "DEMO_BINARY", apiKeyVars: ["DEMO_API_KEY"], signInTakesCode: true,
    inspect() {
      st.looks++;
      return {
        installed: st.installed, binaryPath: st.installed ? process.execPath : "", needsUpdate: st.needsUpdate,
        loginCommand: st.installed ? run(["login"]) : null, updateCommand: st.needsUpdate ? run(["update"]) : null
      };
    },
    create: () => ({ listModels: async () => ({ authenticated: false, models: [] }) }),
    ...more
  };
}
const runtimeWith = (driver, config = {}) => new AgentRuntime({ registry: new ProviderRegistry({ drivers: [driver], configs: { demo: config } }) });

describe("AgentRuntime.startSetup", () => {
  it("names its actions and reasons", () => {
    assert.deepEqual([...SETUP_ACTIONS], ["install", "update", "signin"]);
    assert.deepEqual([...SETUP_REASONS], ["", "offline", "certificate", "download", "blocked", "failed", "timeout", "cancelled", "start"]);
  });

  it("is null for what is not possible now, and nothing is started or fetched", async () => {
    const fetch = answering("Write-Output 1");
    const start = (driver, action, config, id = "demo") => runtimeWith(driver, config).startSetup(id, action, { fetch });
    assert.equal(await start(demoDriver(), "install", {}, "nobody"), null, "unknown provider");
    for (const action of ["uninstall", "", undefined, "__proto__"]) assert.equal(await start(demoDriver(), action), null, `action ${action}`);
    for (const action of SETUP_ACTIONS) {
      const driver = demoDriver({ installed: action === "signin", needsUpdate: action === "update" });
      assert.equal(await start(driver, action, { enabled: false }), null, `${action} of one that is switched off`);
      assert.equal(driver.st.looks, 0);
    }
    assert.equal(await start(demoDriver({ installed: true }), "install"), null, "already installed");
    assert.equal(await start(demoDriver(), "install", { binaryPath: "C:\\own\\demo.exe" }), null, "a path of the user's own");
    await withEnv({ DEMO_BINARY: "C:\\own\\demo.exe" }, async () => assert.equal(await start(demoDriver(), "install"), null, "the variable"));
    assert.equal(await start(demoDriver({}, { installer: undefined }), "install"), null, "no installer");
    assert.equal(await start(demoDriver({ installed: true }), "update"), null, "new enough");
    assert.equal(await start(demoDriver(), "update"), null, "not there");
    assert.equal(await start(demoDriver(), "signin"), null, "not installed");
    assert.equal(await start(demoDriver({ installed: true }, { inspect: () => ({ installed: true, loginCommand: null }) }), "signin"), null, "no sign-in command");
    assert.equal(await start(demoDriver({}, { inspect: () => { throw new Error("odd"); } }), "install"), null, "could not be looked at");
    assert.equal(fetch.asked.length, 0);
  });

  it("looks afresh: what the catalog remembers does not decide", async () => {
    const driver = demoDriver();
    const runtime = runtimeWith(driver);
    assert.equal((await runtime.catalog()).providers[0].status, "not_installed");
    driver.st.installed = true;
    assert.equal(await runtime.startSetup("demo", "install", { fetch: answering("x") }), null);
  });

  it("install runs the driver's installer, and the next look is a new one", needsPowerShell, async () => {
    const driver = demoDriver();
    const runtime = runtimeWith(driver);
    await runtime.catalog();
    const fetch = answering("Write-Output 'installed the demo'\nWrite-Output \"in $(Split-Path (Split-Path $PSScriptRoot) -Leaf)\"");
    const job = await runtime.startSetup("demo", "install", { fetch, scriptDir: join(root, "own-folder") });
    assert.equal(job.takesCode, false);
    const result = await job.done;
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.detail, "installed the demo\nin own-folder");
    assert.deepEqual(fetch.asked.map(a => a.address), [INSTALLER.url]);
    driver.st.installed = true;
    assert.equal((await runtime.catalog()).providers[0].status, "auth_required", "without refresh");
  });

  it("update runs the program's own update command", async () => {
    const record = newFile("record.json");
    const job = await runtimeWith(demoDriver({ needsUpdate: true }), { env: { FAKE_SIGN_IN: "local-address-first", FAKE_RECORD: record } })
      .startSetup("demo", "update", { onUrl: () => assert.fail("an update shows no address") });
    assert.equal(job.takesCode, false);
    assert.equal((await job.done).ok, true);
    assert.deepEqual(readJson(record).args, ["update"]);
  });

  it("signin runs the program's sign-in with the provider's settings, without its API keys", async () => {
    const record = newFile("record.json");
    const urls = [];
    const runtime = runtimeWith(demoDriver({ installed: true }), {
      keepApiKeys: true, env: { FAKE_SIGN_IN: "code", FAKE_RECORD: record, DEMO_HOME: "/own", DEMO_API_KEY: "sk-a" }
    });
    const job = await withEnv({ DEMO_API_KEY: "sk-demo" }, () => runtime.startSetup("demo", "signin", { onUrl: u => urls.push(u), signal: stoppable() }));
    assert.equal(job.takesCode, true);
    await until(() => urls.length, "the address");
    assert.equal(job.sendCode("good-code-123#st4te-secret"), true);
    assert.equal((await job.done).ok, true);
    const got = readJson(record);
    assert.deepEqual(got.args, ["login"]);
    assert.equal(got.env.DEMO_HOME, "/own");
    assert.equal(got.env.DEMO_API_KEY, undefined);
  });

  it("the sign-in command's own environment wins over the provider's settings", async () => {
    const record = newFile("record.json");
    const driver = demoDriver({ installed: true }, {
      signInTakesCode: false,
      inspect: () => ({ installed: true, loginCommand: { command: process.execPath, args: [FAKE, "login"], env: { DEMO_HOME: "/command" } } })
    });
    const job = await runtimeWith(driver, { env: { FAKE_SIGN_IN: "local-address-first", FAKE_RECORD: record, DEMO_HOME: "/settings" } }).startSetup("demo", "signin");
    assert.equal(job.takesCode, false);
    assert.equal((await job.done).ok, true);
    assert.equal(readJson(record).env.DEMO_HOME, "/command");
  });

  it("cancelling an update ends everything it started, unlike a sign-in", async () => {
    const record = newFile("record.json");
    const controller = new AbortController();
    const job = await runtimeWith(demoDriver({ needsUpdate: true }), { env: { FAKE_SIGN_IN: "waits-with-a-child", FAKE_RECORD: record } })
      .startSetup("demo", "update", { signal: stoppable(controller.signal) });
    const { pid, childPid } = await until(() => readJson(record), "the program");
    controller.abort();
    assert.equal((await job.done).reason, "cancelled");
    await until(() => !alive(pid) && !alive(childPid), "both to be gone", 2000);
  });

  it("passes the host's signal and time limit on", async () => {
    const runtime = runtimeWith(demoDriver({ installed: true }), { env: { FAKE_SIGN_IN: "sleep" } });
    assert.equal((await (await runtime.startSetup("demo", "signin", { timeoutMs: 400 })).done).reason, "timeout");
    assert.equal((await (await runtime.startSetup("demo", "signin", { signal: AbortSignal.abort() })).done).reason, "cancelled");
  });
});
