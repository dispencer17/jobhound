// The one-time pull from the old Supabase project, against a pretend project
// that records every request. Nothing here touches the network or a real
// secrets file: the sign-in values are made up in helpers.mjs.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { importFromSupabase, importFromFolder, runCli } from "../../src/import/supabase.mjs";
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { resolvePaths } from "../../src/core/paths.mjs";
import { MAX_DOCUMENT_BYTES } from "../../src/http/routes/documents.mjs";
import { setup, tempDir, fakeSupabase, SECRETS, UID } from "./helpers.mjs";

const CLI = fileURLToPath(new URL("../../src/import/supabase.mjs", import.meta.url));

const JOBS = [
  { user_id: UID, id: "ag-1", payload: { company: "Beta", role: "Process Engineer", link: "https://boards.example.com/beta/1" },
    updated_at: "2026-11-02T08:15:30.123456+00:00", deleted: false },
  { user_id: UID, id: "ag-2", payload: { company: "Beta", role: "Old role" }, updated_at: "2026-11-02T09:00:00+00:00", deleted: true },
  { user_id: UID, id: "j-3", payload: { company: "Gamma", role: "Line Engineer" }, updated_at: "2026-11-05T09:00:00+00:00", deleted: false }
];

const SETTINGS = [
  { user_id: UID, key: "profile", payload: { target_titles: ["Process Engineer"] }, updated_at: "2026-10-20T10:00:00+00:00" },
  { user_id: UID, key: "agent", payload: { enabled: true, cadence: "weekly", last_run: "2026-11-30T07:00:00.000Z" }, updated_at: "2026-11-30T07:00:01+00:00" },
  { user_id: UID, key: "applications", updated_at: "2026-11-10T10:00:00+00:00", payload: { items: {
    "ag-1": { stage: "tailored", updatedAt: "2026-11-10T10:00:00.000Z", docs: { folder: "2026-11-10_beta_process-engineer", files: [
      { kind: "resume", name: "Resume - Beta.docx", path: `${UID}/tailored/2026-11-10_beta_process-engineer/Resume - Beta.docx`, size: 11 },
      { kind: "changes", name: "changes.html", path: `${UID}/tailored/2026-11-10_beta_process-engineer/changes.html`, size: 9 }
    ] } }
  } } }
];

const OBJECTS = {
  [`${UID}/Resume v2.3.docx`]: { data: "resume bytes", updated_at: "2025-07-27T10:00:00.000Z" },
  [`${UID}/CV v1.pdf`]: { data: "cv bytes", updated_at: "2025-07-27T10:05:00.000Z" },
  [`${UID}/.emptyFolderPlaceholder`]: { data: "", updated_at: "2025-07-27T10:00:00.000Z" },
  [`${UID}/tailored/2026-11-10_beta_process-engineer/Resume - Beta.docx`]: { data: "tailored!!!", updated_at: "2025-11-10T10:00:00.000Z" },
  [`${UID}/tailored/2026-11-10_beta_process-engineer/changes.html`]: { data: "<p>x</p>!", updated_at: "2025-11-10T10:00:01.000Z" },
  [`${UID}/tailored/2026-11-12_gamma_yield/Cover letter.docx`]: { data: "cover", updated_at: "2025-11-12T10:00:00.000Z" },
  // Someone else's file: the listing must never reach it, because it is only ever asked for this user's folder.
  "ffffffff-0000-4000-8000-000000000000/Resume.docx": { data: "not ours", updated_at: "2025-07-27T10:00:00.000Z" }
};

const project = extra => fakeSupabase({ jobs: JOBS, settings: SETTINGS, objects: OBJECTS, ...extra });
const creds = () => ({ url: SECRETS.url, anonKey: SECRETS.anonKey, email: SECRETS.email, password: SECRETS.password });

const isSignIn = r => r.method === "POST" && r.path === "/auth/v1/token";
const isList = r => r.method === "POST" && r.path === "/storage/v1/object/list/documents";

function assertNoSecrets(textOut, what) {
  for (const [name, value] of Object.entries(SECRETS)) {
    if (name === "url") continue;       // the project address is not a secret
    assert.ok(!textOut.includes(value), `${what} must not contain the ${name}`);
  }
}

