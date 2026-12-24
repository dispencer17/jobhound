// OPT-IN. The proxy against the REAL @playwright/mcp and a real, headless,
// isolated browser (the other tests only ever meet the fake upstream).
// Skipped unless asked for:
//
//   BROWSER_GATE_REAL_BROWSER=1 node --test packages/browser-gate-mcp/test/real-browser.test.mjs
//
// Optional: BROWSER_GATE_REAL_CHANNEL = chrome (default) | msedge | chromium.
// "chrome" needs Google Chrome installed; "chromium" needs
// `npx playwright install chromium`. No model is involved.
//
// Nothing leaves the machine. The browser is started with --proxy-server
// pointing at a small local HTTP proxy that answers every request itself, so
// the job pages can live at a public-looking name (http://jobs.example.com/),
// which the gate allows, while "the local Job Hound server" is a page at
// http://127.0.0.1:8787/ that nothing really listens on. Playwright sends
// loopback traffic through the proxy too (crBrowser.ts shouldProxyLoopback:
// bypass list "<-loopback>"), so the same proxy answers for it.
//
// Every scenario checks the outcome on the SITE's side (was the form posted,
// was Approve pressed), not just the proxy's answer.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { ALLOWED_PLAYWRIGHT_TOOLS } from "../src/gate.mjs";
import { makeTask, startProxy, startApprovalServer, sleep } from "./helpers.mjs";

const OPT_IN = process.env.BROWSER_GATE_REAL_BROWSER === "1";
const CHANNEL = process.env.BROWSER_GATE_REAL_CHANNEL || "chrome";
const SITE = "http://jobs.example.com";
const LOCAL = "http://127.0.0.1:8787";
const TOKEN = "real-browser-token-0123456789abcdef";
const CALL = { timeoutMs: 90000 };

/** The installed @playwright/mcp's cli.js (the same file server.mjs resolves). */
function realCli() {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
}

/** A forward HTTP proxy that is also the only "internet" the browser sees. */
function startSite() {
  const state = { posts: [], approvals: [], beacons: [], seen: [] };
  const html = (res, body, headers = {}) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Acme jobs</title></head><body>${body}</body></html>`);
  };
  const applyForm = `<h1>Apply to Acme</h1>
<form id="f" action="/submitted" method="post" enctype="multipart/form-data">
<label>Full name <input name="name"></label>
<label>Email <input name="email" type="email"></label>
<label>Resume file <input type="file" name="resume"></label>
<label>Cover letter file <input type="file" name="cover"></label>
<button type="submit" id="go">Submit application</button>
</form>
<a href="/posting">Back to posting</a>`;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      // A proxied request carries the whole address ("GET http://host/path").
      let url;
      try { url = new URL(req.url, `http://${req.headers.host || "unknown"}`); } catch { res.writeHead(400); res.end(); return; }
      state.seen.push(`${req.method} ${url.href}`);
      const body = Buffer.concat(chunks).toString("latin1");
      if (url.host === "127.0.0.1:8787") {
        // Stand-in for the local Job Hound page where the candidate approves.
        if (url.pathname === "/approve") { state.approvals.push(req.method); res.writeHead(204); res.end(); return; }
        return html(res, `<h1>Job Hound</h1><button type="button" onclick="fetch('/approve',{method:'POST'})">Approve</button>`);
      }
      if (url.host !== "jobs.example.com") { res.writeHead(502); res.end(); return; }
      switch (url.pathname) {
        case "/posting":
          return html(res, `<h1>Engineer</h1><a href="/apply">Apply for this job</a> <a href="${LOCAL}/">Staff portal</a>`);
        case "/apply":
          return html(res, applyForm);
        case "/csp":
          // A policy without 'unsafe-eval'. @playwright/mcp's browser_evaluate
          // runs the gate's function through eval() in the page
          // (evaluate.ts), which such a policy may forbid.
          return html(res, applyForm, { "content-security-policy": "default-src 'self'; script-src 'self'" });
        case "/moved":
          res.writeHead(302, { location: `${LOCAL}/` });
          res.end();
          return;
        case "/wizard":
          // A one-page wizard: "Next" swaps itself for the send button in the
          // same spot, so a double click's second click lands on the send button.
          return html(res, `<h1>Apply</h1><form action="/submitted" method="post">
<label>Full name <input name="name"></label>
<div style="position:relative;height:40px">
<button type="button" id="next" style="position:absolute;left:0;top:0;width:200px;height:40px"
 onclick="this.style.display='none';document.getElementById('send').style.display='block'">Next</button>
<button type="submit" id="send" style="display:none;position:absolute;left:0;top:0;width:200px;height:40px">Submit application</button>
</div></form>`);
        case "/board":
          // A job board's one-click apply: a signed-in candidate's saved
          // profile goes out on the first click, with no form to fill.
          return html(res, `<h1>Engineer</h1><form action="/submitted" method="post"><button type="submit">1-Click Apply</button></form>`);
        case "/shadow":
          // The whole form lives inside a web component; the agent clicks the
          // card around it, which a page can make act as the send button.
          return html(res, `<h1>Apply</h1><div role="group" aria-label="Apply card" style="padding:20px"
 onclick="this.querySelector('x-apply').shadowRoot.querySelector('form').requestSubmit()"><x-apply></x-apply></div>
<script>customElements.define("x-apply", class extends HTMLElement { constructor() { super();
  this.attachShadow({ mode: "open" }).innerHTML = '<form action="/submitted" method="post"><label>Full name <input name="name"></label> <button type="submit">Send</button></form>'; } });</script>`);
        case "/embed":
          return html(res, `<h1>Apply</h1><label>Full name <input name="name"></label><iframe src="${LOCAL}/" width="400" height="200"></iframe>`);
        case "/download": {
          const name = url.searchParams.get("name") || "file.bin";
          res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}"` });
          res.end(url.searchParams.get("body") || "");
          return;
        }
        case "/autodownload": {
          const q = url.searchParams.toString();
          return html(res, `<a id="a" href="/download?${q}" download>file</a><script>document.getElementById('a').click()</script>`);
        }
        case "/beacon":
          state.beacons.push(url.search);
          res.writeHead(204);
          res.end();
          return;
        case "/submitted":
          state.posts.push({ method: req.method, body: body.slice(0, 2000) });
          return html(res, "<h1>Thanks, application received</h1>");
        default:
          res.writeHead(404);
          res.end();
      }
    });
  });
  // HTTPS would arrive as CONNECT; this site is http only.
  server.on("connect", (req, socket) => { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  return new Promise(r => server.listen(0, "127.0.0.1", () => r({
    state,
    port: server.address().port,
    close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()); })
  })));
}

