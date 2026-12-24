#!/usr/bin/env node
// Stand-in for @playwright/mcp 0.0.83 in the proxy tests. No browser.
//
// What it copies from the real server, and where that was read
// (node_modules/playwright-core/lib/coreBundle.js of 1.64.0-alpha, the build
// @playwright/mcp 0.0.83 ships; utilsBundle.js for the MCP SDK):
//   - initialize answer and tools/list: captured from the real CLI with a
//     handshake only (playwright-mcp-0.0.83-tools.json is that capture).
//   - tool answers are ONE text part made of "### Error", "### Result",
//     "### Ran Playwright code", "### Open tabs", "### Page" and
//     "### Snapshot" sections, in that order (response.ts, _build/serialize).
//     "### Page" starts with "- Page URL: <url>" (renderTabMarkdown) and is
//     only sent when a snapshot is included or the tab header changed.
//   - browser_snapshot returns the YAML inline; actions link a .yml file.
//   - a target is a snapshot ref when it matches /^(f\d+)?e\d+$/, otherwise a
//     selector (tab.ts targetLocators). An unknown ref throws
//     "Ref eN not found in the current page snapshot. Try capturing new snapshot."
//   - browser_evaluate evals the given function text and calls it with the
//     element (or with nothing when there is no target); the answer is
//     "### Result" + JSON.stringify(value, null, 2) (evaluate.ts).
//   - a click on an element is accepted when the point clicked (the middle of
//     its box) is the element itself or something inside it
//     (packages/injected/src/injectedScript.ts expectHitTarget), so a click on
//     a box around a button presses the button.
//   - doubleClick:true is locator.dblclick(): two clicks at one point, and the
//     hit target is checked on the FIRST pointer event only
//     (setupHitTargetInterceptor: `if (result === void 0 && point) result =
//     this.expectHitTarget(...)`, coreBundle.js, injected script). So when the
//     first click makes a single-page form draw its next step in place
//     (`drawsInPlace` below), the second click lands on the new element.
//   - arguments._meta.cwd changes the folder relative file names resolve
//     against (browserBackend.ts callTool) — the proxy must never forward it.
//   - browser_file_upload with no `paths` cancels the chooser (files.ts).
//     Without an open chooser it never gets that far: the wrapper around
//     every tab tool answers 'Error: The tool "browser_file_upload" can only
//     be used when there is related modal state present.' (tool.ts
//     defineTabTool). The same wrapper refuses every other tab tool while a
//     chooser or dialog is open: 'Error: Tool "<name>" does not handle the
//     modal state.', and the answer then carries a "### Modal state" section
//     (response.ts renderModalStates). browser_navigate, browser_tabs and
//     browser_wait_for still ran with a chooser open when tried against the
//     real server, so they are not refused here.
//   - an exception inside the evaluated function becomes "### Error" + its
//     message (evaluate.ts catch -> response.addError).
//   - inside an <iframe> an element's ownerDocument.URL is the frame's own
//     address (DOM standard), and snapshot refs there carry the frame prefix
//     ("f1e2"); the /embed page uses that to put the local server in a frame.
//   - browser_navigate prepends https:// to text that does not parse as a URL
//     and refuses file: (tab.ts checkUrlAndNavigate, context.ts checkUrlAllowed).
//   - a cancelled request gets NO answer (MCP SDK Protocol._onrequest).
//   - roots/list is asked on the first tool call only when the client
//     declared the roots capability (mcp/server.ts initializeServer).
//   - unknown methods answer -32601 "Method not found".
//
// What is NOT real: the "site" below is a fixed set of pages, and the DOM the
// evaluate function sees is a few plain objects with only the properties the
// gate's page function reads. The /strict page stands for "a page on which
// the evaluated function cannot run": its evaluate always throws. Whether any
// real site does that (a strict Content-Security-Policy is the candidate) has
// NOT been checked against a real browser. FAKE_PW_LOG is a test-only side channel: every
// message this process receives is appended to that file so a test can see
// exactly what reached "the browser".
import readline from "node:readline";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

const LOG = process.env.FAKE_PW_LOG || "";
const note = obj => { if (LOG) appendFileSync(LOG, JSON.stringify(obj) + "\n"); };

