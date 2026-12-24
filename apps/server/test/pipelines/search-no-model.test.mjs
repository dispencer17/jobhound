// The search with no AI model to ask: it stops before it starts, records no
// run and leaves agent.last_run alone, so a scheduled search can start the
// moment a provider is connected (scheduler.mjs).
//
// Until December 2026 such a search ran to the end instead: it read the
// boards, re-checked the tracked roles, failed every model call, then recorded
// a run and stamped last_run — and the next scheduled search was not due for
// another week even if a provider was connected a minute later. The last test
// here runs that case on the real runtime and model picker.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { AgentRuntime, ProviderRegistry } from "@job-hound/agent-runtime";
import { searchPipeline } from "../../src/pipelines/search.mjs";
import { createLlm } from "../../src/pipelines/llm.mjs";
import { SEARCH_STAGES } from "../../src/domain/search-prompts.mjs";
import { setup, ghBoard, ghLink } from "./search-helpers.mjs";

const BOARD = [{ id: 101, title: "Senior Process Engineer" }, { id: 102, title: "Process Engineer II" }];
const TRACKED = { id: "t1", company: "Acme", role: "Senior Process Engineer", link: ghLink("acme", 101), listing: "active" };
const LAST = "2026-12-01T09:00:00.000Z";
const NOT_READY = { ok: false, stage: "discover", reason: "No AI provider is ready yet (ALPHA: not signed in)." };

// The search's helpers with a usable() that answers `answer` and records what it was asked.
function withUsable(answer, opts = {}) {
  const h = setup({ routes: [ghBoard("acme", BOARD)], jobs: [TRACKED], ...opts });
  h.asked = [];
  h.llm.usable = async (stages, override) => {
    h.asked.push({ stages, override });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return h;
}

describe("a search with no AI model to ask", () => {
  test("stops before any work: no board read, no model call, no run recorded, last_run untouched", async t => {
    const h = withUsable(NOT_READY, { settings: { agent: { enabled: true, cadence: "weekly", last_run: LAST } } });
    t.after(() => h.close());
    const before = h.store.listJobs();

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.ok, false);
    assert.equal(result.skipped, true);
    assert.equal(result.noModel, true, "the scheduler reads this: the search never reached a model");
    assert.equal(result.stage, "discover");
    assert.match(result.message, /^No AI provider is ready yet \(ALPHA: not signed in\)\. The search needs an AI model to read and score postings, so it stopped before starting\./);
    assert.match(result.message, /Your scheduled search starts by itself as soon as a model can be reached/);
    assert.deepEqual(h.asked, [{ stages: SEARCH_STAGES, override: undefined }]);
    assert.equal(h.fetch.calls.length, 0, "not one board was read");
    assert.equal(h.llm.calls.length, 0);
    assert.deepEqual(h.runs(), [], "no run in Recent runs");
    assert.equal(h.store.getSetting("agent").last_run, LAST, "the calendar did not move");
    assert.deepEqual(h.store.listJobs(), before);
    assert.equal(h.task.phases.at(-1), "done");
    assert.ok(h.task.lines.includes(result.message), "the task says why, for Run now");
  });

  test("with the schedule switched off, it says to run the search again once a provider is set up", async t => {
    const h = withUsable(NOT_READY, { settings: { agent: { enabled: false, last_run: LAST } } });
    t.after(() => h.close());
    const result = await searchPipeline(h.task, h.ctx);
    assert.match(result.message, /Fix this under AI providers & models in ⚙ Agent, then run the search again\.$/);
  });

  test("a request made before the run is answered; one made during it stays", async t => {
    const h = withUsable(NOT_READY, { settings: { agent: { enabled: true, last_run: LAST, run_requested: "2026-12-08T09:00:00.000Z" } } });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.deepEqual(h.store.getSetting("agent"), { enabled: true, last_run: LAST, run_requested: null });

    const later = withUsable(NOT_READY, { settings: { agent: { enabled: true, last_run: LAST, run_requested: "2026-12-08T11:00:00.000Z" } } });
    t.after(() => later.close());
    await searchPipeline(later.task, later.ctx);
    assert.equal(later.store.getSetting("agent").run_requested, "2026-12-08T11:00:00.000Z");
  });

  test("the task's own model choice is what is checked", async t => {
    const h = withUsable({ ok: true, checked: true }, { options: { model: "alpha:alpha-2" } });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.deepEqual(h.asked, [{ stages: SEARCH_STAGES, override: "alpha:alpha-2" }]);
  });

  test("with a model to ask, the search runs and records its run as before", async t => {
    const h = withUsable({ ok: true, checked: true }, { settings: { agent: { enabled: true, last_run: LAST } } });
    t.after(() => h.close());
    const result = await searchPipeline(h.task, h.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.noModel, undefined);
    assert.equal(h.runs().length, 1);
    assert.notEqual(h.store.getSetting("agent").last_run, LAST);
  });

  test("a check that fails is not a reason to stop: the steps find out for themselves", async t => {
    const h = withUsable(new Error("catalog broke"));
    t.after(() => h.close());
    const result = await searchPipeline(h.task, h.ctx);
    assert.equal(result.ok, true);
    assert.equal(h.runs().length, 1);
  });

  test("no titles is still said first: there is nothing to search for, whatever the models", async t => {
    const h = withUsable(NOT_READY, { profile: { target_titles: [] } });
    t.after(() => h.close());
    const result = await searchPipeline(h.task, h.ctx);
    assert.match(result.message, /no target job titles/);
    assert.equal(result.noModel, undefined);
    assert.deepEqual(h.asked, []);
  });

  test("on the real runtime and model picker: a provider that is not signed in stops the search, and last_run stays", async t => {
    const h = setup({ routes: [ghBoard("acme", BOARD)], jobs: [TRACKED], settings: { agent: { enabled: true, cadence: "weekly", last_run: LAST } } });
    t.after(() => h.close());
    let modelCalls = 0;
    const driver = {
      id: "alpha", displayName: "Alpha", protocol: "mock", loginHint: "log in to alpha",
      inspect: () => ({ id: "alpha", displayName: "Alpha", protocol: "mock", installed: true, binaryPath: "/bin/alpha" }),
      create: () => ({
        listModels: async () => ({ authenticated: false, models: [] }),
        structured: async () => { modelCalls++; return { text: "{}" }; },
        runAgent: async () => { modelCalls++; return { text: "" }; }
      })
    };
    h.ctx.llm = createLlm({ runtime: new AgentRuntime({ registry: new ProviderRegistry({ drivers: [driver] }) }), store: h.store });

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.noModel, true);
    assert.match(result.message, /^No AI provider is ready yet \(Alpha: not signed in\)\./);
    assert.equal(modelCalls, 0);
    assert.equal(h.fetch.calls.length, 0);
    assert.deepEqual(h.runs(), []);
    assert.equal(h.store.getSetting("agent").last_run, LAST);
  });
});
