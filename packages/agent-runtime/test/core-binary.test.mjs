// Finding the provider CLI and starting it safely (binary.mjs): npm's
// extensionless shim is never picked, .cmd arguments are quoted safely, a
// custom path is honoured exactly or reported as invalid, and cleanEnv strips
// API keys whatever their letter case.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, readdirSync, statSync, lstatSync, symlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import {
  resolveBinary,
  locateBinary,
  subfoldersNewestFirst,
  windowsExecutableExtensions,
  spawnSpec,
  spawnCli,
  cleanEnv,
  cmdShimTarget,
  defaultCliDirs
} from "../src/index.mjs";
import { launcherChain, launcherPrograms } from "../src/binary.mjs";

const onWindows = process.platform === "win32";
const made = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "jh-core-binary-"));
  made.push(dir);
  return dir;
}
function touch(dir, name, content = "") {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}
after(() => {
  for (const dir of made) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* a child may still hold it briefly */ }
  }
});

// The exact three files `npm install -g` writes for a package bin on Windows.
function npmShimSet(dir, name) {
  touch(dir, name, "#!/bin/sh\nexec node cli.js \"$@\"\n");
  touch(dir, `${name}.cmd`, "@ECHO off\r\n");
  touch(dir, `${name}.ps1`, "#!/usr/bin/env pwsh\n");
}

// Search only the folders the test names, as if on Windows.
const win = (opts) => ({ env: { PATH: "" }, platform: "win32", ...opts });

