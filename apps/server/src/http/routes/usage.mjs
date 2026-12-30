// The Usage page.
//
//   GET  /api/usage?days=1|7|30|90        → { usage } (domain/usage-summary.mjs), with what the estimates rest on
//   GET  /api/usage/limits[?refresh=1]    → { providers: [{ id, name, supported, plan, windows, resetCredits, error, checkedAt }], canReset }
//   POST /api/usage/limits/:id/reset      { checkedAt } → { outcome, limits }
//
// The reset spends something of the user's that cannot be given back, so it is
// only for the computer Job Hound runs on, and only for a reading just seen.
import { HttpError, sendOk, readJson } from "../util.mjs";
import { RANGES } from "../../domain/usage-summary.mjs";
import { namesLocalPath } from "./providers.mjs";

const RESET = /^\/api\/usage\/limits\/([^/]+)\/reset$/;

export function routes(ctx) {
  // A program's own words can name a folder on the computer; a phone is not shown them.
  const forPhone = r => (namesLocalPath(r.error) ? { ...r, error: "The limits could not be read. The reason is shown on the computer." } : r);

  return async function usageRoutes(req, res, url, who) {
    const { pathname } = url, { method } = req;
    if (pathname === "/api/usage") {
      if (method !== "GET") throw new HttpError(405, "Usage can only be read.");
      const days = Number(url.searchParams.get("days") || 7);
      if (!RANGES.includes(days)) throw new HttpError(400, `days must be one of ${RANGES.join(", ")}.`);
      sendOk(res, { usage: await ctx.usage.summary(days) });
      return true;
    }
    if (pathname === "/api/usage/limits") {
      if (method !== "GET") throw new HttpError(405, "The limits can only be read.");
      const providers = await ctx.usage.limits.all({ refresh: url.searchParams.get("refresh") === "1" });
      sendOk(res, { providers: who?.trusted ? providers : providers.map(forPhone), canReset: who?.trusted === true });
      return true;
    }
    const m = RESET.exec(pathname);
    if (!m) return false;
    if (method !== "POST") throw new HttpError(405, "A reset is used with POST.");
    if (!who?.trusted) throw new HttpError(403, "A reset can only be used on the computer Job Hound runs on.");
    let id;
    try { id = decodeURIComponent(m[1]); } catch { id = ""; }
    const body = await readJson(req, 1024);
    if (typeof body?.checkedAt !== "string") throw new HttpError(400, "Send this as { \"checkedAt\": \"...\" }.");
    sendOk(res, await ctx.usage.limits.useReset(id, body.checkedAt));
    return true;
  };
}
