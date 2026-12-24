// Start-up: the page's scripts must load. In a browser, one missing file or
// one name a module imports that the other module does not export stops the
// whole module graph before any of it runs: the page stays as bare HTML, with
// no roles, no buttons wired and no error a user can see. No browser here:
//   · every relative import in js/ names a file that exists and exports every
//     name imported from it (read from the source, so every problem is listed)
//   · in a separate Node process with only the stubs smoke.mjs and agent.test.mjs use
//     (localStorage, a bare document, a fetch that records), every module but
//     the page's entry scripts loads and asks Job Hound for nothing; the entry
//     scripts (the <script type="module"> tags in index.html) link, and stop
//     only at the first thing that needs a real page
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, sep } from "node:path";

const WEB = fileURLToPath(new URL("../web/", import.meta.url));
const JS = join(WEB, "js");
const modules = readdirSync(JS).filter(f => f.endsWith(".js")).sort();
const source = f => readFileSync(join(JS, f), "utf8");

// The page's own entry scripts, as index.html loads them.
const html = readFileSync(join(WEB, "index.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
const entries = [...html.matchAll(/<script\s+type="module"\s+src="js\/([^"]+)"><\/script>/g)].map(m => m[1]);

// ---------- reading imports and exports from source ----------
// Comment lines are blanked first (an import written in a comment is not one).
const code = text => text.split("\n").map(l => (/^\s*(\/\/|\*|\/\*)/.test(l) ? "" : l)).join("\n");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const names = (braces, side) => braces.split(",").map(p => p.trim()).filter(Boolean)
  .map(p => { const [left, right] = p.split(/\s+as\s+/); return (side === "left" ? left : right || left).trim(); });

/** What a module exports: { names: Set, star: boolean } (star: `export * from`, not checked by name). */
function exportsOf(text) {
  const t = code(text);
  const out = new Set();
  for (const m of t.matchAll(/^\s*export\s+(?:async\s+)?(?:function\s*\*?\s*|class\s+|const\s+|let\s+|var\s+)([A-Za-z_$][\w$]*)/gm)) out.add(m[1]);
  for (const m of t.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) names(m[1], "right").forEach(n => out.add(n));
  if (/^\s*export\s+default\b/m.test(t)) out.add("default");
  return { names: out, star: /^\s*export\s*\*\s*from\b/m.test(t) };
}

/** Every relative import: { target, names, line } (names: what must be exported). */
function importsOf(text) {
  const t = code(text);
  const out = [];
  // import x, { a, b as c } from "./m.js"  ·  import * as ns from "./m.js"  ·  import "./m.js"
  for (const m of t.matchAll(/^\s*import\s+(?:([^;"'`]*?)\s+from\s+)?["'](\.\.?\/[^"']+)["']/gm)) {
    const clause = (m[1] || "").trim();
    const wanted = [];
    const braces = clause.match(/\{([^}]*)\}/);
    if (braces) wanted.push(...names(braces[1], "left"));
    const head = clause.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
    if (head && !head.startsWith("*")) wanted.push("default");
    out.push({ target: m[2], names: wanted, line: lineOf(t, m.index) });
  }
  // export { a } from "./m.js"  ·  export * from "./m.js"
  for (const m of t.matchAll(/^\s*export\s*(?:\{([^}]*)\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*["'](\.\.?\/[^"']+)["']/gm)) {
    out.push({ target: m[2], names: m[1] ? names(m[1], "left") : [], line: lineOf(t, m.index) });
  }
  // import("./m.js") with a written-out address
  for (const m of t.matchAll(/\bimport\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g)) out.push({ target: m[1], names: [], line: lineOf(t, m.index) });
  return out;
}

/** Problems in a set of modules ({ "a.js": text }): files missing, names not exported. */
function linkProblems(files) {
  const problems = [];
  for (const [file, text] of Object.entries(files)) {
    for (const imp of importsOf(text)) {
      const target = imp.target.replace(/^\.\//, "");
      if (!(target in files)) { problems.push(`js/${file}:${imp.line} imports ${imp.target}, which does not exist`); continue; }
      const ex = exportsOf(files[target]);
      if (ex.star) continue;
      for (const n of imp.names) if (!ex.names.has(n)) problems.push(`js/${file}:${imp.line} imports ${n} from ${imp.target}, which does not export it`);
    }
  }
  return problems;
}

test("the import reader finds a missing file and a name that is not exported", () => {
  const files = {
    "a.js": [
      'import { one, two as twice } from "./b.js";',
      "import {",
      "  three,",
      '} from "./b.js";',
      'import dflt, * as all from "./b.js";',
      'import "./c.js";',
      '// import { ghost } from "./nowhere.js";',
      'const lazy = () => import("./gone.js");',
      'export { one } from "./b.js";',
    ].join("\n"),
    "b.js": "export const one = 1;\nexport async function two() {}\nconst x = 3;\nexport { x as three };\nexport default 4;\n",
    "c.js": "",
  };
  assert.deepEqual(linkProblems(files), ["js/a.js:8 imports ./gone.js, which does not exist"]);
  files["b.js"] = "export const one = 1;\n";
  assert.deepEqual(linkProblems(files).sort(), [
    "js/a.js:1 imports two from ./b.js, which does not export it",
    "js/a.js:2 imports three from ./b.js, which does not export it",
    "js/a.js:5 imports default from ./b.js, which does not export it",
    "js/a.js:8 imports ./gone.js, which does not exist",
  ]);
});

test("index.html loads its scripts from js/ as modules, app.js among them", () => {
  assert.ok(entries.includes("app.js"), `entry scripts found: [${entries}]`);
  for (const e of entries) assert.ok(modules.includes(e), `index.html loads js/${e}, which does not exist`);
});

test("every import in js/ names a file that exists and exports every name imported from it", () => {
  const files = Object.fromEntries(modules.map(f => [f, source(f)]));
  const problems = linkProblems(files);
  assert.deepEqual(problems, [], "the page would not start:\n  " + problems.join("\n  "));
});

// ---------- loading the modules for real, in a separate process ----------
// Separate, so a timer a module starts cannot keep this test alive, and so the
// stubs are exactly these and nothing a test file set up earlier.
const CHILD = `
import { pathToFileURL } from "node:url";
const { dir, modules, entries } = JSON.parse(process.env.SHELL_BOOT);
const store = new Map();
globalThis.localStorage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k)
};
globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, hidden: false };
const fetched = [];
globalThis.fetch = async u => { fetched.push(String(u)); throw new TypeError("no network in tests"); };
const describe = e => ({ name: String(e && e.name), code: String((e && e.code) || ""), message: String((e && e.message) || e).split("\\n")[0] });
const at = f => pathToFileURL(dir + f).href;
const out = { modules: {}, entries: {}, fetched: [] };
for (const f of modules) { try { await import(at(f)); out.modules[f] = null; } catch (e) { out.modules[f] = describe(e); } }
await new Promise(r => setTimeout(r, 20));   // a request started at import time without being awaited
out.fetched = [...fetched];
for (const f of entries) { try { await import(at(f)); out.entries[f] = null; } catch (e) { out.entries[f] = describe(e); } }
process.stdout.write(JSON.stringify(out), () => process.exit(0));
`;

function loadInChild() {
  const env = { ...process.env, SHELL_BOOT: JSON.stringify({ dir: JS.replace(/\\/g, "/").replace(/\/?$/, "/"), modules: modules.filter(f => !entries.includes(f)), entries }) };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD], { env, encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, `the loader process failed: ${r.error || ""}\n${r.stderr}`);
  return JSON.parse(r.stdout);
}
let loaded = null;
const child = () => (loaded ||= loadInChild());
// An absolute path to a module in an error message → "js/<name>".
const tidy = s => s.split(JS + sep).join("js/").split(JS.split(sep).join("/") + "/").join("js/");
const said = (f, e) => tidy(`js/${f}: ${e.name}${e.code ? ` (${e.code})` : ""}: ${e.message}`);

test("every module except the entry scripts loads with only localStorage, a bare document and fetch, and asks Job Hound for nothing", () => {
  const { modules: results, fetched } = child();
  const failed = Object.entries(results).filter(([, e]) => e).map(([f, e]) => said(f, e));
  assert.deepEqual(failed, [], "touches something only a browser has (window, location, EventSource…) while loading, or fails to load:\n  " + failed.join("\n  "));
  assert.deepEqual(fetched, [], "asked the server for something while loading");
});

// A module that cannot link fails with a SyntaxError (a bad name or bad
// syntax) or a module-not-found error. Anything else means the graph linked
// and the script started running, which is as far as Node can take it.
test("the page's entry scripts link: every file and name they need is there", () => {
  const { entries: results } = child();
  assert.deepEqual(Object.keys(results).sort(), [...entries].sort());
  const broken = Object.entries(results)
    .filter(([, e]) => e && (e.name === "SyntaxError" || /^ERR_(MODULE_NOT_FOUND|UNSUPPORTED|INVALID)/.test(e.code)))
    .map(([f, e]) => said(f, e));
  assert.deepEqual(broken, [], "the page would not start:\n  " + broken.join("\n  "));
});
