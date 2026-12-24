// index.mjs: the command line. Flags and environment, the lines printed at
// start, a clean shutdown on Ctrl+C, and a sentence (exit code 1) when the
// port is taken. The server itself is a fake here, or createApp with every
// other part injected, so nothing another agent owns is loaded.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseArgs, run, EXIT_ALREADY_RUNNING } from "../../src/index.mjs";
import { createApp } from "../../src/app.mjs";
import { createRunFile, proofFor, runIdFor, RUN_FILE, LOCK_FILE } from "../../src/core/runfile.mjs";
import { KEY_FILE } from "../../src/core/local-key.mjs";
import { fakeAuth, fakeRuntime, request, tempDir } from "./core-helpers.mjs";

const INDEX = fileURLToPath(new URL("../../src/index.mjs", import.meta.url));

const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const newDir = () => { const d = tempDir(); dirs.push(d); return d; };

describe("parseArgs", () => {
  test("nothing given: the default port and no folders", () => {
    assert.deepEqual(parseArgs([], {}), { port: 8787, dataDir: undefined, webRoot: undefined });
  });

  test("flags, in both spellings", () => {
    assert.deepEqual(parseArgs(["--port", "9000", "--data-dir", "D:/jh", "--web-root", "./app"], {}), { port: 9000, dataDir: "D:/jh", webRoot: "./app" });
    assert.deepEqual(parseArgs(["--port=9001", "--data-dir=D:/jh data", "--web-root=web"], {}), { port: 9001, dataDir: "D:/jh data", webRoot: "web" });
  });

  test("the environment fills in what the flags leave out, and a flag wins", () => {
    const env = { JOB_HOUND_PORT: "8800", JOB_HOUND_DATA_DIR: "E:/data", JOB_HOUND_WEB_ROOT: "E:/web" };
    assert.deepEqual(parseArgs([], env), { port: 8800, dataDir: "E:/data", webRoot: "E:/web" });
    assert.deepEqual(parseArgs(["--port", "9100", "--data-dir", "F:/x"], env), { port: 9100, dataDir: "F:/x", webRoot: "E:/web" });
    // Blank variables count as not set.
    assert.deepEqual(parseArgs([], { JOB_HOUND_PORT: " ", JOB_HOUND_DATA_DIR: "", JOB_HOUND_WEB_ROOT: "  " }), { port: 8787, dataDir: undefined, webRoot: undefined });
  });

  test("--help and -h ask for the usage text", () => {
    assert.deepEqual(parseArgs(["--help"], {}), { help: true });
    assert.deepEqual(parseArgs(["--port", "1", "-h"], {}), { help: true });
  });

  test("--exit-with-parent, or JOB_HOUND_EXIT_WITH_PARENT=1, asks to stop when stdin ends; without either nothing is added", () => {
    assert.deepEqual(parseArgs(["--exit-with-parent"], {}), { port: 8787, dataDir: undefined, webRoot: undefined, exitWithParent: true });
    assert.deepEqual(parseArgs(["--port", "9000", "--exit-with-parent", "--data-dir", "D:/jh"], {}),
      { port: 9000, dataDir: "D:/jh", webRoot: undefined, exitWithParent: true });
    for (const on of ["1", "true", "TRUE", " yes ", "on"]) {
      assert.equal(parseArgs([], { JOB_HOUND_EXIT_WITH_PARENT: on }).exitWithParent, true, JSON.stringify(on));
    }
    // Off, or anything that is not a clear yes: the key is not there at all,
    // so what a plain start hands to the server is exactly what it was.
    for (const off of [undefined, "", " ", "0", "false", "no", "off", "2", "maybe"]) {
      assert.deepEqual(parseArgs([], { JOB_HOUND_EXIT_WITH_PARENT: off }), { port: 8787, dataDir: undefined, webRoot: undefined }, JSON.stringify(off));
    }
  });

  test("what cannot be used is refused with a sentence", () => {
    for (const [argv, env, pattern] of [
      [["--exit-with-parent=1"], {}, /--exit-with-parent takes no value/],
      [["--exit-with-parent=no"], {}, /--exit-with-parent takes no value/],
      [["--prot", "9000"], {}, /"--prot" is not an option Job Hound knows/],
      [["9000"], {}, /"9000" is not an option/],
      [["--port"], {}, /--port needs a value/],
      [["--port", "--data-dir", "x"], {}, /--port needs a value/],
      [["--port="], {}, /--port needs a value/],
      [["--data-dir", "  "], {}, /--data-dir needs a value/],
      [["--port", "eighty"], {}, /"eighty" is not a port number/],
      [["--port", "70000"], {}, /"70000" is not a port number/],
      [[], { JOB_HOUND_PORT: "x" }, /"x" is not a port number/]
    ]) {
      assert.throws(() => parseArgs(argv, env), pattern, argv.join(" "));
    }
  });
});

