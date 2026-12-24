// GET /open and GET /open/<ticket>: the one way a browser on this computer is
// let in.
//
// Job Hound (its window, the tray's Open in browser, npm run open) makes a
// ticket from the running server's run file, which only the account that runs
// it can read, and sends the browser to /open/<ticket>. A good ticket gives
// that browser its pass: an HttpOnly cookie, and a page token the page below
// keeps in localStorage for the app to send. A ticket works once, for a minute
// or ten, and only on this computer at 127.0.0.1.
//
// The route is reached before the gate (http/server.mjs) and answers every
// request itself: it never falls through to another route and never throws.
import { createHash } from "node:crypto";

import { parseTicket } from "../../core/runfile.mjs";
import { sendError } from "../util.mjs";

const NOTHING_HERE = "There is nothing at that address.";
const MAX_TO = 2048;
const LOG_EVERY_MS = 60_000;

// The policy of every page here: nothing loads, nothing runs (the open page
// adds its one script by hash), and no other site may frame it.
export const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const STYLE = "body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 1.25rem;color:#1c2330}h1{font-size:1.4rem;line-height:1.3}p,li{margin:.5rem 0}code{background:#eef1f5;padding:.1rem .3rem;border-radius:4px}a{color:#1d5bd6}";

function shell(title, body, extraHead = "") {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>${STYLE}</style>${extraHead}
</head>
<body>
${body}
</body>
</html>
`;
}

// What to do when this browser is not let in: the same words on the locked
// page and on the page for a used link.
const WHAT_TO_DO = `<p><strong>If this is your Job Hound</strong>, open it from Job Hound:</p>
<ul>
<li>In the Job Hound window: choose <a href="/open">Try again</a>.</li>
<li>In the Job Hound app's icon by the clock: <strong>Open in browser</strong> opens it in your default browser.</li>
<li>If you started it with <code>npm start</code>: run <code>npm run open</code> in the same folder, with the same <code>--data-dir</code> if you gave one. Its start lines show the command.</li>
</ul>
<p>Opened it in this browser before? <a href="/open">Try again</a></p>
<p>If it isn't yours, it belongs to another account on this computer. Use Job Hound under your own account.</p>`;

/** The page a browser on this computer gets when Job Hound did not let it in. No script. */
export function lockedPage() {
  return shell("Job Hound", `<main>
<h1>This browser isn't let in to this Job Hound</h1>
<p>Job Hound only opens in a browser or window that Job Hound itself opened. That keeps other people who use this computer, under their own accounts, out of it.</p>
${WHAT_TO_DO}
</main>`);
}

/** The page for a link that was used already, ran out, or was never good. No script. */
export function linkPage() {
  return shell("Job Hound", `<main>
<h1>This link has already been used or has run out</h1>
<p>A link that opens Job Hound works once, and only for a short time.</p>
${WHAT_TO_DO}
</main>`);
}

// The open page's one script. It never changes (the token and the target ride
// in attributes of <main>), so the page's policy can name it by its hash.
// It keeps the token by the list rule: drop the kept tokens of this key's id,
// put the new one first, keep four. Two data folders that used this port at
// different times then keep a token each. Without storage it stops and says
// so, instead of moving on to an app that would be locked.
export const OPEN_SCRIPT = `
(function () {
  var main = document.querySelector("main");
  var token = main.getAttribute("data-page");
  var to = main.getAttribute("data-to");
  try {
    var id = token.split(".")[1];
    var kept = (localStorage.getItem("jh-page") || "").split(" ").filter(function (t) { return t && t.split(".")[1] !== id; });
    localStorage.setItem("jh-page", [token].concat(kept).slice(0, 4).join(" "));
  } catch (e) {
    document.getElementById("refused").hidden = false;
    return;
  }
  location.replace(to);
})();
`;
const OPEN_POLICY = `${PAGE_POLICY}; script-src 'sha256-${createHash("sha256").update(OPEN_SCRIPT, "utf8").digest("base64")}'`;

/** The page that hands a browser its page token and moves on to the target. */
export function openPage({ page, to }) {
  return shell("Opening Job Hound", `<main data-page="${escapeHtml(page)}" data-to="${escapeHtml(to)}">
<h1>Opening Job Hound…</h1>
<p id="refused" hidden>This browser didn't let Job Hound keep what it needs for this page. Allow site data for 127.0.0.1 in the browser's settings, then open Job Hound again.</p>
<p><a href="${escapeHtml(to)}">Continue</a></p>
</main>
<script>${OPEN_SCRIPT}</script>`);
}

/**
 * Where a browser goes once it is in: an absolute address on this server.
 * `to` must be a path on this server that is not /open, /internal or /api;
 * anything else is the app's start. The check is made on the parsed path, not
 * the text: parsing folds dot segments, so "/.//evil.example" becomes
 * "//evil.example", which as a relative address would lead to another site.
 * An absolute address on 127.0.0.1 cannot.
 */
export function openTarget(to, port) {
  const origin = `http://127.0.0.1:${port}`;
  const start = `${origin}/`;
  if (typeof to !== "string" || to.length > MAX_TO || !to.startsWith("/")) return start;
  if (/[\\\u0000-\u001f\u007f]/.test(to)) return start;
  let u;
  try { u = new URL(to, "http://127.0.0.1"); } catch { return start; }
  if (u.origin !== "http://127.0.0.1") return start;
  const p = u.pathname;
  if (p.startsWith("//")) return start;
  for (const closed of ["/open", "/internal", "/api"]) {
    if (p === closed || p.startsWith(`${closed}/`)) return start;
  }
  return `${origin}${p}${u.search}`;
}

const PURPOSE_HEADERS = ["sec-purpose", "purpose", "x-purpose", "x-moz"];

/** True when the browser says it is only prefetching or previewing the address. */
export function prefetching(req) {
  return PURPOSE_HEADERS.some(name => {
    const value = req?.headers?.[name];
    if (value === undefined) return false;
    return [].concat(value).join(",").toLowerCase().split(/[;,\s]+/).some(t => t === "prefetch" || t === "preview");
  });
}

/**
 * @param {object} ctx  the app context: ctx.tickets (core/runfile.mjs createTicketBook, or null),
 *   ctx.localKey (core/local-key.mjs), ctx.log
 * @param {object} [opts]
 * @param {() => number} [opts.clock]  milliseconds, for how often refusals are logged
 * @returns {(req, res, url, verdict) => Promise<void>}  answers every request it is given
 */
export function createOpenRoute(ctx, { clock = Date.now } = {}) {
  const log = line => { try { ctx.log?.(line); } catch { /* a broken logger must not fail a request */ } };

  // Refusals are counted by reason and written at most once a minute, so a
  // flood of bad links cannot fill the log. A line names reasons and counts
  // only, never a ticket.
  const refusals = new Map();
  let lastLine = -Infinity;
  function refused(why) {
    refusals.set(why, (refusals.get(why) || 0) + 1);
    const now = clock();
    if (now - lastLine < LOG_EVERY_MS && now >= lastLine) return;
    const counts = [...refusals].map(([reason, n]) => `${reason} ${n}`).join(", ");
    log(`open: a link to open Job Hound was refused (${why}); refused since the last line: ${counts}.`);
    refusals.clear();
    lastLine = now;
  }

  function send(res, status, html, headers = {}) {
    const body = Buffer.from(html, "utf8");
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
      "Content-Security-Policy": PAGE_POLICY,
      ...headers
    });
    res.end(body);
  }

  function redirect(res, status, location) {
    res.writeHead(status, { Location: location, "Cache-Control": "no-store", "Content-Length": 0 });
    res.end();
  }

  async function answer(req, res, url, verdict) {
    // 1. Only this computer: anyone else learns nothing and uses nothing.
    if (verdict?.local !== true) { sendError(res, 404, NOTHING_HERE); return; }
    // 2. Only GET: a HEAD (a link checker, say) must not use a ticket.
    if (req.method !== "GET") {
      if (!req.complete) res.setHeader("Connection", "close");
      sendError(res, 405, "That address only answers GET requests.");
      return;
    }
    // 3. A browser that prefetches or previews a typed address would use the
    // ticket in the background, before the user opens it.
    if (prefetching(req)) { sendError(res, 400, "A preview or prefetch does not open Job Hound."); return; }

    const port = req.socket?.localPort;
    // 4. The bare /open: the "Try again" of the locked page. In a browser that
    // holds the cookie this is a same-origin click, which sends it.
    if (url.pathname === "/open") { redirect(res, 303, `http://127.0.0.1:${port}/`); return; }

    // 5. Where to go once in. One `to` value, or the app's start.
    const tos = url.searchParams.getAll("to");
    const target = openTarget(tos.length === 1 ? tos[0] : undefined, port);
    const fail = why => {
      refused(why);
      if (verdict.pageOk === true) redirect(res, 303, target);
      else send(res, 401, linkPage());
    };

    // 6. Not a ticket at all.
    const ticket = url.pathname.slice("/open/".length);
    if (!parseTicket(ticket)) { fail("bad"); return; }

    // 7. Passes are only ever given on 127.0.0.1 at the port asked for:
    // "localhost" may reach [::1], where another account can listen on the
    // same port. Sent there first, with the ticket unused.
    if (String(req.headers?.host ?? "") !== `127.0.0.1:${port}`) {
      const rest = target.slice(`http://127.0.0.1:${port}`.length);
      redirect(res, 307, `http://127.0.0.1:${port}/open/${ticket}${rest === "/" ? "" : `?to=${encodeURIComponent(rest)}`}`);
      return;
    }

    // 8. An app built without a run file makes no tickets.
    if (!ctx.tickets || !ctx.localKey) { sendError(res, 404, NOTHING_HERE); return; }

    // 9. Once only.
    const result = ctx.tickets.redeem(ticket);
    if (!result?.ok) { fail(result?.why || "bad"); return; }

    // 10. The pass: the cookie now, the token through the page.
    const { setCookie, page } = ctx.localKey.passFor(port);
    send(res, 200, openPage({ page, to: target }), { "Set-Cookie": setCookie, "Content-Security-Policy": OPEN_POLICY });
  }

  return async function openRoute(req, res, url, verdict) {
    try {
      await answer(req, res, url, verdict);
    } catch (err) {
      // One line, without the address (it holds the ticket).
      log(`open: a link to open Job Hound could not be handled: ${String(err?.message || err).split("\n")[0].slice(0, 200)}`);
      if (res.headersSent) { res.destroy?.(); return; }
      try { send(res, 500, linkPage()); } catch { res.destroy?.(); }
    }
  };
}
