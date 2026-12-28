// A new release offered in the page (js/appupdate.js): what the desktop
// program says, the card and the link it makes, and where the buttons go.
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

const kept = new Map();
globalThis.sessionStorage = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };

const { initAppUpdate, updateCardHTML } = await import("../web/js/appupdate.js");
const NOTES = "https://github.com/someone/some-app/releases/tag/v0.4.0";

function open() {
  const el = () => ({ hidden: true, textContent: "", innerHTML: "", on: {}, buttons: [{}, {}],
    addEventListener(k, f) { this.on[k] = f; }, focus() {}, querySelectorAll() { return this.buttons; } });
  const els = { appupdate: el(), appupdatelink: el(), appupdatesaid: el() };
  globalThis.document = { getElementById: id => els[id] ?? null };
  const went = [];
  initAppUpdate({ go: p => went.push(p) });
  const press = what => els.appupdate.on.click({ target: { closest: () => ({ dataset: { update: what } }) } });
  return { card: els.appupdate, link: els.appupdatelink, said: els.appupdatesaid, went, press, tell: m => globalThis.__JH_UPDATES__(m) };
}

test("nothing shows until the desktop program speaks, and nonsense is not taken", () => {
  const p = open();
  assert.ok(p.card.hidden && p.link.hidden);
  assert.equal(p.tell(null), false);
  assert.ok(p.card.hidden && p.link.hidden);
});

test("without an update there is only the link, which asks the program to check", () => {
  const p = open();
  assert.equal(p.tell({ ready: "", notes: "", said: "", asked: false }), true);
  assert.ok(p.card.hidden && !p.link.hidden);
  assert.equal(p.link.textContent, "Check for updates");
  p.link.on.click();
  assert.deepEqual(p.went, ["/desktop/update-check"]);
  p.tell({ ready: "", said: "You have the newest version of Job Hound (0.4.0).", asked: true });
  assert.equal(p.said.textContent, "You have the newest version of Job Hound (0.4.0).");
});

test("an update that waits pops up; Later holds for this window until the user asks or a newer one comes", () => {
  kept.clear();
  const p = open();
  p.tell({ ready: "0.4.0", notes: NOTES, said: "", asked: false });
  assert.ok(!p.card.hidden);
  for (const words of ["Job Hound 0.4.0 is ready", "Restart now", "Later", NOTES]) assert.ok(p.card.innerHTML.includes(words), words);
  p.press("later");
  assert.ok(p.card.hidden);
  assert.equal(p.link.textContent, "Restart to update to 0.4.0");
  const again = open();   // the page loads again
  again.tell({ ready: "0.4.0", asked: false });
  assert.ok(again.card.hidden, "not again after Later");
  again.tell({ ready: "0.4.0", asked: true });
  assert.ok(!again.card.hidden, "the user asked");
  again.press("later");
  again.tell({ ready: "0.5.0", asked: false });
  assert.ok(!again.card.hidden, "a newer version");
});

test("Restart now goes to the program once; its buttons work again when it did not happen", () => {
  kept.clear();
  const p = open();
  p.tell({ ready: "0.4.0" });
  p.press("restart");
  assert.deepEqual(p.went, ["/desktop/update-restart"]);
  assert.ok(p.card.buttons.every(b => b.disabled));
  p.card.innerHTML = "";
  p.tell({ ready: "0.4.0", said: "Couldn't update Job Hound: no." });
  assert.ok(p.card.innerHTML.includes("Restart now"), "the card is made anew");
  assert.equal(p.said.textContent, "Couldn't update Job Hound: no.");
});

test("a page-loaded word after a caught address leaves the answer and a restart under way alone", () => {
  kept.clear();
  const p = open();
  p.tell({ ready: "", said: null });
  p.link.on.click();
  p.tell({ ready: "", said: null, asked: false });
  assert.equal(p.said.textContent, "Checking for updates.");
  p.tell({ ready: "0.4.0", said: "", asked: true });
  assert.equal(p.said.textContent, "");
  p.press("restart");
  p.card.innerHTML = "as it is";
  p.tell({ ready: "0.4.0", said: null, asked: false });
  assert.equal(p.card.innerHTML, "as it is");
  assert.equal(p.said.textContent, "Restarting to update.");
  p.tell({ ready: "0.4.0", said: "", asked: false });   // the user kept a task running
  assert.ok(p.card.innerHTML.includes("Restart now"));
  assert.equal(p.said.textContent, "");
});

test("a version that is not one, and an address that is not a release's page, never show", () => {
  const p = open();
  p.tell({ ready: "<b>1</b>" });
  assert.ok(p.card.hidden);
  for (const notes of ["javascript:alert(1)", "https://example.com/x", "https://github.com/a/b/issues/1"]) {
    p.tell({ ready: "0.4.0", notes, asked: true });
    assert.ok(!p.card.innerHTML.includes("What's new"), notes);
  }
  assert.ok(!updateCardHTML("<i>").includes("<i>"));
});
