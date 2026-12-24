// Shared by the domain tests. Not a test file itself (no ".test." in the name).
import { test } from "node:test";
import assert from "node:assert/strict";

// Some suites are written as chk(name, got, want) and ok(name, condition)
// calls. The value is a function, so a case that throws fails by itself
// instead of ending the whole file.
export const chk = (name, got, want) => test(name, async () => assert.deepStrictEqual(await got(), want));
export const ok = (name, cond) => test(name, async () => assert.ok(await cond()));

/** A fetch Response stand-in: just the parts the domain modules read. */
export const reply = (status, body, { url = "", type = "application/json" } = {}) => ({
  ok: status >= 200 && status < 300, status, url,
  headers: new Map([["content-type", type]]),
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
  text: async () => (typeof body === "string" ? body : JSON.stringify(body))
});

/**
 * A stubbed fetch. `route(url, init)` returns a reply (or undefined → 404).
 * Every call is recorded on `.calls` so a test can assert what was asked for —
 * and that nothing reached for the real network.
 */
export function fakeFetch(route) {
  const calls = [];
  const f = async (url, init = {}) => {
    url = String(url);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method || "GET", body });
    const r = await route(url, { ...init, json: body });
    return r || reply(404, "not found", { type: "text/plain" });
  };
  f.calls = calls;
  return f;
}

/** No waiting between requests in tests. */
export const noSleep = async () => {};
