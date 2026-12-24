// The documents API: the user's resumes, CVs and tailored output.
//
//   GET    /api/documents?prefix=      → { files }   one folder level, newest first
//   GET    /api/documents/<path>       the bytes; ?download=<name> saves them under that name
//   PUT    /api/documents/<path>       raw body (up to 40 MB) → { path, size }
//   DELETE /api/documents/<path>       → { removed }
//
// The path in the address is handed to the documents store as it is. The
// store's resolve() is the security boundary — it refuses anything that could
// leave the documents folder with status 400 — so nothing here tries to clean
// a path up first; a second, weaker check would only blur where the line is.
import { HttpError, sendOk, readBody } from "../util.mjs";
import { mimeOf } from "../../tasks/engine.mjs";

const PREFIX = "/api/documents/";
export const MAX_DOCUMENT_BYTES = 40 * 1024 * 1024;

// Shown in the browser: pages and pictures a person wants to look at. Every
// other type is saved as a file, so nothing unexpected is rendered on this
// server's own address.
const INLINE = /\.(html|png|jpe?g|pdf)$/i;

function pathOf(pathname) {
  try { return decodeURIComponent(pathname.slice(PREFIX.length)); }
  catch { throw new HttpError(400, "That document path is not valid."); }
}

// The name a browser saves the file under. Never a path, never a character
// that could end the header early.
function downloadName(asked, fallback) {
  const cleaned = String(asked || "").split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"]/g, "").trim().slice(0, 200);
  return cleaned || fallback;
}

/** A Content-Disposition value with a plain-ASCII name for old clients and the real name for the rest. */
export function contentDisposition(kind, name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  // encodeURIComponent leaves ' ( ) * alone; the header's grammar does not.
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

export function routes(ctx) {
  const { documents } = ctx;

  function send(req, res, url, rel) {
    // stat() also checks the path: a traversal attempt throws its 400 here.
    const stat = documents.stat(rel);
    if (!stat) throw new HttpError(404, "That document does not exist.");
    const name = rel.split("/").pop();
    const mime = mimeOf(name);
    const download = url.searchParams.has("download");
    const headers = {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "Content-Disposition": contentDisposition(
        !download && INLINE.test(name) ? "inline" : "attachment",
        download ? downloadName(url.searchParams.get("download"), name) : name
      ),
      // The user's own papers: never kept by a cache in between.
      "Cache-Control": "no-store"
    };
    // A stored page (a tailoring preview, or anything a model wrote) is shown
    // from the same address as the app. Sandboxed, it cannot run scripts, read
    // the session or call the API, whatever it contains.
    if (mime.startsWith("text/html")) headers["Content-Security-Policy"] = "sandbox";

    if (stat.size === 0) {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    // Asked for before the headers go out: stream() looks again, so a document
    // that vanished since stat() is still an ordinary 404, not a broken download.
    // The range holds it to the bytes Content-Length promised, even if the
    // document is replaced while it is being sent.
    const stream = documents.stream(rel, { start: 0, end: stat.size - 1 });
    // Windows cannot replace or delete a file that is open, so the stream is
    // closed the moment the client goes away, not when it would have finished.
    res.on("close", () => stream.destroy());
    stream.on("error", () => res.destroy());
    res.writeHead(200, headers);
    stream.pipe(res);
  }

  return async function documentRoutes(req, res, url) {
    const { pathname } = url;
    const { method } = req;

    if (pathname === "/api/documents" || pathname === PREFIX) {
      if (method !== "GET") throw new HttpError(405, "The document list can only be read. Save a document with PUT /api/documents/<path>.");
      sendOk(res, { files: documents.list(url.searchParams.get("prefix") || "") });
      return true;
    }
    if (!pathname.startsWith(PREFIX)) return false;

    const rel = pathOf(pathname);

    if (method === "GET") {
      send(req, res, url, rel);
      return true;
    }
    if (method === "PUT") {
      // Checked first, so a path that will be refused is refused before up to
      // 40 MB are read for nothing.
      documents.resolve(rel);
      if (Number(req.headers["content-length"]) > MAX_DOCUMENT_BYTES) throw new HttpError(413, "That upload is too large.");
      const bytes = await readBody(req, MAX_DOCUMENT_BYTES);
      // An upload that arrives empty is a failed upload. Saving it would
      // replace a good resume with nothing.
      if (!bytes.length) throw new HttpError(400, "That upload is empty, so nothing was saved.");
      const { path, size } = documents.put(rel, bytes);
      sendOk(res, { path, size });
      return true;
    }
    if (method === "DELETE") {
      sendOk(res, { removed: documents.remove(rel) });
      return true;
    }
    throw new HttpError(405, "A document can be read with GET, saved with PUT or removed with DELETE.");
  };
}
