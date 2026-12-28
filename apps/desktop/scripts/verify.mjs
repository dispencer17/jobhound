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
//   --only <groups>        only these groups of checks, with commas between:
//                          main, hidden, held-port, moved, attach, not-ours,
//                          starting, problem, quit-asks, unread, leftovers,
//                          connect, connect-more (only main opens the default
//                          browser)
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
// The connect group stands in for a user's second computer: the program opens
// the Job Hound of a "main computer", a real server from the same files with a
// data folder and port of its own, reached at this computer's own Tailscale
// address (as that server finds it), which the server takes for another
// device. Without a Tailscale address those checks are "not checked". The
// address is written <tailscale> in what is printed and saved.
//
// The connect-more group needs a main computer that behaves badly (holds its
// health answer, answers health but never sends its page), so it has a small
// stand-in in this script, on the same address, and for a home network on this
// computer's own home address (written <home>). To see whose window has the
// focus, it opens a small window of its own as "the program the user types
// in"; if someone uses the computer meanwhile, that check is "not checked".
// The leftovers group has a stand-in for the browser a sign-in opens: a small
// program that shows a window. No real browser is opened by either.
//
// Nothing here starts a search, reads a posting or calls an AI provider: the
// first-launch walk-through is left with Finish later (never Finish, which
// switches the weekly search on), roles are typed in by hand (no link, so no
// lookup), and Run now is never pressed. Everything started is stopped at the end, and
// the exit code is 1 if any check failed (2 if it refused to start).
//
// Windows only, like the shell's checks: macOS and Linux are not built yet.
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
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
  const o = { exe: "", installer: "", out: "", browser: true, keep: false, only: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value.`);
      return v;
    };
    if (a === "--exe") o.exe = path.resolve(value());
    else if (a === "--installer") o.installer = path.resolve(value());
    else if (a === "--out") o.out = path.resolve(value());
    else if (a === "--only") o.only = value().split(",").map(g => g.trim()).filter(Boolean);
    else if (a === "--no-browser") o.browser = false;
    else if (a === "--keep") o.keep = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`Unknown option ${a}. See the top of scripts/verify.mjs.`);
  }
  if (o.exe && o.installer) throw new Error("Give --exe or --installer, not both.");
  const unknown = o.only.filter(g => !Object.hasOwn(GROUPS, g));
  if (unknown.length) throw new Error(`No group of checks is called ${unknown.join(", ")}. There are: ${Object.keys(GROUPS).join(", ")}.`);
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
// the one-time link a window was let in with (written /open/…: until it
// is used or runs out, it lets a browser in), and this computer's Tailscale
// address (<tailscale>).
const OWN_ADDRESSES = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => list.filter(a => a.family === "IPv4").map(a => ({ name, address: a.address })));
const HOME_ADDRESS = OWN_ADDRESSES.find(a => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address) && !/virtual|vethernet|wsl|docker/i.test(a.name))?.address || "";
const TAILSCALE_ADDRESS = OWN_ADDRESSES.find(a => /tailscale/i.test(a.name) && /^100\./.test(a.address))?.address || "";
const PRIVATE_WORDS = [...new Set([os.userInfo().username, os.hostname()].filter(w => w && w.length >= 3))];
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function scrub(text) {
  let s = String(text);
  if (PRIVATE_WORDS.length) s = s.replace(new RegExp(`\\b(?:${PRIVATE_WORDS.map(escapeRe).join("|")})\\b`, "gi"), "<user>");
  s = s.replace(/\/open\/[^\s"'<>)\]]+/g, "/open/…");
  s = s.replace(/\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g, "<tailscale>");
  if (HOME_ADDRESS) s = s.replaceAll(HOME_ADDRESS, "<home>");
  return s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}
/** The same, inside a page, before a screenshot (text, form values, titles). */
function scrubInPage(words) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = words.length ? new RegExp(`\\b(?:${words.map(esc).join("|")})\\b`, "gi") : null;
  const mail = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const tailscale = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g;
  const clean = t => (re ? String(t).replace(re, "<user>") : String(t)).replace(mail, "<email>").replace(tailscale, "<tailscale>");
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
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr menu, int at);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr menu, uint at, StringBuilder s, int n, uint flags);
  // The items of the menu a popup window (class #32768) shows: "<command id>|<text>" (MN_GETHMENU, MF_BYPOSITION).
  public static List<string> MenuItems(IntPtr popup) {
    var found = new List<string>();
    var menu = SendMessage(popup, 0x01E1, IntPtr.Zero, IntPtr.Zero);
    for (int i = 0, n = GetMenuItemCount(menu); i < n; i++) {
      var t = new StringBuilder(256); GetMenuString(menu, (uint)i, t, 256, 0x400);
      found.Add(GetMenuItemID(menu, i) + "|" + t);
    }
    return found;
  }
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
      "findclass" { $out = ([JhVerifyWin]::FindWindow([string]$req.cls, [NullString]::Value) -ne [IntPtr]::Zero) }
      "post" { $out = [JhVerifyWin]::PostMessage([IntPtr][long]$req.hwnd, [uint32]$req.msg, [IntPtr][long]$req.wparam, [IntPtr][long]$req.lparam) }
      "menuitems" {
        $out = @([JhVerifyWin]::MenuItems([IntPtr][long]$req.hwnd) | ForEach-Object {
          $p = $_.Split("|", 2)
          [pscustomobject]@{ id = [long]$p[0]; text = $p[1] }
        })
      }
      "front" { $out = [JhVerifyWin]::GetForegroundWindow().ToInt64() }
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
const frontWindow = async () => Number(await win.call("front"));
/**
 * Choose `name` in the program's tray menu. The menu is opened as a right
 * click on the icon opens it (the message the Windows shell sends for one; it
 * comes up at the mouse pointer), its items are read, it is closed, and the
 * program gets the message that choosing the item sends. → the items' texts,
 * or null when there was no menu or no such item.
 */
async function pressInTray(pid, name) {
  const icon = (await windowsOf(pid)).find(w => w.cls === "tray_icon_app");
  if (!icon) return null;
  await win.call("post", { hwnd: icon.hwnd, msg: 6002, wparam: 0, lparam: 0x0205 });
  const popup = (await waitFor(async () => (await windowsOf(pid)).find(w => w.visible && w.cls === "#32768"), 5000, 30))?.value;
  if (!popup) return null;
  const items = asList(await win.call("menuitems", { hwnd: popup.hwnd }));
  await win.call("post", { hwnd: popup.hwnd, msg: 0x0100, wparam: 0x1B }); // Esc
  await waitFor(async () => !(await windowsOf(pid)).some(w => w.visible && w.cls === "#32768"), 3000, 30);
  const item = items.find(i => i.text === name);
  if (!item) return null;
  await win.call("post", { hwnd: icon.hwnd, msg: 0x0111, wparam: item.id }); // WM_COMMAND
  return items.map(i => i.text).filter(Boolean);
}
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
 *   kind "opens": answers at once, having started the programs in `starts`
 *                 ([program, ...arguments]; a name alone is one in this
 *                 folder), whose process ids it writes to started.json in the
 *                 data folder; with `stays` it does not stop when it is told to
 * Like the real server, "slow" and "busy" write run.json into their data
 * folder once they listen and prove each nonce with its secret: the program
 * takes no server as its own until it does. They say health API 2 (the only
 * one the program takes), and answer the one-time links the program sends its
 * window to (/open and /open/<ticket>) with a 303 to the start: they check no
 * ticket and need no key file.
 */
function standIn(r, kind, { delayMs = 0, running = 0, starts = [], stays = false } = {}) {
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
const programs = ${JSON.stringify(starts)};
if (programs.length) {
  const { spawn } = await import("node:child_process");
  const pids = programs.map(([program, ...args]) => {
    // Node ends its own children with itself. What an AI program opens is not
    // one of them, and no "detached" program is either.
    const child = spawn(path.resolve(process.cwd(), program), args, { stdio: "ignore", cwd: path.parse(process.cwd()).root, detached: true });
    child.unref();
    return child.pid;
  });
  fs.writeFileSync(path.join(process.env.JOB_HOUND_DATA_DIR, "started.json"), JSON.stringify(pids));
}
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
const bye = () => {
  if (${stays}) return;
  console.log("stand-in server: stdin closed, stopping");
  process.exit(0);
};
process.stdin.on("end", bye);
process.stdin.on("close", bye);
process.stdin.resume();
`;
  fs.writeFileSync(path.join(dir, "apps", "server", "src", "index.mjs"), body);
  return dir;
}

/**
 * The program's own server files, started by this script rather than by the
 * program, on `data` and `port`. What it prints is kept in `output`. It ends
 * with this script (JOB_HOUND_EXIT_WITH_PARENT).
 */
function outsideServer(data, port, { node = path.join(serverDir(), "node.exe") } = {}) {
  const dir = serverDir();
  const child = spawn(node, [path.join(dir, "apps", "server", "src", "index.mjs")], {
    cwd: dir,
    env: { ...cleanEnv(process.env, REPO), JOB_HOUND_PORT: String(port), JOB_HOUND_DATA_DIR: data, JOB_HOUND_EXIT_WITH_PARENT: "1" },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true
  });
  started.add(child);
  child.output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", d => { child.output = (child.output + d).slice(-200000); });
  }
  child.stdin.on("error", () => {});
  child.done = new Promise(resolve => {
    child.once("exit", code => resolve({ code }));
    child.once("error", err => resolve({ code: null, error: err.message }));
  });
  return child;
}