/**
 * A stand-in for core/runfile.mjs createRunFile: it records what run() does
 * with the data folder's run.json (into `log`, shared with the fake app when
 * the order matters) and touches no disk, so no test reads or writes a real
 * data folder.
 */
const FAKE_RUN_ID = "7".repeat(64);
function fakeRunFile({ claimed = null, writeError, log = [], ticket = "1.1797508860000.0123456789abcdef0123456789abcdef.".padEnd(113, "c") } = {}) {
  const lives = [];
  const factory = root => {
    log.push(`open ${root}`);
    return {
      file: path.join(root, "run.json"),
      prove: nonce => `proof of ${nonce}`,
      openMac: (expires, nonce) => `mac of ${expires} ${nonce}`,
      runId: () => FAKE_RUN_ID,
      openTicket(lifeMs) { lives.push(lifeMs); return ticket; },
      async claim() { log.push("claim"); return claimed; },
      async write(port) { log.push(`write ${port}`); if (writeError) throw writeError; },
      remove() { log.push("remove"); return true; }
    };
  };
  return { factory, log, lives };
}

/**
 * A fake process around run(): what it printed, the signals it hooked, how it
 * exited, and its stdin (a stream the test ends or breaks; `pipeAsked` counts
 * how often run() reached for it).
 */
