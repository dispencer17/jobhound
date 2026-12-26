// What is written in apps/web, the folder Job Hound serves (and the one that
// gets published). No browser, no network: these read the files.
//   · no address of another host in code, outside comments, except the short
//     allowlist below (each entry says why)
//   · no email address, and the personal-details guard works (on made-up phrases)
//   · the shell's copy says nothing about signing in, the cloud or a bridge
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { needleFor, personalHits } from "./personal-details.mjs";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const TEXT = /\.(js|mjs|html|css|webmanifest|json|txt|svg)$/i;
const listed = dir => readdirSync(dir, { recursive: true }).map(f => String(f).replace(/\\/g, "/"));
const everything = listed(WEB);
// Every text file Job Hound serves. The tests live beside apps/web (in
// apps/web-test), so nothing here is skipped.
const served = everything.filter(f => TEXT.test(f));
const read = f => readFileSync(join(WEB, f), "utf8");

test("apps/web holds only the app: no test folder and no test file", () => {
  const strays = everything.filter(f => /(^|\/)tests?(\/|$)/i.test(f) || /\.(test|spec)\.m?js$/i.test(f) || /(^|\/)smoke\.m?js$/i.test(f));
  assert.deepEqual(strays, [], "tests belong in apps/web-test, not in the folder Job Hound serves:\n  " + strays.join("\n  "));
});

