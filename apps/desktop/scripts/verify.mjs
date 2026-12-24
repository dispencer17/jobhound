#!/usr/bin/env node
// Drives the built Job Hound desktop program end to end and prints one line
// per check: "ok", "FAILED" (and why) or "not checked" (and why). The checks
// are the desktop app's acceptance checks: what the program must do once
// built.
//
//   node apps/desktop/scripts/verify.mjs [options]
//
//   --exe <program>        the program to check (default: the release build,
//                          src-tauri/target/release/job-hound-desktop.exe)
//   --installer <setup>    the whole install cycle instead: install <setup>
//                          silently into a temporary folder, check the
//                          installed program, uninstall it, and check that it
//                          is gone (folder, shortcuts, uninstall entry)
//   --out <folder>         where the screenshots go (default: a new folder in
//                          apps/desktop/verify-out/, git-ignored)
//   --no-browser           skip the check that opens two small pages in the
//                          default browser
//   --keep                 keep the temporary folders (data, settings, logs)
//
// Every run of the program gets its own temporary data folder
// (JOB_HOUND_DATA_DIR), settings folder (JOB_HOUND_DESKTOP_CONFIG_DIR, which
// also holds the web view's profile), log folder (JOB_HOUND_DESKTOP_LOG_DIR),
// download folder (JOB_HOUND_DESKTOP_DOWNLOAD_DIR) and a free port other than
// 8787 (JOB_HOUND_PORT), so the real data, settings and Downloads are never
// touched. The window is driven through the web view's debugging port
// (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<n>) with
// playwright-core from the repo's node_modules. Windows, the tray icon and the
// quit question are driven through Win32 and UI Automation from one
// PowerShell helper.
//
// The server answers a caller on this computer only when it proves it is this
// account's own: the window carries the pass the shell's one-time link
// (/open/<ticket>) gave it, and this script's own requests carry the header
// made from the run's data folder (its local-key.json and run.json), as the
// shell's do. One check makes requests with neither and sees them locked out.
//
// Nothing here starts a search, reads a posting or calls an AI provider: the
// first-launch walk-through is left with Finish later (never Finish, which
// switches the weekly search on), roles are typed in by hand (no link, so no
// lookup), and Run now is never pressed. Everything started is stopped at the end, and
// the exit code is 1 if any check failed (2 if it refused to start).
//
// Windows only, like the shell's checks: macOS and Linux are not built yet.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { cleanEnv, freePort, programHeader, runFileNames } from "./lib/check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, "..");
const REPO = path.resolve(DESKTOP, "..", "..");
const CONF = JSON.parse(fs.readFileSync(path.join(DESKTOP, "src-tauri", "tauri.conf.json"), "utf8"));
const IDENTIFIER = CONF.identifier;
const PRODUCT = CONF.productName;
const BINARY = "job-hound-desktop.exe";
const DEFAULT_EXE = path.join(DESKTOP, "src-tauri", "target", "release", BINARY);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 23);
const say = text => console.log(`[${stamp()}] ${text}`);

// ---------- options ----------

function parseOptions(argv) {
  const o = { exe: "", installer: "", out: "", browser: true, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value.`);
      return path.resolve(v);
    };
    if (a === "--exe") o.exe = value();
    else if (a === "--installer") o.installer = value();
    else if (a === "--out") o.out = value();
    else if (a === "--no-browser") o.browser = false;
    else if (a === "--keep") o.keep = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`Unknown option ${a}. See the top of scripts/verify.mjs.`);
  }
  if (o.exe && o.installer) throw new Error("Give --exe or --installer, not both.");
  return o;
}

// ---------- what was checked ----------

const results = [];
const PLAN = [];          // every check this run means to make, in order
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
/** ok when `good`, else FAILED; detail either way. */
const verdict = (name, good, detail) => (good ? ok : failed)(name, detail);

/** Run one check; an exception is a failure with its message. */
async function check(name, fn) {
  plan(name);
  try { await fn(); }
  catch (e) { failed(name, `threw: ${e?.message || e}`); }
  if (!results.some(r => r.name === name)) failed(name, "no verdict was recorded");
}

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
 * made from that folder's key and run.json, so its own server gives the full
 * answer; without it, or where no header can be made yet (a server still
 * starting, a stand-in), the answer is the short one any caller gets.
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
const jobHoundAnswers = (port, ms = 35000, data = "") => waitFor(async () => { const h = await health(port, { data }); return isJobHound(h) ? h : null; }, ms, 150);
const stopsAnswering = (port, ms = 10000) => waitFor(async () => !(await health(port, { ms: 700 })), ms, 200);

/** Whether an address is /open or a one-time link under it: the page that lets a window in and moves on to the app. */
function isOpenAddress(url) {
  try { const p = new URL(url).pathname; return p === "/open" || p.startsWith("/open/"); } catch { return false; }
}
/** A test for findPage: the app on `base` (http://127.0.0.1:<port>/), never the page that lets the window in. */
const appAt = base => url => url.startsWith(base) && !isOpenAddress(url);

/** A request to the run's own server, as this account's program: with the header made from `data`, its data folder. */
async function api(port, pathname, { method = "GET", body, data } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { ...(data ? programHeader(data, port) : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${pathname}: HTTP ${res.status} ${answer?.error || ""}`);
  return answer;
}

/** Whether a process exists (signal 0 only asks). */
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

function rmrf(dir) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return true; }
    catch { /* a web view process may still hold a file for a moment */ }
    const until = Date.now() + 500;
    while (Date.now() < until) { /* wait */ }
  }
  return !fs.existsSync(dir);
}

// What a screenshot or a saved line must not show: the Windows user name,
// the computer's name and any e-mail address (replaced with <user>, <email>),
// and the one-time link a window was let in with (written /open/…: until it
// is used or runs out, it lets a browser in).
const PRIVATE_WORDS = [...new Set([os.userInfo().username, os.hostname()].filter(w => w && w.length >= 3))];
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function scrub(text) {
  let s = String(text);
  if (PRIVATE_WORDS.length) s = s.replace(new RegExp(`\\b(?:${PRIVATE_WORDS.map(escapeRe).join("|")})\\b`, "gi"), "<user>");
  s = s.replace(/\/open\/[^\s"'<>)\]]+/g, "/open/…");
  return s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}
/** The same, inside a page, before a screenshot (text, form values, titles). */
function scrubInPage(words) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = words.length ? new RegExp(`\\b(?:${words.map(esc).join("|")})\\b`, "gi") : null;
  const mail = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const clean = t => (re ? String(t).replace(re, "<user>") : String(t)).replace(mail, "<email>");
  const walk = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const c = clean(n.nodeValue);
    if (c !== n.nodeValue) n.nodeValue = c;
  }
  for (const el of document.querySelectorAll("input, textarea")) {
    const c = clean(el.value);
    if (c !== el.value) el.value = c;
  }
  for (const el of document.querySelectorAll("[title]")) {
    const c = clean(el.title);
    if (c !== el.title) el.title = c;
  }
  return true;
}

// ---------- the Windows helper ----------
// One PowerShell process for the whole run, one JSON request per line on its
// stdin, one JSON answer per line on its stdout.

