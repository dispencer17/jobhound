// Feedback-digest tests — run with: node --test apps/server/test/domain/feedback.test.mjs
//
// The app's "Needs your call" dialog writes tags + a note onto each decision in
// settings.decisions. feedbackDigest() turns that into the recent_calls block
// of the scoring prompt. These pin down what does and does not reach the model:
// bare accept/dismiss carries no reason and is dropped; comment-only entries
// (decision null) are kept; everything is capped and trimmed. No env needed.
//
// The three prompt cases read the prompt text buildScorePrompt() builds and
// the rubric in SCORE_SYSTEM.
import { feedbackDigest, buildScorePrompt, SCORE_SYSTEM } from "../../src/domain/search-prompts.mjs";
import { chk } from "./helpers.mjs";


const decisions = { items: [
  { id: "a", decision: "dismissed", company: "Acme", role: "Sales Eng", loc: "Richmond, VA", tags: ["wrong-domain"], note: "no sales roles" },
  { id: "b", decision: "accepted",  company: "Beta", role: "Process Eng" },                     // no reason → dropped
  { id: "c", decision: null,        company: "Gam",  role: "R&D", note: "more like this" },     // comment-only → kept
  { id: "d", decision: "accepted",  company: "Delt", role: "Line Tech", tags: ["domain-fits"], note: "" },
  null, "junk"
] };

const dig = feedbackDigest(decisions);
chk("entries without a reason are dropped", () => dig.map(d => d.company), ["Acme", "Gam", "Delt"]);
chk("decision maps to call words", () => dig.map(d => d.call), ["dismissed", "comment", "kept"]);
chk("tags + note carried", () => dig[0], { call: "dismissed", company: "Acme", role: "Sales Eng", loc: "Richmond, VA", tags: ["wrong-domain"], note: "no sales roles" });
chk("empty note omitted", () => "note" in dig[2], false);
chk("missing/garbage decisions → empty digest", () => feedbackDigest(null), []);

const many = { items: Array.from({ length: 30 }, (_, i) => ({ id: "x" + i, decision: "dismissed", company: "C" + i, role: "R", tags: ["pay-too-low"] })) };
chk("digest capped at 12", () => feedbackDigest(many).length, 12);
chk("newest first (items are stored newest-first)", () => feedbackDigest(many)[0].company, "C0");
chk("note trimmed to 300 chars", () => feedbackDigest({ items: [{ decision: "dismissed", company: "C", role: "R", note: "x".repeat(400) }] })[0].note.length, 300);

// Cleanup archives are about attention, not fit: kept out of the scoring
// prompt (they still block re-adding via dismissedKeys). Archives after the
// agent's own fit check ARE fit judgments and stay in.
const withCleanup = { items: [
  { id: "c1", decision: "dismissed", kind: "cleanup", company: "Z", role: "R", tags: ["archived-in-cleanup"], note: "Not opened once in 30 days." },
  { id: "c2", decision: "dismissed", kind: "agent", company: "Y", role: "R", tags: ["low-fit"], note: "not a fit — you passed after the agent's fit check" }
] };
chk("cleanup archives are left out of the digest", () => feedbackDigest(withCleanup).map(d => d.company), ["Y"]);

// The prompt only mentions recent_calls when there is something to say — a
// user with no feedback yet gets exactly the pre-feedback prompt shape.
const posting = { company: "Acme", title: "T", url: "https://x", content: "" };
const profile = { target_titles: ["Process Engineer"] };
const withFb = JSON.parse(buildScorePrompt({ profile, feedback: dig, extract: { title: "T" }, posting }).split("\n\nPOSTING:")[0].replace("CANDIDATE PROFILE:\n", ""));
const without = JSON.parse(buildScorePrompt({ profile, feedback: [], extract: { title: "T" }, posting }).split("\n\nPOSTING:")[0].replace("CANDIDATE PROFILE:\n", ""));
chk("recent_calls present in prompt when feedback exists", () => Array.isArray(withFb.recent_calls) && withFb.recent_calls.length, 3);
chk("recent_calls absent when there is no feedback", () => "recent_calls" in without, false);
chk("system rubric explains recent_calls (cache-stable text)", () => SCORE_SYSTEM.includes("recent_calls"), true);