/** Stop it the way the program stops its own: its stdin ends. */
async function stopOutside(child) {
  child.stdin.end();
  if (!(await Promise.race([child.done, sleep(8000).then(() => null)]))) await taskkill(child.pid, true);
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
  // A service worker's own request has no frame, and asking for it throws.
  const pageOf = request => { try { return pageUrl(request.frame()?.page()); } catch { return ""; } };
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
    issues.push({ phase, kind: "request failed", text: `${r.method()} ${r.url()} ${why}`, page: pageOf(r) });
  });
  context.on("response", r => {
    if (r.status() >= 400) issues.push({ phase, kind: `HTTP ${r.status()}`, text: `${r.request().method()} ${r.url()}`, page: pageOf(r.request()) });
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
  agent: "the Agent panel shows its section on AI providers & models and the one on other devices",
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
  connectLink: "on this computer's own list the page is told that the program can connect (window.__JH_DESKTOP__.connect), and going to /desktop/connect opens the connect page while the app stays open",
  connectAsks: "connecting while a task runs on this computer asks first; Keep running keeps everything as it was",
  connectPage: "connect: the address and code typed into the connect page open the main computer's pairing page with the code filled in",
  connectPair: "connect: Pair lets the window in and its roles show; the code is in no log and not in desktop.json",
  connectAdd: "connected: a role added in the window arrives in the main computer's data, with no script errors on the way",
  connectNoShell: "connected: the main computer's page has no __JH_DESKTOP__ and can call no command of the program",
  connectOpen: "connected: /open and a new window on the main computer's address are refused; the window stays and no browser opens",
  connectAlone: "connected: this computer's own server is stopped and none runs; its run.json is gone and its data folder is not touched",
  connectHidden: "connected: --hidden opens no window although the main computer answers, and starts no server",
  connectAway: "connected, main computer off: a restart shows the page that says it cannot be reached, and starts no server here",
  connectBack: "connected: once the main computer is on again the app returns by itself, still paired",
  connectClose: "connected: closing the window sends a notice that speaks of no searches; opened again with the main computer off, the page that says so comes",
  connectOwn: "Use this computer on its own: asks first; Stay connected changes nothing; then this computer's own list is back, unchanged",
  connectQuit: "connected: --quit ends the program with its window open, in the tray only, and on the page that says the main computer cannot be reached",
  connectBroken: "a connect value that cannot be used: the connect page says so, no server starts here, the settings and the data folder stay as they are, and --quit ends the program",
  unread: "desktop.json cannot be read: the problem page offers Use this computer on its own; Not now changes nothing; when the file cannot be written either the page says so; when it can, this computer's own list opens",
  missedServer: "a Job Hound server the program did not start, whose run.json is gone: connecting is refused while it runs, and goes through once it is stopped",
  unreadServer: "desktop.json cannot be read and a Job Hound server the program did not start runs here: connecting is refused",
  leftQuit: "a browser opened from the server (as a sign-in does) stays open after --quit, and a helper of Job Hound's own that outlived the server is gone",
  leftBadly: "a server that does not stop when told: on quit the programs it was running end, the browser with a window stays",
  leftConnect: "connecting leaves such a browser open too; the server started here afterwards still ends with the program, killed or not",
  stranger: "a Tailscale address that this computer's Tailscale does not carry is refused at once, typed or saved, and the page that says so stays",
  homeWarn: "a home address asks once before it opens (not encrypted), and desktop.json then says that the user went on with it",
  homeSaved: "a saved home address without that is not opened: the page says why, and nothing is asked there; Change address, Connect, Connect anyway opens it",
  cancelAsking: "Cancel while the connect page is connecting: the page goes, and an answer that comes afterwards changes nothing",
  cancelQuestion: "closing the connect page while the question about a running task is up: Connect in that question changes nothing any more",
  noPage: "a main computer that answers but never sends its page: the page is asked for once more, then the page that says it cannot be reached comes; it opens by itself later",
  slowPage: "a page that has begun to come is not given up on, however long the rest takes",
  trayAddress: "connected and open: the tray menu has Change address…, which opens the connect page with the address filled in, and Cancel goes back to the app",
  focusKept: "the main computer comes back while the user types in another program: the window shows, and the focus stays where it was",
  focusTaken: "the main computer comes back while the page that says it cannot be reached has the focus: the app's window takes it",
  install: "the installer installs silently into the chosen folder",
  uninstall: "uninstalling removes the program's folder, its shortcuts and its uninstall entry"
};

const ROLES = [
  { company: "Verify Robotics", role: "Process Engineer", loc: "Remote", salary: "$120K–$140K" },
  { company: "Check Labs", role: "Manufacturing Engineer", loc: "Example City", salary: "$110K" },
  { company: "Sample Works", role: "Quality & Food Safety Engineer II", loc: "Anytown", salary: "" }
];

/** Type a role in by hand, as a person does (no link, so no lookup task starts). */
async function typeRole(page, role) {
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

/** The question the program asks now (a task dialog of its own); undefined when none comes. */
const questionOf = async pid => (await waitFor(async () => (await windowsOf(pid)).find(w => w.visible && w.cls === "#32770"), 10000, 300))?.value;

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
      for (const role of ROLES) await typeRole(page, role);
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
        ["Show map", "#mapToggle", () => !document.getElementById("mapWrap").hidden],
        ["Expand all", "#expandToggle", () => document.querySelectorAll("#cards .card.open").length === document.querySelectorAll("#cards .card").length, true]
      ];
      const press = async (sel, inMenu) => {
        if (inMenu && !(await page.evaluate(() => document.getElementById("moremenu").open))) await page.click("#moremenu > summary");
        await page.click(sel);
      };
      const modals = [["Profile", "#profilebtn", false], ["Help and glossary", "#helpbtn", true], ["Research prompt", "#promptbtn", true], ["Import data", "#importbtn", true]];
      const good = [], dead = [];
      for (const [name, sel, state, inMenu] of toggles) {
        const before = await page.evaluate(state);
        await press(sel, inMenu);
        await sleep(300);
        const after = await page.evaluate(state);
        if (after === before) { dead.push(`${name} changed nothing`); continue; }
        await press(sel, inMenu);
        await sleep(300);
        (await page.evaluate(state)) === before ? good.push(name) : dead.push(`${name} did not switch back`);
      }
      for (const [name, sel, inMenu] of modals) {
        await press(sel, inMenu);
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

    // ---- the Agent panel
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
  const outside = outsideServer(r.data, port);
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
    await stopOutside(outside);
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
  const other = outsideServer(otherData, port);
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
    await stopOutside(other);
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
      const gone = hwnd => waitFor(async () => !(await windowsOf(shell.pid)).some(w => w.visible && w.hwnd === hwnd), 8000, 200);
      const answered = what => r.log("desktop.log").split("\n").filter(l => l.includes(`the quit question was answered: ${what}`)).length;
      const cancelled = () => r.log("desktop.log").split("\n").filter(l => l.includes("quit cancelled")).length;
      const ask = async () => {
        const q = startProgram(env, ["--quit"]);
        await waitExit(q, 10000);
        return questionOf(shell.pid);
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

// ---------- another computer's Job Hound ----------

const role = (id, company, title) => ({ id, company, role: title, loc: "Remote", salary: "" });
const ROLES_THERE = [role("verify-there-1", "Main Computer Works", "Test Engineer"), role("verify-there-2", "Other List Labs", "Process Engineer")];
const TYPED_THERE = role("", "Typed While Connected", "Controls Engineer");
const ROLE_HERE = role("verify-here-1", "Only On This Computer", "Design Engineer");
const jobRows = roles => ({ rows: roles.map(({ id, ...payload }) => ({ id, payload, updated_at: new Date().toISOString(), deleted: false })) });

/** Whether the page shows a role of each of these companies, waited for. */
const showsRoles = (page, roles, ms = 15000) => waitFor(() => page.evaluate(names => {
  const text = document.getElementById("cards")?.textContent || "";
  return names.every(n => text.includes(n));
}, roles.map(x => x.company)), ms, 150);
const shellPage = name => url => url.startsWith(`http://tauri.localhost/${name}`);

/** Each file under `dir` → its time and contents, to see later whether anything was written there. */
function folderState(dir) {
  const state = new Map();
  // One that cannot be read is in use (a server holds its run.lock that way).
  const what = p => {
    try { return `${fs.statSync(p).mtimeMs} ${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`; }
    catch (e) { return `not readable (${e.code})`; }
  };
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { state.set(path.relative(dir, p), "folder"); walk(p); }
      else state.set(path.relative(dir, p), what(p));
    }
  };
  walk(dir);
  return state;
}
const changedFiles = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter(k => before.get(k) !== after.get(k));

/**
 * The stand-in for the user's main computer: a real server from the program's
 * own server files, with a data folder and a port of its own. on() and off()
 * start and stop it; the data, the port and its phone access setting stay.
 * It is run by the Node that runs this script rather than the copy beside the
 * program: Windows asks the user about every program file that listens on a
 * network for the first time, and an installed copy's Node is a new file.
 */
async function mainComputer(data) {
  fs.mkdirSync(data, { recursive: true });
  const port = await freePort();
  const runs = [];
  return {
    port,
    api: (pathname, o = {}) => api(port, pathname, { ...o, data }),
    said: () => runs.map(x => x.output).join("\n"),
    async on() {
      runs.push(outsideServer(data, port, { node: process.execPath }));
      if (!(await jobHoundAnswers(port)) || !(await runFileNames(data, port))) throw new Error("the main computer's server did not start");
    },
    async off() {
      const last = runs.at(-1);
      if (last && last.exitCode === null) await stopOutside(last);
    }
  };
}

/** The program's web view while its windows come and go: the last one to close takes the debugging connection with it, so it is made again when it is gone. */
function viewOf(cdp) {
  let browser = null;
  return {
    /** The first page whose address passes `test`, within `ms`; null when none comes. */
    async page(test, ms) {
      const found = await waitFor(async () => {
        if (!browser?.isConnected()) {
          browser = null;
          if (!(await cdpUp(cdp))) return null;
          browser = await connect(cdp);
        }
        return pages(browser).find(p => !p.isClosed() && test(p.url()));
      }, ms, 100);
      return found?.value || null;
    }
  };
}

async function connectRuns() {
  phase = "connect";
  await connectRun();
  await connectBrokenRun();
}

async function connectRun() {
  const withMain = [C.connectPage, C.connectPair, C.connectAdd, C.connectNoShell, C.connectOpen, C.connectAlone, C.connectHidden, C.connectAsks,
    C.connectAway, C.connectBack, C.connectClose, C.connectOwn, C.connectQuit];
  plan(C.connectLink, ...withMain);
  const r = newRun("connect");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp });
  const appUrl = `http://127.0.0.1:${port}/`;
  const view = viewOf(cdp);
  const main = await mainComputer(path.join(r.base, "main-computer"));
  const log = () => r.log("desktop.log").split("\n");
  const logged = text => log().filter(l => l.includes(text)).length;
  say(`connect run: port ${port}; the main computer is a server of its own on port ${main.port}`);
  let shell = null;

  const quits = [];
  const quit = async where => {
    await waitExit(startProgram(env, ["--quit"]), 10000);
    const sx = await waitExit(shell, 15000);
    quits.push({ good: sx?.code === 0, text: `${where}: ${sx ? `exit ${sx.code} in ${sx.ms} ms` : "still running after 15 s"}` });
    if (!sx) await taskkill(shell.pid, true);
  };
  // What there is of a server of this computer's own although the program is
  // connected (nothing, if all is well). `untouched`: folderState of the data
  // folder when its server had just been stopped.
  let untouched = null;
  const ownServer = async () => {
    const signs = [];
    const nodes = await nodeChildren(shell.pid);
    if (nodes.length) signs.push(`${nodes.length} node processes under the program`);
    if (await health(port, { ms: 700 })) signs.push(`a server answers on this computer's port ${port}`);
    if (fs.existsSync(path.join(r.data, "run.json"))) signs.push("run.json is in its data folder");
    const changed = changedFiles(untouched, folderState(r.data));
    if (changed.length) signs.push(`its data folder changed (${changed.join(", ")})`);
    const starts = logged("started the server: pid");
    if (starts !== 1) signs.push(`desktop.log has ${starts} server starts, not the one from before connecting`);
    return signs;
  };
  const none = signs => (signs.length ? `this computer's own server: ${signs.join(", ")}` : "no server, run.json or write in this computer's data folder");

  try {
    await main.on();
    await main.api("/api/jobs", { method: "POST", body: jobRows(ROLES_THERE) });

    // ---- this computer's own list first
    shell = startProgram(env);
    const own = await view.page(appAt(appUrl), 35000);
    if (!own) throw new Error("the app never loaded in the window");
    await runFileNames(r.data, port);
    await api(port, "/api/jobs", { method: "POST", data: r.data, body: jobRows([ROLE_HERE]) });
    if (!(await showsRoles(own, [ROLE_HERE]))) throw new Error("this computer's own role never showed");
    const rowsHere = async () => JSON.stringify((await api(port, "/api/jobs", { data: r.data })).rows);
    let connectPage = null;
    await check(C.connectLink, async () => {
      const word = await own.evaluate(() => {
        window.__jhVerifyMarker = 1;
        return { connect: window.__JH_DESKTOP__?.connect, frozen: Object.isFrozen(window.__JH_DESKTOP__) };
      });
      await own.evaluate(() => { setTimeout(() => { location.href = "/desktop/connect"; }, 0); });
      connectPage = await view.page(shellPage("connect.html"), 10000);
      const heading = connectPage ? await connectPage.textContent("h1", { timeout: 5000 }).catch(() => "") : "";
      const stayed = own.url() === appUrl && (await own.evaluate(() => window.__jhVerifyMarker === 1));
      verdict(C.connectLink, word.connect === true && word.frozen && heading === "Open Job Hound from your main computer" && stayed,
        `__JH_DESKTOP__.connect ${word.connect}${word.frozen ? " (frozen)" : ", NOT frozen"}; ${connectPage ? `the connect page opened ("${heading}")` : "no connect page came"}; ` +
        `the app's window ${stayed ? "stayed as it was" : `did NOT stay (${own.url()})`}`);
    });

    // ---- phone access on the main computer, on the Tailscale address it finds itself
    const remote = await main.api("/api/remote", { method: "PUT", body: { enabled: true, bind: "tailscale" } });
    const address = remote.addresses.find(a => a.kind === "tailscale")?.address;
    if (!address) {
      for (const name of withMain) notChecked(name, "needs a Tailscale address of this computer's, and there is none (Tailscale is not running or not installed)");
      return;
    }
    if (!remote.listening.includes(address)) throw new Error(`the main computer's server does not listen on its Tailscale address: ${remote.message}`);
    if (!connectPage) throw new Error("there is no connect page to go on with");
    const there = `http://${address}:${main.port}/`;
    const saved = () => r.settings()?.connect;
    const setHere = () => JSON.stringify(saved()) === JSON.stringify({ url: there.slice(0, -1) });
    const atMain = url => url.startsWith(there) && !new URL(url).pathname.startsWith("/pair");

    // ---- connect and pair
    const listHere = await rowsHere();
    const { code } = await main.api("/api/pair/start", { method: "POST" });
    let paired = null;
    await check(C.connectPage, async () => {
      // The picture first: it writes over the address in the page's own field.
      await connectPage.fill("#address", `${address}:${main.port}`);
      await connectPage.fill("#code", "123 456");
      await shot(connectPage, "9-connect-page.png");
      await connectPage.fill("#address", `${address}:${main.port}`);
      await connectPage.fill("#code", `${code.slice(0, 3)} ${code.slice(3)}`);
      const t = Date.now();
      await connectPage.click("#connect");
      const pairing = await view.page(url => url.startsWith(`${there}pair`), 20000);
      const ms = Date.now() - t;
      if (!pairing) return failed(C.connectPage, `no pairing page came; the connect page says "${await connectPage.textContent("#status", { timeout: 1000 }).catch(() => "(gone)")}"`);
      paired = pairing;
      const filled = await waitFor(() => pairing.evaluate(want => document.getElementById("code")?.value === want, code), 5000);
      const bare = await waitFor(() => pairing.url() === `${there}pair`, 3000);
      const gone = await waitFor(async () => (await visibleAppWindows(shell.pid)).length === 1, 5000, 200);
      // Its server is stopped before the window goes to the main computer.
      untouched = folderState(r.data);
      await shot(pairing, "10-pairing-page.png");
      verdict(C.connectPage, !!filled && !!bare && !!gone && setHere(),
        `the pairing page of the main computer came ${ms} ms after Connect; its code field ${filled ? "holds the code" : "does NOT hold the code"}; ` +
        `the window's address ${bare ? "no longer has it" : "STILL has it"}; ${gone ? "one window left" : "the connect page did not go"}; desktop.json ${setHere() ? "has the address" : `has connect ${JSON.stringify(saved())}`}`);
    });
    if (!paired || !untouched) throw new Error("the window never came to the main computer's pairing page");

    await check(C.connectPair, async () => {
      await paired.click("#pair");
      const page = await view.page(atMain, 15000);
      const shown = page && (await showsRoles(page, ROLES_THERE));
      const { devices } = await main.api("/api/devices");
      const written = { "desktop.log": r.log("desktop.log"), "server.log": r.log("server.log"), "the main server's output": main.said(), "desktop.json": readText(path.join(r.config, "desktop.json")) };
      const digits = new RegExp(`(?<!\\d)${code.slice(0, 3)}\\s?${code.slice(3)}(?!\\d)|code=`);
      const found = Object.entries(written).filter(([, text]) => digits.test(text)).map(([name]) => name);
      const empty = Object.entries(written).filter(([name, text]) => !text && name !== "server.log").map(([name]) => name);
      verdict(C.connectPair, !!shown && devices.length === 1 && !found.length && !empty.length,
        `${shown ? `the main computer's ${ROLES_THERE.length} roles show` : page ? "the app came, but its roles did NOT show" : `Pair did not open the app ("${await paired.textContent("#message", { timeout: 1000 }).catch(() => "")}")`}; ` +
        `the main computer lists ${devices.length} device${devices.length === 1 ? "" : "s"}; ${found.length ? `the code is in ${found.join(", ")}` : `the code is not in ${Object.keys(written).join(", ")}`}${empty.length ? ` (but nothing could be read of ${empty.join(", ")})` : ""}`);
      paired = page;
    });
    if (!paired) throw new Error("the window was not let in by the main computer");

    await check(C.connectAdd, async () => {
      await typeRole(paired, TYPED_THERE);
      const t = Date.now();
      const arrived = await waitFor(async () => (await main.api("/api/jobs")).rows.some(x => !x.deleted && x.payload?.company === TYPED_THERE.company), 15000, 200);
      const shown = await showsRoles(paired, [...ROLES_THERE, TYPED_THERE], 5000);
      await shot(paired, "11-connected.png");
      const errors = issues.filter(i => i.kind === "script error" && i.page.startsWith(there));
      verdict(C.connectAdd, !!arrived && !!shown && !errors.length,
        `${arrived ? `in the main computer's GET /api/jobs ${Date.now() - t} ms after Add` : "it never reached the main computer"}; ${shown ? "the window shows it beside the others" : "the window does NOT show it"}; script errors in it: ${errors.length ? describeIssues(errors) : "none"}`);
    });

    await check(C.connectNoShell, async () => {
      const g = await paired.evaluate(async () => {
        const out = { word: typeof window.__JH_DESKTOP__, tauri: typeof window.__TAURI__, calls: {} };
        const ipc = window.__TAURI_INTERNALS__;
        if (typeof ipc?.invoke !== "function") return out;
        // Every command of the program's own. Were one let through, it would
        // still see for itself that no page of the program calls it.
        for (const cmd of ["retry", "open_log_folder", "quit", "connect", "cancel_connect", "change_address", "use_this_computer", "main_computer", "plugin:app|version"]) {
          out.calls[cmd] = await Promise.race([
            ipc.invoke(cmd, { address: "", code: "", anyway: false }).then(() => "ALLOWED", e => `refused: ${String(e)}`),
            new Promise(done => setTimeout(() => done("no answer in 5 s"), 5000))
          ]);
        }
        return out;
      });
      const calls = Object.entries(g.calls);
      const stopped = calls.filter(([, a]) => a.startsWith("refused: ") && !a.includes("Not allowed here."));
      verdict(C.connectNoShell, g.word === "undefined" && g.tauri === "undefined" && stopped.length === calls.length,
        `__JH_DESKTOP__ ${g.word}; __TAURI__ ${g.tauri}; ${calls.length ? `${stopped.length} of ${calls.length} commands refused before they ran (${calls[0][0]}: "${calls[0][1].slice(9, 90)}…")` : "the page has no way to call one"}` +
        calls.filter(c => !stopped.includes(c)).map(([cmd, a]) => `; ${cmd}: ${a}`).join(""));
    });

    await check(C.connectOpen, async () => {
      const browsers = () => logged("in the default browser");
      const before = browsers();
      await paired.evaluate(() => { window.__jhVerifyMarker = 1; });
      const why = [];
      const tries = [
        ["/open", "refused a navigation in the window", "go"],
        [`/open/${"0".repeat(64)}`, "refused a navigation in the window", "go"],
        ["/", "refused a new window", "new window"]
      ];
      for (const [place, line, how] of tries) {
        const n = logged(line);
        await paired.evaluate(([to, window_]) => { setTimeout(() => { window_ ? window.open(to) : (location.href = to); }, 0); }, [place, how === "new window"]);
        if (!(await waitFor(() => logged(line) > n, 5000))) why.push(`${how === "go" ? "going to" : "a new window for"} ${place}: no "${line}" in the log`);
      }
      await sleep(500);
      const stayed = paired.url() === there && (await paired.evaluate(() => window.__jhVerifyMarker === 1));
      const opened = browsers() - before;
      const windows = (await visibleAppWindows(shell.pid)).length;
      verdict(C.connectOpen, !why.length && stayed && !opened && windows === 1,
        `${why.length ? why.join("; ") : "going to /open and to a ticket address, and a new window for /, each refused (log)"}; the window ${stayed ? "stayed as it was" : `did NOT stay (${paired.url()})`}; ` +
        `visible windows: ${windows}; default browser ${opened ? "WAS asked to open a page" : "not asked"}`);
    });

    await check(C.connectAlone, async () => {
      const signs = await ownServer();
      const stop = log().find(l => /the server stopped by itself in \d+ ms \(exit code 0\)/.test(l));
      verdict(C.connectAlone, !signs.length && !!stop, `${none(signs)}; ${stop ? `log: "${stop.slice(25)}"` : "no clean stop of its server in the log"}`);
    });
    await quit("window open");

    // ---- as at sign-in, with the main computer there to be opened
    await check(C.connectHidden, async () => {
      const begun = logged("no server is started on this one");
      shell = startProgram(env, ["--hidden"]);
      const up = await waitFor(() => logged("no server is started on this one") > begun, 10000);
      await sleep(3000);
      const wins = await visibleAppWindows(shell.pid);
      const icons = await trayIconsOf(shell.pid);
      const signs = await ownServer();
      verdict(C.connectHidden, !!up && !wins.length && icons === 1 && !signs.length && !shell.exited(),
        `visible windows 3 s after the start: ${wins.length}; icons the Windows shell holds for the program's tray window: ${icons}; ${none(signs)}`);
    });
    await quit("in the tray only");

    await connectAsks(`${address}:${main.port}`);

    // ---- the main computer off
    await main.off();
    await check(C.connectAway, async () => {
      const t = Date.now();
      shell = startProgram(env);
      const away = await awayPage(view);
      const ms = Date.now() - t;
      const named = away ? await away.textContent("#address").catch(() => "") : "";
      if (away) await shot(away, "12-unreachable-page.png");
      const signs = await ownServer();
      verdict(C.connectAway, !!away && named === `${address}:${main.port}` && !signs.length,
        `${away ? `"Can't reach your main computer" after ${ms} ms, naming ${named}` : "the page never came"}; ${none(signs)}`);
    });
    await quit("on the page that says it cannot be reached");

    let back = null;
    await check(C.connectBack, async () => {
      shell = startProgram(env);
      if (!(await awayPage(view))) return failed(C.connectBack, "the page that says it cannot be reached never came");
      await main.on();
      const t = Date.now();
      const page = await view.page(url => url.startsWith(there), 20000);
      const ms = Date.now() - t;
      const shown = page && atMain(page.url()) && (await showsRoles(page, [...ROLES_THERE, TYPED_THERE]));
      const windows = (await visibleAppWindows(shell.pid)).length;
      if (shown) back = page;
      verdict(C.connectBack, !!shown && windows === 1,
        `${page ? `the window opened ${new URL(page.url()).pathname} of the main computer ${ms} ms after its server answered again` : "nothing came within 20 s"}; its roles ${shown ? "show" : "do NOT show"}; visible windows: ${windows}`);
    });

    await check(C.connectClose, async () => {
      if (!back) return failed(C.connectClose, "the app was not back, so there is no window to close");
      const w = (await visibleAppWindows(shell.pid))[0];
      await closeWindow(w.hwnd);
      const gone = await waitFor(async () => !(await visibleAppWindows(shell.pid)).length, 8000, 200);
      const notice = (await waitFor(() => log().find(l => l.includes("notification: Job Hound is still running")), 3000))?.value || "";
      await main.off();
      const second = await waitExit(startProgram(env), 10000);
      const away = await awayPage(view);
      verdict(C.connectClose, !!gone && !!notice && !/search/i.test(notice) && second?.code === 0 && !!away && !shell.exited(),
        `window gone: ${!!gone}; ${notice ? `log: "${notice.slice(25)}"` : "no notice in the log"}; started again: ${away ? "the page that says the main computer cannot be reached" : "that page did NOT come"}`);
    });

    // ---- back to this computer's own list
    await check(C.connectOwn, async () => {
      const page = await awayPage(view);
      if (!page) return failed(C.connectOwn, "the page with Use this computer on its own is not there");
      const ask = async name => {
        await page.click("#own");
        const q = await questionOf(shell.pid);
        if (!q) return "";
        const texts = asList(await win.call("texts", { hwnd: q.hwnd })).join(" / ");
        const pressed = await win.call("press", { hwnd: q.hwnd, name });
        return pressed?.found ? texts : "";
      };
      const answered = name => waitFor(() => logged(`asked to use this computer on its own (a page of the program): ${name}`) > 0, 5000);
      const first = await ask("Stay connected");
      const stayed = first && (await answered("Stay connected"));
      await sleep(500);
      const signs = await ownServer();
      const kept = !!stayed && setHere() && !signs.length;
      const second = kept ? await ask("Use on its own") : "";
      const chosen = second && (await answered("Use on its own"));
      const app = chosen ? await view.page(appAt(appUrl), 35000) : null;
      const shown = app && (await showsRoles(app, [ROLE_HERE]));
      const mixed = app ? await app.evaluate(names => names.filter(n => document.getElementById("cards").textContent.includes(n)), [...ROLES_THERE, TYPED_THERE].map(x => x.company)) : [];
      const same = shown ? (await rowsHere()) === listHere : false;
      const settings = r.settings();
      const off = !!settings && !("connect" in settings);
      if (app) await shot(app, "13-own-list-again.png");
      verdict(C.connectOwn, first.includes("Use this computer on its own?") && kept && !!shown && !mixed.length && same && off,
        `${first ? `the question starts "${first.split(" / ").find(x => x.includes("on its own?"))?.split(/[\r\n]/)[0] || first.slice(0, 60)}"` : "no question came"}; Stay connected: ${kept ? "nothing changed" : `NOT kept (${none(signs)})`}; ` +
        `Use on its own: ${shown ? "the window shows this computer's list" : "this computer's list did NOT show"}; its rows are ${same ? "the same as before connecting" : "NOT the same as before"}; ` +
        `${mixed.length ? `mixed in from the main computer: ${mixed.join(", ")}` : "none of the main computer's roles in it"}; connect ${off ? "gone from desktop.json" : "STILL in desktop.json"}`);
    });
    await check(C.connectQuit, async () => verdict(C.connectQuit, quits.length === 3 && quits.every(q => q.good), quits.map(q => q.text).join("; ")));
  } catch (e) {
    const why = e.message.split("\n")[0];
    say(`the connect run stopped early: ${why}`);
    // A run that ends before any check could say so is a failure too, not only checks that were not reached.
    const mine = [C.connectLink, ...withMain];
    const next = mine.find(name => !results.some(x => x.name === name));
    if (next && !results.some(x => x.status === "FAILED" && mine.includes(x.name))) failed(next, why);
  } finally {
    await quitProgram(r, shell, env);
    await main.off();
  }
}