const PS_SCRIPT = String.raw`
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JhVerifyWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct NOTIFYICONIDENTIFIER { public uint cbSize; public IntPtr hWnd; public uint uID; public Guid guidItem; }
  [DllImport("shell32.dll")] public static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER id, out RECT r);
  // The notification icons the shell holds for a window (tray-icon numbers its icons from 1, without a GUID).
  public static int TrayIcons(IntPtr hWnd) {
    int n = 0;
    for (uint id = 0; id < 32; id++) {
      var i = new NOTIFYICONIDENTIFIER(); i.cbSize = (uint)Marshal.SizeOf(typeof(NOTIFYICONIDENTIFIER)); i.hWnd = hWnd; i.uID = id;
      RECT r; if (Shell_NotifyIconGetRect(ref i, out r) == 0) n++;
    }
    return n;
  }
  public static List<string> List(uint want) {
    var found = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == want) {
        var t = new StringBuilder(512); GetWindowText(h, t, 512);
        var c = new StringBuilder(256); GetClassName(h, c, 256);
        RECT r; GetWindowRect(h, out r);
        found.Add(h.ToInt64() + "|" + (IsWindowVisible(h) ? 1 : 0) + "|" + r.Left + "," + r.Top + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top) + "|" + c.ToString() + "|" + t.ToString());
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
function Find-NotifyIcon([string]$name, $scope) {
  $cond = New-Object System.Windows.Automation.AndCondition((New-Cond $A::AutomationIdProperty "NotifyItemIcon"), (New-Cond $A::NameProperty $name))
  return $scope.FindFirst($TS::Descendants, $cond)
}
function Find-Overflow {
  foreach ($w in $A::RootElement.FindAll($TS::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
    if ($w.Current.ClassName -like "*Overflow*") { return $w }
  }
  return $null
}
function Invoke-TrayIcon([string]$name) {
  $taskbar = $A::RootElement.FindFirst($TS::Children, (New-Cond $A::ClassNameProperty "Shell_TrayWnd"))
  if ($null -eq $taskbar) { return @{ found = $false; why = "no taskbar" } }
  $icon = Find-NotifyIcon $name $taskbar
  $chevron = $null
  if ($null -eq $icon) {
    $chevron = $taskbar.FindFirst($TS::Descendants, (New-Cond $A::NameProperty "Show Hidden Icons"))
    if ($null -ne $chevron) {
      $chevron.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      for ($i = 0; $i -lt 15 -and $null -eq $icon; $i++) {
        Start-Sleep -Milliseconds 200
        $ov = Find-Overflow
        if ($null -ne $ov) { $icon = Find-NotifyIcon $name $ov }
      }
    }
  }
  if ($null -eq $icon) {
    if ($null -ne $chevron -and $null -ne (Find-Overflow)) { $chevron.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
    return @{ found = $false; overflow = ($null -ne $chevron) }
  }
  $icon.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  Start-Sleep -Milliseconds 300
  $left = $false
  if ($null -ne $chevron) {
    $ov = Find-Overflow
    if ($null -ne $ov -and -not $ov.Current.IsOffscreen) { $chevron.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $left = $true }
  }
  return @{ found = $true; overflow = ($null -ne $chevron); closedOverflow = $left }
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
      "windows" {
        $out = @([JhVerifyWin]::List([uint32]$req.pid) | ForEach-Object {
          $p = $_.Split("|", 5)
          [pscustomobject]@{ hwnd = [long]$p[0]; visible = ($p[1] -eq "1"); rect = $p[2]; cls = $p[3]; title = $p[4] }
        })
      }
      "findclass" { $out = ([JhVerifyWin]::FindWindow([string]$req.cls, $null) -ne [IntPtr]::Zero) }
      "post" { $out = [JhVerifyWin]::PostMessage([IntPtr][long]$req.hwnd, [uint32]$req.msg, [IntPtr][long]$req.wparam, [IntPtr]::Zero) }
      "procs" {
        $out = @(Get-CimInstance Win32_Process | ForEach-Object {
          [pscustomobject]@{ pid = [long]$_.ProcessId; ppid = [long]$_.ParentProcessId; name = [string]$_.Name; path = [string]$_.ExecutablePath }
        })
      }
      "texts" {
        $el = $A::FromHandle([IntPtr][long]$req.hwnd)
        $out = @($el.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
      }
      "tray" { $out = Invoke-TrayIcon ([string]$req.name) }
      "trayicons" { $out = [JhVerifyWin]::TrayIcons([IntPtr][long]$req.hwnd) }
      "press" {
        # A button of a window, pressed by its name through UI Automation, as a person would.
        # A task dialog's buttons show in UI Automation as panes over their own
        # button windows (class Button), with no Invoke: those get BM_CLICK, the
        # message a click on the button sends. Anything that can be invoked is.
        $el = $A::FromHandle([IntPtr][long]$req.hwnd)
        $how = $null
        $seen = @()
        foreach ($c in $el.FindAll($TS::Descendants, (New-Cond $A::NameProperty ([string]$req.name)))) {
          $seen += ($c.Current.ControlType.ProgrammaticName + "/" + $c.Current.ClassName)
          $p = $null
          if ($c.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
            try { $p.Invoke() } catch [System.Windows.Automation.ElementNotAvailableException] { }
            $how = "invoked"; break
          }
          $h = $c.Current.NativeWindowHandle
          if ($h -ne 0 -and $c.Current.ClassName -like "*Button*") {
            [void][JhVerifyWin]::PostMessage([IntPtr][long]$h, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
            $how = "clicked"; break
          }
        }
        if ($null -eq $how) { $out = @{ found = $false; seen = ($seen -join ",") } }
        else { $out = @{ found = $true; how = $how } }
      }
      "regkey" { $out = Test-Path -LiteralPath ("Registry::" + [string]$req.key) }
      "regvalue" {
        $item = Get-ItemProperty -LiteralPath ("Registry::" + [string]$req.key) -ErrorAction SilentlyContinue
        $out = ($null -ne $item) -and ($item.PSObject.Properties.Name -contains [string]$req.name)
      }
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
          if ($req.before) {
            # It was there before the install: put its folder back.
            Set-ItemProperty -LiteralPath $key -Name '(default)' -Value ([string]$req.before)
          } else {
            Remove-Item -LiteralPath $key -Recurse -Force
            $parent = Get-Item -LiteralPath ("Registry::" + [string]$req.parent) -ErrorAction SilentlyContinue
            if ($null -ne $parent -and $parent.SubKeyCount -eq 0 -and $parent.ValueCount -eq 0) { Remove-Item -LiteralPath $parent.PSPath -Force }
          }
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
    this.proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true
    });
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

  /** One request; resolves its value, rejects with the helper's error. */
  call(op, args = {}) {
    const next = this.chain.then(async () => {
      await this.ready;
      const answer = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`the PowerShell helper did not answer "${op}"`)), 60000);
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
const visibleAppWindows = async pid => (await windowsOf(pid)).filter(w => w.visible && w.title === PRODUCT);
const processes = async () => asList(await win.call("procs"));
const nodeChildren = async pid => (await processes()).filter(p => p.ppid === pid && /^node(\.exe)?$/i.test(p.name));
const WM_CLOSE = 0x0010;
const closeWindow = hwnd => win.call("post", { hwnd, msg: WM_CLOSE, wparam: 0 });
/** The icons the Windows shell holds in the notification area for the program's tray window (not just that the window exists). */
async function trayIconsOf(pid) {
  let n = 0;
  for (const w of (await windowsOf(pid)).filter(x => x.cls === "tray_icon_app")) n += Number(await win.call("trayicons", { hwnd: w.hwnd })) || 0;
  return n;
}

// ---------- the program ----------

let EXE = DEFAULT_EXE;
let TEMP = "";
const started = new Set();

function startProgram(env, args = []) {
  const child = spawn(EXE, args, { env, stdio: "ignore", windowsHide: false });
  started.add(child);
  child.done = new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", err => resolve({ code: null, error: err.message }));
  });
  child.exited = () => child.exitCode !== null || child.signalCode !== null;
  return child;
}

async function waitExit(child, ms) {
  const t = Date.now();
  const r = await Promise.race([child.done, sleep(ms).then(() => null)]);
  return r ? { ...r, ms: Date.now() - t } : null;
}

/** A program run's own folders, all under the temporary folder. */
function newRun(name) {
  const base = path.join(TEMP, name);
  const d = { name, base, data: path.join(base, "data"), config: path.join(base, "config"), logs: path.join(base, "logs"), downloads: path.join(base, "downloads") };
  for (const k of ["data", "config", "logs", "downloads"]) fs.mkdirSync(d[k], { recursive: true });
  d.log = file => readText(path.join(d.logs, file));
  d.settings = () => readJsonFile(path.join(d.config, "desktop.json"));
  return d;
}

/** The user's environment (as a user would start it: no npm, no Node or Job
 * Hound settings, the repo's folders off PATH) plus the test folders. */
function envFor(r, { port, cdp, serverDir } = {}) {
  const env = cleanEnv(process.env, REPO);
  for (const k of Object.keys(env)) if (/^WEBVIEW2_/i.test(k)) delete env[k];
  env.JOB_HOUND_DATA_DIR = r.data;
  env.JOB_HOUND_DESKTOP_CONFIG_DIR = r.config;
  env.JOB_HOUND_DESKTOP_LOG_DIR = r.logs;
  env.JOB_HOUND_DESKTOP_DOWNLOAD_DIR = r.downloads;
  if (port) env.JOB_HOUND_PORT = String(port);
  if (serverDir) env.JOB_HOUND_DESKTOP_SERVER_DIR = serverDir;
  if (cdp) env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${cdp}`;
  return env;
}

/** Ask a running copy to quit, then make sure it is gone. */
async function quitProgram(r, shell, env) {
  if (!shell || shell.exited()) return;
  const q = startProgram(env, ["--quit"]);
  await waitExit(q, 10000);
  if (!(await waitExit(shell, 15000))) await taskkill(shell.pid, true);
}

/** The server folder next to the program: <program folder>/server. */
const serverDir = () => path.join(path.dirname(EXE), "server");

/**
 * A stand-in server folder: the program's own Node (hard-linked) and a small
 * index.mjs, for the pages and questions a real server rarely causes.
 *   kind "slow":  listens only after `delayMs`, then answers health like Job Hound
 *   kind "busy":  answers at once with `running` tasks under way
 *   kind "fails": prints a few lines and exits with code 1
 * Like the real server, "slow" and "busy" write run.json into their data
 * folder once they listen and prove each nonce with its secret: the program
 * takes no server as its own until it does. They say health API 2 (the only
 * one the program takes), and answer the one-time links the program sends its
 * window to (/open and /open/<ticket>) with a 303 to the start: they check no
 * ticket and need no key file.
 */
function standIn(r, kind, { delayMs = 0, running = 0 } = {}) {
  const dir = path.join(r.base, `stand-in-${kind}`);
  fs.mkdirSync(path.join(dir, "apps", "server", "src"), { recursive: true });
  const node = path.join(dir, "node.exe");
  if (!fs.existsSync(node)) {
    try { fs.linkSync(path.join(serverDir(), "node.exe"), node); } catch { fs.copyFileSync(path.join(serverDir(), "node.exe"), node); }
  }
  const body = kind === "fails"
    ? `console.log("Job Hound (a stand-in for the check) is starting…");
console.log("Reading the settings in the data folder");
console.error("Error: this stand-in server was told to fail, to show the problem page");
console.error("    at verify.mjs (a made-up line)");
process.exitCode = 1;
`
    : `import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const port = Number(process.env.JOB_HOUND_PORT);
const secret = crypto.randomBytes(32).toString("hex");
const proof = n => (/^[0-9a-fA-F]{32,128}$/.test(n || "") ? crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(n, "ascii").digest("hex") : undefined);
console.log("stand-in server: listening in ${delayMs} ms");
setTimeout(() => {
  http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, app: "job-hound", api: 2, tasks: { running: ${running}, waiting: 0 }, proof: proof(url.searchParams.get("proof")) }));
      return;
    }
    if (url.pathname === "/open" || url.pathname.startsWith("/open/")) {
      res.writeHead(303, { Location: "http://127.0.0.1:" + port + "/", "Cache-Control": "no-store" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><meta charset=utf-8><title>Job Hound</title><body style='font:16px system-ui;padding:2em'><h1>Stand-in server</h1><p>scripts/verify.mjs started this instead of Job Hound's server.</p>");
  }).listen(port, "127.0.0.1", () => {
    fs.writeFileSync(path.join(process.env.JOB_HOUND_DATA_DIR, "run.json"), JSON.stringify({ port, pid: process.pid, secret, startedAt: new Date().toISOString() }));
    console.log("stand-in server: listening on " + port);
  });
}, ${delayMs});
const bye = () => { console.log("stand-in server: stdin closed, stopping"); process.exit(0); };
process.stdin.on("end", bye);
process.stdin.on("close", bye);
process.stdin.resume();
`;
  fs.writeFileSync(path.join(dir, "apps", "server", "src", "index.mjs"), body);
  return dir;
}

/** Something that is not Job Hound, holding a port. */
function holdPort(port) {
  return new Promise((resolve, reject) => {
    const s = net.createServer(sock => {
      sock.on("data", () => sock.end("HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot here\n"));
      sock.on("error", () => {});
    });
    s.once("error", reject);
    s.listen({ host: "127.0.0.1", port }, () => resolve(s));
  });
}

// ---------- the web view ----------

