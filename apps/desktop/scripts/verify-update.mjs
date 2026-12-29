#!/usr/bin/env node
// Proves the desktop app's self-update end to end, on update test builds
// (scripts/build.mjs --update-test), never on Job Hound itself, and prints one
// line per check: "ok", "FAILED" (and why) or "not checked" (and why).
//
//   node apps/desktop/scripts/verify-update.mjs [options]
//
//   --old <folder> --new <folder>
//                     reuse two test builds made with build.mjs --update-test
//                     --out <folder> (the same --update-port and --key-dir;
//                     the old one the lower version; both built from a source
//                     whose server says health API 2 and lets in only callers
//                     that carry its key, as this script's requests do: an
//                     older build cannot be used). Without them both are
//                     built first: 0.9.1 and 0.9.2, with a throwaway key in
//                     the temporary folder (about 4 minutes for the first,
//                     which compiles every crate in src-tauri/target/update-test,
//                     and 2 to 3 for the second)
//   --key-dir <folder>  with --old and --new: the key they were signed with,
//                     for the check that a failed installer starts the old
//                     version again (not checked without it)
//   --keep           keep the temporary folder
//
// What it does, in a new temporary folder:
//   1. Refuses when an update test build is installed or running, or one of
//      its shortcuts exists. Job Hound itself is never installed, started or
//      looked into: the test builds are another product ("Job Hound Update
//      Test", com.jobhound.desktop.updatetest), and every run of the program
//      gets its own data, settings, log, download and temporary folders
//      (JOB_HOUND_DATA_DIR, JOB_HOUND_DESKTOP_CONFIG_DIR, JOB_HOUND_DESKTOP_LOG_DIR,
//      JOB_HOUND_DESKTOP_DOWNLOAD_DIR, TEMP) and a free port other than 8787;
//      a downloaded update waits in <its config folder>\updates.
//   2. Installs the older build silently into the temporary folder.
//   3. Serves latest.json and installers from http://127.0.0.1:<port>/ (the
//      address the builds were made with) and runs the installed program in
//      turns: an offer of its own version (nothing is downloaded), a tampered
//      installer and one signed for another version (both refused, the old
//      version keeps running), Update automatically off (no timed check; the
//      page's and the tray menu's Check for updates still work; the update shows
//      as a card in the page; Later keeps the old version and puts "Restart
//      to update to <v>" in the tray menu), a start in the tray only (the card
//      waits for the window), a page that cannot show the card (the question
//      instead) with a running task (the quit question; Keep running cancels
//      the update), an installer that fails (the old version starts again and
//      says so in its log), and Restart now (the server is gone before the
//      installer runs, the new version starts by itself and its server says
//      the new version, the roles added before are still there, and the file
//      only the old version's server folder had is gone: an update replaces
//      the server folder, it does not copy over it).
//   4. Uninstalls the test program, removes what the install left (its key
//      in HKCU\Software\jobhound, empty profile folders) and ends everything
//      it started.
//
// The tray menu is opened the way a right click opens it (the tray icon's own
// message), its items are read from the open menu, and an item is picked with
// the message a click on it sends; "Start when I sign in" is never picked. The program's notices appear on screen as they would for a
// user; the check reads them from the program's log. The failing installer
// is a copy of Windows' where.exe, which shows a console window for a moment.
//
// Exit code: 0 when every check passed, 1 when one failed, 2 when it refused
// to start. Windows only, like the update itself for now.
import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright-core";

import { UPDATE_TEST } from "./build.mjs";
import { cleanEnv, freePort, programHeader } from "./lib/check.mjs";
import { signFile } from "./lib/sign.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, "..");
const REPO = path.resolve(DESKTOP, "..", "..");
const REAL = JSON.parse(fs.readFileSync(path.join(DESKTOP, "src-tauri", "tauri.conf.json"), "utf8"));
const PRODUCT = UPDATE_TEST.productName;
const IDENTIFIER = UPDATE_TEST.identifier;
const BINARY = "job-hound-desktop.exe";
const OLD_VERSION = "0.9.1";
const NEW_VERSION = "0.9.2";
/** What the failing installer and the misnamed offer announce. */
const OTHER_VERSION = "0.9.3";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 23);
const say = text => console.log(`[${stamp()}] ${scrub(text)}`);

// ---------- options ----------

