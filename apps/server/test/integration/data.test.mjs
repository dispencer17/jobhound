// The data the app keeps in sync, over real HTTP against the real app: jobs
// and settings (last write wins), the live feed, and the documents folder.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { boot, fakeRuntime, resumeDocx, T0 } from "./helpers.mjs";

const job = (id, payload, updated_at) => ({ id, payload, updated_at });

describe("jobs and settings", () => {
  test("a job sent with POST comes back from GET, and only a newer write replaces it", async () => {
    const h = await boot();
    try {
      const first = await h.post("/api/jobs", { rows: [job("j1", { company: "Acme", role: "Process Engineer" }, "2026-12-08T09:00:00.000Z")] });
      assert.equal(first.status, 200);
      assert.equal(first.json.applied.length, 1);
      assert.deepEqual(first.json.skipped, []);

      let rows = (await h.get("/api/jobs")).json.rows;
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].payload, { company: "Acme", role: "Process Engineer" });
      assert.equal(rows[0].updated_at, "2026-12-08T09:00:00.000Z");
      assert.equal(rows[0].deleted, false);

      // An older copy (another device that was offline) loses, and so does the
      // same stamp again (a client seeing its own write come back).
      const older = await h.post("/api/jobs", { rows: [job("j1", { company: "Acme", role: "OLD" }, "2026-12-08T08:00:00.000Z")] });
      assert.deepEqual(older.json.skipped, ["j1"]);
      const same = await h.post("/api/jobs", { rows: [job("j1", { company: "Acme", role: "SAME" }, "2026-12-08T09:00:00.000Z")] });
      assert.deepEqual(same.json.skipped, ["j1"]);
      rows = (await h.get("/api/jobs")).json.rows;
      assert.equal(rows[0].payload.role, "Process Engineer");

      // A newer one wins.
      const newer = await h.post("/api/jobs", { rows: [job("j1", { company: "Acme", role: "Senior Process Engineer" }, "2026-12-08T09:30:00.000Z")] });
      assert.equal(newer.json.applied.length, 1);
      rows = (await h.get("/api/jobs")).json.rows;
      assert.equal(rows[0].payload.role, "Senior Process Engineer");

      // A device whose clock is a year fast cannot lock the row for a year:
      // its stamp is taken as "now" (the app's clock), so a later honest edit still wins.
      const fast = await h.post("/api/jobs", { rows: [job("j1", { company: "Acme", role: "From the future" }, "2027-12-08T09:00:00.000Z")] });
      assert.equal(fast.json.applied.length, 1);
      rows = (await h.get("/api/jobs")).json.rows;
      assert.equal(rows[0].updated_at, T0);
      const honest = await h.post("/api/jobs", { rows: [job("j1", { company: "Acme", role: "Honest" }, "2026-12-08T10:05:00.000Z")] });
      assert.equal(honest.json.applied.length, 1);

      // A deleted job is still a row (so the delete syncs), marked deleted.
      await h.post("/api/jobs", { rows: [{ ...job("j1", { company: "Acme" }, "2026-12-08T10:06:00.000Z"), deleted: true }] });
      rows = (await h.get("/api/jobs")).json.rows;
      assert.equal(rows[0].deleted, true);

      // A row the store cannot take is a 400 with a sentence, and nothing is written.
      const bad = await h.post("/api/jobs", { rows: [job("j2", { a: 1 }, "2026-12-08T10:00:00.000Z"), { id: "j3", payload: { a: 1 }, deleted: "false" }] });
      assert.equal(bad.status, 400);
      assert.match(bad.json.error, /Job row 2 has a "deleted" that is not true or false\./);
      assert.equal((await h.get("/api/jobs")).json.rows.length, 1);
    } finally { await h.cleanup(); }
  });

  test("a setting round-trips, older writes lose, and the settings with their own route are refused here", async () => {
    const h = await boot();
    try {
      const profile = { target_titles: ["Process Engineer"], locations: { preferred: ["Richmond, VA"] } };
      const put = await h.put("/api/settings/profile", { payload: profile, updated_at: "2026-12-08T09:00:00.000Z" });
      assert.equal(put.status, 200);
      assert.equal(put.json.applied, true);
      assert.deepEqual((await h.get("/api/settings/profile")).json.row.payload, profile);
      assert.ok((await h.get("/api/settings")).json.rows.some(r => r.key === "profile"));

      const older = await h.put("/api/settings/profile", { payload: { target_titles: [] }, updated_at: "2026-12-08T08:00:00.000Z" });
      assert.equal(older.json.applied, false);
      // The answer carries what is stored, so the device can catch up at once.
      assert.deepEqual(older.json.row.payload, profile);

      for (const key of ["providers", "models", "remote"]) {
        const refused = await h.put(`/api/settings/${key}`, { payload: {} });
        assert.equal(refused.status, 400, key);
        assert.match(refused.json.error, new RegExp(`^The "${key}" setting is changed through /api/${key}, not here\\.$`));
      }
      // A missing setting reads as an empty row, not an error.
      assert.equal((await h.get("/api/settings/nothing-here")).status, 200);
    } finally { await h.cleanup(); }
  });
});

