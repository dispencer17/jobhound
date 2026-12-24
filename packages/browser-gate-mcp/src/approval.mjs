// Where the proxy learns that the candidate has approved the application.
//
// In order:
//   1. BROWSER_GATE_PREAPPROVED=1 — the user switched review off. Always yes.
//      (Job Hound never sets this: it keeps the gate asking its server, so a
//      cancel always closes the gate. It stays for other hosts.)
//   2. BROWSER_GATE_APPROVAL_URL + BROWSER_GATE_TOKEN — the local server's
//      approval route for this task. Asked before every gated action.
//   3. BROWSER_GATE_APPROVAL_FILE (+ BROWSER_GATE_TASK_ID and
//      BROWSER_GATE_APPROVAL_NONCE) — fallback for a host with no server, and
//      only when no URL is configured.
//   4. Nothing — the submit stays locked for the whole session.
//
// Every answer is for one call only. Nothing here remembers a yes.
import http from "node:http";
import https from "node:https";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** How long the approval route may take, whole answer included. */
export const APPROVAL_TIMEOUT_MS = 5000;

// A real answer is a few dozen bytes; anything bigger is not from our server.
const MAX_ANSWER_BYTES = 64 * 1024;

/** A setting that makes safe operation impossible. The proxy exits on it instead of running half-locked. */
export class ApprovalConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ApprovalConfigError";
  }
}

/**
 * Resolve a path as far as it exists, following links, so two spellings of
 * one folder (a link, a Windows short name, different case) compare equal.
 */