async function cdpUp(cdp) {
  try {
    const r = await fetch(`http://127.0.0.1:${cdp}/json/version`, { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch {
    return false;
  }
}

/** What went wrong in the page: script errors, console errors and warnings,
 * failed requests and error answers, each tagged with the phase it came in. */
const issues = [];
let phase = "start";
// Addresses the window is expected to refuse (the shell stops the navigation
// and opens the default browser): their aborted requests are not failures.
const refused = new Set();

function watch(context) {
  const pageUrl = p => { try { return p?.url() || ""; } catch { return ""; } };
  context.on("console", m => {
    const t = m.type();
    if (t !== "error" && t !== "warning") return;
    issues.push({ phase, kind: t === "error" ? "console error" : "console warning", text: m.text(), page: pageUrl(m.page()) });
  });
  context.on("weberror", e => issues.push({ phase, kind: "script error", text: String(e.error()?.stack || e.error()?.message || e.error()), page: pageUrl(e.page()) }));
  context.on("requestfailed", r => {
    const why = r.failure()?.errorText || "";
    // The live feed is cut when the page reloads or the window closes.
    if (/ERR_ABORTED/.test(why) && /\/api\/events/.test(r.url())) return;
    if (/ERR_ABORTED/.test(why) && [...refused].some(u => r.url().startsWith(u))) return;
    issues.push({ phase, kind: "request failed", text: `${r.method()} ${r.url()} ${why}`, page: pageUrl(r.frame()?.page()) });
  });
  context.on("response", r => {
    if (r.status() >= 400) issues.push({ phase, kind: `HTTP ${r.status()}`, text: `${r.request().method()} ${r.url()}`, page: pageUrl(r.frame()?.page()) });
  });
}

async function connect(cdp) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdp}`, { timeout: 20000 });
  for (const c of browser.contexts()) watch(c);
  await giveDownloadsBack(browser);
  return browser;
}

/** Playwright takes the web view's downloads over when it connects (they go to
 * its own folder and never reach the shell). Hand them back, so a download is
 * the shell's to save, as it is when nobody is driving the window. */
async function giveDownloadsBack(browser) {
  try {
    const s = await browser.newBrowserCDPSession();
    await s.send("Browser.setDownloadBehavior", { behavior: "default" });
    await s.detach().catch(() => {});
  } catch (e) {
    say(`(could not hand downloads back to the web view: ${e.message.split("\n")[0]})`);
  }
}

function pages(browser) {
  try { return browser.contexts().flatMap(c => c.pages()); } catch { return []; }
}

/** The first page whose address passes `test`, within `ms`. */
async function findPage(browser, test, ms) {
  const found = await waitFor(() => pages(browser).find(p => { try { return !p.isClosed() && test(p.url()); } catch { return false; } }), ms, 100);
  return found?.value || null;
}

let OUT = "";
const shots = [];
async function shot(page, name) {
  try {
    await page.evaluate(scrubInPage, PRIVATE_WORDS);
    await page.screenshot({ path: path.join(OUT, name), timeout: 20000 });
    shots.push(name);
  } catch (e) {
    say(`(the screenshot ${name} could not be taken: ${e.message.split("\n")[0]})`);
  }
}

const describeIssues = list => list.map(i => `${i.kind}: ${scrub(i.text).slice(0, 220)}`).join(" | ");
const appIssues = (list, appUrl) => list.filter(i => !i.page || i.page.startsWith(appUrl));

// A small web server of our own: a link to it from the app must end up in
// the default browser, never in the app's window.
async function linkServer() {
  const hits = [];
  const s = http.createServer((req, res) => {
    hits.push({ path: req.url, at: Date.now() });
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>Job Hound check</title><body style="font:16px system-ui;padding:2em;max-width:40em"><h1>Job Hound's desktop check opened this page</h1><p>The check (apps/desktop/scripts/verify.mjs) clicked a link to another site inside the Job Hound window, to prove that such links open here in your default browser instead. You can close this tab.</p>`);
  });
  await new Promise(resolve => s.listen(0, "127.0.0.1", resolve));
  return { port: s.address().port, hits, close: () => s.close() };
}

// ---------- the checks ----------

const C = {
  start: "starts: the server answers and the window opens on the app",
  keyless: "a caller on this computer without the pass or the header is locked out: / is the locked page, /api/jobs answers 401 locked; the app's files still load, and the header opens /api/jobs",
  loadErrors: "the app loads in the window with no script errors or failed requests",
  noShell: "the app's page has no access to the shell (no __TAURI__, commands refused)",
  dialogs: "alert, confirm and prompt in the window are the web view's own and answer as in a browser",
  wizard: "first run: the walk-through shows; a step it leaves and Finish later are saved by the server; Finish setup opens it again at that step",
  sw: "the service worker is active and controls the page",
  roles: "roles added through the page are in the server's data",
  feed: "the live feed is connected: a change made on the server shows in the page",
  buttons: "the toolbar's buttons respond (Priorities, Table view, Expand all, Edit scores, Profile, Help, Research prompt, Import)",
  exportFile: "the export downloads (to the test download folder) with the roles in it",
  flood: "a page that starts a dozen downloads by script gets at most 3; the rest are refused and logged",
  agent: "the ⚙ Agent panel shows its AI providers & models and Phone access sections",
  link: "a link to another site opens in the default browser and the window stays on the app",
  useErrors: "no script errors or failed requests while the app is used",
  close: "closing the window keeps Job Hound running in the tray",
  tray: "the tray icon opens the window again",
  second: "a second copy exits and the first copy shows its window again",
  reopen: "the reopened window shows the app with its roles",
  killServer: "killing the server: the shell starts it again and the window reloads",
  quit: "--quit stops the server cleanly and the program exits",
  hidden: "--hidden starts the server with no window (tray only)",
  env: "NODE_OPTIONS, NODE_PATH and JOB_HOUND_WEB_ROOT in the user's environment do not reach the server",
  killShell: "killing the program (taskkill /F) ends the server too",
  held: "a port held by another program: a free port is used, saved and announced",
  remembered: "the fallback port is used again on the next start",
  moved: "a restart that must move to another port: the window follows the server there, and no browser opens",
  attach: "a running Job Hound server on the same data folder (it proves it) is attached to (none started) and left running on quit",
  notOurs: "a Job Hound server with another data folder on the preferred port (as another Windows account's would be) is not attached to: the program starts its own on another port, with its own run.json, removed on quit",
  starting: "the starting page shows while the server starts, then gives way to the app",
  problem: "a server that cannot start: the problem page shows why and the server's last lines",
  problemButtons: "the problem page's Try again and Quit buttons work",
  quitAsks: "quitting while a task runs asks first; Keep running keeps it, Quit quits",
  install: "the installer installs silently into the chosen folder",
  uninstall: "uninstalling removes the program's folder, its shortcuts and its uninstall entry"
};

const ROLES = [
  { company: "Verify Robotics", role: "Process Engineer", loc: "Remote", salary: "$120K–$140K" },
  { company: "Check Labs", role: "Manufacturing Engineer", loc: "Example City", salary: "$110K" },
  { company: "Sample Works", role: "Quality & Food Safety Engineer II", loc: "Anytown", salary: "" }
];

