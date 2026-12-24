#!/usr/bin/env node
// npm run open: open the Job Hound that runs on a data folder in this
// computer's browser, let in.
//
//   npm run open [-- --data-dir <folder>] [-- --print] [-- --file]
//
// Job Hound answers a browser on this computer only once Job Hound itself let
// it in. This reads the running server's run.json (which only the account
// that runs it can read), checks that the server on that port really uses
// this data folder, makes a ticket that works once, for a minute, and opens
// http://127.0.0.1:<port>/open/<ticket> in the default browser. The server
// gives that browser its pass there (http/routes/open.mjs).
//
// The link must reach the browser without passing through a place another
// account can read. On Windows it goes straight to the default browser, as
// the start command does: another standard account cannot read this account's
// command lines. On macOS and Linux every account can read every command line
// (ps), so the link is written to a private file in the data folder and the
// browser is given the file; on Linux, where a browser installed as a Snap or
// a Flatpak may not be able to read that folder, it is printed to paste
// instead unless --file asks for the file.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolvePaths } from "./core/paths.mjs";
import { openTicketFor, provesItself, readRunFile } from "./core/runfile.mjs";

// A minute to find the browser; the server refuses it once used.
const TICKET_LIFE_MS = 60_000;
// Link files older than this are removed on each run: their ticket is dead.
const OLD_FILE_MS = 2 * 60_000;
// The only kind of address ever handed to another program.
const LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/open\/[0-9a-f.]+$/;

const USAGE = `Usage: npm run open [-- options]

Opens Job Hound, already running on this computer, in your browser. The link it
uses works once, and only for a minute.

  --data-dir <folder>   the data folder of the Job Hound to open (default: your user data folder,
                        or JOB_HOUND_DATA_DIR), as given to npm start
  --print               print the link instead of opening a browser; paste it into the browser within a minute
  --file                on Linux: open the browser through a private file in the data folder instead of
                        printing the link to paste (macOS always does this)
  --help                show this text`;

const text = v => (typeof v === "string" ? v.trim() : "");

/** Flags and environment → { help } or { dataDir, print, file }. Throws a sentence for what cannot be used. */
export function parseOpenArgs(argv = [], env = {}) {
  let dataDir, print = false, file = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "--help" || arg === "-h") return { help: true };
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (name === "--print" || name === "--file") {
      if (eq > 0) throw new Error(`${name} takes no value: write it on its own. Run npm run open -- --help to see the options.`);
      if (name === "--print") print = true; else file = true;
      continue;
    }
    if (name !== "--data-dir") throw new Error(`"${arg}" is not an option npm run open knows. Run npm run open -- --help to see the options.`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || !text(String(value)) || (eq < 0 && String(value).startsWith("--"))) {
      throw new Error("--data-dir needs a folder after it. Run npm run open -- --help to see the options.");
    }
    dataDir = text(String(value));
  }
  return { dataDir: dataDir || text(env.JOB_HOUND_DATA_DIR) || undefined, print, file };
}

/**
 * The program and arguments that open `target` in the default browser: the
 * link itself on Windows, the link file elsewhere. On Windows only a link to
 * /open on 127.0.0.1 is accepted: it holds nothing the command line could
 * read as anything but an address.
 */
export function browserCommand(platform, target, env = {}) {
  if (platform === "win32") {
    if (!LINK.test(String(target))) throw new Error("That is not a link to open Job Hound.");
    // `start "" <address>` opens it with the program Windows has for it.
    return { command: text(env.ComSpec) || "cmd.exe", args: ["/d", "/c", "start", '""', target], verbatim: true };
  }
  return { command: platform === "darwin" ? "open" : "xdg-open", args: [target], verbatim: false };
}

// Start a program without waiting for it, and without a window of its own.
function launchDetached(command, args, { verbatim = false } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: verbatim });
    } catch (e) { reject(e); return; }
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// The page in the link file: it moves on to the link at once, and offers it
// as a link for a browser that runs no scripts.
function linkFile(link) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Opening Job Hound</title>
</head>
<body>
<p><a href="${link}">Continue</a></p>
<script>location.replace("${link}");</script>
</body>
</html>
`;
}

// Link files of earlier runs whose tickets are dead by now.
function removeOldLinkFiles(folder, now) {
  let names = [];
  try { names = fs.readdirSync(folder); } catch { return; }
  for (const name of names) {
    if (!/^open-[0-9a-f]{32}\.html$/.test(name)) continue;
    const file = path.join(folder, name);
    try { if (now - fs.statSync(file).mtimeMs > OLD_FILE_MS) fs.rmSync(file, { force: true }); }
    catch { /* gone already, or not ours to remove */ }
  }
}

/**
 * Everything it touches is passed in, so a test can run it without a real
 * browser, run file or server. → the exit code.
 */
export async function openBrowser({
  argv = process.argv.slice(2), env = process.env, platform = process.platform,
  out = line => console.log(line), err = line => console.error(line),
  readRun = readRunFile, proves = provesItself, clock = Date.now,
  launch = (command, args) => launchDetached(command, args, { verbatim: platform === "win32" })
} = {}) {
  let options;
  try { options = parseOpenArgs(argv, env); }
  catch (e) { err(e.message); return 1; }
  if (options.help) { out(USAGE); return 0; }

  let root;
  try { root = resolvePaths(options.dataDir, { env }).root; }
  catch (e) { err(e?.message || String(e)); return 1; }

  const run = readRun(root);
  if (!run) {
    err(`Job Hound is not running on this data folder (${root}). Start it with npm start or the Job Hound app.`);
    return 1;
  }
  // The port in run.json could, by now, be another program's (another
  // account's): the ticket goes only to a server that proves it holds this
  // folder's secret.
  if (!(await proves(run.port, run.secret))) {
    err(`run.json names port ${run.port}, but the Job Hound there did not prove it uses this data folder. Start Job Hound again.`);
    return 1;
  }

  const nonce = randomBytes(16).toString("hex");
  const ticket = openTicketFor(run.secret, clock() + TICKET_LIFE_MS, nonce);
  if (!ticket) { err("Job Hound could not make a link to open it. Start Job Hound again."); return 1; }
  const link = `http://127.0.0.1:${run.port}/open/${ticket}`;

  const tmp = path.join(root, "tmp");
  removeOldLinkFiles(tmp, Date.now());

  if (options.print) { out(link); return 0; }
  if (platform === "linux" && !options.file) {
    out("Paste this link into your browser's address bar within a minute (it works once):");
    out(link);
    return 0;
  }

  let target = link;
  if (platform !== "win32") {
    // Private, and made new: a file another account placed there is never written through.
    target = path.join(tmp, `open-${nonce}.html`);
    try {
      fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, linkFile(link), { mode: 0o600, flag: "wx" });
    } catch (e) {
      err(`Job Hound could not write the link file in its data folder (${e?.code || e?.message || e}). Run npm run open -- --print and paste the link into your browser within a minute.`);
      return 1;
    }
  }

  try {
    const { command, args } = browserCommand(platform, target, env);
    await launch(command, args);
  } catch (e) {
    const code = typeof e?.code === "string" ? e.code : e?.message || "unknown problem";
    err(`Job Hound could not open your browser (${code}). Run npm run open -- --print and paste the link into your browser within a minute.`);
    return 1;
  }
  out("Opened Job Hound in your browser.");
  return 0;
}

// Run only when this file is the program that was started, not when a test imports it.
function startedDirectly() {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (startedDirectly()) {
  process.exitCode = await openBrowser();
}