// ---------- comments ----------
// Blank out comments but keep every line where it was, so hits report the
// right line. JS: a "//" comment starts a line or follows a space (an address
// has its "//" right after a colon); lines that start with "*" or "/*" are
// inside a block comment. This only ever exempts text, never hides code.
function codeOnly(file, text) {
  const keepLines = s => s.replace(/[^\n]/g, " ");
  if (/\.html$/i.test(file)) return text.replace(/<!--[\s\S]*?-->/g, keepLines);
  if (/\.css$/i.test(file)) return text.replace(/\/\*[\s\S]*?\*\//g, keepLines);
  if (/\.m?js$/i.test(file)) {
    return text.split("\n").map(line => {
      const t = line.trimStart();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
      return line.replace(/(^|\s)\/\/.*$/, "$1");
    }).join("\n");
  }
  return text;
}

// ---------- addresses ----------
// Every allowed address, by file and origin, with the reason it may stay.
// Links the user clicks (an employer's posting, a source) come from the data,
// not from the code, so they never show up here. Nothing on this list may be
// something the page requests: the page talks to Job Hound only (see below).
const ALLOWED = [
  { file: "js/agent.js", origin: "https://linkedin.com",
    why: "placeholder text in the applicant's LinkedIn field, showing the shape of the user's own link; nothing requests it" },
  { file: "js/wayin.js", origin: "https://www.linkedin.com",
    why: "a people search the user opens in their own browser by clicking a link; Job Hound itself never requests it" },
  { file: "js/careermap.js", origin: "https://creativecommons.org",
    why: "a link to the license of the career information, which that license asks for; nothing requests it" },
];

const ADDRESS = /\b(?:https?|wss?):\/\/[a-z0-9][a-z0-9.-]*(?::\d+)?/gi;
const RELATIVE_HOST = /(?:\b(?:src|href|action)\s*=\s*["']|\burl\(\s*["']?|\bimport\s*\(\s*["'`]|\bfrom\s+["']|\bfetch\(\s*["'`]|\bEventSource\(\s*["'`])\/\//gi;

function addressHits(files) {
  const hits = [];
  for (const f of files) {
    const lines = codeOnly(f, read(f)).split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(ADDRESS)) {
        const origin = m[0].toLowerCase();
        if (ALLOWED.some(a => a.file === f && a.origin === origin)) continue;
        hits.push(`${f}:${i + 1} ${m[0]}`);
      }
      for (const m of line.matchAll(RELATIVE_HOST)) hits.push(`${f}:${i + 1} protocol-relative ${m[0]}`);
    });
  }
  return hits;
}

test("the comment stripper keeps addresses in code and drops them in comments", () => {
  const js = [
    '// see https://example.com/docs',
    ' * https://example.com/in-a-block',
    'const a = "https://cdn.example.com/x.js"; // https://example.com/note',
    'fetch("//cdn.example.com/y.js")',
  ].join("\n");
  const hits = [];
  codeOnly("x.js", js).split("\n").forEach((l, i) => {
    for (const m of l.matchAll(ADDRESS)) hits.push(`${i + 1} ${m[0]}`);
    for (const m of l.matchAll(RELATIVE_HOST)) hits.push(`${i + 1} rel`);
  });
  assert.deepEqual(hits, ["3 https://cdn.example.com", "4 rel"]);
  assert.equal(codeOnly("x.html", "<!-- https://a.example -->\n<a href=\"https://b.example\">").match(ADDRESS).join(), "https://b.example");
  assert.equal(codeOnly("x.css", "/* https://a.example */ a{}").match(ADDRESS), null);
});

// RED until DATA and AGENT finish: js/config.js and the CDN import in
// js/sync.js (DATA), the bridge address in js/bridge.js (AGENT).
test("no file the app serves talks to another host (outside comments and the allowlist)", () => {
  const hits = addressHits(served);
  assert.deepEqual(hits, [], "addresses in code:\n  " + hits.join("\n  "));
});

test("the shell's own files name no address at all", () => {
  const mine = ["index.html", "sw.js", "manifest.webmanifest", "robots.txt", "css/app.css",
    "js/app.js", "js/version.js", "js/seed.js", "js/events.js", "js/modals.js"];
  const hits = addressHits(mine);
  assert.deepEqual(hits, [], hits.join("\n"));
});

test("every allowlist entry says why", () => {
  for (const a of ALLOWED) assert.ok(a.why && a.why.length > 20, `${a.file} ${a.origin}`);
});

// ---------- requests ----------
// The page asks Job Hound and nothing else. A request it sent to another host
// itself (a job board's API, say) would carry the browser's own User-Agent
// and, from a paired phone, the phone's own network address, where Job
// Hound's server sends only "JobHound/<version>". So no request call names an
// address, and no line that names an allowed address makes a request.
const REQUEST_CALL = /\b(?:fetch|EventSource|WebSocket|sendBeacon|importScripts|Request|open)\s*\(/;
const ABSOLUTE_REQUEST = /\b(?:fetch|EventSource|WebSocket|sendBeacon|importScripts|Request)\s*\(\s*[`"'](?:[a-z][a-z0-9+.-]*:)?\/\//gi;

function absoluteRequests(files) {
  const hits = [];
  for (const f of files.filter(f => /\.m?js$/i.test(f))) {
    codeOnly(f, read(f)).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(ABSOLUTE_REQUEST)) hits.push(`${f}:${i + 1} ${m[0]}`);
      const allowed = ALLOWED.filter(a => a.file === f && line.toLowerCase().includes(a.origin));
      if (allowed.length && REQUEST_CALL.test(line)) hits.push(`${f}:${i + 1} requests ${allowed.map(a => a.origin).join(", ")}`);
    });
  }
  return hits;
}

test("the request check finds an absolute address in a request call, and nothing else", () => {
  const hits = [];
  const lines = [
    'fetch("https://boards-api.example.test/v1/x")',      // 1
    "fetch(`https://${host}/x`)",                          // 2
    "new EventSource('//cdn.example.test/feed')",          // 3
    'fetch("/api/postings/peek", init)',                   // 4
    'const tip = "https://example.test/";',                // 5
    "fetch(url)"                                           // 6
  ];
  lines.forEach((line, i) => { for (const m of line.matchAll(ABSOLUTE_REQUEST)) hits.push(i + 1); });
  assert.deepEqual(hits, [1, 2, 3]);
});

test("no module the app serves requests another host", () => {
  const hits = absoluteRequests(served);
  assert.deepEqual(hits, [], "requests to other hosts:\n  " + hits.join("\n  "));
});

// ---------- personal details ----------
// A guard that keeps personal phrases out of apps/web and apps/web-test can
// look for them by hash (personal-details.mjs), so no file here carries them.
// Here the mechanism is tested on made-up phrases.
const MADE_UP = [
  needleFor("Quillon Brask", "a made-up name"),
  needleFor("velvet lantern society", "a made-up phrase")
];

test("the personal-details guard finds its needles whatever the capitals or line breaks", () => {
  assert.deepEqual(personalHits("we met QUILLON brask today.", MADE_UP), [{ what: "a made-up name", line: 1 }], "mixed capitals");
  assert.deepEqual(personalHits("a line\nof the Velvet  \nLANTERN, society", MADE_UP), [{ what: "a made-up phrase", line: 2 }], "broken across lines and punctuation");
  assert.equal(personalHits("quillons brask, a velvet lantern club", MADE_UP).length, 0, "whole words only, every word");
  assert.equal(personalHits("Quillon Brask and quillon brask", MADE_UP).length, 2, "each place it stands");
  assert.deepEqual(personalHits("", MADE_UP), []);
});

test("a needle is the phrase's word lengths and the hash of its words, not the phrase", () => {
  const n = needleFor("  Velvet, LANTERN society! ");
  assert.deepEqual(n.lens, [6, 7, 7]);
  assert.match(n.sha, /^[0-9a-f]{64}$/);
  assert.equal(n.sha, needleFor("velvet lantern society").sha, "capitals and punctuation do not change it");
  assert.ok(!JSON.stringify(n).toLowerCase().includes("lantern"), "the needle does not carry the words");
  assert.throws(() => needleFor(" , "), TypeError);
});

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const EXAMPLE_DOMAIN = /@(?:[a-z0-9-]+\.)*example\.(?:com|org|net|test)$/i;

test("no email address and no mailto link in any file the app serves", () => {
  const hits = [];
  for (const f of served) {
    read(f).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(EMAIL)) if (!EXAMPLE_DOMAIN.test(m[0])) hits.push(`${f}:${i + 1} ${m[0]}`);
      if (/mailto:/i.test(line)) hits.push(`${f}:${i + 1} mailto`);
    });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

// ---------- the shell's copy ----------
// Words a user reads on the page, in the help and in the shell's dialogs.
// These are words from an older hosted version. Job Hound runs on the user's
// computer: nobody signs in, nothing goes to a cloud, and there is no bridge.
const STALE_COPY = [
  [/\bsign(?:ed|ing)?[\s-]?(?:in|out)\b/i, "signing in or out"],
  [/\binvite-only\b/i, "invite-only"],
  [/\bbridge\b/i, "the bridge"],
  [/\bsupabase\b/i, "Supabase"],
  [/\bcloud\b/i, "the cloud"],
  [/\b(?:your )?other devices?\b/i, "other devices"],
  [/\bboth of your devices\b/i, "both of your devices"],
  [/\b(?:every|across your|between your) devices?\b/i, "every device"],
  [/\bnpm start\b/i, "npm start"],
];

test("the shell's copy says nothing about signing in, the cloud, other devices or the bridge", () => {
  const hits = [];
  for (const f of ["index.html", "manifest.webmanifest", "js/modals.js", "js/events.js", "js/app.js", "js/version.js", "js/seed.js"]) {
    codeOnly(f, read(f)).split("\n").forEach((line, i) => {
      for (const [re, what] of STALE_COPY) if (re.test(line)) hits.push(`${f}:${i + 1} ${what}: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

// A paired device may be a phone or another computer. What is about a phone
// alone (its camera, dismissing a tip by a tap) still says phone.
test("the section for other devices has one name, and no paired device is called a phone", () => {
  const OLD = /phone access|pair a phone|(?:pair|unpair) this phone|this phone (?:isn't|is no longer)|any phone you|phones? you've paired|from a phone\b/i;
  const hits = [];
  for (const f of served) {
    codeOnly(f, read(f)).split("\n").forEach((line, i) => { if (OLD.test(line)) hits.push(`${f}:${i + 1} ${line.trim().slice(0, 100)}`); });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});

// The Agent panel section that picks the AI has one name wherever it is
// mentioned: its heading, the help, the wizard's last screen, the fallback
// heading and the code comments that point at it.
test("the AI section is called \"AI providers & models\" everywhere, in one spelling", () => {
  const hits = [];
  for (const f of served) {
    read(f).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(/(?:\bAI\s+)?providers\s*(?:&amp;|&|and)\s*models/gi)) {
        if (m[0] !== "AI providers & models" && m[0] !== "AI providers &amp; models") hits.push(`${f}:${i + 1} ${m[0]}`);
      }
    });
  }
  assert.deepEqual(hits, [], hits.join("\n"));
});
