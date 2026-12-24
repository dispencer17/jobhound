// POST /api/import — bring in an export from the old app or a row dump.
//
// The file is one the user picked on this computer: the old app's export, or
// the rows saved from the hosted database. What the shapes are and how they
// are merged is import/legacy.mjs's business (ctx.importLegacy); this route
// only decides who may ask and passes the body on.
import { HttpError, sendOk, readJson } from "../util.mjs";

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

export function routes(ctx) {
  return async function importRoutes(req, res, url, who) {
    if (url.pathname !== "/api/import") return false;
    if (req.method !== "POST") throw new HttpError(405, "An import is sent with POST.");
    // An import can rewrite every job and every setting at once. That is for
    // the person at the computer, not for a paired phone.
    if (!who?.trusted) throw new HttpError(403, "Importing is only possible on the computer Job Hound runs on.");
    if (typeof ctx.importLegacy !== "function") throw new HttpError(501, "This copy of Job Hound cannot import files.");

    const body = await readJson(req);
    // An export is an object; a bare list of jobs is accepted too. Text, a
    // number or nothing at all is not a file anyone exported.
    const empty = Array.isArray(body) ? body.length === 0 : isObject(body) ? Object.keys(body).length === 0 : true;
    if (empty) throw new HttpError(400, "That file has nothing to import. Choose a Job Hound export file.");

    const result = await ctx.importLegacy(body, ctx);
    // { jobs, settings } counts, as the importer reports them. The route got
    // this far, so the answer is a success whatever else the result carries.
    const { ok: _ok, ...counts } = isObject(result) ? result : {};
    sendOk(res, counts);
    return true;
  };
}