async function mainRun(opts) {
  plan(C.start, C.keyless, C.loadErrors, C.noShell, C.dialogs, C.wizard, C.sw, C.roles, C.feed, C.buttons, C.exportFile, C.flood, C.agent, C.link, C.useErrors,
    C.close, C.tray, C.second, C.reopen, C.killServer, C.quit);
  const r = newRun("main");
  const port = await freePort();
  const cdp = await freePort();
  const appUrl = `http://127.0.0.1:${port}/`;
  const env = envFor(r, { port, cdp });
  const t0 = Date.now();
  say(`main run: port ${port}, web view debugging port ${cdp}`);
  const shell = startProgram(env);
  let browser = null;
  let page = null;
  const links = opts.browser ? await linkServer() : null;
  try {
    // ---- starting
    phase = "load";
    const healthWait = jobHoundAnswers(port).then(x => x && { ...x, at: Date.now() - t0 });
    // Connected while the starting page shows, so the app's first load is seen.
    const up = await waitFor(() => cdpUp(cdp), 30000, 50);
    if (up) browser = await connect(cdp);
    const h = await healthWait;
    // The window goes through a one-time link (/open/<ticket>) first, which
    // lets it in and moves on to the app: only the app's own address counts.
    if (browser) page = await findPage(browser, appAt(appUrl), 20000);
    if (page) await page.waitForLoadState("load", { timeout: 20000 }).catch(() => {});
    const tPage = Date.now() - t0;
    const wins = await visibleAppWindows(shell.pid);
    const nodes = await nodeChildren(shell.pid);
    await check(C.start, async () => {
      const why = [];
      if (!h) why.push("health never answered as Job Hound (app job-hound, api 2)");
      if (!up) why.push("the web view's debugging port never opened");
      if (!page) why.push(`no page at ${appUrl} in the web view`);
      if (wins.length !== 1) why.push(`${wins.length} visible "${PRODUCT}" windows`);
      if (nodes.length !== 1) why.push(`${nodes.length} node processes under the program`);
      const title = page ? await page.title().catch(() => "") : "";
      verdict(C.start, !why.length,
        why.length ? why.join("; ") : `the server answered ${h.at} ms after the program started, the window showed ${appUrl} at ${tPage} ms; window title "${wins[0].title}" (page title "${title}"); 1 node process`);
    });

    // ---- what another account's browser or program on this computer gets:
    // requests with neither the window's pass nor the header
    await check(C.keyless, async () => {
      if (!h) return failed(C.keyless, "the server never answered");
      const ask = async (pathname, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { headers, redirect: "manual", signal: AbortSignal.timeout(10000) });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, text, json };
      };
      const named = await runFileNames(r.data, port, 5000);
      const lockedPage = await ask("/", { Accept: "text/html" });
      const jobs = await ask("/api/jobs");                      // Node's own Accept: */*
      const file = await ask("/js/app.js");
      const short = await ask("/api/health");
      const header = programHeader(r.data, port);
      const keyed = await ask("/api/jobs", header);
      const heading = lockedPage.text.includes("<h1>This browser isn't let in to this Job Hound</h1>");
      const why = [];
      if (lockedPage.status !== 401 || !heading) why.push(`/ as a page load: HTTP ${lockedPage.status}${heading ? "" : ", NOT the locked page"}`);
      if (jobs.status !== 401 || jobs.json?.locked !== true) why.push(`/api/jobs: HTTP ${jobs.status}${jobs.json?.locked === true ? "" : " without locked: true"}`);
      if (file.status !== 200) why.push(`/js/app.js: HTTP ${file.status}`);
      if (short.status !== 200 || short.json?.locked !== true || "dataDir" in (short.json || {})) why.push(`/api/health: HTTP ${short.status} ${JSON.stringify(Object.keys(short.json || {}))}`);
      if (!Object.keys(header).length) why.push(`no header could be made from the data folder${named ? "" : " (run.json never named the port)"}`);
      if (keyed.status !== 200 || !Array.isArray(keyed.json?.rows)) why.push(`/api/jobs with the header: HTTP ${keyed.status}`);
      verdict(C.keyless, !why.length, why.length ? why.join("; ") :
        "/ as a page load: HTTP 401, the locked page; /api/jobs: HTTP 401 { locked: true }; /js/app.js: HTTP 200; /api/health: the short answer (locked, no data folder); " +
        `/api/jobs with the header made from the data folder: HTTP 200 (${keyed.json.rows.length} roles)`);
    });
    if (!page) throw new Error("the app never loaded in the window");

    // ---- the first-launch walk-through (first run: no setup row and no profile)
    const wizard = await page.waitForSelector("#wt-h", { timeout: 15000 }).then(() => true, () => false);
    await sleep(500);
    await check(C.loadErrors, async () => {
      const list = appIssues(issues.filter(i => i.phase === "load"), appUrl);
      const errors = list.filter(i => i.kind !== "console warning");
      const warnings = list.filter(i => i.kind === "console warning");
      verdict(C.loadErrors, !errors.length, errors.length ? describeIssues(errors) : `none${warnings.length ? `; warnings: ${describeIssues(warnings)}` : ""}`);
    });
    phase = "use";

    await check(C.noShell, async () => {
      const g = await page.evaluate(async () => {
        const out = { tauri: typeof window.__TAURI__, internals: typeof window.__TAURI_INTERNALS__, calls: [] };
        const ipc = window.__TAURI_INTERNALS__;
        if (ipc && typeof ipc.invoke === "function") {
          // Harmless commands only: if one were allowed, nothing would happen.
          for (const cmd of ["retry", "plugin:app|version", "plugin:autostart|is_enabled"]) {
            const answer = await Promise.race([
              ipc.invoke(cmd, {}).then(() => "ALLOWED", e => `refused (${String(e).slice(0, 60)})`),
              new Promise(r => setTimeout(() => r("no answer in 5 s"), 5000))
            ]);
            out.calls.push(`${cmd}: ${answer}`);
          }
        }
        return out;
      });
      const allowed = g.calls.filter(c => c.includes("ALLOWED"));
      verdict(C.noShell, g.tauri === "undefined" && !allowed.length,
        `window.__TAURI__ ${g.tauri}; internals ${g.internals}${g.calls.length ? `; ${g.calls.join("; ")}` : ""}`);
    });

    // A plugin's script can replace the page's own functions (the dialog
    // plugin's made confirm() return a promise, which counts as yes).
    await check(C.dialogs, async () => {
      const own = await page.evaluate(() => Object.fromEntries(["alert", "confirm", "prompt", "Notification"].map(n =>
        [n, typeof window[n] === "function" && /\[native code\]/.test(Function.prototype.toString.call(window[n]))])));
      const seen = [];
      const answer = d => {
        seen.push(d.type());
        (d.type() === "prompt" ? d.accept("typed in the check") : d.type() === "confirm" ? d.accept() : d.dismiss()).catch(() => {});
      };
      page.on("dialog", answer);
      let got = null;
      try {
        got = await Promise.race([
          page.evaluate(() => {
            alert("Job Hound's desktop check: an alert");
            const c = confirm("Job Hound's desktop check: a confirm");
            const p = prompt("Job Hound's desktop check: a prompt", "");
            return { confirm: typeof c === "boolean" ? c : `a ${typeof c}`, prompt: p };
          }),
          sleep(10000).then(() => null)
        ]);
      } finally {
        page.off("dialog", answer);
        // A question left open would block the page for every later check.
        if (!got) {
          const s = await page.context().newCDPSession(page).catch(() => null);
          for (let i = 0; s && i < 3; i++) await s.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
          await s?.detach().catch(() => {});
        }
      }
      const replaced =["alert", "confirm", "prompt"].filter(n => !own[n]);
      const good = !replaced.length && got?.confirm === true && got?.prompt === "typed in the check" && seen.join() === "alert,confirm,prompt";
      verdict(C.dialogs, good,
        `${replaced.length ? `replaced in the page: ${replaced.join(", ")}` : "alert, confirm and prompt are the web view's own"}; ` +
        `dialogs shown: ${seen.join(", ") || "none"}; ` +
        (got ? `OK on confirm gave ${JSON.stringify(got.confirm)}, the prompt gave ${JSON.stringify(got.prompt)}` : "the page did not get its answers within 10 s") +
        (own.Notification ? "" : "; window.Notification is the notification plugin's (the app does not use it)"));
    });

    // Welcome → Next stores the step it went to; Finish later on that step
    // stores { skipped: true, step }; the "Finish setup" bar opens it there
    // again. Finish is never pressed: it would switch the weekly search on.
    await check(C.wizard, async () => {
      if (!wizard) return failed(C.wizard, "the walk-through did not show within 15 s of the page loading");
      const heading = () => page.textContent("#wt-h", { timeout: 5000 }).then(s => s.trim(), () => "");
      const setupRow = async () => (await api(port, "/api/settings/setup", { data: r.data })).row?.payload || null;
      const why = [], did = [];
      const first = await heading();
      if (first !== "Welcome to Job Hound") why.push(`it opened at "${first}", not Welcome`);
      await shot(page, "1-walkthrough-welcome.png");

      await page.click("#wt-next");
      const left = await waitFor(async () => ((await setupRow())?.step === "work" ? true : null), 8000, 200);
      if (left) did.push(`Next stored step "work" in ${left.ms} ms`);
      else why.push("leaving Welcome did not store step \"work\" on the server");
      const next = await waitFor(async () => ((await heading()) === "The work you want" ? true : null), 5000, 100);
      if (!next) why.push(`the next step did not show (heading "${await heading()}")`);

      await page.click("#wt-later");
      const closed = await page.waitForSelector("#wt", { state: "detached", timeout: 5000 }).then(() => true, () => false);
      if (!closed) why.push("Finish later did not close the walk-through");
      const later = await waitFor(async () => { const s = await setupRow(); return s?.skipped === true && s.step === "work" && s.done === false ? s : null; }, 8000, 200);
      if (later) did.push(`Finish later stored { skipped: true, step: "work" } in ${later.ms} ms`);
      else why.push(`Finish later did not store { skipped: true, step: "work" } (the server has ${JSON.stringify(await setupRow())})`);
      const profile = (await api(port, "/api/settings/profile", { data: r.data })).row;
      if (profile) why.push("the walk-through wrote a profile although nothing was typed");

      const bar = await page.waitForSelector("#setupbar-go", { state: "visible", timeout: 5000 }).then(() => true, () => false);
      if (!bar) why.push("no Finish setup bar after Finish later");
      else {
        await page.click("#setupbar-go");
        const back = await waitFor(async () => ((await heading()) === "The work you want" ? true : null), 5000, 100);
        if (back) did.push("Finish setup opened it again at The work you want");
        else why.push(`Finish setup opened it at "${await heading()}", not at the stored step`);
        await shot(page, "1b-walkthrough-resumed.png");
        await page.click("#wt-later");
        await page.waitForSelector("#wt", { state: "detached", timeout: 5000 }).catch(() => why.push("the walk-through did not close the second time"));
      }
      verdict(C.wizard, !why.length, why.length ? why.join("; ") : `shown at Welcome; ${did.join("; ")}`);
    });

    // ---- the service worker (and a fresh load served through it)
    await check(C.sw, async () => {
      await page.reload({ waitUntil: "load", timeout: 20000 });
      const sw = await page.evaluate(async () => {
        const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 10000))]);
        for (let i = 0; i < 50 && !navigator.serviceWorker.controller; i++) await new Promise(r => setTimeout(r, 100));
        return { secure: window.isSecureContext, scope: reg?.scope || "", state: reg?.active?.state || "none", controlled: !!navigator.serviceWorker.controller };
      });
      verdict(C.sw, sw.state === "activated" && sw.controlled,
        `secure context ${sw.secure}; registration ${sw.scope || "none"}; active worker ${sw.state}; controls the page after a reload: ${sw.controlled}`);
    });

    // ---- roles, typed in by hand (no link, so no lookup task starts)
    let ids = {};
    await check(C.roles, async () => {
      for (const role of ROLES) {
        await page.click("#addbtn");
        await page.waitForSelector("#a-add", { timeout: 5000 });
        await page.click("details.addmanual > summary");
        await page.fill("#a-co", role.company);
        await page.fill("#a-role", role.role);
        await page.fill("#a-loc", role.loc);
        if (role.salary) await page.fill("#a-sal", role.salary);
        await page.click("#a-add");
        await page.waitForSelector("#a-add", { state: "detached", timeout: 5000 });
      }
      const stored = await waitFor(async () => {
        const { rows } = await api(port, "/api/jobs", { data: r.data });
        const found = {};
        for (const role of ROLES) {
          const row = rows.find(x => !x.deleted && x.payload?.company === role.company && x.payload?.role === role.role);
          if (row) found[role.company] = row.id;
        }
        return Object.keys(found).length === ROLES.length ? found : null;
      }, 15000, 300);
      if (stored) ids = stored.value;
      const shown = await page.evaluate(names => names.filter(n => document.getElementById("cards")?.textContent.includes(n)).length, ROLES.map(x => x.company));
      verdict(C.roles, !!stored && shown === ROLES.length,
        `${shown} of ${ROLES.length} roles on the page; ${stored ? `all in GET /api/jobs ${stored.ms} ms after the last Add` : "not all of them reached the server"}`);
    });
    await sleep(1500);
    await shot(page, "2-tracker.png");

    // ---- the live feed: a change made on the server appears without a reload
    await check(C.feed, async () => {
      const id = ids["Check Labs"];
      if (!id) return failed(C.feed, "the role to change is not on the server");
      await page.evaluate(() => { window.__jhVerifyNoReload = 1; document.activeElement?.blur?.(); });
      const { rows } = await api(port, "/api/jobs", { data: r.data });
      const row = rows.find(x => x.id === id);
      const changed = `${row.payload.role} (changed on the server)`;
      const later = new Date(Math.max(Date.now(), Date.parse(row.updated_at) || 0) + 2000).toISOString();
      const t = Date.now();
      await api(port, "/api/jobs", { method: "POST", data: r.data, body: { rows: [{ id, payload: { ...row.payload, role: changed }, updated_at: later, deleted: false }] } });
      const seen = await waitFor(() => page.evaluate(text => document.body.textContent.includes(text) && window.__jhVerifyNoReload === 1, changed), 10000, 200);
      verdict(C.feed, !!seen, seen ? `the page showed "${changed}" ${Date.now() - t} ms after the server stored it, with no reload` : "the change never reached the page");
    });

    // ---- a role's detail
    const firstId = ids["Verify Robotics"];
    const card = firstId ? `.card[data-id="${firstId}"]` : "";
    if (card) {
      await page.click(`${card} .chead`).catch(() => {});
      await page.waitForSelector(`${card}.open`, { timeout: 5000 }).catch(() => {});
      if (links) {
        await page.fill(`${card} input[data-field="link"]`, `http://127.0.0.1:${links.port}/posting`).catch(() => {});
        await sleep(1500);   // the field saves after a pause in typing
      }
      await page.locator(card).scrollIntoViewIfNeeded().catch(() => {});
      await page.evaluate(() => document.activeElement?.blur?.());
      await shot(page, "3-role-detail.png");
    }

    // ---- the toolbar: each button must do something (Clean up is left out:
    // opening it asks the AI agent for a second opinion straight away)
    await check(C.buttons, async () => {
      const overlayOpen = () => page.evaluate(() => !!document.getElementById("overlay")?.classList.contains("open"));
      const closeOverlay = async () => {
        await page.keyboard.press("Escape").catch(() => {});
        if (await overlayOpen()) await page.click("#modalbox [data-action=close-modal]", { timeout: 2000 }).catch(() => {});
        await page.waitForFunction(() => !document.getElementById("overlay")?.classList.contains("open"), null, { timeout: 3000 }).catch(() => {});
      };
      const toggles = [
        ["Priorities", "#wbtn", () => document.getElementById("wpanel").classList.contains("open")],
        ["Table view", "#viewToggle", () => getComputedStyle(document.getElementById("tableWrap")).display !== "none"],
        ["Expand all", "#expandToggle", () => document.querySelectorAll("#cards .card.open").length === document.querySelectorAll("#cards .card").length],
        ["Edit scores", "#editScores", () => document.getElementById("editScores").getAttribute("aria-pressed") === "true"]
      ];
      const modals = [["Profile", "#profilebtn", false], ["Help & glossary", "#helpbtn", true], ["Research prompt", "#promptbtn", true], ["Import data", "#importbtn", true]];
      const good = [], dead = [];
      for (const [name, sel, state] of toggles) {
        const before = await page.evaluate(state);
        await page.click(sel);
        await sleep(300);
        const after = await page.evaluate(state);
        if (after === before) { dead.push(`${name} changed nothing`); continue; }
        await page.click(sel);
        await sleep(300);
        (await page.evaluate(state)) === before ? good.push(name) : dead.push(`${name} did not switch back`);
      }
      for (const [name, sel, inMenu] of modals) {
        if (inMenu && !(await page.evaluate(() => document.getElementById("moremenu").open))) await page.click("#moremenu > summary");
        await page.click(sel);
        const opened = await page.waitForFunction(() => document.getElementById("overlay")?.classList.contains("open"), null, { timeout: 5000 }).then(() => true, () => false);
        opened ? good.push(name) : dead.push(`${name} opened nothing`);
        await closeOverlay();
        if (await page.evaluate(() => document.getElementById("moremenu").open)) await page.click("#moremenu > summary").catch(() => {});
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      verdict(C.buttons, !dead.length, dead.length ? dead.join("; ") : `${good.length} buttons each opened or switched something and switched back or closed`);
    });

    // ---- the export
    await check(C.exportFile, async () => {
      await giveDownloadsBack(browser);
      const file = path.join(r.downloads, "job-search-data.json");
      await page.click("#moremenu > summary");
      await page.click("#exportbtn");
      const got = await waitFor(() => fs.existsSync(file) && readJsonFile(file), 10000, 200);
      const data = got?.value;
      const names = data ? ROLES.filter(x => JSON.stringify(data.jobs || []).includes(x.company)).length : 0;
      const told = await waitFor(() => r.log("desktop.log").includes("notification: Saved "), 3000, 200);
      verdict(C.exportFile, !!data && names === ROLES.length && !!told,
        data ? `job-search-data.json saved in ${got.ms} ms with ${names} of ${ROLES.length} roles; "Saved …" notice ${told ? "sent" : "NOT sent"} (from the shell's log)` : `nothing saved in the download folder (${fs.readdirSync(r.downloads).join(", ") || "empty"})`);
      await page.keyboard.press("Escape").catch(() => {});
    });

    // ---- script alone may not fill the disk: the web view leaves that to the shell
    await check(C.flood, async () => {
      await sleep(5500);   // past the burst window the export's download opened
      phase = "flood";      // the refused downloads are meant to fail: not counted as the app's errors
      let refusedLine = null;
      try {
        await page.evaluate(() => {
          for (let i = 0; i < 12; i++) {
            const a = document.createElement("a");
            a.href = URL.createObjectURL(new Blob([`verify flood ${i}\n`], { type: "text/plain" }));
            a.download = `verify-flood-${i}.txt`;
            document.body.appendChild(a);
            a.click();
            a.remove();
          }
        });
        refusedLine = await waitFor(() => r.log("desktop.log").split("\n").find(l => l.includes("refused a download")), 8000, 200);
        await sleep(2000);
      } finally {
        phase = "use";
      }
      const saved = fs.readdirSync(r.downloads).filter(n => n.startsWith("verify-flood-") && n.endsWith(".txt")).length;
      verdict(C.flood, saved >= 1 && saved <= 3 && !!refusedLine && page.url().startsWith(appUrl),
        `${saved} of 12 saved; ${refusedLine ? `log: "${refusedLine.value.slice(25)}"` : "no refusal in the log"}; the window stayed on ${page.url()}`);
    });

    // ---- the ⚙ Agent panel
    await check(C.agent, async () => {
      await page.click("#agentbtn");
      await page.waitForSelector("#pv-section", { timeout: 20000 });
      await page.waitForSelector("#ph-section", { timeout: 20000 });
      const settled = await waitFor(() => page.evaluate(() => {
        const pv = document.getElementById("pv-providers")?.textContent || "";
        const ph = document.getElementById("ph-body")?.textContent || "";
        return !pv.includes("Checking which AI programs") && !ph.trim().startsWith("Loading");
      }), 30000, 300);
      await page.evaluate(() => { const d = document.getElementById("pv-steps"); if (d) d.open = true; });
      const broken = await page.evaluate(() => document.getElementById("agentbody")?.textContent.includes("couldn't be shown"));
      await sleep(500);
      await shot(page, "4-agent-panel.png");
      await page.evaluate(() => document.getElementById("pv-section").scrollIntoView({ block: "start" }));
      await shot(page, "5-agent-providers.png");
      await page.evaluate(() => document.getElementById("ph-section").scrollIntoView({ block: "start" }));
      await shot(page, "6-agent-phone.png");
      verdict(C.agent, !!settled && !broken,
        `${settled ? `both sections loaded in ${settled.ms} ms` : "the sections were still loading after 30 s"}${broken ? "; a section said it couldn't be shown" : ""}`);
      await page.click("#modalbox [data-action=close-modal]").catch(() => page.keyboard.press("Escape"));
    });

    // ---- a link to another site (last before closing: the default browser comes to the front)
    if (!links) {
      notChecked(C.link, "skipped with --no-browser");
    } else {
      await check(C.link, async () => {
        if (!card) return failed(C.link, "no role to put a link in");
        const target = `http://127.0.0.1:${links.port}`;
        // The posting link typed into the role's detail shows as "Open posting ↗" once the page draws it again.
        await page.reload({ waitUntil: "load", timeout: 20000 });
        if (!(await page.$(`${card}.open`))) await page.click(`${card} .chead`).catch(() => {});
        const button = await page.waitForSelector(`${card} a.btn[href^="${target}/"]`, { timeout: 8000 }).catch(() => null);
        if (!button) return failed(C.link, "the role's Open posting link did not show after the link was typed in");
        await button.click();
        const first = await waitFor(() => links.hits.find(x => x.path === "/posting"), 15000, 200);
        // A link followed in place (not in a new window) goes the same way;
        // the window's own request for it is stopped, which is the point.
        refused.add(`${target}/in-place`);
        await page.evaluate(url => { setTimeout(() => { location.href = url; }, 0); }, `${target}/in-place`);
        const second = await waitFor(() => links.hits.find(x => x.path === "/in-place"), 15000, 200);
        await sleep(800);
        const where = page.url();
        const inWindow = pages(browser).filter(p => { try { return p.url().startsWith(target); } catch { return false; } }).length;
        verdict(C.link, !!first && !!second && where === appUrl && inWindow === 0,
          `"Open posting ↗" (a new-window link): ${first ? "the default browser asked for it" : "never reached the default browser"}; ` +
          `a link followed in place: ${second ? "the default browser asked for it" : "never reached the default browser"}; ` +
          `the window stayed on ${where}${inWindow ? `; ${inWindow} page(s) of the other site in the app` : ""}`);
      });
    }

    await check(C.useErrors, async () => {
      const list = appIssues(issues.filter(i => i.phase === "use"), appUrl);
      const errors = list.filter(i => i.kind !== "console warning");
      const warnings = list.filter(i => i.kind === "console warning");
      verdict(C.useErrors, !errors.length, errors.length ? describeIssues(errors) : `none${warnings.length ? `; warnings: ${describeIssues(warnings)}` : ""}`);
    });

    // ---- close the window: Job Hound stays in the tray
    phase = "closed";
    const nodeBefore = (await nodeChildren(shell.pid))[0]?.pid;
    await check(C.close, async () => {
      const w = (await visibleAppWindows(shell.pid))[0];
      if (!w) return failed(C.close, "no window to close");
      await closeWindow(w.hwnd);
      const gone = await waitFor(async () => (await visibleAppWindows(shell.pid)).length === 0, 8000, 300);
      await sleep(1500);
      const h2 = await health(port, { data: r.data });
      const icons = await trayIconsOf(shell.pid);
      const notice = r.log("desktop.log").includes("notification: Job Hound is still running");
      const saved = r.settings()?.closeNoticeShown === true;
      const good = !!gone && !shell.exited() && alive(nodeBefore) && isJobHound(h2) && icons === 1 && notice && saved;
      verdict(C.close, good,
        `window gone: ${!!gone}; program running: ${!shell.exited()}; server answering: ${isJobHound(h2)}; ` +
        `icons the Windows shell holds for the program's tray window: ${icons}; one-time notice sent: ${notice}; closeNoticeShown saved: ${saved}`);
    });
    browser = null;
    page = null;

    // ---- the tray icon (UI Automation: the icon in the notification area or its overflow)
    await check(C.tray, async () => {
      const t = await win.call("tray", { name: PRODUCT });
      if (!t?.found) return notChecked(C.tray, "the tray icon could not be found through UI Automation (it may be hidden by Windows)");
      const shown = await waitFor(async () => (await visibleAppWindows(shell.pid)).length === 1, 10000, 300);
      verdict(C.tray, !!shown, shown ? `clicked through UI Automation${t.overflow ? " (in the hidden-icons area)" : ""}; the window was back after ${shown.ms} ms` : "clicked, but no window came back");
      const w = (await visibleAppWindows(shell.pid))[0];
      if (w) {
        await closeWindow(w.hwnd);
        await waitFor(async () => (await visibleAppWindows(shell.pid)).length === 0, 8000, 300);
        await sleep(1000);
      }
    });

    // ---- a second copy: it exits, the first shows its window
    await check(C.second, async () => {
      const second = startProgram(env);
      const sx = await waitExit(second, 10000);
      const shown = await waitFor(async () => (await visibleAppWindows(shell.pid)).length === 1, 10000, 300);
      verdict(C.second, sx?.code === 0 && !!shown && !shell.exited(),
        `${sx ? `the second copy exited with code ${sx.code} in ${sx.ms} ms` : "the second copy did not exit"}; ${shown ? `the window was back ${shown.ms} ms later` : "no window came back"}`);
    });

    await check(C.reopen, async () => {
      const upAgain = await waitFor(() => cdpUp(cdp), 15000, 100);
      if (upAgain) browser = await connect(cdp);
      page = browser ? await findPage(browser, appAt(appUrl), 15000) : null;
      if (!page) return failed(C.reopen, "no app page in the reopened window");
      await page.waitForLoadState("load").catch(() => {});
      const shown = await waitFor(() => page.evaluate(names => names.every(n => document.getElementById("cards")?.textContent.includes(n)), ROLES.map(x => x.company)), 10000, 300);
      verdict(C.reopen, !!shown, shown ? `${page.url()} with all ${ROLES.length} roles` : "the roles did not show");
    });

    // ---- kill the server: the shell starts it again and the window reloads
    await check(C.killServer, async () => {
      const before = (await nodeChildren(shell.pid))[0]?.pid;
      if (!before) return failed(C.killServer, "no server process to kill");
      if (page) await page.evaluate(() => { window.__jhVerifyMarker = 1; }).catch(() => {});
      const t = Date.now();
      await taskkill(before);
      await stopsAnswering(port, 5000);
      const back = await jobHoundAnswers(port, 30000);
      const after = (await nodeChildren(shell.pid))[0]?.pid;
      // The shell sends the window through a fresh one-time link to the new
      // run of the server: reloaded means back on the app, not on that page.
      const reloaded = page ? await waitFor(() => page.evaluate(() => window.__jhVerifyMarker === undefined && document.readyState === "complete" &&
        location.pathname !== "/open" && !location.pathname.startsWith("/open/")), 15000, 300) : null;
      const line = r.log("desktop.log").split("\n").find(l => l.includes("starting the server again in"));
      verdict(C.killServer, !!back && !!after && after !== before && !!reloaded,
        `${back ? `answering again ${Date.now() - t} ms after the kill` : "it did not come back"}; node ${before} → ${after || "none"}; window ${reloaded ? "reloaded" : "did NOT reload"}${line ? `; log: "${line.slice(25)}"` : ""}`);
    });

    // ---- --quit
    await check(C.quit, async () => {
      const nodePid = (await nodeChildren(shell.pid))[0]?.pid;
      const q = startProgram(env, ["--quit"]);
      const qx = await waitExit(q, 10000);
      const sx = await waitExit(shell, 15000);
      const down = await stopsAnswering(port, 5000);
      await sleep(300);
      const log = r.log("desktop.log");
      const stop = log.split("\n").filter(l => /the server stopped by itself in \d+ ms \(exit code 0\)/.test(l)).pop();
      const closing = r.log("server.log").includes("Job Hound is closing");
      verdict(C.quit, qx?.code === 0 && sx?.code === 0 && !!down && !alive(nodePid) && !!stop && closing,
        `--quit copy: ${qx ? `exit ${qx.code} in ${qx.ms} ms` : "did not exit"}; program: ${sx ? `exit ${sx.code} ${sx.ms} ms later` : "still running"}; ` +
        `server ${alive(nodePid) ? "STILL RUNNING" : "gone"}; ${stop ? `log: "${stop.slice(25)}"` : "no clean-stop line in desktop.log"}; "Job Hound is closing" in server.log: ${closing}`);
    });
  } catch (e) {
    say(`the main run stopped early: ${e.message.split("\n")[0]}`);
  } finally {
    phase = "after";
    links?.close();
    await quitProgram(r, shell, env);
  }
}

