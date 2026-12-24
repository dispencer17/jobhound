import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

import { createDocuments } from "../../src/core/documents.mjs";

let dir;      // temp folder holding everything for one test
let root;     // the documents root inside it
let docs;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
  root = path.join(dir, "documents");
  docs = createDocuments(root);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const setMtime = (rel, iso) => {
  const when = new Date(iso);
  fs.utimesSync(docs.resolve(rel), when, when);
};

// Links need admin rights on some Windows setups; a junction never does.
function linkDir(target, link) {
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}
function tryLinkFile(target, link) {
  try { fs.symlinkSync(target, link, "file"); return true; }
  catch (err) { if (err.code === "EPERM" || err.code === "EACCES") return false; throw err; }
}

describe("createDocuments", () => {
  test("needs a root folder and does not create it until something is written", () => {
    assert.throws(() => createDocuments(""), /root/i);
    assert.throws(() => createDocuments(undefined), /root/i);
    assert.equal(fs.existsSync(root), false);
    assert.deepEqual(docs.list(), []);
    assert.equal(docs.stat("nothing.txt"), null);
    assert.equal(docs.remove("nothing.txt"), false);
    assert.equal(fs.existsSync(root), false);
    assert.equal(docs.root, path.resolve(root));
  });
});

describe("resolve — the path guard", () => {
  test("ordinary relative paths land inside the root", () => {
    assert.equal(docs.resolve("Resume v2.3.docx"), path.join(root, "Resume v2.3.docx"));
    assert.equal(docs.resolve("tailored/2026-12-08_acme_engineer/Resume.docx"),
      path.join(root, "tailored", "2026-12-08_acme_engineer", "Resume.docx"));
    assert.equal(docs.resolve("Résumé (final) #2 – Ünïcode.pdf"), path.join(root, "Résumé (final) #2 – Ünïcode.pdf"));
    assert.equal(docs.resolve(".hidden"), path.join(root, ".hidden"));
    assert.equal(docs.resolve("a..b/c...d.txt"), path.join(root, "a..b", "c...d.txt"));
    // Not decoded here, so this is just an odd file name, not a way up.
    assert.equal(docs.resolve("%2e%2e/x"), path.join(root, "%2e%2e", "x"));
    // Looks like a device name but is not one.
    assert.equal(docs.resolve("console.log"), path.join(root, "console.log"));
    assert.equal(docs.resolve("COM10.txt"), path.join(root, "COM10.txt"));
    assert.equal(docs.resolve("nulls/aux-notes.txt"), path.join(root, "nulls", "aux-notes.txt"));
  });

  const refused = {
    "empty or not text": ["", undefined, null, 5, {}, ["a"]],
    "parent-folder steps": ["..", "../x", "a/../b", "a/..", "../../etc/passwd", "tailored/../../secret", "a/../../b"],
    "current-folder steps": [".", "./a", "a/./b", "a/."],
    "absolute paths": ["/etc/passwd", "/", "/a", "//server/share/file"],
    "backslashes": ["..\\x", "a\\b", "a\\..\\..\\b", "\\\\server\\share\\x", "\\\\?\\C:\\Windows\\win.ini", "\\x", "a/b\\..\\c"],
    "drive letters and colons": ["C:", "C:foo", "C:/foo", "C:\\foo", "c:foo.txt", "a/C:foo", "file.txt:stream", "file.txt::$DATA", "http://x/y"],
    "NUL and control characters": ["a\0b", "a\0", "\0", "a\nb", "a\rb", "a\tb", "a\x1fb", "a\x7fb"],
    "reserved device names": ["CON", "con", "Con.txt", "PRN", "AUX", "NUL", "nul.docx", "NUL.tar.gz", "COM1", "com9.txt", "COM0",
      "LPT1", "lpt9.pdf", "LPT0", "COM\u00b9", "LPT\u00b3.txt", "CONIN$", "CONOUT$", "CLOCK$", "tailored/NUL", "aux/file.txt", "a/con .txt", "NUL .txt"],
    "trailing dots and spaces": ["a.", "a ", "a./b", "a /b", "dir/file.txt.", "dir/file.txt ", "a...", ". ", " "],
    "empty segments": ["a//b", "a/", "a/b/"],
    "characters Windows cannot store": ["a<b", "a>b", "a\"b", "a|b", "a?b", "a*b", "*.docx", "tailored/*"],
    "the store's own temp files": [".jh-tmp-abc", "tailored/.jh-tmp-123"],
    "absurd lengths": ["a".repeat(256), "a/".repeat(600) + "a"]
  };
  for (const [why, list] of Object.entries(refused)) {
    test(`refuses ${why}`, () => {
      for (const rel of list) {
        assert.throws(() => docs.resolve(rel), err => {
          assert.equal(err.code, "BAD_DOCUMENT_PATH", `wrong error for ${JSON.stringify(rel)}: ${err.message}`);
          assert.equal(err.status, 400);
          assert.ok(!err.message.includes(root), "the message must not leak the data folder");
          return true;
        }, `should refuse ${JSON.stringify(rel)}`);
      }
    });
  }

  test("every other method goes through the same guard", () => {
    for (const rel of ["../x", "C:foo", "a\\b", "NUL", "a\0b", "/abs"]) {
      assert.throws(() => docs.put(rel, Buffer.from("x")), { code: "BAD_DOCUMENT_PATH" });
      assert.throws(() => docs.get(rel), { code: "BAD_DOCUMENT_PATH" });
      assert.throws(() => docs.stat(rel), { code: "BAD_DOCUMENT_PATH" });
      assert.throws(() => docs.remove(rel), { code: "BAD_DOCUMENT_PATH" });
      assert.throws(() => docs.stream(rel), { code: "BAD_DOCUMENT_PATH" });
      assert.throws(() => docs.list(rel), { code: "BAD_DOCUMENT_PATH" });
    }
    assert.equal(fs.existsSync(path.join(dir, "x")), false);
  });

  test("a folder link that points outside the root is refused, for reads and for writes", () => {
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.mkdirSync(root, { recursive: true });
    linkDir(outside, path.join(root, "escape"));

    assert.throws(() => docs.resolve("escape/secret.txt"), { code: "BAD_DOCUMENT_PATH" });
    assert.throws(() => docs.get("escape/secret.txt"), { code: "BAD_DOCUMENT_PATH" });
    assert.throws(() => docs.put("escape/new.txt", Buffer.from("x")), { code: "BAD_DOCUMENT_PATH" });
    assert.throws(() => docs.put("escape/deeper/new.txt", Buffer.from("x")), { code: "BAD_DOCUMENT_PATH" });
    assert.throws(() => docs.remove("escape/secret.txt"), { code: "BAD_DOCUMENT_PATH" });
    assert.throws(() => docs.list("escape"), { code: "BAD_DOCUMENT_PATH" });
    assert.deepEqual(fs.readdirSync(outside), ["secret.txt"]);
    assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "secret");
    // The link itself is not offered in a listing either.
    assert.deepEqual(docs.list().map(f => f.name), []);
  });

  test("a folder link that stays inside the root is fine", () => {
    docs.put("real/file.txt", Buffer.from("hello"));
    linkDir(path.join(root, "real"), path.join(root, "alias"));
    assert.equal(docs.get("alias/file.txt").toString(), "hello");
  });

  test("a file link that points outside the root is refused", t => {
    const outside = path.join(dir, "secret.txt");
    fs.writeFileSync(outside, "secret");
    fs.mkdirSync(root, { recursive: true });
    if (!tryLinkFile(outside, path.join(root, "link.txt"))) return t.skip("this account may not create file links");
    assert.throws(() => docs.get("link.txt"), { code: "BAD_DOCUMENT_PATH" });
    assert.throws(() => docs.put("link.txt", Buffer.from("overwritten")), { code: "BAD_DOCUMENT_PATH" });
    assert.equal(fs.readFileSync(outside, "utf8"), "secret");
    assert.deepEqual(docs.list(), []);
  });

  test("a link whose target is missing is refused rather than followed on write", t => {
    fs.mkdirSync(root, { recursive: true });
    if (!tryLinkFile(path.join(dir, "not-there.txt"), path.join(root, "dangling.txt"))) return t.skip("this account may not create file links");
    assert.throws(() => docs.put("dangling.txt", Buffer.from("x")), { code: "BAD_DOCUMENT_PATH" });
    assert.equal(fs.existsSync(path.join(dir, "not-there.txt")), false);
  });

  test("the root itself may be reached through a link", () => {
    const real = path.join(dir, "real-root");
    fs.mkdirSync(real);
    const linked = path.join(dir, "linked-root");
    linkDir(real, linked);
    const viaLink = createDocuments(linked);
    viaLink.put("a/b.txt", Buffer.from("ok"));
    assert.equal(viaLink.get("a/b.txt").toString(), "ok");
    assert.equal(fs.readFileSync(path.join(real, "a", "b.txt"), "utf8"), "ok");
  });
});

