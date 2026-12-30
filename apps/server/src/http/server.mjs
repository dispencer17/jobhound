// The one request handler: every HTTP request to Job Hound comes through here.
//
// THE ORDER IS THE SECURITY MODEL — do not reorder it:
//   1. origin check     a request sent by another website is refused outright,
//                       with no CORS header, so that site cannot even read the refusal
//                       (for /api and /open also one the browser marks
//                       Sec-Fetch-Site: cross-site or same-site)
//   2. worker scripts   a browser checking a service worker it holds for this
//                       address gets one that removes itself (/sw.js excepted)
//   3. internal routes  this server's own helper programs (their own loopback + token check)
//   4. /open            how a browser on this computer is let in (routes/open.mjs)
//   5. auth gate        a caller that is neither this computer nor a paired phone
//                       reaches only what auth.isPublic() names, and, on this
//                       computer, the app's files and the locked page
//   6. API routes       each routes file is asked in turn; the first that answers wins
//   7. static files     the app itself, from the web folder
//
// Routes throw instead of writing their own error bodies. Whatever is thrown
// becomes JSON { ok: false, error } here, with the status the error carries or
// 500 — and never a stack trace: that goes to the local log only.
import fs from "node:fs";
import path from "node:path";
import { HttpError, parseHost, sendError } from "./util.mjs";
import { routes as healthRoutes } from "./routes/health.mjs";
import { routes as dataRoutes } from "./routes/data.mjs";
import { routes as documentRoutes } from "./routes/documents.mjs";
import { routes as taskRoutes } from "./routes/tasks.mjs";
import { routes as providerRoutes } from "./routes/providers.mjs";
import { routes as usageRoutes } from "./routes/usage.mjs";
import { routes as importRoutes } from "./routes/import.mjs";
import { routes as postingRoutes } from "./routes/postings.mjs";
import { createOpenRoute, lockedPage, PAGE_POLICY } from "./routes/open.mjs";

const NOTHING_HERE = "There is nothing at that address.";
const NOT_PAIRED = "This device is not paired with Job Hound yet. On the computer Job Hound runs on, open Agent → Phones and other computers, choose Pair a device, and enter the code it shows here.";
const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";

// The answer to a browser that checks a service worker it holds for this
// address, for any script but the app's own /sw.js. While Job Hound was
// stopped, a program of another account could have answered here and left a
// worker of its own in the browser, which outlives that program. Browsers
// fetch a worker's script from the network when they check it for an update,
// saying so in the Service-Worker header; this answer replaces such a worker
// with one that removes itself and reloads the pages it held.
const CLEAN_WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.registration.unregister()
  .then(() => self.clients.matchAll({ type: "window" }))
  .then(list => Promise.all(list.map(c => c.navigate(c.url).catch(() => {}))))));