/** The page that says the main computer cannot be reached, once it says so (before that it says "Looking for…"). */
async function awayPage(view) {
  // Looked for anew each time. The end of a program is noticed a moment late
  // here, so right after a restart the page found first can be the last one of
  // the program that has just quit, which never answers.
  let seen = "no such page";
  const said = await waitFor(async () => {
    const page = await view.page(shellPage("unreachable.html"), 500);
    if (!page) { seen = "no such page"; return null; }
    seen = "a page that does not answer";
    const title = await page.textContent("#title", { timeout: 1000 });
    const parts = await page.evaluate(() => ["checks", "off", "home", "else"].filter(id => !document.getElementById(id).hidden));
    seen = `"${title}" with ${parts.join(", ") || "no part"} shown`;
    return title === "Can't reach your main computer" && parts.includes("checks") ? page : null;
  }, 30000, 150);
  if (!said) say(`the page that says the main computer cannot be reached did not come; last seen: ${seen}`);
  return said?.value || null;
}

/** Connect pressed while a task runs in this computer's own server (a stand-in that says so). `address`: the main computer's, which answers. */
async function connectAsks(address) {
  const r = newRun("connect-asks");
  const port = await freePort();
  const cdp = await freePort();
  const view = viewOf(cdp);
  const shell = startProgram(envFor(r, { port, cdp, serverDir: standIn(r, "busy", { running: 1 }) }));
  try {
    await check(C.connectAsks, async () => {
      const app = await view.page(appAt(`http://127.0.0.1:${port}/`), 30000);
      if (!app) return failed(C.connectAsks, "the stand-in's page never came");
      await app.evaluate(() => { setTimeout(() => { location.href = "/desktop/connect"; }, 0); });
      const page = await view.page(shellPage("connect.html"), 10000);
      if (!page) return failed(C.connectAsks, "no connect page came");
      await page.fill("#address", address);
      await page.click("#connect");
      const q = await questionOf(shell.pid);
      if (!q) return failed(C.connectAsks, `no question came; the page says "${await page.textContent("#status").catch(() => "(gone)")}"`);
      const texts = asList(await win.call("texts", { hwnd: q.hwnd })).join(" / ");
      const pressed = await win.call("press", { hwnd: q.hwnd, name: "Keep running" });
      const said = (await waitFor(async () => { const s = await page.textContent("#status", { timeout: 1000 }); return s.startsWith("Not connected.") ? s : null; }, 8000))?.value || "";
      const still = isJobHound(await health(port));
      const saved = r.settings()?.connect;
      verdict(C.connectAsks, texts.includes("A task is still running on this computer. Connecting stops it. Connect anyway?") && pressed?.found === true && !!said && still && saved === undefined && !app.isClosed(),
        `the question read: "${texts}"; Keep running: ${said ? `the page says "${said}"` : "the page does NOT say that nothing changed"}; this computer's server ${still ? "still answers" : "STOPPED"}; desktop.json ${saved === undefined ? "has no connect" : "HAS a connect"}`);
    });
  } finally {
    // Quitting would ask about the task again; that question is checked elsewhere.
    await taskkill(shell.pid, true);
    await waitExit(shell, 5000);
  }
}