async function killShellRun() {
  plan(C.hidden, C.env, C.killShell);
  const r = newRun("kill-shell");
  const port = await freePort();
  const env = envFor(r, { port });
  // What a user's environment could hold: a preload that does not exist (Node
  // would stop at once), a module folder, and another app to serve.
  const fake = path.join(r.base, "not-the-app");
  fs.mkdirSync(fake, { recursive: true });
  fs.writeFileSync(path.join(fake, "index.html"), "<!doctype html><title>JH-VERIFY-NOT-THE-APP</title>\n");
  env.NODE_OPTIONS = "--require ./jh-verify-missing-preload.cjs";
  env.NODE_PATH = fake;
  env.JOB_HOUND_WEB_ROOT = fake;
  say(`--hidden and kill run: port ${port}, with NODE_OPTIONS, NODE_PATH and JOB_HOUND_WEB_ROOT set`);
  const shell = startProgram(env, ["--hidden"]);
  try {
    const h = await jobHoundAnswers(port);
    await sleep(1500);
    const wins = await visibleAppWindows(shell.pid);
    const icons = await trayIconsOf(shell.pid);
    verdict(C.hidden, !!h && wins.length === 0 && icons === 1,
      `${h ? "server answered" : "server never answered"}; visible windows: ${wins.length}; icons the Windows shell holds for the program's tray window: ${icons}`);
    await check(C.env, async () => {
      if (!h) return failed(C.env, `the server never answered (server.log: ${scrub(r.log("server.log").split("\n").filter(Boolean).slice(-2).join(" / ")) || "empty"})`);
      const page = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) }).then(x => x.text()).catch(() => "");
      const real = page.includes("<title>Job Hound</title>") && !page.includes("JH-VERIFY-NOT-THE-APP");
      verdict(C.env, real, `the server started despite NODE_OPTIONS=--require of a missing file; / served ${real ? "the app that ships" : page.includes("JH-VERIFY-NOT-THE-APP") ? "the JOB_HOUND_WEB_ROOT folder" : "something else"}`);
    });
    await check(C.killShell, async () => {
      const nodePid = (await nodeChildren(shell.pid))[0]?.pid;
      if (!nodePid) return failed(C.killShell, "no server process");
      const t = Date.now();
      await taskkill(shell.pid);
      const gone = await waitFor(() => !alive(nodePid), 8000, 50);
      const down = await stopsAnswering(port, 5000);
      verdict(C.killShell, !!gone && !!down, `${gone ? `the server was gone ${Date.now() - t} ms after the program was killed` : "the server is STILL RUNNING"}; port ${down ? "closed" : "still answering"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
  }
}

async function heldPortRun() {
  plan(C.held, C.remembered);
  const r = newRun("held-port");
  const held = await freePort();
  const dummy = await holdPort(held);
  say(`held port run: port ${held} held by a stand-in that is not Job Hound`);
  let shell = null, again = null;
  const env = envFor(r, { port: held });
  const env2 = envFor(r, {});
  try {
    shell = startProgram(env, ["--hidden"]);
    const saved = await waitFor(() => r.settings()?.port, 15000, 200);
    const to = saved?.value;
    const h = to ? await jobHoundAnswers(to) : null;
    const log = r.log("desktop.log");
    const line = log.split("\n").find(l => l.includes(`port ${held} (JOB_HOUND_PORT): taken by something that is not Job Hound`));
    const notice = log.split("\n").find(l => l.includes("notification: Port "));
    verdict(C.held, !!to && to !== held && !!h && !!line && !!notice,
      `desktop.json port: ${to ?? "none"}; ${h ? `the server answered on ${to}` : "no server on the new port"}; ${line ? "the log names the held port" : "no log line for the held port"}; notice ${notice ? "sent" : "NOT sent"}`);
    await quitProgram(r, shell, env);

    await check(C.remembered, async () => {
      if (!to) return failed(C.remembered, "no port was saved, so it was not started again (it would have used 8787)");
      again = startProgram(env2, ["--hidden"]);
      const h2 = await jobHoundAnswers(to);
      const line2 = await waitFor(() => r.log("desktop.log").split("\n").find(l => l.includes(`port ${to} (remembered)`)), 3000, 200);
      verdict(C.remembered, !!h2 && !!line2, `${h2 ? `the server answered on ${to}` : `nothing on ${to}`}; ${line2 ? `log: "${line2.value.slice(25)}"` : "no 'remembered' line in the log"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
    await quitProgram(r, again, env2);
    dummy.close();
  }
}

async function movedRun() {
  plan(C.moved);
  const r = newRun("moved");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp });
  say(`moved-port run: port ${port}; the server is killed and its port taken before it starts again`);
  const shell = startProgram(env);
  let dummy = null;
  try {
    await check(C.moved, async () => {
      const appUrl = `http://127.0.0.1:${port}/`;
      const up = await waitFor(() => cdpUp(cdp), 30000, 50);
      const browser = up ? await connect(cdp) : null;
      const page = browser ? await findPage(browser, appAt(appUrl), 30000) : null;
      if (!page) return failed(C.moved, "the app never loaded in the window");
      await page.waitForLoadState("load").catch(() => {});
      const nodePid = (await nodeChildren(shell.pid))[0]?.pid;
      if (!nodePid) return failed(C.moved, "no server process");
      await taskkill(nodePid);
      // Taken by a program that answers, but not as Job Hound: the shell must move.
      dummy = (await waitFor(() => holdPort(port).catch(() => null), 3000, 20))?.value || null;
      if (!dummy) return failed(C.moved, `port ${port} could not be taken after the server was killed`);
      const moved = await waitFor(() => { const p = r.settings()?.port; return p && p !== port ? p : null; }, 30000, 200);
      const to = moved?.value;
      const there = to ? await findPage(browser, appAt(`http://127.0.0.1:${to}/`), 20000) : null;
      const h = to ? await jobHoundAnswers(to, 10000) : null;
      await sleep(1500);
      const log = r.log("desktop.log");
      const toBrowser = log.includes("opening a link in the default browser");
      verdict(C.moved, !!to && !!h && !!there && !toBrowser,
        `${to ? `the server moved to ${to} (saved)` : "no new port was saved"}; ${h ? "it answers there" : "nothing answers there"}; ` +
        `the window ${there ? `shows ${there.url()}` : "did NOT follow it"}; default browser ${toBrowser ? "WAS asked to open a link" : "not asked"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
    dummy?.close();
  }
}

async function attachRun() {
  plan(C.attach);
  const r = newRun("attach");
  const port = await freePort();
  say(`attach run: a Job Hound server started outside the program on port ${port}`);
  const dir = serverDir();
  const outsideEnv = { ...cleanEnv(process.env, REPO), JOB_HOUND_PORT: String(port), JOB_HOUND_DATA_DIR: r.data, JOB_HOUND_EXIT_WITH_PARENT: "1" };
  const outside = spawn(path.join(dir, "node.exe"), [path.join(dir, "apps", "server", "src", "index.mjs")], {
    cwd: dir, env: outsideEnv, stdio: ["pipe", "ignore", "ignore"], windowsHide: true
  });
  started.add(outside);
  outside.stdin.on("error", () => {});
  outside.done = new Promise(resolve => outside.once("exit", code => resolve({ code })));
  let shell = null;
  const env = envFor(r, { port });
  try {
    await check(C.attach, async () => {
      const h = await jobHoundAnswers(port);
      if (!h) return failed(C.attach, "the outside server did not start");
      shell = startProgram(env);
      const attached = await waitFor(() => r.log("desktop.log").includes("attaching, starting none"), 15000, 200);
      const shown = await waitFor(async () => (await visibleAppWindows(shell.pid)).length === 1, 15000, 300);
      await sleep(1000);
      const nodes = await nodeChildren(shell.pid);
      const q = startProgram(env, ["--quit"]);
      await waitExit(q, 10000);
      const sx = await waitExit(shell, 15000);
      const still = await health(port, { data: r.data });
      const left = r.log("desktop.log").includes(`leaving the Job Hound server on port ${port} running`);
      verdict(C.attach, !!attached && !!shown && nodes.length === 0 && sx?.code === 0 && isJobHound(still) && left,
        `${attached ? "attached" : "did NOT attach"}; window ${shown ? "opened" : "did not open"}; node processes started: ${nodes.length}; ` +
        `program ${sx ? `exited ${sx.code}` : "still running"}; outside server ${isJobHound(still) ? "still answers" : "STOPPED"}; 'leaving … running' logged: ${left}`);
    });
  } finally {
    await quitProgram(r, shell, env);
    outside.stdin.end();
    if (!(await Promise.race([outside.done, sleep(8000).then(() => null)]))) await taskkill(outside.pid, true);
  }
}

/**
 * A real Job Hound server on the program's preferred port, with a data folder
 * of its own: what another Windows account's server looks like from here (a
 * loopback port is shared by every account), or a development server started
 * with another JOB_HOUND_DATA_DIR. It answers health as Job Hound, but cannot
 * prove it uses the program's data folder, so the program must not attach.
 */
async function notOursRun() {
  plan(C.notOurs);
  const r = newRun("not-ours");
  const otherData = path.join(r.base, "other-account-data");
  fs.mkdirSync(otherData, { recursive: true });
  const port = await freePort();
  const cdp = await freePort();
  say(`another account's server run: a Job Hound server with another data folder on port ${port}, the program's preferred port`);
  const dir = serverDir();
  const otherEnv = { ...cleanEnv(process.env, REPO), JOB_HOUND_PORT: String(port), JOB_HOUND_DATA_DIR: otherData, JOB_HOUND_EXIT_WITH_PARENT: "1" };
  const other = spawn(path.join(dir, "node.exe"), [path.join(dir, "apps", "server", "src", "index.mjs")], {
    cwd: dir, env: otherEnv, stdio: ["pipe", "ignore", "ignore"], windowsHide: true
  });
  started.add(other);
  other.stdin.on("error", () => {});
  other.done = new Promise(resolve => other.once("exit", code => resolve({ code })));
  let shell = null;
  const env = envFor(r, { port, cdp });
  const ownRun = path.join(r.data, "run.json");
  const otherRun = path.join(otherData, "run.json");
  try {
    await check(C.notOurs, async () => {
      const h = await jobHoundAnswers(port);
      const before = readText(otherRun);
      if (!h || !before) return failed(C.notOurs, `the other server ${h ? "answers but wrote no run.json" : "did not start"}`);
      shell = startProgram(env);
      const up = await waitFor(() => cdpUp(cdp), 30000, 50);
      const browser = up ? await connect(cdp) : null;
      const page = browser ? await findPage(browser, u => /^http:\/\/127\.0\.0\.1:\d+\//.test(u) && !isOpenAddress(u), 45000) : null;
      const winPort = page ? Number(new URL(page.url()).port) : 0;
      const own = readJsonFile(ownRun);
      const ownAnswers = winPort ? await jobHoundAnswers(winPort, 10000) : null;
      const log = r.log("desktop.log");
      const said = log.includes(`port ${port} (JOB_HOUND_PORT): a Job Hound server answers there, but it is not this app's`);
      const attached = log.includes("attaching, starting none");
      const nodes = await nodeChildren(shell.pid);
      const q = startProgram(env, ["--quit"]);
      await waitExit(q, 10000);
      const sx = await waitExit(shell, 15000);
      const ownGone = !fs.existsSync(ownRun);
      const otherStill = isJobHound(await health(port));
      const otherKept = readText(otherRun) === before;
      verdict(C.notOurs,
        !!winPort && winPort !== port && own?.port === winPort && !!ownAnswers && said && !attached && nodes.length === 1 &&
          sx?.code === 0 && ownGone && otherStill && otherKept,
        `the window ${winPort ? `shows port ${winPort}${winPort === port ? " (the OTHER server's)" : ""}` : "never showed the app"}; ` +
        `its own run.json ${own ? `names port ${own.port}` : "is MISSING"}; ${ownAnswers ? "its own server answers there" : "no server of its own answers"}; ` +
        `log: ${said ? "says the server on the preferred port is not this app's" : "has NO line about the other server"}${attached ? ", and says it ATTACHED" : ""}; ` +
        `node processes started: ${nodes.length}; quit: ${sx ? `exit ${sx.code}` : "still running"}, its run.json ${ownGone ? "removed" : "LEFT BEHIND"}; ` +
        `the other server ${otherStill ? "still answers" : "STOPPED"}, its run.json ${otherKept ? "untouched" : "CHANGED"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
    other.stdin.end();
    if (!(await Promise.race([other.done, sleep(8000).then(() => null)]))) await taskkill(other.pid, true);
  }
}

async function startingRun() {
  plan(C.starting);
  const r = newRun("starting");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp, serverDir: standIn(r, "slow", { delayMs: 6000 }) });
  const appUrl = `http://127.0.0.1:${port}/`;
  say(`starting-page run: a stand-in server that waits 6 s before it listens, port ${port}`);
  const shell = startProgram(env);
  try {
    await check(C.starting, async () => {
      const up = await waitFor(() => cdpUp(cdp), 15000, 50);
      if (!up) return failed(C.starting, "the web view's debugging port never opened");
      const browser = await connect(cdp);
      const start = await findPage(browser, u => u.includes("starting.html"), 5000);
      let text = "";
      if (start) {
        await start.waitForLoadState("load").catch(() => {});
        text = (await start.textContent("h1").catch(() => "")) || "";
        await shot(start, "7-starting-page.png");
      }
      const app = await findPage(browser, appAt(appUrl), 20000);
      await sleep(800);
      const left = pages(browser).filter(p => { try { return p.url().includes("starting.html"); } catch { return false; } }).length;
      verdict(C.starting, !!start && text.includes("Starting Job Hound") && !!app && left === 0,
        `${start ? `"${text}" at ${start.url()}` : "no starting page"}; ${app ? "then the app's address" : "the app never showed"}; starting pages left: ${left}`);
    });
  } finally {
    await quitProgram(r, shell, env);
  }
}

async function problemRun() {
  plan(C.problem, C.problemButtons);
  const r = newRun("problem");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp, serverDir: standIn(r, "fails") });
  say(`problem-page run: a stand-in server that fails at once, port ${port}`);
  const shell = startProgram(env);
  try {
    const up = await waitFor(() => cdpUp(cdp), 20000, 50);
    const browser = up ? await connect(cdp) : null;
    const first = browser ? await findPage(browser, u => u.includes("problem.html"), 20000) : null;
    await check(C.problem, async () => {
      if (!first) return failed(C.problem, "no problem page");
      await first.waitForLoadState("load").catch(() => {});
      const msg = (await first.textContent("#message").catch(() => "")) || "";
      const lines = (await first.textContent("#lines").catch(() => "")) || "";
      const wins = await visibleAppWindows(shell.pid);
      await shot(first, "8-problem-page.png");
      verdict(C.problem, /stopped while it was starting \(exit code 1\)/.test(msg) && lines.includes("this stand-in server was told to fail") && wins.length === 1 && !shell.exited(),
        `message: "${msg}"; ${lines.split("\n").length} log lines shown${lines.includes("told to fail") ? " (the server's own)" : ""}; visible windows: ${wins.length}`);
    });
    await check(C.problemButtons, async () => {
      if (!first) return failed(C.problemButtons, "no problem page");
      await first.click("#retry");
      const tried = await waitFor(() => r.log("desktop.log").includes("trying again (from the problem page)"), 8000, 200);
      // A new problem page (a new window) replaces the first once the second try fails too.
      const next = (await waitFor(() => pages(browser).find(p => p !== first && !p.isClosed() && p.url().includes("problem.html")), 20000, 200))?.value;
      if (!next) return failed(C.problemButtons, `${tried ? "Try again reached the shell" : "Try again did NOT reach the shell"}, but no new problem page came`);
      await next.waitForLoadState("load").catch(() => {});
      await next.click("#quit");
      const sx = await waitExit(shell, 15000);
      verdict(C.problemButtons, !!tried && sx?.code === 0,
        `Try again: ${tried ? "the shell tried again and showed the page again" : "not seen in the log"}; Quit: ${sx ? `the program exited with code ${sx.code}` : "the program is still running"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
  }
}

async function quitAsksRun() {
  plan(C.quitAsks);
  const r = newRun("quit-asks");
  const port = await freePort();
  const env = envFor(r, { port, serverDir: standIn(r, "busy", { running: 1 }) });
  say(`quit question run: a stand-in server reporting a running task, port ${port}`);
  const shell = startProgram(env, ["--hidden"]);
  try {
    await check(C.quitAsks, async () => {
      const h = await jobHoundAnswers(port);
      if (!h) return failed(C.quitAsks, "the stand-in server did not answer");
      const dialog = async () => (await waitFor(async () => (await windowsOf(shell.pid)).find(w => w.visible && w.cls === "#32770"), 10000, 300))?.value;
      const gone = hwnd => waitFor(async () => !(await windowsOf(shell.pid)).some(w => w.visible && w.hwnd === hwnd), 8000, 200);
      const answered = what => r.log("desktop.log").split("\n").filter(l => l.includes(`the quit question was answered: ${what}`)).length;
      const cancelled = () => r.log("desktop.log").split("\n").filter(l => l.includes("quit cancelled")).length;
      const ask = async () => {
        const q = startProgram(env, ["--quit"]);
        await waitExit(q, 10000);
        return dialog();
      };
      // Each answer the way a person gives it: the two buttons by their names, and the window's close box.
      const tried = [];
      let texts = "";
      const keeps = async (how, answer, act) => {
        const before = cancelled();
        const d = await ask();
        if (!d) { tried.push(`${how}: no question was shown`); return false; }
        if (!texts) texts = asList(await win.call("texts", { hwnd: d.hwnd })).join(" / ");
        const pressed = await act(d);
        if (pressed === false) { tried.push(`${how}: the button was not found${seenLast ? ` (elements of that name: ${seenLast})` : ""}`); return false; }
        await gone(d.hwnd);
        const logged = await waitFor(() => answered(answer) > 0 && cancelled() > before, 5000, 200);
        const ok = !!logged && !shell.exited() && isJobHound(await health(port, { data: r.data }));
        tried.push(`${how}: ${ok ? `kept running (log: "answered: ${answer}", "quit cancelled")` : `log answered "${answer}": ${answered(answer) > 0}; quit cancelled: ${cancelled() > before}; running: ${!shell.exited()}`}`);
        return ok;
      };
      let seenLast = "";
      const press = name => async d => {
        const v = await win.call("press", { hwnd: d.hwnd, name });
        seenLast = v?.seen || "";
        return v?.found === true;
      };
      const keptByButton = await keeps("pressing Keep running", "Keep running", press("Keep running"));
      const keptByClose = await keeps("closing the question", "closed without an answer", async d => { await closeWindow(d.hwnd); });
      const d3 = await ask();
      const quitPressed = d3 ? await press("Quit")(d3) : false;
      const sx = await waitExit(shell, 15000);
      const quitLogged = answered("Quit") > 0;
      tried.push(`pressing Quit: ${!d3 ? "no question was shown" : !quitPressed ? `the button was not found${seenLast ? ` (elements of that name: ${seenLast})` : ""}` : sx ? `exit ${sx.code}${quitLogged ? ' (log: "answered: Quit")' : ""}` : "still running"}`);
      verdict(C.quitAsks, texts.includes("A task is still running. Quit anyway?") && keptByButton && keptByClose && quitPressed && sx?.code === 0 && quitLogged,
        `the question read: "${texts}"; ${tried.join("; ")}`);
    });
  } finally {
    await quitProgram(r, shell, env);
  }
}

function alwaysNotChecked() {
  notChecked("the tray menu (Open Job Hound, Open in browser, Start when I sign in, Quit Job Hound)",
    "a menu on the taskbar is not driven here; ticking Start when I sign in would write the real sign-in entry in the registry, and Open in browser would open the default browser. " +
    "Its Open and Quit call what the tray click, second copies and --quit checked; scripts/verify-browser.mjs checks that a one-time link lets a real browser in");
  notChecked("notifications appear on screen", "only that the shell sent each notice (its log) is checked, not what Windows shows");
  notChecked("the problem page's Open the log folder button", "it would open an Explorer window on the screen");
  notChecked("file pickers, copy and paste and printing in the window", "not driven (they open system windows or touch the clipboard): the web view's own defaults are in place");
}

// ---------- the install cycle ----------

const UNINSTALL_KEY = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT}`;
const RUN_KEY = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
// Where the installer remembers its folder (NSIS "MANUPRODUCTKEY").
const PUBLISHER_KEY = `HKEY_CURRENT_USER\\Software\\${CONF.bundle?.publisher || "jobhound"}`;
const INSTALL_KEY = `${PUBLISHER_KEY}\\${PRODUCT}`;
let installKeyBefore = "";

async function shortcutPaths() {
  const f = await win.call("folders");
  return [path.join(f.programs, `${PRODUCT}.lnk`), path.join(f.desktop, `${PRODUCT}.lnk`)];
}

/** Refuses (a sentence) when an install would replace something real. */
async function installPreflight() {
  const why = [];
  if (await win.call("regkey", { key: UNINSTALL_KEY })) why.push(`${PRODUCT} is already installed (it has an uninstall entry)`);
  if (await win.call("regvalue", { key: RUN_KEY, name: PRODUCT })) why.push(`a "${PRODUCT}" sign-in entry already exists`);
  for (const s of await shortcutPaths()) if (fs.existsSync(s)) why.push(`a shortcut named "${path.basename(s)}" already exists in ${path.basename(path.dirname(s))}`);
  // The folder an earlier real install remembered, to put back afterwards
  // (one naming an earlier check's temporary folder is not worth keeping).
  const before = String((await win.call("regget", { key: INSTALL_KEY, name: "(default)" })) || "");
  installKeyBefore = before.toLowerCase().startsWith(path.join(os.tmpdir(), "jh-verify-").toLowerCase()) ? "" : before;
  return why;
}

async function install(setup) {
  plan(C.install);
  const dir = path.join(TEMP, "installed", "JobHound");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  say(`installing ${path.basename(setup)} silently into the temporary folder`);
  const t = Date.now();
  // NSIS: /D= must come last and must not be quoted, even with spaces in it.
  // Verbatim arguments are not quoted, so the installer's own name (which has
  // a space in it) is quoted here by hand.
  const child = spawn(setup, ["/S", `/D=${dir}`], { argv0: `"${setup}"`, windowsVerbatimArguments: true, stdio: "ignore", windowsHide: true });
  const code = await new Promise(resolve => { child.once("exit", c => resolve(c)); child.once("error", () => resolve(null)); });
  const exe = path.join(dir, BINARY);
  const parts = {
    program: fs.existsSync(exe),
    node: fs.existsSync(path.join(dir, "server", "node.exe")),
    server: fs.existsSync(path.join(dir, "server", "apps", "server", "src", "index.mjs")),
    uninstaller: fs.existsSync(path.join(dir, "uninstall.exe")),
    entry: await win.call("regkey", { key: UNINSTALL_KEY }),
    shortcuts: (await shortcutPaths()).map(s => fs.existsSync(s))
  };
  const where = String((await win.call("regget", { key: UNINSTALL_KEY, name: "InstallLocation" })) || "").replace(/"/g, "");
  const good = code === 0 && parts.program && parts.node && parts.server && parts.uninstaller && parts.entry && path.resolve(where || "x") === path.resolve(dir);
  verdict(C.install, good,
    `installer exit ${code} after ${Math.round((Date.now() - t) / 1000)} s; program ${parts.program}, node ${parts.node}, server ${parts.server}, uninstaller ${parts.uninstaller}; ` +
    `uninstall entry ${parts.entry} (location ${where ? (path.resolve(where) === path.resolve(dir) ? "the temporary folder" : "ELSEWHERE") : "none"}); Start menu shortcut ${parts.shortcuts[0]}; desktop shortcut ${parts.shortcuts[1]}`);
  return good || parts.program ? { dir, exe } : { dir, exe: "" };
}

async function uninstall(dir) {
  plan(C.uninstall);
  const un = path.join(dir, "uninstall.exe");
  if (!fs.existsSync(un)) return failed(C.uninstall, "no uninstall.exe in the install folder");
  say("uninstalling silently");
  await run(un, ["/S"]);
  // The uninstaller runs a copy of itself and returns at once: wait for its work.
  const done = await waitFor(async () => !fs.existsSync(dir) && !(await win.call("regkey", { key: UNINSTALL_KEY })), 120000, 500);
  const shortcuts = (await shortcutPaths()).filter(s => fs.existsSync(s)).map(s => path.basename(path.dirname(s)) + "\\" + path.basename(s));
  const entry = await win.call("regkey", { key: UNINSTALL_KEY });
  const leftovers = [];
  if (fs.existsSync(dir)) leftovers.push(`the folder (${fs.readdirSync(dir).length} entries)`);
  if (entry) leftovers.push("the uninstall entry");
  leftovers.push(...shortcuts);
  // The installer remembers its folder in HKCU\Software\<publisher>\<product>,
  // and a silent uninstall keeps it (only "delete the application data"
  // removes it, and that also deletes the real settings folders). It names
  // this run's temporary folder, so it is removed here (or set back to what
  // it said before the install).
  const shown = `HKCU\\Software\\${path.basename(PUBLISHER_KEY)}\\${PRODUCT}`;
  const kept = await win.call("regkey", { key: INSTALL_KEY });
  const dropped = kept && (await win.call("regdropinstall", { key: INSTALL_KEY, parent: PUBLISHER_KEY, prefix: TEMP, before: installKeyBefore }));
  const extra = !kept ? "" : dropped
    ? `; the uninstaller kept the installer's own key (${shown}, naming the temporary folder): ${installKeyBefore ? "set back to the folder it named before" : "removed here"}`
    : `; left in the registry: ${shown} (it does not name this run's folder, so it was left alone)`;
  verdict(C.uninstall, !!done && !leftovers.length,
    `${done ? `done in ${Math.round(done.ms / 1000)} s` : "not finished after 120 s"}; ${leftovers.length ? `left behind: ${leftovers.join(", ")}` : "folder, Start menu shortcut, desktop shortcut and uninstall entry are gone"}${extra}`);
}

// ---------- cleanup ----------

const PROFILE_DIRS = [path.join(process.env.APPDATA || "", IDENTIFIER), path.join(process.env.LOCALAPPDATA || "", IDENTIFIER)];
let profileBefore = [];
let baseline = new Set();

async function cleanup(keep) {
  for (const child of started) if (child.exitCode === null && child.signalCode === null) await taskkill(child.pid, true);
  // Anything still running from the program's folder or the temporary
  // folder that was not running when the check began (servers, stand-ins).
  const roots = [path.dirname(EXE), TEMP].filter(Boolean).map(p => path.resolve(p).toLowerCase() + path.sep);
  try {
    for (const p of await processes()) {
      const exe = (p.path || "").toLowerCase();
      if (!baseline.has(p.pid) && roots.some(r => exe.startsWith(r))) await taskkill(p.pid, true);
    }
  } catch { /* the helper is gone */ }
  // The window-state plugin always creates the real settings folder (empty)
  // even when the settings live elsewhere: remove it if this check made it.
  PROFILE_DIRS.forEach((dir, i) => {
    if (profileBefore[i] || !fs.existsSync(dir)) return;
    const left = [];
    const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : left.push(e.name); };
    try { walk(dir); } catch { /* unreadable */ }
    if (!left.length) rmrf(dir);
    else say(`note: ${scrub(dir)} was created by this check and holds ${left.length} file(s); it was left in place`);
  });
  if (!keep && TEMP) {
    await sleep(1000);
    if (!rmrf(TEMP)) say(`note: the temporary folder could not be removed completely: ${scrub(TEMP)}`);
  }
}

// ---------- main ----------

async function main() {
  let opts;
  try { opts = parseOptions(process.argv.slice(2)); }
  catch (e) { console.error(e.message); return 2; }
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter(l => l.startsWith("//")).slice(0, 26).join("\n"));
    return 0;
  }
  if (process.platform !== "win32") { console.error("verify.mjs drives the Windows build; it runs on Windows only."); return 2; }
  EXE = opts.exe || DEFAULT_EXE;
  if (!opts.installer && !fs.existsSync(EXE)) {
    console.error(`There is no program at ${EXE}. Build it first (npm run build:exe in apps/desktop), or name one with --exe.`);
    return 2;
  }
  if (opts.installer && !fs.existsSync(opts.installer)) { console.error(`There is no installer at ${opts.installer}.`); return 2; }

  TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "jh-verify-"));
  OUT = opts.out || path.join(DESKTOP, "verify-out", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + (opts.installer ? "-installed" : ""));
  fs.mkdirSync(OUT, { recursive: true });
  profileBefore = PROFILE_DIRS.map(d => fs.existsSync(d));
  win = new WinHelper(path.join(TEMP, "win-helper.ps1"));
  let stopping = false;
  const onSignal = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping: cleaning up what the check started…");
    await cleanup(opts.keep);
    win.close();
    process.exit(130);
  };
  process.on("SIGINT", onSignal);

  let refused = "";
  try {
    await win.ready;
    baseline = new Set((await processes()).map(p => p.pid));
    if (await win.call("findclass", { cls: `${IDENTIFIER}-sic` })) {
      refused = `A ${PRODUCT} desktop app is already running. Quit it first: this check starts its own copies, and a second copy (or --quit) would reach the running one.`;
    }
    let installed = null;
    if (!refused && opts.installer) {
      const why = await installPreflight();
      if (why.length) refused = `The install cycle would replace something that is already here: ${why.join("; ")}. Nothing was installed.`;
      else {
        installed = await install(opts.installer);
        if (installed.exe) EXE = installed.exe;
        else refused = "The installed program was not found, so it was not checked.";
      }
    }
    if (!refused || installed) {
      if (!refused) {
        say(`checking ${scrub(EXE)} (${fs.statSync(EXE).size.toLocaleString("en-US")} bytes)`);
        await mainRun(opts);
        await killShellRun();
        await heldPortRun();
        await movedRun();
        await attachRun();
        await notOursRun();
        await startingRun();
        await problemRun();
        await quitAsksRun();
        alwaysNotChecked();
      }
      if (installed) {
        // Nothing of the installed program may still run while it is removed.
        for (const child of started) if (child.exitCode === null && child.signalCode === null) await taskkill(child.pid, true);
        await sleep(1500);
        await uninstall(installed.dir);
      }
    }
  } catch (e) {
    say(`the check stopped: ${e.stack || e}`);
    failed("the check ran to the end", e.message);
  } finally {
    await cleanup(opts.keep);
    win.close();
  }

  if (refused) {
    console.error(refused);
    if (!results.length) return 2;
  }
  for (const name of PLAN) if (!results.some(r => r.name === name)) notChecked(name, "not reached (an earlier step of the same run failed)");
  const count = s => results.filter(r => r.status === s).length;
  const summary = `${count("ok")} ok, ${count("FAILED")} failed, ${count("not checked")} not checked`;
  const lines = results.map(r => `${r.status.padEnd(11)}  ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
  fs.writeFileSync(path.join(OUT, "results.txt"), scrub([`${PRODUCT} desktop check, ${new Date().toISOString()}`, `program: ${path.basename(EXE)}${opts.installer ? " (installed)" : ""}`, "", ...lines, "", summary, ""].join("\n")));
  console.log("");
  console.log(summary);
  console.log(`Screenshots and results: ${OUT}${shots.length ? ` (${shots.join(", ")})` : ""}`);
  if (opts.keep) console.log(`Temporary folders kept: ${TEMP}`);
  return count("FAILED") ? 1 : refused ? 2 : 0;
}

main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });
