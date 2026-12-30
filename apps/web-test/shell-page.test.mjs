// The page itself: index.html, start-up (js/app.js) and the shell's CSS.
// Read as text, no browser.
//   · no login overlay; the manifest is fetched with the pairing cookie; the
//     new panels' stylesheet is linked; every local reference exists
//   · every element id a module looks up exists somewhere (index.html or a
//     template in the code), unless the lookup is guarded
//   · start-up has no sign-in step and registers the service worker on any
//     secure page, http://localhost included
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const texts = new Map();
const read = f => { if (!texts.has(f)) texts.set(f, readFileSync(join(WEB, f), "utf8")); return texts.get(f); };
const html = read("index.html");
const htmlCode = html.replace(/<!--[\s\S]*?-->/g, "");

const pageIds = [...htmlCode.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);

test("index.html has no login overlay and nothing that asks anyone to sign in", () => {
  const login = pageIds.filter(id => /^(login|code(form|email|back|btn)$|pwbtn$)/.test(id));
  assert.deepEqual(login, [], "login elements left in index.html");
  assert.ok(!/\bsign[\s-]*in\b|invite-only|one-time-code|type="password"|type="email"/i.test(htmlCode), "sign-in copy or fields left in index.html");
});

test("index.html ids are unique", () => {
  const dup = pageIds.filter((id, i) => pageIds.indexOf(id) !== i);
  assert.deepEqual(dup, []);
});

test("the manifest is requested with credentials (a paired phone's cookie), the panels' styles are linked", () => {
  const manifest = htmlCode.match(/<link[^>]*rel="manifest"[^>]*>/);
  assert.ok(manifest, "no manifest link");
  assert.match(manifest[0], /crossorigin="use-credentials"/);
  assert.match(htmlCode, /<link rel="stylesheet" href="css\/app\.css">/);
  assert.match(htmlCode, /<link rel="stylesheet" href="css\/panels\.css">/);
  assert.match(htmlCode, /<script type="module" src="js\/app\.js"><\/script>/);
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(htmlCode), "inline script in index.html");
});

