// POST /api/postings/peek — body { url } → { ok: true, role?, loc? }
//
// The details a pasted link gives away for free (domain/posting.mjs
// peekPosting), for the role the app adds the moment a link is pasted. They
// are looked up here rather than by the page, so the job board hears from Job
// Hound under its own User-Agent and never from the browser or a paired phone.
// Best effort: a link that gives nothing away is an empty answer, not an
// error, and the agent's lookup fills the same fields soon after.
import { HttpError, sendOk, readJson } from "../util.mjs";
import { peekPosting } from "../../domain/posting.mjs";

// Longer than any posting link; a body this size is not a link at all.
const MAX_LINK = 2000;

export function routes(ctx) {
  return async function postingRoutes(req, res, url) {
    if (url.pathname !== "/api/postings/peek") return false;
    if (req.method !== "POST") throw new HttpError(405, "A posting is looked up with POST.");
    const body = await readJson(req, 64 * 1024);
    const link = typeof body?.url === "string" ? body.url.trim() : "";
    if (!link || link.length > MAX_LINK) throw new HttpError(400, "Send the posting's link as { \"url\": \"https://…\" }.");
    sendOk(res, await peekPosting(link, { fetch: ctx.fetch }));
    return true;
  };
}
