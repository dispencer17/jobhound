// Which files of an npm package ship, and which are left behind because no
// running program reads them.
//
// Left behind (unless protected, below):
//   · type declarations              *.d.ts, *.d.mts, *.d.cts and their maps
//   · source maps                    *.js.map, *.mjs.map, *.cjs.map, *.css.map, *.ts.map
//   · TypeScript sources             *.ts, *.mts, *.cts, *.tsx (Node refuses to run
//                                    TypeScript from a node_modules folder)
//   · *.tsbuildinfo
//   · the package's own documents    *.md and *.markdown at the package's top
//                                    level (README, CHANGELOG, ...). Deeper ones
//                                    stay: some packages read their .md files
//                                    (Playwright's agent prompts and skills).
//   · tool settings                  .eslintrc, .editorconfig, .npmignore, .travis.yml, ...
//                                    and eslint.config.mjs and the like at the top
//   · folders of tests, docs and examples (DIR_NAMES below), at any depth,
//     but only when nothing the package loads points into them: a folder is
//     kept when an entry point (main, exports, imports, bin) lies inside it,
//     when "files" names it, or when a code file outside it mentions it in a
//     path (playwright/lib/index.js requires "./mcp/test/browserBackend").
//
// Always kept:
//   · every licence and notice file (LICENSE*, LICENCE*, COPYING*, NOTICE*,
//     ThirdPartyNotices, *.LICENSE, any case, any extension, at any depth,
//     even inside a folder that is otherwise left behind)
//   · the file a "SEE LICENSE IN <file>" licence names
//   · the entry points themselves
//   · package.json files (outside left-behind folders)
//
// Nested node_modules folders are not walked: each package in them is a
// package of its own, staged only when it is in the closure.
import fs from "node:fs";
import path from "node:path";

export const DIR_NAMES = new Set([
  "test", "tests", "__tests__", "__mocks__", "spec", "specs", "fixtures",
  "doc", "docs", "example", "examples", "benchmark", "benchmarks", "bench",
  "coverage", ".nyc_output", ".github", ".circleci", ".vscode", ".idea"
]);

const DECLARATION = /\.d\.[cm]?ts(\.map)?$/i;
const SOURCE_MAP = /\.(?:[cm]?js|jsx|css|[cm]?ts|tsx)\.map$/i;
const TYPESCRIPT = /\.(?:[cm]?ts|tsx)$/i;
const BUILD_INFO = /\.tsbuildinfo$/i;
const MARKDOWN = /\.(?:md|markdown)$/i;
const TOOL_FILES = /^(?:\.eslintrc(?:\..*)?|\.eslintignore|\.prettierrc(?:\..*)?|\.prettierignore|\.editorconfig|\.gitattributes|\.gitignore|\.gitmodules|\.npmignore|\.npmrc|\.nycrc(?:\..*)?|\.jshintrc|\.jscsrc|\.travis\.yml|\.airtap\.yml|\.taprc|\.mocharc(?:\..*)?|\.c8rc(?:\..*)?|\.babelrc(?:\..*)?|\.DS_Store|appveyor\.yml|\.zuul\.yml)$/i;
// A development tool's own settings file at a package's top: never loaded by
// the package, and not to be read as code that points into its test folder.
const TOOL_CONFIG = /^(?:(?:eslint|prettier|jest|vitest|karma|webpack|rollup|vite|tsup|babel|commitlint|stylelint|ava|c8|nyc)\.config\.[cm]?[jt]s|\.eslintrc\.[cm]?js|\.mocharc\.[cm]?js|\.prettierrc\.[cm]?js|gulpfile\.[cm]?js|gruntfile\.[cm]?js)$/i;
const CODE = /\.(?:[cm]?js)$/i;

/** A licence or notice file, by its name alone. Broad on purpose: keeping one too many costs nothing. */
export const isLicenceFile = name => /licen[cs]e|copying|notice/i.test(name);

