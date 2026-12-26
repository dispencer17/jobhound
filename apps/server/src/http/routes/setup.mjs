// The setup: what a user chose about how Job Hound scores and searches for
// them (domain/setup.mjs says what is in it).
//
//   GET /api/setup/catalog     → { factors, limits, reach, steps, packs }
//                              what a setup can be made of, for the walk-through
//                              and the Setup panel (this computer or a paired phone)
//   PUT /api/settings/setup    { payload, updated_at? } → { applied, row }
//                              the setup row's own route: this computer only,
//                              checked by checkSetup and stored normalised
//
// The PUT shares its address with every other setting, so routes/data.mjs
// hands the `setup` key here (checkedPayload) after it has decoded the key
// the same way it does for all of them: a "%73etup" in the address must not
// slip past the check. Stamps are data.mjs's too, so the setup follows the
// same rules as every setting: no stamp always lands, a stamp is judged by
// last-write-wins (the app's compare-and-swap included). GET stays as for any
// setting, so a paired phone can read it.
//
// WHY ONLY THE COMPUTER: the text in a setup (a place's name and what to look
// for) goes into the prompts the searches send, and the factors and packs
// decide what is researched for every role. That is for the person at the
// computer, not for a phone that may be lost or borrowed.
import { HttpError, sendOk } from "../util.mjs";
import { BUILT_IN, LIMITS, REACH, STEPS, SETUP_KEY, checkSetup } from "../../domain/setup.mjs";
import { BOARDS, PACKS } from "../../domain/config.mjs";

/** The settings key whose payload this file checks (kept in domain/setup.mjs, which the importer shares). */
export { SETUP_KEY };

export const PHONE_REFUSAL = "The setup can only be changed on the computer Job Hound runs on, not from another device.";

/**
 * Who may change the setup → nothing, or a 403. Called before the body is
 * read, so a phone is refused whatever it sent.
 */
export function mayChangeSetup(who) {
  if (!who?.trusted) throw new HttpError(403, PHONE_REFUSAL);
}

/** A setup payload as sent → the normalised setup to store, or a 400 with checkSetup's sentence. */
export function checkedPayload(payload) {
  const out = checkSetup(payload);
  if (!out.ok) throw new HttpError(400, out.error);
  return out.setup;
}

/**
 * What a setup can be made of. Built on each call from the frozen tables (it
 * is small), so nothing is worked out when this file is imported.
 * Pack labels are plain names of a field, for the app to show as they come.
 */
export function catalog() {
  return {
    factors: BUILT_IN,
    limits: LIMITS,
    reach: Object.keys(REACH),
    steps: STEPS,
    packs: PACKS.map(p => ({ id: p.id, label: p.label, employers: BOARDS.filter(b => b.pack === p.id).map(b => b.name) }))
  };
}

export function routes() {
  return async function setupRoutes(req, res, url, who) {
    if (url.pathname !== "/api/setup/catalog") return false;
    // http/server.mjs already stops unpaired callers; checked again so a
    // mistake in that wiring cannot open this.
    if (!who?.trusted && !who?.device) throw new HttpError(401, "This device isn't paired with Job Hound yet.");
    if (req.method !== "GET") throw new HttpError(405, "The setup catalogue can only be read.");
    sendOk(res, catalog());
    return true;
  };
}