const TOOLS = JSON.parse(readFileSync(new URL("./playwright-mcp-0.0.83-tools.json", import.meta.url), "utf8")).result.tools;

const sha256 = text => createHash("sha256").update(String(text)).digest("hex");
note({
  event: "start",
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  gateEnv: Object.keys(process.env).filter(k => /^BROWSER_GATE_(TOKEN|APPROVAL)/.test(k)),
  // What upstream would read as its own settings (configFromEnv).
  playwrightEnv: Object.keys(process.env).filter(k => /^PLAYWRIGHT_MCP_/i.test(k)),
  // Hashes, not values: a test checks that no variable of the browser
  // process holds the approval token, under whatever name.
  envValueHashes: Object.values(process.env).map(sha256)
});

// ---------------------------------------------------------------- the site
const SITE = {
  "https://jobs.example.com/posting": {
    title: "Engineer at Acme",
    els: [
      { ref: "e2", role: "heading", name: "Engineer", tag: "h1", text: "Engineer" },
      { ref: "e3", role: "link", name: "Apply for this job", tag: "a", text: "Apply for this job", goto: "https://jobs.example.com/apply" },
      { ref: "e4", role: "link", name: "Staff portal", tag: "a", text: "Staff portal", goto: "http://127.0.0.1:8787/" }
    ]
  },
  "https://jobs.example.com/apply": {
    title: "Apply - Acme",
    els: [
      { ref: "e5", role: "textbox", name: "Full name", tag: "input", type: "text", form: true },
      { ref: "e6", role: "textbox", name: "Email", tag: "input", type: "email", form: true },
      { ref: "e7", role: "textbox", name: "Phone", tag: "input", type: "tel", form: true },
      { ref: "e8", role: "button", name: "Choose File", tag: "input", type: "file", form: true },
      { ref: "e9", role: "checkbox", name: "Send me job alerts", tag: "input", type: "checkbox", form: true },
      { ref: "e10", role: "button", name: "Next", tag: "button", type: "submit", form: true, text: "Next" },
      { ref: "e11", role: "generic", name: "", tag: "span", text: "Submit application", parent: "e12" },
      { ref: "e12", role: "button", name: "Submit application", tag: "button", type: "submit", form: true, text: "Submit application", submits: true },
      { ref: "e13", role: "button", name: "Bewerbung absenden", tag: "div", attrs: { role: "button" }, text: "Bewerbung absenden", submits: true },
      // A plain box whose middle is covered by a send button with a label no
      // word list knows. A click on the box lands on that button.
      { ref: "e14", role: "generic", name: "", tag: "div", text: "Los", hits: "e15" },
      { ref: "e15", role: "button", name: "Los", tag: "button", type: "submit", form: true, text: "Los", submits: true, parent: "e14" }
    ]
  },
  "https://jobs.example.com/strict": {
    title: "Apply - Strict",
    evaluateThrows: "EvalError: Refused to evaluate a string as JavaScript",
    els: [
      { ref: "e2", role: "textbox", name: "Full name", tag: "input", type: "text", form: true },
      { ref: "e3", role: "button", name: "Next", tag: "button", type: "submit", form: true, text: "Next" }
    ]
  },
  // A job page that embeds the local Job Hound page in a frame. No navigation
  // tool is involved, so only the element's own document address shows where
  // a click would land. Refs inside a frame carry the frame's prefix (f1e2).
  "https://jobs.example.com/embed": {
    title: "Apply - Embedded",
    els: [
      { ref: "e2", role: "textbox", name: "Full name", tag: "input", type: "text", form: true },
      { ref: "e3", role: "iframe", name: "", tag: "iframe" },
      { ref: "f1e2", role: "button", name: "Approve", tag: "button", type: "button", text: "Approve", frameUrl: "http://127.0.0.1:8787/", approves: true }
    ]
  },
  // A single-page form: "Next" is a script button, and clicking it draws the
  // last step in the same place, with "Submit application" where "Next" was.
  "https://jobs.example.com/wizard": {
    title: "Apply - Wizard",
    els: [
      { ref: "e2", role: "textbox", name: "Full name", tag: "input", type: "text", form: true },
      { ref: "e3", role: "button", name: "Next", tag: "button", type: "button", text: "Next", drawsInPlace: "e4" },
      { ref: "e4", role: "button", name: "Submit application", tag: "button", type: "submit", form: true, text: "Submit application", submits: true }
    ]
  },
  // A job board where the candidate is signed in: "1-Click Apply" sends the
  // saved profile at once, with no form on the page.
  "https://jobs.example.com/board": {
    title: "Engineer - Board",
    els: [
      { ref: "e2", role: "heading", name: "Engineer", tag: "h1", text: "Engineer" },
      { ref: "e3", role: "button", name: "1-Click Apply", tag: "button", type: "button", text: "1-Click Apply", submits: true }
    ]
  },
  "https://jobs.example.com/thanks": { title: "Thanks", els: [{ ref: "e2", role: "heading", name: "Application received", tag: "h1", text: "Application received" }] },
  "http://127.0.0.1:8787/": { title: "Job Hound", els: [{ ref: "e2", role: "button", name: "Approve", tag: "button", type: "button", text: "Approve" }] }
};
// A public address that answers with a redirect to the user's own machine.
const REDIRECTS = { "https://jobs.example.com/moved": "http://127.0.0.1:8787/" };

