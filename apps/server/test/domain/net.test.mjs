// Which addresses the server may fetch — run with: node --test apps/server/test/domain/net.test.mjs
//
// The server fetches links it did not choose (a posting link, a web search's
// link, wherever either redirects). These pin the shared guard every page
// fetch in the domain goes through. Nothing here reaches the real network:
// the "network" is a stand-in that records what it was asked.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { blockedHostReason, blockedUrlReason, isPublicWebUrl, guardFetch, AddressRefused, MAX_REDIRECTS } from "../../src/domain/net.mjs";
import { reply, fakeFetch } from "./helpers.mjs";

const ME = { ownHostname: "shop-desktop", ownAddresses: ["2a02:1:2:3::5", "203.0.113.7"] };
const moved = (status, location) => ({ ...reply(status, "", { type: "text/html" }), headers: new Map([["location", location]]) });

describe("which hosts are refused (the browser gate's rules, mirrored)", () => {
  test("loopback, private ranges, link-local, the Tailscale range and local names", () => {
    for (const host of [
      "127.0.0.1", "127.8.9.10", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "100.127.255.254", "0.0.0.0", "224.0.0.1",
      "[::1]", "[::]", "[fe80::1]", "[fd7a:115c:a1e0::1]", "[::ffff:7f00:1]", "[64:ff9b::a00:1]",
      "localhost", "app.localhost", "printer.local", "nas.lan", "router.home.arpa", "box.internal", "my-pc.tail1234.ts.net",
      "intranet", "shop-desktop"
    ]) {
      assert.ok(blockedHostReason(host, ME), `${host} must be refused`);
    }
  });

  test("this machine's own addresses are refused even when they are public", () => {
    assert.match(blockedHostReason("203.0.113.7", ME), /own addresses/);
    assert.match(blockedHostReason("[2a02:1:2:3:0:0:0:5]", ME), /own addresses/);
  });

  test("public job sites pass", () => {
    for (const host of ["boards-api.greenhouse.io", "jobs.lever.co", "intel.wd1.myworkdayjobs.com", "careers.betafab.example", "8.8.8.8", "100.128.0.1", "[2606:4700::1111]"]) {
      assert.equal(blockedHostReason(host, ME), null, host);
    }
  });

  test("only http(s) links on a public host may be fetched; every spelling of 127.0.0.1 is caught", () => {
    assert.equal(isPublicWebUrl("https://jobs.lever.co/acme/1", ME), true);
    for (const raw of ["http://2130706433/api/jobs", "http://0x7f.1/x", "http://127.1/", "file:///C:/secrets.txt", "javascript:alert(1)", "ftp://jobs.example.com/", "not a url", ""]) {
      assert.equal(isPublicWebUrl(raw, ME), false, raw);
      assert.ok(blockedUrlReason(raw, ME));
    }
  });
});

