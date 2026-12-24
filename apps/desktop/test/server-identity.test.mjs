// "Is the Job Hound server on this port ours?" has two sides that must agree:
// the server writes <data folder>/run.json and proves it uses that folder
// (apps/server/src/core/paths.mjs, core/runfile.mjs, index.mjs), and the shell
// works out the same data folder, reads that file and checks the proof
// (src-tauri/src/datadir.rs, runfile.rs). Both are tested against one set of
// answers, test/fixtures/server-identity.json: the server's side here, the
// shell's in `cargo test`. These lines also keep the shell's tests reading that
// file, and the exit code and file name the two share equal. The same file
// holds the per-account key's vectors (its localKey section): the key file,
// the browser's pass, a program's header and the open ticket.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolvePaths } from "../../server/src/core/paths.mjs";
import { proofFor, runIdFor, openTicketFor, parseTicket, createTicketBook, RUN_FILE } from "../../server/src/core/runfile.mjs";
import {
  KEY_FILE, LOCAL_HEADER, createLocalKey, parseKeyText, readKeyFile, keyIdFor, cookieValueFor, pageTokenFor, headerValueFor
} from "../../server/src/core/local-key.mjs";
import { EXIT_ALREADY_RUNNING } from "../../server/src/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "server-identity.json"), "utf8"));
const SRC = path.join(HERE, "..", "src-tauri", "src");
const rust = name => fs.readFileSync(path.join(SRC, name), "utf8");

test("the server finds the data folder the fixture gives, for every platform", () => {
  let ran = 0;
  for (const c of FIXTURE.dataFolder) {
    // A relative folder resolves against the working folder: only the
    // platform this runs on can be asked that.
    if (c.cwd && c.platform !== process.platform) continue;
    const root = resolvePaths(undefined, { env: c.env, platform: c.platform, home: c.home }).root;
    assert.equal(root, c.expected.replace("<cwd>", process.cwd()), c.name);
    ran++;
  }
  assert.ok(ran >= FIXTURE.dataFolder.length - 2, `${ran} cases ran`);
  assert.ok(new Set(FIXTURE.dataFolder.map(c => c.platform)).size === 3, "Windows, macOS and Linux each have cases");
});

test("the server's proofs are the fixture's, and a malformed nonce gets none", () => {
  assert.ok(FIXTURE.proofs.length >= 3);
  for (const p of FIXTURE.proofs) assert.equal(proofFor(p.secret, p.nonce), p.proof, p.nonce);
  for (const bad of FIXTURE.badNonces) assert.equal(proofFor(FIXTURE.proofs[0].secret, bad), null, JSON.stringify(bad));
});

// The per-account key: the file, the browser's pass, a program's header and
// the open ticket. The shell makes the header and the ticket and reads the
// file; the server checks all of them.
const LK = FIXTURE.localKey;

test("the key's id and the run id are the fixture's", () => {
  assert.ok(LK.keys.length >= 2 && LK.runIds.length >= 2);
  for (const k of LK.keys) assert.equal(keyIdFor(k.key), k.id, k.key);
  for (const r of LK.runIds) assert.equal(runIdFor(r.secret), r.run, r.secret);
});

test("the server reads every valid key file the fixture gives, and no damaged one, from text and from disk", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-identity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.ok(LK.validFiles.length >= 3 && LK.damagedFiles.length >= 10);
  for (const c of LK.validFiles) {
    assert.deepEqual(parseKeyText(c.text), Buffer.from(c.key, "hex"), c.name);
    fs.writeFileSync(path.join(dir, KEY_FILE), c.text);
    assert.deepEqual(readKeyFile(dir), Buffer.from(c.key, "hex"), `${c.name} (from disk)`);
    assert.equal(createLocalKey({ root: dir, platform: "win32" }).made, "read", c.name);
  }
  for (const c of LK.damagedFiles) {
    assert.equal(parseKeyText(c.text), null, c.name);
    fs.writeFileSync(path.join(dir, KEY_FILE), c.text);
    assert.equal(readKeyFile(dir), null, `${c.name} (from disk)`);
  }
  // Over 64 KB is damaged whatever it holds.
  const big = JSON.stringify({ v: 1, key: LK.keys[0].key, pad: "x".repeat(65_536) });
  assert.equal(parseKeyText(big), null);
});

