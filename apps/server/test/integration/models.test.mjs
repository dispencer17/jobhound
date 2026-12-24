// Which model a task's call asks for, set the way the app sets it: PUT
// /api/models, then a task started over HTTP. The model picker (llm.mjs), the
// route that checks a choice against the catalog, and the store are real;
// the runtime records the selection each call was made with.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { boot, fakeRuntime, stubFetch, page, postingPage } from "./helpers.mjs";
import { FACTS_SCHEMA, FIT_SCHEMA } from "../../src/domain/search-prompts.mjs";

const pick = s => ({ provider: s.provider || "", model: s.model || "", effort: s.effort || "" });
const LINK = "https://careers.betafoods.example/jobs/77";

describe("models", () => {
  test("the saved choice changes what the next call asks for; a stage's own choice beats it; a task's own model beats both", async () => {
    const runtime = fakeRuntime({
      answer: call => {
        if (call.schema === FACTS_SCHEMA) return { found: true, closed: false, company: "Beta Foods", title: "Process Engineer", location: "Richmond, VA", remote: false, salaryQuote: "", level: "Mid", tech: [], summary: "Plant work.", deadline: "" };
        if (call.schema === FIT_SCHEMA) return { rolefit: 7, note: "Overlap.", flags: [] };
        return { summary: "Nothing to do.", suggestions: [] };
      }
    });
    const h = await boot({ runtime, fetch: stubFetch(page(LINK, postingPage())) });
    const cleanup = async extra => {
      const before = runtime.calls.length;
      const done = await h.finished(await h.startTask({ kind: "cleanup", roles: [{ id: "r1", status: "Saved" }], ...extra }));
      assert.equal(done.state, "done", done.error);
      const made = runtime.calls.slice(before);
      assert.equal(made.length, 1);
      return pick(made[0].selection);
    };
    try {
      // Nothing chosen yet: the runtime picks (an empty selection).
      assert.deepEqual(await cleanup(), { provider: "", model: "", effort: "" });

      const put = await h.put("/api/models", { primary: { provider: "alpha", model: "alpha-large", effort: "high" } });
      assert.equal(put.status, 200, put.text);
      assert.deepEqual(await cleanup(), { provider: "alpha", model: "alpha-large", effort: "high" });

      // Cleanup is ranking work: it runs on the "score" stage.
      assert.equal((await h.put("/api/models", { stages: { score: { provider: "beta", model: "beta-one", effort: "" } } })).status, 200);
      assert.deepEqual(await cleanup(), { provider: "beta", model: "beta-one", effort: "" });
      const saved = (await h.get("/api/models")).json.models;
      assert.deepEqual(pick(saved.primary), { provider: "alpha", model: "alpha-large", effort: "high" });
      assert.deepEqual(pick(saved.stages.score), { provider: "beta", model: "beta-one", effort: "" });

      // One task, one run: a model named on the task wins over the settings.
      assert.deepEqual(await cleanup({ model: "alpha:alpha-small" }), { provider: "alpha", model: "alpha-small", effort: "" });

      // A role added from its link uses both stages: reading (primary) and scoring (the score stage).
      const before = runtime.calls.length;
      const added = await h.finished(await h.startTask({ kind: "addrole", url: LINK }));
      assert.equal(added.state, "done", added.error);
      const [facts, fit] = runtime.calls.slice(before);
      assert.deepEqual(pick(facts.selection), { provider: "alpha", model: "alpha-large", effort: "high" });
      assert.deepEqual(pick(fit.selection), { provider: "beta", model: "beta-one", effort: "" });
    } finally { await h.cleanup(); }
  });

  test("a choice the catalog does not offer is refused with a sentence, and the saved choice is kept", async () => {
    const runtime = fakeRuntime({ answer: () => ({ summary: "", suggestions: [] }) });
    const h = await boot({ runtime });
    try {
      assert.equal((await h.put("/api/models", { primary: { provider: "alpha", model: "alpha-large", effort: "low" } })).status, 200);
      for (const bad of [
        { primary: { provider: "alpha", model: "alpha-huge", effort: "" } },
        { primary: { provider: "gamma", model: "g-1", effort: "" } },
        { primary: { provider: "alpha", model: "alpha-small", effort: "high" } },
        { stages: { nonsense: null } }
      ]) {
        const r = await h.put("/api/models", bad);
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.match(r.json.error, /\.$/);
      }
      // A provider switched off cannot be chosen.
      assert.equal((await h.request("PUT", "/api/providers/beta", { json: { enabled: false } })).status, 200);
      assert.equal((await h.put("/api/models", { primary: { provider: "beta", model: "beta-one", effort: "" } })).status, 400);

      const done = await h.finished(await h.startTask({ kind: "cleanup", roles: [{ id: "r1", status: "Saved" }] }));
      assert.deepEqual(pick(runtime.calls.at(-1).selection), { provider: "alpha", model: "alpha-large", effort: "low" });
      assert.equal(done.state, "done");
    } finally { await h.cleanup(); }
  });
});