describe("guardFetch — checked before anything is sent, redirects followed by hand", () => {
  test("a private address is refused before it is fetched, in a plain sentence", async () => {
    const f = fakeFetch(() => reply(200, "secret settings"));
    const get = guardFetch(f, ME);
    await assert.rejects(get("http://127.0.0.1:8787/api/settings"), e => {
      assert.ok(e instanceof AddressRefused);
      assert.match(e.message, /^127\.0\.0\.1 is on this computer or a private network \(loopback address \(127\.0\.0\.0\/8\)\), so Job Hound did not open it\.$/);
      return true;
    });
    assert.equal(f.calls.length, 0, "nothing was sent");
  });

  test("every request is sent with redirect: \"manual\", whatever the caller asked for", async () => {
    let seen = null;
    const get = guardFetch(async (url, init) => { seen = init.redirect; return reply(200, "ok"); }, ME);
    await get("https://jobs.example.com/1", { redirect: "follow" });
    assert.equal(seen, "manual");
  });

  test("a public link that redirects to a private address is refused at the redirect — the private address is never asked", async () => {
    const f = fakeFetch(url => (url === "https://jobs.example.com/1" ? moved(302, "http://192.168.1.1/admin") : reply(200, "router page")));
    await assert.rejects(guardFetch(f, ME)("https://jobs.example.com/1"), e => {
      assert.ok(e instanceof AddressRefused);
      assert.match(e.message, /^The page redirected to 192\.168\.1\.1, which is on this computer or a private network .*so Job Hound did not follow it\.$/);
      return true;
    });
    assert.deepEqual(f.calls.map(c => c.url), ["https://jobs.example.com/1"]);
  });

  test("a redirect to a public page is followed, relative Locations included", async () => {
    const f = fakeFetch(url =>
      url === "https://jobs.example.com/old" ? moved(301, "/new?x=1")
        : url === "https://jobs.example.com/new?x=1" ? moved(307, "https://careers.example.org/job/1")
          : url === "https://careers.example.org/job/1" ? reply(200, "the posting", { url, type: "text/html" }) : undefined);
    const r = await guardFetch(f, ME)("https://jobs.example.com/old");
    assert.equal(await r.text(), "the posting");
    assert.deepEqual(f.calls.map(c => c.url), ["https://jobs.example.com/old", "https://jobs.example.com/new?x=1", "https://careers.example.org/job/1"]);
  });

  test("a redirect loop ends after a few hops with a plain sentence", async () => {
    let n = 0;
    const f = fakeFetch(() => moved(302, `https://jobs.example.com/${++n}`));
    await assert.rejects(guardFetch(f, ME)("https://jobs.example.com/0"), /^Error: The page redirected more than 5 times, so Job Hound stopped following it\.$/);
    assert.equal(f.calls.length, MAX_REDIRECTS + 1);
  });

  test("a redirect to something that is not a web page (file:, javascript:) is refused", async () => {
    const f = fakeFetch(() => moved(302, "file:///etc/passwd"));
    await assert.rejects(guardFetch(f, ME)("https://jobs.example.com/1"), AddressRefused);
    assert.equal(f.calls.length, 1);
  });

  test("a response that says it landed on a private address is refused", async () => {
    const f = fakeFetch(() => reply(200, "local page", { url: "http://localhost:8787/api/jobs" }));
    await assert.rejects(guardFetch(f, ME)("https://jobs.example.com/1"), AddressRefused);
  });

  test("a 303 becomes a GET without its body; a 307 keeps the method and body", async () => {
    const seen = [];
    const route = async (url, init) => {
      seen.push([url, init.method || "GET", init.body ?? null, init.headers?.["Content-Type"] ?? null]);
      if (url === "https://a.example.com/post") return moved(303, "https://a.example.com/see");
      if (url === "https://a.example.com/keep") return moved(307, "https://a.example.com/kept");
      return reply(200, "ok");
    };
    const get = guardFetch(route, ME);
    await get("https://a.example.com/post", { method: "POST", body: "{}", headers: { "Content-Type": "application/json", "User-Agent": "t" } });
    await get("https://a.example.com/keep", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
    assert.deepEqual(seen, [
      ["https://a.example.com/post", "POST", "{}", "application/json"],
      ["https://a.example.com/see", "GET", null, null],
      ["https://a.example.com/keep", "POST", "{}", "application/json"],
      ["https://a.example.com/kept", "POST", "{}", "application/json"]
    ]);
  });

  test("a redirect with no Location is the answer itself, not a hop", async () => {
    const f = fakeFetch(() => reply(302, "no location"));
    const r = await guardFetch(f, ME)("https://jobs.example.com/1");
    assert.equal(r.status, 302);
    assert.equal(f.calls.length, 1);
  });

  test("the body of a redirect that is followed is let go", async () => {
    let cancelled = 0;
    const hop = { ...moved(302, "https://jobs.example.com/2"), body: { cancel: async () => { cancelled++; } } };
    const f = fakeFetch(url => (url.endsWith("/1") ? hop : reply(200, "ok")));
    await guardFetch(f, ME)("https://jobs.example.com/1");
    assert.equal(cancelled, 1);
  });
});