describe("the live feed", () => {
  test("says hello, then carries job, setting and task events as they happen", async () => {
    const runtime = fakeRuntime({ answer: () => ({ summary: "Two roles; keep both.", suggestions: [{ id: "r1", action: "keep", reason: "opened yesterday", confidence: 0.8 }] }) });
    const h = await boot({ runtime });
    const feed = await h.feed();
    try {
      assert.equal(feed.status, 200);
      assert.match(String(feed.headers["content-type"]), /^text\/event-stream/);
      const hello = await feed.next("hello");
      assert.equal(hello.data.reconnect, false);

      await h.post("/api/jobs", { rows: [job("j9", { company: "Feedco" }, "2026-12-08T09:00:00.000Z")] });
      const jobEvent = await feed.next("job", d => d.id === "j9");
      assert.deepEqual(jobEvent.data.payload, { company: "Feedco" });

      await h.put("/api/settings/agent", { payload: { enabled: false } });
      const settingEvent = await feed.next("setting", d => d.key === "agent");
      assert.deepEqual(settingEvent.data.payload, { enabled: false });

      // A skipped write is not news.
      await h.post("/api/jobs", { rows: [job("j9", { company: "Stale" }, "2026-12-08T08:00:00.000Z")] });

      const id = await h.startTask({ kind: "cleanup", roles: [{ id: "r1", status: "Saved" }] });
      const done = await feed.next("task", d => d.id === id && d.state === "done");
      assert.equal(done.data.kind, "cleanup");
      // The feed's task event is the summary, not the whole task.
      assert.equal(done.data.result, undefined);
      assert.ok(!feed.events.some(e => e.event === "job" && e.data?.payload?.company === "Stale"));

      // Event ids only go up, so a reconnecting client can say where it was.
      const ids = feed.events.map(e => Number(e.id)).filter(Number.isFinite);
      assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    } finally {
      feed.close();
      await h.cleanup();
    }
  });
});

describe("documents", () => {
  test("put, list, get and delete, with the bytes exactly as sent", async () => {
    const h = await boot();
    try {
      const bytes = resumeDocx();
      const put = await h.request("PUT", "/api/documents/resumes/Alex%20Resume.docx", { body: bytes });
      assert.equal(put.status, 200);
      assert.deepEqual(put.json, { ok: true, path: "resumes/Alex Resume.docx", size: bytes.length });

      const top = (await h.get("/api/documents")).json.files;
      assert.deepEqual(top.map(f => [f.name, f.isDir]), [["resumes", true]]);
      const inside = (await h.get("/api/documents?prefix=resumes")).json.files;
      assert.equal(inside.length, 1);
      assert.equal(inside[0].path, "resumes/Alex Resume.docx");
      assert.equal(inside[0].size, bytes.length);

      const got = await h.get("/api/documents/resumes/Alex%20Resume.docx");
      assert.equal(got.status, 200);
      assert.ok(got.buffer.equals(bytes));
      assert.match(String(got.headers["content-disposition"]), /^attachment; filename="Alex Resume\.docx"/);
      assert.equal(got.headers["cache-control"], "no-store");

      // It is a real file in the data folder, where the user can open it.
      assert.ok(fs.readFileSync(path.join(h.ctx.paths.documents, "resumes", "Alex Resume.docx")).equals(bytes));

      // An empty upload never replaces a good resume.
      const empty = await h.request("PUT", "/api/documents/resumes/Alex%20Resume.docx", { body: Buffer.alloc(0) });
      assert.equal(empty.status, 400);
      assert.ok((await h.get("/api/documents/resumes/Alex%20Resume.docx")).buffer.equals(bytes));

      const removed = await h.request("DELETE", "/api/documents/resumes/Alex%20Resume.docx");
      assert.equal(removed.status, 200);
      assert.equal(removed.json.removed, true);
      assert.equal((await h.get("/api/documents/resumes/Alex%20Resume.docx")).status, 404);
    } finally { await h.cleanup(); }
  });

  test("a path that tries to leave the documents folder is refused, and nothing is written outside it", async () => {
    const h = await boot();
    try {
      const outside = path.dirname(h.ctx.paths.documents);
      const before = fs.readdirSync(outside).sort();
      // Hidden behind percent-encoding, the ".." reaches the documents store,
      // which refuses it (400).
      for (const attempt of ["..%2F..%2Fescape.txt", "a/..%2F..%2Fescape.txt", "..%5Cescape.txt", "C%3A%2Fescape.txt", "%2Fescape.txt"]) {
        for (const method of ["PUT", "GET", "DELETE"]) {
          const r = await h.request(method, `/api/documents/${attempt}`, method === "PUT" ? { body: Buffer.from("x") } : {});
          assert.equal(r.status, 400, `${method} ${attempt} → ${r.status} ${r.text}`);
          assert.equal(typeof r.json?.error, "string");
        }
      }
      // Written as a path segment ("%2E%2E" is ".." to a URL parser), it is
      // folded away before routing: the address is no document at all.
      for (const method of ["PUT", "GET", "DELETE"]) {
        const r = await h.request(method, "/api/documents/%2E%2E/%2E%2E/escape.txt", method === "PUT" ? { body: Buffer.from("x") } : {});
        assert.ok(r.status >= 400 && r.status < 500, `${method} → ${r.status} ${r.text}`);
      }
      assert.deepEqual(fs.readdirSync(outside).sort(), before);
      assert.equal(fs.existsSync(path.join(outside, "escape.txt")), false);
      // The list refuses it too.
      assert.equal((await h.get("/api/documents?prefix=..")).status, 400);
    } finally { await h.cleanup(); }
  });

  test("saving inside a path where a document already sits is a 409 with a sentence, not a crash", async () => {
    const h = await boot();
    try {
      await h.request("PUT", "/api/documents/notes.txt", { body: Buffer.from("notes") });
      const r = await h.request("PUT", "/api/documents/notes.txt/inside.txt", { body: Buffer.from("x") });
      assert.equal(r.status, 409, r.text);
      assert.match(r.json.error, /^Part of that path is a document, not a folder/);
      assert.equal((await h.get("/api/documents/notes.txt")).text, "notes");
    } finally { await h.cleanup(); }
  });
});