/** The file named by a "SEE LICENSE IN <file>" licence, or "". */
export function seeLicenceIn(pkg) {
  const m = /^\s*SEE LICEN[CS]E IN\s+(.+?)\s*$/i.exec(typeof pkg?.license === "string" ? pkg.license : "");
  return m ? m[1].replace(/^\.\//, "").replace(/\\/g, "/") : "";
}

const clean =p => path.posix.normalize(String(p).replace(/\\/g, "/")).replace(/^\.\//, "").replace(/\/$/, "");

/**
 * The paths a package's package.json says it loads from: main, exports,
 * imports, bin. → { files: Set<string>, prefixes: Set<string> } relative to
 * the package, "/"-separated. A wildcard target ("./dist/*") adds only its
 * fixed folder part to `prefixes`.
 */
export function entryPoints(pkg) {
  const files = new Set();
  const prefixes = new Set();
  const add = target => {
    // Only paths inside the package; an "imports" entry may name another package instead.
    if (typeof target !== "string" || !target.startsWith("./")) return;
    if (target.includes("*")) {
      // "./dist/*" and "./dist/prefix-*" both name the folder dist.
      const fixed = target.slice(0, target.indexOf("*"));
      const dir = clean(fixed.slice(0, fixed.lastIndexOf("/") + 1));
      if (dir && dir !== ".") prefixes.add(dir);
      return;
    }
    const p = clean(target);
    if (p && p !== ".") files.add(p);
  };
  // Conditions Node never uses (TypeScript's) are skipped; every other
  // condition might be the one a caller picks.
  const walk = (node, key) => {
    if (key === "types" || key === "typings") return;
    if (typeof node === "string") return add(node);
    if (Array.isArray(node)) return node.forEach(n => walk(n));
    if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, k);
  };
  if (typeof pkg?.main === "string") add(pkg.main.startsWith(".") ? pkg.main : `./${pkg.main}`);
  walk(pkg?.exports);
  walk(pkg?.imports);
  if (typeof pkg?.bin === "string") add(pkg.bin.startsWith(".") ? pkg.bin : `./${pkg.bin}`);
  else if (pkg?.bin && typeof pkg.bin === "object") for (const v of Object.values(pkg.bin)) if (typeof v === "string") add(v.startsWith(".") ? v : `./${v}`);
  return { files, prefixes };
}

/** Every file and folder of a package, nested node_modules left out. Links are refused: the bundler copies files. */
export function listPackage(dir) {
  const files = [];
  const dirs = [];
  const walk = rel => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`A link inside a package cannot be staged: ${path.join(dir, r)}`);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        dirs.push(r);
        walk(r);
      } else if (entry.isFile()) {
        files.push({ rel: r, bytes: fs.statSync(path.join(dir, r)).size });
      }
    }
  };
  walk("");
  return { files, dirs };
}

const inside = (rel, dir) => rel === dir || rel.startsWith(dir + "/");
const isTop = rel => !rel.includes("/");

// Does a code file (relative path `from`, text `text`) mention the folder
// `dir` in a path? Relative paths are resolved and must land in it; any other
// string with the folder's name as one of its path parts counts too (a path
// put together with path.join(__dirname, "test")). Web addresses never count.
function mentions(text, from, dir) {
  const name = dir.slice(dir.lastIndexOf("/") + 1);
  if (!text.includes(name)) return false;
  const literal = /(["'`])([^"'`\r\n]{1,400}?)\1/g;
  let m;
  while ((m = literal.exec(text))) {
    const s = m[2];
    if (!s.includes(name) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith("//")) continue;
    const parts = s.split(/[\\/]/);
    if (!parts.includes(name)) continue;
    if (s.startsWith("./") || s.startsWith("../")) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), s));
      if (inside(target, dir)) return true;
      continue;
    }
    // A bare name counts only where the file builds paths from its own folder.
    if (parts.length === 1 && !/__dirname|import\.meta/.test(text)) continue;
    return true;
  }
  return false;
}

