#!/usr/bin/env node
// Job Hound's local server, started from the command line:
//
//   job-hound [--port 8787] [--data-dir <folder>] [--web-root <folder>] [--exit-with-parent]
//
// Each flag has an environment variable behind it (JOB_HOUND_PORT,
// JOB_HOUND_DATA_DIR, JOB_HOUND_WEB_ROOT, JOB_HOUND_EXIT_WITH_PARENT); a flag
// wins over the variable. With neither, the app beside the server (apps/web)
// is served.
// JOB_HOUND_WAIT_HOURS (no flag) is how long an application waits for an
// answer from the user before the agent carries on without it (default 3).
// Everything else — which AI providers to use, phone access, the search
// schedule — is a setting inside the app, not a start-up option.
//
// --exit-with-parent (or JOB_HOUND_EXIT_WITH_PARENT=1) is for a program that
// starts the server as its child, as the desktop app does: it holds the
// server's stdin open as a pipe and never writes to it. When that pipe ends,
// closes or fails — the parent quit, or died — the server runs the same
// shutdown as Ctrl+C. It is the one way to notice a vanished parent that
// works on every system. Without it stdin is never looked at, so `npm start`
// in a terminal, or a start with stdin closed or not connected, keeps running.
// With it, tasks' progress lines are not printed (they are kept with each
// task): the parent's copy of the output is for diagnostics.
//
// One server per data folder. Before it opens anything, the server takes a
// hold on its data folder (<data folder>/run.lock, kept while it runs). Once
// it listens, it writes <data folder>/run.json (its port, its process id and
// a new secret it proves itself with: core/runfile.mjs) and removes both on a
// clean stop. A server that finds another one on its data folder (the hold is
// taken, or the port named in run.json proves itself with the file's secret)
// does not start: it prints one line, naming that port once it has proved
// itself, and exits with code 20 (EXIT_ALREADY_RUNNING), touching nothing.
// The desktop app reads run.json to tell its own server from another
// account's (or another data folder's) on the same port, and attaches to the
// running one when its own server exits with 20.
//
// Opening it. Job Hound answers a browser on this computer only once Job Hound
// itself let it in (core/local-key.mjs, http/routes/open.mjs): `npm run open`
// does that, from any terminal. The line printed at start says so. Only on
// Windows, and only when the output is a terminal, a ten-minute link that
// lets a browser in once is printed too: there no other account can read a
// terminal's text, while a log file or a pipe could be read later, and on
// macOS and Linux a link clicked in a terminal reaches the browser through a
// command line every account can see.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createApp, portFrom } from "./app.mjs";
import { checkOwner, resolvePaths } from "./core/paths.mjs";
import { createRunFile } from "./core/runfile.mjs";

/** The exit code of a server that did not start because another one already runs on its data folder. */
export const EXIT_ALREADY_RUNNING = 20;

// How long the link printed at start works: long enough to find the browser.
const START_LINK_LIFE_MS = 10 * 60 * 1000;

const USAGE = `Usage: job-hound [options]

  --port <number>       the port to listen on (default 8787, or JOB_HOUND_PORT)
  --data-dir <folder>   where Job Hound keeps its data (default: your user data folder, or JOB_HOUND_DATA_DIR)
  --web-root <folder>   the folder the app is served from (default: the app that comes with Job Hound, or JOB_HOUND_WEB_ROOT)
  --exit-with-parent    stop when stdin ends: for a program that starts Job Hound and holds its stdin open (or JOB_HOUND_EXIT_WITH_PARENT=1)
  --help                show this text

JOB_HOUND_WAIT_HOURS sets how long an application waits for your answer before going on without it (default 3).

While it runs, Job Hound keeps run.json in its data folder (which port it uses, and a secret
that lets the desktop app check that the server on that port is this one) and holds run.lock
there, so that a second Job Hound on the same data folder does not start.

local-key.json, also in the data folder, is the key that lets your browsers and programs on this
computer in, and keeps other accounts on it out. Job Hound makes it on its first start. Anyone who
can read it can use this Job Hound, so keep it private. To open Job Hound in a browser, run
npm run open (with the same --data-dir, if you gave one).

Exit codes:
  0    stopped cleanly
  1    could not start (the message says why), or did not stop cleanly
  ${EXIT_ALREADY_RUNNING}   did not start: Job Hound is already running on this data folder (the message names its
       port once that server has answered)`;