// ---------- a main computer that behaves badly

/** A small stand-in for a main computer, in this script, on `address`: what it is asked, and how it answers. */
async function pretendMain(address) {
  const port = await freePort();
  const waiting = [];
  let server = null;
  const main = {
    port,
    at: `http://${address}:${port}/`,
    asked: [],
    /** "answers" or "held" (until release()). */
    health: "answers",
    /** "answers", "never" or "slow" (it comes, but a script it names never does). */
    page: "answers",
    release() { for (const answer of waiting.splice(0)) answer(); },
    pagesAsked: () => main.asked.filter(p => p === "/").length,
    on: () => new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        const { pathname } = new URL(req.url, "http://x");
        main.asked.push(pathname);
        const send = (type, body) => { res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };
        const health = () => send("application/json", JSON.stringify({ ok: true, app: "job-hound", api: 2 }));
        if (pathname === "/api/health") main.health === "held" ? waiting.push(health) : health();
        else if (pathname === "/" && main.page !== "never") {
          send("text/html; charset=utf-8", "<!doctype html><meta charset=utf-8><title>Job Hound</title><body style='font:16px system-ui;padding:2em'><h1>Stand-in main computer</h1>" +
            "<p>scripts/verify.mjs answers here.</p>" + (main.page === "slow" ? "<script src='/slow.js'></script>" : ""));
        } else if (pathname === "/favicon.ico") { res.writeHead(404); res.end(); }
      });
      server.once("error", reject);
      server.listen({ host: address, port }, resolve);
    }),
    off: () => new Promise(done => {
      if (!server) return done();
      server.close(() => done());
      server.closeAllConnections();
      server = null;
    })
  };
  return main;
}

const NO_TAILSCALE = "needs a Tailscale address of this computer's, and there is none (Tailscale is not running or not installed)";
const connectTo = (r, url, more = {}) => fs.writeFileSync(path.join(r.config, "desktop.json"), JSON.stringify({ connect: { url: url.replace(/\/$/, ""), ...more }, closeNoticeShown: true }));
const saidBy = (page, id = "#status") => page.textContent(id, { timeout: 1000 }).catch(() => "");

async function connectMoreRuns() {
  phase = "connect-more";
  await strangerRun();
  await homeRun();
  await cancelRun();
  await noPageRun();
  await focusRun();
}

async function strangerRun() {
  plan(C.stranger);
  const r = newRun("stranger");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp, serverDir: standIn(r, "busy") });
  const view = viewOf(cdp);
  // Tailscale gives no device an address in 100.115.92.0/23, so no peer has it.
  const nobody = "100.115.92.10:8787";
  let shell = startProgram(env);
  try {
    await check(C.stranger, async () => {
      const app = await view.page(appAt(`http://127.0.0.1:${port}/`), 30000);
      if (!app) return failed(C.stranger, "the stand-in's page never came");
      await app.evaluate(() => { setTimeout(() => { location.href = "/desktop/connect"; }, 0); });
      const page = await view.page(shellPage("connect.html"), 10000);
      if (!page) return failed(C.stranger, "no connect page came");
      await page.fill("#address", nobody);
      const t = Date.now();
      await page.click("#connect");
      const said = (await waitFor(async () => { const s = await saidBy(page); return s && !s.startsWith("Asking") ? s : null; }, 15000, 50))?.value || "";
      const ms = Date.now() - t;
      const typed = /^Tailscale (isn't connected on this computer|on this computer doesn't know)/.test(said) && ms < 2500 && r.settings()?.connect === undefined && isJobHound(await health(port));
      await quitProgram(r, shell, env);
      connectTo(r, `http://${nobody}`);
      shell = startProgram(env);
      const away = await view.page(shellPage("unreachable.html"), 20000);
      const named = away && (await waitFor(async () => (await away.isVisible("#off")) || (await away.isVisible("#checks")), 10000));
      const off = named && (await away.isVisible("#off"));
      const why = r.log("desktop.log").split("\n").find(l => l.includes("cannot be opened:") && l.includes("anyone could answer there")) || "";
      const stays = !(await view.page(url => url.startsWith(`http://${nobody}`), 6500));
      verdict(C.stranger, typed && !!named && !!why && stays,
        `typed: "${said}" after ${ms} ms, ${typed ? "nothing saved, this computer's server goes on" : "NOT as it should be"}; ` +
        `saved: ${named ? `the page says ${off ? "that Tailscale isn't connected on this computer" : "that it cannot be reached"}` : "the page never came"}; ${why ? "the log says why" : "the log does NOT say why"}; after 6 s ${stays ? "still that page" : "the window WENT there"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
  }
}

async function homeRun() {
  plan(C.homeWarn, C.homeSaved);
  if (!HOME_ADDRESS) {
    for (const name of [C.homeWarn, C.homeSaved]) notChecked(name, "needs an address of this computer's on a home network, and there is none");
    return;
  }
  const r = newRun("home");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp, serverDir: standIn(r, "busy") });
  const view = viewOf(cdp);
  const main = await pretendMain(HOME_ADDRESS);
  let shell = null;
  const connectHere = async (page, address) => {
    if (address) await page.fill("#address", address);
    await page.click("#connect");
    const warned = await waitFor(async () => (await page.getAttribute("#status", "class", { timeout: 1000 })) === "warn", 10000);
    const text = warned ? await saidBy(page) : "";
    const before = JSON.stringify(r.settings()?.connect);
    if (warned) await page.click("#connect");
    const app = warned ? await view.page(url => url.startsWith(main.at), 15000) : null;
    return { text, before, app };
  };
  const accepted = () => { const c = r.settings()?.connect; return c?.url === main.at.slice(0, -1) && c.homeNetworkAccepted === true; };
  try {
    await main.on();
    await check(C.homeWarn, async () => {
      shell = startProgram(env);
      const own = await view.page(appAt(`http://127.0.0.1:${port}/`), 30000);
      if (!own) return failed(C.homeWarn, "the stand-in's page never came");
      await own.evaluate(() => { setTimeout(() => { location.href = "/desktop/connect"; }, 0); });
      const page = await view.page(shellPage("connect.html"), 10000);
      if (!page) return failed(C.homeWarn, "no connect page came");
      const { text, before, app } = await connectHere(page, `${HOME_ADDRESS}:${main.port}`);
      verdict(C.homeWarn, text.startsWith("Not encrypted:") && before === undefined && !!app && accepted(),
        `${text ? `the page says "${text.slice(0, 60)}…" and nothing is saved yet` : "no warning came"}; Connect anyway: ${app ? "the window opens it" : "nothing opened"}; desktop.json ${accepted() ? "has homeNetworkAccepted with the address" : `has ${JSON.stringify(r.settings()?.connect)}`}`);
    });
    await quitProgram(r, shell, env);
    await check(C.homeSaved, async () => {
      connectTo(r, main.at);
      main.asked.length = 0;
      shell = startProgram(env);
      const away = await view.page(shellPage("unreachable.html"), 20000);
      const shown = away && (await waitFor(() => away.isVisible("#home"), 10000));
      await sleep(6000);
      const asked = main.asked.length;
      if (!shown) return failed(C.homeSaved, "the page that says why never came");
      await shot(away, "15-home-network-page.png");
      await away.click("#change");
      const page = await view.page(shellPage("connect.html"), 10000);
      const filled = page ? await page.inputValue("#address") : "";
      const { text, app } = page ? await connectHere(page, "") : { text: "", app: null };
      verdict(C.homeSaved, asked === 0 && filled === `${HOME_ADDRESS}:${main.port}` && text.startsWith("Not encrypted:") && !!app && accepted(),
        `the page says that it is on a home network; in 6 s it was asked ${asked} times; Change address: ${filled ? "the address is filled in" : "NOT filled in"}, the warning ${text ? "comes" : "does NOT come"}, then ${app ? "the window opens it" : "nothing opened"}; desktop.json ${accepted() ? "has the acceptance" : "does NOT have it"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
    await main.off();
  }
}

/** This computer's own server is a stand-in with a task under way, so that connecting asks. */
async function cancelRun() {
  plan(C.cancelAsking, C.cancelQuestion);
  if (!TAILSCALE_ADDRESS) {
    for (const name of [C.cancelAsking, C.cancelQuestion]) notChecked(name, NO_TAILSCALE);
    return;
  }
  const r = newRun("cancel");
  const port = await freePort();
  const cdp = await freePort();
  const view = viewOf(cdp);
  const main = await pretendMain(TAILSCALE_ADDRESS);
  const shell = startProgram(envFor(r, { port, cdp, serverDir: standIn(r, "busy", { running: 1 }) }));
  const appUrl = `http://127.0.0.1:${port}/`;
  const pid = () => readJsonFile(path.join(r.data, "run.json"))?.pid;
  // Nothing has changed: the settings, the server, the app's window.
  const same = async (before, app) => {
    const why = [];
    if (r.settings()?.connect !== undefined) why.push("desktop.json HAS a connect");
    if (!isJobHound(await health(port)) || pid() !== before) why.push("this computer's server is NOT the same");
    if (app.isClosed() || !app.url().startsWith(appUrl)) why.push("the app's window did NOT stay");
    if (main.pagesAsked()) why.push("the window WENT to the main computer");
    if (r.log("desktop.log").includes("this program now opens")) why.push("the log says it changed over");
    return why;
  };
  const connecting = async app => {
    await app.evaluate(() => { setTimeout(() => { location.href = "/desktop/connect"; }, 0); });
    const page = await view.page(shellPage("connect.html"), 10000);
    if (!page) throw new Error("no connect page came");
    await page.fill("#address", `${TAILSCALE_ADDRESS}:${main.port}`);
    await page.click("#connect");
    return page;
  };
  try {
    await main.on();
    const app = await view.page(appAt(appUrl), 30000);
    if (!app) throw new Error("the stand-in's page never came");
    const before = pid();
    await check(C.cancelAsking, async () => {
      main.health = "held";
      const page = await connecting(app);
      const asked = await waitFor(() => main.asked.length > 0, 5000);
      const label = await page.textContent("#connect");
      const enabled = await page.isEnabled("#cancel");
      const t = Date.now();
      if (enabled) await page.click("#cancel");
      const gone = await waitFor(async () => page.isClosed() && (await visibleAppWindows(shell.pid)).length === 1, 5000, 50);
      const ms = Date.now() - t;
      main.release();
      await sleep(2500);
      const why = await same(before, app);
      const question = (await windowsOf(shell.pid)).some(w => w.visible && w.cls === "#32770");
      verdict(C.cancelAsking, !!asked && label === "Connecting…" && enabled && !!gone && !why.length && !question,
        `the button said "${label}"; Cancel ${enabled ? `closed the page in ${ms} ms` : "is DISABLED"}; the main computer's answer came afterwards: ${why.length ? why.join(", ") : "nothing changed"}${question ? "; a question CAME" : ", no question came"}`);
    });
    await check(C.cancelQuestion, async () => {
      main.health = "answers";
      const page = await connecting(app);
      const q = await questionOf(shell.pid);
      if (!q) return failed(C.cancelQuestion, `no question came; the page says "${await saidBy(page)}"`);
      const w = (await visibleAppWindows(shell.pid)).filter(x => x.cls !== "#32770");
      const titles = await Promise.all(w.map(async x => ({ hwnd: x.hwnd, rect: x.rect.split(",").map(Number) })));
      // The connect page is the smaller of the two windows.
      const small = titles.sort((a, b) => a.rect[2] * a.rect[3] - b.rect[2] * b.rect[3])[0];
      await closeWindow(small.hwnd);
      const closed = await waitFor(() => page.isClosed(), 5000, 50);
      const pressed = await win.call("press", { hwnd: q.hwnd, name: "Connect" });
      await sleep(2500);
      const why = await same(before, app);
      verdict(C.cancelQuestion, !!closed && pressed?.found === true && !why.length,
        `the page ${closed ? "was closed with its X" : "did NOT close"}; Connect ${pressed?.found ? "pressed" : "NOT found"} in the question: ${why.length ? why.join(", ") : "nothing changed"}`);
    });
  } catch (e) {
    for (const name of [C.cancelAsking, C.cancelQuestion]) failed(name, e.message.split("\n")[0]);
  } finally {
    await taskkill(shell.pid, true);
    await waitExit(shell, 5000);
    await main.off();
  }
}

async function noPageRun() {
  const names = [C.noPage, C.slowPage, C.trayAddress];
  plan(...names);
  if (!TAILSCALE_ADDRESS) {
    for (const name of names) notChecked(name, NO_TAILSCALE);
    return;
  }
  const r = newRun("no-page");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp });
  const view = viewOf(cdp);
  const main = await pretendMain(TAILSCALE_ADDRESS);
  connectTo(r, main.at);
  main.page = "never";
  await main.on();
  say("no-page run: a main computer that answers but never sends its page (about 50 s)");
  const t = Date.now();
  const shell = startProgram(env);
  try {
    let page = null;
    await check(C.noPage, async () => {
      const twice = await waitFor(() => main.pagesAsked() >= 2, 20000, 100);
      const between = Date.now() - t;
      const away = await awayPage(view);
      const ms = Date.now() - t;
      const asked = main.pagesAsked();
      const windows = (await visibleAppWindows(shell.pid)).length;
      main.page = "slow";
      page = await view.page(url => url.startsWith(main.at), 25000);
      const shown = page && (await waitFor(() => page.evaluate(() => document.querySelector("h1")?.textContent === "Stand-in main computer"), 8000));
      verdict(C.noPage, !!twice && !!away && asked === 2 && windows === 1 && !!shown,
        `its page was asked for a second time ${between} ms after the start; ${away ? `the page that says it cannot be reached after ${ms} ms` : "that page NEVER came"}, the page asked for ${asked} times by then; visible windows: ${windows}; ` +
        `once it sends its page: ${shown ? "opened by itself" : "NOT opened"}`);
    });
    await check(C.slowPage, async () => {
      if (!page) return failed(C.slowPage, "the page never came");
      const before = main.pagesAsked();
      await sleep(13000);
      const same = !page.isClosed() && page.url().startsWith(main.at) && (await page.evaluate(() => document.readyState)) === "loading";
      verdict(C.slowPage, same && main.pagesAsked() === before, `after 13 s with a script that never comes: ${same ? "the window is still on it, still loading" : "the window was closed or loaded again"}; asked for again ${main.pagesAsked() - before} times`);
    });
    await check(C.trayAddress, async () => {
      if (!page || page.isClosed()) return failed(C.trayAddress, "the window is not open");
      const items = await pressInTray(shell.pid, "Change address\u2026");
      if (!items) return failed(C.trayAddress, "no tray menu with that item could be opened");
      const connect = await view.page(shellPage("connect.html"), 10000);
      const filled = connect ? await connect.inputValue("#address") : "";
      const cancel = connect && (await connect.isVisible("#cancel"));
      if (cancel) await connect.click("#cancel");
      const back = await waitFor(async () => connect.isClosed() && (await visibleAppWindows(shell.pid)).length === 1, 5000);
      const order = ["Open Job Hound", "Connected to", "Change address\u2026", "Use this computer on its own\u2026"].map(n => items.findIndex(x => x.startsWith(n)));
      verdict(C.trayAddress, filled === `${TAILSCALE_ADDRESS}:${main.port}` && !!back && !page.isClosed() && order.every((at, i) => at >= 0 && (!i || at > order[i - 1])),
        `the menu: ${items.join(" / ")}; ${filled ? "the connect page has the address filled in" : "NO filled-in connect page came"}; Cancel: ${back && !page.isClosed() ? "back to the app, still open" : "NOT back"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
    await main.off();
  }
}

/** A window of another program, brought to the front as if the user worked in it, that allows any program to come forward (so only the program's own restraint counts). */
async function typingWindow() {
  const file = path.join(TEMP, "typing-window.ps1");
  fs.writeFileSync(file, String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Typing {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int pid);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  public static void Front(IntPtr h) {
    if (SetForegroundWindow(h)) return;
    keybd_event(0xA4, 0x38, 1, UIntPtr.Zero); keybd_event(0xA4, 0x38, 3, UIntPtr.Zero);
    SetForegroundWindow(h);
  }
}
'@
$f = New-Object System.Windows.Forms.Form
$f.Text = "Job Hound check: a window to type in"
$f.Width = 420; $f.Height = 160; $f.StartPosition = "Manual"; $f.Left = 40; $f.Top = 40
$t = New-Object System.Windows.Forms.TextBox
$t.Dock = "Fill"; $t.Multiline = $true
$f.Controls.Add($t)
$f.Add_Shown({ [Typing]::Front($f.Handle); [void][Typing]::AllowSetForegroundWindow(-1); [Console]::Out.WriteLine($f.Handle.ToInt64()); [Console]::Out.Flush() })
[void]$f.ShowDialog()
`, "utf8");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-STA", "-File", file], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  started.add(child);
  let text = "";
  child.stdout.on("data", d => { text += d; });
  const hwnd = Number((await waitFor(() => /^\d+/.exec(text.trim())?.[0], 20000, 50))?.value || 0);
  return { hwnd, close: () => taskkill(child.pid, true) };
}

async function focusRun() {
  const names = [C.focusKept, C.focusTaken];
  plan(...names);
  if (!TAILSCALE_ADDRESS) {
    for (const name of names) notChecked(name, NO_TAILSCALE);
    return;
  }
  const r = newRun("focus");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp });
  const view = viewOf(cdp);
  const main = await pretendMain(TAILSCALE_ADDRESS);
  connectTo(r, main.at);
  const shell = startProgram(env);
  let typing = null;
  /** The main computer answers again: the window that comes, and whose window was in front, asked all the while. */
  const comesBack = async () => {
    const seen = [];
    await main.on();
    const page = await waitFor(async () => { seen.push(await frontWindow()); return view.page(url => url.startsWith(main.at), 1); }, 20000, 30);
    const until = Date.now() + 1500;
    while (Date.now() < until) { seen.push(await frontWindow()); await sleep(30); }
    const mine = (await visibleAppWindows(shell.pid)).map(w => w.hwnd);
    return { page: page?.value, mine, seen, last: seen.at(-1) };
  };
  try {
    await check(C.focusKept, async () => {
      if (!(await awayPage(view))) return failed(C.focusKept, "the page that says it cannot be reached never came");
      typing = await typingWindow();
      await sleep(300);
      if (!typing.hwnd || (await frontWindow()) !== typing.hwnd) return notChecked(C.focusKept, "a window of this check's could not be brought to the front");
      const { page, mine, seen, last } = await comesBack();
      if (!page) return failed(C.focusKept, "the window never came");
      const others = seen.filter(h => h !== typing.hwnd && !mine.includes(h) && h !== 0);
      if (others.length) return notChecked(C.focusKept, "another program came to the front meanwhile: someone uses this computer");
      const taken = seen.filter(h => mine.includes(h)).length;
      verdict(C.focusKept, mine.length === 1 && last === typing.hwnd,
        `the app's window is on the screen (${mine.length}); the window typed in ${last === typing.hwnd ? "still has the focus" : "LOST the focus"}; of ${seen.length} looks, ${taken} saw the app's window in front`);
    });
    await check(C.focusTaken, async () => {
      await typing?.close();
      const w = (await visibleAppWindows(shell.pid))[0];
      if (w) await closeWindow(w.hwnd);
      await waitFor(async () => !(await visibleAppWindows(shell.pid)).length, 5000);
      await main.off();
      await waitExit(startProgram(env), 10000);
      if (!(await awayPage(view))) return failed(C.focusTaken, "the page that says it cannot be reached never came");
      const own = (await visibleAppWindows(shell.pid)).map(x => x.hwnd);
      if (!own.includes(await frontWindow())) return notChecked(C.focusTaken, "that page is not in front: someone uses this computer");
      const { page, mine, last } = await comesBack();
      verdict(C.focusTaken, !!page && mine.includes(last), `the app's window ${!page ? "never came" : mine.includes(last) ? "took the place of the page and has the focus" : "came WITHOUT the focus"}`);
    });
  } finally {
    await typing?.close();
    await quitProgram(r, shell, env);
    await main.off();
  }
}

// ---------- settings that cannot be read, and a server the program misses

async function unreadRun() {
  const names = [C.unread, C.unreadServer, C.missedServer];
  plan(...names);
  phase = "unread";
  const r = newRun("unread");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp });
  const view = viewOf(cdp);
  const file = path.join(r.config, "desktop.json");
  const main = TAILSCALE_ADDRESS ? await pretendMain(TAILSCALE_ADDRESS) : null;
  await main?.on();
  // A folder in its place: there, not readable, and not to be written over.
  fs.mkdirSync(file);
  let outside = outsideServer(r.data, port, { node: process.execPath });
  let shell = null;
  /** Connect, from the tray menu: what the connect page says to it. */
  const connectFromTray = async pid => {
    if (!(await pressInTray(pid, "Connect to another computer\u2026"))) return "(no tray menu could be opened)";
    const page = await view.page(shellPage("connect.html"), 10000);
    if (!page) return "(no connect page came)";
    await page.fill("#address", `${TAILSCALE_ADDRESS}:${main.port}`);
    await page.click("#connect");
    const said = (await waitFor(async () => { const s = await saidBy(page); return s && !s.startsWith("Asking") ? s : null; }, 15000, 50))?.value || "";
    if (!said.startsWith("Connected")) await page.click("#cancel").catch(() => {});
    return said;
  };
  try {
    await jobHoundAnswers(port, 35000);
    shell = startProgram(env);
    let page = await view.page(shellPage("problem.html"), 20000);
    if (!page) throw new Error("no problem page came");
    if (!main) for (const name of [C.unreadServer, C.missedServer]) notChecked(name, NO_TAILSCALE);
    else await check(C.unreadServer, async () => {
      const said = await connectFromTray(shell.pid);
      verdict(C.unreadServer, said.startsWith("Another Job Hound is running on this computer") && !main.pagesAsked(), `the connect page says "${said}"`);
    });
    await stopOutside(outside);
    outside = null;
    await check(C.unread, async () => {
      page = await view.page(shellPage("problem.html"), 10000);
      const shown = page && (await waitFor(() => page.isVisible("#own"), 5000));
      if (!shown) return failed(C.unread, "the problem page has no Use this computer on its own");
      const message = await saidBy(page, "#message");
      await shot(page, "16-settings-not-readable.png");
      const ask = async name => {
        await page.click("#own");
        const q = await questionOf(shell.pid);
        const texts = q ? asList(await win.call("texts", { hwnd: q.hwnd })).join(" / ") : "";
        return q && (await win.call("press", { hwnd: q.hwnd, name }))?.found ? texts : "";
      };
      const asked = await ask("Not now");
      await sleep(700);
      const nothing = !(await health(port, { ms: 700 })) && fs.statSync(file).isDirectory();
      await ask("Use on its own");
      const said = (await waitFor(async () => { const s = await saidBy(page); return /nothing was changed/.test(s) ? s : null; }, 8000))?.value || "";
      const still = !(await health(port, { ms: 700 })) && fs.statSync(file).isDirectory();
      // Now a file that this user may not read, but may replace.
      fs.rmdirSync(file);
      fs.writeFileSync(file, '{ "connect": { "url": "http://100.115.92.10:8787" } }\n');
      const denied = await run("icacls.exe", [file, "/deny", `${process.env.USERDOMAIN}\\${os.userInfo().username}:(RD)`]);
      let unreadable = false;
      try { fs.readFileSync(file); } catch { unreadable = true; }
      await ask("Use on its own");
      const app = await view.page(appAt(`http://127.0.0.1:${port}/`), 35000);
      const fresh = r.settings();
      verdict(C.unread, message.includes("could not read its settings") && asked.includes("couldn't read its settings on this computer") && nothing && !!said && still && unreadable && !!app && !!fresh && !("connect" in fresh),
        `the page: "${message.slice(0, 70)}…", with the button; Not now: ${nothing ? "nothing changed" : "something CHANGED"}; with a folder in the file's place: ${said ? `"${said}"` : "NOTHING said"}${still ? "" : ", and something CHANGED"}; ` +
        `with a file that may not be read (icacls ${denied.code === 0 && unreadable ? "denied it" : "did NOT deny it"}): ${app ? "this computer's own list opens" : "the app did NOT come"}, desktop.json ${fresh && !("connect" in fresh) ? "written anew" : "NOT written anew"}`);
    });
    await quitProgram(r, shell, env);
    if (main) await check(C.missedServer, async () => {
      // It runs, holds the data folder, and nothing in the folder proves it.
      outside = outsideServer(r.data, port, { node: process.execPath });
      await jobHoundAnswers(port, 35000);
      await waitFor(() => fs.existsSync(path.join(r.data, "run.json")), 5000);
      fs.rmSync(path.join(r.data, "run.json"));
      const own = await freePort();
      shell = startProgram(envFor(r, { port: own, cdp }));
      const problem = await view.page(shellPage("problem.html"), 60000);
      if (!problem) return failed(C.missedServer, "the program's own server did not give up (no problem page)");
      const refusedWith20 = r.log("desktop.log").includes("exit code 20");
      const said = await connectFromTray(shell.pid);
      const kept = r.settings()?.connect === undefined;
      await stopOutside(outside);
      outside = null;
      const then = await connectFromTray(shell.pid);
      const opened = await view.page(url => url.startsWith(main.at), 15000);
      verdict(C.missedServer, refusedWith20 && said.startsWith("Another Job Hound is running on this computer") && kept && !!opened,
        `the program's own server ended with exit code 20: ${refusedWith20}; Connect: "${said}"${kept ? "" : ", but desktop.json HAS a connect"}; after the other server was stopped: ${opened ? "it opens" : `"${then}"`}`);
    });
  } catch (e) {
    for (const name of names) failed(name, e.message.split("\n")[0]);
  } finally {
    await quitProgram(r, shell, env);
    if (outside) await stopOutside(outside);
    await main?.off();
  }
}

// ---------- a browser opened by a sign-in

/** A small program that shows a window (or none, with --hidden), as a browser: made once with the C# compiler Windows has. */
async function standInBrowser() {
  const exe = path.join(TEMP, "stand-in-browser", "browser.exe");
  if (fs.existsSync(exe)) return exe;
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const code = `using System; using System.Windows.Forms;
class Quiet : Form { protected override bool ShowWithoutActivation { get { return true; } } }
static class Program { [STAThread] static void Main(string[] args) {
  if (args.Length > 0) { System.Threading.Thread.Sleep(600000); return; }
  Application.Run(new Quiet { Text = "Stand-in browser (Job Hound check)", Width = 360, Height = 120, StartPosition = FormStartPosition.Manual, Left = 40, Top = 220 });
} }`;
  const made = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `Add-Type -TypeDefinition '${code.replaceAll("'", "''")}' -ReferencedAssemblies System.Windows.Forms, System.Drawing -OutputType WindowsApplication -OutputAssembly '${exe}'`]);
  if (!fs.existsSync(exe)) throw new Error(`the stand-in browser could not be made: ${made.stderr.split("\n")[0]}`);
  return exe;
}