// tty and platform: whether stdout is a terminal, and the system. By default
// no terminal, so the start-up link (Windows in a terminal only) is not printed
// unless a test asks for it.
function harness(argv, { env = {}, create, parentGoneLimitMs, runFile = fakeRunFile().factory, tty = false, platform = process.platform, owner } = {}) {
  const out = [];
  const err = [];
  const signals = new Map();
  const exits = [];
  const { promise: exited, resolve: exitedWith } = Promise.withResolvers();
  const stdin = new PassThrough();
  const h = {
    out, err, signals, exits, exited, stdin, pipeAsked: 0,
    run: () => run({
      argv, env, create, runFile, tty, platform,
      ...(owner ? { owner } : {}),
      out: line => out.push(line), err: line => err.push(line),
      onSignal: (name, fn) => signals.set(name, fn),
      exit: code => { exits.push(code); exitedWith(code); },
      parentPipe: () => { h.pipeAsked++; return stdin; },
      ...(parentGoneLimitMs === undefined ? {} : { parentGoneLimitMs })
    })
  };
  return h;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

function fakeApp({ port = 4321, root = "C:/Users/someone/AppData/Roaming/JobHound", startError, stopError } = {}) {
  const calls = { created: null, started: 0, stopped: 0 };
  const create = async opts => {
    calls.created = opts;
    return {
      ctx: { paths: { root } },
      async start() { calls.started++; if (startError) throw startError; return { port }; },
      async stop() { calls.stopped++; if (stopError) throw stopError; }
    };
  };
  return { create, calls };
}

describe("run", () => {
  test("starts the server, prints the address, the data folder and how to open it, and keeps running", async () => {
    const { create, calls } = fakeApp();
    const h = harness(["--port", "4321", "--data-dir", "D:/jh"], { env: { JOB_HOUND_WEB_ROOT: "W:/app" }, create });
    assert.equal(await h.run(), undefined, "no exit code: it keeps running");
    assert.equal(calls.started, 1);
    assert.equal(calls.created.port, 4321);
    assert.equal(calls.created.dataDir, "D:/jh");
    assert.equal(calls.created.webRoot, "W:/app");
    assert.equal(typeof calls.created.log, "function");
    assert.deepEqual(h.out, [
      "Job Hound is running at http://127.0.0.1:4321 — data folder: C:/Users/someone/AppData/Roaming/JobHound",
      // A folder that was given is named: npm run open in another terminal
      // would look for Job Hound in the usual folder.
      'Open it in a browser: npm run open -- --data-dir "C:/Users/someone/AppData/Roaming/JobHound"'
    ]);
    assert.deepEqual(h.err, []);
    assert.deepEqual([...h.signals.keys()].sort(), ["SIGHUP", "SIGINT", "SIGTERM"]);
    assert.deepEqual(h.exits, []);
    // Without --exit-with-parent stdin is never even looked at.
    assert.equal(h.pipeAsked, 0);
    assert.equal(calls.created.exitWithParent, undefined, "not a server option");
  });

  test("Ctrl+C (or closing the window) stops the server and exits 0; a second Ctrl+C leaves at once", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const { create, calls } = fakeApp();
      const h = harness([], { create });
      await h.run();
      h.signals.get(signal)();
      assert.equal(await h.exited, 0, signal);
      assert.equal(calls.stopped, 1);
      assert.ok(h.out.includes("Job Hound is closing…"));
    }
    // The second press while the first is still closing.
    let finishStop;
    const slow = {
      create: async () => ({
        ctx: { paths: { root: "x" } },
        start: async () => ({ port: 1 }),
        stop: () => new Promise(resolve => { finishStop = resolve; })
      })
    };
    const h = harness([], slow);
    await h.run();
    h.signals.get("SIGINT")();
    h.signals.get("SIGINT")();
    assert.deepEqual(h.exits, [1]);
    finishStop();
  });

  test("a shutdown that fails says why and exits 1", async () => {
    const { create } = fakeApp({ stopError: new Error("The database could not be closed.") });
    const h = harness([], { create });
    await h.run();
    h.signals.get("SIGTERM")();
    assert.equal(await h.exited, 1);
    assert.deepEqual(h.err, ["The database could not be closed."]);
  });

  test("a start that fails prints the sentence (never a stack), stops what was made, and returns 1", async () => {
    const failure = Object.assign(new Error("Port 4321 is already in use, most likely by another copy of Job Hound.\n    at secret (C:/x.mjs:1:1)"), { code: "EADDRINUSE" });
    const { create, calls } = fakeApp({ startError: failure });
    const h = harness([], { create });
    assert.equal(await h.run(), 1);
    assert.equal(h.err.length, 1);
    assert.match(h.err[0], /already in use/);
    assert.equal(calls.stopped, 1);
    assert.equal(h.signals.size, 0, "nothing is left waiting for a signal");

    const broken = harness([], { create: async () => { throw new Error("This data folder was made by a newer Job Hound."); } });
    assert.equal(await broken.run(), 1);
    assert.deepEqual(broken.err, ["This data folder was made by a newer Job Hound."]);
  });

  test("bad flags print a sentence and return 1; --help prints the usage and returns 0", async () => {
    const { create, calls } = fakeApp();
    const bad = harness(["--port", "nope"], { create });
    assert.equal(await bad.run(), 1);
    assert.match(bad.err[0], /"nope" is not a port number/);
    assert.equal(calls.created, null, "nothing was started");

    const help = harness(["--help"], { create });
    assert.equal(await help.run(), 0);
    assert.match(help.out[0], /^Usage: job-hound/);
    assert.match(help.out[0], /--data-dir/);
    assert.equal(calls.created, null);
  });

  test("with the real createApp, a port that is taken is a sentence and exit code 1", async () => {
    const blocker = http.createServer();
    await new Promise(resolve => blocker.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const taken = blocker.address().port;
    const dataDir = newDir();
    try {
      const create = opts => createApp({
        ...opts, runtime: fakeRuntime(), llm: { describe: () => null }, pipelines: {}, auth: fakeAuth(),
        importLegacy: async () => ({}), remote: false, remoteRoutes: false, scheduler: false
      });
      const h = harness(["--port", String(taken), "--data-dir", dataDir], { create });
      assert.equal(await h.run(), 1);
      assert.deepEqual(h.err, [`Port ${taken} is already in use, most likely by another copy of Job Hound. Close that one, or start this one on a different port with --port.`]);
      // The app it made was stopped: its database is closed, so the folder can go.
      fs.rmSync(dataDir, { recursive: true });
    } finally {
      await new Promise(resolve => blocker.close(resolve));
    }
  });

  test("with the real createApp, it serves, and Ctrl+C shuts it down", async () => {
    const dataDir = newDir();
    const create = opts => createApp({
      ...opts, runtime: fakeRuntime(), llm: { describe: () => null }, pipelines: {}, auth: fakeAuth(),
      importLegacy: async () => ({}), remote: false, remoteRoutes: false, scheduler: false
    });
    const h = harness(["--port", "0", "--data-dir", dataDir], { create });
    assert.equal(await h.run(), undefined);
    const line = h.out.find(l => l.startsWith("Job Hound is running"));
    assert.ok(line, h.out.join("\n"));
    assert.ok(line.endsWith(`data folder: ${path.resolve(dataDir)}`), line);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(line)[1]);
    assert.equal((await request(port, "GET", "/api/health")).status, 200);
    h.signals.get("SIGINT")();
    assert.equal(await h.exited, 0);
    await assert.rejects(request(port, "GET", "/api/health"));
  });
});