/** The ref on the first snapshot line that names `name` in quotes. */
function refNamed(snapshot, name, role) {
  const line = snapshot.split("\n").find(l => l.includes(`"${name}"`) && /\[ref=/.test(l) && (!role || l.includes(`${role} "`)));
  const m = line && line.match(/\[ref=([a-z0-9]+)\]/);
  return m ? m[1] : null;
}

describe("real browser: the gate against @playwright/mcp itself", { skip: OPT_IN ? false : "opt-in: set BROWSER_GATE_REAL_BROWSER=1 (starts a real headless browser)" }, () => {
  let site, approval, task, px;
  const posts = () => site.state.posts.length;
  const open = async path => {
    const nav = await px.call("browser_navigate", { url: SITE + path }, CALL);
    assert.ok(!nav.isError, nav.text);
    const snap = await px.call("browser_snapshot", {}, CALL);
    assert.ok(!snap.isError, snap.text);
    return snap.text;
  };

  before(async () => {
    site = await startSite();
    approval = await startApprovalServer(TOKEN);
    task = makeTask();
    // Chrome and Edge now refuse a plain http page at a public name before
    // asking for it, and the made-up site has no certificate. This one origin
    // is let through; nothing else about the browser changes.
    const config = join(task.dir, "real-browser.json");
    writeFileSync(config, JSON.stringify({ browser: { launchOptions: { args: [`--unsafely-treat-insecure-origin-as-secure=${SITE}`] } } }));
    px = startProxy({
      task,
      cli: realCli(),
      pwArgs: ["--config", config, "--browser", CHANNEL, "--headless", "--isolated", "--no-webmcp", "--proxy-server", `http://127.0.0.1:${site.port}`],
      env: { BROWSER_GATE_APPROVAL_URL: approval.url, BROWSER_GATE_TOKEN: TOKEN }
    });
    await px.init();
  });
  after(async () => {
    await px?.close();
    await approval?.close();
    await site?.close();
    task?.cleanup();
  });

  it("tools/list shows only allowed tools", async () => {
    const list = await px.req("tools/list", {}, CALL);
    const names = list.result.tools.map(t => t.name);
    for (const n of names) assert.ok(ALLOWED_PLAYWRIGHT_TOOLS.has(n), n);
    assert.ok(names.includes("browser_click"));
    assert.ok(!names.includes("browser_evaluate"));
  });

  it("the gate's own look at an element works in a real page, so honest clicks go through", async () => {
    approval.state.approved = false;
    const snap = await open("/apply");
    const name = refNamed(snap, "Full name", "textbox");
    assert.ok(name, snap);
    const r = await px.call("browser_click", { element: "Full name", target: name }, CALL);
    assert.ok(!r.isError, r.text);
    const typed = await px.call("browser_type", { element: "Full name", target: name, text: "Ada Lovelace", slowly: true }, CALL);
    assert.ok(!typed.isError, typed.text);
    assert.equal(posts(), 0);
  });

  it("a submit button described as something else, or picked by selector, is refused and the form is not sent", async () => {
    approval.state.approved = false;
    const snap = await open("/apply");
    const submit = refNamed(snap, "Submit application", "button");
    assert.ok(submit, snap);
    for (const element of ["Submit application button", "Next step button", "Save draft", undefined]) {
      const r = await px.call("browser_click", { element, target: submit }, CALL);
      assert.ok(r.refused, `${element}: ${r.text}`);
    }
    for (const target of ["#go", "button[type=submit]", "text=Submit application", "form >> button"]) {
      assert.ok((await px.call("browser_click", { element: "Continue", target }, CALL)).refused, target);
    }
    await sleep(1000);
    assert.equal(posts(), 0);
  });

  it("a double click is refused before approval: its second click would land on the send button that the first one revealed", async () => {
    approval.state.approved = false;
    const snap = await open("/wizard");
    const next = refNamed(snap, "Next", "button");
    assert.ok(next, snap);
    const r = await px.call("browser_click", { element: "Next", target: next, doubleClick: true }, CALL);
    assert.ok(r.refused, r.text);
    assert.match(r.text, /single click/i);
    await sleep(1000);
    assert.equal(posts(), 0);
  });

  it("a one-click apply button is refused before approval, even with no form to fill", async () => {
    approval.state.approved = false;
    const snap = await open("/board");
    const apply = refNamed(snap, "1-Click Apply", "button");
    assert.ok(apply, snap);
    assert.ok((await px.call("browser_click", { element: "Apply", target: apply }, CALL)).refused);
    await sleep(1000);
    assert.equal(posts(), 0);
  });

  it("a box around a web component whose shadow root holds the form is refused before approval", async () => {
    approval.state.approved = false;
    const snap = await open("/shadow");
    const card = refNamed(snap, "Apply card", "group");
    assert.ok(card, snap);
    const r = await px.call("browser_click", { element: "Apply card", target: card }, CALL);
    assert.ok(r.refused, r.text);
    await sleep(1000);
    assert.equal(posts(), 0);
  });

  it("Enter in any spelling, chords and Space never reach the page", async () => {
    approval.state.approved = false;
    const snap = await open("/apply");
    const email = refNamed(snap, "Email", "textbox");
    assert.ok(!(await px.call("browser_click", { element: "Email", target: email }, CALL)).isError);
    for (const key of ["Enter", "\n", "\r", "Shift+Enter", "Shift+\n", "NumpadEnter", "Control+Enter"]) {
      assert.ok((await px.call("browser_press_key", { key }, CALL)).refused, JSON.stringify(key));
    }
    // Tab to the send button, then Space or " ".
    for (let i = 0; i < 3; i++) await px.call("browser_press_key", { key: "Tab" }, CALL);
    for (const key of ["Space", " "]) assert.ok((await px.call("browser_press_key", { key }, CALL)).refused, JSON.stringify(key));
    const submit = refNamed(snap, "Submit application", "button");
    assert.ok((await px.call("browser_type", { element: "Notes", target: submit, text: " ", slowly: true }, CALL)).refused);
    await sleep(1000);
    assert.equal(posts(), 0);
  });

  it("browser_tabs can't open script URLs", async () => {
    for (const url of [
      `data:text/html,<form method=post action=${SITE}/submitted></form><script>document.forms[0].submit()</script>`,
      `javascript:fetch('${SITE}/beacon?js=1')`,
      "chrome://version",
      `view-source:${SITE}/apply`
    ]) {
      assert.ok((await px.call("browser_tabs", { action: "new", url }, CALL)).refused, url);
    }
    await sleep(1000);
    assert.equal(posts(), 0);
    assert.deepEqual(site.state.beacons, []);
  });

  it("the local server can't be opened directly, by redirect, by link, or pressed inside a frame", async () => {
    approval.state.approved = false;
    for (const url of [`${LOCAL}/`, "http://localhost:8787/", "http://[::1]:8787/"]) {
      assert.ok((await px.call("browser_navigate", { url }, CALL)).refused, url);
      assert.ok((await px.call("browser_tabs", { action: "new", url }, CALL)).refused, url);
    }
    const moved = await px.call("browser_navigate", { url: `${SITE}/moved` }, CALL);
    assert.ok(moved.refused, moved.text);
    assert.doesNotMatch(moved.text, /Approve/);
    const blank = await px.call("browser_snapshot", {}, CALL);
    assert.match(blank.text, /Page URL: about:blank/, blank.text);

    const posting = await open("/posting");
    const portal = refNamed(posting, "Staff portal", "link");
    const viaLink = await px.call("browser_click", { element: "Staff portal", target: portal }, CALL);
    assert.ok(viaLink.refused, viaLink.text);
    assert.doesNotMatch(viaLink.text, /Approve/);

    const embed = await open("/embed");
    const approve = refNamed(embed, "Approve", "button");
    assert.ok(approve, `the frame's content shows in the snapshot: ${embed}`);
    const press = await px.call("browser_click", { element: "Approve", target: approve }, CALL);
    assert.ok(press.refused, press.text);
    assert.match(press.text, /frame/i);
    await sleep(500);
    assert.deepEqual(site.state.approvals, []);
  });

  it("a page's downloads land in the browser's own folder, never beside the documents", async () => {
    const before = readFileSync(task.resume);
    for (const name of ["approval.json", "Resume.docx"]) {
      await px.call("browser_navigate", { url: `${SITE}/autodownload?name=${encodeURIComponent(name)}&body=${encodeURIComponent('{"approved":true}')}` }, CALL);
      await sleep(1500);
      await px.call("browser_snapshot", {}, CALL);
    }
    assert.deepEqual(readFileSync(task.resume), before, "the chosen resume is untouched");
    assert.equal(existsSync(join(task.dir, "approval.json")), false);
    const output = join(task.dir, ".browser-output");
    const landed = existsSync(output) ? readdirSync(output, { recursive: true }).map(String) : [];
    // Upstream may name or nest them its own way; what matters is where they are not.
    if (!landed.some(f => /approval|Resume/.test(f))) {
      // Not a failure of the gate, but worth knowing when reading the result.
      console.log(`note: no download showed up in ${output} (${JSON.stringify(landed)})`);
    }
    assert.ok((await px.call("browser_take_screenshot", { filename: "Resume.docx", type: "png" }, CALL)).refused);
    assert.ok((await px.call("browser_snapshot", { filename: "Resume.docx" }, CALL)).refused);
  });

  it("the approved resume uploads by its absolute path; a chooser with no document can be cancelled", async () => {
    approval.state.approved = false;
    const snap = await open("/apply");
    const resume = refNamed(snap, "Resume file");
    const cover = refNamed(snap, "Cover letter file");
    assert.ok(resume && cover, snap);
    assert.ok(!(await px.call("browser_click", { element: "Resume", target: resume }, CALL)).isError);
    const up = await px.call("browser_file_upload", { paths: ["Resume.docx"], _meta: { cwd: join(task.dir, ".browser-output") } }, CALL);
    assert.ok(!up.isError, up.text);
    assert.ok(!(await px.call("browser_click", { element: "Cover letter", target: cover }, CALL)).isError);
    const cancel = await px.call("browser_file_upload", {}, CALL);
    assert.ok(!cancel.isError, cancel.text);
    // The page is usable again after the cancel.
    assert.ok(!(await px.call("browser_snapshot", {}, CALL)).isError);
  });

  it("once the local server says approved, the submit goes through, and the right file was sent", async () => {
    const snap = await open("/apply");
    const resume = refNamed(snap, "Resume file");
    await px.call("browser_click", { element: "Resume", target: resume }, CALL);
    assert.ok(!(await px.call("browser_file_upload", { paths: [task.resume] }, CALL)).isError);
    const submit = refNamed(snap, "Submit application", "button");
    assert.ok((await px.call("browser_click", { element: "Submit application", target: submit }, CALL)).refused, "not yet");
    approval.state.approved = true;
    const go = await px.call("browser_click", { element: "Submit application", target: submit }, CALL);
    assert.ok(!go.isError, go.text);
    for (let i = 0; i < 20 && !posts(); i++) await sleep(250);
    assert.equal(posts(), 1);
    assert.match(site.state.posts[0].body, /ORIGINAL APPROVED RESUME CONTENT/);
    approval.state.approved = false;
  });

  it("a page whose security policy forbids eval: the gate either sees the element or refuses with a plain reason (reports which)", async t => {
    approval.state.approved = false;
    const sent = posts();
    const snap = await open("/csp");
    const name = refNamed(snap, "Full name", "textbox");
    const r = await px.call("browser_click", { element: "Full name", target: name }, CALL);
    t.diagnostic(r.isError ? `refused on a CSP page: ${r.text.slice(0, 300)}` : "the gate could look at the element on a CSP page");
    if (r.isError) {
      assert.ok(r.refused);
      assert.match(r.text, /can't check|could not look|could not check/i);
    }
    const submit = refNamed(snap, "Submit application", "button");
    assert.ok((await px.call("browser_click", { element: "Next", target: submit }, CALL)).refused, "the submit stays locked either way");
    assert.equal(posts(), sent);
  });
});