const FLAGS = { "--port": "port", "--data-dir": "dataDir", "--web-root": "webRoot" };
// Flags that are on by being there, with no value after them.
const SWITCHES = { "--exit-with-parent": "exitWithParent" };

const text = v => (typeof v === "string" ? v.trim() : "");
// An environment variable that turns something on: only a clear yes does.
const yes = v => /^(1|true|yes|on)$/i.test(text(v));

// How long the shutdown may take once the parent has gone. Nobody is left to
// end a server that hangs while closing (on macOS and Linux nothing else
// will), so after this it leaves anyway, with exit code 1.
const PARENT_GONE_LIMIT_MS = 15000;

/**
 * Flags and environment → { help } or { port, dataDir, webRoot } plus
 * `exitWithParent: true` when that was asked for (the key is absent
 * otherwise). Throws an Error whose message is a sentence when something given
 * cannot be used.
 */
export function parseArgs(argv = [], env = {}) {
  const given = {};
  const on = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "--help" || arg === "-h") return { help: true };
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (Object.hasOwn(SWITCHES, name)) {
      if (eq > 0) throw new Error(`${name} takes no value: write it on its own. Run Job Hound with --help to see the options.`);
      on[SWITCHES[name]] = true;
      continue;
    }
    if (!Object.hasOwn(FLAGS, name)) throw new Error(`"${arg}" is not an option Job Hound knows. Run it with --help to see the options.`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || !text(String(value)) || (eq < 0 && String(value).startsWith("--"))) {
      throw new Error(`${name} needs a value after it. Run Job Hound with --help to see the options.`);
    }
    given[FLAGS[name]] = text(String(value));
  }
  const options = {
    port: portFrom(given.port ?? text(env.JOB_HOUND_PORT)),
    dataDir: given.dataDir || text(env.JOB_HOUND_DATA_DIR) || undefined,
    webRoot: given.webRoot || text(env.JOB_HOUND_WEB_ROOT) || undefined
  };
  if (on.exitWithParent || yes(env.JOB_HOUND_EXIT_WITH_PARENT)) options.exitWithParent = true;
  return options;
}

/**
 * Start the server and keep it running until it is told to stop.
 * Everything it touches is passed in, so a test can run it without a real
 * process, port, signal, stdin or data folder (`runFile` is
 * core/runfile.mjs createRunFile). `parentPipe` is called only with
 * --exit-with-parent, and only once the server is running.
 * → the exit code when it could not start; otherwise undefined (it keeps running).
 */