describe("resolveBinary on Windows: npm's extensionless POSIX shim", () => {
  it("picks name.cmd, never the extensionless shim npm writes beside it", () => {
    const dir = tempDir();
    npmShimSet(dir, "fakecli");
    const found = resolveBinary(win({ names: ["fakecli"], extraDirs: [dir] }));
    assert.equal(found, join(dir, "fakecli.cmd"));
  });

  it("the same holds when the shim folder is on PATH", () => {
    const dir = tempDir();
    npmShimSet(dir, "fakecli");
    const found = resolveBinary({ names: ["fakecli"], env: { Path: dir }, platform: "win32" });
    assert.equal(found, join(dir, "fakecli.cmd"));
  });

  it("a folder holding ONLY the extensionless file is not an install", () => {
    const dir = tempDir();
    touch(dir, "fakecli", "#!/bin/sh\n");
    touch(dir, "fakecli.ps1", "");
    assert.equal(resolveBinary(win({ names: ["fakecli"], extraDirs: [dir] })), "");
  });

  it("prefers .exe over .cmd and .bat inside one folder", () => {
    const dir = tempDir();
    touch(dir, "tool.bat");
    touch(dir, "tool.cmd");
    touch(dir, "tool.exe");
    assert.equal(resolveBinary(win({ names: ["tool"], extraDirs: [dir] })), join(dir, "tool.exe"));
    const dir2 = tempDir();
    touch(dir2, "tool.bat");
    touch(dir2, "tool.cmd");
    assert.equal(resolveBinary(win({ names: ["tool"], extraDirs: [dir2] })), join(dir2, "tool.cmd"));
  });

  it("PATH folders come before the driver's extra folders, and the source is reported", () => {
    const onPath = tempDir();
    const extra = tempDir();
    touch(onPath, "tool.cmd");
    touch(extra, "tool.exe");
    const both = locateBinary({ names: ["tool"], extraDirs: [extra], env: { PATH: onPath }, platform: "win32" });
    assert.deepEqual(both, { path: join(onPath, "tool.cmd"), source: "path", customPath: "", error: "" });
    const onlyExtra = locateBinary(win({ names: ["tool"], extraDirs: [extra] }));
    assert.deepEqual(onlyExtra, { path: join(extra, "tool.exe"), source: "extra", customPath: "", error: "" });
  });

  it("a name that already has its extension is used as written", () => {
    const dir = tempDir();
    touch(dir, "agy.exe");
    assert.equal(resolveBinary(win({ names: ["agy.exe"], extraDirs: [dir] })), join(dir, "agy.exe"));
  });

  it("PATHEXT: .com is tried only when the user's PATHEXT lists it; .ps1 and the bare name never", () => {
    assert.deepEqual(windowsExecutableExtensions({ PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.PS1" }), [".exe", ".com", ".cmd", ".bat"]);
    assert.deepEqual(windowsExecutableExtensions({}), [".exe", ".cmd", ".bat"]);
    const dir = tempDir();
    touch(dir, "old.com");
    assert.equal(resolveBinary({ names: ["old"], extraDirs: [dir], env: { PATH: "", PATHEXT: ".COM;.EXE" }, platform: "win32" }), join(dir, "old.com"));
    assert.equal(resolveBinary({ names: ["old"], extraDirs: [dir], env: { PATH: "" }, platform: "win32" }), "");
  });
});

describe("installs that are not plain files on PATH", () => {
  it("subfoldersNewestFirst: one folder per version (the Codex desktop app), newest first", () => {
    const parent = tempDir();
    const at = (name, file, secondsAgo) => {
      const f = touch(join(parent, name), file);
      const when = new Date(Date.now() - secondsAgo * 1000);
      utimesSync(f, when, when);
      utimesSync(join(parent, name), when, when);
    };
    at("aaa-old", "codex.exe", 3000);
    at("zzz-newest", "codex.exe", 10);
    at("mmm-middle", "codex.exe", 500);
    at("no-binary-here", "readme.txt", 1);
    touch(parent, "a-file-not-a-folder.txt");

    // Judged by the named file: a folder without it goes last.
    assert.deepEqual(subfoldersNewestFirst(parent, "codex.exe"), [
      join(parent, "zzz-newest"), join(parent, "mmm-middle"), join(parent, "aaa-old"), join(parent, "no-binary-here")
    ]);
    // Without a file name the folder's own time decides.
    assert.equal(subfoldersNewestFirst(parent)[0], join(parent, "no-binary-here"));
    // ...and it plugs straight into extraDirs.
    const found = resolveBinary(win({ names: ["codex"], extraDirs: subfoldersNewestFirst(parent, "codex.exe") }));
    assert.equal(found, join(parent, "zzz-newest", "codex.exe"));

    assert.deepEqual(subfoldersNewestFirst(join(parent, "does-not-exist")), []);
    assert.deepEqual(subfoldersNewestFirst(""), []);
  });

  // Store / MSIX apps put commands on PATH as "app execution aliases" under
  // %LOCALAPPDATA%\Microsoft\WindowsApps. They start normally, but stat() on one
  // fails with EACCES, so a plain "is it a file?" test never sees them. Such an
  // alias cannot be made by a test; use a real one when this machine has any.
  const aliasDir = onWindows && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps")
    : "";
  let alias = "";
  try {
    alias = readdirSync(aliasDir).find(n => {
      if (!/\.exe$/i.test(n)) return false;
      try { statSync(join(aliasDir, n)); return false; } catch (err) {
        return err.code === "EACCES" && lstatSync(join(aliasDir, n)).isSymbolicLink();
      }
    }) || "";
  } catch { /* no such folder */ }

  it("a Windows app execution alias on PATH is found", { skip: !alias && "no app execution alias on this machine" }, () => {
    const found = locateBinary({ names: [alias.replace(/\.exe$/i, "")], env: { PATH: aliasDir }, platform: "win32" });
    assert.equal(found.path.toLowerCase(), join(aliasDir, alias).toLowerCase());
    assert.equal(found.source, "path");
  });

  it("a link whose target is missing is still not an install", { skip: !onWindows && "Windows only" }, () => {
    const dir = tempDir();
    try { symlinkSync(join(dir, "gone.exe"), join(dir, "tool.exe"), "file"); } catch { return; } // needs Developer Mode
    assert.equal(resolveBinary(win({ names: ["tool"], extraDirs: [dir] })), "");
  });
});

describe("resolveBinary customPath: honoured exactly or reported as invalid", () => {
  it("a custom path that does not exist is NOT replaced by a binary on PATH", () => {
    const onPath = tempDir();
    touch(onPath, "tool.exe");
    const missing = join(tempDir(), "typo", "tool.exe");
    const opts = { names: ["tool"], customPath: missing, env: { PATH: onPath }, platform: "win32" };
    assert.equal(resolveBinary(opts), "");
    const located = locateBinary(opts);
    assert.equal(located.path, "");
    assert.equal(located.source, "none");
    assert.equal(located.error, `Custom path not found: ${missing}`);
  });

  it("the same on macOS/Linux rules", () => {
    // (extraDirs stands in for PATH here: a Windows temp path holds ":" and
    // could not be written into a POSIX-style PATH when this runs on Windows.)
    const elsewhere = tempDir();
    touch(elsewhere, "tool");
    const missing = join(tempDir(), "typo", "tool");
    const opts = { names: ["tool"], customPath: missing, extraDirs: [elsewhere], env: { PATH: "" }, platform: "linux" };
    assert.equal(resolveBinary(opts), "");
    assert.match(locateBinary(opts).error, /Custom path not found/);
    // ...while with no custom path the other binary is found, bare name and all.
    assert.equal(resolveBinary({ ...opts, customPath: "" }), join(elsewhere, "tool"));
  });

  it("a custom path pasted with quotes around it (Explorer 'Copy as path') is accepted", () => {
    const dir = tempDir();
    const exe = touch(dir, "my tool.exe");
    for (const quoted of [`"${exe}"`, `'${exe}'`, `  "${exe}"  `]) {
      const located = locateBinary(win({ names: ["tool"], customPath: quoted }));
      assert.deepEqual(located, { path: exe, source: "custom", customPath: exe, error: "" });
    }
  });

  it("a custom path without an extension resolves to the .cmd, not the bare shim", () => {
    const dir = tempDir();
    npmShimSet(dir, "fakecli");
    assert.equal(resolveBinary(win({ names: ["x"], customPath: join(dir, "fakecli") })), join(dir, "fakecli.cmd"));
  });

  it("a custom path that is a folder says so", () => {
    const dir = tempDir();
    const located = locateBinary(win({ names: ["tool"], customPath: dir }));
    assert.equal(located.path, "");
    assert.equal(located.error, `Custom path is a folder, not a program: ${dir}`);
  });

  it("the path returned is always absolute, even from a relative custom path or PATH entry", () => {
    // The transport starts the CLI with its own working folder (a temp dir for
    // ACP and Codex), where a relative path would point somewhere else.
    const base = tempDir();
    touch(join(base, "rel"), "tool.exe");
    const before = process.cwd();
    process.chdir(base);
    try {
      const custom = locateBinary(win({ names: ["x"], customPath: join("rel", "tool.exe") }));
      assert.equal(custom.path, join(base, "rel", "tool.exe"));
      assert.equal(custom.customPath, join("rel", "tool.exe"), "what the user wrote is still reported as written");
      assert.equal(resolveBinary({ names: ["tool"], env: { PATH: "rel" }, platform: "win32" }), join(base, "rel", "tool.exe"));
      assert.equal(resolveBinary(win({ names: ["tool"], extraDirs: ["rel"] })), join(base, "rel", "tool.exe"));
      const missing = locateBinary(win({ names: ["x"], customPath: join("rel", "nope.exe") }));
      assert.equal(missing.error, `Custom path not found: ${join(base, "rel", "nope.exe")}`);
    } finally {
      process.chdir(before);
    }
  });

  it("a custom path that IS the bare shim (nothing launchable beside it) is reported, not used", () => {
    const dir = tempDir();
    const bare = touch(dir, "fakecli", "#!/bin/sh\n");
    const located = locateBinary(win({ names: ["x"], customPath: bare }));
    assert.equal(located.path, "");
    assert.match(located.error, /not a program Windows can start/);
  });
});

describe("spawnSpec: no shell, correct quoting", () => {
  it("never asks for shell:true, for an .exe or for a .cmd", () => {
    const exe = spawnSpec("C:\\Program Files\\x\\tool.exe", ["a b", "c&d"], { platform: "win32" });
    assert.deepEqual(exe, { command: "C:\\Program Files\\x\\tool.exe", args: ["a b", "c&d"], shell: false, windowsVerbatimArguments: false });

    const cmd = spawnSpec("C:\\Users\\John Smith\\npm\\tool.cmd", ["a b"], { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } });
    assert.equal(cmd.shell, false);
    assert.equal(cmd.windowsVerbatimArguments, true);
    assert.equal(cmd.command, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(cmd.args.slice(0, -1), ["/e:ON", "/v:OFF", "/d", "/s", "/c"]);
    const line = cmd.args.at(-1);
    // The space in the path and in the argument is escaped, not left to split the line.
    assert.ok(line.includes("John^ Smith"), line);
    assert.ok(!/[^^]&/.test(line), "no unescaped & may reach cmd.exe");

    // No "%" is left able to pair up with another one into %NAME%.
    const pct = spawnSpec("C:\\x\\tool.cmd", ["%OS:W=Q%"], { platform: "win32" }).args.at(-1);
    assert.ok(!pct.split("%%cd:~,%").join("").includes("%"), pct);
  });

  it("on macOS/Linux a .cmd name is just a file and is started directly", () => {
    const spec = spawnSpec("/opt/x/tool.cmd", ["a b"], { platform: "linux" });
    assert.deepEqual(spec, { command: "/opt/x/tool.cmd", args: ["a b"], shell: false, windowsVerbatimArguments: false });
  });

  it("an argument cmd.exe cannot carry (a line break) is refused, not cut short", () => {
    assert.throws(
      () => spawnSpec("C:\\x\\tool.cmd", ["first\nsecond & calc"], { platform: "win32" }),
      /line break/
    );
    // The same argument is fine for a real program, which needs no cmd.exe.
    assert.doesNotThrow(() => spawnSpec("C:\\x\\tool.exe", ["first\nsecond"], { platform: "win32" }));
  });
});

// A launcher laid out exactly as npm writes it (copied from a real
// `npm install -g --prefix <dir>` of a package with a bin).
const NPM_CMD_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fakecli\\cli.js" %*',
  ""
].join("\r\n");

const ECHO_ARGV = "process.stdout.write(JSON.stringify(process.argv.slice(2)));";

function runAndCollect(binary, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawnCli(binary, args, opts);
    let out = "";
    let err = "";
    proc.stdout.on("data", d => { out += d; });
    proc.stderr.on("data", d => { err += d; });
    proc.on("error", reject);
    proc.on("close", code => resolve({ code, out, err }));
    proc.stdin.end();
  });
}