describe("importFromSupabase: what it brings over", () => {
  test("jobs, settings and documents all arrive, and the counts say so", async () => {
    const t = setup();
    try {
      const sb = project();
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });

      assert.equal(out.jobs, 3);
      assert.equal(out.settings, 3);
      assert.equal(out.skipped, 0);
      assert.deepEqual(out.documents, { found: 5, saved: 5, unchanged: 0, failed: 0 });

      assert.equal(t.store.getJobRow("ag-1").updated_at, "2026-11-02T08:15:30.123Z");
      assert.equal(t.store.getJobRow("ag-2").deleted, true, "tombstones come over too");
      assert.deepEqual(t.store.getSetting("profile"), { target_titles: ["Process Engineer"] });
      assert.ok(!JSON.stringify([t.store.listJobRows(), t.store.listSettingRows()]).includes(UID), "the old user id is stored nowhere");
    } finally { t.close(); }
  });

  test("documents are saved without the user-id folder in front", async () => {
    const t = setup();
    try {
      const sb = project();
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });

      assert.equal(t.documents.get("Resume v2.3.docx").toString(), "resume bytes");
      assert.equal(t.documents.get("CV v1.pdf").toString(), "cv bytes");
      assert.equal(t.documents.get("tailored/2026-11-10_beta_process-engineer/Resume - Beta.docx").toString(), "tailored!!!");
      assert.equal(t.documents.get("tailored/2026-11-12_gamma_yield/Cover letter.docx").toString(), "cover");
      assert.deepEqual(t.documents.list("").map(f => f.name).sort(), ["CV v1.pdf", "Resume v2.3.docx", "tailored"],
        "no folder named after the user id, no placeholder file, nobody else's file");
      assert.equal(fs.existsSync(path.join(t.paths.documents, UID)), false);
    } finally { t.close(); }
  });

  test("document paths remembered in the applications setting lose the user-id folder too", async () => {
    const t = setup();
    try {
      const sb = project();
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      const files = t.store.getSetting("applications").items["ag-1"].docs.files;
      assert.deepEqual(files.map(f => f.path), [
        "tailored/2026-11-10_beta_process-engineer/Resume - Beta.docx",
        "tailored/2026-11-10_beta_process-engineer/changes.html"
      ]);
      // Each remembered path opens the document that was saved.
      for (const f of files) assert.ok(t.documents.stat(f.path), `${f.path} exists in the documents store`);
      assert.equal(t.store.getSettingRow("applications").updated_at, "2026-11-10T10:00:00.000Z", "the row keeps its own time");
    } finally { t.close(); }
  });

  test("running it a second time changes nothing and downloads nothing", async () => {
    const t = setup();
    try {
      await importFromSupabase({ ...creds(), fetch: project().fetch, ctx: t.ctx, log: t.log });
      const before = t.snapshot();
      t.events.length = 0;
      t.clock.ms += 86400000;

      const sb = project();
      const again = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual({ jobs: again.jobs, settings: again.settings, skipped: again.skipped }, { jobs: 0, settings: 0, skipped: 6 });
      assert.deepEqual(again.documents, { found: 5, saved: 0, unchanged: 5, failed: 0 });
      assert.equal(t.snapshot(), before);
      assert.deepEqual(t.events, []);
      assert.equal(sb.requests.filter(r => r.path.startsWith("/storage/v1/object/documents/")).length, 0, "no document was fetched again");
    } finally { t.close(); }
  });

  test("a document that changed in the old project since the last import is fetched again", async () => {
    const t = setup();
    try {
      await importFromSupabase({ ...creds(), fetch: project().fetch, ctx: t.ctx, log: t.log });
      const newer = { ...OBJECTS, [`${UID}/CV v1.pdf`]: { data: "cv bytes, revised", updated_at: new Date(Date.now() + 3600000).toISOString() } };
      const sb = project({ objects: newer });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 5, saved: 1, unchanged: 4, failed: 0 });
      assert.equal(t.documents.get("CV v1.pdf").toString(), "cv bytes, revised");
    } finally { t.close(); }
  });

  test("documents: false leaves the storage bucket alone", async () => {
    const t = setup();
    try {
      const sb = project();
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log, documents: false });
      assert.equal(out.jobs, 3);
      assert.equal(out.documents, null);
      assert.equal(sb.requests.filter(r => r.path.startsWith("/storage/")).length, 0);
    } finally { t.close(); }
  });

  test("a project with no documents bucket still brings the rows over, and says no documents were found", async () => {
    // Storage has answered a missing bucket both ways over the years: a 400
    // whose body says 404, and a plain 404.
    for (const status of [400, 404]) {
      const t = setup();
      try {
        const sb = project({ fail: { "POST /storage/v1/object/list/documents": { status, body: { statusCode: "404", error: "Bucket not found", message: "Bucket not found" } } } });
        const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
        assert.equal(out.jobs, 3, String(status));
        assert.equal(t.store.listJobRows().length, 3);
        assert.deepEqual(out.documents, { found: 0, saved: 0, unchanged: 0, failed: 0 });
        assert.ok(t.logged.some(line => /no documents/i.test(line) && /^[A-Z][^\n]*\.$/.test(line)), t.logged.join("\n"));
        assert.equal(sb.requests.filter(r => r.path.startsWith("/storage/v1/object/documents/")).length, 0, "nothing is fetched");
      } finally { t.close(); }
    }
  });

  test("any other failure to list the documents still stops the import with the reason", async () => {
    const t = setup();
    try {
      const sb = project({ fail: { "POST /storage/v1/object/list/documents": { status: 500, body: { message: "storage is down" } } } });
      await assert.rejects(importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log }), /500: storage is down/);
    } finally { t.close(); }
  });

  test("a table bigger than one answer is read page by page, in a fixed order", async () => {
    const t = setup();
    try {
      const sb = project({ maxRows: 2 });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log, documents: false, pageSize: 2 });
      assert.equal(out.jobs, 3, "the third row is on the second page and is not lost");
      const pages = sb.requests.filter(r => r.path === "/rest/v1/jobs").map(r => new URL(r.url).searchParams);
      assert.deepEqual(pages.map(p => p.get("offset")), ["0", "2", "3"], "it stops at an empty page, not at a short one");
      for (const p of pages) {
        assert.equal(p.get("select"), "*");
        assert.equal(p.get("limit"), "2");
        assert.ok(p.get("order"), "paging without an order could skip or repeat rows");
      }
    } finally { t.close(); }
  });

  test("a project that hands out fewer rows per answer than were asked for still gives up every row", async () => {
    const t = setup();
    try {
      // The old project's own cap (1 row here) is lower than the page size asked for (1000).
      const sb = project({ maxRows: 1 });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log, documents: false });
      assert.equal(out.jobs, 3);
      assert.equal(out.settings, 3);
    } finally { t.close(); }
  });

  test("a document whose name this computer cannot hold is saved under a safe name, and its remembered path follows", async () => {
    const t = setup();
    try {
      const folder = "2026-11-13_delta_etch";
      const sb = fakeSupabase({
        settings: [{ user_id: UID, key: "applications", updated_at: "2026-11-13T10:00:00+00:00", payload: { items: { d: { docs: { files: [
          { kind: "cover", name: "Cover: Delta?.docx", path: `${UID}/tailored/${folder}/Cover: Delta?.docx` }
        ] } } } } }],
        objects: { [`${UID}/tailored/${folder}/Cover: Delta?.docx`]: { data: "cover", updated_at: "2025-11-13T10:00:00.000Z" } }
      });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 1, saved: 1, unchanged: 0, failed: 0 });
      const remembered = t.store.getSetting("applications").items.d.docs.files[0].path;
      assert.equal(remembered, `tailored/${folder}/Cover- Delta-.docx`);
      assert.equal(t.documents.get(remembered).toString(), "cover");
    } finally { t.close(); }
  });

  test("the resume and CV picked in the apply preferences follow a document that was renamed to be safe", async () => {
    const t = setup();
    try {
      const sb = fakeSupabase({
        settings: [{ user_id: UID, key: "apply_prefs", updated_at: "2026-11-13T10:00:00+00:00",
          payload: { docs: "ask", sources: { resume: "Resume: final?.docx", cv: "CV v1.pdf" } } }],
        objects: {
          [`${UID}/Resume: final?.docx`]: { data: "resume", updated_at: "2025-11-13T10:00:00.000Z" },
          [`${UID}/CV v1.pdf`]: { data: "cv", updated_at: "2025-11-13T10:00:00.000Z" }
        }
      });
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      const prefs = t.store.getSetting("apply_prefs");
      assert.deepEqual(prefs, { docs: "ask", sources: { resume: "Resume- final-.docx", cv: "CV v1.pdf" } });
      assert.equal(t.documents.get(prefs.sources.resume).toString(), "resume", "the picked resume is the one saved");
      assert.equal(t.documents.get(prefs.sources.cv).toString(), "cv");
    } finally { t.close(); }
  });

  test("a very long document name is shortened, keeping its extension and not ending in a space", async () => {
    const t = setup();
    try {
      const long = `${"x".repeat(194)} ${"y".repeat(40)}.docx`;      // the cut falls just after the space
      const sb = fakeSupabase({ objects: { [`${UID}/${long}`]: { data: "long", updated_at: "2025-11-13T10:00:00.000Z" } } });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 1, saved: 1, unchanged: 0, failed: 0 }, t.logged.join("\n"));
      const [saved] = t.documents.list("");
      assert.equal(saved.name, `${"x".repeat(194)}.docx`);
      assert.equal(t.documents.get(saved.name).toString(), "long");
    } finally { t.close(); }
  });

  test("a project that ignores the listing's offset does not keep the import listing for ever", { timeout: 10000 }, async () => {
    const t = setup();
    try {
      // The top folder holds only folders, so a full page never brings the
      // document cap closer: without its own guard the listing would not end.
      const sb = fakeSupabase({ objects: {
        [`${UID}/a/One.docx`]: { data: "1", updated_at: "2025-11-13T10:00:00.000Z" },
        [`${UID}/b/Two.docx`]: { data: "2", updated_at: "2025-11-13T10:00:00.000Z" }
      } });
      const stuck = (input, init = {}) => {
        if (init.method === "POST" && String(input).includes("/storage/v1/object/list/")) {
          return sb.fetch(input, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), offset: 0 }) });
        }
        return sb.fetch(input, init);
      };
      const out = await importFromSupabase({ ...creds(), fetch: stuck, ctx: t.ctx, log: t.log, listPageSize: 2 });
      assert.deepEqual(out.documents, { found: 2, saved: 2, unchanged: 0, failed: 0 });
      assert.ok(sb.requests.filter(isList).length <= 4, "two pages of the top folder, one of each folder inside");
      assert.ok(t.logged.some(line => /same list/.test(line) && /run the import again/i.test(line)), t.logged.join("\n"));
      assert.ok(!t.logged.join("\n").includes(UID), "the folder is named without the user id");
    } finally { t.close(); }
  });

  test("a document listed as larger than Job Hound takes is not downloaded, and the log says why", async () => {
    const t = setup();
    try {
      const big = `${UID}/Portfolio.pdf`;
      const sb = project({ objects: { ...OBJECTS, [big]: { data: "x", size: MAX_DOCUMENT_BYTES + 1, updated_at: "2025-07-27T10:00:00.000Z" } } });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 6, saved: 5, unchanged: 0, failed: 1 });
      assert.equal(sb.requests.some(r => r.method === "GET" && r.path.endsWith("/Portfolio.pdf")), false, "it was downloaded anyway");
      assert.ok(t.logged.some(line => /Portfolio\.pdf/.test(line) && /larger than/.test(line) && /\.$/.test(line)), t.logged.join("\n"));
      assert.equal(t.documents.stat("Portfolio.pdf"), null);
    } finally { t.close(); }
  });

  test("a download that runs past the limit is stopped part-way, not read whole into memory", async () => {
    const t = setup();
    try {
      const big = `${UID}/Portfolio.pdf`;
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0, cancelled = false;
      // Ends 8 MB past the limit, so an importer that reads it whole still finishes.
      const endless = () => new ReadableStream({
        pull(controller) {
          if (sent >= MAX_DOCUMENT_BYTES + 8 * chunk.length) { controller.close(); return; }
          sent += chunk.length;
          controller.enqueue(chunk);
        },
        cancel() { cancelled = true; }
      });
      const sb = project({ objects: { ...OBJECTS, [big]: { data: "x", stream: endless, updated_at: "2025-07-27T10:00:00.000Z" } } });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 6, saved: 5, unchanged: 0, failed: 1 });
      assert.ok(cancelled, "the download was not stopped");
      assert.ok(sent <= MAX_DOCUMENT_BYTES + 4 * chunk.length, `read ${sent} bytes`);
      assert.ok(t.logged.some(line => /Portfolio\.pdf/.test(line) && /larger than/.test(line)), t.logged.join("\n"));
      assert.equal(t.documents.stat("Portfolio.pdf"), null);
    } finally { t.close(); }
  });

  test("one document that cannot be fetched does not stop the rest", async () => {
    const t = setup();
    try {
      const sb = project({ fail: { [`GET /storage/v1/object/documents/${UID}/CV`]: { status: 500, body: { message: "storage is having a moment" } } } });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 5, saved: 4, unchanged: 0, failed: 1 });
      assert.equal(out.jobs, 3);
      assert.ok(t.logged.some(line => /CV v1\.pdf/.test(line)), "the log names the document that was missed");
      assert.equal(t.documents.stat("CV v1.pdf"), null);
    } finally { t.close(); }
  });
});