export async function run({
  argv = process.argv.slice(2), env = process.env, create = createApp, runFile = createRunFile, owner = checkOwner,
  out = line => console.log(line), err = line => console.error(line),
  onSignal = (name, fn) => process.on(name, fn), exit = code => process.exit(code),
  parentPipe = () => process.stdin, parentGoneLimitMs = PARENT_GONE_LIMIT_MS,
  platform = process.platform, tty = process.stdout.isTTY === true
} = {}) {
  let options;
  try { options = parseArgs(argv, env); }
  catch (e) { err(e.message); return 1; }
  if (options.help) { out(USAGE); return 0; }
  const { exitWithParent = false, ...appOptions } = options;

  // The data folder createApp will use (the same rule, the same inputs), held
  // for this server (run.lock) and checked for another server (run.json)
  // before anything is opened, so a refused start touches nothing there.
  // A data folder another account owns is refused before anything is
  // written there, the hold included.
  let claim, root;
  try {
    root = resolvePaths(appOptions.dataDir, { env }).root;
    owner(root);
    claim = runFile(root);
  } catch (e) { err(e?.message || String(e)); return 1; }
  // npm run open finds Job Hound by its data folder. Given one (a flag, or
  // the environment of this terminal only), it needs the same one, or in
  // another terminal it looks in the usual folder.
  const openCommand = folder => (appOptions.dataDir ? `npm run open -- --data-dir "${folder}"` : "npm run open");
  let other = null;
  try { other = await claim.claim(); }
  catch { other = null; }
  if (other) {
    err(other.proved
      ? `Job Hound is already running on this data folder, at http://127.0.0.1:${other.port}. Run ${openCommand(root)} to open it, or stop it before starting another.`
      : "Job Hound is already starting or running on this data folder, but it has not answered yet. Wait for it, or stop it before starting another.");
    return EXIT_ALREADY_RUNNING;
  }

  let app;
  try {
    // A parent that keeps the output (the desktop app's server.log) gets
    // diagnostics only: a task's progress lines (roles, companies, what the
    // agent types into a form) stay with the task.
    // The run file's proof, ticket mac and run id: the server checks tickets
    // and program headers with them. Never auth or a key: createApp builds
    // those itself, from the data folder.
    app = await create({
      ...appOptions, env, log: out, taskLines: !exitWithParent,
      proof: claim.prove, openMac: claim.openMac, runId: typeof claim.runId === "function" ? claim.runId() : undefined
    });
    const { port } = await app.start();
    // Listening: now the server can prove which data folder it uses.
    try { await claim.write(port); }
    catch (e) {
      // npm run open, the desktop app and every program header are made from
      // that file: without it nothing new can be let in.
      err(`Job Hound could not write run.json in its data folder (${e?.code || e?.message || e}). Without it, npm run open and the desktop app cannot let a browser or program in: stop Job Hound, make the data folder writable, and start it again.`);
    }
    out(`Job Hound is running at http://127.0.0.1:${port} — data folder: ${app.ctx.paths.root}`);
    if (!exitWithParent) {
      out(`Open it in a browser: ${openCommand(app.ctx.paths.root)}`);
      if (platform === "win32" && tty === true && typeof claim.openTicket === "function") {
        const ticket = claim.openTicket(START_LINK_LIFE_MS);
        if (ticket) out(`Or open this link in a browser on this computer (it works once, for 10 minutes): http://127.0.0.1:${port}/open/${ticket}`);
      }
    }
  } catch (e) {
    // The message is already a sentence (a port in use, a data folder from a
    // newer version); the stack would only bury it.
    err(e?.message || String(e));
    try { await app?.stop(); } catch { /* it never fully started */ }
    try { claim.remove(); } catch { /* lets go when the process ends all the same */ }
    return 1;
  }

  // Every way out removes run.json first (only while it is still this
  // server's): after a clean stop, and when it leaves early.
  const leave = code => {
    try { claim.remove(); } catch { /* leaving all the same */ }
    exit(code);
  };

  // What started the shutdown under way: null while running, else "signal"
  // or "parent". It runs once, whatever arrives while it is under way.
  let closing = null;
  const shutdown = async (by = "signal") => {
    if (closing) {
      // A second Ctrl+C while the first is still closing: leave now. Anything
      // else (the parent's pipe reporting its end once more, or a signal while
      // the parent's shutdown is saving) lets the shutdown under way finish.
      if (by === "signal" && closing === "signal") leave(1);
      return;
    }
    closing = by;
    if (by === "parent") out("The program that started Job Hound has closed its end of the pipe, so Job Hound is stopping too.");
    out("Job Hound is closing…");
    if (by === "parent") {
      // Unref'd: it never keeps the process alive by itself.
      setTimeout(() => {
        err(`Job Hound did not finish closing within ${Math.round(parentGoneLimitMs / 1000)} s after the program that started it went away, so it is leaving now.`);
        leave(1);
      }, parentGoneLimitMs).unref?.();
    }
    let code = 0;
    try { await app.stop(); }
    catch (e) { err(e?.message || String(e)); code = 1; }
    // The listener is closed: until now a desktop app looking at the port
    // could still tell that this was its own server closing.
    leave(code);
  };
  const bySignal = () => shutdown("signal");
  onSignal("SIGINT", bySignal);
  onSignal("SIGTERM", bySignal);
  // Closing the terminal window: on Windows Node reports it as SIGHUP and the
  // process is ended about ten seconds later, enough to save and close cleanly.
  onSignal("SIGHUP", bySignal);

  if (exitWithParent) {
    const pipe = parentPipe();
    const parentGone = () => shutdown("parent");
    // A pipe reports its end more than once ("end" then "close", or "error"
    // then "close"); shutdown() runs once all the same.
    pipe.on("end", parentGone);
    pipe.on("close", parentGone);
    pipe.on("error", parentGone);
    // Read and drop whatever arrives: "end" comes only to a stream that is read.
    pipe.on("data", () => {});
  }
  return undefined;
}

// Run only when this file is the program that was started, not when a test
// imports it. Both sides go through realpath because an installed command is
// a link to this file.
function startedDirectly() {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (startedDirectly()) {
  const code = await run();
  // A failed start must not leave the process hanging on a half-open handle.
  if (code !== undefined) process.exit(code);
}
