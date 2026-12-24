// Seed data: INTENTIONALLY EMPTY, and it must stay that way.
//
// This folder is what Job Hound serves and what gets published, so it must
// never contain anyone's job data. Roles live in Job Hound's own data on the
// user's computer. mergeSeed() only ADDS entries and SEED_VERSION is
// unchanged, so an empty SEED never removes a role anyone already has.
//
// A new tracker starts empty: the onboarding wizard (js/onboarding.js) and
// the agent's search fill it.
export const SEED_VERSION = 3;

// The stamp of something the user never edited: a role, the weights or the
// presets as a new install has them. It is a made-up moment long before any
// real edit, so any stamp after it is a change someone made (state.js
// weightsChosen, render.js renderFooter) and wins over it when copies meet.
export const NEVER_EDITED_ISO = "2000-01-01T00:00:00.000Z";

export const SEED = [];