function parseOptions(argv) {
  const o = { old: "", new: "", keyDir: "", keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a folder after it.`);
      return path.resolve(v);
    };
    if (a === "--old") o.old = value();
    else if (a === "--new") o.new = value();
    else if (a === "--key-dir") o.keyDir = value();
    else if (a === "--keep") o.keep = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`Unknown option ${a}. See the top of scripts/verify-update.mjs.`);
  }
  if (!!o.old !== !!o.new) throw new Error("Give both --old and --new, or neither (then both are built).");
  if (o.keyDir && !o.old) throw new Error("--key-dir goes with --old and --new.");
  return o;
}

// ---------- what was checked ----------

const results = [];
const PLAN = [];
const plan = (...names) => { for (const n of names) if (!PLAN.includes(n)) PLAN.push(n); };

function record(status, name, detail) {
  if (results.some(r => r.name === name)) return;
  results.push({ status, name, detail });
  const label = status === "ok" ? "ok         " : status === "FAILED" ? "FAILED     " : "not checked";
  console.log(scrub(`${label}  ${name}${detail ? ` — ${detail}` : ""}`));
}
const ok = (name, detail) => record("ok", name, detail);
const failed = (name, detail) => record("FAILED", name, detail);
const notChecked = (name, detail) => record("not checked", name, detail);
const verdict = (name, good, detail) => (good ? ok : failed)(name, detail);

async function check(name, fn) {
  plan(name);
  try { await fn(); }
  catch (e) { failed(name, `threw: ${e?.message || e}`); }
  if (!results.some(r => r.name === name)) failed(name, "no verdict was recorded");
}

const C = {
  install: "the older test build installs silently into a temporary folder",
  same: "an offer of the version already running: nothing is downloaded",
  tampered: "a tampered installer is refused (its signature does not match) and the old version keeps running",
  misnamed: "an installer signed for another version than latest.json announces is refused",
  autoOff: "Update automatically off: no timed check",
  trayItems: "the tray menu has Update automatically and Check for updates",
  manual: "Check for updates finds the update, downloads it, checks its signature and shows the card in the app's page",
  later: "Later keeps the old version running and puts \u201cRestart to update to <version>\u201d in the tray menu",
  pageCheck: "the page's own Check for updates asks for latest.json and says in the page that this is the newest",
  once: "after Later the page loaded again shows no card; a second Check for updates shows it again, and no question comes",
  autoOn: "Update automatically can be switched on again from the tray menu",
  hidden: "started in the tray only: nothing comes up until the window is opened, then the page shows the card",
  connected: "connected to a main computer: its page is told this program's version; the update for this computer comes first, and after Later the card says the main computer is behind",
  busy: "a page that cannot show the card (a stand-in server's): the question comes instead; with a running task Restart now asks the quit question first, and Keep running cancels the update",
  fails: "an installer that fails: the old version starts again by itself and says so in its log",
  restart: "Restart now: the server is stopped and gone before the installer runs",
  newStarts: "the new version starts by itself, and its server reports the new version",
  stale: "the update replaces the server folder: a file only the old version shipped is gone",
  kept: "the roles added before the update are still there, and the program says it was updated",
  uninstall: "uninstalling removes the test program, its shortcuts and its uninstall entry"
};

// ---------- small helpers ----------

async function waitFor(fn, ms, every = 100) {
  const t = Date.now();
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return { value: v, ms: Date.now() - t };
    if (Date.now() - t > ms) return null;
    await sleep(every);
  }
}

/**
 * GET /api/health. With `data` (the run's data folder) it sends the header
 * made from that folder's key and run.json, so the run's own server gives the
 * full answer (its version, its data folder, its tasks); a caller without it
 * gets the short answer, which names no version. A stand-in, or a server
 * still starting, gets no header and gives what it gives.
 */
async function health(port, { ms = 1500, data = "" } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: data ? programHeader(data, port) : {}, signal: AbortSignal.timeout(ms) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return null;
  }
}
const isJobHound = h => h?.status === 200 && h.body?.app === "job-hound" && h.body?.api === 2;
/** The run's server answering as Job Hound, and as `version` when one is given. */
const answersWith = (r, version, ms = 60000) => waitFor(async () => {
  const h = await health(r.port, { data: r.data });
  return isJobHound(h) && (!version || h.body.version === version) ? h : null;
}, ms, 250);

/** A request to the run's own server, as this account's program: with the header made from its data folder. */
async function api(r, pathname, { method = "GET", body } = {}) {
  const res = await fetch(`http://127.0.0.1:${r.port}${pathname}`, {
    method,
    headers: { ...programHeader(r.data, r.port), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${pathname}: HTTP ${res.status} ${data?.error || ""}`);
  return data;
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function run(file, args, opts = {}) {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}
const taskkill = (pid, tree = false) => run("taskkill.exe", ["/F", ...(tree ? ["/T"] : []), "/PID", String(pid)]);
const readText = file => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const readJsonFile = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function rmrf(dir) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return true; }
    catch { /* a process may still hold a file for a moment */ }
    const until = Date.now() + 500;
    while (Date.now() < until) { /* wait */ }
  }
  return !fs.existsSync(dir);
}

// What a printed line must not show: the Windows user name, the computer's
// name, and a one-time link that lets a browser in (written /open/…).
const PRIVATE_WORDS = [...new Set([os.userInfo().username, os.hostname()].filter(w => w && w.length >= 3))];
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function scrub(text) {
  const s = String(text).replace(/\/open\/[^\s"'<>)\]]+/g, "/open/…");
  return PRIVATE_WORDS.length ? s.replace(new RegExp(`\\b(?:${PRIVATE_WORDS.map(escapeRe).join("|")})\\b`, "gi"), "<user>") : s;
}

// ---------- the Windows helper ----------
// One PowerShell process, one JSON request per line on its stdin, one JSON
// answer per line on its stdout (as in verify.mjs, with the tray menu and the
// installer race added).

const PS_SCRIPT = String.raw`
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JhUpdateWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr m);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr m, uint item, StringBuilder s, int n, uint flags);
  [DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr m, uint item, uint flags);
  [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr m, int pos);
  // An open popup menu's items (its window answers MN_GETHMENU): text|checked|command id.
  public static List<string> MenuItems(IntPtr menuWindow) {
    var items = new List<string>();
    IntPtr m = SendMessage(menuWindow, 0x01E1, IntPtr.Zero, IntPtr.Zero);
    if (m == IntPtr.Zero) return items;
    int n = GetMenuItemCount(m);
    for (int i = 0; i < n; i++) {
      var t = new StringBuilder(256);
      GetMenuString(m, (uint)i, t, 256, 0x400);
      uint state = GetMenuState(m, (uint)i, 0x400);
      if ((state & 0x800) != 0) continue;
      items.Add(t.ToString() + "|" + (((state & 0x8) != 0) ? 1 : 0) + "|" + GetMenuItemID(m, i));
    }
    return items;
  }
  public static List<string> List(uint want) {
    var found = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == want) {
        var t = new StringBuilder(512); GetWindowText(h, t, 512);
        var c = new StringBuilder(256); GetClassName(h, c, 256);
        found.Add(h.ToInt64() + "|" + (IsWindowVisible(h) ? 1 : 0) + "|" + c.ToString() + "|" + t.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
function New-Cond($prop, $value) { return New-Object System.Windows.Automation.PropertyCondition($prop, $value) }
function Get-Windows([uint32]$procId) {
  return @([JhUpdateWin]::List($procId) | ForEach-Object {
    $p = $_.Split("|", 4)
    [pscustomobject]@{ hwnd = [long]$p[0]; visible = ($p[1] -eq "1"); cls = $p[2]; title = $p[3] }
  })
}
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $req = ConvertFrom-Json $line
    $out = $null
    switch ($req.op) {
      "windows" { $out = Get-Windows ([uint32]$req.pid) }
      "findclass" { $out = ([JhUpdateWin]::FindWindow([string]$req.cls, [NullString]::Value) -ne [IntPtr]::Zero) }
      "post" { $out = [JhUpdateWin]::PostMessage([IntPtr][long]$req.hwnd, [uint32]$req.msg, [IntPtr][long]$req.wparam, [IntPtr]::Zero) }
      "procs" {
        $out = @(Get-CimInstance Win32_Process | ForEach-Object {
          [pscustomobject]@{ pid = [long]$_.ProcessId; ppid = [long]$_.ParentProcessId; name = [string]$_.Name; path = [string]$_.ExecutablePath }
        })
      }
      "texts" {
        $el = $A::FromHandle([IntPtr][long]$req.hwnd)
        $out = @($el.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
      }
      "press" {
        # A task dialog's buttons show in UI Automation as panes over their own
        # button windows (class Button), with no Invoke: those get BM_CLICK.
        $el = $A::FromHandle([IntPtr][long]$req.hwnd)
        $how = $null
        foreach ($c in $el.FindAll($TS::Descendants, (New-Cond $A::NameProperty ([string]$req.name)))) {
          $p = $null
          if ($c.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
            try { $p.Invoke() } catch [System.Windows.Automation.ElementNotAvailableException] { }
            $how = "invoked"; break
          }
          $h = $c.Current.NativeWindowHandle
          if ($h -ne 0 -and $c.Current.ClassName -like "*Button*") {
            [void][JhUpdateWin]::PostMessage([IntPtr][long]$h, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
            $how = "clicked"; break
          }
        }
        $out = @{ found = ($null -ne $how); how = $how }
      }
      "traymenu" {
        # The tray icon's menu, opened as a right click opens it: tray-icon's
        # own callback message (WM_USER + 5002 = 6002) with WM_RBUTTONUP. Its
        # items are read from the open menu (MN_GETHMENU), the menu is closed
        # (Escape, then WM_CANCELMODE to its owner), and an item is picked by
        # sending its owner the WM_COMMAND a click on it sends.
        $tray = [IntPtr][long]$req.tray
        [void][JhUpdateWin]::PostMessage($tray, 6002, [IntPtr]::Zero, [IntPtr]0x0205)
        $menu = $null
        for ($i = 0; $i -lt 50 -and $null -eq $menu; $i++) {
          Start-Sleep -Milliseconds 100
          $menu = Get-Windows ([uint32]$req.pid) | Where-Object { $_.visible -and $_.cls -eq "#32768" } | Select-Object -First 1
        }
        if ($null -eq $menu) { $out = @{ opened = $false } }
        else {
          Start-Sleep -Milliseconds 200
          $items = @([JhUpdateWin]::MenuItems([IntPtr][long]$menu.hwnd) | ForEach-Object { $p = $_.Split("|"); [pscustomobject]@{ text = $p[0]; checked = ($p[1] -eq "1"); id = [long]$p[2] } })
          [void][JhUpdateWin]::PostMessage([IntPtr][long]$menu.hwnd, 0x0100, [IntPtr]0x1B, [IntPtr]::Zero)
          Start-Sleep -Milliseconds 300
          if (@(Get-Windows ([uint32]$req.pid) | Where-Object { $_.visible -and $_.cls -eq "#32768" }).Count -gt 0) {
            [void][JhUpdateWin]::PostMessage($tray, 0x001F, [IntPtr]::Zero, [IntPtr]::Zero)
            Start-Sleep -Milliseconds 300
          }
          $open = @(Get-Windows ([uint32]$req.pid) | Where-Object { $_.visible -and $_.cls -eq "#32768" }).Count -gt 0
          $picked = $false
          if ($req.pick) {
            $it = $items | Where-Object { $_.text -eq [string]$req.pick } | Select-Object -First 1
            if ($null -ne $it -and $it.id -gt 0) { $picked = [JhUpdateWin]::PostMessage($tray, 0x0111, [IntPtr][long]$it.id, [IntPtr]::Zero) }
          }
          $out = @{ opened = $true; items = @($items | ForEach-Object { $_.text }); checked = @($items | Where-Object { $_.checked } | ForEach-Object { $_.text }); picked = $picked; stillOpen = $open }
        }
      }
      "race" {
        # Waits for the downloaded installer to run (a process of its name
        # whose program is in $req.dir), then says which of $req.pids still run
        # and what else runs from the install folder at that moment.
        $sw = [Diagnostics.Stopwatch]::StartNew()
        $seen = $null
        while ($sw.ElapsedMilliseconds -lt [int]$req.ms -and $null -eq $seen) {
          $seen = Get-Process -Name ([string]$req.name) -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith([string]$req.dir, [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1
          if ($null -eq $seen) { Start-Sleep -Milliseconds 30 }
        }
        if ($null -eq $seen) { $out = @{ seen = $false; ms = $sw.ElapsedMilliseconds } }
        else {
          $at = $sw.ElapsedMilliseconds
          $still = @($req.pids | Where-Object { $null -ne (Get-Process -Id ([int]$_) -ErrorAction SilentlyContinue) })
          $inInstall = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith([string]$req.install, [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { [string]$_.Name + " (pid " + $_.ProcessId + ")" })
          $out = @{ seen = $true; ms = $at; pid = $seen.Id; still = $still; inInstall = $inInstall }
        }
      }
      "regkey" { $out = Test-Path -LiteralPath ("Registry::" + [string]$req.key) }
      "regget" {
        $item = Get-ItemProperty -LiteralPath ("Registry::" + [string]$req.key) -ErrorAction SilentlyContinue
        if ($null -ne $item) { $out = [string]$item.([string]$req.name) } else { $out = $null }
      }
      "regdropinstall" {
        # The installer's own key (its default value is the install folder),
        # only when that folder is under $req.prefix, then its parent if empty.
        $key = "Registry::" + [string]$req.key
        $item = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
        $out = $false
        if ($null -ne $item -and ([string]$item.'(default)').StartsWith([string]$req.prefix, [StringComparison]::OrdinalIgnoreCase)) {
          Remove-Item -LiteralPath $key -Recurse -Force
          $parent = Get-Item -LiteralPath ("Registry::" + [string]$req.parent) -ErrorAction SilentlyContinue
          if ($null -ne $parent -and $parent.SubKeyCount -eq 0 -and $parent.ValueCount -eq 0) { Remove-Item -LiteralPath $parent.PSPath -Force }
          $out = $true
        }
      }
      "folders" { $out = @{ desktop = [Environment]::GetFolderPath("Desktop"); programs = [Environment]::GetFolderPath("Programs") } }
      default { throw ("unknown request " + $req.op) }
    }
    $json = ConvertTo-Json -InputObject @{ ok = $true; value = $out } -Compress -Depth 6
  } catch {
    $json = ConvertTo-Json -InputObject @{ ok = $false; error = [string]$_.Exception.Message } -Compress
  }
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}
`;

class WinHelper {
  constructor(file) {
    fs.writeFileSync(file, PS_SCRIPT, "utf8");
    this.proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.waiting = [];
    this.buf = "";
    this.err = "";
    this.chain = Promise.resolve();
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", d => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        const w = this.waiting.shift();
        if (w) w(line);
      }
    });
    this.proc.stderr.on("data", d => { this.err = (this.err + d).slice(-4000); });
    this.proc.stdin.on("error", () => {});
    this.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`the PowerShell helper did not start: ${this.err}`)), 60000);
      this.waiting.push(() => { clearTimeout(t); resolve(); });
    });
  }

  call(op, args = {}, ms = 60000) {
    const next = this.chain.then(async () => {
      await this.ready;
      const answer = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`the PowerShell helper did not answer "${op}"`)), ms);
        this.waiting.push(line => { clearTimeout(t); resolve(line); });
      });
      this.proc.stdin.write(JSON.stringify({ op, ...args }) + "\n");
      const r = JSON.parse(await answer);
      if (!r.ok) throw new Error(r.error);
      return r.value;
    });
    this.chain = next.catch(() => {});
    return next;
  }

  close() {
    try { this.proc.stdin.end(); } catch { /* gone */ }
    setTimeout(() => { if (this.proc.exitCode === null) this.proc.kill(); }, 3000).unref();
  }
}

let win = null;
const asList = v => (Array.isArray(v) ? v : v ? [v] : []);
const windowsOf = async pid => asList(await win.call("windows", { pid }));
const processes = async () => asList(await win.call("procs"));
const dialogOf = async pid => (await windowsOf(pid)).find(w => w.visible && w.cls === "#32770") || null;
const waitDialog = (pid, ms) => waitFor(() => dialogOf(pid), ms, 250);
const trayWindow = async pid => (await windowsOf(pid)).find(w => w.cls === "tray_icon_app") || null;

/** The tray menu's items, and one picked by name if `pick`. */
async function trayMenu(pid, pick = "") {
  const tray = await waitFor(() => trayWindow(pid), 10000, 250);
  if (!tray) return { opened: false, items: [], why: "the program has no tray window" };
  const v = await win.call("traymenu", { pid, tray: tray.value.hwnd, pick });
  return { ...v, items: asList(v?.items), checked: asList(v?.checked) };
}

// ---------- the update server ----------
// latest.json as a release's would be (the format of tauri-plugin-updater's
// static JSON), and the installers, from memory.

function updateServer(port) {
  const s = { offer: null, requests: [], port };
  s.serve = ({ version, bytes, signature, name }) => { s.offer = { version, bytes, signature, name }; };
  s.stop = () => { s.offer = null; };
  s.asked = (since, what = "/latest.json") => s.requests.filter(r => r.at >= since && r.path === what).length;
  s.downloads = since => s.requests.filter(r => r.at >= since && r.path.startsWith("/files/")).length;
  s.server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    s.requests.push({ at: Date.now(), path: url.pathname });
    const o = s.offer;
    if (url.pathname === "/latest.json" && o) {
      const body = JSON.stringify({
        version: o.version,
        notes: "An update test (scripts/verify-update.mjs).",
        pub_date: new Date().toISOString(),
        platforms: { "windows-x86_64": { signature: o.signature, url: `http://127.0.0.1:${port}/files/${encodeURIComponent(o.name)}` } }
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
      return;
    }
    if (o && url.pathname === `/files/${encodeURIComponent(o.name)}`) {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": o.bytes.length });
      res.end(o.bytes);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not here\n");
  });
  return new Promise((resolve, reject) => {
    s.server.once("error", reject);
    s.server.listen({ host: "127.0.0.1", port }, () => resolve(s));
  });
}

// ---------- the builds ----------

/** A test build's folder (build.mjs --out): its marker, installer and signature. Refuses anything else. */
function readBuild(dir) {
  const marker = readJsonFile(path.join(dir, UPDATE_TEST.markerFile));
  if (!marker?.updateTest || marker.identifier !== IDENTIFIER || marker.productName !== PRODUCT) {
    throw new Error(`${dir} holds no update test build (no ${UPDATE_TEST.markerFile} naming ${IDENTIFIER}). This check installs update test builds only.`);
  }
  const installer = path.join(dir, marker.installer);
  const sig = path.join(dir, marker.signature);
  if (!path.basename(installer).startsWith(`${PRODUCT}_`) || !fs.existsSync(installer) || !fs.existsSync(sig)) {
    throw new Error(`${dir}: its installer or signature is missing.`);
  }
  const port = Number(new URL(marker.endpoint).port);
  return { dir, version: marker.version, installer, signature: readText(sig).trim(), port, endpoint: marker.endpoint };
}

function build(version, port, keyDir, out, logFile) {
  say(`building the update test build ${version} (its log: ${logFile})`);
  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(HERE, "build.mjs"), "--update-test", "--version", version, "--update-port", String(port), "--key-dir", keyDir, "--out", out], {
    cwd: DESKTOP, encoding: "utf8", maxBuffer: 64 * 1024 * 1024
  });
  fs.writeFileSync(logFile, `${r.stdout || ""}\n${r.stderr || ""}`);
  if (r.status !== 0) throw new Error(`build.mjs --update-test --version ${version} failed (exit ${r.status}); see ${logFile}`);
  say(`built ${version} in ${Math.round((Date.now() - t) / 1000)} s`);
}

/** An installer that fails: Windows' where.exe (a program that exits with 2 on the installer's options), signed as OTHER_VERSION. */
function failingInstaller(keyDir, dir) {
  const file = path.join(dir, "fails-setup.exe");
  fs.copyFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "where.exe"), file);
  // Signed as release.mjs signs, with the throwaway key only: signFile gives the signer no other signing variable.
  const signing = { keyPath: path.join(keyDir, "update-test.key"), password: readText(path.join(keyDir, "update-test.password")) };
  const r = signFile({ file, version: OTHER_VERSION, signing, env: cleanEnv(process.env) });
  if (!r.ok) throw new Error(r.problem);
  return { bytes: fs.readFileSync(file), signature: readText(`${file}.sig`).trim(), name: "fails-setup.exe" };
}