async function leftoversRun() {
  const names = [C.leftQuit, C.leftBadly, C.leftConnect];
  plan(...names);
  const browser = await standInBrowser();
  // Job Hound's own helper and an AI program: Windows' ping under other names, asking this computer once a second.
  const ping = path.join(process.env.SystemRoot, "System32", "PING.EXE");
  const forLong = ["-n", "600", "127.0.0.1"];
  const program = path.join(TEMP, "stand-in-ai", "program.exe");
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.copyFileSync(ping, program);
  const open = new Set();
  const begin = async (name, { stays = false, more = () => ({}), before = () => {} } = {}) => {
    const r = newRun(name);
    const port = await freePort();
    const dir = standIn(r, "opens", { stays, starts: [["helper.exe", ...forLong], [program, ...forLong], [browser], [browser, "--hidden"]] });
    fs.copyFileSync(ping, path.join(dir, "helper.exe"));
    const env = envFor(r, { port, serverDir: dir, ...more(r) });
    await before(r);
    const shell = startProgram(env, ["--hidden"]);
    const pids = async () => {
      const found = (await waitFor(async () => { const p = readJsonFile(path.join(r.data, "started.json")); return p?.length === 4 && p.every(alive) && isJobHound(await health(port)) ? p : null; }, 30000))?.value;
      if (!found) throw new Error("the stand-in server and its programs did not start");
      found.forEach(p => open.add(p));
      // The browser counts by its window once it is on the screen.
      await waitFor(async () => (await windowsOf(found[2])).some(w => w.visible), 10000);
      return { helper: found[0], ai: found[1], browser: found[2], tab: found[3] };
    };
    return { r, env, port, shell, pids };
  };
  const words = p => Object.entries(p).map(([name, pid]) => `${name === "ai" ? "the AI program" : name === "tab" ? "its second process" : `the ${name}`} ${alive(pid) ? "runs" : "is gone"}`).join(", ");
  const line = (r, text) => r.log("desktop.log").split("\n").find(l => l.includes(text))?.slice(25).trim() || "";
  try {
    await check(C.leftQuit, async () => {
      const { r, env, shell, pids } = await begin("left-quit");
      const p = await pids();
      await waitExit(startProgram(env, ["--quit"]), 10000);
      const sx = await waitExit(shell, 15000);
      await sleep(700);
      verdict(C.leftQuit, sx?.code === 0 && !alive(p.helper) && alive(p.browser) && alive(p.tab), `the program ${sx ? `exited with ${sx.code} in ${sx.ms} ms` : "is STILL running"}; ${words(p)}; log: "${line(r, "belong to the user")}"`);
      if (!sx) await taskkill(shell.pid, true);
    });
    await check(C.leftBadly, async () => {
      const { r, env, shell, pids } = await begin("left-badly", { stays: true });
      const p = await pids();
      await waitExit(startProgram(env, ["--quit"]), 10000);
      const sx = await waitExit(shell, 25000);
      await sleep(700);
      verdict(C.leftBadly, sx?.code === 0 && !alive(p.helper) && !alive(p.ai) && alive(p.browser) && alive(p.tab),
        `the program ${sx ? `exited with ${sx.code} in ${sx.ms} ms ("${line(r, "did not stop within")}")` : "is STILL running"}; ${words(p)}`);
      if (!sx) await taskkill(shell.pid, true);
    });
    if (!TAILSCALE_ADDRESS) return notChecked(C.leftConnect, NO_TAILSCALE);
    await check(C.leftConnect, async () => {
      const main = await pretendMain(TAILSCALE_ADDRESS);
      const cdp = await freePort();
      const view = viewOf(cdp);
      await main.on();
      const { r, port, shell, pids } = await begin("left-connect", { more: () => ({ cdp }) });
      try {
        const first = await pids();
        await waitExit(startProgram(envFor(r, { port, cdp })), 10000); // shows the window
        const app = await view.page(appAt(`http://127.0.0.1:${port}/`), 20000);
        await app.evaluate(() => { setTimeout(() => { location.href = "/desktop/connect"; }, 0); });
        const page = await view.page(shellPage("connect.html"), 10000);
        await page.fill("#address", `${TAILSCALE_ADDRESS}:${main.port}`);
        await page.click("#connect");
        const there = await view.page(url => url.startsWith(main.at), 15000);
        const afterConnect = !!there && !alive(first.helper) && alive(first.browser) && alive(first.tab);
        const saw = words(first);
        // Back to this computer's own server: the tray's item, its question.
        fs.rmSync(path.join(r.data, "started.json"));
        if (!(await pressInTray(shell.pid, "Use this computer on its own\u2026"))) return failed(C.leftConnect, `connected: ${saw}; the tray menu could not be opened to go back`);
        const q = await questionOf(shell.pid);
        if (q) await win.call("press", { hwnd: q.hwnd, name: "Use on its own" });
        const second = await pids();
        const node = (await nodeChildren(shell.pid))[0]?.pid;
        await taskkill(shell.pid);
        const ended = !!node && (await waitFor(() => !alive(node) && !alive(second.helper), 8000, 50));
        verdict(C.leftConnect, afterConnect && !!ended && alive(first.browser),
          `connected: ${saw}; back on this computer's own list and the program killed: its new server ${ended ? "is gone" : "STILL runs"}, the first browser ${alive(first.browser) ? "runs" : "is GONE"}`);
      } finally {
        await taskkill(shell.pid, true);
        await waitExit(shell, 5000);
        await main.off();
      }
    });
  } finally {
    for (const pid of open) if (alive(pid)) await taskkill(pid);
  }
}

