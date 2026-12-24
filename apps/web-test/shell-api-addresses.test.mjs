// The app never hands an /api address to the browser to load by itself: not
// as the src of a frame or an image, the href of a link or a download, a
// form's action, a new window, or a page to move to. Such a load carries the
// browser's cookie but not the page token the app sends with its own requests,
// so Job Hound refuses it. Documents and task files are fetched through api()
// and shown or saved from blob: addresses instead.
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const SCRIPTS = readdirSync(join(WEB, "js")).filter(f => f.endsWith(".js")).map(f => `js/${f}`);
const read = f => readFileSync(join(WEB, f), "utf8");

// Code only. Block comments go whole; a "//" comment starts at a line's start
// or after a space, which an address ("https://…") never does.
function codeLines(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "))
    .split("\n").map(l => l.replace(/(^|\s)\/\/.*$/, ""));
}

test("the app opens no window of its own: no window.open anywhere", () => {
  const hits = [];
  for (const f of SCRIPTS) {
    codeLines(read(f)).forEach((l, i) => { if (/\bwindow\s*\.\s*open\s*\(|\bopen\s*\(\s*["'`]\/api/.test(l)) hits.push(`${f}:${i + 1} ${l.trim()}`); });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("every /api address in the app's code is handed to api(), request() or fetch(): none is left for a frame, link, image or navigation", () => {
  // The one exception: the live feed's address, which api.js builds for the
  // EventSource with the page token as its `page` value.
  const allowed = new Set(['js/api.js|const FEED = "/api/events";']);
  const hits = [];
  for (const f of SCRIPTS) {
    codeLines(read(f)).forEach((l, i) => {
      const re = /(["'`])\/api\b/g;
      let m;
      while ((m = re.exec(l))) {
        const before = l.slice(0, m.index);
        if (/\b(?:api|request|fetch)\s*\(/.test(before)) continue;
        if (allowed.has(`${f}|${l.trim()}`)) continue;
        hits.push(`${f}:${i + 1} ${l.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("no attribute or property that makes the browser load something names /api, in the page or the code", () => {
  const LOADS = /\b(?:src|href|action|formaction|poster|data|srcset|background)\s*=\s*["'`]?[^"'`\s>]*\/api\b/i;
  const NAVIGATES = /\blocation\s*(?:\.\s*(?:assign|replace)\s*\(|\.\s*href\s*=|=)\s*["'`][^"'`]*\/api\b/;
  const hits = [];
  for (const f of ["index.html", ...SCRIPTS]) {
    const lines = f.endsWith(".html") ? read(f).split("\n") : codeLines(read(f));
    lines.forEach((l, i) => { if (LOADS.test(l) || NAVIGATES.test(l)) hits.push(`${f}:${i + 1} ${l.trim()}`); });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("the helpers that made such addresses are gone", async () => {
  const names = /\b(?:documentUrl|docUrl|taskFileUrl)\b/;
  const left = SCRIPTS.flatMap(f => codeLines(read(f)).map((l, i) => [f, i + 1, l]).filter(([, , l]) => names.test(l)).map(([f, n, l]) => `${f}:${n} ${l.trim()}`));
  assert.deepEqual(left, [], left.join("\n"));
});

test("the documents dialog shows and saves from blob: addresses", () => {
  const src = codeLines(read("js/applyui.js")).join("\n");
  assert.match(src, /createObjectURL/);
  assert.match(src, /setAttribute\("sandbox", ""\)/, "the preview frame stays sandboxed: a blob: page gets no policy from Job Hound");
  assert.match(src, /\.download\s*=/, "saved through an anchor's download");
});
