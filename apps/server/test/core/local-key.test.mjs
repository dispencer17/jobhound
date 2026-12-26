// core/local-key.mjs: <data folder>/local-key.json, the secret that tells this
// account's browsers and programs from another account's on the same
// computer. The file is made once and kept; the browser's pass and a
// program's header are made from it and checked against it.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";

import {
  KEY_FILE, PASS_LIFE_S, HEADER_LIFE_S, createLocalKey, isLocalKey, readKeyFile, parseKeyText, keyHeaderFor,
  keyIdFor, cookieValueFor, pageTokenFor, headerValueFor
} from "../../src/core/local-key.mjs";
import { createRunFile, runIdFor, readRunFile } from "../../src/core/runfile.mjs";

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const newDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "jh-key-")); dirs.push(d); return d; };

const K = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const OTHER = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100";
const RUN = "7f662c706fbb69bae69fb2857121b7fa41a973ad61bae01604a0fbdc885711b4";
const NOW_S = 1797508800;     // 2026-12-17 12:00 UTC
const DAY = 86_400;
const mac = (key, text) => crypto.createHmac("sha256", Buffer.from(key, "hex")).update(text, "ascii").digest("hex");

/** A data folder with a key file holding `key` (64 hex), as Job Hound writes it. */
function folderWith(key = K) {
  const root = newDir();
  fs.writeFileSync(path.join(root, KEY_FILE), JSON.stringify({ v: 1, key, note: "x" }));
  return root;
}

/** A key read from a folder holding K, on a clock the test moves. */
function keyed({ key = K, nowS = NOW_S } = {}) {
  const clock = { ms: nowS * 1000 };
  const logged = [];
  const root = folderWith(key);
  const k = createLocalKey({ root, log: l => logged.push(String(l)), clock: () => clock.ms });
  return { k, clock, logged, root };
}