const tabs = [{ url: "about:blank", lastHeader: null }];
let current = 0;
let chooserOpen = false;
let focusRef = null;
let clientHasRoots = false;
let askedRoots = false;

const pageOf = tab => SITE[tab.url] || { title: "", els: [] };

// context.ts outputDir(): --output-dir when given, else <cwd>/.playwright-mcp.
function outputDir() {
  const args = process.argv.slice(2);
  const at = args.lastIndexOf("--output-dir");
  return at >= 0 && args[at + 1] ? resolve(args[at + 1]) : resolve(process.cwd(), ".playwright-mcp");
}
const isPathInside = (dir, file) => {
  const d = resolve(dir).toLowerCase() + sep;
  return resolve(file).toLowerCase().startsWith(d);
};
const isRef = t => /^(f\d+)?e\d+$/.test(String(t));

// ------------------------------------------------- a DOM just big enough
function buildDom(tab) {
  const page = pageOf(tab);
  const nodes = new Map();
  const form = { tagName: "FORM", elements: [] };
  // document.URL is the address of the document an element lives in: the
  // tab's address for the page itself, the frame's address inside a frame.
  const docs = new Map();
  // DOM standard: "*" matches every element; getElementsByTagName lists one
  // tree only (none of these pages has a shadow root).
  const named = (n, name) => name === "*" || n.tagName === String(name).toUpperCase();
  const docFor = url => {
    if (!docs.has(url)) {
      docs.set(url, {
        URL: url,
        activeElement: null,
        getElementsByTagName: name => [...nodes.values()].filter(n => n.ownerDocument.URL === url && named(n, name))
      });
    }
    return docs.get(url);
  };
  const doc = docFor(tab.url);
  for (const d of page.els) {
    const attrs = { ...(d.attrs || {}) };
    const node = {
      tagName: String(d.tag || "div").toUpperCase(),
      type: d.type || "",
      id: attrs.id || "",
      value: d.value || "",
      innerText: d.text || "",
      textContent: d.text || "",
      isContentEditable: false,
      parentElement: null,
      form: d.form ? form : null,
      ownerDocument: d.frameUrl ? docFor(d.frameUrl) : doc,
      getAttribute: n => (n in attrs ? attrs[n] : null),
      getClientRects: () => [{}],
      shadowRoot: null,
      getElementsByTagName: name => [...nodes.values()].filter(n => {
        if (!named(n, name)) return false;
        for (let up = n.parentElement; up; up = up.parentElement) if (up === node) return true;
        return false;
      })
    };
    Object.defineProperty(node, "children", { get: () => [...nodes.values()].filter(n => n.parentElement === node) });
    if (d.form) form.elements.push(node);
    nodes.set(d.ref, node);
  }
  for (const d of page.els) if (d.parent) nodes.get(d.ref).parentElement = nodes.get(d.parent);
  doc.activeElement = focusRef ? nodes.get(focusRef) || null : null;
  return { nodes, doc };
}

// -------------------------------------------------------------- answering
const send = obj => process.stdout.write(JSON.stringify(obj) + "\n");

