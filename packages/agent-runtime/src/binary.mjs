// Cross-platform CLI binary discovery and safe subprocess spawning.
// Handles the Windows .cmd/.bat/.exe differences (Node refuses to spawn a .cmd
// directly, and npm's global installs are .cmd shims), kills the whole process
// tree on shutdown, and strips API-key env vars so local drivers bill to the
// user's subscription instead of pay-as-you-go API credits.
import { statSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { join, dirname, extname, resolve as resolvePath, isAbsolute } from "node:path";
import { homedir } from "node:os";

const isWin = process.platform === "win32";

function isExecutableFile(p) {
  if (!p) return false;
  try {
    return statSync(p).isFile();
  } catch (err) {
    // A Windows "app execution alias" (how Store / MSIX apps put a command on
    // PATH, under %LOCALAPPDATA%\Microsoft\WindowsApps) is a link whose target
    // an ordinary user may run but not look at: stat fails with EACCES although
    // the alias starts fine. A link whose target is simply gone fails with
    // ENOENT instead and stays "not found".
    if (isWin && err?.code === "EACCES") {
      try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
    }
    return false;
  }
}

// What Windows can start, in the order we prefer them inside one folder: a real
// program first, then a batch shim. npm writes THREE files per command —
// `codex` (a /bin/sh script), `codex.cmd` and `codex.ps1` — and the bare one can
// never be started by CreateProcess, so an extensionless file is never a match.
const WIN_LAUNCHABLE = [".exe", ".com", ".cmd", ".bat"];

/**
 * The file extensions tried for a bare command name on Windows, in order:
 * .exe, then .cmd and .bat, plus .com when the user's PATHEXT lists it.
 * Never "" (the extensionless POSIX shim) and never .ps1.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function windowsExecutableExtensions(env = process.env) {
  const pathext = String(env.PATHEXT || env.Pathext || env.pathext || "")
    .split(";").map(e => e.trim().toLowerCase()).filter(Boolean);
  return WIN_LAUNCHABLE.filter(ext => ext !== ".com" || pathext.includes(".com"));
}

function hasLaunchableExtension(file) {
  return WIN_LAUNCHABLE.includes(extname(file).toLowerCase());
}

// Explorer's "Copy as path" wraps the path in double quotes; people paste that.
function stripQuotes(text) {
  const t = String(text ?? "").trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function pathDirsOf(env, win) {
  // Windows names the variable "Path"; a plain-object copy of the environment
  // keeps whatever spelling the parent used.
  const key = Object.keys(env).find(k => k.toUpperCase() === "PATH");
  const raw = key ? String(env[key] || "") : "";
  return raw.split(win ? ";" : ":").map(d => stripQuotes(d)).filter(Boolean);
}

// Always hand back an absolute path: the transport starts the CLI in its own
// working folder (a temp dir for ACP and Codex), where a relative one would
// point somewhere else. Relative means relative to this process's folder now.
const absolute = (p) => (isAbsolute(p) ? p : resolvePath(p));

function isFolder(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/**
 * Find a CLI binary and say where it came from.
 *
 * Order: (1) `customPath`, when set, is the ONLY place looked — it is honoured
 * exactly or reported as invalid, never swapped for whatever is on PATH;
 * (2) each PATH folder; (3) each of `extraDirs` (install folders that are not
 * on PATH: the driver supplies them). On Windows a bare name matches name.exe,
 * then name.cmd / name.bat, and never the extensionless shim.
 *
 * @param {{
 *   names?: string[],
 *   customPath?: string,
 *   extraDirs?: string[],
 *   env?: Record<string, string | undefined>,
 *   platform?: string
 * }} opts env / platform default to this process's; tests pass their own.
 * @returns {{ path: string, source: "custom" | "path" | "extra" | "none", customPath: string, error: string }}
 *   path: absolute path, or "" when nothing usable was found. A relative
 *   customPath, PATH entry or extra folder is taken relative to process.cwd().
 *   customPath: the configured path after trimming and unquoting ("" if none).
 *   error: a sentence for the Settings screen when customPath was set but is
 *   not a usable file ("Custom path not found: …", "… is a folder, not a
 *   program: …", "… is not a program Windows can start …"); "" otherwise.
 *   A driver's inspect() should return it as `error` with installed: false.
 */
export function locateBinary({ names = [], customPath = "", extraDirs = [], env = process.env, platform = process.platform } = {}) {
  const win = platform === "win32";
  const exts = win ? windowsExecutableExtensions(env) : [""];
  const custom = stripQuotes(customPath);

  if (custom) {
    const file = absolute(custom);
    const found = (p) => ({ path: p, source: "custom", customPath: custom, error: "" });
    if (!win) {
      if (isExecutableFile(file)) return found(file);
    } else if (hasLaunchableExtension(file)) {
      if (isExecutableFile(file)) return found(file);
    } else {
      for (const ext of exts) {
        if (isExecutableFile(file + ext)) return found(file + ext);
      }
    }
    let error = `Custom path not found: ${file}`;
    if (isFolder(file)) {
      error = `Custom path is a folder, not a program: ${file}`;
    } else if (win && isExecutableFile(file)) {
      error = `Custom path is not a program Windows can start (needs .exe, .cmd or .bat): ${file}`;
    }
    return { path: "", source: "none", customPath: custom, error };
  }

  const groups = [
    ["path", pathDirsOf(env, win)],
    ["extra", (Array.isArray(extraDirs) ? extraDirs : []).filter(Boolean)]
  ];
  const tried = new Set();
  for (const [source, list] of groups) {
    for (const dir of list.map(absolute)) {
      if (tried.has(dir)) continue;
      tried.add(dir);
      for (const name of names) {
        if (!name) continue;
        // A name that already carries a launchable extension ("agy.exe") is used as written.
        const files = win && !hasLaunchableExtension(name) ? exts.map(ext => name + ext) : [name];
        for (const file of files) {
          const candidate = join(dir, file);
          if (isExecutableFile(candidate)) return { path: candidate, source, customPath: "", error: "" };
        }
      }
    }
  }
  return { path: "", source: "none", customPath: "", error: "" };
}

/**
 * Resolve a CLI binary to an absolute path, or "" when there is none. Same
 * rules as locateBinary(); use that when the caller needs to tell "not
 * installed" from "the configured custom path is wrong".
 *
 * @param {{ names?: string[], customPath?: string, extraDirs?: string[], env?: object, platform?: string }} opts
 * @returns {string} absolute path if found, else ""
 */
export function resolveBinary(opts = {}) {
  return locateBinary(opts).path;
}

/**
 * The folders directly inside `parent`, newest first. For installs that keep
 * each version in a folder of its own — the Codex desktop app keeps its CLI at
 * %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe — so a driver can pass the
 * result to locateBinary() as `extraDirs` and get the newest version.
 *
 * @param {string} parent
 * @param {string} [fileName] judge each folder by the modified time of this
 *   file inside it (e.g. "codex.exe"); folders without it come last. Without
 *   it the folder's own modified time is used.
 * @returns {string[]} absolute paths; [] when `parent` is missing or cannot be listed
 */
export function subfoldersNewestFirst(parent, fileName = "") {
  if (!parent) return [];
  let entries;
  try { entries = readdirSync(parent, { withFileTypes: true }); } catch { return []; }
  const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return -1; } };
  return entries
    .filter(d => d.isDirectory())
    .map(d => {
      const dir = join(parent, d.name);
      return { dir, when: fileName ? mtime(join(dir, fileName)) : mtime(dir) };
    })
    .sort((a, b) => b.when - a.when || a.dir.localeCompare(b.dir))
    .map(x => x.dir);
}

