// What Job Hound tells the sites it reads about itself: its name and version,
// nothing about who runs it or who wrote it. Every copy sends the same text,
// so a contact or a tool's old name there would speak for every user.
// Run: node --test apps/server/test/domain/user-agent.test.mjs
// Nothing here reaches the network: fetch is a recorder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { readBoard } from "../../src/domain/boards.mjs";
import { fetchPosting } from "../../src/domain/posting.mjs";
import { USER_AGENT } from "../../src/domain/net.mjs";
import { reply } from "./helpers.mjs";

const VERSION = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

/** A fetch that answers with `answer(url)` and keeps the User-Agent of each request. */
function recorder(answer) {
  const seen = [];
  const f = async (url, init = {}) => {
    seen.push(new Headers(init.headers || {}).get("user-agent"));
    return answer(String(url));
  };
  f.seen = seen;
  return f;
}

test("the User-Agent is Job Hound's name and the server's version, and nothing else", () => {
  assert.equal(USER_AGENT, `JobHound/${VERSION}`);
  assert.match(VERSION, /^\d+\.\d+\.\d+/);
});

test("a board is read under that User-Agent", async () => {
  const f = recorder(() => reply(200, { jobs: [] }));
  await readBoard({ type: "greenhouse", token: "widgetco", name: "WidgetCo" }, { fetch: f, sleep: async () => {} });
  assert.ok(f.seen.length > 0, "the board was asked");
  for (const ua of f.seen) assert.equal(ua, USER_AGENT);
});

test("a posting's page is read under that User-Agent", async () => {
  const url = "https://careers.widgetco.example/roles/42";
  const html = `<html><body><main><h1>Process Technician</h1><p>${"Run the line and keep it clean. ".repeat(20)}</p></main></body></html>`;
  const f = recorder(u => reply(200, html, { url: u, type: "text/html" }));
  const r = await fetchPosting(url, { fetch: f });
  assert.equal(r.ok, true, r.error);
  assert.ok(f.seen.length > 0, "the page was asked");
  for (const ua of f.seen) assert.equal(ua, USER_AGENT);
});
