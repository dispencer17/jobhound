// "Add a role from its link" — paste a URL in the app, the agent fills in the rest.
//
// The same steps the search runs on every posting it finds, for one URL the
// user pasted, with the same rules and the same words (search-prompts.mjs):
//   1. read  — the posting's own text (ATS JSON, schema.org JSON-LD, page text;
//              posting.mjs). When the page blocks scripted reads (some large
//              employers' own careers sites answer 403), the model
//              looks the posting up on the web instead.
//   2. facts — title, location, level, skills, a summary and the pay range
//              copied VERBATIM (never estimated). Stage "discover".
//   3. fit   — scored against the user's profile with the search's own rubric
//              (SCORE_SYSTEM). Stage "score".
// Salary display and the comp score are computed in code (comp.mjs), exactly
// as for roles the search finds. The app writes the result onto the role.
//
// Which model does each step is the user's choice in Settings (llm.mjs); nothing here names one.
import { fetchPosting, greenhouseRef } from "../domain/posting.mjs";
import { boardByName } from "../domain/boards.mjs";
import { salaryFields } from "../domain/comp.mjs";
import { utcDay } from "../domain/clock.mjs";
import { blockedUrlReason, refusal } from "../domain/net.mjs";
import {
  SCORE_SYSTEM, FACTS_RULES, FACTS_WEB_RULES, FACTS_SCHEMA, FIT_SCHEMA, buildFactsPrompt, buildScorePrompt
} from "../domain/search-prompts.mjs";
import { fillInputs } from "./inputs.mjs";

// Cancel only ASKS a model step to stop, and a provider that is already
// answering may still finish. Checked after each step, so a cancelled lookup
// ends as cancelled instead of handing the app a role to write.
const stopIfCancelled = task => task.signal?.throwIfAborted();

// Pay is copied VERBATIM or not at all. The model is told so; this is the same
// rule in code it cannot talk its way past, as the search applies it
// (search.mjs verbatimQuote): a figure that is not in the text the posting was
// read from is dropped — otherwise it would be written as "posted", with a
// comp score, on the model's word alone. Case, spacing and the style of a dash
// ("$120K–$145K" read back as "$120K - $145K") are not content; every other
// character must be the page's own.
const flat = s => String(s || "").toLowerCase().replace(/[‐-―−]/g, "-")
  .replace(/\s+/g, " ").replace(/ ?- ?/g, "-").trim();
function verbatimQuote(quote, page) {
  const q = flat(quote);
  if (!q) return "";
  return flat(`${page.company || ""} ${page.title || ""} ${page.location || ""} ${page.text || ""}`).includes(q) ? String(quote) : "";
}