// <data folder>/run.json (core/runfile.mjs): written once the server listens,
// removed after a clean stop, and checked before anything else so that one
// data folder never gets two servers. The desktop app reads it to tell its own
// server from another account's on a shared loopback port.
describe("run and the data folder's run.json", () => {
  const realCreate = opts => createApp({
    ...opts, runtime: fakeRuntime(), llm: { describe: () => null }, pipelines: {}, auth: fakeAuth(),
    importLegacy: async () => ({}), remote: false, remoteRoutes: false, scheduler: false
  });

  /** fakeApp() that writes into the same log as fakeRunFile(), to check the order. */
  function orderedApp(log, port = 4321) {
    const calls = { created: null };
    const create = async opts => {
      calls.created = opts;
      log.push("create");
      return {
        ctx: { paths: { root: "R" } },
        async start() { log.push("listen"); return { port }; },
        async stop() { log.push("stop"); }
      };
    };
    return { create, calls };
  }

  test("claimed before anything is made, written once the server listens, removed after a clean stop", async () => {
    const files = fakeRunFile();
    const { create, calls } = orderedApp(files.log);
    const h = harness(["--port", "4321", "--data-dir", "D:/jh"], { create, runFile: files.factory });
    assert.equal(await h.run(), undefined);
    // The same folder createApp uses: resolvePaths(dataDir, { env }).root.
    assert.deepEqual(files.log, [`open ${path.resolve("D:/jh")}`, "claim", "create", "listen", "write 4321"]);
    assert.equal(calls.created.proof("ab"), "proof of ab", "the health route proves with this run file");
    assert.equal(calls.created.openMac(1, "n"), "mac of 1 n", "tickets are checked with this run file");
    assert.equal(calls.created.runId, FAKE_RUN_ID, "program headers are checked against this run");
    assert.equal(h.out.length, 2);
    h.signals.get("SIGINT")();
    assert.equal(await h.exited, 0);
    assert.deepEqual(files.log.slice(5), ["stop", "remove"], "removed only after the server has stopped");
  });

  test("a data folder that cannot be worked out: one sentence and exit code 1, not a stack trace", async () => {
    const h = harness([], { runFile: () => { throw new Error("Job Hound could not work out its data folder: no home folder is set."); } });
    assert.equal(await h.run(), 1);
    assert.deepEqual(h.err, ["Job Hound could not work out its data folder: no home folder is set."]);
    assert.deepEqual(h.out, []);
  });

  test("another process holds this data folder but has not proved itself: one line without a port, exit code 20", async () => {
    for (const claimed of [{ port: null, proved: false }, { port: 8790, proved: false }]) {
      const files = fakeRunFile({ claimed });
      const { create, calls } = orderedApp(files.log);
      const h = harness([], { create, runFile: files.factory });
      assert.equal(await h.run(), EXIT_ALREADY_RUNNING);
      assert.equal(calls.created, null, "nothing was created");
      assert.equal(h.err.length, 1);
      assert.match(h.err[0], /already (starting or )?running on this data folder/);
      assert.doesNotMatch(h.err[0], /localhost|127\.0\.0\.1|8790/, "no port is named that has not proved itself");
    }
  });

  test("another server already runs on this data folder: one line naming its port, exit code 20, nothing started", async () => {
    assert.equal(EXIT_ALREADY_RUNNING, 20);
    const files = fakeRunFile({ claimed: { port: 8790, proved: true } });
    const { create, calls } = orderedApp(files.log);
    const h = harness(["--exit-with-parent"], { create, runFile: files.factory });
    assert.equal(await h.run(), EXIT_ALREADY_RUNNING);
    assert.equal(calls.created, null, "nothing was created");
    assert.ok(!files.log.some(l => l.startsWith("write") || l === "remove"), files.log.join(", "));
    assert.equal(h.err.length, 1);
    assert.match(h.err[0], /already running on this data folder/);
    assert.equal(h.err[0], "Job Hound is already running on this data folder, at http://127.0.0.1:8790. Run npm run open to open it, or stop it before starting another.");
    assert.doesNotMatch(h.err[0], /\n/);
    assert.deepEqual(h.out, []);
    assert.equal(h.signals.size, 0);
    assert.equal(h.pipeAsked, 0);
  });

  test("a run.json that cannot be written is said once, and the server keeps running", async () => {
    const files = fakeRunFile({ writeError: Object.assign(new Error("EACCES: permission denied, open 'X:\\\\data\\\\run.json.tmp'"), { code: "EACCES" }) });
    const { create } = orderedApp(files.log);
    const h = harness([], { create, runFile: files.factory });
    assert.equal(await h.run(), undefined);
    assert.equal(h.err.length, 1);
    assert.equal(h.err[0], "Job Hound could not write run.json in its data folder (EACCES). Without it, npm run open and the desktop app cannot let a browser or program in: stop Job Hound, make the data folder writable, and start it again.");
    assert.match(h.out[0], /^Job Hound is running at/);
  });

  test("a start that fails writes no run file, and lets go of the data folder", async () => {
    const files = fakeRunFile();
    const h = harness([], { create: fakeApp({ startError: new Error("Port 1 is already in use.") }).create, runFile: files.factory });
    assert.equal(await h.run(), 1);
    assert.ok(!files.log.some(l => l.startsWith("write")), files.log.join(", "));
    assert.equal(files.log.at(-1), "remove", files.log.join(", "));
  });

  test("leaving early (a second Ctrl+C, a parent gone and a shutdown that hangs) removes it too", async () => {
    const hang = async () => ({ ctx: { paths: { root: "x" } }, start: async () => ({ port: 1 }), stop: () => new Promise(() => {}) });
    const twice = fakeRunFile();
    const h = harness([], { create: hang, runFile: twice.factory });
    await h.run();
    h.signals.get("SIGINT")();
    h.signals.get("SIGINT")();
    assert.deepEqual(h.exits, [1]);
    assert.equal(twice.log.at(-1), "remove");

    const gone = fakeRunFile();
    const g = harness(["--exit-with-parent"], { create: hang, runFile: gone.factory, parentGoneLimitMs: 30 });
    await g.run();
    g.stdin.end();
    assert.equal(await g.exited, 1);
    assert.equal(gone.log.at(-1), "remove");
  });

  test("with the real createApp and run file: written once it listens, proves itself, gone after Ctrl+C", async () => {
    const dataDir = newDir();
    const h = harness(["--port", "0", "--data-dir", dataDir], { create: realCreate, runFile: createRunFile });
    assert.equal(await h.run(), undefined);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(h.out[0])[1]);
    const file = path.join(dataDir, RUN_FILE);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.port, port);
    assert.equal(saved.pid, process.pid);
    assert.match(saved.secret, /^[0-9a-f]{64}$/);
    assert.ok(Math.abs(Date.parse(saved.startedAt) - Date.now()) < 60000, saved.startedAt);
    const nonce = "0123456789abcdef".repeat(4);
    const res = await request(port, "GET", `/api/health?proof=${nonce}`);
    assert.equal(res.json.proof, proofFor(saved.secret, nonce));
    assert.ok(!res.text.includes(saved.secret));
    assert.ok(![...h.out, ...h.err].some(l => l.includes(saved.secret)), "the secret is in no line it printed");
    assert.ok(fs.existsSync(path.join(dataDir, LOCK_FILE)), "it holds the data folder while it runs");
    h.signals.get("SIGINT")();
    assert.equal(await h.exited, 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.join(dataDir, LOCK_FILE)), false, "and lets go of it when it stops");
  });

  test("with the real createApp and run file: a second server on the same data folder is refused and the first keeps its file", async () => {
    const dataDir = newDir();
    const first = harness(["--port", "0", "--data-dir", dataDir], { create: realCreate, runFile: createRunFile });
    assert.equal(await first.run(), undefined);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(first.out[0])[1]);
    const file = path.join(dataDir, RUN_FILE);
    // The file names this test's own process; a second server in the same
    // process would take it for a leftover of its own, so it is told the
    // first runs elsewhere (its parent's pid, which is alive).
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...saved, pid: process.ppid }));
    const before = fs.readFileSync(file, "utf8");
    try {
      let created = 0;
      const second = harness(["--port", "0", "--data-dir", dataDir], { create: opts => { created++; return realCreate(opts); }, runFile: createRunFile });
      assert.equal(await second.run(), EXIT_ALREADY_RUNNING);
      assert.equal(created, 0);
      assert.equal(second.err.length, 1);
      assert.match(second.err[0], new RegExp(`http://127\\.0\\.0\\.1:${port}\\. Run npm run open -- --data-dir "[^"]+" to open it`));
      assert.ok(second.err[0].includes(`--data-dir "${path.resolve(dataDir)}"`), "the folder it was given");
      assert.equal(fs.readFileSync(file, "utf8"), before, "the file is left as it was");
      assert.equal((await request(port, "GET", "/api/health")).status, 200);
    } finally {
      first.signals.get("SIGINT")();
      assert.equal(await first.exited, 0);
    }
    assert.equal(fs.existsSync(file), false, "the first server removed its own file when it stopped");
  });

  test("with the real createApp and run file: a stale run.json (its server gone) is replaced", async () => {
    const dataDir = newDir();
    const file = path.join(dataDir, RUN_FILE);
    // A server that answers, but cannot prove the file's secret: not the one that wrote it.
    const impostor = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true,"app":"job-hound","api":1,"proof":"00"}'); });
    await new Promise(resolve => impostor.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const stale = { port: impostor.address().port, pid: process.ppid, secret: "ab".repeat(32), startedAt: "2026-12-01T00:00:00.000Z" };
    fs.writeFileSync(file, JSON.stringify(stale));
    const h = harness(["--port", "0", "--data-dir", dataDir], { create: realCreate, runFile: createRunFile });
    try {
      assert.equal(await h.run(), undefined, h.err.join("\n"));
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(h.out[0])[1]);
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.equal(saved.port, port);
      assert.notEqual(saved.secret, stale.secret);
    } finally {
      h.signals.get("SIGINT")?.();
      await h.exited;
      await new Promise(resolve => impostor.close(resolve));
    }
  });

  test("--help names the exit codes, 20 included, and the key file", async () => {
    const help = harness(["--help"]);
    assert.equal(await help.run(), 0);
    assert.match(help.out[0], /Exit codes/);
    assert.match(help.out[0], /\b20\b.*already/);
    assert.match(help.out[0], /local-key\.json/);
    assert.match(help.out[0], /npm run open/);
  });
});