// ---------- the program ----------

let TEMP = "";
let INSTALL = "";
let EXE = "";
const started = new Set();
let server = null;
let OLD = null;
let NEW = null;

/** A run's own folders and environment. */
async function newRun(name) {
  const base = path.join(TEMP, "runs", name);
  const r = { name, base };
  for (const k of ["data", "config", "logs", "downloads", "tmp"]) {
    r[k] = path.join(base, k);
    fs.mkdirSync(r[k], { recursive: true });
  }
  r.port = await freePort();
  r.cdp = await freePort();
  r.env = cleanEnv(process.env, REPO);
  for (const k of Object.keys(r.env)) if (/^(WEBVIEW2_|TAURI_)/i.test(k) || /^(TEMP|TMP)$/i.test(k)) delete r.env[k];
  Object.assign(r.env, {
    JOB_HOUND_DATA_DIR: r.data,
    JOB_HOUND_DESKTOP_CONFIG_DIR: r.config,
    JOB_HOUND_DESKTOP_LOG_DIR: r.logs,
    JOB_HOUND_DESKTOP_DOWNLOAD_DIR: r.downloads,
    JOB_HOUND_PORT: String(r.port),
    // The installer unpacks here.
    TEMP: r.tmp,
    TMP: r.tmp,
    // The app's page is read and pressed through the web view's debugging port (as verify.mjs does).
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${r.cdp}`
  });
  r.log = () => readText(path.join(r.logs, "desktop.log"));
  r.has = text => r.log().includes(text);
  r.count = text => r.log().split("\n").filter(l => l.includes(text)).length;
  // The download waits in <config>\updates when JOB_HOUND_DESKTOP_CONFIG_DIR is set (never in TEMP,
  // where anything can be dropped beside it; update::updates_dir).
  r.downloadDir = path.join(r.config, "updates");
  return r;
}

function startProgram(r, args = []) {
  const child = spawn(EXE, args, { env: r.env, stdio: "ignore", windowsHide: false });
  started.add(child);
  child.done = new Promise(resolve => {
    child.once("exit", code => resolve({ code }));
    child.once("error", err => resolve({ code: null, error: err.message }));
  });
  child.exited = () => child.exitCode !== null || child.signalCode !== null;
  return child;
}

async function waitExit(child, ms) {
  const r = await Promise.race([child.done, sleep(ms).then(() => null)]);
  return r;
}

/** The installed program's processes (the shell), by path. */
async function shellPids() {
  return (await processes()).filter(p => p.path && samePath(p.path, EXE)).map(p => p.pid);
}

/** Do `fn` with the app's page of a run, over a connection made for it; null without a page. */
async function inPage(r, fn, at = `http://127.0.0.1:${r.port}/`) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${r.cdp}`, { timeout: 5000 });
  try {
    const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith(at));
    return page ? await fn(page) : null;
  } finally { await browser.close().catch(() => {}); }
}
const cardText = page => page.evaluate(() => {
  const card = document.getElementById("appupdate");
  return card && !card.hidden && card.getClientRects().length ? card.innerText.replace(/\s+/g, " ").trim() : "";
});
/** Wait for the update card in the page; → its text or "". */
const waitCard = async (r, ms) => (await waitFor(() => inPage(r, cardText), ms, 500))?.value || "";
/** Press a button of the card, or the link at the foot; the press is made after the answer, since a restart ends the page. */
const pressInPage = (r, selector) => inPage(r, page => page.evaluate(s => {
  const el = document.querySelector(s);
  if (!el || el.disabled || !el.getClientRects().length) return false;
  setTimeout(() => el.click(), 50);
  return true;
}, selector));
const RESTART_NOW = '#appupdate [data-update="restart"]';
const LATER = '#appupdate [data-update="later"]';

/** Quit every copy of the installed program: --quit, the quit question answered Quit if it comes, then taskkill. */
async function quitAll(r) {
  const pids = await shellPids();
  if (!pids.length) return;
  const q = startProgram(r, ["--quit"]);
  await waitExit(q, 10000);
  for (const pid of pids) {
    const d = await waitDialog(pid, 1500);
    if (d) await win.call("press", { hwnd: d.value.hwnd, name: "Quit" });
  }
  const gone = await waitFor(async () => !(await shellPids()).length, 15000, 300);
  if (!gone) for (const pid of await shellPids()) await taskkill(pid, true);
}

/**
 * A stand-in server that reports a running task (as verify.mjs's "busy" one):
 * health API 2, and the one-time links the program sends its window to
 * (/open and /open/<ticket>) answered with a 303 to the start, checking no
 * ticket and needing no key file.
 */
function busyStandIn(r) {
  const dir = path.join(r.base, "stand-in-busy");
  fs.mkdirSync(path.join(dir, "apps", "server", "src"), { recursive: true });
  try { fs.linkSync(path.join(INSTALL, "server", "node.exe"), path.join(dir, "node.exe")); }
  catch { fs.copyFileSync(path.join(INSTALL, "server", "node.exe"), path.join(dir, "node.exe")); }
  fs.writeFileSync(path.join(dir, "apps", "server", "src", "index.mjs"), `import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const port = Number(process.env.JOB_HOUND_PORT);
const secret = crypto.randomBytes(32).toString("hex");
const proof = n => (/^[0-9a-fA-F]{32,128}$/.test(n || "") ? crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(n, "ascii").digest("hex") : undefined);
http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, app: "job-hound", api: 2, version: "stand-in", tasks: { running: 1, waiting: 0 }, proof: proof(url.searchParams.get("proof")) }));
    return;
  }
  if (url.pathname === "/open" || url.pathname.startsWith("/open/")) {
    res.writeHead(303, { Location: "http://127.0.0.1:" + port + "/", "Cache-Control": "no-store" });
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<!doctype html><meta charset=utf-8><title>Job Hound</title><p>A stand-in server (scripts/verify-update.mjs) with a task running.");
}).listen(port, "127.0.0.1", () => {
  fs.writeFileSync(path.join(process.env.JOB_HOUND_DATA_DIR, "run.json"), JSON.stringify({ port, pid: process.pid, secret, startedAt: new Date().toISOString() }));
});
const bye = () => process.exit(0);
process.stdin.on("end", bye);
process.stdin.on("close", bye);
process.stdin.resume();
`);
  return dir;
}

const offerOf = (b, version = b.version) => ({ version, bytes: fs.readFileSync(b.installer), signature: b.signature, name: path.basename(b.installer) });

/** Wait for a line in the run's log; → its text or null. */
const logLine = (r, text, ms) => waitFor(() => r.log().split("\n").find(l => l.includes(text)) || null, ms, 250);

// ---------- the runs ----------

/** Offers that are refused or not needed: each a short run started in the tray only, with the timed check five seconds after start. */
async function refusalRuns() {
  plan(C.same, C.tampered, C.misnamed);
  const cases = [
    {
      name: C.same, run: "same", offer: () => offerOf(OLD),
      wait: `this is ${OLD.version}, the newest (latest.json offers ${OLD.version})`,
      judge: (r, since) => ({ good: server.downloads(since) === 0, detail: `no download asked for (${server.downloads(since)} requests for the installer)` })
    },
    {
      name: C.tampered, run: "tampered",
      offer: () => {
        const o = offerOf(NEW);
        const bytes = Buffer.from(o.bytes);
        // One byte changed past the program header: still "MZ", still the same size.
        const at = Math.floor(bytes.length / 2);
        bytes[at] ^= 0xff;
        return { ...o, bytes };
      },
      wait: `update ${NEW.version}: refused: its signature does not match`
    },
    {
      name: C.misnamed, run: "misnamed", offer: () => offerOf(NEW, OTHER_VERSION),
      wait: `update ${OTHER_VERSION}: refused: it was signed as version ${NEW.version}, but latest.json announced it as ${OTHER_VERSION}`
    }
  ];
  for (const c of cases) {
    const r = await newRun(c.run);
    server.serve(c.offer());
    const since = Date.now();
    const shell = startProgram(r, ["--hidden"]);
    try {
      await check(c.name, async () => {
        const up = await answersWith(r, OLD.version);
        if (!up) return failed(c.name, "the old version's server did not answer");
        const line = (await logLine(r, c.wait, 45000))?.value;
        if (!line) return failed(c.name, `the log never said "${c.wait}"; its update lines: ${updateLines(r)}`);
        await sleep(2500);
        const still = !shell.exited() && (await health(r.port, { data: r.data }))?.body?.version === OLD.version;
        const dialog = await dialogOf(shell.pid);
        const saved = fs.existsSync(r.downloadDir) ? fs.readdirSync(r.downloadDir) : [];
        const extra = c.judge ? c.judge(r, since) : { good: true, detail: "" };
        verdict(c.name, still && !dialog && !saved.length && extra.good,
          `log: "${line.replace(/^\S+\s+/, "").trim()}"; ${OLD.version} still running and answering: ${still}; a question shown: ${!!dialog}; installer kept: ${saved.length ? saved.join(", ") : "none"}${extra.detail ? `; ${extra.detail}` : ""}`);
      });
    } finally {
      server.stop();
      await quitAll(r);
    }
  }
}

const updateLines = r => r.log().split("\n").filter(l => /update|Update/.test(l)).map(l => l.replace(/^\S+\s+/, "").trim()).slice(-6).join(" | ") || "none";

/** Update automatically off; then the tray menu's Check for updates, Later, the tray item, a second check, and switching it on again. */
async function autoOffRun() {
  plan(C.autoOff, C.trayItems, C.pageCheck, C.manual, C.later, C.once, C.autoOn);
  const r = await newRun("auto-off");
  fs.writeFileSync(path.join(r.config, "desktop.json"), JSON.stringify({ updates: false }, null, 2));
  server.serve(offerOf(NEW));
  const since = Date.now();
  const shell = startProgram(r);
  try {
    let up = null;
    await check(C.autoOff, async () => {
      up = await answersWith(r, OLD.version);
      if (!up) return failed(C.autoOff, "the old version's server did not answer");
      await addRoles(r); // so the first-run walk-through is not in front of the card
      const said = await logLine(r, "Update automatically is off: no timed checks", 10000);
      await inPage(r, page => page.reload());
      // The test build's first timed check would come five seconds after start.
      await sleep(15000);
      verdict(C.autoOff, !!said && server.asked(since) === 0,
        `log: ${said ? `"${said.value.replace(/^\S+\s+/, "").trim()}"` : "no line about it"}; latest.json asked for ${server.asked(since)} times in ${Math.round((Date.now() - since) / 1000)} s`);
    });
    if (!up) return;

    let menu = null;
    await check(C.trayItems, async () => {
      menu = await trayMenu(shell.pid);
      verdict(C.trayItems, menu.opened && menu.items.includes("Update automatically") && !menu.checked.includes("Update automatically") && menu.items.includes("Check for updates") && !menu.items.some(i => i.startsWith("Restart to update")),
        menu.opened ? `items: ${menu.items.join(", ")}; ticked: ${menu.checked.join(", ") || "none"}${menu.stillOpen ? " (the menu stayed open)" : ""}` : "the menu did not open");
    });
    if (!menu?.opened) return;

    await check(C.pageCheck, async () => {
      server.serve(offerOf(OLD));
      const before = Date.now();
      const pressed = await pressInPage(r, "#appupdatelink");
      const said = await waitFor(() => inPage(r, page => page.evaluate(() => { const t = document.getElementById("appupdatesaid").textContent; return t.includes("newest version") ? t : ""; })), 30000, 500);
      verdict(C.pageCheck, pressed && server.asked(before) > 0 && !!said && server.downloads(before) === 0,
        `the link ${pressed ? "pressed" : "not found"}; latest.json asked ${server.asked(before)} time(s); the page says: "${said?.value || "nothing"}"`);
      server.serve(offerOf(NEW));
    });

    let card = "";
    await check(C.manual, async () => {
      const before = Date.now();
      const picked = await trayMenu(shell.pid, "Check for updates");
      if (!picked.picked) return failed(C.manual, `Check for updates could not be picked (items: ${picked.items.join(", ")})`);
      const ready = await logLine(r, `update ${NEW.version}: downloaded, and its signature checked against this build's key`, 60000);
      card = await waitCard(r, 20000);
      const dialog = await dialogOf(shell.pid);
      verdict(C.manual, server.asked(before) > 0 && server.downloads(before) > 0 && !!ready && card.includes(`Job Hound ${NEW.version} is ready`) && card.includes("Restart now") && card.includes("Later") && !dialog && r.has("update check (asked for)"),
        `latest.json asked ${server.asked(before)} time(s), the installer ${server.downloads(before)}; log: ${ready ? "downloaded and signature checked" : "no download line"}; the card reads: "${card || "no card"}"; a question as well: ${!!dialog}`);
    });
    if (!card) return;

    await check(C.later, async () => {
      const pressed = await pressInPage(r, LATER);
      const gone = await waitFor(async () => (await inPage(r, cardText)) === "", 5000, 250);
      const menuNow = await trayMenu(shell.pid);
      const item = `Restart to update to ${NEW.version}`;
      const h = await health(r.port, { data: r.data });
      verdict(C.later, pressed && !!gone && menuNow.items.includes(item) && !shell.exited() && h?.body?.version === OLD.version,
        `Later ${pressed ? "pressed" : "not found"}; the card gone: ${!!gone}; tray menu: ${menuNow.items.join(", ")}; still ${h?.body?.version || "not answering"}`);
    });

    await check(C.once, async () => {
      const offers = r.count(`update ${NEW.version}: offered in the app's page`);
      await inPage(r, page => page.reload());
      await waitFor(() => r.count(`update ${NEW.version}: offered in the app's page`) > offers, 15000, 250);
      const early = await inPage(r, cardText);
      const link = await inPage(r, page => page.textContent("#appupdatelink"));
      const picked = await trayMenu(shell.pid, "Check for updates");
      const said = await logLine(r, `${NEW.version} is already downloaded and ready`, 30000);
      const again = await waitCard(r, 10000);
      const dialog = await waitDialog(shell.pid, 3000);
      verdict(C.once, early === "" && link === `Restart to update to ${NEW.version}` && picked.picked && !!said && again.includes(NEW.version) && !dialog,
        `after a reload: ${early ? `the card "${early}"` : "no card"}, the link reads "${link}"; second check ${picked.picked ? "picked" : "not picked"}: ${again ? "the card is back" : "no card"}; a question: ${!!dialog}`);
    });

    await check(C.autoOn, async () => {
      const picked = await trayMenu(shell.pid, "Update automatically");
      const said = await logLine(r, "Update automatically: on", 8000);
      const saved = readJsonFile(path.join(r.config, "desktop.json"));
      const after = await trayMenu(shell.pid);
      verdict(C.autoOn, picked.picked && !!said && saved?.updates !== false && after.checked.includes("Update automatically"),
        `${picked.picked ? "picked" : "not picked"}; log: ${said ? "Update automatically: on" : "nothing"}; desktop.json "updates": ${JSON.stringify(saved?.updates)}; ticked in the menu now: ${after.checked.join(", ") || "none"}`);
    });
  } finally {
    server.stop();
    await quitAll(r);
  }
}

/** Started in the tray only: the question waits for the window. */
async function hiddenRun() {
  plan(C.hidden);
  const r = await newRun("hidden");
  server.serve(offerOf(NEW));
  const shell = startProgram(r, ["--hidden"]);
  try {
    await check(C.hidden, async () => {
      if (!(await answersWith(r, OLD.version))) return failed(C.hidden, "the old version's server did not answer");
      await addRoles(r); // so the first-run walk-through is not in front of the card
      const waits = await logLine(r, "it is offered once the window is open", 60000);
      if (!waits) return failed(C.hidden, `the log never said the update waits for the window; its update lines: ${updateLines(r)}`);
      const early = await waitDialog(shell.pid, 5000);
      // A second copy without --hidden shows the window, as the Start menu does.
      const second = startProgram(r);
      await waitExit(second, 10000);
      const card = await waitCard(r, 20000);
      const dialog = await dialogOf(shell.pid);
      verdict(C.hidden, !early && card.includes(`Job Hound ${NEW.version} is ready`) && !dialog,
        `nothing while only in the tray: ${!early}; after the window was opened the card reads: "${card || "no card"}"; a question as well: ${!!dialog}`);
    });
  } finally {
    server.stop();
    await quitAll(r);
  }
}

/**
 * The window of a computer connected to another one: the page is that main
 * computer's (here the source tree's own server, on this computer's Tailscale
 * address, older than the test build), and still hears of this program.
 */
async function connectedRun() {
  plan(C.connected);
  const main = await newRun("main-computer");
  const there = spawn(process.execPath, [path.join(REPO, "apps/server/src/index.mjs"), "--port", String(main.port), "--data-dir", main.data, "--exit-with-parent"], { env: main.env, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const r = await newRun("connected");
  try {
    await check(C.connected, async () => {
      const up = await answersWith(main, "");
      if (!up) return failed(C.connected, "the main computer's server did not answer");
      const theirs = up.value.body.version;
      await addRoles(main);
      const remote = await api(main, "/api/remote", { method: "PUT", body: { enabled: true, bind: "tailscale" } });
      const address = remote.addresses.find(a => a.kind === "tailscale")?.address;
      if (!address || !remote.listening.includes(address)) return notChecked(C.connected, "needs a Tailscale address of this computer's, and there is none");
      const url = `http://${address}:${main.port}`;
      const atMain = fn => inPage(r, fn, `${url}/`);
      fs.writeFileSync(path.join(r.config, "desktop.json"), JSON.stringify({ connect: { url } }, null, 2));
      const { code } = await api(main, "/api/pair/start", { method: "POST" });
      server.serve(offerOf(NEW));
      startProgram(r);
      const paired = await waitFor(() => atMain(async page => {
        if (!new URL(page.url()).pathname.startsWith("/pair")) return !!(await page.$("#verline"));
        await page.fill("#code", code);
        await page.click("#pair");
        return false;
      }), 45000, 3000);
      if (!paired) return failed(C.connected, "the window was not let in by the main computer");
      const versions = () => atMain(page => page.evaluate(() => { const e = document.getElementById("verhere"); return e && !e.hidden ? e.textContent : ""; }));
      const both = (await waitFor(versions, 30000, 500))?.value || "";
      const offer = (await waitFor(async () => { const c = await atMain(cardText); return c?.includes(NEW.version) ? c : ""; }, 60000, 500))?.value || "";
      const later = await atMain(page => page.evaluate(s => { const b = document.querySelector(s); b?.click(); return !!b; }, LATER));
      const behind = (await waitFor(() => atMain(cardText), 5000, 250))?.value || "";
      verdict(C.connected, both.includes(`main computer ${theirs}, this computer ${OLD.version}`) && offer.includes(`${NEW.version} is ready for this computer`) && later && behind.includes("Your main computer needs an update") && behind.includes(theirs),
        `the foot reads "${both}"; the first card "${offer || "none"}"; after Later "${behind || "none"}"`);
    });
  } finally {
    server.stop();
    await quitAll(r);
    there.stdin.end();
    if (!(await Promise.race([new Promise(done => there.once("exit", () => done(true))), sleep(6000)]))) there.kill();
  }
}

/** A task running: Restart now asks the quit question; Keep running cancels. */
async function busyRun() {
  plan(C.busy);
  const r = await newRun("busy");
  r.env.JOB_HOUND_DESKTOP_SERVER_DIR = busyStandIn(r);
  server.serve(offerOf(NEW));
  const shell = startProgram(r);
  try {
    await check(C.busy, async () => {
      if (!(await answersWith(r, ""))) return failed(C.busy, "the stand-in server did not answer");
      const d = await waitDialog(shell.pid, 60000);
      if (!d) return failed(C.busy, `no update question; its update lines: ${updateLines(r)}`);
      server.stop();
      await win.call("press", { hwnd: d.value.hwnd, name: "Restart now" });
      // The quit question is the next dialog.
      const q = await waitFor(async () => { const x = await dialogOf(shell.pid); return x && x.hwnd !== d.value.hwnd ? x : null; }, 15000, 250);
      const texts = q ? asList(await win.call("texts", { hwnd: q.value.hwnd })).join(" / ") : "";
      if (q) await win.call("press", { hwnd: q.value.hwnd, name: "Keep running" });
      const cancelled = await logLine(r, "restart to update cancelled for now", 8000);
      await sleep(1500);
      const h = await health(r.port, { data: r.data });
      const waiting = fs.existsSync(r.downloadDir) ? fs.readdirSync(r.downloadDir) : [];
      verdict(C.busy, texts.includes("A task is still running. Quit anyway?") && !!cancelled && !shell.exited() && isJobHound(h) && waiting.length === 1,
        `the quit question: ${texts ? `"${texts}"` : "not shown"}; log: ${cancelled ? "restart to update cancelled for now" : "no cancel line"}; still running with its server: ${!shell.exited() && isJobHound(h)}; the installer still waits: ${waiting.join(", ") || "no"}`);
    });
  } finally {
    server.stop();
    await quitAll(r);
  }
}

async function addRoles(r) {
  const at = new Date().toISOString();
  const rows = ["Update Robotics", "Restart Labs", "Installer Works"].map((company, i) => ({
    id: `verify-update-${i + 1}`, payload: { company, role: "Process Engineer", loc: "Remote" }, updated_at: at, deleted: false
  }));
  await api(r, "/api/jobs", { method: "POST", body: { rows } });
  return rows.map(x => x.payload.company);
}
const rolesThere = async (r, names) => {
  const { rows } = await api(r, "/api/jobs");
  return names.filter(n => rows.some(x => !x.deleted && x.payload?.company === n)).length;
};

/** Restart now with an installer that fails: the old version starts again and says so. */
async function failingRun(keyDir) {
  plan(C.fails);
  if (!keyDir) return notChecked(C.fails, "no --key-dir was given for the reused builds, so no failing installer could be signed");
  const r = await newRun("fails");
  const offer = failingInstaller(keyDir, r.base);
  server.serve({ ...offer, version: OTHER_VERSION });
  const shell = startProgram(r);
  try {
    await check(C.fails, async () => {
      if (!(await answersWith(r, OLD.version))) return failed(C.fails, "the old version's server did not answer");
      const names = await addRoles(r);
      if (!(await waitCard(r, 60000))) return failed(C.fails, `no update card in the page; its update lines: ${updateLines(r)}`);
      server.stop();
      await pressInPage(r, RESTART_NOW);
      const ended = await waitExit(shell, 30000);
      const again = await waitFor(async () => (await shellPids()).find(pid => pid !== shell.pid) || null, 60000, 500);
      const said = await logLine(r, `the update from ${OLD.version} to ${OTHER_VERSION} did not install`, 30000);
      const h = await answersWith(r, OLD.version, 60000);
      const kept = h ? await rolesThere(r, names) : 0;
      verdict(C.fails, !!ended && !!again && !!said && !!h && kept === names.length,
        `the program ended: ${!!ended}; started again: ${again ? "yes" : "no"}; log: ${said ? `"${said.value.replace(/^\S+\s+/, "").trim()}"` : "nothing"}; answering as ${h?.value?.body?.version || "nothing"}; roles kept: ${kept} of ${names.length}`);
    });
  } finally {
    server.stop();
    await quitAll(r);
  }
}

/** Restart now: the update itself. */
async function restartRun() {
  plan(C.restart, C.newStarts, C.stale, C.kept);
  const r = await newRun("restart");
  // build.mjs puts a file only that version has at the top of each test build's server folder.
  const onlyOld = path.join(INSTALL, "server", UPDATE_TEST.onlyIn(OLD.version));
  const onlyNew = path.join(INSTALL, "server", UPDATE_TEST.onlyIn(NEW.version));
  const oldHadIt = fs.existsSync(onlyOld);
  server.serve(offerOf(NEW));
  const shell = startProgram(r);
  try {
    let names = [];
    let race = null;
    await check(C.restart, async () => {
      if (!(await answersWith(r, OLD.version))) return failed(C.restart, "the old version's server did not answer");
      names = await addRoles(r);
      if (!(await waitCard(r, 60000))) return failed(C.restart, `no update card in the page; its update lines: ${updateLines(r)}`);
      const servers = (await processes()).filter(p => p.ppid === shell.pid && /^node(\.exe)?$/i.test(p.name)).map(p => p.pid);
      // From now on latest.json offers the new version as the newest, which it then is.
      await pressInPage(r, RESTART_NOW);
      const name = `${PRODUCT} ${NEW.version} setup`;
      race = await win.call("race", { name, dir: r.downloadDir, pids: servers, install: INSTALL, ms: 60000 }, 70000);
      const stopped = r.log().split("\n").find(l => l.includes("for the update")) || "";
      const nodeInInstall = asList(race?.inInstall).filter(x => /^node/i.test(x));
      verdict(C.restart, servers.length > 0 && race?.seen && !asList(race.still).length && !nodeInInstall.length,
        race?.seen
          ? `server pid(s) ${servers.join(", ") || "none found"}; when the installer started (${race.ms} ms after Restart now), still running: ${asList(race.still).join(", ") || "none"}; from the install folder: ${asList(race.inInstall).join(", ") || "nothing"}; log: "${stopped.replace(/^\S+\s+/, "").trim()}"`
          : `the installer was not seen running within 60 s; its update lines: ${updateLines(r)}`);
    });
    if (!race?.seen) return;

    let next = null;
    await check(C.newStarts, async () => {
      next = await waitFor(async () => (await shellPids()).find(pid => pid !== shell.pid) || null, 120000, 500);
      const h = await answersWith(r, NEW.version, 90000);
      const pkg = readJsonFile(path.join(INSTALL, "server", "apps", "server", "package.json"));
      const shown = next ? await waitFor(async () => (await windowsOf(next.value)).some(w => w.visible && w.title === "Job Hound"), 30000, 500) : null;
      verdict(C.newStarts, !!next && !!h && pkg?.version === NEW.version && h.value.body.dataDir && samePath(h.value.body.dataDir, r.data),
        `the new program ${next ? `started (pid ${next.value}) ${Math.round(next.ms / 1000)} s after the installer` : "did not start"}; its server answers as ${h ? h.value.body.version : "nothing"} with this run's data folder: ${!!h && samePath(h.value.body.dataDir || "x", r.data)}; installed server package ${pkg?.version}; its window shown: ${!!shown}`);
    });
    if (!next) return;

    await check(C.stale, async () => {
      if (!oldHadIt) return notChecked(C.stale, `the old build's server folder had no ${path.basename(onlyOld)} (a build made before build.mjs added it)`);
      const gone = !fs.existsSync(onlyOld);
      const newOne = fs.existsSync(onlyNew);
      verdict(C.stale, gone && newOne, `${path.basename(onlyOld)}: there before the update, ${gone ? "gone" : "STILL THERE"} after it; ${path.basename(onlyNew)} ${newOne ? "is there" : "is missing"}`);
    });

    await check(C.kept, async () => {
      const kept = await rolesThere(r, names);
      const said = await logLine(r, `updated from ${OLD.version} to ${NEW.version}`, 15000);
      const entry = await win.call("regget", { key: UNINSTALL_KEY, name: "DisplayVersion" });
      verdict(C.kept, kept === names.length && !!said && entry === NEW.version,
        `roles: ${kept} of ${names.length}; log: ${said ? `"${said.value.replace(/^\S+\s+/, "").trim()}"` : "nothing"}; uninstall entry's version ${entry}`);
    });
  } finally {
    server.stop();
    await quitAll(r);
  }
}

// ---------- install and uninstall ----------

const UNINSTALL_KEY = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT}`;
const PUBLISHER_KEY = `HKEY_CURRENT_USER\\Software\\${REAL.bundle?.publisher || "jobhound"}`;
const INSTALL_KEY = `${PUBLISHER_KEY}\\${PRODUCT}`;

async function shortcutPaths() {
  const f = await win.call("folders");
  return [path.join(f.programs, `${PRODUCT}.lnk`), path.join(f.desktop, `${PRODUCT}.lnk`)];
}

async function preflight() {
  const why = [];
  if (await win.call("findclass", { cls: `${IDENTIFIER}-sic` })) why.push(`a copy of ${PRODUCT} is running`);
  if (await win.call("regkey", { key: UNINSTALL_KEY })) why.push(`${PRODUCT} is installed (it has an uninstall entry)`);
  for (const s of await shortcutPaths()) if (fs.existsSync(s)) why.push(`a shortcut named "${path.basename(s)}" exists in ${path.basename(path.dirname(s))}`);
  const remembered = String((await win.call("regget", { key: INSTALL_KEY, name: "(default)" })) || "");
  if (remembered && !remembered.toLowerCase().startsWith(path.join(os.tmpdir(), "jh-verify-update-").toLowerCase())) {
    why.push(`HKCU\\Software\\${path.basename(PUBLISHER_KEY)}\\${PRODUCT} names a folder this check did not make`);
  }
  return why;
}

async function install() {
  plan(C.install);
  INSTALL = path.join(TEMP, "installed", "Job Hound Update Test");
  fs.mkdirSync(path.dirname(INSTALL), { recursive: true });
  say(`installing ${path.basename(OLD.installer)} silently into the temporary folder`);
  const t = Date.now();
  // NSIS: /D= comes last, unquoted, even with spaces.
  const child = spawn(OLD.installer, ["/S", `/D=${INSTALL}`], { argv0: `"${OLD.installer}"`, windowsVerbatimArguments: true, stdio: "ignore", windowsHide: true });
  const code = await new Promise(resolve => { child.once("exit", c => resolve(c)); child.once("error", () => resolve(null)); });
  EXE = path.join(INSTALL, BINARY);
  const where = String((await win.call("regget", { key: UNINSTALL_KEY, name: "InstallLocation" })) || "").replace(/"/g, "");
  const good = code === 0 && fs.existsSync(EXE) && fs.existsSync(path.join(INSTALL, "server", "node.exe")) && !!where && samePath(where, INSTALL);
  verdict(C.install, good, `installer exit ${code} after ${Math.round((Date.now() - t) / 1000)} s; program ${fs.existsSync(EXE)}; uninstall entry naming the temporary folder: ${!!where && samePath(where, INSTALL)}`);
  return good;
}

async function uninstall() {
  plan(C.uninstall);
  const un = path.join(INSTALL, "uninstall.exe");
  if (!fs.existsSync(un)) return failed(C.uninstall, "no uninstall.exe in the install folder");
  say("uninstalling silently");
  await run(un, ["/S"]);
  const done = await waitFor(async () => !fs.existsSync(INSTALL) && !(await win.call("regkey", { key: UNINSTALL_KEY })), 120000, 500);
  const left = [];
  if (fs.existsSync(INSTALL)) left.push(`the folder (${fs.readdirSync(INSTALL).join(", ")})`);
  if (await win.call("regkey", { key: UNINSTALL_KEY })) left.push("the uninstall entry");
  for (const s of await shortcutPaths()) if (fs.existsSync(s)) left.push(path.basename(s));
  // The installer remembers its folder in HKCU\Software\<publisher>\<product>, which a silent uninstall keeps.
  const dropped = await win.call("regdropinstall", { key: INSTALL_KEY, parent: PUBLISHER_KEY, prefix: TEMP });
  verdict(C.uninstall, !!done && !left.length,
    `${done ? `done in ${Math.round(done.ms / 1000)} s` : "not finished after 120 s"}; ${left.length ? `left behind: ${left.join(", ")}` : "folder, shortcuts and uninstall entry are gone"}${dropped ? `; the installer's own key (HKCU\\Software\\${path.basename(PUBLISHER_KEY)}\\${PRODUCT}) removed here` : ""}`);
}

// ---------- cleanup ----------

// The test product's own profile folders. Its downloads wait in each run's config folder, under TEMP here.
const PROFILE_DIRS = [path.join(process.env.APPDATA || "", IDENTIFIER), path.join(process.env.LOCALAPPDATA || "", IDENTIFIER)];
let profileBefore = [];
let baseline = new Set();

async function cleanup(keep) {
  for (const child of started) if (child.exitCode === null && child.signalCode === null) await taskkill(child.pid, true);
  const roots = [INSTALL, TEMP].filter(Boolean).map(p => path.resolve(p).toLowerCase() + path.sep);
  try {
    for (const p of await processes()) {
      const exe = (p.path || "").toLowerCase();
      if (!baseline.has(p.pid) && roots.some(r => exe.startsWith(r))) await taskkill(p.pid, true);
    }
  } catch { /* the helper is gone */ }
  PROFILE_DIRS.forEach((dir, i) => {
    if (profileBefore[i] || !fs.existsSync(dir)) return;
    const files = [];
    const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : files.push(e.name); };
    try { walk(dir); } catch { /* unreadable */ }
    // Made by this check, for the test product only: removed, files and all.
    rmrf(dir);
    if (files.length) say(`removed ${dir} (made by this check, ${files.length} file(s))`);
  });
  if (!keep && TEMP) {
    await sleep(1000);
    if (!rmrf(TEMP)) say(`note: the temporary folder could not be removed completely: ${TEMP}`);
  }
}

/** What is left of the test program anywhere: processes, entries, shortcuts. */
async function leftovers() {
  const left = [];
  const roots = [INSTALL, TEMP].filter(Boolean).map(p => path.resolve(p).toLowerCase() + path.sep);
  for (const p of await processes()) if (!baseline.has(p.pid) && roots.some(r => (p.path || "").toLowerCase().startsWith(r))) left.push(`process ${p.name} (${p.pid})`);
  if (await win.call("findclass", { cls: `${IDENTIFIER}-sic` })) left.push("a running copy");
  if (await win.call("regkey", { key: UNINSTALL_KEY })) left.push("the uninstall entry");
  if (await win.call("regkey", { key: INSTALL_KEY })) left.push(`HKCU\\Software\\${path.basename(PUBLISHER_KEY)}\\${PRODUCT}`);
  for (const s of await shortcutPaths()) if (fs.existsSync(s)) left.push(path.basename(s));
  return left;
}

// ---------- main ----------

async function main() {
  let opts;
  try { opts = parseOptions(process.argv.slice(2)); }
  catch (e) { console.error(e.message); return 2; }
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter(l => l.startsWith("//")).slice(0, 54).join("\n"));
    return 0;
  }
  if (process.platform !== "win32") { console.error("verify-update.mjs drives the Windows update; it runs on Windows only."); return 2; }
  if (PRODUCT === REAL.productName || IDENTIFIER === REAL.identifier) { console.error("The update test build's name is Job Hound's own: refusing."); return 2; }

  TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "jh-verify-update-"));
  profileBefore = PROFILE_DIRS.map(d => fs.existsSync(d));
  win = new WinHelper(path.join(TEMP, "win-helper.ps1"));
  let stopping = false;
  process.on("SIGINT", async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping: cleaning up what the check started…");
    if (INSTALL && fs.existsSync(path.join(INSTALL, "uninstall.exe"))) await uninstall().catch(() => {});
    await cleanup(opts.keep);
    win.close();
    process.exit(130);
  });

  let refused = "";
  let installed = false;
  try {
    await win.ready;
    baseline = new Set((await processes()).map(p => p.pid));
    const why = await preflight();
    if (why.length) refused = `Refusing: ${why.join("; ")}. Quit or uninstall it first.`;
    let keyDir = opts.keyDir;
    if (!refused) {
      if (opts.old) {
        OLD = readBuild(opts.old);
        NEW = readBuild(opts.new);
      } else {
        const port = await freePort();
        keyDir = path.join(TEMP, "key");
        build(OLD_VERSION, port, keyDir, path.join(TEMP, "old"), path.join(TEMP, "build-old.log"));
        build(NEW_VERSION, port, keyDir, path.join(TEMP, "new"), path.join(TEMP, "build-new.log"));
        OLD = readBuild(path.join(TEMP, "old"));
        NEW = readBuild(path.join(TEMP, "new"));
      }
      if (OLD.port !== NEW.port) refused = `The two builds look for updates at different ports (${OLD.port}, ${NEW.port}).`;
      else if (OLD.version === NEW.version) refused = "The two builds have the same version.";
    }
    if (!refused) {
      try { server = await updateServer(OLD.port); }
      catch (e) { refused = `The builds' update port ${OLD.port} is in use (${e.code || e.message}).`; }
    }
    if (!refused) {
      say(`update test builds ${OLD.version} and ${NEW.version}; latest.json served at ${OLD.endpoint}`);
      installed = await install();
      if (!installed) refused = "The older build did not install, so nothing was checked.";
    }
    if (!refused) {
      await refusalRuns();
      await autoOffRun();
      await hiddenRun();
      await connectedRun();
      await busyRun();
      await failingRun(keyDir);
      await restartRun();
    }
  } catch (e) {
    say(`the check stopped: ${e.stack || e}`);
    failed("the check ran to the end", e.message);
  } finally {
    try {
      if (INSTALL && fs.existsSync(INSTALL)) {
        for (const pid of await shellPids().catch(() => [])) await taskkill(pid, true);
        await sleep(1500);
        if (fs.existsSync(path.join(INSTALL, "uninstall.exe"))) await uninstall();
      }
    } catch (e) { failed(C.uninstall, `threw: ${e.message}`); }
    server?.server.close();
    await cleanup(opts.keep);
    try {
      const left = await leftovers();
      if (left.length) failed("nothing of the test program is left behind", left.join(", "));
      else if (installed) ok("nothing of the test program is left behind", "no process, uninstall entry, installer key or shortcut");
    } catch { /* the helper is gone */ }
    win.close();
  }

  if (refused) {
    console.error(refused);
    if (!results.length) return 2;
  }
  for (const name of PLAN) if (!results.some(r => r.name === name)) notChecked(name, "not reached (an earlier step of the same run failed)");
  const count = s => results.filter(r => r.status === s).length;
  console.log("");
  console.log(`${count("ok")} ok, ${count("FAILED")} failed, ${count("not checked")} not checked`);
  if (opts.keep) console.log(`Temporary folder kept: ${scrub(TEMP)}`);
  return count("FAILED") ? 1 : refused ? 2 : 0;
}

main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });
