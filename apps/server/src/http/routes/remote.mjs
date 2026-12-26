// Routes for "Phones and other computers" (phone access, in this code's own
// words; a paired device may be either): the on/off setting, pairing, paired devices and
// the pairing page itself.
//
// WHO MAY CALL WHAT
//   * switching phone access on or off, and making a pairing code: only the
//     browser on this computer. A paired phone must not be able to open the
//     server wider or mint a code for someone else.
//   * the pairing page and claiming a code: anyone who can reach the server,
//     except a connection from this computer, whatever Host or forwarded
//     headers it sends. The 6-digit code is the proof, and http/auth.mjs caps
//     the guesses. A phone cookie is worth nothing from this computer, so a
//     claim from here could only let another account learn when a code waits
//     and spend its guesses: it is refused first.
//   * removing a paired device: the computer may remove any; a phone only itself.
//   * everything else here: this computer or a paired device.
// http/server.mjs already stops unpaired callers before any route runs. The
// checks are repeated here on purpose, so a mistake in that wiring cannot
// turn these particular routes into open ones.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import QRCode from "qrcode";

import { HttpError, readJson, sendOk } from "../util.mjs";
import { clearSessionCookie, fromThisComputer } from "../auth.mjs";

const PAIR_PAGE = new URL("../pair.html", import.meta.url);
const SMALL_BODY = 4 * 1024;
const BINDS = new Set(["tailscale", "lan"]);

const NOT_HERE = "Pairing is for phones and other computers. On this computer, open Job Hound from the Job Hound app or with npm run open.";
const NOT_THROUGH_A_PROXY = "Job Hound doesn't pair devices through a proxy on this computer, such as tailscale serve. " +
  "On the other device, open the address Job Hound shows under Agent → Phones and other computers.";
// Headers a reverse proxy adds when it passes a request on (as http/auth.mjs reads them).
const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];

const sha256 = text => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/**
 * The pairing page plus a content policy that lets the browser run exactly
 * the style and script blocks in the file and nothing else, and lets the page
 * talk to this server only. The page can be opened before pairing, by anyone
 * who can reach the server, so it gets the strictest policy there is.
 */
