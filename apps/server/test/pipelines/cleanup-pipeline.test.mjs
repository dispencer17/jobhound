// pipelines/cleanup.mjs — the keep-or-archive review. The model's suggestions
// are a script here; what is under test is everything around them, above all
// that a role with an application in flight is never offered for archiving.
//
// Run: node --test "apps/server/test/pipelines/cleanup-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { cleanupPipeline } from "../../src/pipelines/cleanup.mjs";
import { setup, fakeLlm, finished } from "./llm-fakes.mjs";

let env;
afterEach(() => { env?.close(); env = null; });

const role = (id, status, extra = {}) => ({ id, company: `Co ${id}`, role: "Process Engineer", status, match: 40, rolefit: 4, opens: 0, daysSeen: 12, heuristic: "archive", ...extra });
const say = (id, action, reason = "not opened in 41 days, match 40", confidence = 0.8) => ({ id, action, reason, confidence });

async function review({ roles, answer, options = {}, profile } = {}) {
  const llm = fakeLlm({ score: [answer] });
  env = setup({ llm });
  if (profile) env.store.setSetting("profile", profile);
  const task = await finished(env.run("cleanup", cleanupPipeline, { options: { roles, ...options } }));
  return { task, llm };
}

describe("applications in flight are protected", () => {
  test("Applied, Phone screen, Interview and Offer are kept, whatever the model said", async () => {
    const roles = [
      role("a", "Applied"), role("b", "Phone screen"), role("c", "Interview"), role("d", "Offer"),
      role("e", "Interested"), role("f", "Not started")
    ];
    const { task } = await review({ roles, answer: { summary: "Mostly stale.", suggestions: roles.map(r => say(r.id, "archive")) } });
    assert.equal(task.state, "done", task.error);
    const by = Object.fromEntries(task.result.suggestions.map(s => [s.id, s]));
    for (const id of ["a", "b", "c", "d"]) {
      assert.equal(by[id].action, "keep", id);
      assert.equal(by[id].reason, "Application in progress.", id);
      assert.equal(by[id].confidence, 0.8, id);
    }
    assert.equal(by.e.action, "archive");
    assert.equal(by.e.reason, "not opened in 41 days, match 40");
    assert.equal(by.f.action, "archive");
    assert.equal(task.result.summary, "Mostly stale.");
    assert.ok(task.progress.some(x => x.line === "2 to archive, 4 to keep."), task.progress.map(x => x.line).join("\n"));
  });

  test("a protected role the model already wanted to keep, or was unsure about, is passed through untouched", async () => {
    const roles = [role("a", "Applied"), role("b", "Interview")];
    const answer = { summary: "s", suggestions: [say("a", "keep", "application in flight, deadline Friday", 0.9), say("b", "unsure", "signals conflict", 0.4)] };
    const { task } = await review({ roles, answer });
    assert.deepEqual(task.result.suggestions, answer.suggestions);
  });

  test("the status must match exactly — a look-alike is not protected by accident, nor a real one missed", async () => {
    const roles = [role("a", "Applied"), role("b", "applied"), role("c", "Applied (rejected)"), role("d", "Offer declined"), role("e", undefined), role("f", null)];
    const { task } = await review({ roles, answer: { summary: "s", suggestions: roles.map(r => say(r.id, "archive")) } });
    assert.deepEqual(task.result.suggestions.map(s => s.action), ["keep", "archive", "archive", "archive", "archive", "archive"]);
  });
});

describe("the model's answer is checked against what was sent", () => {
  test("a suggestion for a role that was never sent is dropped", async () => {
    const roles = [role("a", "Interested"), role("b", "Interested")];
    const { task } = await review({ roles, answer: { summary: "s", suggestions: [say("a", "archive"), say("zz", "archive"), say("b", "keep"), say("", "archive")] } });
    assert.deepEqual(task.result.suggestions.map(s => s.id), ["a", "b"]);
  });

  test("an answer with no suggestions is an empty list, not an error", async () => {
    const { task } = await review({ roles: [role("a", "Interested")], answer: { summary: "Nothing to do." } });
    assert.equal(task.state, "done", task.error);
    assert.deepEqual(task.result, { summary: "Nothing to do.", suggestions: [] });
  });
});