`;

// nosniff: a browser must take our Content-Type at its word (an uploaded
// document is never "guessed" into a page). no-referrer: an address inside
// this server, which can name a document, is never sent to another site.
// SAMEORIGIN: another website must not show the app inside a frame of its own.
// A framed page is loaded by the user's own browser, which carries the pass
// Job Hound gave it, so a disguised click in it could approve an application.
// The app may still frame its own pages.
const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "SAMEORIGIN"
});
const CLOSING = "Job Hound is closing on the computer it runs on. Start it again there, then try once more.";
// The largest body any route accepts (a document, or a task carrying documents).
const MAX_BODY = 40 * 1024 * 1024;

// Answering before the request's body has arrived (a refusal, an upload that
// is too large): the connection is closed after the answer. Kept open, Node
// would read and throw away the rest of the body first, however large the
// sender said it was.
function leaveUnread(req, res) {
  if (!req.complete && !res.headersSent) res.setHeader("Connection", "close");
}

const TYPES = Object.freeze({
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8", map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  txt: "text/plain; charset=utf-8", xml: "application/xml; charset=utf-8",
  pdf: "application/pdf", wasm: "application/wasm"
});

const lowerHeader = (req, name) => String(req.headers?.[name] ?? "").trim().toLowerCase();

/**
 * True when the browser says another site's page made this request and it is
 * not the user opening a page (Fetch Metadata: Sec-Fetch-Site, -Mode, -Dest).
 *
 * WHY: an <img>, <script> or <iframe> on any site can make the user's browser
 * ask this server for an address, and such a request carries no Origin
 * header, so the origin check lets it through, and the browser sends the
 * pass's cookie with it. It cannot read the answer, but whether it loaded or
 * failed can tell that site, say, which document names exist, or use up a
 * link to /open. A browser marks it "cross-site", or "same-site" for a page
 * on another port of 127.0.0.1: that is another program's page, perhaps
 * another account's. The app's own requests are "same-origin". A link the
 * user clicks elsewhere is a top-level page load ("navigate" to a
 * "document"), which is left to the rules below as before. A caller that
 * sends no Sec-Fetch-Site (curl, an older browser, the helper programs) is
 * judged exactly as before too.
 */
export function otherSiteSubrequest(req) {
  const site = lowerHeader(req, "sec-fetch-site");
  if (site !== "cross-site" && site !== "same-site") return false;
  return !(lowerHeader(req, "sec-fetch-mode") === "navigate" && lowerHeader(req, "sec-fetch-dest") === "document");
}

// A Host header that names this computer by a name other than 127.0.0.1.
function namesLocalhost(req) {
  const { hostname } = parseHost(req.headers?.host);
  return hostname === "localhost" || hostname === "::1";
}

// The address as a log line may show it: the path as parsed, without the
// query (a page token can ride there) and without a ticket. Parsed, not as
// sent: parsing folds "." and ".." segments, so "/x/../open/<ticket>" reaches
// the open route as well. Whatever follows "/open/" is hidden wherever it is.
function shownPath(raw) {
  let p;
  try { p = new URL(`http://localhost${String(raw)}`).pathname; }
  catch { return "/…"; }
  const at = p.indexOf("/open/");
  if (at >= 0) return `${p.slice(0, at)}/open/…`;
  return p === "/open" ? "/open/…" : p;
}

/** The media type for a static file, from its extension. */
export function typeOf(name) {
  const ext = String(name).split(".").pop().toLowerCase();
  return Object.hasOwn(TYPES, ext) ? TYPES[ext] : "application/octet-stream";
}

// Names Windows routes to a device instead of a file ("CON" waits for the
// keyboard). The same list the documents store refuses.
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

// One part of a requested path that may be looked up in the web folder. This
// does not "clean" a path: anything unusual simply is not a file we serve.
function servable(segment) {
  if (!segment || segment.length > 255) return false;
  // Hidden files (.git, .env) are never part of the app.
  if (segment.startsWith(".")) return false;
  // Separators, drive letters and NTFS streams ("index.html::$DATA"), wildcards, control characters.
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(segment)) return false;
  // Windows drops trailing dots and spaces, so "app.js." would open "app.js".
  if (/[. ]$/.test(segment)) return false;
  return !RESERVED.test(segment.split(".")[0]);
}

// "/./", "/../", "/%2e%2e/" (any case, any mix): a dot segment, ending the
// path or followed by a slash (or its "%2f" / "\" / "%5c" spellings).
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?:$|\/|\\|%2f|%5c)/i;

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

