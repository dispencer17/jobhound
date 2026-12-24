// The secure default, held by reading the source: the real server always
// builds its auth on the data folder's key, and the one stand-in for auth
// (core-helpers.mjs fakeAuth) never leaves the server's tests.
//
// createApp takes opts.auth so that tests can say who is asking without a
// key. If a program ever handed it in, or built its own handler, or used the
// stand-in, every caller on this computer could be trusted again. The
// behaviour is tested elsewhere (core-app, core-index, auth-classify); this
// test fails the moment the wiring that keeps it so is changed.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const SERVER_SRC = path.join(REPO, "apps", "server", "src");
const SERVER_TEST = path.join(REPO, "apps", "server", "test");
// Not source: installed packages, and the desktop app's copies of the server
// made by its build.
const SKIP = [
  path.join(REPO, "apps", "desktop", "src-tauri", "target"),
  path.join(REPO, "apps", "desktop", "staged")
];

const rel = file => path.relative(REPO, file).split(path.sep).join("/");
const inside = (dir, file) => { const r = path.relative(dir, file); return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); };

function scripts(dir) {
  const found = [];
  const walk = d => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name.startsWith(".") || SKIP.some(s => full === s)) continue;
        walk(full);
      } else if (/\.(mjs|cjs|js)$/.test(e.name)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

// The text of each call `name(...)` in `source`, brackets balanced (strings
// with brackets in them are rare enough in these files not to matter).
function calls(source, name) {
  const out = [];
  const re = new RegExp(`(?<![\\w.$])${name}\\s*\\(`, "g");
  for (let m; (m = re.exec(source));) {
    let depth = 0, i = m.index + m[0].length - 1;
    for (; i < source.length; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")" && --depth === 0) break;
    }
    out.push(source.slice(m.index, i + 1));
  }
  return out;
}

const SCANNED = [...scripts(path.join(REPO, "apps")), ...scripts(path.join(REPO, "tools"))];

describe("the secure default", () => {
  test("index.mjs hands createApp neither auth nor a key", () => {
    const source = fs.readFileSync(path.join(SERVER_SRC, "index.mjs"), "utf8");
    const run = source.slice(source.indexOf("export async function run("));
    const made = calls(run, "create");
    assert.equal(made.length, 1, made.join("\n---\n"));
    assert.doesNotMatch(made[0], /\bauth\b/);
    assert.doesNotMatch(made[0], /\blocalKey\b/);
    // What it does hand in comes from the run file, and the options parsed from the command line.
    assert.match(made[0], /proof: claim\.prove/);
    assert.match(made[0], /openMac: claim\.openMac/);
    assert.match(made[0], /runId:/);
  });

  test("under apps/server/src only app.mjs builds the request handler", () => {
    const builders = [];
    for (const file of scripts(SERVER_SRC)) {
      const source = fs.readFileSync(file, "utf8");
      for (const call of calls(source, "createHandler")) {
        if (/^createHandler\s*\(ctx, \{ auth, remoteRoutes, webRoot, closing \} = \{\}\)$/.test(call)) continue;      // its own definition
        builders.push(rel(file));
      }
    }
    assert.deepEqual(builders, ["apps/server/src/app.mjs"]);
  });

  test("no program passes auth to createApp: only the server's tests may", () => {
    const passing = [];
    for (const file of SCANNED) {
      if (inside(SERVER_TEST, file)) continue;
      const source = fs.readFileSync(file, "utf8");
      for (const call of calls(source, "createApp")) {
        if (call.startsWith("createApp(opts = {})")) continue;       // its own definition
        if (/\bauth\s*[:,}]/.test(call)) passing.push(`${rel(file)}: ${call.slice(0, 80)}`);
      }
    }
    assert.deepEqual(passing, []);
  });

  test("createApp builds the real auth whenever none is handed in, and reads no key from its options", () => {
    const source = fs.readFileSync(path.join(SERVER_SRC, "app.mjs"), "utf8");
    assert.match(source, /const auth = opts\.auth \|\| \(await import\("\.\/http\/auth\.mjs"\)\)\.createAuth\(\{\s*store, now, log, localKey,/);
    assert.match(source, /const localKey = createLocalKey\(\{ root: paths\.root, log \}\);/);
    assert.doesNotMatch(source, /opts\.localKey/);
  });

  test("the stand-in for auth is used only by the server's own tests", () => {
    const users = SCANNED.filter(file => /\bfakeAuth\b/.test(fs.readFileSync(file, "utf8"))).filter(file => !inside(SERVER_TEST, file));
    assert.deepEqual(users.map(rel), []);
    // And it is still there to be found (the scan works).
    assert.ok(SCANNED.some(file => rel(file) === "apps/server/test/http/core-helpers.mjs"));
  });

  test("no environment variable carries a key, a header or a token", () => {
    // The server hands its environment to every AI program it starts. Nothing
    // in the server reads the key's values from the environment, either.
    for (const file of scripts(SERVER_SRC)) {
      const source = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(source, /process\.env\.[A-Z_]*(KEY|TOKEN|PASS|TICKET|LOCAL)\b/, rel(file));
      assert.doesNotMatch(source, /env\.JOB_HOUND_(KEY|LOCAL|PAGE|TICKET|PASS)/, rel(file));
    }
  });
});
