// Adding a role from its link: the details the link gives away for free
// (title, location, sometimes the company) come from Job Hound on the
// computer, never from the job board straight from the browser. A request the
// page made itself would carry the browser's own User-Agent and, on a paired
// phone, the phone's own network address; Job Hound's server calls itself
// JobHound/<version> and nothing more.
// Run: node --test apps/web-test/agent-peek.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

// Only these stubs exist: no window, no location. fetch records what the page
// asked for and answers as Job Hound would.
const store = new Map();
globalThis.localStorage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k)
};
globalThis.document = { getElementById: () => null, addEventListener: () => {}, hidden: false, querySelectorAll: () => [] };

const asked = [];
let answer = () => ({ ok: true, role: "Quality Engineer", loc: "Tulsa, OK", company: "Acme Foods" });
globalThis.fetch = async (url, init = {}) => {
  asked.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
  const body = answer();
  if (body instanceof Error) throw body;
  return new Response(JSON.stringify(body), { status: body.status || 200, headers: { "Content-Type": "application/json" } });
};

const { peek } = await import("../web/js/addrole.js");

const LINKS = [
  "https://job-boards.greenhouse.io/acme/jobs/4000012345",
  "https://boards.greenhouse.io/acme/jobs/4000012345?gh_jid=4000012345",
  "https://jobs.lever.co/globex/3f0a1b2c-1111-2222-3333-444455556666",
  "https://jobs.ashbyhq.com/initech/aaaaaaaa-1111-2222-3333-444455556666",
  "https://careers.vandelay.example/jobs/77"
];

test("every link is looked up through Job Hound: the page asks no other host", async () => {
  for (const link of LINKS) {
    asked.length = 0;
    await peek(link);
    assert.ok(asked.length <= 1, `${link}: one request at most`);
    for (const { url } of asked) {
      assert.ok(url.startsWith("/api/"), `${link}: the page asked ${url}`);
      assert.doesNotMatch(url, /^[a-z][a-z0-9+.-]*:|^\/\//i, `${link}: an absolute address`);
    }
  }
});

test("the lookup sends the link and hands back what Job Hound found", async () => {
  asked.length = 0;
  const got = await peek(LINKS[0]);
  assert.deepEqual(got, { role: "Quality Engineer", loc: "Tulsa, OK", company: "Acme Foods" });
  assert.deepEqual(asked.map(a => [a.method, a.url, a.body]), [["POST", "/api/postings/peek", { url: LINKS[0] }]]);
});

test("a link that is no web address is not sent anywhere", async () => {
  asked.length = 0;
  assert.deepEqual(await peek("not a link"), {});
  assert.deepEqual(await peek("ftp://jobs.example/1"), {});
  assert.equal(asked.length, 0);
});

test("best effort: an error, a refusal or an odd answer gives nothing, never a throw", async () => {
  try {
    for (const a of [() => new TypeError("offline"), () => ({ ok: false, status: 404, error: "There is nothing at that address." }),
      () => ({ ok: true, role: 7, loc: null, company: { x: 1 } }), () => ({ ok: true })]) {
      answer = a;
      assert.deepEqual(await peek(LINKS[2]), {}, String(a));
    }
    answer = () => ({ ok: true, role: "  Process Engineer ", loc: "", company: "" });
    assert.deepEqual(await peek(LINKS[2]), { role: "Process Engineer" }, "only what was found, trimmed");
  } finally {
    answer = () => ({ ok: true, role: "Quality Engineer", loc: "Tulsa, OK", company: "Acme Foods" });
  }
});
