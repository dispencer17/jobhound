// Cleanup review: which tracked roles to archive, which to keep.
//
// The app computes the signals (it owns the engagement data) and a quick
// heuristic verdict for every role; this step is the judgement layer on top —
// it reads the roles side by side, so it can say "you never open these three
// roles at one employer, but this one is your best match and closes Friday".
//
// A role's match is null until it has been scored (a setup of the user's own
// can track a role before any of its factors is filled in). Null is passed on
// as null and the model is told what it means: sent as 0 it would read as the
// worst fit there is, and roles would be archived for not being scored yet.
//
// Keep-or-archive is ranking reasoning,
// so it runs on the "score" stage — whatever the user set for that in
// Settings — unless the task names its own model.
import { S } from "@job-hound/agent-runtime";
import { fillInputs } from "./inputs.mjs";

const SCHEMA = S.obj({
  summary: S.str("2 sentences on the overall picture"),
  suggestions: S.arr(S.obj({
    id: S.str(), action: S.enumOf(["archive", "keep", "unsure"]),
    reason: S.str("max 20 words, cite the signal"), confidence: S.num("0-1")
  }))
});

const SYSTEM = `You help a job seeker prune the roles they're tracking. For each role you get its fit (match 0-100 from their own weighted priorities, rolefit 1-10 from their agent; match is null for a role that has not been scored yet, which says nothing about its fit), status, how they've engaged with it since logging began (detail opens, posting-link clicks, edits, searchHits = times it came up in a search they typed, minutesOpen = time spent with its details open, daysSeen = days it was on screen at all, days since last activity, notes, priority stars, deadline), how old it is, and whether the posting was recently verified live. Many daysSeen with zero opens means they keep scrolling past it. You also get their recent searches — what they're looking for. The app has already applied simple rules ("heuristic"); you may agree or overrule them.

Suggest "archive" when a role is closed or stale, past its deadline unapplied, or a weak fit the seeker has shown no interest in. Suggest "keep" when there's an application in flight, a deadline coming, notes or stars, recent activity — or a strong fit they simply haven't gotten to (say so; that's worth a nudge, not an archive). "unsure" when the signals conflict. Never suggest archiving a role whose status is Applied, Phone screen, Interview or Offer.

Archiving is reversible (roles move to Archived & closed), but be conservative with strong fits. Reasons must cite the actual signal ("not opened in 41 days, match 38") — never generic. Cover every role id you were given.`;

export async function cleanupPipeline(task, ctx) {
  await fillInputs(task, ctx);
  const o = task.options;
  const roles = Array.isArray(o.roles) ? o.roles.slice(0, 150) : [];
  if (!roles.length) return { summary: "No roles to review.", suggestions: [] };
  task.setPhase("analyzing", `Reviewing ${roles.length} roles…`);
  const r = await ctx.llm.structured({
    stage: "score", step: "list", system: SYSTEM, schema: SCHEMA,
    prompt: `Engagement tracking began ${o.trackingDays ?? "?"} days ago (older roles have no click history before that — don't read silence from before then as disinterest).\n` +
      `PROFILE: ${JSON.stringify({ target_titles: o.profile?.target_titles, locations: o.profile?.locations?.preferred, notes: o.profile?.notes })}\n` +
      `RECENT SEARCHES: ${JSON.stringify((o.searches || []).slice(0, 20))}\n\n` +
      `ROLES:\n${roles.map(x => JSON.stringify(x)).join("\n")}`,
    override: o.model, signal: task.signal
  });
  task.costUsd += r.costUsd;
  // Cancel only asks the step to stop; a provider already answering may still
  // finish. A review the user cancelled is not handed back as if it were wanted.
  task.signal?.throwIfAborted();
  // The model's word is not the last one. A role with an application in
  // flight is never offered for archiving, whatever came back — and an id the
  // model made up is dropped.
  const ids = new Set(roles.map(x => x.id));
  const PROTECTED = /^(Applied|Phone screen|Interview|Offer)$/;
  const status = new Map(roles.map(x => [x.id, x.status]));
  const suggestions = (r.data.suggestions || [])
    .filter(s => ids.has(s.id))
    .map(s => PROTECTED.test(status.get(s.id) || "") && s.action === "archive"
      ? { ...s, action: "keep", reason: "Application in progress." } : s);
  task.log(`${suggestions.filter(s => s.action === "archive").length} to archive, ${suggestions.filter(s => s.action === "keep").length} to keep.`);
  return { summary: r.data.summary, suggestions };
}