/**
 * Common directories where official installers place CLIs on Windows/macOS/Linux,
 * for locateBinary()'s `extraDirs`. Install locations a kind needs beyond these
 * (the Codex desktop app's per-version folders) are the driver's to add.
 * @param {"antigravity" | "codex" | "gemini" | "claude" | string} kind
 * @returns {string[]}
 */
export function defaultCliDirs(kind) {
  const home = homedir();
  const localApp = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
  const common = isWin
    ? [join(home, ".local", "bin"), join(appData, "npm"), join(localApp, "Programs")]
    : [join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];

  if (kind === "antigravity") {
    return isWin
      ? [join(localApp, "agy", "bin"), ...common]
      : [join(home, ".agy", "bin"), ...common];
  }
  if (kind === "codex") {
    // Where Codex's own installer (chatgpt.com/codex/install.ps1) puts it. The
    // folder goes on PATH only for programs started after the install.
    return isWin ? [join(localApp, "Programs", "OpenAI", "Codex", "bin"), ...common] : common;
  }
  if (kind === "claude") {
    // ~/.local/bin is where the native installer puts claude(.exe); WinGet
    // (`winget install Anthropic.ClaudeCode`) links its programs from its
    // Links folder, which is on PATH only for terminals opened after it.
    return isWin
      ? [join(home, ".local", "bin"), join(localApp, "Claude"), join(localApp, "Microsoft", "WinGet", "Links"), ...common]
      : [join(home, ".local", "bin"), ...common];
  }
  return common;
}