describe("importFromSupabase: it only reads", () => {
  test("the sign-in and the storage listing are the only requests that are not GET", async () => {
    const t = setup();
    try {
      const sb = project();
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });

      assert.ok(sb.requests.length > 8);
      for (const r of sb.requests) {
        if (r.method === "GET") { assert.equal(r.body, null, "a GET carries no body"); continue; }
        assert.ok(isSignIn(r) || isList(r), `unexpected ${r.method} ${r.path}`);
      }
      assert.equal(sb.requests.filter(isSignIn).length, 1);
      assert.deepEqual(new Set(sb.requests.map(r => r.method)), new Set(["GET", "POST"]));
      // And every address is one of the five it has any business asking for.
      for (const r of sb.requests) {
        assert.match(r.path, /^\/(auth\/v1\/token|rest\/v1\/(jobs|settings)|storage\/v1\/object\/(list\/documents|documents\/.+))$/);
        assert.ok(r.url.startsWith(`${SECRETS.url}/`));
      }
    } finally { t.close(); }
  });

  test("the sign-in sends the public key and the login; everything after sends the public key and the user's token", async () => {
    const t = setup();
    try {
      const sb = project();
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });

      const [first, ...rest] = sb.requests;
      assert.ok(isSignIn(first), "nothing is asked before signing in");
      assert.equal(first.query, "?grant_type=password");
      assert.equal(first.headers.apikey, SECRETS.anonKey);
      assert.match(first.headers["content-type"], /application\/json/);
      assert.deepEqual(JSON.parse(first.body), { email: SECRETS.email, password: SECRETS.password });

      for (const r of rest) {
        assert.equal(r.headers.apikey, SECRETS.anonKey, `${r.path} carries the public key`);
        assert.equal(r.headers.authorization, `Bearer ${SECRETS.accessToken}`, `${r.path} carries the user's token`);
        assert.ok(!r.url.includes(SECRETS.accessToken) && !r.url.includes(SECRETS.anonKey), "keys travel in headers, never in the address");
        assert.ok(!(r.body || "").includes(SECRETS.password));
      }
    } finally { t.close(); }
  });

  test("the bucket is listed under the user's own folder, folder by folder, page by page", async () => {
    const t = setup();
    try {
      const sb = project();
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log, listPageSize: 2 });
      assert.equal(out.documents.saved, 5);

      const lists = sb.requests.filter(isList).map(r => JSON.parse(r.body));
      for (const body of lists) {
        assert.ok(body.prefix.startsWith(`${UID}/`), "never the bucket root, which shows only a folder named for the user id");
        assert.equal(body.limit, 2);
      }
      // The user's top folder holds 4 entries (2 documents, the placeholder, "tailored"): pages at 0, 2 and 4.
      assert.deepEqual(lists.filter(b => b.prefix === `${UID}/`).map(b => b.offset), [0, 2, 4]);
      // "tailored" holds 2 folders: one full page, then an empty one that ends it.
      assert.deepEqual(lists.filter(b => b.prefix === `${UID}/tailored/`).map(b => b.offset), [0, 2]);
      assert.deepEqual(lists.filter(b => b.prefix === `${UID}/tailored/2026-11-10_beta_process-engineer/`).map(b => b.offset), [0, 2]);
      assert.deepEqual(lists.filter(b => b.prefix === `${UID}/tailored/2026-11-12_gamma_yield/`).map(b => b.offset), [0]);
    } finally { t.close(); }
  });

  test("each document is fetched from the user's folder, with its name encoded for a web address", async () => {
    const t = setup();
    try {
      const sb = project();
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      const fetched = sb.requests.filter(r => r.path.startsWith("/storage/v1/object/documents/")).map(r => r.url);
      assert.ok(fetched.includes(`${SECRETS.url}/storage/v1/object/documents/${UID}/Resume%20v2.3.docx`));
      assert.ok(fetched.includes(`${SECRETS.url}/storage/v1/object/documents/${UID}/tailored/2026-11-10_beta_process-engineer/Resume%20-%20Beta.docx`));
      assert.equal(fetched.length, 5);
      for (const url of fetched) assert.ok(url.includes(`/documents/${UID}/`));
    } finally { t.close(); }
  });

  test("a row the old project stamped in the future is saved stamped now, and the log says so", async () => {
    const t = setup();
    try {
      const sb = project({ jobs: [...JOBS, { user_id: UID, id: "fast-clock", payload: { company: "Zeta", role: "Packaging" }, updated_at: "2031-01-01T00:00:00+00:00", deleted: false }] });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log, documents: false });
      assert.equal(out.jobs, 4);
      assert.equal(t.store.getJobRow("fast-clock").updated_at, "2026-12-08T10:00:00.000Z");
      assert.ok(t.logged.some(line => /future/.test(line)), t.logged.join("\n"));
    } finally { t.close(); }
  });

  test("rows that belong to another user are dropped even if the project sends them", async () => {
    const t = setup();
    try {
      const stranger = { user_id: "ffffffff-0000-4000-8000-000000000000", id: "theirs", payload: { company: "X", role: "Y" }, updated_at: "2026-11-05T09:00:00+00:00", deleted: false };
      const sb = project({ jobs: [...JOBS, stranger] });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log, documents: false });
      assert.equal(out.jobs, 3);
      assert.equal(t.store.getJobRow("theirs"), null);
    } finally { t.close(); }
  });
});

