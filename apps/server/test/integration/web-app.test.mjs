// The real server serving the real app (apps/web), the way a browser asks for
// it: the browser on this computer, a paired phone, and a phone that has not
// been paired. Started with no web folder named anywhere, so this also shows
// that `npm start` alone opens the app.
//
// The files checked are the ones the service worker caches on install
// (apps/web/sw.js), read out of sw.js itself rather than listed here: if any
// one of them is missing, the service worker never installs and the app does
// not work offline. A missing file is reported by its name.
//
// Run: node --test "apps/server/test/integration/web-app.test.mjs"
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { boot, request, tempDir, removeDir, cleanEnv, until } from "./helpers.mjs";

const WEB = fileURLToPath(new URL("../../../web/", import.meta.url));
const SW = path.join(WEB, "sw.js");
const INDEX = fileURLToPath(new URL("../../src/index.mjs", import.meta.url));

// ── Reading the precache list out of sw.js ─────────────────────────────────
/**
 * The string literals from `start` up to the array's closing "]", in order,
 * skipping comments. Just enough of JavaScript for an array of addresses: "//"
 * inside a string ("https://…") stays part of it, and a "]" inside a string
 * or a comment does not end the array.
 */
function stringLiterals(source, start = 0) {
  const out = [];
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === "]") return out;
    if (c === "/" && source[i + 1] === "/") { const end = source.indexOf("\n", i); i = end < 0 ? source.length : end; continue; }
    if (c === "/" && source[i + 1] === "*") { const end = source.indexOf("*/", i + 2); i = end < 0 ? source.length : end + 1; continue; }
    if (c === "\"" || c === "'" || c === "`") {
      let value = "";
      let j = i + 1;
      for (; j < source.length && source[j] !== c; j++) {
        if (source[j] === "\\") { value += source[j + 1] ?? ""; j++; } else value += source[j];
      }
      out.push(value);
      i = j;
    }
  }
  return out;
}

/**
 * The addresses sw.js caches on install: the array handed to cache.addAll()
 * (by its name, so a rename in sw.js is followed), or SHELL. null when there
 * is no such array.
 */