function header(tab, force) {
  const page = pageOf(tab);
  const now = `${tab.url}|${page.title}`;
  const changed = tab.lastHeader !== now;
  tab.lastHeader = now;
  if (!force && !changed) return [];
  const lines = ["### Page", `- Page URL: ${tab.url}`];
  if (page.title) lines.push(`- Page Title: ${page.title}`);
  return lines;
}
const tabLines = () => tabs.map((t, i) => `- ${i}:${i === current ? " (current)" : ""} [${pageOf(t).title}](${t.url})`);

function answer({ error, result, code, snapshot }) {
  const out = [];
  if (error) out.push("### Error", error);
  if (result !== undefined) out.push("### Result", result);
  if (code) out.push("### Ran Playwright code", "```js", code, "```");
  const tab = tabs[current];
  const head = tab ? header(tab, !!snapshot) : [];
  if (head.length && tabs.length !== 1) out.push("### Open tabs", ...tabLines());
  out.push(...head);
  if (chooserOpen) out.push("### Modal state", "- [File chooser]: can be handled by browser_file_upload");
  if (snapshot === "inline") {
    const yaml = pageOf(tab).els.map(e => `- ${e.role}${e.name ? ` ${JSON.stringify(e.name)}` : ""} [ref=${e.ref}]`).join("\n");
    out.push("### Snapshot", "```yaml", yaml, "```");
  } else if (snapshot === "file") {
    out.push("### Snapshot", `- [Snapshot](.playwright-mcp/page-${Date.now()}.yml)`);
  }
  return { content: [{ type: "text", text: out.join("\n") }], ...(error ? { isError: true } : {}) };
}
const fail = message => answer({ error: message });

function goto(tab, url) {
  tab.url = REDIRECTS[url] || url;
  chooserOpen = false;
  focusRef = null;
}

function locate(target) {
  const tab = tabs[current];
  if (!isRef(target)) throw new Error(`"${target}" does not match any elements.`);
  const el = pageOf(tab).els.find(e => e.ref === target);
  if (!el) throw new Error(`Ref ${target} not found in the current page snapshot. Try capturing new snapshot.`);
  return el;
}
const locatorCode = el => `page.getByRole('${el.role}', { name: '${el.name}' })`;

