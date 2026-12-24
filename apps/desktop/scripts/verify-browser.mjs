#!/usr/bin/env node
// The real-browser check: a one-time link lets a real browser into Job Hound,
// and a browser that was never let in stays out. Prints one line per case:
// "ok", "FAILED" (and why) or "not checked" (and why).
//
//   node apps/desktop/scripts/verify-browser.mjs
//   npm run verify:browser --workspace=@job-hound/desktop
//
// Job Hound answers a browser on this computer only when it carries the pass
// Job Hound gave it through a one-time link, /open/<ticket>: an HttpOnly,
// SameSite=Strict cookie, and a page token the open page keeps in the
// origin's localStorage ("jh-page") for the app to send. Whether that works
// rests on three things browsers do, which the server's own tests cannot show
// (they are not a browser):
//   * a Strict cookie set by the answer to a top-level navigation that another
//     program (the shell, npm run open) or another site's page started;
//   * the open page's location.replace sending that cookie on to the app;
//   * the app reading the "jh-page" value the open page wrote, and sending it.
// So this starts the server from source on a temporary data folder and a free
// port (never 8787), and drives a real Edge (or Chrome), headless, in fresh
// temporary profiles:
//   A. a link from npm run open --print, opened as a navigation no page
//      started (as the shell or npm run open hands an address to a browser);
//   B. a new link, reached from a local file:// page whose script calls
//      location.replace (what npm run open's link file does on macOS and
//      Linux, and what a link on another site does);
//   C. no link at all: the plain address.
// A and B pass when the browser ends on the app's start (not on /open) with
// the cookie (host 127.0.0.1, HttpOnly, Strict) and "jh-page" holding a token
// of this data folder's key, every /api request the app makes while it loads
// answers 200 (its live feed, /api/events?page=…, among them), and a reload
// stays in the working app. C passes when / is the locked page (401) and
// /api/jobs answers 401 with locked: true.
//
// It uses playwright-core from the repo's node_modules and the Edge or Chrome
// already installed (Edge first: every Windows 10 and 11 has it). It never
// downloads a browser, and never touches the user's own data folder, browser
// profiles or default browser. When neither Edge nor Chrome starts it says
// "not checked" and exits 0. Everything it started is stopped and every
// temporary folder removed, also when a case fails. Exit code 1 when a case
// failed. No link, cookie or token is printed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

import { keyIdFor, readKeyFile } from "../../server/src/core/local-key.mjs";
import { cleanEnv, freePort, runFileNames } from "./lib/check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const SERVER = path.join(REPO, "apps", "server", "src", "index.mjs");
const OPEN = path.join(REPO, "apps", "server", "src", "open-browser.mjs");
// Edge first: it comes with every Windows 10 and 11.
const CHANNELS = ["msedge", "chrome"];
const LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/open\/[0-9a-f.]+$/;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 23);
const firstLine = e => String(e?.message || e).split("\n")[0];

// What a printed line must not show: the Windows user name, the computer's
// name (temporary folders sit under the user's own folder), and a one-time
// link (written /open/…: until it is used or runs out, it lets a browser in).
const PRIVATE_WORDS = [...new Set([os.userInfo().username, os.hostname()].filter(w => w && w.length >= 3))];
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function scrub(text) {
  let s = String(text).replace(/\/open\/[^\s"'<>)\]]+/g, "/open/…");
  if (PRIVATE_WORDS.length) s = s.replace(new RegExp(`\\b(?:${PRIVATE_WORDS.map(escapeRe).join("|")})\\b`, "gi"), "<user>");
  return s;
}
const say = text => console.log(scrub(`[${stamp()}] ${text}`));

// ---------- what was checked ----------

const results = [];
function record(status, name, detail) {
  if (results.some(r => r.name === name)) return;
  results.push({ status, name, detail });
  const label = status === "ok" ? "ok         " : status === "FAILED" ? "FAILED     " : "not checked";
  console.log(scrub(`${label}  ${name}${detail ? ` — ${detail}` : ""}`));
}
const verdict = (name, good, detail) => record(good ? "ok" : "FAILED", name, detail);

const C = {
  handed: "profile A, a link handed to the browser: it ends on the app with the HttpOnly, Strict cookie and the page token, every /api request answers 200 (the live feed among them), and a reload stays in",
  started: "profile B, a link another page sends the browser to (a file:// page's location.replace): the same",
  none: "profile C, never let in: / is the locked page (401) and /api/jobs answers 401 locked"
};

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

// ---------- the server, from source ----------

let TEMP = "";
let server = null;
const contexts = new Set();

function startServer(data, port, cwd) {
  const child = spawn(process.execPath, [SERVER, "--data-dir", data, "--port", String(port), "--exit-with-parent"], {
    cwd, env: cleanEnv(process.env, REPO), stdio: ["pipe", "pipe", "pipe"], windowsHide: true
  });
  child.lines = [];
  const keep = d => { for (const l of String(d).split(/\r?\n/)) if (l) child.lines.push(l); if (child.lines.length > 100) child.lines.splice(0, child.lines.length - 100); };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  child.stdin.on("error", () => {});
  child.on("error", e => child.lines.push(`could not start: ${e.message}`));
  child.done = new Promise(resolve => child.once("exit", code => resolve(code)));
  return child;
}

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch { return null; }
}

/** A one-time link to the server on `data`, from npm run open's own script, printed rather than opened. */
function printedLink(data, cwd) {
  const r = spawnSync(process.execPath, [OPEN, "--data-dir", data, "--print"], { cwd, env: cleanEnv(process.env, REPO), encoding: "utf8", windowsHide: true, timeout: 20000 });
  const link = String(r.stdout || "").trim().split(/\r?\n/).pop() || "";
  if (r.status !== 0 || !LINK.test(link)) throw new Error(`open-browser.mjs --print gave no link (exit code ${r.status}): ${String(r.stderr || r.error?.message || "").trim()}`);
  return link;
}

async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  // --exit-with-parent: the server stops cleanly when its stdin closes.
  server.stdin.end();
  if (await Promise.race([server.done.then(() => true), sleep(8000).then(() => false)])) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else server.kill("SIGKILL");
  await Promise.race([server.done, sleep(5000)]);
}