export function realish(path) {
  let head = resolve(path);
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync.native(head);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** Is `child` the folder `parent` itself or something inside it? */
export function isInsideDir(parent, child) {
  let p = realish(parent);
  let c = realish(child);
  // Windows and the default macOS volume ignore case in names.
  if (process.platform === "win32" || process.platform === "darwin") { p = p.toLowerCase(); c = c.toLowerCase(); }
  if (c === p) return true;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * One GET to the approval route. Resolves true only for HTTP 200 with a JSON
 * object whose `approved` is boolean true. Everything else — connection
 * error, any other status (redirects are not followed), bad JSON, a slow or
 * oversized answer — resolves false. Never rejects.
 */
export function askApprovalUrl(url, token, { timeoutMs = APPROVAL_TIMEOUT_MS } = {}) {
  return new Promise(done => {
    let settled = false;
    let req = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (req) req.destroy();
      done(value);
    };
    // One deadline for the whole exchange, not an idle timeout: an answer
    // that dribbles in must not hold the agent's call open for minutes.
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      const lib = url.protocol === "https:" ? https : http;
      // agent:false — a fresh connection each time, nothing kept alive that
      // could outlive the proxy or hand back a stale answer.
      req = lib.request(url, { method: "GET", agent: false, headers: { authorization: `Bearer ${token}`, accept: "application/json" } }, res => {
        if (res.statusCode !== 200) { res.resume(); finish(false); return; }
        const chunks = [];
        let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) finish(false);
          else chunks.push(chunk);
        });
        res.on("error", () => finish(false));
        res.on("aborted", () => finish(false));
        res.on("end", () => {
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { finish(false); return; }
          finish(body !== null && typeof body === "object" && !Array.isArray(body) && body.approved === true);
        });
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

function fileSource({ file, taskId, nonce, browserDirs, log }) {
  if (!taskId || !nonce) {
    throw new ApprovalConfigError(
      "BROWSER_GATE_APPROVAL_FILE needs BROWSER_GATE_TASK_ID and BROWSER_GATE_APPROVAL_NONCE, so that a file written for another task " +
      "(or left behind by an earlier run) can't unlock this one. Prefer BROWSER_GATE_APPROVAL_URL + BROWSER_GATE_TOKEN."
    );
  }
  if (nonce.length < 16) throw new ApprovalConfigError("BROWSER_GATE_APPROVAL_NONCE must be at least 16 characters of random text, new for every task.");
  if (!isAbsolute(file)) throw new ApprovalConfigError(`The approval file must be an absolute path (got "${file}").`);
  // The browser saves downloads under the name the page suggests, and
  // screenshots under the name the agent gives, into these folders. A file
  // there could be written by a web page.
  const reachable = [...browserDirs, join(tmpdir(), ".playwright-mcp")].filter(Boolean);
  for (const dir of reachable) {
    if (isInsideDir(dir, file)) {
      throw new ApprovalConfigError(
        `The approval file ${file} is inside ${dir}, a folder the browser can write to (downloads, screenshots). ` +
        "A web page could create it. Put it outside the task folder and the browser's output and profile folders, " +
        "or use BROWSER_GATE_APPROVAL_URL + BROWSER_GATE_TOKEN."
      );
    }
  }

  const stamp = () => {
    try {
      const s = lstatSync(file);
      return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino, isFile: s.isFile(), links: s.nlink };
    } catch { return null; }
  };
  // A file that is already there was not written for this run. It is ignored
  // until the host writes it again.
  const leftover = stamp();
  if (leftover) log(`! an approval file was already there at start-up (${file}); it is left over from an earlier run and is ignored until the host writes it again`);

  return {
    kind: "file",
    async ask() {
      const now = stamp();
      if (!now || !now.isFile || now.size > 4096) return false; // missing, a folder, a link, or not ours
      // A hard link is a second name for one file; the other name may sit in
      // a folder the browser saves downloads into, where a page can rewrite it.
      if (now.links !== 1) return false;
      if (leftover && now.mtimeMs === leftover.mtimeMs && now.size === leftover.size && now.ino === leftover.ino) return false;
      // The file itself must not be a link into a folder the browser writes to.
      for (const dir of reachable) if (isInsideDir(dir, file)) return false;
      let body;
      try { body = JSON.parse(readFileSync(file, "utf8")); } catch { return false; }
      return body !== null && typeof body === "object" && !Array.isArray(body) &&
        body.approved === true && body.taskId === taskId && body.nonce === nonce;
    }
  };
}

/**
 * Pick the approval source from the environment.
 * Throws ApprovalConfigError for a setting that can't be made safe.
 *
 * @param {{
 *   env: Record<string, string | undefined>,
 *   taskDir: string,
 *   browserDirs?: string[],
 *   log?: (line: string) => void,
 *   timeoutMs?: number
 * }} opts  browserDirs: every folder the browser process can write files into
 *          (task folder, output folder, profile folder).
 * @returns {{ kind: "preapproved" | "url" | "file" | "none", ask: () => Promise<boolean> }}
 */
export function createApprovalSource({ env, taskDir, browserDirs = [taskDir], log = () => {}, timeoutMs = APPROVAL_TIMEOUT_MS }) {
  if (env.BROWSER_GATE_PREAPPROVED === "1") {
    log("review is switched off (BROWSER_GATE_PREAPPROVED=1): the agent may submit without asking");
    return { kind: "preapproved", ask: async () => true };
  }

  const rawUrl = env.BROWSER_GATE_APPROVAL_URL || "";
  const token = env.BROWSER_GATE_TOKEN || "";
  if (rawUrl || token) {
    if (!rawUrl) throw new ApprovalConfigError("BROWSER_GATE_TOKEN is set but BROWSER_GATE_APPROVAL_URL is not; the proxy needs both to ask for approval.");
    if (!token) throw new ApprovalConfigError("BROWSER_GATE_APPROVAL_URL is set but BROWSER_GATE_TOKEN is not; the proxy needs both to ask for approval.");
    // It goes into an Authorization header. A token that can't (a space, a
    // line break, a non-ASCII letter) would make every ask fail without a word.
    if (!/^[\x21-\x7e]+$/.test(token)) throw new ApprovalConfigError("BROWSER_GATE_TOKEN must be printable ASCII with no spaces or line breaks.");
    let url;
    try { url = new URL(rawUrl); } catch { throw new ApprovalConfigError("BROWSER_GATE_APPROVAL_URL is not a valid URL."); }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new ApprovalConfigError("BROWSER_GATE_APPROVAL_URL must be an http(s) URL.");
    log(`approval is asked from ${url.origin}${url.pathname} before every gated action`);
    return { kind: "url", ask: () => askApprovalUrl(url, token, { timeoutMs }) };
  }

  const file = env.BROWSER_GATE_APPROVAL_FILE || "";
  if (file) {
    const source = fileSource({ file, taskId: env.BROWSER_GATE_TASK_ID || "", nonce: env.BROWSER_GATE_APPROVAL_NONCE || "", browserDirs, log });
    log(`approval is read from the file ${file} (fallback: no BROWSER_GATE_APPROVAL_URL configured)`);
    return source;
  }

  log("no approval source is configured (BROWSER_GATE_APPROVAL_URL + BROWSER_GATE_TOKEN): the submit stays locked for this whole session");
  return { kind: "none", ask: async () => false };
}
