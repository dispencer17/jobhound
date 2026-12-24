// The installer's own hooks (src-tauri/nsis/installer-hooks.nsh). Tauri's
// installer copies the new version's files over the old ones, and an update
// (/UPDATE, how the shell runs it) never uninstalls first, so a file the old
// version shipped and the new one does not would stay in server\. Node loads
// a nested node_modules copy before a hoisted one, so such a leftover could
// be what the new server runs. The hook removes the old server folder before
// the copy, once nothing runs from it. Read as text here;
// scripts/verify-update.mjs proves it on two installed test builds (a file
// only the old one shipped is gone after the update).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TAURI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const conf = JSON.parse(fs.readFileSync(path.join(TAURI, "tauri.conf.json"), "utf8"));
const hooksRel = conf.bundle?.windows?.nsis?.installerHooks;
const hooks = hooksRel && fs.existsSync(path.join(TAURI, hooksRel)) ? fs.readFileSync(path.join(TAURI, hooksRel), "utf8") : "";
// The script without its comments.
const code = hooks.split("\n").map(l => l.replace(/(^|\s);.*$/, "").trimEnd()).filter(Boolean).join("\n");
const macro = name => code.match(new RegExp(`^!macro ${name}\\n([\\s\\S]*?)^!macroend$`, "m"))?.[1] ?? "";

test("tauri.conf.json names the installer's hooks, and the file is there", () => {
  assert.equal(typeof hooksRel, "string", "bundle.windows.nsis.installerHooks");
  assert.ok(hooks.length > 0, `${hooksRel} is missing or empty`);
  // The resources the hook clears are the stage, installed as server\.
  assert.deepEqual(Object.values(conf.bundle.resources), ["server/"]);
});

test("before the copy, the installer removes the old server folder whole", () => {
  const pre = macro("NSIS_HOOK_PREINSTALL");
  assert.ok(pre, "NSIS_HOOK_PREINSTALL is defined");
  assert.match(pre, /RMDir \/r "\$INSTDIR\\server"/);
  // Only that folder: never the install folder itself, nor anything above it.
  for (const m of pre.matchAll(/RMDir(?: \/r)? "([^"]+)"/g)) assert.equal(m[1], "$INSTDIR\\server", m[0]);
});

test("...but only once nothing runs from it: the program is closed first, and node.exe must be deletable", () => {
  const pre = macro("NSIS_HOOK_PREINSTALL");
  const lines = pre.split("\n").map(l => l.trim());
  const at = re => lines.findIndex(l => re.test(l));
  const closed = at(/^!insertmacro CheckIfAppIsRunning "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe" "\$\{PRODUCTNAME\}"$/);
  const deleted = at(/^Delete "\$INSTDIR\\server\\node\.exe"$/);
  const removed = at(/^RMDir \/r "\$INSTDIR\\server"$/);
  assert.ok(closed >= 0, "Tauri's own check closes (or asks to close) the program first");
  assert.ok(deleted > closed, "then a running node.exe, which cannot be deleted, is looked for");
  assert.ok(removed > deleted, "and only after that is the folder removed");
  // The removal sits in the branch where node.exe is gone.
  const branch = lines.slice(0, removed).reverse().find(l => /^\$\{(If|Else|ElseIf)/.test(l));
  assert.equal(branch, "${Else}", "RMDir /r runs only when node.exe is gone");
  assert.match(pre, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\server\\node\.exe"/);
  // It waits a while for a server that is still ending, then gives up rather than hang.
  assert.match(pre, /Sleep \d+/);
  assert.match(pre, /\$\{Break\}/);
});

test("the hook keeps the registers it uses", () => {
  const pre = macro("NSIS_HOOK_PREINSTALL");
  const used = new Set([...pre.matchAll(/\$(R?\d)\b/g)].map(m => m[1]));
  for (const r of used) {
    assert.match(pre, new RegExp(`Push \\$${r}\\b`), `$${r} is saved`);
    assert.match(pre, new RegExp(`Pop \\$${r}\\b`), `$${r} is given back`);
  }
});