// ---------- the browser ----------

let CHANNEL = "";

/** A fresh profile in a new temporary folder: Edge, else Chrome. → the context, or { error } when neither starts. */
async function launch(name) {
  const dir = path.join(TEMP, `profile-${name}`);
  const tried = [];
  for (const channel of CHANNEL ? [CHANNEL] : CHANNELS) {
    try {
      const context = await chromium.launchPersistentContext(dir, { channel, headless: true, timeout: 60000 });
      contexts.add(context);
      CHANNEL = channel;
      return context;
    } catch (e) {
      tried.push(`${channel}: ${firstLine(e)}`);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
  return { error: tried.join("; ") };
}

async function closeContext(context) {
  if (!context || !contexts.has(context)) return;
  contexts.delete(context);
  await context.close().catch(() => {});
}

const chipOf = page => page.evaluate(() => {
  const chip = document.getElementById("syncchip");
  return chip ? { kind: chip.dataset.kind || "", text: chip.textContent.trim() } : null;
}).catch(() => null);

/**
 * Open a profile through a link and judge it: `go(page)` starts the
 * navigation (a link handed over, or a page that sends the browser on).
 */
async function throughLink(name, context, base, id, go) {
  const appStart = `${base}/`;
  const atApp = url => { try { const u = new URL(url); return u.origin === base && u.pathname === "/"; } catch { return false; } };
  let phase = "load";
  const seen = [];
  context.on("response", res => {
    let u;
    try { u = new URL(res.url()); } catch { return; }
    if (u.origin !== base || !u.pathname.startsWith("/api/")) return;
    seen.push({ phase, at: Date.now(), what: `${res.request().method()} ${u.pathname}`, feed: u.pathname === "/api/events" && u.searchParams.has("page"), status: res.status() });
  });
  context.on("requestfailed", req => {
    let u;
    try { u = new URL(req.url()); } catch { return; }
    if (u.origin !== base || !u.pathname.startsWith("/api/")) return;
    const why = req.failure()?.errorText || "failed";
    // The live feed is cut whenever its page goes away (the reload).
    if (u.pathname === "/api/events" && /ERR_ABORTED/.test(why)) return;
    seen.push({ phase, at: Date.now(), what: `${req.method()} ${u.pathname}`, feed: false, status: 0, why });
  });

  const page = context.pages()[0] || await context.newPage();
  const t0 = Date.now();
  // "commit": the open page moves on by itself before it has finished loading.
  await go(page);
  const arrived = await waitFor(() => atApp(page.url()), 20000, 100);
  const tookMs = Date.now() - t0;
  // The app settles: its status chip says saved, the live feed answered, and
  // no new /api request came for a moment.
  const settle = async () => {
    await waitFor(async () => (await chipOf(page))?.kind === "synced" && seen.some(x => x.phase === phase && x.feed && x.status === 200), 20000, 200);
    await waitFor(() => { const last = seen.filter(x => x.phase === phase).pop(); return !last || Date.now() - last.at > 1500; }, 10000, 200);
  };
  if (arrived) await settle();

  const why = [];
  const did = [];
  const where = page.url();
  if (!arrived) why.push(`it did not reach the app's start within 20 s (it is at ${new URL(where).pathname.startsWith("/open") ? "/open/…" : where})`);
  else did.push(`ended on ${appStart} ${tookMs} ms after the link was opened`);

  const cookies = await context.cookies(appStart).catch(() => []);
  const cookieName = `jh_local_${new URL(base).port}_${id}`;
  const cookie = cookies.find(c => c.name === cookieName);
  const shown = cookieName.replace(id, "<id>");
  if (!cookie) why.push(`no cookie ${shown} (the browser holds: ${cookies.map(c => c.name.replace(id, "<id>")).join(", ") || "none"})`);
  else if (cookie.domain !== "127.0.0.1" || cookie.httpOnly !== true || cookie.sameSite !== "Strict") {
    why.push(`the cookie ${shown} is host ${cookie.domain}, httpOnly ${cookie.httpOnly}, sameSite ${cookie.sameSite}`);
  } else did.push(`cookie ${shown}: host 127.0.0.1, HttpOnly, SameSite=Strict`);

  const stored = arrived ? await page.evaluate(() => localStorage.getItem("jh-page")).catch(() => null) : null;
  if (typeof stored !== "string" || !stored.startsWith(`1.${id}.`)) why.push(`"jh-page" ${typeof stored === "string" ? "holds no token of this data folder's key first" : "is not set"}`);
  else did.push(`"jh-page" starts with 1.<id>. (${stored.split(" ").length} token${stored.includes(" ") ? "s" : ""})`);

  const judge = (label, list) => {
    const bad = list.filter(x => x.status !== 200);
    const feed = list.some(x => x.feed && x.status === 200);
    if (!list.length) why.push(`${label}: the app made no /api request`);
    if (bad.length) why.push(`${label}: ${bad.map(x => `${x.what} ${x.status || x.why}`).join(", ")}`);
    if (!feed) why.push(`${label}: no live feed (GET /api/events?page=…) answered 200`);
    return `${label}: ${list.length} /api requests, ${bad.length ? `${bad.length} not 200` : "all 200"}${feed ? ", the live feed /api/events?page=… among them" : ""}`;
  };
  did.push(judge("while it loaded", seen.filter(x => x.phase === "load")));
  const chip = arrived ? await chipOf(page) : null;
  if (arrived && chip?.kind !== "synced") why.push(`the app's status says "${chip?.text || "nothing"}"`);
  else if (chip) did.push(`status "${chip.text}"`);

  // A reload of the app's start stays in the working app.
  if (arrived) {
    phase = "reload";
    await page.reload({ waitUntil: "load", timeout: 20000 }).catch(e => why.push(`the reload failed: ${firstLine(e)}`));
    await settle();
    const again = page.url();
    const chip2 = await chipOf(page);
    const text = await page.evaluate(() => document.querySelector("h1")?.textContent?.trim() || "").catch(() => "");
    if (!atApp(again)) why.push(`after a reload it is at ${again}`);
    if (/isn't let in/.test(text)) why.push("after a reload it shows the locked page");
    if (chip2?.kind !== "synced") why.push(`after a reload the status says "${chip2?.text || "nothing"}"`);
    did.push(judge("after a reload", seen.filter(x => x.phase === "reload")) + (chip2 ? `, status "${chip2.text}"` : ""));
  }
  verdict(name, !why.length, `${CHANNEL}; ${why.length ? why.join("; ") : did.join("; ")}`);
}

/** A browser that was never let in. */
async function neverLetIn(context, base) {
  const page = context.pages()[0] || await context.newPage();
  const why = [];
  const did = [];
  const start = await page.goto(`${base}/`, { waitUntil: "load", timeout: 20000 }).catch(e => { why.push(`/ did not load: ${firstLine(e)}`); return null; });
  if (start) {
    const heading = await page.evaluate(() => document.querySelector("h1")?.textContent?.trim() || "").catch(() => "");
    if (start.status() !== 401 || heading !== "This browser isn't let in to this Job Hound") why.push(`/: HTTP ${start.status()}, heading "${heading}"`);
    else did.push(`/: HTTP 401, "${heading}"`);
  }
  const jobs = await page.goto(`${base}/api/jobs`, { waitUntil: "load", timeout: 20000 }).catch(e => { why.push(`/api/jobs did not load: ${firstLine(e)}`); return null; });
  if (jobs) {
    let body = null;
    try { body = JSON.parse(await jobs.text()); } catch { /* not JSON */ }
    if (jobs.status() !== 401 || body?.locked !== true) why.push(`/api/jobs: HTTP ${jobs.status()}${body?.locked === true ? "" : " without locked: true"}`);
    else did.push("/api/jobs: HTTP 401 { locked: true }");
  }
  const held = (await context.cookies(`${base}/`).catch(() => [])).filter(c => c.name.startsWith("jh_local_"));
  if (held.length) why.push("the browser was given a pass cookie");
  verdict(C.none, !why.length, `${CHANNEL}; ${why.length ? why.join("; ") : did.join("; ")}`);
}

// ---------- main ----------

async function cleanup() {
  for (const c of [...contexts]) await closeContext(c);
  await stopServer();
  if (TEMP) {
    try { fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); }
    catch (e) { say(`note: the temporary folder could not be removed completely (${firstLine(e)}): ${TEMP}`); }
  }
}

async function main() {
  if (process.argv.slice(2).some(a => a === "--help" || a === "-h")) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter(l => l.startsWith("//")).join("\n"));
    return 0;
  }
  if (process.argv.length > 2) { console.error("verify-browser.mjs takes no options (--help says what it does)."); return 2; }

  TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "jh-verify-browser-"));
  const data = path.join(TEMP, "data");
  const cwd = path.join(TEMP, "cwd");
  for (const d of [data, cwd]) fs.mkdirSync(d, { recursive: true });
  let stopping = false;
  process.on("SIGINT", async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping: cleaning up what the check started…");
    await cleanup();
    process.exit(130);
  });

  try {
    // The browser first: without one there is nothing to check.
    const a = await launch("a");
    if (a.error) {
      say(`(neither browser started: ${a.error})`);
      record("not checked", "real browser", "no Edge or Chrome found");
      return 0;
    }
    say(`browser: ${CHANNEL}, headless, in temporary profiles`);

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    server = startServer(data, port, cwd);
    const up = await waitFor(async () => {
      const h = await health(port);
      return h?.status === 200 && h.body?.app === "job-hound" && h.body?.api === 2 ? h : null;
    }, 30000, 200);
    const named = up && await runFileNames(data, port, 5000);
    const key = readKeyFile(data);
    if (!up || !named || !key) {
      const why = !up ? `health did not answer as Job Hound (api 2) within 30 s${server.exitCode !== null ? ` (it exited with code ${server.exitCode})` : ""}`
        : !named ? `run.json did not name port ${port}` : "it made no key file";
      record("FAILED", "the server starts from source on a temporary data folder", `${why}; its last lines: ${server.lines.slice(-6).join(" | ") || "none"}`);
      for (const n of Object.values(C)) record("not checked", n, "not reached: the server did not start");
      return 1;
    }
    const id = keyIdFor(key);
    say(`server: from source on port ${port}, a temporary data folder; health answered ${up.ms} ms after the start`);

    // A: a link handed over, as the shell or npm run open hands it to a browser.
    try {
      const link = printedLink(data, cwd);
      await throughLink(C.handed, a, base, id, page => page.goto(link, { waitUntil: "commit", timeout: 20000 }));
    } catch (e) { record("FAILED", C.handed, `threw: ${firstLine(e)}`); }
    await closeContext(a);

    // B: a page on another site (here a local file) sends the browser on.
    const b = await launch("b");
    if (b.error) record("FAILED", C.started, `the browser did not start again: ${b.error}`);
    else {
      try {
        const link = printedLink(data, cwd);
        const file = path.join(TEMP, "another-site.html");
        fs.writeFileSync(file, `<!doctype html>\n<meta charset="utf-8">\n<title>Another site</title>\n<script>location.replace(${JSON.stringify(link)});</script>\n`);
        await throughLink(C.started, b, base, id, page => page.goto(pathToFileURL(file).href, { waitUntil: "commit", timeout: 20000 }));
      } catch (e) { record("FAILED", C.started, `threw: ${firstLine(e)}`); }
      await closeContext(b);
    }

    // C: never let in.
    const c = await launch("c");
    if (c.error) record("FAILED", C.none, `the browser did not start again: ${c.error}`);
    else {
      try { await neverLetIn(c, base); }
      catch (e) { record("FAILED", C.none, `threw: ${firstLine(e)}`); }
      await closeContext(c);
    }
  } catch (e) {
    record("FAILED", "the check ran to the end", firstLine(e));
  } finally {
    await cleanup();
  }

  const count = s => results.filter(r => r.status === s).length;
  console.log("");
  console.log(`${count("ok")} ok, ${count("FAILED")} failed, ${count("not checked")} not checked`);
  return count("FAILED") ? 1 : 0;
}

main().then(code => process.exit(code), e => { console.error(scrub(e?.stack || e)); process.exit(1); });