describe("the key file", () => {
  test("a new data folder gets one: v 1, 64 hex digits of new random key, and the note; made 'new'", () => {
    const root = newDir();
    const logged = [];
    const k = createLocalKey({ root, log: l => logged.push(l) });
    assert.equal(k.made, "new");
    const text = fs.readFileSync(path.join(root, KEY_FILE), "utf8");
    const saved = JSON.parse(text);
    assert.deepEqual(Object.keys(saved), ["v", "key", "note"]);
    assert.equal(saved.v, 1);
    assert.match(saved.key, /^[0-9a-f]{64}$/);
    assert.equal(saved.note, "Job Hound's key for this data folder. Anyone who can read this file can use this Job Hound as you. Do not share it.");
    assert.ok(Buffer.byteLength(text) < 400);
    assert.equal(k.id(), keyIdFor(saved.key));
    assert.deepEqual(logged, [], "a new key in a new folder needs no line");
    // Another folder, another key.
    assert.notEqual(createLocalKey({ root: newDir() }).id(), k.id());
  });

  test("on macOS and Linux only its owner may read it (0600)", { skip: process.platform === "win32" && "Windows: the user's own AppData folder keeps other accounts out" }, () => {
    const root = newDir();
    createLocalKey({ root });
    assert.equal(fs.statSync(path.join(root, KEY_FILE)).mode & 0o777, 0o600);
  });

  test("kept across restarts: the next start reads the same key ('read')", () => {
    const root = newDir();
    const first = createLocalKey({ root });
    const before = fs.readFileSync(path.join(root, KEY_FILE), "utf8");
    const second = createLocalKey({ root });
    assert.equal(second.made, "read");
    assert.equal(second.id(), first.id());
    assert.equal(fs.readFileSync(path.join(root, KEY_FILE), "utf8"), before);
    // A pass made by the first is good to the second.
    const pass = first.passFor(4100);
    assert.equal(second.cookieOk(pass.setCookie.split(";")[0], 4100), true);
    assert.equal(second.tokenOk([pass.page], 4100), true);
  });

  test("a damaged file is replaced by a new key, with a line saying what that means ('replaced')", () => {
    for (const damaged of ["", "{", "null", JSON.stringify({ v: 2, key: K }), JSON.stringify({ v: 1, key: K.toUpperCase() }), "x".repeat(70_000), JSON.stringify({ v: 1, key: K, pad: "x".repeat(66_000) })]) {
      const root = newDir();
      fs.writeFileSync(path.join(root, KEY_FILE), damaged);
      const logged = [];
      const k = createLocalKey({ root, log: l => logged.push(l) });
      assert.equal(k.made, "replaced", damaged.slice(0, 40));
      assert.deepEqual(logged, ["local-key.json was damaged, so Job Hound made a new key. Each browser has to be opened from Job Hound again, and each paired device paired again."]);
      const now = readKeyFile(root);
      assert.ok(now && now.length === 32);
      assert.equal(keyIdFor(now), k.id());
      assert.deepEqual(fs.readdirSync(root), [KEY_FILE], "no temporary file is left beside it");
    }
  });

  test("a key file it cannot read stops the start with a sentence (here: a folder named local-key.json)", () => {
    const root = newDir();
    fs.mkdirSync(path.join(root, KEY_FILE));
    assert.throws(() => createLocalKey({ root }), err => {
      assert.match(err.message, /^Job Hound could not read its key file .*local-key\.json \(EISDIR\)\. A folder has that name: move it out of the data folder, and Job Hound makes a new key\.$/);
      return true;
    });
  });

  test("a key file that cannot be written says what to do about what went wrong", t => {
    const cases = {
      ENOSPC: /\(ENOSPC\)\. The disk is full: free some space, then start Job Hound again\.$/,
      EROFS: /\(EROFS\)\. The drive is read-only: start Job Hound with a data folder it can write to \(--data-dir\)\.$/,
      EACCES: /\(EACCES\)\. Check that the data folder belongs to the account that runs Job Hound\.$/,
      EPERM: /\(EPERM\)\. Check that the data folder belongs to the account that runs Job Hound\.$/,
      EIO: /\(EIO\)\. Check that the account that runs Job Hound can read and write the data folder, then start it again\.$/
    };
    for (const [code, said] of Object.entries(cases)) {
      const root = newDir();
      const write = t.mock.method(fs, "writeFileSync", () => { throw Object.assign(new Error(code), { code }); });
      try {
        assert.throws(() => createLocalKey({ root }), err => {
          assert.match(err.message, /^Job Hound could not write its key file .*local-key\.json /);
          assert.match(err.message, said);
          return true;
        });
      } finally { write.mock.restore(); }
    }
  });

  test("a key file another account owns stops the start (macOS and Linux rule, the account injected)", () => {
    const root = folderWith();
    const owner = fs.statSync(path.join(root, KEY_FILE)).uid;
    assert.throws(() => createLocalKey({ root, platform: "linux", uid: owner + 1 }),
      new RegExp(`^Error: local-key\\.json in ${root.replace(/[\\.]/g, "\\$&")} belongs to another account\\. Job Hound will not use a key another account could have chosen\\.$`));
    // The owner itself is fine, and Windows does not look.
    assert.equal(createLocalKey({ root, platform: "linux", uid: owner }).made, "read");
    assert.equal(createLocalKey({ root, platform: "win32", uid: owner + 1 }).made, "read");
  });

  test("a key file others may read is made private again, with one line (macOS and Linux rule)", () => {
    const root = folderWith();
    const file = path.join(root, KEY_FILE);
    fs.chmodSync(file, 0o644);
    const logged = [];
    const uid = fs.statSync(file).uid;
    const k = createLocalKey({ root, platform: "linux", uid, log: l => logged.push(l) });
    assert.equal(k.made, "read");
    assert.equal(logged.length, 1, logged.join("\n"));
    assert.match(logged[0], /^local-key\.json could be read by other accounts on this computer, so Job Hound made it private\.$/);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  test("the key is read once: deleting or changing the file while it runs changes nothing until the next start", () => {
    const { k, root } = keyed();
    const pass = k.passFor(4100);
    fs.rmSync(path.join(root, KEY_FILE));
    assert.equal(k.cookieOk(pass.setCookie.split(";")[0], 4100), true);
    assert.equal(k.id(), keyIdFor(K));
    fs.writeFileSync(path.join(root, KEY_FILE), JSON.stringify({ v: 1, key: OTHER }));
    assert.equal(k.tokenOk([pass.page], 4100), true);
    // The next start reads what is there now.
    assert.equal(createLocalKey({ root }).id(), keyIdFor(OTHER));
  });

  test("two starts racing on a new folder: one makes it, the other reads it", () => {
    const root = newDir();
    // The second finds the file made between its look and its write.
    const realWrite = fs.writeFileSync;
    let raced = false;
    fs.writeFileSync = (file, ...rest) => {
      if (!raced && String(file).endsWith(KEY_FILE)) {
        raced = true;
        realWrite(file, JSON.stringify({ v: 1, key: OTHER }));
      }
      return realWrite(file, ...rest);
    };
    let k;
    try { k = createLocalKey({ root }); }
    finally { fs.writeFileSync = realWrite; }
    assert.equal(raced, true);
    assert.equal(k.made, "read");
    assert.equal(k.id(), keyIdFor(OTHER));
  });
});

describe("reading the key file", () => {
  test("a byte order mark and unknown fields are ignored; anything else that is not the format is no key", () => {
    assert.deepEqual(parseKeyText(`\ufeff${JSON.stringify({ v: 1, key: K })}`), Buffer.from(K, "hex"));
    assert.deepEqual(parseKeyText(JSON.stringify({ extra: [1], key: K, v: 1 })), Buffer.from(K, "hex"));
    assert.deepEqual(parseKeyText(Buffer.from(JSON.stringify({ v: 1, key: K }))), Buffer.from(K, "hex"));
    for (const bad of ["", "[]", "1", JSON.stringify({ v: "1", key: K }), JSON.stringify({ v: 1, key: ` ${K}` }), JSON.stringify({ v: 1 }), undefined, null]) {
      assert.equal(parseKeyText(bad), null, String(bad));
    }
    assert.equal(parseKeyText(JSON.stringify({ v: 1, key: K, pad: "x".repeat(65_536) })), null, "over 64 KB is damaged");
  });

  test("readKeyFile never makes one", () => {
    const root = newDir();
    assert.equal(readKeyFile(root), null);
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(readKeyFile(folderWith()), Buffer.from(K, "hex"));
    assert.equal(readKeyFile(path.join(root, "not-there")), null);
  });
});

describe("the key object", () => {
  test("shows the key nowhere: no property, no JSON, no inspect output", () => {
    const { k } = keyed();
    const shown = [JSON.stringify(k), util.inspect(k, { showHidden: true, depth: 5, getters: true }), String(k), Object.keys(k).join(" "),
      Object.getOwnPropertyNames(k).map(n => { try { return String(k[n]); } catch { return ""; } }).join(" ")];
    for (const s of shown) assert.ok(!s.includes(K), s.slice(0, 200));
    assert.ok(Object.isFrozen(k));
  });

  test("isLocalKey knows only what createLocalKey made", () => {
    const { k } = keyed();
    assert.equal(isLocalKey(k), true);
    const fake = { made: "read", id: () => "00000000", cookieName: () => "x", passFor: () => ({}), cookieOk: () => true, tokenOk: () => true, headerOk: () => true };
    for (const other of [fake, { ...k }, Object.create(k), null, undefined, 1, "key"]) assert.equal(isLocalKey(other), false);
  });
});

describe("the browser's pass", () => {
  test("passFor: the cookie and the page token, both born now, in the exact shapes", () => {
    const { k } = keyed();
    const id = keyIdFor(K);
    assert.equal(id, "2f438455");
    assert.equal(k.cookieName(8787), "jh_local_8787_2f438455");
    const pass = k.passFor(8787);
    assert.equal(pass.setCookie, "jh_local_8787_2f438455=1.1797508800.450fc837a32fa79ed556b6d1aacde699aeb78832044d9d90a169367c2d386765; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000");
    assert.equal(pass.page, "1.2f438455.1797508800.64068512fea5909a6ddb6b63d17e230c344cc33952bd43cf5fca9bafb81b4e25");
    assert.deepEqual(Object.keys(pass).sort(), ["page", "setCookie"]);
  });

  test("the cookie: every value of its name is read; one valid one is enough, for this port only", () => {
    const { k } = keyed();
    const good = `jh_local_4100_${keyIdFor(K)}=${cookieValueFor(K, 4100, NOW_S)}`;
    assert.equal(k.cookieOk(good, 4100), true);
    assert.equal(k.cookieOk(`theme=dark; ${good}; other=1`, 4100), true);
    assert.equal(k.cookieOk(good, 4101), false, "another port");
    assert.equal(k.cookieOk(`jh_local_4101_${keyIdFor(K)}=${cookieValueFor(K, 4101, NOW_S)}`, 4100), false, "the cookie made for another port");
    // A hundred values of the same name sent before it (another program's
    // cookies with longer paths come first) do not hide it.
    const junk = Array.from({ length: 100 }, (_, i) => `jh_local_4100_${keyIdFor(K)}=1.${NOW_S}.${crypto.createHash("sha256").update(String(i)).digest("hex")}`);
    assert.equal(k.cookieOk([...junk, good].join("; "), 4100), true);
    assert.equal(k.cookieOk(junk.join("; "), 4100), false);
    for (const bad of [undefined, null, "", "jh_local_4100", `${good}0`, good.toUpperCase(), good.replace("=1.", "=2."), `jh_local_4100_${keyIdFor(K)}=1.0${NOW_S}.${"0".repeat(64)}`]) {
      assert.equal(k.cookieOk(bad, 4100), false, String(bad));
    }
  });

  test("the cookie and the token from another key are refused", () => {
    const { k } = keyed();
    const name = `jh_local_4100_${keyIdFor(K)}`;
    assert.equal(k.cookieOk(`${name}=${cookieValueFor(OTHER, 4100, NOW_S)}`, 4100), false);
    assert.equal(k.tokenOk([pageTokenFor(OTHER, 4100, NOW_S)], 4100), false, "its id is another key's");
    // A token with this key's id but another key's mac.
    const forged = `1.${keyIdFor(K)}.${NOW_S}.${mac(OTHER, `job-hound page 1|4100|${NOW_S}`)}`;
    assert.equal(k.tokenOk([forged], 4100), false);
  });

  test("a pass lives 30 days either side of when it was made, and not a second more", () => {
    assert.equal(PASS_LIFE_S, 2_592_000);
    const { k } = keyed();
    const name = `jh_local_4100_${keyIdFor(K)}`;
    const ok = born => k.cookieOk(`${name}=${cookieValueFor(K, 4100, born)}`, 4100) && k.tokenOk([pageTokenFor(K, 4100, born)], 4100);
    assert.equal(ok(NOW_S - 30 * DAY), true, "exactly 30 days old");
    assert.equal(ok(NOW_S - 30 * DAY - 1), false, "30 days and a second old");
    assert.equal(ok(NOW_S + 29 * DAY), true, "29 days ahead: a clock set back after it was made");
    assert.equal(ok(NOW_S + 30 * DAY), true);
    assert.equal(ok(NOW_S + 30 * DAY + 1), false);
    assert.equal(k.cookieOk(`${name}=${cookieValueFor(K, 4100, 0)}`, 4100), false, "born at 0");
  });

  test("page tokens: any one of the first four, of this key's id, for this port", () => {
    const { k } = keyed();
    const good = pageTokenFor(K, 4100, NOW_S);
    const otherId = pageTokenFor(OTHER, 4100, NOW_S);
    const otherPort = pageTokenFor(K, 4101, NOW_S);
    assert.equal(k.tokenOk([good], 4100), true);
    assert.equal(k.tokenOk([otherId, good], 4100), true, "another data folder's token is skipped");
    assert.equal(k.tokenOk([otherId, otherPort, "junk", good], 4100), true);
    assert.equal(k.tokenOk([otherId, otherPort, "junk", "x", good], 4100), false, "only the first four are read");
    assert.equal(k.tokenOk([otherPort], 4100), false);
    for (const bad of [[], undefined, null, "not a list", [good.toUpperCase()], [`${good} `], [good.replace(/^1\./, "2.")]]) {
      assert.equal(k.tokenOk(bad, 4100), false, JSON.stringify(bad));
    }
  });

  test("the clock is the one given (the computer's own by default), never the app's", () => {
    const { k, clock } = keyed();
    const pass = k.passFor(4100);
    clock.ms += (30 * DAY + 1) * 1000;
    assert.equal(k.tokenOk([pass.page], 4100), false);
    // With no clock given, the real one: a pass made now is good now.
    const real = createLocalKey({ root: folderWith() });
    const p = real.passFor(4100);
    assert.equal(real.cookieOk(p.setCookie.split(";")[0], 4100) && real.tokenOk([p.page], 4100), true);
    const born = Number(p.page.split(".")[2]);
    assert.ok(Math.abs(born - Date.now() / 1000) < 5, `born ${born}`);
  });
});

describe("a program's header", () => {
  test("bound to the port, two minutes either side of now, and this run of the server", () => {
    assert.equal(HEADER_LIFE_S, 120);
    const { k } = keyed();
    const h = (seconds, port = 4100, run = RUN) => headerValueFor(K, port, seconds, run);
    assert.equal(k.headerOk(h(NOW_S), 4100, RUN), true);
    assert.equal(k.headerOk(h(NOW_S - 120), 4100, RUN), true);
    assert.equal(k.headerOk(h(NOW_S + 120), 4100, RUN), true);
    assert.equal(k.headerOk(h(NOW_S - 121), 4100, RUN), false, "two minutes and a second old");
    assert.equal(k.headerOk(h(NOW_S + 121), 4100, RUN), false, "from the future");
    assert.equal(k.headerOk(h(NOW_S, 4101), 4100, RUN), false, "for another port");
    const previousRun = runIdFor("00".repeat(32));
    assert.equal(k.headerOk(h(NOW_S, 4100, previousRun), 4100, RUN), false, "made for another run");
    assert.equal(k.headerOk(headerValueFor(OTHER, 4100, NOW_S, RUN), 4100, RUN), false, "made with another key");
    assert.equal(k.headerOk(h(NOW_S), 4100, null), false, "a server without a run id accepts none");
    for (const bad of [undefined, "", `${h(NOW_S)} `, h(NOW_S).toUpperCase(), `${h(NOW_S)}, ${h(NOW_S)}`]) {
      assert.equal(k.headerOk(bad, 4100, RUN), false, String(bad));
    }
  });

  test("keyHeaderFor reads the key and run.json from the data folder, and says plainly when it cannot", async () => {
    const root = newDir();
    assert.throws(() => keyHeaderFor(root, 4100), new RegExp(`^Error: Job Hound's key file is missing or damaged in ${root.replace(/[\\.]/g, "\\$&")}\\. Start Job Hound once, then try again\\.$`));
    const k = createLocalKey({ root });
    assert.throws(() => keyHeaderFor(root, 4100), /^Error: Job Hound is not running on port 4100 for this data folder \(run\.json names none\)\.$/);
    const claim = createRunFile(root);
    await claim.write(4100);
    assert.throws(() => keyHeaderFor(root, 4101), /^Error: Job Hound is not running on port 4101 for this data folder \(run\.json names 4100\)\.$/);
    const headers = keyHeaderFor(root, 4100);
    assert.deepEqual(Object.keys(headers), ["X-Job-Hound-Local"]);
    assert.equal(k.headerOk(headers["X-Job-Hound-Local"], 4100, claim.runId()), true);
    assert.equal(runIdFor(readRunFile(root).secret), claim.runId());
    // On a clock given to it.
    const old = keyHeaderFor(root, 4100, { clock: () => Date.now() - 121_000 });
    assert.equal(k.headerOk(old["X-Job-Hound-Local"], 4100, claim.runId()), false);
    claim.remove();
  });
});
