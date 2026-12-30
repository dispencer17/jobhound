// The update history (js/releases.js).
// Run: node --test "apps/web-test/releases.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { RELEASES, historyHTML } from "../web/js/releases.js";
import { olderThan } from "../web/js/appupdate.js";
import { PRODUCT_VERSION } from "../web/js/version.js";

test("the newest entry is this version: a release needs its notes", () => {
  assert.equal(RELEASES[0].version, PRODUCT_VERSION, "add an entry at the top of apps/web/js/releases.js");
});

test("entries run from newest to oldest, each with a date, a title and notes", () => {
  RELEASES.forEach((r, i) => {
    assert.match(r.version, /^\d+\.\d+\.\d+$/);
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(!Number.isNaN(Date.parse(r.date)), r.date);
    assert.ok(r.title.trim() && r.notes.length && r.notes.every(n => n.trim()), r.version);
    if (i) {
      assert.ok(olderThan(r.version, RELEASES[i - 1].version), `${r.version} is out of order`);
      assert.ok(r.date <= RELEASES[i - 1].date, `${r.version} is dated after a newer release`);
    }
  });
});

test("every release is listed, and only the version in use is marked", () => {
  const html = historyHTML("0.3.0");
  for (const r of RELEASES) assert.ok(html.includes(`${r.version}, `), r.version);
  assert.equal(html.split("Your version").length, 2);
  assert.ok(html.indexOf("Your version") > html.indexOf("0.3.0, ") && html.indexOf("Your version") < html.indexOf("0.2.0, "));
  assert.ok(!historyHTML(undefined).includes("Your version"), "an unknown version marks nothing");
});
