// The shell's dialogs (js/modals.js) in Node with a tiny fake document.
//   · the research prompt's Copy button copies with navigator.clipboard, falls
//     back to the older copy command where that is missing (a phone on a
//     plain http address), and otherwise says plainly that copying isn't
//     available here
//   · the help text describes a local app with selectable AI providers and
//     optional phone access
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// A document with just what modals.js touches: elements by id, a modal box
// whose innerHTML creates the elements it names, execCommand.
function fakeDocument() {
  const els = new Map();
  const make = id => ({
    id, value: "", textContent: "", className: "", selected: false, focused: false, listeners: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    focus() { this.focused = true; },
    select() { this.selected = true; },
    setSelectionRange() {},
    querySelector(sel) { return sel.startsWith("#") && this._ids?.has(sel.slice(1)) ? doc.getElementById(sel.slice(1)) : null; },
  });
  const box = make("modalbox");
  let inner = "";
  Object.defineProperty(box, "innerHTML", {
    get: () => inner,
    set(v) {
      inner = v;
      box._ids = new Set([...v.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
      for (const id of box._ids) els.set(id, make(id));
      const ta = v.match(/<textarea id="tmpl"[^>]*>([\s\S]*?)<\/textarea>/);
      if (ta) els.get("tmpl").value = ta[1];
    },
  });
  els.set("modalbox", box);
  els.set("overlay", make("overlay"));
  const doc = {
    copyResult: false, copies: 0,
    getElementById: id => els.get(id) || null,
    execCommand(cmd) { if (cmd === "copy") { this.copies++; return this.copyResult; } return false; },
    addEventListener() {}, querySelectorAll: () => [],
  };
  return doc;
}

function setNavigator(value) {
  Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
}

globalThis.document = fakeDocument();
const { researchPromptModal, helpModal, copyText, COPY_UNAVAILABLE } = await import("../web/js/modals.js");

beforeEach(() => { globalThis.document = fakeDocument(); });

async function clickCopy() {
  researchPromptModal(null);
  const btn = document.getElementById("copytmpl");
  assert.ok(btn && btn.listeners.click, "no Copy button wired");
  await btn.listeners.click({ target: btn, currentTarget: btn });
  return { btn, note: document.getElementById("copynote"), field: document.getElementById("tmpl") };
}

test("Copy uses the clipboard where the browser offers it", async () => {
  const written = [];
  setNavigator({ clipboard: { writeText: async t => { written.push(t); } } });
  const { btn, note } = await clickCopy();
  assert.equal(written.length, 1);
  assert.match(written[0], /Research this posting/);
  assert.equal(btn.textContent, "Copied");
  assert.equal(note.textContent, "");
});

test("with no clipboard (a plain http address) it selects the text and uses the older copy command", async () => {
  setNavigator({});
  document.copyResult = true;
  const { btn, field } = await clickCopy();
  assert.equal(document.copies, 1);
  assert.ok(field.selected, "the text was not selected");
  assert.equal(btn.textContent, "Copied");
});

test("when nothing can copy, it says so in plain words and leaves the text selected", async () => {
  setNavigator({});
  document.copyResult = false;
  const { btn, note, field } = await clickCopy();
  assert.notEqual(btn.textContent, "Copied");
  assert.equal(note.textContent, COPY_UNAVAILABLE);
  assert.ok(field.selected);
  assert.match(COPY_UNAVAILABLE, /copy it yourself/);
});

test("a copy that works after one that didn't takes the 'can't copy' sentence away", async () => {
  setNavigator({});
  document.copyResult = false;
  const { btn, note } = await clickCopy();
  assert.equal(note.textContent, COPY_UNAVAILABLE);
  document.copyResult = true;                       // say the user tries again and it works
  await btn.listeners.click({ target: btn, currentTarget: btn });
  assert.equal(btn.textContent, "Copied");
  assert.equal(note.textContent, "", "the page says both 'Copied' and that it can't copy");
});

test("a clipboard that refuses falls back too, and no navigator at all is fine", async () => {
  const doc = { execCommand: () => true };
  const field = { value: "x", select() {}, focus() {} };
  assert.equal(await copyText("x", { field, doc, clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } }), true);
  assert.equal(await copyText("x", { field, doc: { execCommand: () => { throw new Error("nope"); } }, clipboard: undefined }), false);
  assert.equal(await copyText("x", { clipboard: undefined, doc }), false, "no field to select: nothing copied");
  setNavigator(undefined);
  assert.equal(await copyText("x", { field, doc }), true);
});

// ---------- the research prompt follows the setup ----------
const unescape = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const GYM = { key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "", look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: { label: "Bouldering", look_for: "a bouldering gym", reach: "town", bands: null } };
const COMMUTE = { key: "commute", kind: "manual", scope: "role", label: "Commute", tip: "" };
let tick = Date.parse("2026-12-17T00:00:00.000Z");
async function withSetup(payload) {
  const setup = await import("../web/js/setup-store.js");
  setup.applyRemoteSetup({ key: "setup", payload, updated_at: new Date(tick += 1000).toISOString() });
}
const promptFor = profile => { researchPromptModal(profile); return unescape(document.getElementById("tmpl").value); };

test("the research prompt asks for the active factors only, with the user's bedrooms, places and home city", async () => {
  await withSetup({ off: ["airport", "startup"], housing: { bedrooms: 2, tenure: "rent" }, custom: [GYM, COMMUTE] });
  const t = promptFor({ based_in: "Springfield, IL", target_titles: ["Analyst"] });
  assert.match(t, /Research this posting/);
  assert.match(t, /"scores":\{"comp":1-10,"rolefit":1-10/);
  assert.doesNotMatch(t, /startup|airport/i, "a switched-off factor is not asked for");
  assert.doesNotMatch(t, /commute/i, "a factor the user scores by hand is never researched");
  assert.match(t, /"ls":\{"affordability":1-10,"schools":1-10,"gym":1-10\}/);
  assert.match(t, /"rent":/);
  assert.doesNotMatch(t, /"buy":/, "the user rents: no buy figure");
  assert.match(t, /2BR median/);
  assert.doesNotMatch(t, /[13-5]\+?BR/, "no other bedroom count");
  assert.match(t, /vs Springfield/, "the cost of living is compared with the home city");
  assert.match(t, /"gym": the nearest one of: "the nearest indoor climbing gym"/);
  assert.match(t, /Bouldering/);
  assert.match(t, /"why":\{"comp":\{"note":"","src":""\},"affordability"/);
});

test("with no home city the cost of living carries no comparison; with no location factor there is no location block", async () => {
  await withSetup({});
  const t = promptFor(null);
  assert.doesNotMatch(t, /\bvs\b/);
  assert.match(t, /3BR median/);
  assert.match(t, /"buy":/);
  await withSetup({ off: ["affordability", "schools", "airport"] });
  const none = promptFor(null);
  assert.doesNotMatch(none, /"loc_"/);
  assert.match(none, /"scores":/);
});

test("help describes a local app: providers, phone access, no account, no bridge", () => {
  helpModal();
  const h = document.getElementById("modalbox").innerHTML;
  assert.match(h, /providers &amp; models/i);
  assert.match(h, /<b>Phones and other computers<\/b>/);
  assert.match(h, /<b>Pair a device<\/b>/);
  assert.match(h, /On another computer[^<]*<b>Connect to another computer…<\/b>/, "how a second computer opens this one");
  assert.match(h, /runs on your own computer/);
  const stale = h.match(/\bbridge\b|\bnpm start\b|job-hound\/agent|\bsign(?:ed)?[\s-]*in\b|\bevery device|\bacross your devices/i);
  assert.equal(stale, null, `stale help text: ${stale && stale[0]}`);
  assert.match(h, /<dl class="gloss">/, "the glossary is still listed");
});