// How to open it: a hint always (it holds nothing), and a link that lets a
// browser in only where nobody else can read it: on Windows, in a terminal.
describe("run: the lines that say how to open Job Hound", () => {
  test("a data folder given with --data-dir or JOB_HOUND_DATA_DIR is named in the command; the usual folder is not", async () => {
    const root = "D:/Job Hound test data";
    for (const [argv, env] of [[["--data-dir", root], {}], [[], { JOB_HOUND_DATA_DIR: root }]]) {
      const h = harness(argv, { env, create: fakeApp({ root }).create, runFile: fakeRunFile().factory });
      await h.run();
      assert.equal(h.out[1], `Open it in a browser: npm run open -- --data-dir "${root}"`, JSON.stringify({ argv, env }));
    }
    const usual = harness([], { create: fakeApp().create, runFile: fakeRunFile().factory });
    await usual.run();
    assert.equal(usual.out[1], "Open it in a browser: npm run open");
  });

  test("already running on a data folder that was given: the line names it in the command too", async () => {
    const files = fakeRunFile({ claimed: { port: 8790, proved: true } });
    const h = harness(["--data-dir", "D:/jh-other"], { create: fakeApp().create, runFile: files.factory });
    assert.equal(await h.run(), EXIT_ALREADY_RUNNING);
    assert.match(h.err[0], /^Job Hound is already running on this data folder, at http:\/\/127\.0\.0\.1:8790\. Run npm run open -- --data-dir "[^"]*jh-other" to open it, or stop it before starting another\.$/);
  });

  const LINK = /^Or open this link in a browser on this computer \(it works once, for 10 minutes\): http:\/\/127\.0\.0\.1:4321\/open\/1\.\d{13}\.[0-9a-f]{32}\.c+$/;

  test("on Windows in a terminal: the hint, then a link with a ten-minute ticket", async () => {
    const files = fakeRunFile();
    const h = harness([], { create: fakeApp().create, runFile: files.factory, tty: true, platform: "win32" });
    await h.run();
    assert.equal(h.out.length, 3, h.out.join("\n"));
    assert.equal(h.out[1], "Open it in a browser: npm run open");
    assert.match(h.out[2], LINK);
    assert.deepEqual(files.lives, [600_000]);
  });

  test("never where the line could be read by another program: not a terminal, not Windows, or under a parent that keeps the output", async () => {
    for (const [argv, tty, platform] of [[[], false, "win32"], [[], true, "linux"], [[], true, "darwin"], [["--exit-with-parent"], true, "win32"]]) {
      const files = fakeRunFile();
      const h = harness(argv, { create: fakeApp().create, runFile: files.factory, tty, platform });
      await h.run();
      assert.ok(!h.out.some(l => /\/open\//.test(l)), `${argv} ${tty} ${platform}: ${h.out.join(" | ")}`);
      assert.deepEqual(files.lives, [], "no ticket was even made");
      if (argv.length) assert.deepEqual(h.out, ["Job Hound is running at http://127.0.0.1:4321 — data folder: C:/Users/someone/AppData/Roaming/JobHound"], "a parent's log gets the address only");
      else assert.equal(h.out[1], "Open it in a browser: npm run open");
    }
  });

  test("a run file that makes no ticket prints no link", async () => {
    const files = fakeRunFile({ ticket: null });
    const h = harness([], { create: fakeApp().create, runFile: files.factory, tty: true, platform: "win32" });
    await h.run();
    assert.equal(h.out.length, 2);
  });

  test("the server is handed the run file's proof, ticket mac and run id, and never auth or a key", async () => {
    const { create, calls } = fakeApp();
    const h = harness([], { create });
    await h.run();
    assert.equal(typeof calls.created.proof, "function");
    assert.equal(typeof calls.created.openMac, "function");
    assert.equal(calls.created.runId, FAKE_RUN_ID);
    assert.equal(Object.hasOwn(calls.created, "auth"), false);
    assert.equal(Object.hasOwn(calls.created, "localKey"), false);
  });

  test("the data folder's owner is checked before the run file is touched; another account's folder is one sentence and exit 1", async () => {
    const files = fakeRunFile();
    const seen = [];
    const ok = harness(["--data-dir", "D:/jh"], { create: fakeApp().create, runFile: files.factory, owner: root => { seen.push(root); files.log.push("owner"); } });
    await ok.run();
    assert.deepEqual(seen, [path.resolve("D:/jh")]);
    assert.deepEqual(files.log.slice(0, 3), ["owner", `open ${path.resolve("D:/jh")}`, "claim"]);

    const refused = fakeRunFile();
    const { create, calls } = fakeApp();
    const sentence = "Job Hound's data folder /srv/shared belongs to another account. Use a folder of your own.";
    const h = harness([], { create, runFile: refused.factory, owner: () => { throw new Error(sentence); } });
    assert.equal(await h.run(), 1);
    assert.deepEqual(h.err, [sentence]);
    assert.deepEqual(refused.log, [], "the run file was not touched");
    assert.equal(calls.created, null);
  });

  test("with the real createApp and run file, the printed link lets a browser in once", async () => {
    const dataDir = newDir();
    const create = opts => createApp({
      ...opts, runtime: fakeRuntime(), llm: { describe: () => null }, pipelines: {},
      importLegacy: async () => ({}), remote: false, remoteRoutes: false, scheduler: false
    });
    const h = harness(["--port", "0", "--data-dir", dataDir], { create, runFile: createRunFile, tty: true, platform: "win32" });
    assert.equal(await h.run(), undefined, h.err.join("\n"));
    try {
      const link = /(http:\/\/127\.0\.0\.1:(\d+)(\/open\/\S+))$/.exec(h.out[2]);
      assert.ok(link, h.out.join("\n"));
      const port = Number(link[2]);
      const html = { accept: "text/html", host: `127.0.0.1:${port}` };
      const first = await request(port, "GET", link[3], { headers: html });
      assert.equal(first.status, 200);
      assert.match(first.headers["set-cookie"][0], /^jh_local_\d+_[0-9a-f]{8}=/);
      const again = await request(port, "GET", link[3], { headers: html });
      assert.equal(again.status, 401);
      // The key file was made, and the run id the server checks headers against is the run file's.
      assert.ok(fs.existsSync(path.join(dataDir, KEY_FILE)));
      const saved = JSON.parse(fs.readFileSync(path.join(dataDir, RUN_FILE), "utf8"));
      assert.match(runIdFor(saved.secret), /^[0-9a-f]{64}$/);
    } finally {
      h.signals.get("SIGINT")();
      assert.equal(await h.exited, 0);
    }
  });
});

// The desktop shell starts the server with a pipe for stdin and never writes
// to it. When the shell quits, or dies, the pipe closes: that is the server's
// sign to stop, through the same shutdown as Ctrl+C.
describe("run with --exit-with-parent", () => {
  test("stdin ending stops the server once and exits 0, with the usual closing line", async () => {
    for (const how of ["end", "close", "error"]) {
      const { create, calls } = fakeApp();
      const h = harness(["--exit-with-parent"], { create });
      assert.equal(await h.run(), undefined, "it keeps running while the pipe is open");
      assert.equal(h.pipeAsked, 1);
      assert.equal(calls.created.exitWithParent, undefined, "not a server option");
      await tick();
      assert.deepEqual(h.exits, [], `${how}: nothing happened before the pipe closed`);
      if (how === "end") h.stdin.end();
      else if (how === "close") h.stdin.destroy();
      else h.stdin.destroy(Object.assign(new Error("read EPIPE"), { code: "EPIPE" }));
      assert.equal(await h.exited, 0, how);
      // A pipe reports its end more than once ("end" then "close", or
      // "error" then "close"): the shutdown runs once all the same.
      await tick(); await tick();
      assert.equal(calls.stopped, 1, how);
      assert.deepEqual(h.exits, [0], how);
      assert.ok(h.out.includes("Job Hound is closing…"), `${how}: ${h.out.join(" | ")}`);
      assert.deepEqual(h.err, [], how);
    }
  });

  test("a parent that keeps the output gets no task progress lines: they are stored with the task", async () => {
    // The desktop app writes the server's output to server.log; a task's
    // progress (roles, companies, the agent's narration of a form it fills
    // in) would make that log a second copy of the job search.
    const quiet = fakeApp();
    await harness(["--exit-with-parent"], { create: quiet.create }).run();
    assert.equal(quiet.calls.created.taskLines, false);
    const viaEnv = fakeApp();
    await harness([], { env: { JOB_HOUND_EXIT_WITH_PARENT: "1" }, create: viaEnv.create }).run();
    assert.equal(viaEnv.calls.created.taskLines, false);
    // In a terminal (npm start) they are printed as before.
    const loud = fakeApp();
    await harness([], { create: loud.create }).run();
    assert.equal(loud.calls.created.taskLines, true);
  });

  test("the environment variable turns it on the same way", async () => {
    const { create, calls } = fakeApp();
    const h = harness([], { env: { JOB_HOUND_EXIT_WITH_PARENT: "1" }, create });
    await h.run();
    assert.equal(h.pipeAsked, 1);
    h.stdin.end();
    assert.equal(await h.exited, 0);
    assert.equal(calls.stopped, 1);
  });

  test("whatever arrives on stdin is read and ignored; only its end counts", async () => {
    const { create, calls } = fakeApp();
    const h = harness(["--exit-with-parent"], { create });
    await h.run();
    h.stdin.write("quit\n");
    h.stdin.write(Buffer.alloc(64 * 1024, 1));
    await tick(); await tick();
    assert.equal(calls.stopped, 0);
    assert.deepEqual(h.exits, []);
    h.stdin.end();
    assert.equal(await h.exited, 0);
  });

  test("a signal that arrives while the parent's shutdown is under way does not run it again or cut it short", async () => {
    let finishStop;
    let stops = 0;
    const create = async () => ({
      ctx: { paths: { root: "x" } },
      start: async () => ({ port: 1 }),
      stop: () => { stops++; return new Promise(resolve => { finishStop = resolve; }); }
    });
    const h = harness(["--exit-with-parent"], { create });
    await h.run();
    h.stdin.end();
    await tick(); await tick();
    assert.equal(stops, 1);
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) h.signals.get(signal)();
    await tick();
    assert.equal(stops, 1, "stop() ran once");
    assert.deepEqual(h.exits, [], "the clean stop carries on");
    finishStop();
    assert.equal(await h.exited, 0);
    assert.deepEqual(h.exits, [0]);
  });

  test("the pipe closing while a Ctrl+C shutdown is under way changes nothing either", async () => {
    let finishStop;
    let stops = 0;
    const create = async () => ({
      ctx: { paths: { root: "x" } },
      start: async () => ({ port: 1 }),
      stop: () => { stops++; return new Promise(resolve => { finishStop = resolve; }); }
    });
    const h = harness(["--exit-with-parent"], { create });
    await h.run();
    h.signals.get("SIGINT")();
    h.stdin.end();
    await tick(); await tick();
    assert.equal(stops, 1);
    assert.deepEqual(h.exits, []);
    finishStop();
    assert.equal(await h.exited, 0);
    // A second Ctrl+C is still "leave now", as without the flag.
    const again = harness(["--exit-with-parent"], { create });
    await again.run();
    again.signals.get("SIGINT")();
    again.signals.get("SIGINT")();
    assert.deepEqual(again.exits, [1]);
    finishStop();
  });

  test("a shutdown that hangs after the parent has gone still ends the process, with code 1", async () => {
    const create = async () => ({
      ctx: { paths: { root: "x" } },
      start: async () => ({ port: 1 }),
      stop: () => new Promise(() => {})
    });
    const h = harness(["--exit-with-parent"], { create, parentGoneLimitMs: 50 });
    await h.run();
    h.stdin.end();
    assert.equal(await h.exited, 1);
    assert.match(h.err.join("\n"), /did not finish closing/);
  });

  test("a start that fails leaves stdin alone", async () => {
    const { create } = fakeApp({ startError: new Error("Port 1 is already in use.") });
    const h = harness(["--exit-with-parent"], { create });
    assert.equal(await h.run(), 1);
    assert.equal(h.pipeAsked, 0);
  });
});

describe("the program itself", () => {
  const node = args => new Promise(resolve => {
    execFile(process.execPath, [INDEX, ...args], { env: { ...process.env, JOB_HOUND_PORT: "", JOB_HOUND_DATA_DIR: "", JOB_HOUND_WEB_ROOT: "" }, timeout: 20000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });

  test("--help prints the usage and exits 0", async () => {
    const res = await node(["--help"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /^Usage: job-hound/);
    assert.equal(res.stderr, "");
  });

  test("a bad flag prints one sentence and exits 1", async () => {
    const res = await node(["--port", "not-a-port"]);
    assert.equal(res.code, 1);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr.trim(), "\"not-a-port\" is not a port number. Use a whole number between 1 and 65535.");
  });

  test("it starts with a node shebang so it can be installed as a command", () => {
    assert.match(fs.readFileSync(INDEX, "utf8"), /^#!\/usr\/bin\/env node\r?\n/);
  });
});