// A launcher npm writes is a few hundred bytes; anything this big is not one.
const SHIM_MAX_BYTES = 64 * 1024;
// A file a launcher names relative to its own folder: "%dp0%\…" (npm's
// cmd-shim) or "%~dp0\…" (pnpm's and older npm), always in double quotes.
const SHIM_TARGET = /"%(?:dp0%|~dp0)\\([^"%\r\n]+)"/gi;

/**
 * The program a Windows .cmd launcher written by npm or pnpm starts, for a
 * caller that cannot start a .cmd itself (one that spawns without cmd.exe).
 * Such a launcher names one file relative to its own folder: the package's
 * bin (a native program, or a script it runs with node). node.exe, which the
 * launcher prefers when one sits beside it, is not that file.
 *
 * Only reads the file; never runs it. Does not check that the target exists.
 *
 * @param {string} shimPath absolute path of the .cmd / .bat
 * @returns {string} the absolute path of the one file it starts, or "" when
 *   the file cannot be read, is not such a launcher, or names more than one file
 */
export function cmdShimTarget(shimPath) {
  if (!shimPath) return "";
  let text;
  try {
    if (statSync(shimPath).size > SHIM_MAX_BYTES) return "";
    text = readFileSync(shimPath, "utf8");
  } catch {
    return "";
  }
  const dir = dirname(shimPath);
  const found = new Set();
  for (const m of text.matchAll(SHIM_TARGET)) {
    // The launcher's path uses backslashes; split them so the result is a
    // real path wherever this runs.
    const parts = m[1].split(/[\\/]+/).filter(Boolean);
    if (!parts.length || (parts.length === 1 && /^node(\.exe)?$/i.test(parts[0]))) continue;
    found.add(resolvePath(dir, ...parts));
  }
  return found.size === 1 ? [...found][0] : "";
}

// ─── Starting a CLI safely ───────────────────────────────────────────────────