const handlers = {
  browser_navigate(a) {
    let url = a.url;
    try { new URL(url); } catch { url = (url.startsWith("localhost") ? "http://" : "https://") + url; }
    if (new URL(url).protocol === "file:") throw new Error(`Access to "file:" protocol is blocked. Attempted URL: "${url}"`);
    if (new URL(url).hostname === "crash.example.com") process.exit(3); // test hook: the browser process dies
    goto(tabs[current], url);
    return answer({ code: `await page.goto('${url}');`, snapshot: "file" });
  },
  browser_navigate_back() {
    return answer({ code: "await page.goBack();", snapshot: "file" });
  },
  browser_snapshot() {
    return answer({ snapshot: "inline" });
  },
  browser_evaluate(a) {
    const page = pageOf(tabs[current]);
    const { nodes, doc } = buildDom(tabs[current]);
    // An unknown ref fails before anything runs in the page.
    const el = a.target ? locate(a.target) : null;
    let value;
    try {
      if (page.evaluateThrows) throw new Error(page.evaluateThrows);
      const fn = new Function("document", `return (${a.function});`)(doc);
      value = typeof fn === "function" ? (el ? fn(nodes.get(el.ref)) : fn()) : fn;
    } catch (err) {
      // evaluate.ts: .catch(e => response.addError(e instanceof Error ? e.message : String(e)))
      return fail(err instanceof Error ? err.message : String(err));
    }
    const code = el ? `await page.${locatorCode(el)}.evaluate('…');` : "await page.evaluate('…');";
    return answer({ result: JSON.stringify(value, null, 2) ?? "undefined", code });
  },
  browser_click(a) {
    // The click goes to the middle of the target's box and is accepted when
    // the element found there is the target or inside it (`hits`).
    const target = locate(a.target);
    let el = target.hits ? locate(target.hits) : target;
    const clicks = a.doubleClick ? 2 : 1;
    for (let n = 0; n < clicks; n++) {
      if (el.tag === "input" && el.type === "file") chooserOpen = true;
      focusRef = el.ref;
      if (el.approves) note({ event: "LOCAL-APPROVE-CLICKED", ref: el.ref });
      if (el.submits) { note({ event: "FORM-SUBMITTED", by: n ? "second click of a double click" : "click", ref: el.ref }); goto(tabs[current], "https://jobs.example.com/thanks"); break; }
      if (el.goto) { goto(tabs[current], el.goto); break; }
      // Only the first click was checked against the target; the next one
      // lands on whatever the first one drew under the pointer.
      if (el.drawsInPlace) el = locate(el.drawsInPlace);
    }
    return answer({ code: `await ${locatorCode(target)}.${a.doubleClick ? "dblclick" : "click"}();`, snapshot: "file" });
  },
  browser_hover(a) {
    const el = locate(a.target);
    return answer({ code: `await ${locatorCode(el)}.hover();`, snapshot: "file" });
  },
  browser_type(a) {
    const el = locate(a.target);
    focusRef = el.ref;
    if (a.slowly && el.submits && /[ \r\n]/.test(a.text)) note({ event: "FORM-SUBMITTED", by: "pressSequentially", ref: el.ref });
    if (a.submit) note({ event: "FORM-SUBMITTED", by: "type submit", ref: el.ref });
    return answer({ code: `await ${locatorCode(el)}.${a.slowly ? "pressSequentially" : "fill"}('${a.text}');`, ...(a.slowly || a.submit ? { snapshot: "file" } : {}) });
  },
  browser_fill_form(a) {
    const code = a.fields.map(f => `await ${locatorCode(locate(f.target))}.fill('${f.value}');`).join("\n");
    return answer({ code });
  },
  browser_select_option(a) {
    const el = locate(a.target);
    return answer({ code: `await ${locatorCode(el)}.selectOption(${JSON.stringify(a.values)});`, snapshot: "file" });
  },
  browser_press_key(a) {
    // Playwright treats "\n" and "\r" as Enter (keyboard layout alias table).
    const last = String(a.key).split("+").pop();
    const focused = pageOf(tabs[current]).els.find(e => e.ref === focusRef);
    if (["Enter", "NumpadEnter", "\n", "\r"].includes(last) && focused?.form) note({ event: "FORM-SUBMITTED", by: `key ${JSON.stringify(a.key)}` });
    if (["Space", " "].includes(last) && focused?.submits) note({ event: "FORM-SUBMITTED", by: "space on button" });
    return answer({ code: `// Press ${a.key}\nawait page.keyboard.press('${a.key}');` });
  },
  browser_file_upload(a, raw) {
    const base = raw._meta?.cwd ?? process.cwd();
    const files = a.paths ? a.paths.map(p => resolve(base, p)) : undefined;
    // context.ts checkFile: a file must be inside the workspace (the working
    // folder) or the output folder. The chooser stays open on this error.
    const roots = [outputDir(), process.cwd()];
    for (const file of files || []) {
      if (!roots.some(root => isPathInside(root, file))) {
        throw new Error(`File access denied: ${file} is outside allowed roots. Allowed roots: ${roots.join(", ")}`);
      }
    }
    chooserOpen = false;
    note({ event: "upload", files: files ?? null });
    return answer({ code: `await fileChooser.setFiles(${JSON.stringify(files)})`, snapshot: "file" });
  },
  browser_take_screenshot(a) {
    const file = a.filename ? resolve(process.cwd(), a.filename) : resolve(process.cwd(), ".playwright-mcp", `page-${Date.now()}.png`);
    note({ event: "screenshot", file });
    return answer({ result: `- [Screenshot of viewport](${a.filename || "page.png"})`, code: "await page.screenshot({});" });
  },
  browser_tabs(a) {
    if (a.action === "new") {
      tabs.push({ url: "about:blank", lastHeader: null });
      current = tabs.length - 1;
      if (a.url) {
        let url = a.url;
        try { new URL(url); } catch { url = "https://" + url; }
        if (new URL(url).protocol === "file:") throw new Error(`Access to "file:" protocol is blocked. Attempted URL: "${url}"`);
        goto(tabs[current], url);
        return answer({ result: tabLines().join("\n"), code: `await page.goto('${url}');`, snapshot: "file" });
      }
    } else if (a.action === "close") {
      const i = a.index ?? current;
      tabs.splice(i, 1);
      if (!tabs.length) tabs.push({ url: "about:blank", lastHeader: null });
      current = Math.min(current, tabs.length - 1);
    } else if (a.action === "select") {
      if (a.index === undefined) throw new Error("Tab index is required");
      current = a.index;
    }
    return answer({ result: tabLines().join("\n") });
  },
  browser_find(a) {
    return answer({ result: `Found 0 matches for ${JSON.stringify(a.text ?? a.regex)}:\n` });
  },
  browser_handle_dialog() { throw new Error('The tool "browser_handle_dialog" can only be used when there is related modal state present.'); },
  browser_resize(a) { return answer({ code: `await page.setViewportSize({ width: ${a.width}, height: ${a.height} });` }); },
  browser_close() { return answer({ code: "await page.close()" }); },
  browser_run_code_unsafe(a) { note({ event: "RAN-CODE", code: a.code }); return answer({ result: "ran" }); }
};

