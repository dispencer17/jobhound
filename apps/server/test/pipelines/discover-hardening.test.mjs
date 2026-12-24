// Discovery, harder cases: the links the web search hands back are text a web
// page could have planted. Nothing here may reach this computer or the home
// network on their say-so, and nothing nameless may be remembered.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { discover, searchWeb, isWebUrl } from "../../src/pipelines/discover.mjs";
import { setup, reply } from "./search-helpers.mjs";

const PROFILE = { target_titles: ["Process Engineer"], core_skills: ["pasteurization"], locations: { preferred: ["Richmond"] } };
const posting = url => ({ company: "Co", title: "Process Engineer", location: "Richmond, VA", url, why: "w", snippet: "s" });

function pass(t, answer, routes = []) {
  const h = setup({ profile: PROFILE, routes, script: { web: answer } });
  t.after(() => h.close());
  const args = { ctx: h.ctx, task: h.task, profile: PROFILE, jobs: [], engagement: {}, covered: [], known: [], boards: [], sleep: async () => {} };
  return { h, args };
}

describe("links that point at this computer or the home network", () => {
  const inside = [
    "http://127.0.0.1:8787/api/settings",
    "http://localhost:8787/api/jobs",
    "http://app.localhost/x",
    "http://[::1]:8787/api/jobs",
    "http://2130706433/api/jobs",            // 127.0.0.1 written as one number
    "http://0x7f.1/api/jobs",                // …and in hex
    "http://192.168.1.1/admin",
    "http://10.0.0.5/jobs/1",
    "http://100.101.102.103:8787/api/jobs",  // a Tailscale address
    "http://169.254.169.254/latest/meta-data",
    "http://printer.local/jobs",
    "http://intranet/jobs/1"
  ];

  test("isWebUrl refuses each of them and accepts ordinary public pages", () => {
    for (const u of inside) assert.equal(isWebUrl(u), false, u);
    for (const u of ["https://www.tesla.com/careers/search/job/1", "https://job-boards.greenhouse.io/acme/jobs/55", "http://example.com/jobs/1", "https://a.test/1"]) {
      assert.equal(isWebUrl(u), true, u);
    }
    for (const u of ["javascript:alert(1)", "ftp://example.com/x", "mailto:jobs@example.com", "", null, "not a url"]) assert.equal(isWebUrl(u), false, String(u));
  });

  // The server's one rule for "may this be fetched" (domain/net.mjs) knows
  // more local names than this file's first list did: a tailnet name reaches
  // a machine on the user's own network as surely as 100.64.x.x does.
  test("isWebUrl follows the shared address rule: tailnet and other local-network names are refused too", () => {
    for (const u of ["http://my-pc.tail1234.ts.net:8787/api/jobs", "http://files.corp/jobs", "http://nas.home/x", "http://wiki.intranet/x", "http://box.localdomain/x", "http://db.private/x"]) {
      assert.equal(isWebUrl(u), false, u);
    }
  });

  test("the search drops them, and discovery never fetches them", async t => {
    const { h, args } = pass(t, { postings: [...inside.map(posting), posting("https://example.com/jobs/1")], boards: [] },
      [url => (url === "https://example.com/jobs/1" ? reply(200, `<html><body><main>${"Shelf life. ".repeat(60)}</main></body></html>`, { type: "text/html" }) : undefined)]);

    const res = await searchWeb(args);
    assert.deepEqual(res.postings.map(p => p.url), ["https://example.com/jobs/1"]);

    const d = await discover(args);
    assert.deepEqual(d.postings.map(p => p.url), ["https://example.com/jobs/1"]);
    for (const c of h.fetch.calls) assert.ok(!inside.some(u => c.url.startsWith(u.split("/").slice(0, 3).join("/"))), c.url);
  });
});

describe("nameless finds", () => {
  test("a posting or a board with no employer name is not kept", async t => {
    const lever = url => (url === "https://api.lever.co/v0/postings/noname?mode=json"
      ? reply(200, [{ text: "Process Engineer", hostedUrl: "https://jobs.lever.co/noname/1", categories: { location: "Richmond, VA" }, descriptionPlain: "x" }])
      : undefined);
    const { h, args } = pass(t, {
      postings: [{ ...posting("https://example.com/jobs/2"), company: "   " }],
      boards: [{ company: "", url: "https://jobs.lever.co/noname" }]
    }, [lever]);

    const d = await discover(args);

    assert.deepEqual(d.postings, []);
    assert.equal(d.newBoards, 0);
    assert.equal(h.store.getSetting("discovered_boards"), null);
  });
});
