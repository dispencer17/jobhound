// Small HTTP helpers shared by the server, the auth layer and every routes file.
// Kept dependency-free and stateless so each of those can be tested on its own.
import { timingSafeEqual } from "node:crypto";

/** An error a route throws to answer with a specific status and sentence. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(text);
}

export const sendOk = (res, body = {}, headers) => sendJson(res, 200, { ok: true, ...body }, headers);
export const sendError = (res, status, message, extra = {}) => sendJson(res, status, { ok: false, error: message, ...extra });

/** Read the raw request body, refusing anything past `limit` bytes. */
export async function readBody(req, limit = 40 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "That upload is too large.");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Read a JSON body. An empty body is `{}`; anything unparseable is a 400. */
export async function readJson(req, limit = 40 * 1024 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString("utf8")); }
  catch { throw new HttpError(400, "The request body isn't valid JSON."); }
}

/** True for a socket address on this machine (IPv4, IPv6 and v4-mapped v6). */
export function isLoopbackAddress(addr) {
  const a = String(addr || "").toLowerCase();
  return a === "::1" || a.startsWith("127.") || a.startsWith("::ffff:127.");
}

/**
 * Host header → { hostname, port }, lower-cased, brackets kept off IPv6.
 * Returns hostname "" for a missing or malformed header.
 */
export function parseHost(header) {
  const h = String(header || "").trim().toLowerCase();
  if (!h) return { hostname: "", port: "" };
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end < 0) return { hostname: "", port: "" };
    return { hostname: h.slice(1, end), port: h.slice(end + 1).replace(/^:/, "") };
  }
  const i = h.lastIndexOf(":");
  return i < 0 ? { hostname: h, port: "" } : { hostname: h.slice(0, i), port: h.slice(i + 1) };
}

/** True when a Host header names this machine itself (any port). */
export function isLoopbackHost(header) {
  const { hostname } = parseHost(header);
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/**
 * Cookie header → { name: value }, first one sent winning. The object has no
 * prototype, so a cookie called "constructor" or "__proto__" is an ordinary
 * entry, and a name that was not sent reads as undefined.
 */
export function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k || Object.hasOwn(out, k)) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed value — ignore it */ }
  }
  return out;
}

/**
 * Every value a Cookie header carries under `name`, in the order sent, trimmed
 * but not decoded. A browser sends several cookies of one name when they were
 * set with different paths or by different ports of the same host, and the
 * one a server set itself need not come first. Node's limit on the size of the
 * headers bounds how many there can be.
 */
export function cookieValues(header, name) {
  const out = [];
  if (typeof name !== "string" || !name) return out;
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    out.push(part.slice(i + 1).trim());
  }
  return out;
}

/** Constant-time string comparison (length differences still return false). */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""), "utf8");
  const y = Buffer.from(String(b ?? ""), "utf8");
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

/** "Bearer abc" → "abc", else "". */
export function bearerOf(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers?.authorization || ""));
  return m ? m[1] : "";
}