async function connectBrokenRun() {
  plan(C.connectBroken);
  const r = newRun("connect-broken");
  const port = await freePort();
  const cdp = await freePort();
  const env = envFor(r, { port, cdp });
  const file = path.join(r.config, "desktop.json");
  const text = '{ "connect": { "url": "https://main-computer.example/job-hound" } }\n';
  fs.writeFileSync(file, text);
  say(`broken connect run: port ${port}; desktop.json has a connect that is no address Job Hound can use`);
  const shell = startProgram(env);
  try {
    await check(C.connectBroken, async () => {
      const page = await viewOf(cdp).page(shellPage("connect.html"), 20000);
      if (!page) return failed(C.connectBroken, "no connect page came");
      const said = (await waitFor(async () => (await page.textContent("#status", { timeout: 1000 })).trim() || null, 5000))?.value || "";
      const buttons = { own: await page.isVisible("#own"), cancel: await page.isVisible("#cancel") };
      await shot(page, "14-connect-page-broken.png");
      await sleep(2000);
      const nodes = await nodeChildren(shell.pid);
      const answers = await health(port, { ms: 700 });
      const windows = (await visibleAppWindows(shell.pid)).length;
      const inData = fs.readdirSync(r.data);
      const same = readText(file) === text;
      const none = !nodes.length && !answers && !inData.length && !r.log("desktop.log").includes("started the server: pid");
      await waitExit(startProgram(env, ["--quit"]), 10000);
      const sx = await waitExit(shell, 15000);
      verdict(C.connectBroken, said.startsWith("The address saved for your main computer can't be used.") && buttons.own && !buttons.cancel && windows === 1 && none && same && sx?.code === 0,
        `the page says "${said}"; Use this computer on its own ${buttons.own ? "is there" : "is MISSING"}, Cancel ${buttons.cancel ? "is THERE" : "is not"}; visible windows: ${windows}; ` +
        `${none ? "no server started, the data folder is still empty" : `a server of this computer's: node processes ${nodes.length}, port ${answers ? "answers" : "silent"}, in the data folder: ${inData.join(", ") || "nothing"}`}; ` +
        `desktop.json ${same ? "as it was" : "was CHANGED"}; --quit: ${sx ? `exit ${sx.code}` : "still running"}`);
    });
  } finally {
    await quitProgram(r, shell, env);
  }
}