export function preparePairPage(source) {
  // Browsers turn CR LF into LF before they hash an inline block, so do the
  // same first or a Windows checkout of the file would never match.
  const html = String(source).replace(/\r\n?/g, "\n");
  const blocks = tag => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map(m => sha256(m[1]));
  const csp = [
    "default-src 'none'",
    `script-src ${blocks("script").join(" ") || "'none'"}`,
    `style-src ${blocks("style").join(" ") || "'none'"}`,
    "img-src data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join("; ");
  return { body: Buffer.from(html, "utf8"), csp };
}

function requireTrusted(who) {
  if (!who?.trusted) throw new HttpError(403, "This can only be changed on the computer that runs Job Hound, not from another device.");
}

function requirePaired(who) {
  if (!who?.trusted && !who?.device) {
    throw new HttpError(401, "This device isn't paired with Job Hound yet. Open the pairing page and enter the code shown on the computer.");
  }
}

export function routes(ctx) {
  // ctx.auth and ctx.remote are read on each request, not here: the remote
  // listener needs the finished request handler, so app.mjs can only add it
  // to ctx after the routes have been built.
  const log = line => { if (typeof ctx.log === "function") ctx.log(line); };
  let page = null;      // read from disk on first use, then kept

  async function pairPage() {
    if (!page) page = preparePairPage(await readFile(PAIR_PAGE, "utf8"));
    return page;
  }

  function describeRemote() {
    const { auth, remote } = ctx;
    const status = remote.status();
    return {
      enabled: status.enabled,
      bind: status.bind,
      addresses: remote.addresses(),
      listening: status.listening || [],
      message: status.message || "",
      paired: auth.listDevices()
    };
  }

  // Only addresses the phone listener really serves go into a pairing link.
  const reachable = remote => (typeof remote.reachable === "function" ? remote.reachable() : remote.addresses());

  async function qrFor(text) {
    try { return await QRCode.toString(text, { type: "svg", margin: 2, errorCorrectionLevel: "M" }); }
    catch (err) {
      // The link still works when typed in; a missing picture must not fail pairing.
      log(`remote: couldn't draw the pairing QR code: ${err?.message || err}`);
      return "";
    }
  }

  return async function remoteRoutes(req, res, url, who) {
    const { auth, remote, store } = ctx;
    const method = req.method;
    const path = url.pathname;

    if (method === "GET" && (path === "/pair" || path === "/pair.html")) {
      const { body, csp } = await pairPage();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": body.length,
        // The address may carry ?code=: never keep a copy, never pass it on.
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": csp,
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY"
      });
      res.end(body);
      return true;
    }

    if (path === "/api/remote" && method === "GET") {
      requirePaired(who);
      sendOk(res, describeRemote());
      return true;
    }

    if (path === "/api/remote" && method === "PUT") {
      requireTrusted(who);
      const body = await readJson(req, SMALL_BODY);
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean") {
        throw new HttpError(400, "Say whether phones and other computers may connect: on or off.");
      }
      if (body.bind !== undefined && !BINDS.has(body.bind)) {
        throw new HttpError(400, "Phones and other computers can connect through Tailscale or through your local network. Choose one of those.");
      }
      const current = store.getSetting("remote", {});
      const kept = current && typeof current === "object" && !Array.isArray(current) ? current : {};
      // No `bind` in the request keeps the earlier choice; with none on file
      // that is Tailscale. The wide "lan" choice only ever comes from the user.
      const bind = body.bind ?? (kept.bind === "lan" ? "lan" : "tailscale");
      store.setSetting("remote", { ...kept, enabled: body.enabled, bind });
      // The listener also follows the setting by itself; waiting here means
      // the answer already says whether it opened.
      await remote.apply();
      sendOk(res, describeRemote());
      return true;
    }

    if (path === "/api/pair/start" && method === "POST") {
      requireTrusted(who);
      const { code, expiresAt } = auth.startPairing();
      const urls = reachable(remote).filter(a => a.url).map(a => `${a.url}/pair?code=${code}`);
      const status = remote.status();
      const message = urls.length ? "" : (status.enabled && status.message) ||
        (status.enabled
          ? "This is switched on, but this computer has no address that a phone or another computer can reach yet."
          : "Phones and other computers can't connect yet: this is switched off. Switch it on, then make a new code.");
      sendOk(res, { code, expiresAt, urls, qrSvg: urls.length ? await qrFor(urls[0]) : "", message });
      return true;
    }

    if (path === "/api/pair/claim" && method === "POST") {
      // Before the body is read or the code looked at: the same answer
      // whether a code is waiting or not, and no guess counted. Decided by
      // the connection, not by Host or forwarded headers, which the caller
      // writes. Which sentence it gets depends only on what it sent.
      if (who?.local === true || fromThisComputer(req)) {
        throw new HttpError(403, FORWARDED.some(name => req.headers?.[name] !== undefined) ? NOT_THROUGH_A_PROXY : NOT_HERE);
      }
      const body = await readJson(req, SMALL_BODY);
      const claim = auth.claimPairing(body?.code, body?.name, req);
      if (!claim.ok) throw new HttpError(claim.status, claim.error);
      sendOk(res, { device: claim.device }, { "Set-Cookie": claim.setCookie });
      return true;
    }

    if (path === "/api/devices" && method === "GET") {
      requirePaired(who);
      sendOk(res, { devices: auth.listDevices(), current: who?.device?.id ?? null });
      return true;
    }

    const one = /^\/api\/devices\/([^/]+)$/.exec(path);
    if (one && method === "DELETE") {
      requirePaired(who);
      let id = "";
      try { id = decodeURIComponent(one[1]); } catch { /* not a real id; answered as not found below */ }
      // A phone may unpair itself. Removing anything else is for the person
      // at the computer: a lost or stolen phone must not be able to cut the
      // user's other phones off. Checked before the id is looked up, so a
      // phone cannot learn which ids exist by trying them.
      if (!who?.trusted && who?.device?.id !== id) {
        throw new HttpError(403, "A paired device can only remove itself. Remove other devices on the computer that runs Job Hound.");
      }
      if (!id || !auth.revokeDevice(id)) throw new HttpError(404, "That device isn't paired any more.");
      // A phone that removed itself should stop sending the dead cookie.
      const headers = who?.device?.id === id ? { "Set-Cookie": clearSessionCookie(req) } : undefined;
      sendOk(res, { revoked: true, id }, headers);
      return true;
    }

    return false;
  };
}
