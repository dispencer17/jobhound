// The pairing page. No browser is started: the page's markup is checked as
// text, and its script runs here against a handful of stand-in page elements,
// so the behaviour that matters (where the code goes, what the user is told)
// is still exercised.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createHash } from "node:crypto";

import { preparePairPage } from "../../src/http/routes/remote.mjs";

const FILE = new URL("../../src/http/pair.html", import.meta.url);
const html = fs.readFileSync(FILE, "utf8").replace(/\r\n?/g, "\n");
const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
const hashOf = text => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

describe("pair.html: one self-contained file", () => {
  test("nothing is loaded from anywhere: no web addresses, no src, no imports, no images", () => {
    assert.ok(!/https?:|\/\/[a-z0-9]/i.test(html.replace(/\/\/ .*$/gm, "")), "no absolute or protocol-relative address");
    assert.ok(!/\bsrc\s*=/i.test(html));
    assert.ok(!/@import|url\(/i.test(style));
    assert.ok(!/<(img|iframe|object|embed|video|audio|source|link(?![^>]*rel="icon"))\b/i.test(html));
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1]);
    assert.deepEqual(hrefs.sort(), ["/", "/", "data:,"], "only the empty icon (so no favicon request is made) and the way into the app (for a paired phone, and on the computer)");
    assert.equal((html.match(/<script/g) || []).length, 1);
    assert.equal((html.match(/<style/g) || []).length, 1);
  });

  test("nothing the content policy would block: no inline style attributes, no inline event handlers", () => {
    const markup = html.replace(script, "").replace(style, "");
    assert.ok(!/\sstyle\s*=/i.test(markup));
    assert.ok(!/\son[a-z]+\s*=/i.test(markup));
    assert.ok(!/javascript:/i.test(html));
    assert.ok(!/\beval\(|new Function|innerHTML|document\.write|insertAdjacentHTML/.test(script), "text from the server is only ever shown as text");
  });

  test("the form cannot send the code anywhere by itself", () => {
    const form = /<form[^>]*>/.exec(html)[0];
    assert.ok(!/action=|method=/i.test(form));
    assert.match(html, /<meta name="referrer" content="no-referrer">/);
    assert.ok(!/localStorage|sessionStorage|document\.cookie|indexedDB|sendBeacon|WebSocket|XMLHttpRequest|window\.open|postMessage/.test(script));
  });

  test("it is built for a phone, in light and dark", () => {
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.match(html, /<meta name="color-scheme" content="light dark">/);
    assert.match(style, /@media \(prefers-color-scheme: dark\)/);
    const code = /<input id="code"[^>]*>/.exec(html)[0];
    assert.match(code, /inputmode="numeric"/);
    assert.match(code, /autocomplete="one-time-code"/);
    const name = /<input id="name"[^>]*>/.exec(html)[0];
    assert.match(name, /maxlength="60"/);
    assert.match(html, /<label for="code">/);
    assert.match(html, /<label for="name">/);
    assert.match(html, /<button id="pair" type="submit">Pair<\/button>/);
    assert.match(style, /font: 16px/, "16px text in the fields, or iOS zooms the page on focus");
    assert.match(html, /<noscript>/);
  });

  test("no model, provider or internal name leaks into what the user reads", () => {
    const words = html.replace(script, "").replace(style, "").replace(/<[^>]+>/g, " ");
    assert.ok(!/token|cookie|session|endpoint|API|JSON|HTTP|localhost|server/i.test(words), words.replace(/\s+/g, " "));
  });
});

