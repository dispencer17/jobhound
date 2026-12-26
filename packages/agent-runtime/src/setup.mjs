// Installing, updating and signing in to a provider's program for the user, so
// that nobody has to open a terminal: the maker's own installer script run by
// Windows PowerShell, or the program's own update / sign-in command, without a
// window, with the output read here. AgentRuntime.startSetup() decides whether
// one may run now and what; this file only runs it.
//
// What a program prints during a sign-in can hold the sign-in address and the
// code the user pasted. Nothing here logs, and what is handed back (`detail`)
// has both taken out.
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { trustSystemCertificates } from "./certificates.mjs";
import { cleanEnv, killProcessTree, killProgram, spawnCli, windowsSystemProgram } from "./binary.mjs";

/** What AgentRuntime.startSetup() can do for a provider. */
export const SETUP_ACTIONS = Object.freeze(["install", "update", "signin"]);

/**
 * How a setup job can end (`reason` of its result).
 *   ""          — it worked: the program ended with exit code 0. Whether the
 *                 provider is now there, or signed in, is for a new look to say.
 *   "offline"   — the installer's address could not be reached.
 *   "certificate" — it could, but the certificate it showed is not trusted: the
 *                 computer or its network inspects https with one of its own
 *                 that the computer was not told to trust, or its clock is wrong.
 *   "download"  — it answered, but not with a script that can be run: an error,
 *                 a web page, nothing, too much, or from an address not https.
 *   "blocked"   — Windows refused to run it (a policy, or its virus protection).
 *   "failed"    — it ran and ended with an error.
 *   "timeout"   — it took too long and was stopped.
 *   "cancelled" — the caller stopped it.
 *   "start"     — it could not be started at all.
 */
export const SETUP_REASONS = Object.freeze(["", "offline", "certificate", "download", "blocked", "failed", "timeout", "cancelled", "start"]);

const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 10;
const MAX_DETAIL = 2000;
// How much of what a program prints is kept while it runs, in characters.
const MAX_KEPT_OUTPUT = 64 * 1024;
// An address at the very end of the output may still be on its way: it counts
// as whole once the program has printed nothing more for this long.
const QUIET_MS = 300;
// After the program has ended, how long its last output is waited for. Something
// it left running (a browser) can hold the output open for hours.
const EXIT_DRAIN_MS = 250;

// Why a step could not be done: `reason` is one of SETUP_REASONS, the message
// a short line for "Details".
class SetupProblem extends Error {
  constructor(reason, message = "") {
    super(message);
    this.name = "SetupProblem";
    this.reason = reason;
  }
}

// ─── The words a program printed ─────────────────────────────────────────────