describe("importFromSupabase: a listing that tries to reach outside", () => {
  // Every file under a folder, relative to it, with forward slashes.
  function walk(dir, base = dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full, base));
      else out.push(path.relative(base, full).split(path.sep).join("/"));
    }
    return out;
  }

  test("names with .., slashes, backslashes, drive letters or device names never put a file outside the documents folder", async () => {
    const t = setup();
    try {
      const sb = fakeSupabase();
      const entry = (name, isFolder = false) => isFolder
        ? { name, id: null, updated_at: null, metadata: null }
        : { name, id: `id-${name}`, updated_at: "2025-11-13T10:00:00.000Z", metadata: { size: 1 } };
      const listings = {
        [`${UID}/`]: [
          entry("../escape.docx"), entry(".."), entry("..\\..\\escape2.docx"), entry("/etc/passwd"),
          entry("C:\\Windows\\evil.docx"), entry("CON.docx"), entry(".jh-tmp-sneaky"), entry("ok.docx"),
          entry("..", true), entry("../up", true), entry("a\\..\\..", true)
        ],
        [`${UID}/a\\..\\../`]: [entry("inner.docx")]
      };
      const hostile = async (input, init = {}) => {
        if (init.method === "POST" && String(input).endsWith("/storage/v1/object/list/documents")) {
          await sb.fetch(input, init);      // recorded like any other request
          const { prefix } = JSON.parse(init.body);
          return new Response(JSON.stringify(listings[prefix] || []), { status: 200 });
        }
        if ((init.method || "GET") === "GET" && String(input).includes("/storage/v1/object/documents/")) {
          await sb.fetch(input, init);
          return new Response("x", { status: 200 });
        }
        return sb.fetch(input, init);
      };
      const out = await importFromSupabase({ ...creds(), fetch: hostile, ctx: t.ctx, log: t.log });

      // Inside the data folder, documents/ holds every document there is...
      assert.deepEqual(walk(t.root).filter(f => !f.startsWith("documents/")), [], "no file anywhere else in the data folder");
      assert.deepEqual(walk(t.paths.documents).sort(), ["C-Windows-evil.docx", "_CON.docx", "a-..-/inner.docx", "ok.docx"]);
      // ...and nothing landed beside it.
      for (const name of ["escape.docx", "escape2.docx", "evil.docx", "passwd"]) {
        assert.equal(fs.existsSync(path.join(path.dirname(t.root), name)), false, name);
      }
      assert.deepEqual(out.documents, { found: 4, saved: 4, unchanged: 0, failed: 0 });

      // And every request stayed inside the user's own folder of the bucket.
      for (const r of sb.requests.filter(isList)) {
        const { prefix } = JSON.parse(r.body);
        assert.ok(prefix.startsWith(`${UID}/`), prefix);
        assert.ok(!prefix.split("/").includes(".."), prefix);
      }
      for (const r of sb.requests.filter(r => r.path.startsWith("/storage/v1/object/documents/"))) {
        assert.ok(r.path.startsWith(`/storage/v1/object/documents/${UID}/`), r.path);
        assert.ok(!decodeURIComponent(r.path).split("/").includes(".."), r.path);
      }
    } finally { t.close(); }
  });

  test("two documents that would share a name here: one comes over, the other is reported, not counted as already here", async () => {
    const t = setup();
    try {
      const sb = fakeSupabase({ objects: {
        [`${UID}/Resume.docx`]: { data: "upper", updated_at: "2025-11-13T10:00:00.000Z" },
        [`${UID}/resume.docx`]: { data: "lower", updated_at: "2025-11-13T10:00:00.000Z" },
        [`${UID}/Cover: A.docx`]: { data: "colon", updated_at: "2025-11-13T10:00:00.000Z" },
        [`${UID}/Cover? A.docx`]: { data: "question", updated_at: "2025-11-13T10:00:00.000Z" }
      } });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.deepEqual(out.documents, { found: 4, saved: 2, unchanged: 0, failed: 2 }, t.logged.join("\n"));
      assert.equal(t.logged.filter(line => /same name/.test(line) && /by hand/.test(line)).length, 2, t.logged.join("\n"));
      assert.equal(t.documents.get("Cover- A.docx").toString(), "colon", "the first one listed is the one kept");
    } finally { t.close(); }
  });

  test("folders nested deeper than it looks are reported, not silently passed over", async () => {
    const t = setup();
    try {
      const deep = `${UID}/1/2/3/4/5/6/7/8`;
      const sb = fakeSupabase({ objects: {
        [`${deep}/shallow-enough.docx`]: { data: "a", updated_at: "2025-11-13T10:00:00.000Z" },
        [`${deep}/9/too-deep.docx`]: { data: "b", updated_at: "2025-11-13T10:00:00.000Z" }
      } });
      const out = await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      assert.equal(out.documents.found, 1);
      assert.ok(t.logged.some(line => /not looked into/.test(line)), t.logged.join("\n"));
      assert.ok(!t.logged.join("\n").includes(UID));
    } finally { t.close(); }
  });
});