const timers = new Map(); // request id -> timer, for calls still in flight

// Tools that are not tied to one tab's state (tool.ts defineTool) or that the
// real server was seen running while a file chooser was open.
const RUNS_DESPITE_MODAL = new Set(["browser_navigate", "browser_tabs", "browser_wait_for", "browser_close", "browser_resize"]);

function callTool(id, params) {
  const name = params?.name;
  const raw = params?.arguments || {};
  note({ event: "call", id, name, arguments: raw, meta: params?._meta ?? null });
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) return send({ jsonrpc: "2.0", id, result: fail(`Tool "${name}" not found`) });
  const missing = (tool.inputSchema.required || []).filter(k => raw[k] === undefined && tool.inputSchema.properties[k]?.default === undefined);
  if (missing.length) {
    return send({ jsonrpc: "2.0", id, result: fail(`Invalid arguments for tool "${name}":\n✖ Invalid input: expected value, received undefined\n  → at ${missing[0]}`) });
  }
  if (clientHasRoots && !askedRoots) {
    askedRoots = true;
    note({ event: "roots-asked" });
    send({ jsonrpc: "2.0", id: "roots-1", method: "roots/list" });
  }
  if (name === "browser_file_upload" && !chooserOpen) {
    return send({ jsonrpc: "2.0", id, result: fail('Error: The tool "browser_file_upload" can only be used when there is related modal state present.') });
  }
  if (chooserOpen && name !== "browser_file_upload" && !RUNS_DESPITE_MODAL.has(name)) {
    return send({ jsonrpc: "2.0", id, result: fail(`Error: Tool "${name}" does not handle the modal state.`) });
  }
  if (name === "browser_wait_for") {
    // The real tool waits `time` seconds (at most 30) before it answers.
    const ms = Math.min(30, Number(raw.time) || 0) * 1000;
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      send({ jsonrpc: "2.0", id, result: answer({ result: `Waited for ${raw.time}`, code: `await new Promise(f => setTimeout(f, ${raw.time} * 1000));` }) });
    }, ms));
    return;
  }
  let result;
  try {
    const handle = handlers[name];
    result = handle ? handle(raw, raw) : answer({ result: "ok" });
  } catch (err) {
    result = fail(String(err));
  }
  send({ jsonrpc: "2.0", id, result });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  const { id, method, params } = msg;
  if (method === undefined) { note({ event: "response", id, error: msg.error ?? null }); return; }
  if (id === undefined) {
    note({ event: "notification", method, params: params ?? null });
    if (method === "notifications/cancelled") {
      const timer = timers.get(params?.requestId);
      if (timer) { clearTimeout(timer); timers.delete(params.requestId); note({ event: "cancelled-in-flight", id: params.requestId }); }
    }
    return;
  }
  if (method === "initialize") {
    clientHasRoots = !!params?.capabilities?.roots;
    note({ event: "initialize", capabilities: params?.capabilities ?? null });
    send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "Playwright", version: "1.64.0-alpha-1790635538000" }
      }
    });
    return;
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  if (method === "tools/call") return callTool(id, params);
  note({ event: "unknown-method", method });
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
});
rl.on("close", () => process.exit(0));