const AWKWARD_ARGS = [
  "--config", "model=my model", "--note", "a&echo INJECTED>&2", 'q"uote', "",
  "100%", "%PATH%", "^caret", "(paren)", "back\\slash\\", 'x" & echo pwned & "',
  "semi;colon,comma", "star*?", "!bang!", "pipe|more", "<in>", "C:\\a b\\"
];

describe("spawnCli through a real .cmd shim", { skip: !onWindows && "Windows only" }, () => {
  it("an npm .cmd shim under a folder with a space starts, and every argument arrives intact", async () => {
    const bin = join(tempDir(), "dir with space", "npm");
    touch(bin, "fakecli.cmd", NPM_CMD_SHIM);
    touch(join(bin, "node_modules", "fakecli"), "cli.js", ECHO_ARGV);

    const res = await runAndCollect(join(bin, "fakecli.cmd"), AWKWARD_ARGS);
    assert.equal(res.err.trim(), "", "nothing may be run by cmd.exe as a side effect");
    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(res.out), AWKWARD_ARGS);
  });

  it("cmd metacharacters in the launcher's own folder name do not break or run anything", async () => {
    for (const folder of ["odd & (dir) ^x", "pct 100% dir", "a=b,c;d", "%TEMP%"]) {
      const bin = join(tempDir(), folder);
      touch(bin, "fake cli.cmd", '@node "%~dp0cli.js" %*\r\n');
      touch(bin, "cli.js", ECHO_ARGV);
      const res = await runAndCollect(join(bin, "fake cli.cmd"), AWKWARD_ARGS);
      assert.equal(res.err.trim(), "", folder);
      assert.deepEqual(JSON.parse(res.out), AWKWARD_ARGS, folder);
    }
  });

  it("%NAME% in an argument is never expanded by cmd.exe, in any of its forms", async () => {
    // The substitution and substring forms (%NAME:a=b%, %NAME:~0,3%) survive
    // caret-escaping: the caret just becomes part of the replacement text. The
    // variable's VALUE is then parsed by cmd.exe, so a value holding "&" or
    // ">" would run or redirect. JH_CORE_TEST stands in for such a variable.
    const bin = join(tempDir(), "pct");
    touch(bin, "fakecli.cmd", NPM_CMD_SHIM);
    touch(join(bin, "node_modules", "fakecli"), "cli.js", ECHO_ARGV);
    const env = { ...process.env, JH_CORE_TEST: "aXa&echo RAN-FROM-ENV>&2" };
    const sets = [
      ["%OS%", "%OS:W=Q%", "%OS:~0,3%", "x%OS:~0,1%y"],
      ["%PATH:a=b%"],
      ["%CMDCMDLINE:~-1%"],
      ["%JH_CORE_TEST%", "%JH_CORE_TEST:a=b%", "%JH_CORE_TEST:~0,2%"],
      ["a%JH_CORE_TEST:a=b%&echo RAN>&2"],
      ["%JH_CORE_TEST:~0,1%\"&echo RAN>&2&\""],
      ["%", "%%", "100%", "%1", "%*", "%~dp0", "%cd%", "%%cd:~,%", "!JH_CORE_TEST!", "^%JH_CORE_TEST^%"]
    ];
    for (const args of sets) {
      const res = await runAndCollect(join(bin, "fakecli.cmd"), args, { env });
      assert.equal(res.err.trim(), "", JSON.stringify(args));
      assert.deepEqual(JSON.parse(res.out || "null"), args);
    }
  });

  it("tabs, non-ASCII text and UNC-style backslashes arrive intact", async () => {
    const bin = join(tempDir(), "misc");
    touch(bin, "fakecli.cmd", NPM_CMD_SHIM);
    touch(join(bin, "node_modules", "fakecli"), "cli.js", ECHO_ARGV);
    const args = ["tab\there", "uni ✓ é 日本", "\\\\server\\share\\", '\\"', 'a\\\\"b', " lead and trail ", "'single'", "`tick`", "{brace}", "~", "a=b"];
    const res = await runAndCollect(join(bin, "fakecli.cmd"), args);
    assert.equal(res.err.trim(), "");
    assert.deepEqual(JSON.parse(res.out), args);
  });

  it("resolveBinary + spawnCli together start an npm-installed CLI (end to end)", async () => {
    const bin = join(tempDir(), "John Smith", "AppData", "Roaming", "npm");
    npmShimSet(bin, "fakecli");
    touch(bin, "fakecli.cmd", NPM_CMD_SHIM);
    touch(join(bin, "node_modules", "fakecli"), "cli.js", ECHO_ARGV);

    const binary = resolveBinary({ names: ["fakecli"], extraDirs: [bin], env: { PATH: "" } });
    assert.equal(binary, join(bin, "fakecli.cmd"));
    const res = await runAndCollect(binary, ["app-server", "--flag=a b"]);
    assert.deepEqual(JSON.parse(res.out), ["app-server", "--flag=a b"]);
  });
});