// Shown at "/" when there is no app to show: the server was started without a
// web folder (or with one that has no index.html). Plain text in a page, no
// script, so there is nothing in it to protect.
function statusPage(ctx, webRootSet) {
  const version = typeof ctx.version === "string" && ctx.version ? ` ${escapeHtml(ctx.version)}` : "";
  const why = webRootSet
    ? "The web folder it was started with has no index.html, so there is no app to show here."
    : "It was started without a web folder, so there is no app to show here.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Job Hound</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.25rem;color:#1c2330}h1{font-size:1.4rem}p{margin:.6rem 0}code{background:#eef1f5;padding:.1rem .3rem;border-radius:4px}</style>
</head>
<body>
<h1>Job Hound${version} is running</h1>
<p>${why}</p>
<p>The server itself is working: <a href="/api/health">/api/health</a> shows what it can do.</p>
</body>
</html>
`;
}

// What the client is told. The status and message an error was thrown with are
// passed on; anything unexpected is a 500. One line only, so a stack can never
// ride along, and an operating-system error (whose text names folders on this
// computer) is replaced by a sentence.
function describe(err) {
  const given = err?.status;
  const status = Number.isInteger(given) && given >= 400 && given < 600 ? given : 500;
  let message = "";
  try { message = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : ""; } catch { /* an error that will not describe itself */ }
  message = message.split("\n")[0].trim().slice(0, 500);
  const fromSystem = typeof err?.syscall === "string" || (typeof err?.code === "string" && typeof err?.path === "string");
  if (status === 500 && (fromSystem || !message)) {
    const code = typeof err?.code === "string" && /^[A-Z0-9_]{2,40}$/.test(err.code) ? ` (${err.code})` : "";
    message = `Something went wrong on the computer Job Hound runs on${code}. The Job Hound window there shows the details.`;
  }
  return { status, message: message || "The request could not be handled." };
}

/**
 * @param {object} ctx  the app context (app.mjs)
 * @param {object} parts
 * @param {object} parts.auth  http/auth.mjs: classify(req) and isPublic(method, pathname)
 * @param {Function | Function[]} [parts.remoteRoutes]  already-built route function(s) for /api/remote, /api/pair, /api/devices
 * @param {string} [parts.webRoot]  the folder the app is served from; without it "/" shows a status page
 * @param {() => boolean} [parts.closing]  true once the server is shutting down: every new request is a 503
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>}
 */
export function createHandler(ctx, { auth, remoteRoutes, webRoot, closing } = {}) {
  if (!ctx || typeof ctx !== "object") throw new TypeError("createHandler needs the app context.");
  if (typeof auth?.classify !== "function" || typeof auth?.isPublic !== "function") {
    throw new TypeError("createHandler needs auth (classify and isPublic): without it every caller would be let in.");
  }
  const root = typeof webRoot === "string" && webRoot.trim() ? path.resolve(webRoot.trim()) : "";
  const log = line => { try { ctx.log?.(line); } catch { /* a broken logger must not fail a request */ } };

  const openRoute = createOpenRoute(ctx);
  const api = [
    healthRoutes(ctx), dataRoutes(ctx), documentRoutes(ctx), taskRoutes(ctx), providerRoutes(ctx), usageRoutes(ctx), importRoutes(ctx), postingRoutes(ctx),
    ...[remoteRoutes].flat().filter(fn => typeof fn === "function")
  ];

  // ── Static files ─────────────────────────────────────────────────────────
  // → an open file handle for the request path, or null. The path is built
  // only from parts that passed servable(), so it cannot leave the web folder
  // by its text; the real-path check covers a link inside the folder that
  // points out of it.
  async function openStatic(pathname) {
    if (!root) return null;
    const parts = pathname.split("/").slice(1);
    const wantsFolder = parts.at(-1) === "";
    if (wantsFolder) parts.pop();
    if (!parts.every(servable)) return null;
    const base = path.join(root, ...parts);
    if (!isInside(root, base)) return null;

    // In order: the file itself, a folder's index.html (never a listing), and
    // "<name>.html" for an address written without its extension.
    const candidates = wantsFolder || parts.length === 0
      ? [path.join(base, "index.html")]
      : [base, path.join(base, "index.html"), ...(parts.at(-1).includes(".") ? [] : [`${base}.html`])];

    let realRoot;
    try { realRoot = await fs.promises.realpath(root); } catch { return null; }
    for (const file of candidates) {
      let handle;
      try {
        if (!isInside(realRoot, await fs.promises.realpath(file))) continue;
        handle = await fs.promises.open(file, "r");
        const stat = await handle.stat();
        if (stat.isFile()) return { handle, stat, name: path.basename(file) };
      } catch { /* not there, or not readable: try the next one */ }
      await handle?.close().catch(() => {});
    }
    return null;
  }

  function sendPage(req, res, html, { status = 200, cache = "no-cache" } = {}) {
    const body = Buffer.from(html, "utf8");
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": cache,
      // The page loads nothing and runs nothing: its own style block is all it has.
      "Content-Security-Policy": PAGE_POLICY
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async function serveStatic(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "That address only answers GET requests.");
    // A "." or ".." segment as sent. The address parser below folds it away
    // ("/js/.." becomes "/"), so it could never climb out of the web folder,
    // but a browser folds it before sending: only a hand-made request has one,
    // and it gets the same answer as any other address that is not a file.
    if (DOT_SEGMENT.test(String(req.url || "").split(/[?#]/)[0])) throw new HttpError(404, NOTHING_HERE);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); }
    catch { throw new HttpError(400, "That address is not valid."); }

    const found = await openStatic(pathname);
    if (!found) {
      if (pathname === "/" || pathname === "/index.html") return sendPage(req, res, statusPage(ctx, Boolean(root)));
      throw new HttpError(404, NOTHING_HERE);
    }

    let { handle } = found;
    try {
      const { stat, name } = found;
      const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
      const headers = {
        "Content-Type": typeOf(name),
        // "Ask me every time": the service worker is the app's cache, and a
        // browser that kept its own copy of app.js would pin an old version.
        // With the ETag the asking costs one small request.
        "Cache-Control": "no-cache",
        "ETag": etag
      };
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      headers["Content-Length"] = stat.size;
      res.writeHead(200, headers);
      if (req.method === "HEAD" || stat.size === 0) { res.end(); return; }
      // Exactly the bytes the Content-Length promised, even if the file grows
      // while it is being sent. The stream closes the handle itself.
      const stream = handle.createReadStream({ start: 0, end: stat.size - 1 });
      handle = null;
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  // ── The pipeline ─────────────────────────────────────────────────────────
  async function answer(req, res) {
    // Shutting down: nothing new is begun, for anyone, internal helpers included
    // (to the browser gate a refusal reads as "not approved", the safe answer).
    if (typeof closing === "function" && closing()) throw new HttpError(503, CLOSING);
    // A request line is a path on this server. Anything else (a full address,
    // as sent to a proxy) is not something Job Hound answers.
    if (typeof req.url !== "string" || !req.url.startsWith("/")) throw new HttpError(400, "That address is not valid.");
    let url;
    // Joined, not resolved against a base: "//elsewhere/x" must stay a path
    // here instead of becoming another host.
    try { url = new URL(`http://localhost${req.url}`); }
    catch { throw new HttpError(400, "That address is not valid."); }
    const { pathname } = url;
    const isApi = pathname === "/api" || pathname.startsWith("/api/");
    const isOpen = pathname === "/open" || pathname.startsWith("/open/");

    // 1. Origin. Decided by auth (it knows which hosts are this server). Only a
    // real `true` lets the request on, so an auth layer that forgets to say
    // fails closed rather than open. A request to /api or /open another site's
    // page made without an Origin header is caught by what the browser says
    // about it.
    const verdict = (await auth.classify(req)) || {};
    if (verdict.originOk !== true || ((isApi || isOpen) && otherSiteSubrequest(req))) {
      throw new HttpError(403, "Requests from other websites are not allowed.");
    }

    // 2. A browser checking a service worker it holds for this address.
    if (req.method === "GET" && lowerHeader(req, "service-worker") === "script" && pathname !== "/sw.js") {
      const body = Buffer.from(CLEAN_WORKER, "utf8");
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
      res.end(body);
      return;
    }

    // 3. Internal routes: answered here or not at all — they never fall
    // through to the routes below, whoever is asking.
    const isInternal = pathname === "/internal" || pathname.startsWith("/internal/");
    if (isInternal) {
      if (typeof ctx.internal?.handle === "function" && await ctx.internal.handle(req, res, url)) return;
      throw new HttpError(404, NOTHING_HERE);
    }

    // 4. /open: answered there, whoever is asking, and never by anything else.
    if (isOpen) {
      leaveUnread(req, res);
      await openRoute(req, res, url, verdict);
      return;
    }

    // 5. The gate. Only `true` counts; anything else an auth layer might
    // return by mistake does not.
    const local = verdict.local === true;
    const who = { trusted: verdict.trusted === true, device: verdict.device || null, local, proof: verdict.proof ?? null };
    if (!who.trusted && !who.device && !auth.isPublic(req.method, pathname)) {
      // A page load: someone opening the app in a browser.
      const browsing = !isApi && (req.method === "GET" || req.method === "HEAD") && /\btext\/html\b/i.test(String(req.headers.accept || ""));
      leaveUnread(req, res);
      if (isApi) {
        // On this computer: another account, or a browser Job Hound did not
        // open. Elsewhere: a device that is not paired.
        if (local) sendError(res, 401, LOCKED, { locked: true });
        else sendError(res, 401, NOT_PAIRED, { needsPairing: true });
        return;
      }
      if (local) {
        // The pass lives on 127.0.0.1 only ("localhost" may reach [::1],
        // where another account can listen on the same port), so an old
        // localhost bookmark is moved there. req.url starts with "/", so the
        // address cannot leave this server.
        if (browsing && namesLocalhost(req)) {
          res.writeHead(307, { Location: `http://127.0.0.1:${req.socket?.localPort}${req.url}`, "Cache-Control": "no-store", "Content-Length": 0 });
          res.end();
          return;
        }
        // A page load needs at least the pass's cookie. The app's other
        // files are published, so they are served to any caller here.
        if (browsing && verdict.pageOk !== true) {
          sendPage(req, res, lockedPage(), { status: 401, cache: "no-store" });
          return;
        }
      } else {
        // Someone opening the app in a browser is sent to the pairing page
        // rather than shown an error they can do nothing with.
        if (browsing && pathname !== "/pair" && auth.isPublic("GET", "/pair")) {
          res.writeHead(302, { Location: "/pair", "Cache-Control": "no-store", "Content-Length": 0 });
          res.end();
          return;
        }
        sendError(res, 401, NOT_PAIRED, { needsPairing: true });
        return;
      }
    }

    // An upload larger than any route takes is refused on its declared size,
    // before a byte of it is read. The documents route makes the same check
    // itself, just after the path, so that a bad path is reported as one.
    if (!pathname.startsWith("/api/documents/") && Number(req.headers["content-length"]) > MAX_BODY) {
      throw new HttpError(413, "That upload is too large.");
    }

    // 6. API routes.
    for (const route of api) {
      if (await route(req, res, url, who)) return;
    }
    if (isApi) throw new HttpError(404, NOTHING_HERE);

    // 7. The app.
    await serveStatic(req, res, url);
  }

  return async function handler(req, res) {
    try {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
      await answer(req, res);
    } catch (err) {
      const { status, message } = describe(err);
      // 503 is the shutdown's own refusal, not something that went wrong.
      if (status >= 500 && status !== 503) log(`http: ${req.method} ${shownPath(req.url)} failed: ${err?.stack || err}`);
      // Part of an answer is already out: there is no honest way to turn it
      // into an error, so the connection is cut and the client sees a failure.
      if (res.headersSent) { res.destroy(); return; }
      try {
        // The server is going away: the connection is not reused.
        if (status === 503) res.setHeader("Connection", "close");
        leaveUnread(req, res);
        sendError(res, status, message);
      } catch { res.destroy(); }
    }
  };
}