describe("what is asked", () => {
  test("one step, stage score, no web search, the task's signal and model choice", async () => {
    const model = "prov-b:model-b";
    const { task, llm } = await review({ roles: [role("a", "Interested")], answer: { summary: "s", suggestions: [] }, options: { model } });
    assert.equal(llm.calls.length, 1);
    const [call] = llm.calls;
    assert.equal(call.stage, "score");
    assert.equal(call.override, model);
    assert.equal(call.signal, task.signal);
    assert.notEqual(call.webSearch, true);
    assert.match(call.system, /Never suggest archiving a role whose status is Applied, Phone screen, Interview or Offer\./);
    assert.match(call.system, /Cover every role id you were given\./);
    assert.deepEqual(call.schema.properties.suggestions.items.properties.action.enum, ["archive", "keep", "unsure"]);
    assert.equal(task.costUsd, 0.25);
  });

  test("the prompt carries the tracking window, the profile, the searches and one line per role", async () => {
    const roles = [role("a", "Interested", { notes: "ask Sam" }), role("b", "Applied")];
    const { llm } = await review({
      roles, answer: { summary: "s", suggestions: [] },
      options: {
        trackingDays: 30, searches: ["bottling", "richmond"],
        profile: { target_titles: ["Process Engineer"], locations: { preferred: ["Richmond"], avoid: ["Milwaukee"] }, notes: "HACCP", core_skills: ["x"] }
      }
    });
    assert.equal(llm.calls[0].prompt,
      "Engagement tracking began 30 days ago (older roles have no click history before that — don't read silence from before then as disinterest).\n" +
      'PROFILE: {"target_titles":["Process Engineer"],"locations":["Richmond"],"notes":"HACCP"}\n' +
      'RECENT SEARCHES: ["bottling","richmond"]\n\n' +
      `ROLES:\n${JSON.stringify(roles[0])}\n${JSON.stringify(roles[1])}`);
  });

  test("the profile comes from this computer when the caller sends none", async () => {
    const { llm } = await review({
      roles: [role("a", "Interested")], answer: { summary: "s", suggestions: [] },
      profile: { target_titles: ["Packaging Engineer"], locations: { preferred: ["Tulsa"] }, notes: "stored" }
    });
    assert.match(llm.calls[0].prompt, /PROFILE: \{"target_titles":\["Packaging Engineer"\],"locations":\["Tulsa"\],"notes":"stored"\}/);
    assert.match(llm.calls[0].prompt, /Engagement tracking began \? days ago/);
    assert.match(llm.calls[0].prompt, /RECENT SEARCHES: \[\]/);
  });

  test("at most 150 roles and 20 searches are sent, and only those 150 can come back", async () => {
    const roles = Array.from({ length: 170 }, (_, i) => role(`r${i}`, "Interested"));
    const searches = Array.from({ length: 30 }, (_, i) => `s${i}`);
    const { task, llm } = await review({
      roles, options: { searches },
      answer: { summary: "s", suggestions: [say("r0", "archive"), say("r149", "archive"), say("r150", "archive"), say("r169", "keep")] }
    });
    const lines = llm.calls[0].prompt.split("ROLES:\n")[1].split("\n");
    assert.equal(lines.length, 150);
    assert.match(llm.calls[0].prompt, /"s19"\]/);
    assert.doesNotMatch(llm.calls[0].prompt, /"s20"/);
    assert.deepEqual(task.result.suggestions.map(s => s.id), ["r0", "r149"]);
    assert.ok(task.progress.some(x => x.line === "Reviewing 150 roles…"));
  });
});

// With a setup of the user's own, a role can be
// tracked before its match is worked out (no factor scored yet, or every
// weight at 0). Its match is sent as null, never as 0, which would read as the
// worst fit there is.
describe("a role not scored yet", () => {
  test("is sent with match null, reviewed like any other, and the model is told what null means", async () => {
    const roles = [role("a", "Interested", { match: null }), role("b", "Interested")];
    const answer = { summary: "s", suggestions: [say("a", "keep", "not scored yet, opened twice this week"), say("b", "archive")] };
    const { task, llm } = await review({ roles, answer });
    assert.equal(task.state, "done", task.error);
    assert.match(llm.calls[0].prompt, /\{"id":"a",[^\n]*"match":null/);
    assert.match(llm.calls[0].system, /match is null for a role that has not been scored yet/);
    assert.deepEqual(task.result.suggestions, answer.suggestions);
  });
});

describe("nothing to review", () => {
  test("no roles → a finished task that never asked the model", async () => {
    for (const roles of [[], undefined, null, "all", { a: 1 }]) {
      const { task, llm } = await review({ roles, answer: { summary: "unused", suggestions: [] } });
      assert.equal(task.state, "done", task.error);
      assert.deepEqual(task.result, { summary: "No roles to review.", suggestions: [] });
      assert.equal(llm.calls.length, 0);
      env.close();
      env = null;
    }
  });

  test("a model error fails the task with the model layer's own sentence", async () => {
    const { task } = await review({ roles: [role("a", "Interested")], answer: new Error("No AI provider is ready. Sign in to one in Settings.") });
    assert.equal(task.state, "failed");
    assert.equal(task.error, "No AI provider is ready. Sign in to one in Settings.");
  });

  test("cancelled while the model is working → cancelled, even if its answer still arrives", async () => {
    let release;
    const answer = { summary: "s", suggestions: [say("a", "archive")] };
    const llm = fakeLlm({ score: [() => new Promise(resolve => { release = () => resolve(answer); })] });
    env = setup({ llm });
    const task = env.run("cleanup", cleanupPipeline, { options: { roles: [role("a", "Interested")] } });
    while (!release) await new Promise(resolve => setImmediate(resolve));
    task.cancel();
    release();
    await finished(task);
    assert.equal(task.state, "cancelled");
    assert.equal(task.result, null);
  });

  test("the roles and the profile are not echoed back in the task's JSON", async () => {
    const { task } = await review({ roles: [role("secret-role", "Interested")], answer: { summary: "s", suggestions: [] }, options: { profile: { notes: "private note" } } });
    const json = JSON.stringify(task.toJSON());
    assert.doesNotMatch(json, /private note/);
    assert.equal("roles" in task.toJSON().options, false);
  });
});
