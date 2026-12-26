// "Job Hound was updated" on a page that was left open (js/update.js): the
// page asks Job Hound which build of the app it serves now, each time its
// live feed opens, and offers the Refresh notice when that is not its own.
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { watchForUpdate } = await import("../web/js/update.js");
const { APP_BUILD } = await import("../web/js/version.js");
const { emit } = await import("../web/js/util.js");

const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const later = String(Number(APP_BUILD) + 1);

/** A page of this build. `answer`: what the health question gets now (or an Error). */
function openPage(answer, opts = {}) {
  const p = { answer, asked: 0, notices: 0 };
  p.stop = watchForUpdate({
    show: () => { p.notices++; },
    ask: async () => { p.asked++; if (p.answer instanceof Error) throw p.answer; return p.answer; },
    ...opts
  });
  // The feed opened: the first time as the page loads, then after each break.
  p.feed = async () => { emit("feed-open"); await settle(); };
  return p;
}
const health = webBuild => ({ ok: true, version: "0.1.0", webBuild });

test("no notice on the first load, nor while the same build is served", async () => {
  const p = openPage(health(APP_BUILD));
  assert.equal(p.asked, 0, "nothing is asked before the feed is open");
  await p.feed();
  await p.feed();
  assert.equal(p.asked, 2);
  assert.equal(p.notices, 0);
  p.stop();
});

test("after an update the notice shows once for each new build, though the product version is the same", async () => {
  const p = openPage(health(APP_BUILD));
  await p.feed();
  p.answer = health(later);
  await p.feed();
  assert.equal(p.notices, 1);
  await p.feed();
  await p.feed();
  assert.equal(p.notices, 1, "not again for the same build");
  p.answer = health(String(Number(later) + 1));
  await p.feed();
  assert.equal(p.notices, 2);
  p.stop();
  await p.feed();
  assert.equal(p.asked, 5, "stopped: nothing more is asked");
});

test("a page opened from an old copy is told at once", async () => {
  const p = openPage(health(later));
  await p.feed();
  assert.equal(p.notices, 1);
  p.stop();
});

test("no notice when the question fails or its answer names no build", async () => {
  const p = openPage(new Error("Can't reach Job Hound."));
  await p.feed();
  for (const odd of [null, undefined, "x", {}, { ok: true, needsPairing: true }, { ok: true, locked: true }, health(""), health(null), health(31), health("abc"), health("9".repeat(40))]) {
    p.answer = odd;
    await p.feed();
  }
  assert.equal(p.notices, 0);
  p.answer = health(later);
  await p.feed();
  assert.equal(p.notices, 1, "and the next good answer still counts");
  p.stop();
});

test("it asks GET /api/health, with no time limit of its own that would call a slow start unreachable", async () => {
  const asked = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => { asked.push([url, init.method, "signal" in init]); return { ok: true, status: 200, json: async () => health(later) }; };
  let notices = 0;
  const stop = watchForUpdate({ show: () => { notices++; } });
  try { emit("feed-open"); await settle(); } finally { globalThis.fetch = saved; stop(); }
  assert.deepEqual(asked, [["/api/health", "GET", false]]);
  assert.equal(notices, 1);
});

test("app.js shows today's notice for it, on every page (not only where there is a service worker), and only the button reloads", () => {
  const app = readFileSync(new URL("../web/js/app.js", import.meta.url), "utf8").split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n");
  const [before, inside] = app.split("if (window.isSecureContext");
  assert.ok(inside, "the service worker part");
  assert.match(before, /watchForUpdate\(\{ show: showUpdated \}\)/);
  assert.match(before, /getElementById\("updatebtn"\)\.addEventListener\("click", reload\)/);
  const show = /const showUpdated = \(\) => \{([\s\S]*?)\n\};/.exec(before);
  assert.ok(show);
  assert.match(show[1], /updatemsg/);
  assert.match(show[1], /updatetoast/);
  assert.doesNotMatch(show[1], /reload/);
});