// npm's cmd-shim for a bin that is a native program (no #! line): the program
// itself, named relative to the launcher's folder. @anthropic-ai/claude-code
// 2.1.x declares `"bin": { "claude": "bin/claude.exe" }`.
const NPM_EXE_SHIM = [
  "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0",
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*', ""
].join("\r\n");

// pnpm's older launcher: %~dp0 instead of %dp0%, the script named twice
// (with and without node.exe beside it), and NODE_PATH set to plain folders.
const PNPM_CMD_SHIM = [
  "@SETLOCAL",
  "@IF NOT DEFINED NODE_PATH (",
  '  @SET "NODE_PATH=C:\\pnpm\\global\\5\\node_modules"',
  ") ELSE (",
  '  @SET "NODE_PATH=%NODE_PATH%;C:\\pnpm\\global\\5\\node_modules"',
  ")",
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\..\\global\\5\\node_modules\\fakecli\\cli.js" %*',
  ") ELSE (",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  '  node  "%~dp0\\..\\global\\5\\node_modules\\fakecli\\cli.js" %*',
  ")", ""
].join("\r\n");

describe("cmdShimTarget: what an npm / pnpm .cmd launcher starts", () => {
  it("a launcher for a native program names the program, as an absolute path beside the launcher", () => {
    const bin = join(tempDir(), "Some One", "AppData", "Roaming", "npm");
    const shim = touch(bin, "claude.cmd", NPM_EXE_SHIM);
    assert.equal(cmdShimTarget(shim), join(bin, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"));
  });

  it("a launcher for a Node script names the script, never node.exe", () => {
    const bin = tempDir();
    const shim = touch(bin, "fakecli.cmd", NPM_CMD_SHIM);
    assert.equal(cmdShimTarget(shim), join(bin, "node_modules", "fakecli", "cli.js"));
  });

  it("pnpm's launcher: %~dp0, '..' in the path, the script named twice", () => {
    const bin = join(tempDir(), "pnpm");
    const shim = touch(bin, "fakecli.CMD", PNPM_CMD_SHIM);
    assert.equal(cmdShimTarget(shim), join(bin, "..", "global", "5", "node_modules", "fakecli", "cli.js"));
  });

  it("anything else is not read as a launcher: \"\" (nothing named, two different programs, too big, missing, a folder)", () => {
    const dir = tempDir();
    assert.equal(cmdShimTarget(touch(dir, "empty.cmd", "@echo off\r\n")), "");
    assert.equal(cmdShimTarget(touch(dir, "own.cmd", "@echo off\r\n\"C:\\Tools\\claude.exe\" %*\r\n")), "", "an absolute path is not npm's");
    assert.equal(cmdShimTarget(touch(dir, "two.cmd", '"%dp0%\\a\\one.exe" %*\r\n"%dp0%\\b\\two.exe" %*\r\n')), "");
    assert.equal(cmdShimTarget(touch(dir, "node-only.cmd", '"%dp0%\\node.exe" %*\r\n')), "");
    assert.equal(cmdShimTarget(touch(dir, "big.cmd", `"%dp0%\\x.exe" %*\r\n${"rem padding\r\n".repeat(10000)}`)), "");
    assert.equal(cmdShimTarget(join(dir, "missing.cmd")), "");
    assert.equal(cmdShimTarget(dir), "");
    assert.equal(cmdShimTarget(""), "");
  });
});

describe("which processes end with a .cmd launcher", { skip: !onWindows && "Windows only" }, () => {
  const program = path => ({ name: path.split("\\").at(-1), path });

  it("cmd.exe, node.exe, and what is installed with the launcher; a browser is not, wherever it lies", () => {
    const home = tempDir();
    const npm = join(home, "npm");
    const own = launcherPrograms(touch(npm, "fakecli.cmd", NPM_CMD_SHIM));
    for (const path of [
      "C:\\Windows\\System32\\cmd.exe", "D:\\Tools\\Node\\node.exe",
      join(npm, "fakecli.exe"), join(npm, "node_modules", "fakecli", "vendor", "x64", "fakecli.exe"),
      join(npm, "node_modules", "@demo", "fakecli-win32-x64", "fakecli.exe").toUpperCase()
    ]) assert.equal(own(program(path)), true, path);
    for (const path of [
      "C:\\Program Files\\Browser\\browser.exe", join(home, "browser.exe"), join(npm, "Browser", "browser.exe"), join(npm, "node_modules-2", "browser.exe")
    ]) assert.equal(own(program(path)), false, path);
    assert.equal(own({ name: "browser.exe", path: "" }), false, "one whose place Windows does not tell");
  });

  it("a launcher of the user's own in a wide folder: only what lies right beside it", () => {
    const home = tempDir();
    const own = launcherPrograms(touch(home, "mine.cmd", "@echo off\r\n\"C:\\Tools\\demo.exe\" %*\r\n"));
    assert.equal(own(program(join(home, "demo.exe"))), true);
    assert.equal(own(program(join(home, "AppData", "Local", "Browser", "browser.exe"))), false);
  });

  it("follows the chain down to the first that is not its own, and is not misled by an id used twice", () => {
    const p = (pid, parent, started, name) => ({ pid, parent, started, name, path: "" });
    const own = ({ name }) => name !== "browser.exe";
    const root = new Map([[10, { started: 100, ended: Infinity }]]);
    const chain = launcherChain([
      p(13, 12, 130, "native.exe"), p(12, 10, 120, "node.exe"),     // in any order
      p(14, 13, 140, "browser.exe"), p(15, 14, 150, "node.exe"),    // what a browser starts is the browser's
      p(16, 10, 90, "node.exe"),                                    // older than the launcher: its parent was another process 10
      p(17, 99, 160, "node.exe"), p(10, 1, 100, "cmd.exe")
    ], root, own);
    assert.deepEqual(chain.map(x => x.pid), [12, 13]);

    // The launcher ended at 200, and 10 is some other process since.
    const gone = new Map([[10, { started: 100, ended: 200 }]]);
    assert.deepEqual(launcherChain([p(10, 1, 300, "other.exe"), p(20, 10, 310, "node.exe"), p(21, 10, 199, "node.exe")], gone, own).map(x => x.pid), [21]);
  });
});

describe("defaultCliDirs(\"claude\"): where Claude Code's installers put it", () => {
  it("the native installer's ~/.local/bin comes first", () => {
    assert.equal(defaultCliDirs("claude")[0], join(homedir(), ".local", "bin"));
  });

  it("on Windows, also WinGet's links folder (winget install Anthropic.ClaudeCode) and npm's global folder", { skip: !onWindows && "Windows only" }, () => {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    const dirs = defaultCliDirs("claude");
    assert.ok(dirs.includes(join(localApp, "Microsoft", "WinGet", "Links")), dirs.join("\n"));
    assert.ok(dirs.includes(join(appData, "npm")), dirs.join("\n"));
  });
});

describe("defaultCliDirs(\"codex\"): where Codex's installers put it", () => {
  it("on Windows its own installer's folder comes first, then npm's", { skip: !onWindows && "Windows only" }, () => {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    const dirs = defaultCliDirs("codex");
    assert.equal(dirs[0], join(localApp, "Programs", "OpenAI", "Codex", "bin"));
    assert.ok(dirs.includes(join(appData, "npm")), dirs.join("\n"));
  });
});

describe("cleanEnv", () => {
  it("removes requested keys and adds extras without touching process.env", () => {
    const before = process.env.PATH;
    const e = cleanEnv(["PATH"], { EXTRA_TEST_VAR: "1" });
    assert.equal(e.PATH, undefined);
    assert.equal(e.EXTRA_TEST_VAR, "1");
    assert.equal(process.env.PATH, before);
  });

  it("on Windows a differently-cased key is removed too", () => {
    const e = cleanEnv(["ANTHROPIC_API_KEY"], { Anthropic_Api_Key: "sk-should-go" }, { platform: "win32" });
    assert.deepEqual(Object.keys(e).filter(k => k.toUpperCase() === "ANTHROPIC_API_KEY"), []);
    // On macOS/Linux names are case-sensitive, so a different spelling is a different variable.
    const posix = cleanEnv(["ANTHROPIC_API_KEY"], { Anthropic_Api_Key: "kept" }, { platform: "linux" });
    assert.equal(posix.Anthropic_Api_Key, "kept");
  });

  it("on Windows an extra spelled differently REPLACES the inherited variable instead of sitting beside it", () => {
    // Windows has one variable per name whatever its case ("Path" is PATH).
    // Two spellings in the object handed to spawn leave it undefined which
    // one the child sees.
    const inherited = Object.keys(process.env).find(k => k.toUpperCase() === "PATH");
    assert.ok(inherited, "this process has a PATH");
    const other = inherited === "PATH" ? "Path" : "PATH";
    const e = cleanEnv([], { [other]: "C:\\only-this" }, { platform: "win32" });
    assert.deepEqual(Object.keys(e).filter(k => k.toUpperCase() === "PATH"), [other]);
    assert.equal(e[other], "C:\\only-this");
    // macOS/Linux: two spellings are two variables.
    const posix = cleanEnv([], { [other]: "x" }, { platform: "linux" });
    assert.deepEqual(Object.keys(posix).filter(k => k.toUpperCase() === "PATH").sort(), [inherited, other].sort());
  });
});