// RED until PANELS creates css/panels.css.
test("every file index.html and the manifest refer to exists", () => {
  const refs = [...htmlCode.matchAll(/\s(?:href|src)="([^"#?]+)/g)].map(m => m[1]).filter(r => !/^[a-z]+:/i.test(r));
  const manifest = JSON.parse(read("manifest.webmanifest"));
  refs.push(...manifest.icons.map(i => i.src));
  const missing = [...new Set(refs)].filter(r => !existsSync(join(WEB, r)));
  assert.deepEqual(missing, [], `referred to but missing: ${missing.join(", ")}`);
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
});

// ---------- element ids the modules look up ----------
const jsFiles = readdirSync(join(WEB, "js")).filter(f => f.endsWith(".js"));
const LOOKUP = /(?:\bgetElementById|(?<![\w$.])\$)\(\s*(["'])([A-Za-z][\w-]*)\1\s*\)(\s*\?\.)?|\bquerySelector(?:All)?\(\s*(["'])#([A-Za-z][\w-]*)\4\s*\)(\s*\?\.)?/g;

function lookups() {
  const out = [];
  for (const f of jsFiles) {
    read(`js/${f}`).split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const m of line.matchAll(LOOKUP)) {
        const id = m[2] || m[5];
        const before = line.slice(0, m.index);
        const guarded = !!(m[3] || m[6]) || /\bif\s*\(\s*!?\s*$/.test(before) || /(&&|\|\||\?)\s*$/.test(before);
        out.push({ file: `js/${f}`, line: i + 1, id, guarded, quoted: !!m[2] });
      }
    });
  }
  return out;
}

// An id exists if index.html has it, or if the code writes it anywhere other
// than in a lookup: id="x" in a template, or "x" handed to a helper that
// builds the element (agent.js sel("agCadence", …)).
function definedInCode(id, allLookups) {
  const quoted = new RegExp(`["'\`]${id}["'\`]`, "g");
  let n = 0;
  for (const f of jsFiles) n += (read(`js/${f}`).match(quoted) || []).length;
  // A querySelector("#x") lookup quotes "#x", not "x", so only the others count.
  return n > allLookups.filter(l => l.id === id && l.quoted).length;
}

// RED until DATA removes the login wiring from js/sync.js (it looks up the
// overlay's fields with no guard, so initSync would throw before it syncs).
test("every element a module looks up without a guard exists in index.html or in a template", () => {
  const all = lookups();
  assert.ok(all.length > 50, `only ${all.length} lookups found — the pattern is broken`);
  const missing = all.filter(l => !l.guarded && !pageIds.includes(l.id) && !definedInCode(l.id, all));
  assert.deepEqual(missing.map(l => `${l.file}:${l.line} #${l.id}`), [],
    "looked up, but no element has this id");
});

test("every element the shell's own modules look up at start-up is in index.html", () => {
  const ids = lookups().filter(l => l.file === "js/app.js").map(l => l.id);
  for (const id of ["verline", "verfoot", "updatemsg", "updatetoast", "updatebtn"]) assert.ok(ids.includes(id), `app.js no longer looks up #${id}`);
  // initEvents() wires these on load, unguarded.
  const boot = ["search", "cards", "mapWrap", "mapToggle", "fStatus", "sort", "wbtn", "wpanel", "addbtn", "agentbtn",
    "cleanupbtn", "usagebtn", "whatsnewbtn", "signalsbtn", "peoplebtn", "nopeoplebtn", "profilebtn", "promptbtn", "helpbtn", "moremenu", "reviewwrap", "sortDir", "expandToggle",
    "importbtn", "exportbtn", "resetbtn", "wgrid", "comparebtn", "deprecatedwrap", "overlay",
    "syncchip", "modalbox", "emptystate", "lastedited"];
  const missing = [...ids, ...boot].filter(id => !pageIds.includes(id));
  assert.deepEqual(missing, []);
});

// ---------- start-up ----------
const app = read("js/app.js");
const appCode = app.split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n");

test("start-up has no sign-in step and still brings up sync, agent work, lookups and engagement", () => {
  assert.ok(!/login|signin|sign-in|signedout|adoptUser|showLogin/i.test(appCode), "sign-in left in app.js");
  for (const call of ["loadState()", "renderAll()", "initEvents()", "initAgentUI()", "initSync()", "initAgentWork()", "initLookups()", "initEngagement()"]) {
    assert.ok(appCode.includes(call), `app.js no longer calls ${call}`);
  }
  for (const ev of ['"kv-change"', '"agent-progress"', '"remote-change"', '"review-changed"']) {
    assert.ok(appCode.includes(`on(${ev}`), `app.js no longer listens for ${ev}`);
  }
  // The page must render from this browser's copy before anything waits on the network.
  assert.ok(appCode.indexOf("renderAll()") < appCode.indexOf("initSync()"), "render must come before sync");
  assert.ok(!/\bawait\b/.test(appCode.split("\n").filter(l => !/^\s/.test(l)).join("\n")), "top-level await blocks the first paint");
});

// The stamps index.html carries are version.js's own lines (smoke.mjs checks
// them); start-up must write the same lines, or the old form shows until the
// first renderAll.
test("start-up writes the header and footer stamps in version.js's own form", () => {
  assert.match(appCode, /getElementById\("verline"\)\.textContent = versionLine\(\);/);
  assert.match(appCode, /getElementById\("verfoot"\)\.textContent = footLine\(\);/);
  assert.ok(!/APP_VERSION/.test(appCode), "the old header form is still written");
});

test("the service worker is registered on any secure page (http://localhost too), not only on https", () => {
  assert.match(appCode, /if \(window\.isSecureContext && "serviceWorker" in navigator\)/);
  assert.ok(!/location\.protocol\s*===\s*["']https:["']/.test(appCode), "still https-only");
  assert.match(appCode, /navigator\.serviceWorker\.register\("sw\.js"\)/);
});

// ---------- css ----------
const css = read("css/app.css");

test("the status chip has a style for every state that needs the user, and the login styles are gone", () => {
  for (const kind of ["offline", "error", "unpaired", "locked"]) {
    assert.match(css, new RegExp(`\\.syncchip\\[data-kind=${kind}\\]`), `no style for data-kind=${kind}`);
  }
  assert.ok(!/#loginoverlay|#loginerr|\.loginlogo|#loginform/.test(css), "login styles left in app.css");
});

// sync.js sets the chip's data-kind from its CHIP table
// (state: ["kind", "label", "title"]) or, in its older form, setStatus("kind", …).
function chipKinds(sync) {
  const table = (sync.match(/const CHIP\s*=\s*\{([\s\S]*?)\n\};/) || [])[1] || "";
  return [...new Set([
    ...[...table.matchAll(/^\s*["']?[\w-]+["']?\s*:\s*\[\s*["']([a-z-]+)["']/gm)].map(m => m[1]),
    ...[...sync.matchAll(/\bsetStatus\(\s*["']([a-z-]+)["']/g)].map(m => m[1]),
  ])];
}

test("every data-kind sync.js sets on the chip is styled, except the quiet ones", () => {
  const kinds = chipKinds(read("js/sync.js"));
  assert.ok(kinds.length >= 3, `found only [${kinds}] in sync.js — has the chip code changed shape?`);
  const quiet = ["synced", "syncing", "off"];   // nothing to do: the plain dim text
  const unstyled = kinds.filter(k => !quiet.includes(k) && !new RegExp(`\\.syncchip\\[data-kind=${k}\\]`).test(css));
  assert.deepEqual(unstyled, [], `sync.js sets data-kind ${unstyled.join(", ")} but app.css has no style for it`);
});

test("an unpaired phone's chip is 'unpaired' everywhere: nothing is left of the signed-out state", () => {
  assert.ok(chipKinds(read("js/sync.js")).includes("unpaired"), "sync.js has no unpaired chip");
  assert.ok(!chipKinds(read("js/sync.js")).includes("signedout"), "sync.js still sets data-kind=signedout");
  const left = ["css/app.css", "js/sync.js"].flatMap(f => read(f).split("\n").map((l, i) => [f, i + 1, l]))
    .filter(([, , l]) => /signed-?out/i.test(l)).map(([f, n, l]) => `${f}:${n} ${l.trim()}`);
  assert.deepEqual(left, [], left.join("\n"));
});