describe("preparePairPage: the content policy", () => {
  test("allows exactly this file's script and style, and connections to this server only", () => {
    const { body, csp } = preparePairPage(html);
    assert.equal(body.toString("utf8"), html);
    assert.equal(csp, [
      "default-src 'none'", `script-src ${hashOf(script)}`, `style-src ${hashOf(style)}`, "img-src data:", "connect-src 'self'",
      "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"
    ].join("; "));
    assert.ok(!csp.includes("unsafe-inline") && !csp.includes("unsafe-eval") && !csp.includes("*"));
  });

  test("a Windows checkout (CR LF) is served and hashed as LF, the way a browser reads it", () => {
    const windows = preparePairPage(html.replace(/\n/g, "\r\n"));
    const unix = preparePairPage(html);
    assert.equal(windows.csp, unix.csp);
    assert.ok(windows.body.equals(unix.body));
    assert.ok(!windows.body.includes("\r"));
  });

  test("a file with no script or style gets 'none' rather than an empty (and so ignored) rule", () => {
    const { csp } = preparePairPage("<!doctype html><p>hi</p>");
    assert.match(csp, /script-src 'none'; style-src 'none'/);
  });

  test("every inline block gets its own hash", () => {
    const { csp } = preparePairPage("<style>a{}</style><script>1</script><script>2</script>");
    assert.ok(csp.includes(`script-src ${hashOf("1")} ${hashOf("2")};`));
    assert.ok(csp.includes(`style-src ${hashOf("a{}")};`));
  });
});

// ── The script, run against stand-in elements ──────────────────────────────
function element(id) {
  const listeners = {};
  return {
    id, value: "", textContent: "", className: "", disabled: false, focused: 0, selected: 0,
    hidden: id === "message" || id === "already" || id === "here",
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type, event = {}) { for (const fn of listeners[type] || []) fn(event); },
    focus() { this.focused++; },
    select() { this.selected++; }
  };
}

const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === undefined) throw new SyntaxError("not JSON"); return body; } });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };

// By default the stand-in server behaves like the real one: once a claim
// succeeds, the browser holds the cookie and health no longer asks to pair.
async function openPage({ search = "", userAgent = "", claim, health } = {}) {
  const state = { paired: false };
  claim ||= () => { state.paired = true; return answer(200, { ok: true, device: { id: "d1", name: "x" } }); };
  health ||= () => answer(200, state.paired ? { ok: true, version: "0.1.0" } : { ok: true, needsPairing: true });
  const el = Object.fromEntries(["pair-form", "code", "name", "pair", "message", "already", "here", "lead", "foot"].map(id => [id, element(id)]));
  el.pair.textContent = "Pair";
  const seen = { fetch: [], replaced: [], history: [] };
  const sandbox = {
    document: { getElementById: id => el[id] ?? null },
    location: { search, pathname: "/pair", replace: url => seen.replaced.push(url) },
    history: { replaceState: (...args) => seen.history.push(args) },
    navigator: { userAgent },
    URLSearchParams,
    fetch: async (url, init = {}) => {
      seen.fetch.push({ url, init });
      return url === "/api/health" ? health() : claim(url, init);
    }
  };
  vm.runInNewContext(script, sandbox, { filename: "pair.html <script>" });
  await settle();
  const claims = () => seen.fetch.filter(f => f.url !== "/api/health");
  async function submit() {
    let prevented = false;
    el["pair-form"].fire("submit", { preventDefault() { prevented = true; } });
    await settle();
    return prevented;
  }
  return { el, seen, claims, submit };
}