export async function addRolePipeline(task, ctx) {
  await fillInputs(task, ctx);
  const o = task.options;
  const url = String(o.url || o.job?.link || "").trim();
  if (!/^https?:\/\//i.test(url)) throw new Error("That doesn't look like a link to a job posting.");
  // A link to this computer or the home network is no posting, whoever sent
  // it. The reader refuses to fetch one (domain/net.mjs), but then the step
  // below would look the address up on the web instead — sending it to a
  // model for nothing. So it stops here, before anything is fetched or asked.
  const refused = blockedUrlReason(url);
  if (refused) throw new Error(`${refusal(url, refused)} Paste the link to the job posting itself.`);

  task.setPhase("reading", "Reading the posting…");
  // When the role is already tracked its employer is known, and `board` lets a
  // Greenhouse req shown on the employer's own site (…?gh_jid=) be read
  // through its board, as tailoring does. A bare pasted link has no company,
  // and then this changes nothing.
  const board = boardByName(o.job?.company);
  const page = await fetchPosting(url, { fetch: ctx.fetch, signal: task.signal, board });
  let facts;
  if (page.ok) {
    task.log(`Read the posting (${page.source}).`);
    task.setPhase("extracting", "Pulling out the details…");
    const r = await ctx.llm.structured({
      stage: "discover", step: "reading", system: FACTS_RULES, schema: FACTS_SCHEMA,
      prompt: buildFactsPrompt({ url, page }),
      override: o.model, signal: task.signal
    });
    task.costUsd += r.costUsd;
    stopIfCancelled(task);
    facts = r.data;
  } else {
    // The page won't let a script read it — find the same posting on the web.
    task.log(`The page couldn't be read directly (${page.error || "blocked"}) — looking it up on the web.`);
    task.setPhase("searching", "This site blocks automated reading — looking the posting up on the web…");
    const r = await ctx.llm.structured({
      stage: "discover", step: "reading", system: FACTS_WEB_RULES, schema: FACTS_SCHEMA, webSearch: true,
      prompt: buildFactsPrompt({ url, page }),
      override: o.model, signal: task.signal
    });
    task.costUsd += r.costUsd;
    stopIfCancelled(task);
    facts = r.data;
  }
  if (!facts?.found || !facts.title) throw new Error("Couldn't find a job posting at that link. Check the link, or fill the role in by hand.");

  task.setPhase("scoring", "Scoring how well it fits you…");
  const p = o.profile || {};
  const f = await ctx.llm.structured({
    stage: "score", step: "scoring", system: SCORE_SYSTEM, schema: FIT_SCHEMA,
    // The excerpt is sent only when the page itself was read: a posting found
    // through a web search has no page text to quote.
    prompt: buildScorePrompt({ profile: p, extract: facts, posting: page.ok ? { text: page.text } : undefined }),
    override: o.model, signal: task.signal
  });
  task.costUsd += f.costUsd;
  stopIfCancelled(task);

  const rolefit = Math.max(1, Math.min(10, Math.round(Number(f.data.rolefit) || 0)));
  // A page that was read can be checked; a copy found by web search cannot,
  // and is only ever an estimate (below).
  let quote = facts.salaryQuote;
  if (page.ok && quote && !verbatimQuote(quote, page)) {
    task.log("The pay figure the model gave isn't in the posting's text, so no salary was recorded.");
    quote = "";
  }
  // Gate C: "posted" only when read off the employer's own page or ATS. A job
  // board's copy, or a posting found on the web because its page blocks
  // scripts, gives an estimate (comp.mjs salaryFields).
  const pay = salaryFields(quote, { url, read: page.ok, band: p.target_total_comp_usd });
  const comp = pay?.comp;
  // Closed when the text says so — or when the posting's own system answered
  // that the req no longer exists: the ATS's job API (Greenhouse, Workday)
  // said 404, or a page on Greenhouse itself answered "not found" (posting.mjs
  // `gone`). In that case the facts come from a copy found on the web, which
  // cannot know. An employer's own careers page answering 404 is NOT proof: a
  // mistyped link or a site that turns scripts away answers the same, and
  // "The posting says it's closed" must not be written on a guess.
  const sayGone = !!page.gone && (page.source !== "html" || !!greenhouseRef(url));
  const closed = !!facts.closed || sayGone;
  // The server's clock in whatever form it was given (a function, a Date, a
  // count of milliseconds), read by the domain's own rule: the UTC day.
  const day = utcDay(ctx.now);
  const job = {
    company: facts.company, role: facts.title, loc: facts.location || (facts.remote ? "Remote" : ""),
    link: url, level: facts.level || "", tech: (facts.tech || []).slice(0, 8), fit: facts.summary || "",
    flags: [...(closed && !(f.data.flags || []).some(x => /closed/i.test(x)) ? ["The posting says it's closed"] : []), ...(f.data.flags || [])].slice(0, 3),
    scores: { rolefit, ...(comp ? { comp } : {}) },
    why: {
      rolefit: { note: f.data.note || "", src: url },
      ...(pay?.whyComp ? { comp: pay.whyComp } : {})
    },
    ...(pay ? { salary: pay.salary, salaryQuote: pay.salaryQuote, salarySource: pay.salarySource } : {}),
    ...(/^\d{4}-\d{2}-\d{2}$/.test(facts.deadline || "") ? { deadline: facts.deadline } : {}),
    verifiedAt: page.ok ? day : "",
    sources: [{ name: "posting", url }]
  };
  task.log(`${job.role} at ${job.company} — fit ${rolefit}/10${pay ? `, ${pay.salary}` : ""}.`);
  return { job, closed, read: page.ok ? page.source : "web search" };
}
