// http/routes/documents.mjs: list, read, save and remove the user's documents.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { boot } from "./core-helpers.mjs";
import { contentDisposition, MAX_DOCUMENT_BYTES } from "../../src/http/routes/documents.mjs";

describe("/api/documents", () => {
  let app;
  let secret;

  before(async () => {
    app = await boot();
    // In the data folder but OUTSIDE the documents folder: what every
    // traversal attempt below is trying to reach.
    secret = path.join(app.paths.root, "secret.txt");
    fs.writeFileSync(secret, "TOP SECRET");
  });
  after(() => app.close());

  const put = (target, body, headers = {}) => app.request("PUT", `/api/documents/${target}`, { body, headers });
  const get = (target, headers = {}) => app.request("GET", `/api/documents/${target}`, { headers });

  test("an empty store lists nothing", async () => {
    for (const target of ["/api/documents", "/api/documents/", "/api/documents?prefix=", "/api/documents?prefix=tailored"]) {
      const res = await app.request("GET", target);
      assert.equal(res.status, 200, target);
      assert.deepEqual(res.json, { ok: true, files: [] });
    }
  });

  test("a saved document is listed and comes back byte for byte", async () => {
    const bytes = randomBytes(256 * 1024);
    const saved = await put("Resume%20v2.3.docx", bytes);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json, { ok: true, path: "Resume v2.3.docx", size: bytes.length });

    const list = await app.request("GET", "/api/documents");
    assert.equal(list.json.files.length, 1);
    const [file] = list.json.files;
    assert.equal(file.name, "Resume v2.3.docx");
    assert.equal(file.path, "Resume v2.3.docx");
    assert.equal(file.size, bytes.length);
    assert.equal(file.isDir, false);
    assert.match(file.updated_at, /^\d{4}-\d\d-\d\dT/);

    const back = await get("Resume%20v2.3.docx");
    assert.equal(back.status, 200);
    assert.ok(back.buffer.equals(bytes));
    assert.equal(Number(back.headers["content-length"]), bytes.length);
    assert.equal(back.headers["content-type"], "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(back.headers["cache-control"], "no-store");
    assert.equal(back.headers["x-content-type-options"], "nosniff");
  });

  test("folders are made as needed and listed one level at a time", async () => {
    await put("tailored/2026-12-08_acme_engineer/Resume.docx", "tailored resume");
    await put("tailored/2026-12-08_acme_engineer/preview.html", "<p>preview</p>");
    const top = await app.request("GET", "/api/documents");
    assert.deepEqual(top.json.files.map(f => [f.name, f.isDir]).sort(), [["Resume v2.3.docx", false], ["tailored", true]]);
    const role = await app.request("GET", "/api/documents?prefix=tailored/2026-12-08_acme_engineer");
    assert.deepEqual(role.json.files.map(f => f.path).sort(), [
      "tailored/2026-12-08_acme_engineer/Resume.docx",
      "tailored/2026-12-08_acme_engineer/preview.html"
    ]);
    // A trailing slash on the prefix means the same folder.
    const slash = await app.request("GET", "/api/documents?prefix=tailored%2F");
    assert.deepEqual(slash.json.files.map(f => f.name), ["2026-12-08_acme_engineer"]);
  });

  test("saving again replaces the document", async () => {
    await put("notes.txt", "first");
    const again = await put("notes.txt", "second, longer");
    assert.deepEqual(again.json, { ok: true, path: "notes.txt", size: 14 });
    assert.equal((await get("notes.txt")).text, "second, longer");
  });

  test("the content type follows the extension", async () => {
    for (const [name, type] of [
      ["a.html", "text/html; charset=utf-8"], ["a.png", "image/png"], ["a.jpg", "image/jpeg"], ["a.jpeg", "image/jpeg"],
      ["a.pdf", "application/pdf"], ["a.txt", "text/plain; charset=utf-8"], ["a.md", "text/markdown; charset=utf-8"],
      ["a.json", "application/json"], ["a.svg", "application/octet-stream"], ["a.unknown", "application/octet-stream"],
      ["noextension", "application/octet-stream"]
    ]) {
      await put(`types/${name}`, "x");
      const res = await get(`types/${name}`);
      assert.equal(res.headers["content-type"], type, name);
    }
  });

  test("pages, pictures and PDFs are shown; everything else is saved as a file", async () => {
    for (const name of ["a.html", "a.png", "a.jpg", "a.jpeg", "a.pdf"]) {
      assert.match((await get(`types/${name}`)).headers["content-disposition"], /^inline; /, name);
    }
    for (const name of ["a.txt", "a.md", "a.json", "a.svg", "a.unknown", "noextension"]) {
      assert.match((await get(`types/${name}`)).headers["content-disposition"], /^attachment; /, name);
    }
    assert.match((await get("Resume%20v2.3.docx")).headers["content-disposition"], /^attachment; filename="Resume v2\.3\.docx"; filename\*=UTF-8''Resume%20v2\.3\.docx$/);
  });

  test("a stored page is sandboxed so it can never script the app", async () => {
    await put("types/evil.html", "<script>fetch('/api/jobs')</script>");
    const page = await get("types/evil.html");
    assert.equal(page.headers["content-security-policy"], "sandbox");
    assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
    // Asked for as a download, it is still sandboxed.
    assert.equal((await get("types/evil.html?download=x.html")).headers["content-security-policy"], "sandbox");
    for (const name of ["a.pdf", "a.png", "a.txt"]) {
      assert.equal((await get(`types/${name}`)).headers["content-security-policy"], undefined, name);
    }
  });

  test("?download= saves the document under the name given", async () => {
    const named = await get("types/a.pdf?download=Jane%20Doe%20-%20Resume.pdf");
    assert.equal(named.status, 200);
    assert.equal(named.headers["content-disposition"], "attachment; filename=\"Jane Doe - Resume.pdf\"; filename*=UTF-8''Jane%20Doe%20-%20Resume.pdf");
    // With no name the document's own name is used, still as a download.
    assert.match((await get("types/a.html?download=")).headers["content-disposition"], /^attachment; filename="a\.html"/);
    assert.match((await get("types/a.html?download")).headers["content-disposition"], /^attachment; filename="a\.html"/);
  });

  test("a download name can never smuggle a path or break the header", async () => {
    const res = await get(`types/a.txt?download=${encodeURIComponent("..\\..\\evil\"name\r\nX-Injected: 1.txt")}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers["x-injected"], undefined);
    const header = res.headers["content-disposition"];
    assert.ok(!/[\r\n]/.test(header));
    assert.ok(!header.includes("..\\"));
    // Only the last part of the path is kept, without the quote and the line break.
    assert.equal(header, "attachment; filename=\"evilnameX-Injected: 1.txt\"; filename*=UTF-8''evilnameX-Injected%3A%201.txt");
    const slashes = await get(`types/a.txt?download=${encodeURIComponent("/etc/passwd")}`);
    assert.match(slashes.headers["content-disposition"], /filename="passwd"/);
  });

  test("names outside ASCII travel in the header's UTF-8 form", async () => {
    assert.equal(contentDisposition("attachment", "résumé (v2)'s.pdf"),
      "attachment; filename=\"r_sum_ (v2)'s.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28v2%29%27s.pdf");
    assert.equal(contentDisposition("inline", "a\"b\\c.html"), "inline; filename=\"a_b_c.html\"; filename*=UTF-8''a%22b%5Cc.html");
    await put(encodeURIComponent("résumé.pdf"), "pdf");
    const res = await get(encodeURIComponent("résumé.pdf"));
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-disposition"], "inline; filename=\"r_sum_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
  });

  test("a missing document is a 404, and so is a folder", async () => {
    for (const target of ["nope.docx", "tailored/nope/Resume.docx", "tailored", "tailored/2026-12-08_acme_engineer"]) {
      const res = await get(target);
      assert.equal(res.status, 404, target);
      assert.deepEqual(res.json, { ok: false, error: "That document does not exist." });
    }
  });

  test("a traversal attempt is a 400 for every method, and reaches nothing", async () => {
    const attempts = [
      "..%2Fsecret.txt",
      "..%2F..%2Fsecret.txt",
      "%2e%2e%2fsecret.txt",
      "tailored%2F..%2F..%2Fsecret.txt",
      "tailored/..%2F..%2Fsecret.txt",
      "..%5Csecret.txt",
      "tailored%5C..%5C..%5Csecret.txt",
      "%2Fsecret.txt",
      encodeURIComponent(secret),
      "C%3A%5CWindows%5Cwin.ini",
      "C%3Asecret.txt",
      "notes.txt%00.png",
      "%00",
      "notes.txt%3A%3A%24DATA",
      "nul",
      "con.txt",
      ".%2F.%2Fnotes.txt",
      "tailored%2F%2Fx.txt",
      ".jh-tmp-abc"
    ];
    for (const target of attempts) {
      const read = await get(target);
      assert.equal(read.status, 400, `GET ${target}`);
      assert.equal(read.json.ok, false);
      assert.ok(!read.text.includes("TOP SECRET"), target);
      assert.ok(!read.text.includes(app.paths.root), `${target}: the data folder is not named`);

      const write = await put(target, "overwritten");
      assert.equal(write.status, 400, `PUT ${target}`);
      const remove = await app.request("DELETE", `/api/documents/${target}`);
      assert.equal(remove.status, 400, `DELETE ${target}`);
      const list = await app.request("GET", `/api/documents?prefix=${target}`);
      assert.ok(list.status === 400 || (list.status === 200 && list.json.files.length === 0), `LIST ${target} → ${list.status}`);
    }
    assert.equal(fs.readFileSync(secret, "utf8"), "TOP SECRET");
    assert.deepEqual(fs.readdirSync(app.paths.root).sort(), ["browser-profile", "documents", "secret.txt", "tasks", "tmp"]);
  });

  test("a plain \"..\" in the address never becomes a document path", async () => {
    // The address is normalised before any route sees it, so these are simply
    // other addresses — and none of them is the secret.
    for (const target of ["/api/documents/../secret.txt", "/api/documents/../../secret.txt", "/api/documents/tailored/../../secret.txt", "/api/documents/%2e%2e/secret.txt"]) {
      for (const method of ["GET", "DELETE"]) {
        const res = await app.request(method, target);
        assert.ok([400, 404, 405].includes(res.status), `${method} ${target} → ${res.status}`);
        assert.ok(!res.text.includes("TOP SECRET"));
      }
    }
    assert.equal(fs.readFileSync(secret, "utf8"), "TOP SECRET");
  });

  test("an address that cannot be decoded is a 400", async () => {
    const res = await get("%E0%A4%A");
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
  });

  test("an upload over 40 MB is refused before it is read", async () => {
    assert.equal(MAX_DOCUMENT_BYTES, 40 * 1024 * 1024);
    const res = await put("huge.bin", "x", { "content-length": MAX_DOCUMENT_BYTES + 1 });
    assert.equal(res.status, 413);
    assert.deepEqual(res.json, { ok: false, error: "That upload is too large." });
    assert.equal(app.documents.stat("huge.bin"), null);
  });

  test("an upload that turns out to be over 40 MB is refused while it arrives", async () => {
    // Sent in pieces with no length up front, so only counting the bytes can stop it.
    const outcome = await new Promise(resolve => {
      const req = http.request({ host: "127.0.0.1", port: app.port, method: "PUT", path: "/api/documents/huge-chunked.bin", agent: false }, res => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
        res.on("error", () => resolve("cut"));
      });
      // The server answers and hangs up while we are still sending; which of
      // the two this side notices first is up to the operating system.
      req.on("error", () => resolve("cut"));
      const piece = Buffer.alloc(1024 * 1024);
      let sent = 0;
      const more = () => {
        while (sent <= 41) {
          sent++;
          if (!req.write(piece)) { req.once("drain", more); return; }
        }
        req.end();
      };
      more();
    });
    assert.ok(outcome === 413 || outcome === "cut", String(outcome));
    assert.equal(app.documents.stat("huge-chunked.bin"), null);
    assert.equal((await app.request("GET", "/api/health")).status, 200, "the server is still answering");
  });

  test("a bad path is refused before the upload is read", async () => {
    const res = await put("..%2Fescape.bin", "x", { "content-length": MAX_DOCUMENT_BYTES + 1 });
    assert.equal(res.status, 400, "the path is judged first, not the size");
  });

  test("an empty upload saves nothing and keeps the document that was there", async () => {
    await put("keep.txt", "the good copy");
    const res = await put("keep.txt", "");
    assert.equal(res.status, 400);
    assert.match(res.json.error, /empty/);
    assert.equal((await get("keep.txt")).text, "the good copy");
    assert.equal((await put("never.txt", "")).status, 400);
    assert.equal(app.documents.stat("never.txt"), null);
  });

  test("saving where a folder is answers 409", async () => {
    const res = await put("tailored", "x");
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
  });

  test("saving inside something that is a document, not a folder, answers 409 with a sentence and logs no failure", async () => {
    // Its own document: notes.txt belongs to the tests around this one.
    await put("memo.txt", "my notes");
    const logged = app.logged.length;
    for (const target of ["memo.txt/x.txt", "memo.txt/deeper/x.txt"]) {
      const res = await put(target, "x");
      assert.equal(res.status, 409, target);
      assert.equal(res.json.ok, false);
      assert.match(res.json.error, /^[A-Z][^\n]*\.$/, target);
      assert.match(res.json.error, /not a folder/, target);
      assert.ok(!res.json.error.includes(app.paths.root));
    }
    assert.deepEqual(app.logged.slice(logged).filter(line => /failed/.test(line)), [], "a 409 is the user's to fix, not a server failure");
    assert.equal((await get("memo.txt")).text, "my notes", "the document in the way is untouched");
  });

  test("DELETE removes a document once, and never a folder", async () => {
    await put("gone.txt", "bye");
    assert.deepEqual((await app.request("DELETE", "/api/documents/gone.txt")).json, { ok: true, removed: true });
    assert.deepEqual((await app.request("DELETE", "/api/documents/gone.txt")).json, { ok: true, removed: false });
    assert.equal((await get("gone.txt")).status, 404);
    assert.deepEqual((await app.request("DELETE", "/api/documents/tailored")).json, { ok: true, removed: false });
    assert.equal((await get("tailored/2026-12-08_acme_engineer/Resume.docx")).status, 200);
  });

  test("other methods are refused", async () => {
    assert.equal((await app.request("POST", "/api/documents/notes.txt", { body: "x" })).status, 405);
    assert.equal((await app.request("POST", "/api/documents", { body: "x" })).status, 405);
    assert.equal((await app.request("DELETE", "/api/documents")).status, 405);
    assert.equal((await get("notes.txt")).text, "second, longer");
  });

  test("a paired phone can use its documents; an unpaired device cannot", async () => {
    assert.equal((await get("notes.txt", { "x-who": "paired" })).status, 200);
    assert.equal((await put("from-phone.txt", "hi", { "x-who": "paired" })).status, 200);
    assert.equal((await get("notes.txt", { "x-who": "stranger" })).status, 401);
    assert.equal((await put("from-stranger.txt", "hi", { "x-who": "stranger" })).status, 401);
    assert.equal(app.documents.stat("from-stranger.txt"), null);
  });

  test("a download the client abandons leaves the document free to replace", async () => {
    const big = randomBytes(8 * 1024 * 1024);
    await put("big.bin", big);
    await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: app.port, method: "GET", path: "/api/documents/big.bin", agent: false }, res => {
        res.once("data", () => { req.destroy(); resolve(); });
      });
      req.on("error", () => {});
      req.end();
      setTimeout(() => reject(new Error("no data arrived")), 5000).unref();
    });
    // On Windows an open file cannot be replaced: this only works if the
    // server let go of it when the client left.
    let res;
    for (let i = 0; i < 50; i++) {
      res = await put("big.bin", "small now");
      if (res.status === 200) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(res.status, 200);
    assert.equal((await get("big.bin")).text, "small now");
  });
});