describe("pair.html: the script", () => {
  test("the code from the link is filled in and taken out of the address bar", async () => {
    const page = await openPage({ search: "?code=123456" });
    assert.equal(page.el.code.value, "123456");
    assert.deepEqual(JSON.parse(JSON.stringify(page.seen.history)), [[null, "", "/pair"]]);
    assert.equal(page.claims().length, 0, "nothing is sent until the user presses Pair");
    assert.equal(page.el.message.hidden, true);
  });

  test("only digits are taken from the link, six at most; no code in the link leaves the field empty", async () => {
    assert.equal((await openPage({ search: "?code=12-34%2056x9" })).el.code.value, "123456");
    assert.equal((await openPage({ search: "?code=1234567890" })).el.code.value, "123456");
    assert.equal((await openPage({ search: "?code=%3Cscript%3E" })).el.code.value, "");
    const plain = await openPage({ search: "" });
    assert.equal(plain.el.code.value, "");
    assert.equal(plain.seen.history.length, 0);
    assert.equal((await openPage({ search: "?other=1" })).seen.history.length, 0);
  });

  test("the device name starts as a sensible guess the user can change", async () => {
    const ua = {
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1": "iPhone",
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1": "iPad",
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36": "Android phone",
      "Mozilla/5.0 (Linux; Android 15; SM-X910) AppleWebKit/537.36 Chrome/131.0 Safari/537.36": "Android tablet",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15": "Mac",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36": "Windows computer",
      "SomethingElse/1.0": "",
      "": ""
    };
    for (const [userAgent, expected] of Object.entries(ua)) assert.equal((await openPage({ userAgent })).el.name.value, expected, userAgent);
  });

  test("typing keeps only digits", async () => {
    const page = await openPage();
    page.el.code.value = "12a 34-5678";
    page.el.code.fire("input");
    assert.equal(page.el.code.value, "123456");
  });

  test("Pair posts the code and name to this server only, then opens the app", async () => {
    const page = await openPage({ search: "?code=004200" });
    page.el.name.value = "Kitchen iPad";
    assert.equal(await page.submit(), true, "the browser's own form submit is stopped");

    assert.equal(page.claims().length, 1);
    const { url, init } = page.claims()[0];
    assert.equal(url, "/api/pair/claim");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.redirect, "error", "a redirect must never carry the code to another address");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.deepEqual(JSON.parse(init.body), { code: "004200", name: "Kitchen iPad" });

    assert.deepEqual(page.seen.replaced, ["/"]);
    assert.equal(page.el.message.textContent, "Paired. Opening Job Hound…");
    assert.equal(page.el.message.className, "message ok");
    assert.equal(page.el.pair.disabled, true, "no second tap while the app opens");
  });

  test("the code never appears in an address the page asks for", async () => {
    const page = await openPage({ search: "?code=918273" });
    await page.submit();
    for (const { url } of page.seen.fetch) {
      assert.match(url, /^\/[a-z]/, "same server, by path");
      assert.ok(!url.includes("918273"));
    }
    assert.ok(!JSON.stringify(page.seen.replaced).includes("918273"));
    assert.ok(!JSON.stringify(page.seen.history).includes("918273"));
  });

  test("a refusal shows the server's sentence and lets the user try again", async () => {
    const sentence = "That code isn't right. Check the code on the computer and try again.";
    const page = await openPage({ search: "?code=111111", claim: () => answer(403, { ok: false, error: sentence }) });
    await page.submit();
    assert.equal(page.el.message.textContent, sentence);
    assert.equal(page.el.message.className, "message error");
    assert.equal(page.el.message.hidden, false);
    assert.equal(page.el.pair.disabled, false);
    assert.equal(page.el.pair.textContent, "Pair");
    assert.deepEqual(page.seen.replaced, []);
    assert.equal(page.el.code.focused, 1);

    await page.submit();
    assert.equal(page.claims().length, 2, "a second try is sent");
  });

  test("an answer that is not what was expected still ends in a plain sentence, never in the app", async () => {
    for (const claim of [() => answer(500, undefined), () => answer(200, undefined), () => answer(200, { ok: false }), () => answer(200, null),
      () => answer(403, { ok: false, error: { nested: true } }), () => answer(404, "Not found")]) {
      const page = await openPage({ search: "?code=111111", claim });
      await page.submit();
      assert.equal(page.el.message.textContent, "Pairing didn't work. Make a new code on the computer and try again.");
      assert.deepEqual(page.seen.replaced, []);
      assert.equal(page.el.pair.disabled, false);
    }
  });

  test("a browser that refused to keep the pairing is told so, instead of being sent round to this page again", async () => {
    // The claim worked, but the browser threw the cookie away (cookies blocked):
    // health still says this device needs pairing.
    const page = await openPage({ search: "?code=111111", health: () => answer(200, { ok: true, needsPairing: true }) });
    await page.submit();
    assert.equal(page.claims().length, 1);
    assert.deepEqual(page.seen.replaced, [], "not sent to the app, which would only send it back here");
    assert.match(page.el.message.textContent, /^This browser didn't keep the pairing\. .*cookies.*new code on the computer.*\.$/);
    assert.equal(page.el.message.className, "message error");
    assert.equal(page.el.pair.disabled, false);
  });

  test("if that check cannot be made, the app is opened anyway", async () => {
    let calls = 0;
    const page = await openPage({ search: "?code=111111", health: () => { calls++; if (calls > 1) throw new TypeError("Failed to fetch"); return answer(200, { ok: true, needsPairing: true }); } });
    await page.submit();
    assert.deepEqual(page.seen.replaced, ["/"]);
  });

  test("no connection → a sentence about the connection", async () => {
    const page = await openPage({ search: "?code=111111", claim: () => { throw new TypeError("Failed to fetch"); } });
    await page.submit();
    assert.match(page.el.message.textContent, /^Couldn't reach Job Hound\. .*try again\.$/);
    assert.ok(!page.el.message.textContent.includes("Failed to fetch"));
    assert.equal(page.el.pair.disabled, false);
    assert.deepEqual(page.seen.replaced, []);
  });

  test("fewer than six digits → asked for the code, nothing sent", async () => {
    const page = await openPage({ search: "?code=12345" });
    await page.submit();
    assert.equal(page.claims().length, 0);
    assert.equal(page.el.message.textContent, "Enter the 6-digit code shown on the computer.");
    assert.equal(page.el.message.hidden, false);
    assert.equal(page.el.code.focused, 1);
  });

  test("a device that is already paired is told so; one that is not, or cannot tell, is not", async () => {
    assert.equal((await openPage({ health: () => answer(200, { ok: true, version: "0.1.0" }) })).el.already.hidden, false);
    assert.equal((await openPage({ health: () => answer(200, { ok: true, needsPairing: true }) })).el.already.hidden, true);
    // A browser on this computer that Job Hound did not let in cannot open it either.
    assert.equal((await openPage({ health: () => answer(200, { ok: true, app: "job-hound", api: 2, locked: true }) })).el.already.hidden, true);
    assert.equal((await openPage({ health: () => answer(401, { ok: false, error: "x" }) })).el.already.hidden, true);
    assert.equal((await openPage({ health: () => answer(200, undefined) })).el.already.hidden, true);
    assert.equal((await openPage({ health: () => { throw new TypeError("Failed to fetch"); } })).el.already.hidden, true);
  });

  test("on the computer Job Hound runs on (health says locked) the page says pairing is for phones and how to open Job Hound there, instead of the code form", async () => {
    // A browser here gets `locked` whether or not Job Hound let it in: this
    // page sends no page token. A code typed here would only be refused.
    const here = await openPage({ search: "?code=123456", health: () => answer(200, { ok: true, app: "job-hound", api: 2, locked: true }) });
    assert.equal(here.el.here.hidden, false);
    assert.equal(here.el["pair-form"].hidden, true, "no code form");
    assert.equal(here.el.lead.hidden, true);
    assert.equal(here.el.foot.hidden, true);
    assert.equal(here.el.already.hidden, true);
    assert.equal(here.claims().length, 0);
    assert.match(html, /<p class="note" id="here" hidden>[^<]*npm run open[^<]*<a href="\/">/);
    // Anywhere else the form stays.
    for (const health of [() => answer(200, { ok: true, needsPairing: true }), () => answer(200, { ok: true, version: "0.1.0" }), () => { throw new TypeError("Failed to fetch"); }]) {
      const page = await openPage({ health });
      assert.equal(page.el.here.hidden, true);
      assert.notEqual(page.el["pair-form"].hidden, true);
    }
  });
});