describe("put / get / stat / stream", () => {
  test("put creates folders and returns the path and size; get returns the same bytes", () => {
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const res = docs.put("tailored/2026-12-08_acme_engineer/Resume.docx", bytes);
    assert.deepEqual(res, { path: "tailored/2026-12-08_acme_engineer/Resume.docx", size: 9 });
    const back = docs.get("tailored/2026-12-08_acme_engineer/Resume.docx");
    assert.ok(Buffer.isBuffer(back));
    assert.deepEqual(back, bytes);
  });

  test("put accepts a Uint8Array or a string, and refuses anything else", () => {
    assert.deepEqual(docs.put("a.bin", new Uint8Array([1, 2, 3])), { path: "a.bin", size: 3 });
    assert.deepEqual(docs.get("a.bin"), Buffer.from([1, 2, 3]));
    assert.deepEqual(docs.put("b.txt", "héllo"), { path: "b.txt", size: 6 });
    assert.equal(docs.get("b.txt").toString("utf8"), "héllo");
    assert.deepEqual(docs.put("empty.txt", Buffer.alloc(0)), { path: "empty.txt", size: 0 });
    for (const bad of [undefined, null, 5, { length: 3 }, [1, 2]]) {
      assert.throws(() => docs.put("c.bin", bad), /bytes|buffer/i);
    }
    assert.equal(docs.stat("c.bin"), null);
  });

  test("put replaces an existing file and leaves no temp file behind", () => {
    docs.put("Resume.docx", Buffer.from("version one"));
    docs.put("Resume.docx", Buffer.from("v2"));
    assert.equal(docs.get("Resume.docx").toString(), "v2");
    assert.deepEqual(fs.readdirSync(root), ["Resume.docx"]);
  });

  test("put is atomic: a write that fails half-way keeps the old file and cleans up", () => {
    docs.put("Resume.docx", Buffer.from("the good copy"));
    const realRename = fs.renameSync;
    fs.renameSync = () => { const err = new Error("disk said no"); err.code = "EIO"; throw err; };
    try {
      assert.throws(() => docs.put("Resume.docx", Buffer.from("half written")), /disk said no|could not/i);
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(docs.get("Resume.docx").toString(), "the good copy");
    assert.deepEqual(fs.readdirSync(root), ["Resume.docx"]);
  });

  test("put writes a temp file in the same folder and renames it over the target", () => {
    const calls = [];
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => { calls.push([from, to]); return realRename(from, to); };
    try {
      docs.put("tailored/x/Resume.docx", Buffer.from("abc"));
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(calls.length, 1);
    const [from, to] = calls[0];
    assert.equal(to, path.join(root, "tailored", "x", "Resume.docx"));
    assert.equal(path.dirname(from), path.dirname(to));
    assert.notEqual(from, to);
    assert.match(path.basename(from), /^\.jh-tmp-/);
  });

  test("on Windows a rename blocked for a moment (virus scanner, indexer) is retried", { skip: process.platform !== "win32" }, () => {
    docs.put("Resume.docx", Buffer.from("old"));
    const realRename = fs.renameSync;
    let attempts = 0;
    fs.renameSync = (from, to) => {
      attempts++;
      if (attempts <= 2) { const err = new Error("operation not permitted"); err.code = "EPERM"; throw err; }
      return realRename(from, to);
    };
    try {
      assert.deepEqual(docs.put("Resume.docx", Buffer.from("new copy")), { path: "Resume.docx", size: 8 });
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(attempts, 3);
    assert.equal(docs.get("Resume.docx").toString(), "new copy");
    assert.deepEqual(fs.readdirSync(root), ["Resume.docx"]);
  });

  test("a file in the way of a folder is a 409 with a sentence, without leaking the data folder", () => {
    docs.put("tailored", Buffer.from("I am a file"));
    // Deeper down, and right under the file: mkdir and open report these differently.
    for (const rel of ["tailored/x/Resume.docx", "tailored/Resume.docx"]) {
      assert.throws(() => docs.put(rel, Buffer.from("x")), err => {
        assert.equal(err.status, 409, rel);
        assert.equal(err.code, "ENOTDIR", rel);
        assert.match(err.message, /^[A-Z][^\n]*\.$/);
        assert.match(err.message, /not a folder/);
        assert.ok(!err.message.includes(root));
        return true;
      });
    }
    assert.equal(docs.get("tailored").toString(), "I am a file");
    assert.deepEqual(fs.readdirSync(root), ["tailored"]);
  });

  test("a folder that cannot be made for another reason is still a plain failure, not a 409", () => {
    const realMkdir = fs.mkdirSync;
    fs.mkdirSync = () => { const err = new Error("no space"); err.code = "ENOSPC"; throw err; };
    try {
      assert.throws(() => docs.put("tailored/x/Resume.docx", Buffer.from("x")), err => {
        assert.equal(err.status, undefined);
        assert.match(err.message, /could not save that document \(ENOSPC\)/i);
        return true;
      });
    } finally {
      fs.mkdirSync = realMkdir;
    }
  });

  test("put refuses to replace a folder with a file", () => {
    docs.put("tailored/a.txt", Buffer.from("x"));
    assert.throws(() => docs.put("tailored", Buffer.from("x")), /folder/i);
    assert.equal(docs.get("tailored/a.txt").toString(), "x");
  });

  test("get and stream on a missing file fail with a not-found error that hides the real path", () => {
    for (const call of [() => docs.get("missing.txt"), () => docs.stream("missing.txt"), () => docs.get("no/such/folder.txt")]) {
      assert.throws(call, err => {
        assert.equal(err.code, "ENOENT");
        assert.equal(err.status, 404);
        assert.ok(!err.message.includes(root));
        return true;
      });
    }
    docs.put("folder/a.txt", Buffer.from("x"));
    assert.throws(() => docs.get("folder"), { code: "ENOENT" });
    assert.throws(() => docs.stream("folder"), { code: "ENOENT" });
  });

  test("stat gives size and time for a file, null for a folder or nothing", () => {
    docs.put("folder/a.txt", Buffer.from("12345"));
    setMtime("folder/a.txt", "2026-11-01T12:00:00.000Z");
    assert.deepEqual(docs.stat("folder/a.txt"), { size: 5, updated_at: "2026-11-01T12:00:00.000Z" });
    assert.equal(docs.stat("folder"), null);
    assert.equal(docs.stat("folder/missing.txt"), null);
    assert.equal(docs.stat("folder/a.txt/under-a-file"), null);
  });

  test("stream reads the file and can be closed before the folder is deleted", async () => {
    const bytes = Buffer.from("streamed bytes ".repeat(5000));
    docs.put("big.bin", bytes);
    const stream = docs.stream("big.bin");
    assert.ok(stream instanceof fs.ReadStream);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), bytes);

    const ranged = docs.stream("big.bin", { start: 0, end: 7 });
    const part = [];
    for await (const chunk of ranged) part.push(chunk);
    assert.equal(Buffer.concat(part).toString(), "streamed");

    const abandoned = docs.stream("big.bin");
    abandoned.destroy();
    await once(abandoned, "close");
  });
});

describe("list", () => {
  test("lists one level, newest first, with folders marked", () => {
    docs.put("Resume v2.3.docx", Buffer.from("resume"));
    docs.put("CV.docx", Buffer.from("cv!"));
    docs.put("tailored/2026-12-08_acme_engineer/Resume.docx", Buffer.from("tailored"));
    setMtime("Resume v2.3.docx", "2026-10-01T00:00:00.000Z");
    setMtime("CV.docx", "2026-12-01T00:00:00.000Z");
    setMtime("tailored", "2026-11-01T00:00:00.000Z");

    assert.deepEqual(docs.list(), [
      { name: "CV.docx", path: "CV.docx", size: 3, updated_at: "2026-12-01T00:00:00.000Z", isDir: false },
      { name: "tailored", path: "tailored", size: 0, updated_at: "2026-11-01T00:00:00.000Z", isDir: true },
      { name: "Resume v2.3.docx", path: "Resume v2.3.docx", size: 6, updated_at: "2026-10-01T00:00:00.000Z", isDir: false }
    ]);
    assert.deepEqual(docs.list(""), docs.list());
  });

  test("a prefix lists that folder, with or without a trailing slash, and paths use forward slashes", () => {
    docs.put("tailored/2026-12-08_acme_engineer/Resume.docx", Buffer.from("r"));
    docs.put("tailored/2026-12-08_acme_engineer/Cover letter.docx", Buffer.from("cl"));
    setMtime("tailored/2026-12-08_acme_engineer/Resume.docx", "2026-12-08T10:00:00.000Z");
    setMtime("tailored/2026-12-08_acme_engineer/Cover letter.docx", "2026-12-08T11:00:00.000Z");

    assert.deepEqual(docs.list("tailored").map(f => [f.name, f.path, f.isDir]),
      [["2026-12-08_acme_engineer", "tailored/2026-12-08_acme_engineer", true]]);
    const inner = docs.list("tailored/2026-12-08_acme_engineer/");
    assert.deepEqual(inner.map(f => f.path), [
      "tailored/2026-12-08_acme_engineer/Cover letter.docx",
      "tailored/2026-12-08_acme_engineer/Resume.docx"
    ]);
    // Every listed path can be handed straight back to the store.
    for (const f of inner) assert.equal(docs.get(f.path).length, f.size);
  });

  test("a missing folder, or a prefix that is a file, lists as empty", () => {
    docs.put("a.txt", Buffer.from("x"));
    assert.deepEqual(docs.list("nope"), []);
    assert.deepEqual(docs.list("nope/deeper"), []);
    assert.deepEqual(docs.list("a.txt"), []);
  });

  test("equal times fall back to name order, and leftover temp files are hidden", () => {
    for (const name of ["b.txt", "a.txt", "c.txt"]) {
      docs.put(name, Buffer.from("x"));
      setMtime(name, "2026-12-01T00:00:00.000Z");
    }
    fs.writeFileSync(path.join(root, ".jh-tmp-crashed"), "partial");
    assert.deepEqual(docs.list().map(f => f.name), ["a.txt", "b.txt", "c.txt"]);
  });
});

describe("remove", () => {
  test("removes a file and reports whether anything was removed", () => {
    docs.put("a.txt", Buffer.from("x"));
    docs.put("b.txt", Buffer.from("y"));
    assert.equal(docs.remove("a.txt"), true);
    assert.equal(docs.remove("a.txt"), false);
    assert.equal(docs.stat("a.txt"), null);
    assert.equal(docs.get("b.txt").toString(), "y");
  });

  test("never removes a folder", () => {
    docs.put("tailored/x/a.txt", Buffer.from("x"));
    assert.equal(docs.remove("tailored"), false);
    assert.equal(docs.remove("tailored/x"), false);
    assert.equal(docs.get("tailored/x/a.txt").toString(), "x");
  });

  test("folders left empty by a removal disappear, like they do in object storage; the root stays", () => {
    docs.put("tailored/x/a.txt", Buffer.from("x"));
    docs.put("tailored/x/b.txt", Buffer.from("y"));
    docs.put("tailored/keep/c.txt", Buffer.from("z"));

    docs.remove("tailored/x/a.txt");
    assert.deepEqual(docs.list("tailored/x").map(f => f.name), ["b.txt"]);
    docs.remove("tailored/x/b.txt");
    assert.deepEqual(docs.list("tailored").map(f => f.name), ["keep"]);
    docs.remove("tailored/keep/c.txt");
    assert.deepEqual(docs.list(), []);
    assert.equal(fs.existsSync(root), true);
  });
});

// Probes for the ways this layer could break.
describe("hardening", () => {
  const refusedAsBadPath = rel => assert.throws(() => docs.resolve(rel), err => {
    assert.equal(err.code, "BAD_DOCUMENT_PATH", `wrong error for ${JSON.stringify(rel)}: ${err.message}`);
    assert.equal(err.status, 400);
    return true;
  }, `should refuse ${JSON.stringify(rel)}`);

  test("more ways out that Windows offers are all refused", () => {
    const tricks = [
      // device and "long path" namespaces, written with either slash
      "//./pipe/x", "//?/C:/Windows/win.ini", "\\\\.\\C:\\x", "\\??\\C:\\x", "//./GLOBALROOT/Device/x",
      // drive-relative and rooted-on-current-drive
      "C:..\\x", "C:../x", "c:", "\\Windows\\win.ini",
      // ".." dressed up so that Windows' own name clean-up would turn it back into ".."
      ".. /x", "../", ".. ", "a/.. /b", "a/ ../b", "..../x", ". ./x", "a/.../b",
      // a device name as a folder on the way, where it still means the device
      "a/CON/b", "a/NUL.txt/b", "tailored/COM1/Resume.docx", "a/lpt1 /b",
      // streams
      "Resume.docx::$DATA", "folder:$I30:$INDEX_ALLOCATION/x", "a/b.txt:zone.identifier",
      // mixed separators hiding a step up
      "a/b/..\\..\\..\\x", "a\\/../x", "a/..\\x"
    ];
    for (const rel of tricks) refusedAsBadPath(rel);
  });

  test("percent-encoded and look-alike dots and slashes are only odd names inside the root", () => {
    for (const rel of ["%2e%2e%2fx", "..%2fx", "%5c..%5cx", "a/\uff0e\uff0e/b", "a\u2215b", "\uff0e\uff0e"]) {
      const abs = docs.resolve(rel);
      const back = path.relative(root, abs);
      const inside = back !== "" && back !== ".." && !back.startsWith(`..${path.sep}`) && !path.isAbsolute(back);
      assert.ok(inside, `${JSON.stringify(rel)} must stay inside the root`);
    }
  });

  test("the temp-file name is refused in any letter case, because Windows would open the same file", () => {
    for (const rel of [".JH-TMP-abc", ".Jh-Tmp-0123456789abcdef", "tailored/.JH-tmp-x"]) refusedAsBadPath(rel);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, ".jh-tmp-0123456789abcdef"), "half an upload");
    assert.throws(() => docs.get(".JH-TMP-0123456789ABCDEF"), { code: "BAD_DOCUMENT_PATH" });
  });

  test("text that is not valid Unicode is refused: two different broken names would land on one file", () => {
    for (const rel of ["x\ud800y.txt", "\udc00", "tailored/\ud83d/Resume.docx"]) refusedAsBadPath(rel);
    // A real astral character (a proper surrogate pair) is fine.
    assert.equal(docs.resolve("Resume \ud83d\ude00.docx"), path.join(root, "Resume \ud83d\ude00.docx"));
  });

  test("an upload abandoned by a crash is cleared the next time something is saved in that folder", () => {
    docs.put("tailored/x/Resume.docx", Buffer.from("v1"));
    const folder = path.join(root, "tailored", "x");
    const stale = path.join(folder, ".jh-tmp-00000000deadbeef");
    const fresh = path.join(folder, ".jh-tmp-1111111111111111");
    fs.writeFileSync(stale, "half an upload from before the crash");
    fs.writeFileSync(fresh, "another process is writing this right now");
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, longAgo, longAgo);

    docs.put("tailored/x/Cover letter.docx", Buffer.from("cl"));
    assert.equal(fs.existsSync(stale), false, "the stale temp file should be gone");
    assert.equal(fs.existsSync(fresh), true, "a temp file young enough to be in use must be left alone");
    assert.deepEqual(docs.list("tailored/x").map(f => f.name).sort(), ["Cover letter.docx", "Resume.docx"]);
  });

  test("the age that makes a temp file stale is measured with the injected clock", () => {
    const later = createDocuments(root, { now: () => new Date(Date.now() + 2 * 60 * 60 * 1000) });
    docs.put("a.txt", "x");
    const leftover = path.join(root, ".jh-tmp-2222222222222222");
    fs.writeFileSync(leftover, "partial");
    docs.put("b.txt", "y");
    assert.equal(fs.existsSync(leftover), true);
    later.put("c.txt", "z");
    assert.equal(fs.existsSync(leftover), false);
  });

  test("a folder whose only leftover is an abandoned upload still disappears with its last document", () => {
    docs.put("tailored/x/Resume.docx", Buffer.from("v1"));
    const stale = path.join(root, "tailored", "x", ".jh-tmp-00000000deadbeef");
    fs.writeFileSync(stale, "partial");
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, longAgo, longAgo);

    assert.equal(docs.remove("tailored/x/Resume.docx"), true);
    assert.deepEqual(docs.list(), [], "no empty \"tailored\" entry may be left for the app to show");
    assert.equal(fs.existsSync(path.join(root, "tailored")), false);
  });

  test("removing a document through a folder link never deletes the link itself", () => {
    docs.put("real/a.txt", Buffer.from("a"));
    docs.put("real/b.txt", Buffer.from("b"));
    linkDir(path.join(root, "real"), path.join(root, "alias"));
    assert.equal(docs.remove("alias/a.txt"), true);
    // Windows deletes a junction with rmdir even when the folder behind it still has files in it.
    assert.equal(fs.existsSync(path.join(root, "alias")), true, "the link must survive");
    assert.equal(docs.get("alias/b.txt").toString(), "b");
    assert.equal(docs.get("real/b.txt").toString(), "b");
  });

  test("only real temp files are swept: a folder or a document is never touched", () => {
    docs.put("keep.txt", "keep");
    // Something a person made by hand that merely shares the prefix.
    fs.mkdirSync(path.join(root, ".jh-tmp-folder"));
    fs.writeFileSync(path.join(root, ".jh-tmp-folder", "inside.txt"), "x");
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(path.join(root, ".jh-tmp-folder"), longAgo, longAgo);
    fs.utimesSync(path.join(root, "keep.txt"), longAgo, longAgo);
    docs.put("new.txt", "new");
    assert.equal(fs.readFileSync(path.join(root, ".jh-tmp-folder", "inside.txt"), "utf8"), "x");
    assert.equal(docs.get("keep.txt").toString(), "keep");
  });

  test("a document that cannot be replaced because something has it open says so, with a 409", () => {
    docs.put("Resume.docx", Buffer.from("the good copy"));
    const realRename = fs.renameSync;
    fs.renameSync = () => { const err = new Error("EBUSY: resource busy or locked, rename 'C:/secret/place'"); err.code = "EBUSY"; throw err; };
    try {
      assert.throws(() => docs.put("Resume.docx", Buffer.from("replacement")), err => {
        assert.equal(err.status, 409);
        assert.equal(err.code, "EBUSY");
        assert.match(err.message, /open in another program|read-only/i);
        assert.ok(!err.message.includes(root) && !err.message.includes("secret"), "the message must not leak a path");
        return true;
      });
    } finally {
      fs.renameSync = realRename;
    }
    assert.equal(docs.get("Resume.docx").toString(), "the good copy");
    assert.deepEqual(fs.readdirSync(root), ["Resume.docx"]);
  });

  test("on Windows a document held open by another handle is not replaced, not damaged, and leaves no temp file", { skip: process.platform !== "win32" }, () => {
    docs.put("Resume.docx", Buffer.from("the good copy"));
    const fd = fs.openSync(path.join(root, "Resume.docx"), "r");
    try {
      assert.throws(() => docs.put("Resume.docx", Buffer.from("replacement")), { status: 409 });
    } finally {
      fs.closeSync(fd);
    }
    assert.equal(docs.get("Resume.docx").toString(), "the good copy");
    assert.deepEqual(fs.readdirSync(root), ["Resume.docx"]);
    // Once it is closed the same save goes through.
    assert.deepEqual(docs.put("Resume.docx", Buffer.from("replacement")), { path: "Resume.docx", size: 11 });
  });

  test("a failed save into a brand-new folder does not leave the empty folder behind", () => {
    const realRename = fs.renameSync;
    fs.renameSync = () => { const err = new Error("disk said no"); err.code = "EIO"; throw err; };
    try {
      assert.throws(() => docs.put("tailored/2026-12-08_acme_engineer/Resume.docx", Buffer.from("x")), /could not save/i);
    } finally {
      fs.renameSync = realRename;
    }
    assert.deepEqual(docs.list(), [], "an empty \"tailored\" folder must not show up in the app");
    assert.equal(fs.existsSync(root), true);
  });

  test("put works when the documents folder itself does not exist yet, at any depth", () => {
    assert.equal(fs.existsSync(root), false);
    assert.deepEqual(docs.put("a/b/c/d.txt", "deep"), { path: "a/b/c/d.txt", size: 4 });
    assert.equal(docs.get("a/b/c/d.txt").toString(), "deep");
    assert.deepEqual(fs.readdirSync(path.join(root, "a", "b", "c")), ["d.txt"]);
  });

  test("put does not keep a reference to the caller's buffer, and replacing with a shorter file truncates", () => {
    const bytes = Buffer.from("a long first version of the document");
    docs.put("a.txt", bytes);
    bytes.fill(0);
    assert.equal(docs.get("a.txt").toString(), "a long first version of the document");
    docs.put("a.txt", Buffer.from("short"));
    assert.equal(docs.get("a.txt").toString(), "short");
    assert.equal(docs.stat("a.txt").size, 5);
    // A view into a larger buffer stores only the view.
    const big = Buffer.from("0123456789");
    docs.put("slice.txt", big.subarray(3, 6));
    assert.equal(docs.get("slice.txt").toString(), "345");
  });

  test("stream refuses a byte range that makes no sense with a 416 instead of an internal error", () => {
    docs.put("s.txt", "0123456789");
    assert.throws(() => docs.stream("s.txt", { start: 5, end: 2 }), err => {
      assert.equal(err.status, 416);
      assert.ok(!err.message.includes(root));
      return true;
    });
  });

  test("a stream left open does not stop the document being removed, and the folder is deletable once it is closed", async () => {
    docs.put("tailored/x/big.bin", Buffer.alloc(256 * 1024, 7));
    const stream = docs.stream("tailored/x/big.bin");
    await once(stream, "open");
    assert.equal(docs.remove("tailored/x/big.bin"), true);
    assert.equal(docs.stat("tailored/x/big.bin"), null);
    stream.destroy();
    await once(stream, "close");
    // afterEach's rmSync is the proof no handle was left behind.
  });
});