function precacheList(source) {
  const name = /\.addAll\(\s*([A-Za-z_$][\w$]*)/.exec(source)?.[1] || "SHELL";
  const m = new RegExp(`(?:const|let|var)\\s+${name.replace(/\$/g, "\\$")}\\s*=\\s*\\[`).exec(source);
  return m ? stringLiterals(source, m.index + m[0].length) : null;
}

describe("reading the precache list", () => {
  test("strings in order, comments skipped, addresses with // kept whole", () => {
    const src = `const A = 1;
const SHELL = [
  "./", 'index.html', // the page
  /* "not-this.js", ] */ "js/a.js",
  "https://cdn.example/x.js", "odd]name.js"
];
const LATER = ["not part of it.js"];
self.addEventListener("install", e => e.waitUntil(caches.open(C).then(c => c.addAll(SHELL.map(u => new Request(u))))));`;
    assert.deepEqual(precacheList(src), ["./", "index.html", "js/a.js", "https://cdn.example/x.js", "odd]name.js"]);
  });

  test("the array handed to addAll is found by its name", () => {
    const src = `const FILES = ["a.js", "b.css"];\nc.addAll(FILES);`;
    assert.deepEqual(precacheList(src), ["a.js", "b.css"]);
  });

  test("nothing to read is null, not an empty list", () => {
    assert.equal(precacheList("self.addEventListener('fetch', () => {});"), null);
  });
});

// ── The app over real HTTP ─────────────────────────────────────────────────
// What a browser sends, as far as this server looks at it.
const NAVIGATE = {
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document"
};
// The service worker's install: new Request(url, { cache: "reload" }) from the app's own origin.
const SW_FETCH = { accept: "*/*", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
// <link rel="manifest" crossorigin="use-credentials">.
const MANIFEST_FETCH = { accept: "*/*", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "manifest" };

// A phone on the tailnet, asking for this computer's Tailscale address. Its
// requests come through the phone door (h.phone), as they would over the
// network: a connection from this computer is never taken for a phone.
const PHONE_HOST = "100.101.102.103";

describe("the real server serving apps/web", () => {
  let h, local, phoneHost, entries, sources;

  before(async () => {
    sources = fs.readFileSync(SW, "utf8");
    entries = precacheList(sources);
    // No webRoot and no JOB_HOUND_WEB_ROOT: the server finds apps/web itself.
    h = await boot({ env: {} });
    local = { host: `localhost:${h.port}` };
    phoneHost = { host: `${PHONE_HOST}:${h.port}` };
  });
  after(async () => { await h?.cleanup(); });

  const get = (pathname, headers) => h.request("GET", pathname, { headers });
  // A phone's requests come over the network: through the phone door.
  const fromPhone = (pathname, headers) => h.phone("GET", pathname, { headers });
  const origin = host => `http://${host.host}`;
  // Each precache entry as an address on this server ("./" is the app's page).
  const own = () => entries.map(entry => ({ entry, url: new URL(entry, `http://localhost:${h.port}/`) }))
    .filter(({ url }) => url.origin === `http://localhost:${h.port}`);

  test("sw.js has a precache list", () => {
    assert.ok(Array.isArray(entries) && entries.length > 0, "no precache list (const SHELL = [...] handed to cache.addAll) found in apps/web/sw.js");
  });

  // The app's tests live in apps/web-test, beside it, not in it: everything in
  // apps/web is served to the browser and to paired phones, and is what gets
  // published. A test file there would be handed to anyone who can open the app.
  test("apps/web holds only the app: no test files or test folder in what the server serves", async () => {
    const found = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(WEB, full).split(path.sep).join("/");
        if (entry.isDirectory()) {
          if (/^(test|tests|__tests__)$/i.test(entry.name)) found.push(`${rel}/`);
          else walk(full);
        } else if (/\.(test|spec)\.m?js$|^smoke\.m?js$/i.test(entry.name)) found.push(rel);
      }
    };
    walk(WEB);
    assert.deepEqual(found, [], `test files inside apps/web (they belong in apps/web-test): ${found.join(", ")}`);
    for (const target of ["/test/smoke.mjs", "/test/agent.test.mjs", "/web-test/smoke.mjs", "/../web-test/smoke.mjs"]) {
      const res = await get(target, { ...local, ...SW_FETCH });
      assert.equal(res.status, 404, target);
    }
  });

  test("the precache list names only this server's own files: the app loads nothing from another host", () => {
    const base = `http://localhost:${h.port}`;
    const elsewhere = entries.filter(entry => new URL(entry, `${base}/`).origin !== base);
    assert.deepEqual(elsewhere, [], `sw.js would cache addresses on another host: ${elsewhere.join(", ")}`);
  });

  describe("the browser on this computer", () => {
    test("\"/\" is the app's own page", async () => {
      const res = await get("/", { ...local, ...NAVIGATE });
      assert.equal(res.status, 200, res.text.slice(0, 200));
      assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(res.text, fs.readFileSync(path.join(WEB, "index.html"), "utf8"));
      assert.doesNotMatch(res.text, /without a web folder/, "the status page, not the app");
    });

    test("the manifest is served, with and without an Origin header", async () => {
      for (const extra of [{}, { origin: origin(local) }]) {
        const res = await get("/manifest.webmanifest", { ...local, ...MANIFEST_FETCH, ...extra });
        assert.equal(res.status, 200, JSON.stringify(extra));
        assert.equal(res.headers["content-type"], "application/manifest+json; charset=utf-8");
        assert.doesNotThrow(() => JSON.parse(res.text), "the manifest is JSON");
      }
    });

    test("every file in the precache list is there, with a real content type", async () => {
      const missing = [];
      const untyped = [];
      for (const { entry, url } of own()) {
        const res = await get(url.pathname + url.search, { ...local, ...SW_FETCH });
        if (res.status !== 200) missing.push(`${entry} (${res.status})`);
        else if (/^application\/octet-stream/.test(res.headers["content-type"] || "")) untyped.push(entry);
      }
      assert.deepEqual(missing, [], `in sw.js's precache list but not served by Job Hound: ${missing.join(", ")}`);
      assert.deepEqual(untyped, [], `served without a content type a browser can use: ${untyped.join(", ")}`);
    });

    // The server's own code sits right beside apps/web (apps/server), and the
    // repo above it. No spelling of ".." reaches either from the app's address.
    test("nothing beside apps/web can be reached through it", async () => {
      const reached = [];
      for (const target of [
        "/../server/package.json", "/%2e%2e/server/package.json", "/%2E%2E/server/src/app.mjs",
        "/js/..%2f..%2fserver%2fpackage.json", "/..%5cserver%5cpackage.json", "/js/%2e%2e%5c%2e%2e%5cserver%5csrc%5capp.mjs",
        "/css/../../server/src/app.mjs", "/%2e%2e%2f%2e%2e%2fpackage.json", "/.%2e/.%2e/package.json"
      ]) {
        const res = await get(target, { ...local, ...SW_FETCH });
        if (res.status !== 404 || /"name"|import /.test(res.text)) reached.push(`${target} (${res.status})`);
      }
      assert.deepEqual(reached, [], `reached outside apps/web: ${reached.join(", ")}`);
    });

    test("sw.js itself is served as JavaScript, never cached by the browser on its own", async () => {
      const res = await get("/sw.js", { ...local, accept: "*/*", "sec-fetch-site": "same-origin", "sec-fetch-mode": "same-origin", "sec-fetch-dest": "serviceworker" });
      assert.equal(res.status, 200);
      assert.equal(res.headers["content-type"], "text/javascript; charset=utf-8");
      assert.equal(res.headers["cache-control"], "no-cache");
    });
  });

  describe("a paired phone", () => {
    let phone;
    before(async () => {
      const start = await h.post("/api/pair/start", {});
      assert.equal(start.status, 200, start.text);
      const claim = await h.phone("POST", "/api/pair/claim", { headers: phoneHost, json: { code: start.json.code, name: "Test phone" } });
      assert.equal(claim.status, 200, claim.text);
      const cookie = [].concat(claim.headers["set-cookie"] || []).find(c => /^jh_session=/.test(c)).split(";")[0];
      phone = (pathname, headers) => fromPhone(pathname, { ...phoneHost, cookie, ...headers });
    });

    test("loads the page, the manifest and every precached file", async () => {
      assert.equal((await phone("/", NAVIGATE)).status, 200);
      assert.equal((await phone("/manifest.webmanifest", { ...MANIFEST_FETCH, origin: origin(phoneHost) })).status, 200);
      const missing = [];
      for (const { entry, url } of own()) {
        const res = await phone(url.pathname + url.search, SW_FETCH);
        if (res.status !== 200) missing.push(`${entry} (${res.status})`);
      }
      assert.deepEqual(missing, [], `a paired phone could not load: ${missing.join(", ")}`);
    });

    // What makes a page left open offer its Refresh notice: the same number
    // the page it would load now carries.
    test("the health answer has the build number of the web app being served", async () => {
      const { APP_BUILD } = await import("../../../web/js/version.js");
      assert.equal((await phone("/api/health")).json.webBuild, APP_BUILD);
      assert.equal((await get("/api/health", local)).json.webBuild, APP_BUILD);
    });
  });

  describe("a phone that has not been paired", () => {
    test("opening the app is sent to the pairing page, and that page loads", async () => {
      const res = await fromPhone("/", { ...phoneHost, ...NAVIGATE });
      assert.equal(res.status, 302);
      assert.equal(res.headers.location, "/pair");
      assert.equal(res.buffer.length, 0, "nothing of the app comes with the redirect");
      const pair = await fromPhone("/pair", { ...phoneHost, ...NAVIGATE });
      assert.equal(pair.status, 200);
      assert.match(pair.headers["content-type"], /^text\/html/);
    });

    test("the manifest is a 401 saying it has to pair, with or without an Origin header", async () => {
      for (const extra of [{}, { origin: origin(phoneHost) }]) {
        const res = await fromPhone("/manifest.webmanifest", { ...phoneHost, ...MANIFEST_FETCH, ...extra });
        assert.equal(res.status, 401, JSON.stringify(extra));
        assert.equal(res.json?.ok, false);
        assert.equal(res.json?.needsPairing, true);
      }
    });

    test("no precached file is handed out: each is a 401 (an address typed in is sent to pair), and the server keeps answering", async () => {
      const leaked = [];
      for (const { entry, url } of own()) {
        const target = url.pathname + url.search;
        const res = await fromPhone(target, { ...phoneHost, ...SW_FETCH });
        if (res.status !== 401 || res.json?.needsPairing !== true) leaked.push(`${entry} (${res.status})`);
        const typed = await fromPhone(target, { ...phoneHost, ...NAVIGATE });
        if (typed.status !== 302 || typed.headers.location !== "/pair") leaked.push(`${entry} opened as a page (${typed.status})`);
      }
      assert.deepEqual(leaked, [], `answered to a phone that is not paired: ${leaked.join(", ")}`);
      // Still up, and still telling the computer everything.
      assert.equal((await get("/api/health", local)).json.trusted, true);
      assert.deepEqual((await fromPhone("/api/health", phoneHost)).json, { ok: true, app: "job-hound", api: 2, needsPairing: true });
    });
  });
});

