// Shared setup for the importer tests: a real store on an in-memory database,
// a real documents store in a temp folder, a clock the test moves by hand, and
// a pretend copy of the old Supabase project that records every request made
// to it. No network, no real secrets.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";

export function setup({ start = T0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
  const paths = ensurePaths(resolvePaths(root));
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(start) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  const documents = createDocuments(paths.documents, { now });
  const events = [];
  store.on("job", row => events.push(["job", row.id]));
  store.on("setting", row => events.push(["setting", row.key]));
  const ctx = { paths, store, documents, log, now };
  return {
    root, paths, db, store, documents, clock, now, logged, log, events, ctx,
    // Everything a later read would return, for "nothing changed" checks.
    snapshot: () => JSON.stringify({ jobs: store.listJobRows(), settings: store.listSettingRows() }),
    // Close the database before deleting: Windows refuses to delete an open file.
    close() {
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

/** A temp folder of its own, for config files and folders to copy from. */
export function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
  return { dir, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// Made-up values that look nothing like anything real, so a test can search
// the output for them.
export const SECRETS = {
  url: "https://old-project.supabase.co",
  anonKey: "anon-PUBLIC-key-0123456789abcdef",
  email: "shared-login@example.com",
  password: "correct horse battery staple!",
  accessToken: "access-TOKEN-zyxwvutsrqponmlk",
  refreshToken: "refresh-TOKEN-abcdefghijklmnop"
};
export const UID = "0a1b2c3d-1111-4222-8333-444455556666";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * The old project, in memory.
 * @param {object} o
 * @param {object[]} [o.jobs]      rows of the jobs table (this user's)
 * @param {object[]} [o.settings]  rows of the settings table
 * @param {object} [o.objects]     storage objects: { "<uid>/Resume.docx": { data, updated_at } }
 * @param {number} [o.maxRows]     the most rows one REST call returns, however many are asked for
 * @param {object} [o.fail]        { "<METHOD> <path prefix>": { status, body } } — answer those with an error
 * @returns {{fetch, requests: [{method, url, path, query, headers, body}]}}
 */
export function fakeSupabase({ jobs = [], settings = [], objects = {}, maxRows = 1000, fail = {}, uid = UID, signIn } = {}) {
  const requests = [];

  async function fetch(input, init = {}) {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = String(init.method || "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const body = typeof init.body === "string" ? init.body : null;
    const request = { method, url: url.href, path: url.pathname, query: url.search, headers, body,
      redirect: init.redirect, signal: init.signal };
    requests.push(request);

    for (const [rule, answer] of Object.entries(fail)) {
      const [m, prefix] = rule.split(" ");
      if (m === method && url.pathname.startsWith(prefix)) return json(answer.body ?? { message: "nope" }, answer.status ?? 500);
    }

    if (url.pathname === "/auth/v1/token") {
      const sent = JSON.parse(body || "{}");
      if (method !== "POST" || url.searchParams.get("grant_type") !== "password") return json({ msg: "unsupported" }, 400);
      if (sent.email !== SECRETS.email || sent.password !== SECRETS.password) {
        return json({ error: "invalid_grant", error_description: "Invalid login credentials" }, 400);
      }
      return json(signIn ?? { access_token: SECRETS.accessToken, refresh_token: SECRETS.refreshToken, token_type: "bearer", user: { id: uid } });
    }

    if (url.pathname === "/auth/v1/user" && method === "GET") return json({ id: uid });

    if (url.pathname === "/rest/v1/jobs" || url.pathname === "/rest/v1/settings") {
      if (method !== "GET") return json({ message: "this test project is read-only" }, 405);
      const all = url.pathname.endsWith("jobs") ? jobs : settings;
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Math.min(Number(url.searchParams.get("limit") || maxRows), maxRows);
      return json(all.slice(offset, offset + limit));
    }

    if (url.pathname === "/storage/v1/object/list/documents") {
      if (method !== "POST") return json({ message: "list is a POST" }, 405);
      const { prefix = "", limit = 100, offset = 0 } = JSON.parse(body || "{}");
      // One level under the prefix, as the real API answers: files with an id,
      // folders with id null. With no prefix that is the user-id folder alone.
      const folder = prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
      const seen = new Map();
      for (const [name, o] of Object.entries(objects).sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (!name.startsWith(folder)) continue;
        const rest = name.slice(folder.length);
        const [first, ...deeper] = rest.split("/");
        if (seen.has(first)) continue;
        seen.set(first, deeper.length
          ? { name: first, id: null, updated_at: null, created_at: null, metadata: null }
          : { name: first, id: `obj-${seen.size}`, updated_at: o.updated_at ?? null, created_at: o.updated_at ?? null,
              metadata: { size: o.size ?? Buffer.byteLength(o.data), mimetype: "application/octet-stream" } });
      }
      return json([...seen.values()].slice(offset, offset + limit));
    }

    if (url.pathname.startsWith("/storage/v1/object/documents/")) {
      if (method !== "GET") return json({ message: "this test project is read-only" }, 405);
      const name = decodeURIComponent(url.pathname.slice("/storage/v1/object/documents/".length));
      const o = objects[name];
      if (!o) return json({ statusCode: "404", error: "not_found", message: "Object not found" }, 404);
      // `stream` (a function giving a ReadableStream) plays a body larger than its listing said.
      if (typeof o.stream === "function") return new Response(o.stream(), { status: 200 });
      return new Response(Buffer.from(o.data), { status: 200 });
    }

    return json({ message: `no such route in the test project: ${method} ${url.pathname}` }, 404);
  }

  return { fetch, requests };
}