/**
 * Plan one npm package.
 *
 * @param {string} dir   the package folder
 * @param {object} [pkg] its package.json (read when not given)
 * @returns {{
 *   keep: {rel: string, bytes: number}[],
 *   pruned: {rel: string, bytes: number, why: string}[],
 *   keptDirs: {dir: string, why: string}[]
 * }}  paths relative to the package, "/"-separated; `keptDirs` are the
 *     test/doc-named folders that stay, and why
 */
export function planPackage(dir, pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))) {
  const { files, dirs } = listPackage(dir);
  const entries = entryPoints(pkg);
  const licenceTarget = seeLicenceIn(pkg);
  const named = new Set((Array.isArray(pkg?.files) ? pkg.files : []).filter(f => typeof f === "string" && !/[*?{[]/.test(f)).map(clean));

  // A wildcard export ("./dist/*") protects the folder it names and the ones
  // above it, not every folder below: nobody loads dist/examples through it.
  const holdsEntry = d => [...entries.files].some(f => inside(f, d)) || [...entries.prefixes].some(p => inside(p, d));
  // Candidate folders, outermost first; a folder inside another goes (or
  // stays) with it.
  const byName = dirs
    .filter(d => DIR_NAMES.has(d.slice(d.lastIndexOf("/") + 1).toLowerCase()))
    .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const outermost = byName.filter((d, i) => !byName.slice(0, i).some(o => inside(d, o)));
  const keptDirs = [];
  let candidates = [];
  for (const d of outermost) {
    if (holdsEntry(d)) keptDirs.push({ dir: d, why: "an entry point is in it" });
    else if (named.has(d)) keptDirs.push({ dir: d, why: "package.json \"files\" names it" });
    else candidates.push(d);
  }

  // Keep a candidate that code outside every remaining candidate mentions;
  // what it then brings back can save another, so repeat until nothing moves.
  const texts = new Map();
  const textOf = rel => {
    if (!texts.has(rel)) texts.set(rel, fs.readFileSync(path.join(dir, rel), "utf8"));
    return texts.get(rel);
  };
  for (let moved = true; moved;) {
    moved = false;
    const code = files.filter(f => CODE.test(f.rel) && !(isTop(f.rel) && TOOL_CONFIG.test(f.rel)) && !candidates.some(c => inside(f.rel, c)));
    for (const c of [...candidates]) {
      const by = code.find(f => mentions(textOf(f.rel), f.rel, c));
      if (by) {
        candidates = candidates.filter(x => x !== c);
        keptDirs.push({ dir: c, why: `${by.rel} refers to it` });
        moved = true;
      }
    }
  }
  keptDirs.sort((a, b) => (a.dir < b.dir ? -1 : 1));

  const keep = [];
  const pruned = [];
  for (const f of files) {
    const name = f.rel.slice(f.rel.lastIndexOf("/") + 1);
    const top = isTop(f.rel);
    const protectedFile = isLicenceFile(name) || f.rel === licenceTarget || entries.files.has(f.rel);
    let why = "";
    if (!protectedFile) {
      const inDir = candidates.find(c => inside(f.rel, c));
      if (inDir) why = `in ${inDir}/`;
      else if (name === "package.json") why = "";
      else if (DECLARATION.test(name)) why = "type declarations";
      else if (SOURCE_MAP.test(name)) why = "source map";
      else if (TYPESCRIPT.test(name)) why = "TypeScript source";
      else if (BUILD_INFO.test(name)) why = "TypeScript build info";
      else if (top && MARKDOWN.test(name)) why = "the package's documents";
      else if (TOOL_FILES.test(name) || (top && TOOL_CONFIG.test(name))) why = "tool settings";
    }
    if (why) pruned.push({ ...f, why });
    else keep.push(f);
  }
  return { keep, pruned, keptDirs };
}