// ── The real entry point ───────────────────────────────────────────────────
// What `npm start` runs: node apps/server/src/index.mjs, as its own process,
// told where to keep its data and which port to use only through the two
// environment variables. Everything above builds the app in-process; this is
// the one place the program itself is started and stopped.

// The content type each kind of precached file must come with: a browser runs
// a module script only when it is served as JavaScript, and installs the app
// only when the manifest is served as one.
const EXPECTED_TYPE = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png"
};

/** A port nothing listens on right now. */
async function freePort() {
  const s = net.createServer();
  await new Promise(resolve => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise(resolve => s.close(resolve));
  return port;
}

describe("the real entry point: node apps/server/src/index.mjs", () => {
  let child, dataDir, port, output = "";
  let exited = null;

  before(async () => {
    dataDir = tempDir("jh-entry-");
    port = await freePort();
    child = spawn(process.execPath, [INDEX], {
      env: cleanEnv({ JOB_HOUND_DATA_DIR: dataDir, JOB_HOUND_PORT: String(port) }),
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    exited = once(child, "exit");
    child.stdout.setEncoding("utf8").on("data", d => { output += d; });
    child.stderr.setEncoding("utf8").on("data", d => { output += d; });
    await until(() => output.includes("Job Hound is running at") || child.exitCode !== null, "the program to say it is running", 20000);
    assert.equal(child.exitCode, null, `it stopped instead of starting:\n${output}`);
  });

  after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
    if (dataDir) removeDir(dataDir);
  });

  // The computer itself: the program header made from the data folder's key
  // and the run.json the program wrote, as the desktop app does.
  const get = (pathname, headers = {}, key = dataDir) => request(port, "GET", pathname, { headers: { host: `localhost:${port}`, ...headers }, key });

  test("it says where it is running and which folder holds the data — the ones it was given", () => {
    const line = output.split(/\r?\n/).find(l => l.startsWith("Job Hound is running at"));
    assert.ok(line, output);
    assert.ok(line.includes(`http://127.0.0.1:${port}`), line);
    assert.ok(line.includes(dataDir), `${line}\n(expected ${dataDir})`);
    assert.ok(fs.readdirSync(dataDir).length > 0, "it keeps its data in that folder");
  });

  test("\"/\" is apps/web/index.html", async () => {
    const res = await get("/", NAVIGATE);
    assert.equal(res.status, 200, res.text.slice(0, 200));
    assert.equal(res.headers["content-type"], EXPECTED_TYPE[".html"]);
    assert.equal(res.text, fs.readFileSync(path.join(WEB, "index.html"), "utf8"));
  });

  test("every file in sw.js's precache list is served, byte for byte, with the content type a browser needs", async () => {
    const entries = precacheList(fs.readFileSync(SW, "utf8"));
    assert.ok(entries?.length, "no precache list in sw.js");
    const wrong = [];
    for (const entry of entries) {
      const url = new URL(entry, `http://localhost:${port}/`);
      const res = await get(url.pathname, SW_FETCH);
      const file = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      const want = EXPECTED_TYPE[path.extname(file)];
      if (res.status !== 200) wrong.push(`${entry}: ${res.status}`);
      else if (!want) wrong.push(`${entry}: no expected type for "${path.extname(file)}" in this test`);
      else if (res.headers["content-type"] !== want) wrong.push(`${entry}: ${res.headers["content-type"]} (want ${want})`);
      else if (!res.buffer.equals(fs.readFileSync(path.join(WEB, file)))) wrong.push(`${entry}: not the file in apps/web`);
    }
    assert.deepEqual(wrong, []);
  });

  test("it says how to open it, and makes its key in the data folder", () => {
    // It was given its data folder, so the command names it: another terminal
    // would look in the usual one.
    assert.ok(output.split(/\r?\n/).includes(`Open it in a browser: npm run open -- --data-dir "${path.resolve(dataDir)}"`), output);
    // Its output is a pipe here, not a terminal: no link that lets a browser in.
    assert.doesNotMatch(output, /\/open\//);
    assert.ok(fs.existsSync(path.join(dataDir, "local-key.json")));
  });

  test("a browser it did not let in gets the locked page, and an old localhost address is moved to 127.0.0.1", async () => {
    const moved = await get("/", NAVIGATE, false);
    assert.equal(moved.status, 307);
    assert.equal(moved.headers.location, `http://127.0.0.1:${port}/`);
    const locked = await get("/", { ...NAVIGATE, host: `127.0.0.1:${port}` }, false);
    assert.equal(locked.status, 401);
    assert.match(locked.text, /This browser isn't let in to this Job Hound/);
    const api = await get("/api/jobs", {}, false);
    assert.equal(api.status, 401);
    assert.equal(api.json.locked, true);
    const health = await get("/api/health", {}, false);
    assert.deepEqual(health.json, { ok: true, app: "job-hound", api: 2, locked: true });
  });

  test("/api/health answers, and knows this is the computer it runs on", async () => {
    const res = await get("/api/health");
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    // How a program that finds something on this port (the desktop app)
    // knows it is Job Hound, and a version of the API it can work with.
    assert.equal(res.json.app, "job-hound");
    assert.equal(res.json.api, 2);
    assert.equal(res.json.trusted, true);
    assert.equal(typeof res.json.version, "string");
    assert.ok(Array.isArray(res.json.capabilities) && res.json.capabilities.includes("tasks"), JSON.stringify(res.json.capabilities));
    assert.equal(path.resolve(res.json.dataDir), path.resolve(dataDir));
  });

  test("nothing under /test/, from apps/web-test, or outside apps/web is served; a path with \"..\" is refused", async () => {
    const served = [];
    for (const target of [
      "/test/smoke.mjs", "/test/", "/web-test/smoke.mjs", "/web-test/closer-helpers.mjs", "/apps/web/index.html",
      "/../web-test/smoke.mjs", "/../server/package.json", "/js/../../server/src/app.mjs", "/%2e%2e/server/package.json",
      "/js/%2e%2e/%2e%2e/server/src/index.mjs", "/..%2f..%2fpackage.json", "/..%5c..%5cpackage.json", "/.%2e/.%2e/package.json",
      "/js/..", "/.."
    ]) {
      const res = await get(target, SW_FETCH);
      if (res.status < 400 || /"name"|import |node --test/.test(res.text)) served.push(`${target} (${res.status})`);
    }
    assert.deepEqual(served, []);
    // A browser folds "." and ".." away before it sends an address, so one that
    // arrives with them was made by hand: refused even when it would land
    // inside apps/web, the same 404 as any address that is not a file.
    for (const target of ["/js/../index.html", "/./index.html", "/js/%2E%2E/index.html"]) {
      assert.equal((await get(target, SW_FETCH)).status, 404, target);
    }
    assert.equal((await get("/index.html", SW_FETCH)).status, 200, "the same file by its plain address");
  });

  test("it stops when told to, and lets go of its port", async () => {
    child.kill();
    await exited;
    await assert.rejects(get("/api/health"), /ECONNREFUSED|socket hang up|ECONNRESET/);
  });
});