// Everything a pasted code might show up as: as pasted, the parts of it
// ("code#state", or a whole callback address), and as an address spells it.
function spellingsOf(codes) {
  const all = new Set();
  for (const code of codes) {
    all.add(code);
    for (const part of code.split(/[\s#?&=]+/)) if (part.length >= 6) all.add(part);
  }
  for (const text of [...all]) {
    try { all.add(encodeURIComponent(text)); } catch { /* half a character: has no such spelling */ }
    try { all.add(decodeURIComponent(text)); } catch { /* not an encoded text */ }
  }
  // Longest first, so that taking out a part never leaves the rest of the whole.
  return [...all].filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * What a program printed, fit to show to a person: no colour codes or control
 * characters, a line that was rewritten in place (a progress bar) as it was
 * last, web addresses without anything that can carry a secret (only the host
 * and path are kept), no pasted code, and only the last `max` characters.
 *
 * @param {string} text
 * @param {{ codes?: string[], max?: number }} [opts] codes: what the user pasted
 * @returns {string}
 */
export function tidyOutput(text, { codes = [], max = MAX_DETAIL } = {}) {
  let out = stripVTControlCharacters(String(text ?? ""))
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map(line => (line.split("\r").filter(s => s.trim()).at(-1) ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  // Up to the next space, not to the next odd character: what follows the "?"
  // must go whole, whatever is in it.
  out = out.replace(/\b[a-z][a-z0-9+.-]{0,30}:\/\/\S+/gi, address =>
    address.replace(/[?#].*$/, "").replace(/^([^:]+:\/\/)[^/]*@/, "$1"));
  for (const secret of spellingsOf(codes)) out = out.split(secret).join("[code]");
  out = out.trim();
  // The cut may fall inside a character that takes two places.
  return out.length > max ? out.slice(-max).replace(/^[\udc00-\udfff]/, "").trimStart() : out;
}

// Without any spaces, because Windows PowerShell breaks its messages at a
// fixed width, in the middle of a word if need be.
const REFUSED = new RegExp([
  "runningscriptsisdisabled", "PSSecurityException", "blockedbygrouppolicy",
  "blockedbyyour(?:system)?administrator", "virusorpotentiallyunwantedsoftware",
  "ScriptContainedMaliciousContent", "containsmaliciouscontent", "blockedbyyourantivirus",
  "ApplicationControlpolicyhasblocked"
].join("|"), "i");

/**
 * Does this output say that Windows refused to run something: scripts are
 * switched off, a policy, or its virus protection? Knows the English messages;
 * in another language only the parts that are not translated.
 * @param {string} text
 * @returns {boolean}
 */
export function refusedByWindows(text) {
  const said = String(text ?? "");
  // "UnauthorizedAccess" only as a word of its own, PowerShell's id for a script
  // it may not run. Longer names that contain it are a file or folder the
  // script could not write to.
  return /\bUnauthorizedAccess\b/.test(said) || REFUSED.test(said.replace(/\s+/g, ""));
}

// The end of what a program printed. Whole words only at the start of it: half
// an address there would no longer be recognised as one.
function createTail() {
  let text = "";
  return {
    add(more) {
      text += more;
      if (text.length > 2 * MAX_KEPT_OUTPUT) text = text.slice(-MAX_KEPT_OUTPUT).replace(/^\S*/, "");
    },
    get text() { return text; }
  };
}

const HTTPS_ADDRESS = /https:\/\/[^\s"'<>`\u0000-\u001f\u007f-\u009f]+/;

// Finds the first https address in one stream of output, which can arrive in
// pieces of any size, and reports it once it is whole.
function watchForAddress(report) {
  let text = "";
  let timer = null;
  let over = false;
  const stop = () => { over = true; text = ""; clearTimeout(timer); };
  const look = (quiet) => {
    const plain = stripVTControlCharacters(text);
    const found = HTTPS_ADDRESS.exec(plain);
    if (!found) {
      // An address has no space in it, so only the last word can still become one.
      let start = text.length;
      while (start > 0 && !/\s/.test(text[start - 1])) start--;
      text = text.length - start > MAX_KEPT_OUTPUT ? "" : text.slice(start);
      return;
    }
    const end = found.index + found[0].length;
    if (end === plain.length && !quiet) {
      timer = setTimeout(() => look(true), QUIET_MS);
      return;
    }
    const address = found[0].replace(/[.,;:!?)\]}]+$/, ""); // the sentence around it
    if (URL.canParse(address)) {
      stop();
      report(address);
    } else {
      text = plain.slice(end);
      look(quiet);
    }
  };
  return {
    add(more) {
      if (over) return;
      clearTimeout(timer);
      text += more;
      look(false);
    },
    stop
  };
}

// ─── The download ────────────────────────────────────────────────────────────

// Settle with `promise`, or reject as soon as `signal` fires: a fetch that does
// not listen to its signal must not hold up a cancel.
function orAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Node's names for a certificate it will not take: SELF_SIGNED_CERT_IN_CHAIN,
// UNABLE_TO_VERIFY_LEAF_SIGNATURE, ERR_TLS_CERT_ALTNAME_INVALID, ...
const CERTIFICATE_CODE = /CERT|LEAF_SIGNATURE|^INVALID_(?:CA|PURPOSE)$|^PATH_LENGTH_EXCEEDED$|^HOSTNAME_MISMATCH$/;

const isHttps = (address) => { try { return new URL(address).protocol === "https:"; } catch { return false; } };

/**
 * Get an installer script. Refuses whatever cannot be one, so that a hotel's
 * sign-in page, an error page or half an answer is never run: only a success
 * answer, over https at every step of the way, that is not a web page, not
 * empty and at most 1 MB.
 *
 * @param {string} url
 * @param {{ fetch?: typeof globalThis.fetch, signal?: AbortSignal, timeoutMs?: number }} [opts]
 *   fetch: for tests; without it Node's own, which from then on trusts the
 *   certificates the computer trusts too (trustSystemCertificates()).
 *   timeoutMs: for the whole download (default 60 s)
 * @returns {Promise<Buffer>} the script, exactly as it was sent
 * @throws an Error with `reason` "offline", "certificate" or "download" and a
 *   message that names the host only; or `signal`'s own reason when that fired
 */
export async function downloadInstaller(url, { fetch, signal, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const host = URL.canParse(url) ? new URL(url).host : "The address";
  const unusable = (what) => new SetupProblem("download", `${host} ${what}`);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new SetupProblem("offline", `${host} did not answer in time.`)), timeoutMs);
  const stop = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
  let reader = null;
  if (!fetch) {
    trustSystemCertificates();
    fetch = globalThis.fetch;
  }
  try {
    let address = url;
    let res;
    for (let hop = 0; ; hop++) {
      if (!isHttps(address)) throw unusable("sent the download to an address that is not https.");
      if (hop > MAX_REDIRECTS) throw unusable("sent the download on too many times.");
      stop.throwIfAborted();
      const at = address;
      // Followed by hand: fetch's own redirects would pass through an http
      // address unseen, and whoever answers there chooses where it goes next.
      res = await orAborted((async () => fetch(at, { redirect: "manual", signal: stop }))(), stop);
      const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : "";
      if (!next) break;
      res.body?.cancel().catch(() => { /* nobody reads it */ });
      address = URL.canParse(next, address) ? new URL(next, address).href : "";
    }
    if (res.url && !isHttps(res.url)) throw unusable("sent the download to an address that is not https.");
    if (res.status < 200 || res.status > 299) throw unusable(`answered with an error (${res.status}).`);
    if (/html/i.test(res.headers.get("content-type") || "")) throw unusable("sent a web page instead of the installer.");

    const chunks = [];
    let size = 0;
    reader = res.body?.getReader() ?? null;
    while (reader) {
      const { done, value } = await orAborted(reader.read(), stop);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SCRIPT_BYTES) throw unusable("sent more than 1 MB, which is no installer script.");
      chunks.push(value);
    }
    const script = Buffer.concat(chunks);
    const text = script.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (!text) throw unusable("sent an empty answer.");
    // "<#" opens a comment in PowerShell and is nothing in a web page.
    if (/^<(?!#)/.test(text)) throw unusable("sent a web page instead of the installer.");
    return script;
  } catch (err) {
    if (err instanceof SetupProblem || signal?.aborted) throw err;
    if (CERTIFICATE_CODE.test(err?.cause?.code)) {
      throw new SetupProblem("certificate", `${host} showed a certificate that is not trusted on this computer (${err.cause.code}).`);
    }
    throw new SetupProblem("offline", `${host} could not be reached (${err?.cause?.code || err?.cause?.message || err?.message || err}).`);
  } finally {
    clearTimeout(timer);
    reader?.cancel().catch(() => { /* already over */ });
  }
}

// ─── The environment ─────────────────────────────────────────────────────────

let knownArchitecture = "";

/**
 * The computer's own processor architecture as Windows names it ("AMD64",
 * "ARM64"), or "" when it cannot be read or this is not Windows.
 *
 * Read from the registry, because this process's PROCESSOR_ARCHITECTURE
 * describes the process: an x64 Node on an ARM computer is told "AMD64".
 * @returns {Promise<string>}
 */
export async function nativeArchitecture() {
  if (knownArchitecture || process.platform !== "win32") return knownArchitecture;
  const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
  const out = await new Promise(resolve => {
    execFile(windowsSystemProgram("reg.exe"), ["query", key, "/v", "PROCESSOR_ARCHITECTURE"],
      { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(err ? "" : String(stdout)));
  });
  knownArchitecture = /\bPROCESSOR_ARCHITECTURE\s+REG_\w+\s+(\w+)/i.exec(out)?.[1] || "";
  return knownArchitecture;
}

/**
 * The kind of program Windows has to be told to run its PowerShell as, or ""
 * when it runs as the computer's own by itself.
 *
 * On an ARM computer Windows' own programs can run both ways, and one that an
 * x64 program starts runs as x64 too. An installer script in there takes the
 * computer for an x64 one and fetches the wrong program. No variable helps:
 * Windows sets PROCESSOR_ARCHITECTURE anew for such a process, and .NET, which
 * some scripts ask instead, says the same.
 *
 * @param {string} native   nativeArchitecture()
 * @param {string} [running]  what this Node was built for
 * @returns {string} as "start /machine" takes it
 */
export function machineToStart(native, running = process.arch) {
  return native === "ARM64" && running === "x64" ? "arm64" : "";
}

/**
 * The environment an installer script gets: this process's, without the
 * provider's API keys and without a PSModulePath, which, handed down from
 * PowerShell 7, makes Windows PowerShell 5.1 load modules it cannot use
 * (Get-FileHash is then missing).
 *
 * @param {{ env?: Record<string, string>, apiKeyVars?: string[] }} [opts]
 *   env: what the installer itself asks for.
 * @returns {Record<string, string | undefined>}
 */
export function installerEnvironment({ env = {}, apiKeyVars = [] } = {}) {
  return cleanEnv([...apiKeyVars, "PSModulePath", "PROCESSOR_ARCHITEW6432"], env);
}

// ─── One job ─────────────────────────────────────────────────────────────────

/**
 * Run `steps` as one job that can be cancelled, is stopped when it takes too
 * long, and always ends in a result.
 *
 * steps({ signal, run }) throws a SetupProblem or returns. `signal` fires on a
 * cancel or time-out. `run(binary, args, env)` starts a program and resolves
 * when it has ended well. signIn: its input stays open, and the address it
 * prints goes to onUrl.
 */
function startJob(steps, { signal, timeoutMs, signIn = false, takesCode = false, onUrl }) {
  const stopping = new AbortController();
  const output = createTail();
  const codes = [];
  let stopped = "";     // "cancelled" or "timeout", from the moment it was asked for
  let child = null;     // the program, while it runs

  const stop = (reason) => {
    if (stopped) return;
    stopped = reason;
    stopping.abort(new SetupProblem(reason));
  };
  const onAbort = () => stop("cancelled");
  const limit = setTimeout(() => stop("timeout"), timeoutMs);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  const run = async (binary, args, env) => {
    stopping.signal.throwIfAborted();
    let proc;
    try {
      // In the user's own folder, as from a terminal: not in this process's
      // folder, which an update of the host may want to replace, nor in the
      // installer's, which could then not be removed while anything still runs.
      proc = spawnCli(binary, args, { cwd: homedir(), env, stdio: [signIn ? "pipe" : "ignore", "pipe", "pipe"] });
    } catch (err) {
      throw new SetupProblem("start", err.message);
    }

    let shown = false;
    const watchers = [];
    const report = (address) => {
      if (shown || stopped) return;
      shown = true;
      for (const w of watchers) w.stop();
      try { onUrl(address); } catch { /* the host's own trouble */ }
    };
    for (const stream of [proc.stdout, proc.stderr]) {
      if (!stream) continue; // it could not be started: "error" follows
      // Decodes across pieces, and turns bytes that are no UTF-8 (an installer
      // that prints in the console's old code page) into a replacement mark.
      stream.setEncoding("utf8");
      const watcher = signIn && onUrl ? watchForAddress(report) : null;
      if (watcher) watchers.push(watcher);
      stream.on("data", text => { output.add(text); watcher?.add(text); });
      stream.on("error", () => { /* its end is reported by "exit" */ });
    }
    // Without a listener a write to a program that has just ended would be an
    // uncaught error in the host.
    proc.stdin?.on("error", () => { /* the same */ });

    child = proc;
    let ended;
    let killed = null;
    let drain = null;
    // An installer or an update goes with everything it started. A sign-in
    // goes alone: the browser it opened holds all the user's tabs.
    const onStop = () => { killed = (signIn ? killProgram(proc, binary) : killProcessTree(proc)).then(() => ended({ code: null })); };
    try {
      const end = await new Promise(resolve => {
        ended = resolve;
        proc.on("error", error => { if (proc.pid === undefined) resolve({ error }); });
        proc.on("exit", code => {
          child = null;
          drain = setTimeout(() => resolve({ code }), EXIT_DRAIN_MS);
          proc.once("close", () => resolve({ code }));
        });
        stopping.signal.addEventListener("abort", onStop, { once: true });
      });
      if (stopped) {
        await killed; // a launcher's own programs, or all it started, have gone too
        throw new SetupProblem(stopped);
      }
      if (end.error) throw new SetupProblem("start", end.error.message);
      if (end.code !== 0) {
        throw new SetupProblem(
          refusedByWindows(stripVTControlCharacters(output.text)) ? "blocked" : "failed",
          output.text.trim() ? "" : `It ended with exit code ${end.code} and printed nothing.`
        );
      }
    } finally {
      child = null;
      clearTimeout(drain);
      stopping.signal.removeEventListener("abort", onStop);
      for (const w of watchers) w.stop();
      // Let go of pipes that something it left running may still hold.
      for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream?.destroy();
    }
  };

  const done = (async () => {
    let reason = "";
    let message = "";
    try {
      stopping.signal.throwIfAborted();
      await steps({ signal: stopping.signal, run });
    } catch (err) {
      reason = stopped || err?.reason || "failed";
      message = stopped ? "" : err?.message || "";
    }
    clearTimeout(limit);
    signal?.removeEventListener("abort", onAbort);
    return { ok: !reason, reason, detail: tidyOutput([output.text, message].filter(Boolean).join("\n"), { codes }) };
  })();

  return {
    takesCode,
    sendCode(text) {
      const code = typeof text === "string" ? text.trim() : "";
      if (!takesCode || !code || /[\u0000-\u001f\u007f]/.test(code)) return false;
      if (!child || stopped || !child.stdin?.writable) return false;
      codes.push(code);
      child.stdin.write(`${code}\n`);
      return true;
    },
    done
  };
}

/**
 * Download a provider's installer script and run it with Windows PowerShell,
 * without a window and without anything to type. Only for Windows.
 *
 * The script is saved to a file in a new folder and run from there: a hidden
 * `irm … | iex` is what malware looks like to an antivirus, and a file gives a
 * true exit code. The folder is removed when the job ends. One left by a
 * process that was killed half-way is the host's to clear (`scriptDir`).
 *
 * @param {{
 *   installer: { url: string, env?: Record<string, string> },
 *   apiKeyVars?: string[],
 *   scriptDir?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   fetch?: typeof globalThis.fetch,
 *   machine?: () => Promise<string>
 * }} opts
 *   installer: a driver's `installer.win32`. scriptDir: where the new folder is
 *   made (default the temp folder). Give one that only the user can write to:
 *   in a temp folder shared with other accounts, the script could be swapped
 *   between being written and being run. Made if it is not there.
 *   timeoutMs: for all of it (default 15 minutes). fetch, machine
 *   (see machineToStart): for tests.
 * @returns {{ takesCode: false, sendCode: () => boolean, done: Promise<{ ok: boolean, reason: string, detail: string }> }}
 *   see AgentRuntime.startSetup()
 */
export function runInstaller({
  installer, apiKeyVars = [], scriptDir = tmpdir(), signal, timeoutMs = INSTALL_TIMEOUT_MS, fetch,
  machine = async () => machineToStart(await nativeArchitecture())
}) {
  return startJob(async ({ signal: stop, run }) => {
    const script = await downloadInstaller(installer.url, { fetch, signal: stop });
    const env = installerEnvironment({ env: installer.env, apiKeyVars });
    const as = await machine();
    let folder = "";
    try {
      let file;
      let launcher;
      try {
        await mkdir(scriptDir, { recursive: true });
        folder = await mkdtemp(join(scriptDir, "jobhound-setup-"));
        file = join(folder, "install.ps1");
        await writeScript(file, script);
        if (as) {
          launcher = join(folder, "install.cmd");
          await writeFile(launcher, launcherFor(as), { flag: "wx" });
        }
      } catch (err) {
        throw new SetupProblem("start", `The installer could not be saved: ${err.message}`);
      }
      if (launcher) await run(launcher, [], env);
      else await run(windowsSystemProgram(...POWERSHELL), [...POWERSHELL_ARGS, file], env);
    } finally {
      // Windows can hold a file for a moment after the program that had it open
      // has gone (a virus scan). What still will not go is only a small file.
      if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }, { signal, timeoutMs });
}

const POWERSHELL = ["WindowsPowerShell", "v1.0", "powershell.exe"];
const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];

// Runs the install.ps1 beside it as the kind of program named, in the same
// hidden console, and ends with its exit code. Node cannot ask Windows for that
// itself. The file finds its own folder, so whatever is in the path (a user
// called "R&D", an accent) never has to be written into a command.
function launcherFor(machine) {
  const powershell = ["%SystemRoot%", "System32", ...POWERSHELL].join("\\");
  return [
    "@echo off",
    `start "" /b /wait /machine ${machine} "${powershell}" ${POWERSHELL_ARGS.join(" ")} "%~dp0install.ps1"`,
    "exit /b %errorlevel%",
    ""
  ].join("\r\n");
}

// Windows PowerShell 5.1 reads a file without a byte order mark in the
// computer's old code page, which garbles every letter beyond plain English.
async function writeScript(file, script) {
  const marked = (script[0] === 0xef && script[1] === 0xbb && script[2] === 0xbf) ||
    (script[0] === 0xff && script[1] === 0xfe) || (script[0] === 0xfe && script[1] === 0xff);
  const handle = await open(file, "wx");
  try {
    if (!marked) await handle.write(Buffer.from([0xef, 0xbb, 0xbf]));
    await handle.write(script);
  } finally {
    await handle.close();
  }
}

/**
 * Run a provider program's own command: its sign-in, which opens the browser by
 * itself, prints the address as well, and may wait for a code; or its update.
 * Without a window.
 *
 * @param {{ command: string, args: string[], env?: Record<string, string> }} command
 *   as in a catalog entry's loginCommand or updateCommand
 * @param {{
 *   apiKeyVars?: string[],
 *   env?: Record<string, string>,
 *   signIn?: boolean,
 *   takesCode?: boolean,
 *   onUrl?: (url: string) => void,
 *   signal?: AbortSignal,
 *   timeoutMs?: number
 * }} [opts]
 *   env: added to this process's; the command's own wins. apiKeyVars: removed,
 *   also from env. signIn: this is a sign-in, so its input is kept open.
 *   Only then: takesCode, whether the program reads a pasted code, and onUrl,
 *   given the first https address the program prints, once. timeoutMs: default
 *   10 minutes for a sign-in, else 15.
 * @returns {{ takesCode: boolean, sendCode: (text: string) => boolean, done: Promise<{ ok: boolean, reason: string, detail: string }> }}
 *   see AgentRuntime.startSetup()
 */
export function runCommand({ command, args = [], env: own = {} }, {
  apiKeyVars = [], env = {}, signIn = false, takesCode = false, onUrl, signal, timeoutMs = signIn ? SIGN_IN_TIMEOUT_MS : INSTALL_TIMEOUT_MS
} = {}) {
  return startJob(
    ({ run }) => run(command, args, cleanEnv(apiKeyVars, { ...env, ...own })),
    { signal, timeoutMs, signIn, takesCode: signIn && takesCode, onUrl }
  );
}