describe("importFromSupabase: secrets stay out of everything it says", () => {
  test("every request refuses redirects and has a time limit", async () => {
    const t = setup();
    try {
      const sb = project();
      await importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log });
      for (const r of sb.requests) {
        assert.equal(r.redirect, "error", `${r.method} ${r.path}: a redirect would carry the key somewhere else`);
        assert.ok(r.signal instanceof AbortSignal, `${r.method} ${r.path} has a time limit`);
      }
    } finally { t.close(); }
  });

  test("a token that contains the public key is hidden whole, not just the key part of it", async () => {
    const t = setup();
    try {
      const token = `${SECRETS.anonKey}.TOKENTAIL-0123456789`;
      const sb = fakeSupabase({
        jobs: JOBS,
        signIn: { access_token: token, user: { id: UID } },
        fail: { "GET /rest/v1/jobs": { status: 401, body: { message: `token ${token} expired` } } }
      });
      await assert.rejects(importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log }), err => {
        assert.ok(!err.message.includes("TOKENTAIL"), err.message);
        assertNoSecrets(err.message, "the error");
        return true;
      });
    } finally { t.close(); }
  });

  test("a secret quoted back as part of a web address, or with spaces around it, is hidden too", async () => {
    const t = setup();
    try {
      const sb = project({ fail: { "GET /rest/v1/jobs": { status: 400, body: {
        message: `bad request ?email=${encodeURIComponent(SECRETS.email)}&password=${encodeURIComponent(SECRETS.password)}`
      } } } });
      await assert.rejects(importFromSupabase({ ...creds(), email: `  ${SECRETS.email}  `, fetch: sb.fetch, ctx: t.ctx, log: t.log }), err => {
        assert.ok(!err.message.includes(encodeURIComponent(SECRETS.email)), err.message);
        assert.ok(!err.message.includes(encodeURIComponent(SECRETS.password)), err.message);
        return true;
      });
      assert.deepEqual(JSON.parse(sb.requests[0].body).email, SECRETS.email, "the login is sent without the spaces");
    } finally { t.close(); }
  });

  test("the log holds counts and document names, never a key, a token or the login", async () => {
    const t = setup();
    try {
      const lines = [];
      const out = await importFromSupabase({ ...creds(), fetch: project().fetch, ctx: t.ctx, log: line => lines.push(String(line)) });
      assert.ok(lines.length > 0);
      assertNoSecrets(lines.join("\n"), "the log");
      assertNoSecrets(JSON.stringify(out), "the result");
      assert.ok(lines.some(line => /3 roles/.test(line)), "it does say how much came over");
      assert.ok(!lines.join("\n").includes(UID), "and not the user id either");
    } finally { t.close(); }
  });

  test("a refused sign-in is reported in a sentence, without the password, and nothing else is asked", async () => {
    const t = setup();
    try {
      const sb = project();
      const lines = [];
      await assert.rejects(
        importFromSupabase({ ...creds(), password: "wrong-PASSWORD-123", fetch: sb.fetch, ctx: t.ctx, log: line => lines.push(String(line)) }),
        err => {
          assert.match(err.message, /sign.?in/i);
          assert.match(err.message, /\.$/);
          assert.ok(!err.message.includes("wrong-PASSWORD-123"));
          assertNoSecrets(err.message, "the error");
          return true;
        });
      assert.equal(sb.requests.length, 1);
      assertNoSecrets(lines.join("\n"), "the log");
      assert.equal(t.store.listJobRows().length, 0);
    } finally { t.close(); }
  });

  test("an error the old project words itself is scrubbed of anything secret before it is shown", async () => {
    const t = setup();
    try {
      // A server that quotes the caller's own credentials back in its error text.
      const sb = project({ fail: { "GET /rest/v1/jobs": { status: 401, body: { message: `JWT ${SECRETS.accessToken} rejected for key ${SECRETS.anonKey}` } } } });
      const lines = [];
      await assert.rejects(
        importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: line => lines.push(String(line)) }),
        err => {
          assert.match(err.message, /401/);
          assertNoSecrets(err.message, "the error");
          return true;
        });
      assertNoSecrets(lines.join("\n"), "the log");
      assert.equal(t.store.listJobRows().length, 0, "a failed read saves nothing");
      assert.equal(t.store.listSettingRows().length, 0);
    } finally { t.close(); }
  });

  test("a network failure is a sentence too", async () => {
    const t = setup();
    try {
      const fetch = async () => { throw new TypeError("fetch failed"); };
      await assert.rejects(importFromSupabase({ ...creds(), fetch, ctx: t.ctx, log: t.log }), err => {
        assert.match(err.message, /reach/i);
        assertNoSecrets(err.message, "the error");
        return true;
      });
    } finally { t.close(); }
  });

  test("a password that is not well-formed text is still just a refused sign-in, not a crash", async () => {
    const t = setup();
    try {
      const sb = project();
      const odd = "half an emoji \ud83d here";
      await assert.rejects(importFromSupabase({ ...creds(), password: odd, fetch: sb.fetch, ctx: t.ctx, log: t.log }), err => {
        assert.match(err.message, /sign-in/i);
        assert.ok(!err.message.includes(odd));
        return true;
      });
    } finally { t.close(); }
  });

  test("missing sign-in values are named, not guessed at, and nothing is sent", async () => {
    const t = setup();
    try {
      const sb = project();
      await assert.rejects(importFromSupabase({ ...creds(), anonKey: "", fetch: sb.fetch, ctx: t.ctx, log: t.log }), /anon key/i);
      await assert.rejects(importFromSupabase({ ...creds(), password: undefined, fetch: sb.fetch, ctx: t.ctx, log: t.log }), /password/i);
      await assert.rejects(importFromSupabase({ ...creds(), url: "not a url", fetch: sb.fetch, ctx: t.ctx, log: t.log }), /address/i);
      assert.equal(sb.requests.length, 0);
    } finally { t.close(); }
  });

  test("the login is never sent over an unencrypted connection", async () => {
    const t = setup();
    try {
      const sb = project();
      await assert.rejects(importFromSupabase({ ...creds(), url: "http://old-project.supabase.co", fetch: sb.fetch, ctx: t.ctx, log: t.log }), /https/i);
      assert.equal(sb.requests.length, 0);
    } finally { t.close(); }
  });

  test("a sign-in answer with no usable user id stops the import before anything is listed", async () => {
    const t = setup();
    try {
      // A user id is put into addresses and cut off document paths, so it must look like one.
      const sb = fakeSupabase({ jobs: JOBS, uid: "../../etc", signIn: { access_token: SECRETS.accessToken, user: { id: "../../etc" } } });
      await assert.rejects(importFromSupabase({ ...creds(), fetch: sb.fetch, ctx: t.ctx, log: t.log }), /user id/i);
      assert.equal(sb.requests.filter(r => r.path.startsWith("/storage/") || r.path.startsWith("/rest/")).length, 0);
    } finally { t.close(); }
  });
});