function alwaysNotChecked() {
  notChecked("the tray menu's Open Job Hound, Open in browser, Start when I sign in and Quit Job Hound",
    "not pressed: ticking Start when I sign in would write the real sign-in entry in the registry, and Open in browser would open the default browser. " +
    "Open and Quit call what the tray click, second copies and --quit checked; which items the menu has is unit-tested (tray.rs); " +
    "scripts/verify-browser.mjs checks that a one-time link lets a real browser in");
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

/** The groups of checks, in the order they run; --only picks some. */
const GROUPS = {
  main: mainRun,
  hidden: killShellRun,
  "held-port": heldPortRun,
  moved: movedRun,
  attach: attachRun,
  "not-ours": notOursRun,
  starting: startingRun,
  problem: problemRun,
  "quit-asks": quitAsksRun,
  unread: unreadRun,
  leftovers: leftoversRun,
  connect: connectRuns,
  "connect-more": connectMoreRuns
};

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
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter(l => l.startsWith("//")).slice(0, 30).join("\n"));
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
  const stop = async code => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping: cleaning up what the check started…");
    await cleanup(opts.keep);
    win.close();
    process.exit(code);
  };
  process.on("SIGINT", () => stop(130));
  // An error outside every check (in a handler of the web view's events, say)
  // would end this script with its program, folders and servers left behind.
  process.on("uncaughtException", async e => {
    console.error(scrub(e?.stack || String(e)));
    await stop(1);
  });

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
        for (const [group, checks] of Object.entries(GROUPS)) {
          if (opts.only.length && !opts.only.includes(group)) continue;
          const t = Date.now();
          await checks(opts);
          say(`${group}: ${Math.round((Date.now() - t) / 1000)} s`);
        }
        if (!opts.only.length) alwaysNotChecked();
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
  fs.writeFileSync(path.join(OUT, "results.txt"), scrub([`${PRODUCT} desktop check, ${new Date().toISOString()}`, `program: ${path.basename(EXE)}${opts.installer ? " (installed)" : ""}${opts.only.length ? `; only: ${opts.only.join(", ")}` : ""}`, "", ...lines, "", summary, ""].join("\n")));
  console.log("");
  console.log(summary);
  console.log(`Screenshots and results: ${OUT}${shots.length ? ` (${shots.join(", ")})` : ""}`);
  if (opts.keep) console.log(`Temporary folders kept: ${TEMP}`);
  return count("FAILED") ? 1 : refused ? 2 : 0;
}

main().then(code => process.exit(code), e => { console.error(e); process.exit(1); });
