// A new release offered in the page (js/appupdate.js): what the desktop
// program says, the card and the link it makes, and where the buttons go.
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

const kept = new Map();
globalThis.sessionStorage = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };

const { initAppUpdate, updateCardHTML, olderThan, setMainVersion } = await import("../web/js/appupdate.js");
const NOTES = "https://github.com/someone/some-app/releases/tag/v0.4.0";

function open() {
  const el = () => ({ hidden: true, textContent: "", innerHTML: "", on: {}, buttons: [{}, {}],
    addEventListener(k, f) { this.on[k] = f; }, focus() {}, querySelectorAll() { return this.buttons; } });
  const els = { appupdate: el(), appupdatelink: el(), appupdatesaid: el(), verline: { ...el(), hidden: false }, verhere: el() };
  globalThis.document = { getElementById: id => els[id] ?? null };
  setMainVersion("");
  const went = [];
  initAppUpdate({ go: p => went.push(p) });
  const press = what => els.appupdate.on.click({ target: { closest: () => ({ dataset: { update: what } }) } });
  return { card: els.appupdate, link: els.appupdatelink, said: els.appupdatesaid, one: els.verline, both: els.verhere, went, press, tell: m => globalThis.__JH_UPDATES__(m) };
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

test("versions compare by number, and what is not a version is never older", () => {
  assert.ok(olderThan("0.3.0", "0.4.0") && olderThan("0.9.0", "0.10.0") && olderThan("0.4.9", "1.0.0"));
  for (const [a, b] of [["0.4.0", "0.4.0"], ["0.10.0", "0.9.0"], ["1.0.0", "0.9.9"], ["", "0.4.0"], ["0.3.0", ""], ["x", "0.4.0"]]) assert.ok(!olderThan(a, b), `${a} ${b}`);
});

test("on the main computer itself, or from a program that says nothing of it, one version shows", () => {
  const p = open();
  setMainVersion("0.3.0");
  p.tell({ ready: "", here: "0.4.0", elsewhere: false });
  assert.ok(!p.one.hidden && p.both.hidden && p.card.hidden);
  p.tell({ ready: "" });
  assert.ok(!p.one.hidden && p.both.hidden && p.card.hidden);
});

test("connected to a main computer: both versions show, whichever is known first, and a card only when it is behind", () => {
  kept.clear();
  const p = open();
  p.tell({ ready: "", here: "0.4.0", elsewhere: true });
  assert.ok(!p.one.hidden && p.both.hidden && p.card.hidden, "the main computer has not answered yet");
  setMainVersion("0.3.0");
  assert.equal(p.both.textContent, "Job Hound: main computer 0.3.0, this computer 0.4.0");
  assert.ok(p.one.hidden && !p.both.hidden && !p.card.hidden);
  assert.ok(p.card.innerHTML.includes("Your main computer needs an update"));
  p.press("seen");
  assert.ok(p.card.hidden);
  setMainVersion("0.3.0");
  assert.ok(p.card.hidden, "not again after OK");
  setMainVersion("0.4.0");
  assert.ok(p.card.hidden && !p.both.hidden);
  setMainVersion("0.5.0");
  assert.ok(p.card.hidden, "a newer main computer is no trouble");
});

test("an update for this computer comes before the word on the main one, which follows after Later", () => {
  kept.clear();
  const p = open();
  setMainVersion("0.3.0");
  p.tell({ ready: "0.5.0", here: "0.4.0", elsewhere: true });
  assert.ok(p.card.innerHTML.includes("Job Hound 0.5.0 is ready for this computer") && p.card.innerHTML.includes("updated separately"));
  setMainVersion("0.3.0");
  assert.ok(p.card.innerHTML.includes("Restart now"), "the server's answer leaves the offer up");
  p.press("later");
  assert.ok(!p.card.hidden && p.card.innerHTML.includes("Your main computer needs an update"));
});