// Characters cmd.exe gives a meaning to. Each is caret-escaped so cmd passes it
// through as text. (The rules are the ones the cross-spawn package uses, minus
// "%", which a caret does not protect — see CMD_PERCENT.)
const CMD_META = /([()\][!^"`<>&|;, *?])/g;

// A caret does NOT stop cmd.exe expanding %NAME:a=b% or %NAME:~0,3%: the caret
// simply becomes part of the replacement text, the variable is expanded, and
// its VALUE is then parsed as command text (an "&" in it runs a command).
// What does work is breaking every "%" pair apart: "%%cd:~,%" is a literal "%"
// followed by a zero-length slice of the built-in %cd%, so each "%" comes out
// as itself and never finds a partner. (The same rule Rust's standard library
// uses for batch files since its CVE-2024-24576 fix; it needs command
// extensions, which spawnSpec switches on with /e:ON.)
const CMD_PERCENT = "%%cd:~,%";

function escapeCmdCommand(command) {
  // "=" also splits a command name in cmd (like a space), so a folder called
  // "a=b" needs it escaped too. Arguments are inside quotes, where it is plain.
  return command.replace(CMD_META, "^$1").replace(/=/g, "^=").replace(/%/g, CMD_PERCENT);
}

function escapeCmdArgument(arg) {
  let a = String(arg);
  // Quote the argument the way the C runtime (and so Node) un-quotes it:
  // backslashes before a double quote are doubled and the quote is escaped...
  a = a.replace(/(\\*)"/g, '$1$1\\"');
  // ...and backslashes at the end are doubled, since a closing quote follows.
  a = a.replace(/(\\*)$/, "$1$1");
  a = `"${a}"`;
  // Then hide every cmd metacharacter, twice: once for the cmd.exe we start and
  // once more because a batch file re-parses its arguments when it forwards
  // them (`node cli.js %*` in every npm shim).
  a = a.replace(CMD_META, "^$1");
  a = a.replace(CMD_META, "^$1");
  // Last, so no caret lands inside the sequence. The batch file itself does not
  // expand it again: what `%*` inserts is not re-read for variables.
  return a.replace(/%/g, CMD_PERCENT);
}

/**
 * How to start `binary` with `args` through child_process.spawn without a shell
 * getting a say in the arguments.
 *
 * A normal program is started directly. On Windows a .cmd / .bat file cannot be
 * started directly (Node refuses) so it goes through
 * `cmd.exe /e:ON /v:OFF /d /s /c "..."` with every argument quoted and every cmd
 * metacharacter escaped: a path with a space works, an argument with a space
 * stays one argument, and `&`, `|`, `>`, `%VAR%`, `%VAR:a=b%` arrive as text
 * instead of being run or expanded. `shell` is always false.
 *
 * @param {string} binary absolute path of the program (see resolveBinary)
 * @param {string[]} [args]
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ command: string, args: string[], shell: false, windowsVerbatimArguments: boolean }}
 *   Pass windowsVerbatimArguments on to spawn(), or use spawnCli() which does.
 * @throws {Error} when a .cmd / .bat is given an argument holding a line break
 *   or NUL, which cmd.exe cannot carry (it would cut the command short).
 */
export function spawnSpec(binary, args = [], { platform = process.platform, env = process.env } = {}) {
  const list = (Array.isArray(args) ? args : []).map(a => String(a));
  if (platform === "win32" && /\.(cmd|bat)$/i.test(String(binary))) {
    const bad = [String(binary), ...list].find(a => /[\r\n\0]/.test(a));
    if (bad !== undefined) {
      throw new Error(
        `Cannot start ${binary}: an argument contains a line break, which a Windows .cmd launcher cannot pass on.`
      );
    }
    const line = [escapeCmdCommand(String(binary)), ...list.map(escapeCmdArgument)].join(" ");
    const comspec = env.ComSpec || env.COMSPEC || env.comspec ||
      join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "cmd.exe");
    return {
      command: comspec,
      // /e:ON  command extensions on (the "%" rule above needs them)
      // /v:OFF no delayed !NAME! expansion, whatever the registry default is
      // /d     skip AutoRun commands   /s /c  run the quoted line as written
      args: ["/e:ON", "/v:OFF", "/d", "/s", "/c", `"${line}"`],
      shell: false,
      windowsVerbatimArguments: true
    };
  }
  return { command: String(binary), args: list, shell: false, windowsVerbatimArguments: false };
}

/**
 * Start a provider CLI the one safe way: an .exe directly, a .cmd / .bat shim
 * through cmd.exe with correct quoting (see spawnSpec), stdio as pipes, no
 * console window. On macOS/Linux the child leads its own process group so
 * killProcessTree() can stop everything it started.
 *
 * @param {string} binary absolute path of the program
 * @param {string[]} [args]
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, stdio?: any }} [opts]
 * @returns {import("node:child_process").ChildProcess} Listen for "error": a
 *   program that cannot be started reports it there, not by throwing.
 * @throws {Error} only for an argument cmd.exe cannot carry (see spawnSpec).
 */
export function spawnCli(binary, args = [], { cwd, env, stdio = ["pipe", "pipe", "pipe"] } = {}) {
  const spec = spawnSpec(binary, args);
  return spawn(spec.command, spec.args, {
    cwd: cwd || process.cwd(),
    env: env || process.env,
    shell: false,
    stdio,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    detached: !isWin
  });
}

/**
 * The full path of a program that is part of Windows ("taskkill.exe"), so that
 * one of the same name somewhere on PATH is never run in its place.
 * @param {...string} parts the path below System32
 * @returns {string}
 */
export function windowsSystemProgram(...parts) {
  return join(process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows", "System32", ...parts);
}

function hasExited(proc) {
  return !proc || proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined;
}

function waitForExit(proc, ms) {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise(resolve => {
    const done = (value) => {
      clearTimeout(timer);
      proc.removeListener("exit", onExit);
      resolve(value);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(hasExited(proc)), ms);
    proc.once("exit", onExit);
  });
}

/**
 * Stop a child started with spawnCli() together with everything it started.
 * Resolves once the child is gone (or after a few seconds if the system would
 * not kill it); never rejects.
 *
 * Why not proc.kill(): on Windows that ends one process only. For a .cmd shim
 * that process is cmd.exe, and the real CLI behind it keeps running. So Windows
 * uses `taskkill /T /F` on the tree; macOS/Linux signal the process group
 * (SIGTERM, then SIGKILL after 1.5 s).
 *
 * @param {import("node:child_process").ChildProcess} proc
 * @param {{ graceMs?: number }} [opts] graceMs: first wait this long for the
 *   child to exit by itself (default 0). Callers that have just closed the
 *   child's stdin pass about a second, so a healthy CLI can shut down cleanly.
 * @returns {Promise<void>}
 */
export async function killProcessTree(proc, { graceMs = 0 } = {}) {
  if (hasExited(proc)) return;
  if (graceMs > 0 && await waitForExit(proc, graceMs)) return;

  if (isWin) {
    await new Promise(resolve => {
      execFile(windowsSystemProgram("taskkill.exe"), ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => resolve());
    });
    if (await waitForExit(proc, 2000)) return;
    // taskkill could not do it (missing, or the tree was already half gone).
    try { proc.kill(); } catch { /* already gone */ }
    await waitForExit(proc, 1000);
    return;
  }

  const signalGroup = (signal) => {
    // A negative pid addresses the whole group the detached child leads.
    try { process.kill(-proc.pid, signal); return; } catch { /* not a group leader, or gone */ }
    try { proc.kill(signal); } catch { /* already gone */ }
  };
  signalGroup("SIGTERM");
  if (await waitForExit(proc, 1500)) return;
  signalGroup("SIGKILL");
  await waitForExit(proc, 1000);
}

// ─── Ending a program, and not what it opened ────────────────────────────────

// PowerShell starts slowly on a busy computer.
const PROCESS_LIST_TIMEOUT_MS = 10000;
// 0001-01-01, where .NET's clock starts, to 1970-01-01, in milliseconds.
const DOTNET_EPOCH_MS = 62135596800000;

// Every process on this computer (Windows), or null when it cannot be had:
// { pid, parent, started, name, path }. started: ms since 1970. Asked of
// PowerShell, because new Windows has no wmic and tasklist names no parents.
function listProcesses() {
  const script = [
    // Else a path with a letter beyond plain English comes out garbled. A
    // locked-down computer does not allow it; the names still come through.
    "try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}",
    "Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, Name, ExecutablePath | Where-Object CreationDate | " +
      "ForEach-Object { ($_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().Ticks, $_.Name, $_.ExecutablePath) -join [char]9 }"
  ].join("; ");
  return new Promise(resolve => {
    execFile(
      windowsSystemProgram("WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      // PowerShell 7's PSModulePath keeps this one from loading Get-CimInstance.
      { windowsHide: true, timeout: PROCESS_LIST_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: cleanEnv(["PSModulePath"]) },
      (err, stdout) => {
        const list = String(stdout || "").split(/\r?\n/).map(line => line.split("\t")).filter(f => f.length === 5).map(([pid, parent, ticks, name, path]) =>
          ({ pid: Number(pid), parent: Number(parent), started: Number(ticks) / 10000 - DOTNET_EPOCH_MS, name, path }));
        resolve(err || !list.length ? null : list);
      }
    );
  });
}

/**
 * Which programs a .cmd / .bat launcher counts as its own, so that they end
 * with it: cmd.exe and node.exe, whatever lies right beside the launcher or
 * beside the file it starts, and, for an npm or pnpm launcher, anything in the
 * node_modules folder its package is in. Everything else (a browser) is not.
 *
 * @param {string} launcher absolute path of the .cmd / .bat
 * @returns {(program: { name: string, path: string }) => boolean}
 */
export function launcherPrograms(launcher) {
  // Windows names a running program by its real path, never through a link or
  // a short name.
  const spellings = dir => {
    const all = [dir];
    try { all.push(realpathSync.native(dir)); } catch { /* not there */ }
    return all.map(d => d.toLowerCase());
  };
  const target = cmdShimTarget(launcher);
  const beside = new Set([launcher, target].filter(Boolean).flatMap(file => spellings(dirname(file))));
  const modules = /^.*?\\node_modules(?=\\)/i.exec(target)?.[0];
  const inside = modules ? spellings(modules).map(dir => `${dir}\\`) : [];
  return ({ name, path }) => {
    if (/^(?:cmd|node)\.exe$/i.test(name)) return true;
    const file = String(path || "").toLowerCase();
    return file !== "" && (beside.has(dirname(file)) || inside.some(dir => file.startsWith(dir)));
  };
}

/**
 * The running processes a launcher's own programs make up: started by one of
 * `ancestors` or by one found here, and `own`. Below one that is not its own
 * nothing is looked at.
 *
 * @param {Array<{ pid: number, parent: number, started: number, name: string, path: string }>} processes
 * @param {Map<number, { started: number, ended: number }>} ancestors by process
 *   id. Windows gives an id out again once a process is gone, and a process
 *   keeps the id of a parent that is: only one that was started while the
 *   parent ran is its child.
 * @param {(program: { name: string, path: string }) => boolean} own see launcherPrograms()
 * @returns {Array<object>} from `processes`, parents before their children
 */
export function launcherChain(processes, ancestors, own) {
  const known = new Map(ancestors);
  return [...processes].sort((a, b) => a.started - b.started).filter(p => {
    const parent = known.get(p.parent);
    if (!parent || p.started < parent.started || p.started > parent.ended || !own(p)) return false;
    known.set(p.pid, { started: p.started, ended: Infinity });
    return true;
  });
}

// End a running .cmd launcher and its own programs. When the processes cannot
// be listed, only the launcher's cmd.exe is ended, by the caller.
async function endLauncher(proc, launcher) {
  const own = launcherPrograms(launcher);
  const ended = new Map();
  // Looked at again until a look finds nothing more: a program can start the
  // next one between the look and its end.
  for (let round = 0; round < 3; round++) {
    const processes = await listProcesses();
    if (!processes) return;
    let left;
    if (round === 0) {
      const root = processes.find(p => p.pid === proc.pid);
      if (!root || hasExited(proc)) return;
      left = [root, ...launcherChain(processes, new Map([[root.pid, { started: root.started, ended: Infinity }]]), own)];
    } else {
      left = launcherChain(processes, ended, own);
      if (!left.length) return;
    }
    // From the top down, so that none is started again by the one above it.
    for (const { pid, started } of left) {
      try { process.kill(pid); } catch { /* already gone */ }
      ended.set(pid, { started, ended: Date.now() });
    }
  }
}

/**
 * Stop a program started with spawnCli(), and only the program: what it opened
 * for the user goes on. For a sign-in, because the browser that shows the
 * sign-in page is a child of the program when none was open before, and holds
 * all the user's tabs. Resolves once the program is gone (or after a few
 * seconds if the system would not end it); never rejects. See killProcessTree()
 * for ending everything.
 *
 *   A program:            that one process.
 *   A .cmd/.bat launcher: cmd.exe, and below it every process that is the
 *                         launcher's own (launcherPrograms()). Takes a second
 *                         or two, because Windows has to be asked what runs.
 *   macOS and Linux:      that one process, SIGTERM and after 1.5 s SIGKILL. A
 *                         launcher written in Node passes SIGTERM on.
 *
 * @param {import("node:child_process").ChildProcess} proc
 * @param {string} binary what spawnCli() was given
 * @returns {Promise<void>}
 */
export async function killProgram(proc, binary) {
  if (hasExited(proc)) return;
  if (isWin && /\.(cmd|bat)$/i.test(String(binary))) await endLauncher(proc, String(binary));
  try { proc.kill(); } catch { /* already gone */ }
  if (await waitForExit(proc, 1500)) return;
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }
  await waitForExit(proc, 1000);
}

/**
 * Copy process.env while removing specified keys (e.g. API keys so CLIs use
 * subscription OAuth instead of pay-as-you-go API billing). process.env itself
 * is never changed.
 *
 * On Windows environment names are case-insensitive for the child process but
 * not for the plain object built here, so the keys are matched without regard
 * to case there: a variable spelled `Anthropic_Api_Key` is removed too, and an
 * `extra` spelled differently from the inherited variable ("PATH" vs "Path")
 * replaces it rather than sitting beside it.
 *
 * @param {string[]} [stripKeys]
 * @param {Record<string, string>} [extra] added before stripping, so a stripped key cannot come back through it
 * @param {{ platform?: string }} [opts]
 * @returns {Record<string, string | undefined>}
 */
export function cleanEnv(stripKeys = [], extra = {}, { platform = process.platform } = {}) {
  const win = platform === "win32";
  const env = { ...process.env };
  for (const [key, value] of Object.entries(extra || {})) {
    // On Windows "Path" and "PATH" are one variable. An extra spelled another
    // way replaces the inherited one; two spellings side by side would leave
    // it undefined which value the child process gets.
    if (win) {
      const upper = key.toUpperCase();
      for (const k of Object.keys(env)) if (k !== key && k.toUpperCase() === upper) delete env[k];
    }
    env[key] = value;
  }
  const strip = new Set(stripKeys.map(k => (win ? String(k).toUpperCase() : String(k))));
  for (const key of Object.keys(env)) {
    if (strip.has(win ? key.toUpperCase() : key)) delete env[key];
  }
  return env;
}