describe("importFromFolder: originals from a folder on this computer", () => {
  test("Word and PDF files at the top of the folder are copied; everything else is left", () => {
    const t = setup();
    const src = tempDir();
    try {
      fs.writeFileSync(path.join(src.dir, "Resume v2.3.docx"), "resume");
      fs.writeFileSync(path.join(src.dir, "CV.PDF"), "cv");
      fs.writeFileSync(path.join(src.dir, "notes.txt"), "not a document");
      fs.writeFileSync(path.join(src.dir, "~$Resume v2.3.docx"), "word's lock file");
      fs.mkdirSync(path.join(src.dir, "tailored"));
      fs.writeFileSync(path.join(src.dir, "tailored", "Old tailored.docx"), "a copy, not an original");

      const out = importFromFolder({ dir: src.dir, ctx: t.ctx, log: t.log });
      assert.deepEqual(out, { found: 2, saved: 2, unchanged: 0, failed: 0 });
      assert.deepEqual(t.documents.list("").map(f => f.name).sort(), ["CV.PDF", "Resume v2.3.docx"]);
      assert.equal(t.documents.get("Resume v2.3.docx").toString(), "resume");

      // Again: nothing to do. The originals themselves are never changed.
      assert.deepEqual(importFromFolder({ dir: src.dir, ctx: t.ctx, log: t.log }), { found: 2, saved: 0, unchanged: 2, failed: 0 });
      assert.equal(fs.readFileSync(path.join(src.dir, "Resume v2.3.docx"), "utf8"), "resume");
    } finally { src.remove(); t.close(); }
  });

  test("a folder that is not there is reported in a sentence", () => {
    const t = setup();
    try {
      assert.throws(() => importFromFolder({ dir: path.join(t.root, "nope"), ctx: t.ctx, log: t.log }), /folder/i);
      assert.throws(() => importFromFolder({ dir: "", ctx: t.ctx, log: t.log }), /folder/i);
    } finally { t.close(); }
  });
});