test("the server makes the fixture's cookies, page tokens and headers, and accepts them on their own clock", () => {
  for (const c of LK.cookies) {
    assert.equal(`jh_local_${c.port}_${keyIdFor(c.key)}`, c.name);
    assert.equal(cookieValueFor(c.key, c.port, c.born), c.value, `${c.port} ${c.born}`);
  }
  for (const c of LK.pageTokens) assert.equal(pageTokenFor(c.key, c.port, c.born), c.token, `${c.port} ${c.born}`);
  for (const c of LK.headers) {
    assert.equal(runIdFor(c.secret), c.run);
    assert.equal(headerValueFor(c.key, c.port, c.seconds, c.run), c.value, `${c.port} ${c.seconds}`);
  }
  // The checks take what the makers made. A key object over the fixture's
  // first key, at the worked example's moment.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-identity-"));
  try {
    const first = LK.keys[0].key;
    fs.writeFileSync(path.join(dir, KEY_FILE), JSON.stringify({ v: 1, key: first }));
    for (const c of LK.cookies.filter(x => x.key === first)) {
      const k = createLocalKey({ root: dir, platform: "win32", clock: () => c.born * 1000 });
      assert.equal(k.cookieOk(`${c.name}=${c.value}`, c.port), true, c.value);
    }
    for (const c of LK.pageTokens.filter(x => x.key === first)) {
      const k = createLocalKey({ root: dir, platform: "win32", clock: () => c.born * 1000 });
      assert.equal(k.tokenOk([c.token], c.port), true, c.token);
    }
    for (const c of LK.headers.filter(x => x.key === first)) {
      const k = createLocalKey({ root: dir, platform: "win32", clock: () => c.seconds * 1000 });
      assert.equal(k.headerOk(c.value, c.port, c.run), true, c.value);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.equal(LOCAL_HEADER, "X-Job-Hound-Local");
});

test("the server makes the fixture's tickets, takes each once on its own clock, and refuses the bad ones by their shape", () => {
  for (const c of LK.tickets) {
    assert.equal(openTicketFor(c.secret, c.expires, c.nonce), c.ticket, c.ticket);
    assert.deepEqual(parseTicket(c.ticket), { expires: c.expires, nonce: c.nonce, mac: c.ticket.split(".")[3] });
    const book = createTicketBook({ mac: (e, n) => openTicketFor(c.secret, e, n)?.split(".")[3] ?? null, clock: () => c.expires - 60_000 });
    assert.deepEqual(book.redeem(c.ticket), { ok: true }, c.ticket);
    assert.deepEqual(book.redeem(c.ticket), { ok: false, why: "used" });
  }
  assert.ok(LK.badTickets.length >= 10);
  for (const bad of LK.badTickets) assert.equal(parseTicket(bad), null, JSON.stringify(bad));
});

test("the shell's own tests read the same fixture", () => {
  for (const file of ["datadir.rs", "runfile.rs", "localkey.rs"]) {
    assert.match(rust(file), /include_str!\("\.\.\/\.\.\/test\/fixtures\/server-identity\.json"\)/, file);
  }
  // datadir.rs runs the cases of the platform it is built for; runfile.rs every
  // proof and ticket; localkey.rs the key files, ids and headers.
  assert.match(rust("datadir.rs"), /fixture\["dataFolder"\]/);
  assert.match(rust("runfile.rs"), /fixture\["proofs"\]/);
  assert.match(rust("runfile.rs"), /\["localKey"\]/);
  assert.match(rust("localkey.rs"), /\["localKey"\]/);
});

test("the exit code of a refused second server and the run file's name are the same on both sides", () => {
  const code = /pub const EXIT_ALREADY_RUNNING: i32 = (\d+);/.exec(rust("runfile.rs"));
  assert.ok(code, "runfile.rs names EXIT_ALREADY_RUNNING");
  assert.equal(Number(code[1]), EXIT_ALREADY_RUNNING);
  const name = /pub const FILE_NAME: &str = "([^"]+)";/.exec(rust("runfile.rs"));
  assert.ok(name, "runfile.rs names FILE_NAME");
  assert.equal(name[1], RUN_FILE);
});

test("the shell reads the variables the server's rule reads, and starts the server where a relative folder resolves", () => {
  const datadir = rust("datadir.rs");
  for (const v of ["JOB_HOUND_DATA_DIR", "APPDATA", "XDG_DATA_HOME"]) assert.match(datadir, new RegExp(`"${v}"`), v);
  // None of them is taken from the server's environment.
  const server = rust("server.rs");
  const removed = /REMOVED_ENV: &\[&str\] = &\[([^\]]*)\]/.exec(server)?.[1] || "";
  for (const v of ["JOB_HOUND_DATA_DIR", "APPDATA", "USERPROFILE", "HOME", "XDG_DATA_HOME"]) assert.doesNotMatch(removed, new RegExp(`"${v}"`), v);
  // The server runs in its own folder; the shell resolves against that folder.
  assert.match(server, /\.current_dir\(dir\)/);
  assert.match(rust("shell.rs"), /datadir::for_server\(&cwd\)/);
});
