// The one place that says which task kinds exist and what runs each of them.
//
// The task routes look a kind up here (an unknown kind is a 400), the
// scheduler starts "search" from here, and the engine's per-kind limits
// (tasks/engine.mjs LIMITS) must name exactly these kinds — the integration
// test checks the two lists agree, so adding a pipeline without a limit (or
// the other way round) fails a test instead of silently running unlimited.
//
// Every pipeline has the same shape: async (task, ctx) → result.

import { addRolePipeline } from "./addrole.mjs";
import { tailorPipeline } from "./tailor.mjs";
import { cleanupPipeline } from "./cleanup.mjs";
import { applyPipeline } from "./apply.mjs";
import { searchPipeline } from "./search.mjs";
import { peoplePipeline } from "./people.mjs";
import { signalsPipeline } from "./signals.mjs";

export const PIPELINES = Object.freeze({
  addrole: addRolePipeline,
  tailor: tailorPipeline,
  cleanup: cleanupPipeline,
  apply: applyPipeline,
  search: searchPipeline,
  people: peoplePipeline,
  signals: signalsPipeline,
});