describe("the command line", () => {
  const writeConfig = (dir, body) => {
    const file = path.join(dir, "agent-config.json");
    fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
    return file;
  };
  const goodConfig = () => ({ supabase_url: SECRETS.url, supabase_anon_key: SECRETS.anonKey, login_email: SECRETS.email, login_password: SECRETS.password, run: {} });

  // What a later start of the server would find in that data folder.
  function readBack(dataDir) {
    const paths = resolvePaths(dataDir);
    const db = openDb(paths.db);
    try {
      const store = createStore(db);
      return { jobs: store.listJobRows(), settings: store.listSettingRows(), documents: createDocuments(paths.documents).list("").map(f => f.name).sort() };
    } finally { closeDb(db); }
  }

  test("it reads the sign-in from the config file, imports into the data folder and prints counts only", async () => {
    const tmp = tempDir();
    try {
      const config = writeConfig(tmp.dir, goodConfig());
      const dataDir = path.join(tmp.dir, "data");
      const sb = project();
      const lines = [];
      const code = await runCli(["--config", config, "--data-dir", dataDir], { env: {}, fetch: sb.fetch, out: line => lines.push(String(line)) });

      assert.equal(code, 0, lines.join("\n"));
      const back = readBack(dataDir);
      assert.equal(back.jobs.length, 3);
      assert.equal(back.settings.length, 3);
      assert.deepEqual(back.documents, ["CV v1.pdf", "Resume v2.3.docx", "tailored"]);
      const printed = lines.join("\n");
      assertNoSecrets(printed, "the printed output");
      assert.match(printed, /3 roles/);
      assert.match(printed, /5 documents/);
    } finally { tmp.remove(); }
  });

  test("environment variables are used when there is no config file, and win over it when there is", async () => {
    const tmp = tempDir();
    try {
      const env = { SUPABASE_URL: SECRETS.url, SUPABASE_ANON_KEY: SECRETS.anonKey, SUPABASE_LOGIN_EMAIL: SECRETS.email, SUPABASE_LOGIN_PASSWORD: SECRETS.password };
      const lines = [];
      const sb = project();
      const none = path.join(tmp.dir, "no-such-config.json");
      assert.equal(await runCli(["--config", none, "--data-dir", path.join(tmp.dir, "a"), "--no-documents"], { env, fetch: sb.fetch, out: l => lines.push(String(l)) }), 0, lines.join("\n"));
      assert.equal(readBack(path.join(tmp.dir, "a")).jobs.length, 3);

      const stale = writeConfig(tmp.dir, { ...goodConfig(), login_password: "an-old-PASSWORD" });
      const sb2 = project();
      assert.equal(await runCli(["--config", stale, "--data-dir", path.join(tmp.dir, "b"), "--no-documents"], { env, fetch: sb2.fetch, out: l => lines.push(String(l)) }), 0, lines.join("\n"));
      assert.equal(JSON.parse(sb2.requests[0].body).password, SECRETS.password);
      assertNoSecrets(lines.join("\n"), "the printed output");
    } finally { tmp.remove(); }
  });

  test("with all four values in the environment, a broken config file does not stop the import", async () => {
    const tmp = tempDir();
    try {
      const env = { SUPABASE_URL: SECRETS.url, SUPABASE_ANON_KEY: SECRETS.anonKey, SUPABASE_LOGIN_EMAIL: SECRETS.email, SUPABASE_LOGIN_PASSWORD: SECRETS.password };
      const broken = writeConfig(tmp.dir, "{ this is not json");
      const lines = [];
      const code = await runCli(["--config", broken, "--data-dir", path.join(tmp.dir, "data"), "--no-documents"],
        { env, fetch: project().fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 0, lines.join("\n"));
      assert.equal(readBack(path.join(tmp.dir, "data")).jobs.length, 3);
    } finally { tmp.remove(); }
  });

  test("a config file saved by Notepad (with a byte-order mark in front) is read", async () => {
    const tmp = tempDir();
    try {
      const config = writeConfig(tmp.dir, `﻿${JSON.stringify(goodConfig())}`);
      const lines = [];
      const code = await runCli(["--config", config, "--data-dir", path.join(tmp.dir, "data"), "--no-documents"],
        { env: {}, fetch: project().fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 0, lines.join("\n"));
    } finally { tmp.remove(); }
  });

  test("the data folder comes from JOB_HOUND_DATA_DIR when no --data-dir is given, as for the server", async () => {
    const tmp = tempDir();
    try {
      const config = writeConfig(tmp.dir, goodConfig());
      const dataDir = path.join(tmp.dir, "from-env");
      const code = await runCli(["--config", config, "--no-documents"], { env: { JOB_HOUND_DATA_DIR: dataDir }, fetch: project().fetch, out: () => {} });
      assert.equal(code, 0);
      assert.equal(readBack(dataDir).jobs.length, 3);
    } finally { tmp.remove(); }
  });

  test("a config file that is not there and no environment: it says what to do, asks the network nothing, and fails", async () => {
    const tmp = tempDir();
    try {
      const sb = project();
      const lines = [];
      const code = await runCli(["--config", path.join(tmp.dir, "missing.json"), "--data-dir", path.join(tmp.dir, "data")],
        { env: {}, fetch: sb.fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 1);
      assert.equal(sb.requests.length, 0);
      const said = lines.join("\n");
      assert.match(said, /missing\.json/, "it names the file it was given");
      assert.match(said, /supabase_url, supabase_anon_key, login_email and login_password/, "and says what the file holds");
      assert.match(said, /SUPABASE_URL/);
    } finally { tmp.remove(); }
  });

  // With half the sign-in in the environment, "fill them in in missing.json"
  // would send the user to edit a file that is not there: the sentence says
  // so first, then what is missing.
  test("a config file that is not there and half the environment: the file is not there, then what is missing", async () => {
    const tmp = tempDir();
    try {
      const sb = project();
      const lines = [];
      const code = await runCli(["--config", path.join(tmp.dir, "missing.json"), "--data-dir", path.join(tmp.dir, "data")],
        { env: { SUPABASE_URL: SECRETS.url, SUPABASE_ANON_KEY: SECRETS.anonKey }, fetch: sb.fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 1);
      assert.equal(sb.requests.length, 0);
      const said = lines.join("\n");
      assert.match(said, /missing\.json is not there/);
      assert.ok(said.indexOf("missing.json is not there") < said.indexOf("login_email, login_password"), said);
      assert.doesNotMatch(said, /Fill them in in/);
      assertNoSecrets(said, "the printed output");
    } finally { tmp.remove(); }
  });

  // There is no default file: where the sign-in is kept is the user's to say.
  test("with no --config the sign-in comes from the environment alone, and no file is read", async () => {
    const tmp = tempDir();
    try {
      const env = { SUPABASE_URL: SECRETS.url, SUPABASE_ANON_KEY: SECRETS.anonKey, SUPABASE_LOGIN_EMAIL: SECRETS.email, SUPABASE_LOGIN_PASSWORD: SECRETS.password };
      const lines = [];
      const sb = project();
      assert.equal(await runCli(["--data-dir", path.join(tmp.dir, "a"), "--no-documents"], { env, fetch: sb.fetch, out: l => lines.push(String(l)) }), 0, lines.join("\n"));
      assert.equal(JSON.parse(sb.requests[0].body).password, SECRETS.password);
      assert.equal(readBack(path.join(tmp.dir, "a")).jobs.length, 3);

      const none = project();
      const said = [];
      const code = await runCli(["--data-dir", path.join(tmp.dir, "b")], { env: {}, fetch: none.fetch, out: l => said.push(String(l)) });
      assert.equal(code, 1);
      assert.equal(none.requests.length, 0, "with nothing given there is nothing to sign in with");
      assert.match(said.join("\n"), /--config <file>/);
      assert.match(said.join("\n"), /SUPABASE_URL/);
      assert.ok(!fs.existsSync(path.join(tmp.dir, "b")), "it stops before the data folder is made");
    } finally { tmp.remove(); }
  });

  test("with no --config and half the environment, it names what is missing", async () => {
    const tmp = tempDir();
    try {
      const lines = [];
      const sb = project();
      const code = await runCli(["--data-dir", path.join(tmp.dir, "data")], { env: { SUPABASE_URL: SECRETS.url, SUPABASE_ANON_KEY: SECRETS.anonKey }, fetch: sb.fetch, out: l => lines.push(String(l)) });
      assert.equal(code, 1);
      assert.equal(sb.requests.length, 0);
      assert.match(lines.join("\n"), /login_email, login_password/);
      assert.match(lines.join("\n"), /--config <file>/);
      assertNoSecrets(lines.join("\n"), "the printed output");
    } finally { tmp.remove(); }
  });

  test("a config file that is not valid JSON is reported without quoting any of it", async () => {
    const tmp = tempDir();
    try {
      // Half a config: a JSON parser's own error message would quote the text around the mistake.
      const config = writeConfig(tmp.dir, `{ "login_password": "${SECRETS.password}", "supabase_anon_key": "${SECRETS.anonKey}" oops`);
      const lines = [];
      const code = await runCli(["--config", config, "--data-dir", path.join(tmp.dir, "data")], { env: {}, fetch: project().fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 1);
      assertNoSecrets(lines.join("\n"), "the printed output");
      assert.match(lines.join("\n"), /not valid JSON/i);
    } finally { tmp.remove(); }
  });

  // The old app shipped a template of this file with placeholders in it; a
  // copy that still holds them was never filled in.
  test("a config still holding the template's placeholders counts as not filled in", async () => {
    const tmp = tempDir();
    try {
      const template = {
        supabase_url: "https://YOUR-PROJECT.supabase.co", supabase_anon_key: "YOUR-ANON-PUBLIC-KEY",
        login_email: "the-shared-account@example.com", login_password: "the-shared-account-password", run: {}
      };
      const config = writeConfig(tmp.dir, template);
      const sb = project();
      const lines = [];
      const code = await runCli(["--config", config, "--data-dir", path.join(tmp.dir, "data")], { env: {}, fetch: sb.fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 1);
      assert.equal(sb.requests.length, 0);
      assert.match(lines.join("\n"), /fill/i);
    } finally { tmp.remove(); }
  });

  test("an old project with no documents bucket is a finished import (exit 0) that says no documents were found", async () => {
    const tmp = tempDir();
    try {
      const config = writeConfig(tmp.dir, goodConfig());
      const dataDir = path.join(tmp.dir, "data");
      const sb = project({ fail: { "POST /storage/v1/object/list/documents": { status: 400, body: { statusCode: "404", error: "Bucket not found", message: "Bucket not found" } } } });
      const lines = [];
      const code = await runCli(["--config", config, "--data-dir", dataDir], { env: {}, fetch: sb.fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 0, lines.join("\n"));
      assert.equal(readBack(dataDir).jobs.length, 3);
      assert.match(lines.join("\n"), /no documents/i);
      assert.doesNotMatch(lines.join("\n"), /stopped/);
    } finally { tmp.remove(); }
  });

  test("a failed import prints the reason and exits 1, with no secret in sight", async () => {
    const tmp = tempDir();
    try {
      const config = writeConfig(tmp.dir, { ...goodConfig(), login_password: "wrong-PASSWORD-123" });
      const lines = [];
      const code = await runCli(["--config", config, "--data-dir", path.join(tmp.dir, "data")], { env: {}, fetch: project().fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 1);
      assert.match(lines.join("\n"), /sign.?in/i);
      assert.ok(!lines.join("\n").includes("wrong-PASSWORD-123"));
      assertNoSecrets(lines.join("\n"), "the printed output");
    } finally { tmp.remove(); }
  });

  test("--from-folder copies documents from this computer and never signs in anywhere", async () => {
    const tmp = tempDir();
    try {
      const src = path.join(tmp.dir, "originals");
      fs.mkdirSync(src);
      fs.writeFileSync(path.join(src, "Resume v2.3.docx"), "resume");
      fs.writeFileSync(path.join(src, "CV v1.pdf"), "cv");
      fs.writeFileSync(path.join(src, "README.md"), "not a document");
      const dataDir = path.join(tmp.dir, "data");
      const sb = project();
      const lines = [];
      // No config at all: a local copy must not need one.
      const code = await runCli(["--from-folder", src, "--data-dir", dataDir, "--config", path.join(tmp.dir, "missing.json")],
        { env: {}, fetch: sb.fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 0, lines.join("\n"));
      assert.equal(sb.requests.length, 0);
      assert.deepEqual(readBack(dataDir).documents, ["CV v1.pdf", "Resume v2.3.docx"]);
      assert.match(lines.join("\n"), /2 documents/);
    } finally { tmp.remove(); }
  });

  test("under npm, relative paths are taken from the folder the command was typed in, not the server's folder", async () => {
    const tmp = tempDir();
    try {
      fs.mkdirSync(path.join(tmp.dir, "originals"));
      fs.writeFileSync(path.join(tmp.dir, "originals", "Resume.docx"), "resume");
      // What `npm run import:supabase -w @job-hound/server` sets: the script
      // runs in apps/server, and INIT_CWD is where the user was.
      const env = { npm_lifecycle_event: "import:supabase", INIT_CWD: tmp.dir };
      const lines = [];
      const code = await runCli(["--from-folder", "originals", "--data-dir", "data"], { env, fetch: project().fetch, out: line => lines.push(String(line)) });
      assert.equal(code, 0, lines.join("\n"));
      assert.deepEqual(readBack(path.join(tmp.dir, "data")).documents, ["Resume.docx"]);
    } finally { tmp.remove(); }
  });

  test("it works while the server has the same database open", async () => {
    const tmp = tempDir();
    try {
      const config = writeConfig(tmp.dir, goodConfig());
      const dataDir = path.join(tmp.dir, "data");
      // The "server": a second connection that stays open across the import.
      const serverDb = openDb(resolvePaths(dataDir).db);
      try {
        const serverStore = createStore(serverDb);
        serverStore.setSetting("lookups", { kept: true });
        const code = await runCli(["--config", config, "--data-dir", dataDir, "--no-documents"], { env: {}, fetch: project().fetch, out: () => {} });
        assert.equal(code, 0);
        assert.equal(serverStore.listJobRows().length, 3, "the running server reads the imported rows on its next query");
        assert.deepEqual(serverStore.getSetting("lookups"), { kept: true });
      } finally { closeDb(serverDb); }
    } finally { tmp.remove(); }
  });

  test("an option it does not know is refused with the usage text", async () => {
    const lines = [];
    const code = await runCli(["--upload-everything"], { env: {}, fetch: project().fetch, out: line => lines.push(String(line)) });
    assert.equal(code, 2);
    assert.match(lines.join("\n"), /--from-folder/);
  });

  test("run as a program, --help prints the usage and exits on its own", () => {
    const run = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8", timeout: 30000, env: { ...process.env, JOB_HOUND_DATA_DIR: "" } });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /--from-folder/);
    assert.match(run.stdout, /--data-dir/);
    assert.match(run.stdout, /SUPABASE_URL/);
  });

  test("importing the module does not run the importer", async () => {
    // The import at the top of this file already happened; had it run the
    // command line, this process would have tried to sign in for real.
    assert.equal(typeof runCli, "function");
  });
});
