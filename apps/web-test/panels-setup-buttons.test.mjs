// The Install, Update and Sign in buttons beside each AI program
// (js/providers.js): which button a program gets and what the row says while
// something runs or after it failed, in Agent and in the walk-through alike;
// the requests a press sends; and what must survive the list being drawn again
// (an open "Show the command", a half-typed code, the keyboard focus); and when
// the section looks again by itself.
// Run: node --test "apps/web-test/panels-*.test.mjs"
import test from "node:test";
import assert from "node:assert/strict";

import {
  createProvidersModel, providersSection, providerListHTML, setupAction, shownProviders, slotHTML, wireProviders, normModels
} from "../web/js/providers.js";
import { ApiError } from "../web/js/api.js";
import { miniPage } from "./mini-dom.mjs";

// ---------- fixtures (a made-up program) ----------

const BASE = {
  id: "alpha", displayName: "Alpha Agent", binaryPath: "", enabled: true, error: "", models: [], offered: true,
  installHint: "Run `get-alpha` in PowerShell.", loginHint: "Run `alpha login` and sign in.",
  canInstall: false, installFrom: "alpha.example", loginCommand: null, updateCommand: null, signInTakesCode: true
};
const MISSING = { ...BASE, installed: false, status: "not_installed", canInstall: true, error: "Alpha Agent wasn't found." };
const OLD = {
  ...BASE, installed: true, status: "not_installed", needsUpdate: true, canInstall: true,
  updateCommand: { command: "C:\\Tools\\alpha.exe", args: ["update"] },
  error: "This is version 1.0; Job Hound needs 2.0 or newer.", installHint: "Run `alpha update` in PowerShell."
};
const SIGNED_OUT = { ...BASE, installed: true, status: "auth_required", loginCommand: { command: "C:\\Tools\\alpha.exe", args: ["login"] }, error: "Alpha Agent isn't signed in. Run `alpha login` and sign in." };
const READY = { ...BASE, installed: true, status: "ready", authenticated: true, models: [{ id: "a-1", displayName: "Alpha One", efforts: [], isDefault: true }] };
const job = (extra = {}) => ({ action: "install", state: "running", startedAt: "2026-12-24T10:00:00.000Z", url: "", takesCode: false, message: "", detail: "", ...extra });
const SIGNIN = job({ action: "signin", url: "https://alpha.example/sign-in?state=abc&x=1", takesCode: true });

// The two places the list is drawn in: Agent, and the walk-through's step 6.
const PLACES = { "Agent": {}, "the walk-through": { plain: true, locations: false } };
const draw = (p, extra = {}) => providerListHTML({ loaded: true, onComputer: true, providers: [p], config: {}, models: normModels(null), ...extra });
const eachPlace = fn => { for (const [name, extra] of Object.entries(PLACES)) fn(more => ({ ...extra, ...more }), name); };
const parts = html => {
  const body = miniPage(html).body;
  const more = name => body.querySelectorAll("details").find(d => d.querySelector("summary").textContent === name) || null;
  return {
    body, more, button: body.querySelector('[data-pv="setup"]'), status: body.querySelector(".pvstatus"),
    // What stands in the open: everything but what is behind a <details>.
    open: miniPage(html.replace(/<details[\s\S]*?<\/details>/g, "")).body.textContent.replace(/\s+/g, " ").trim()
  };
};

// The summary the command stands behind: by hand is a choice where there is a button, and the way where there is none.
const BY_HAND = "Prefer to do it by hand? Show the command";
const PAGE = "The page didn't open?";
const PAGE_OR_CODE = "The page didn't open, or it shows a code?";

// ---------- which button ----------

test("which button a program gets: only one that is switched on, and only where the server says how", () => {
  assert.equal(setupAction(MISSING), "install");
  assert.equal(setupAction(OLD), "update", "too old is updated, not installed again");
  assert.equal(setupAction(SIGNED_OUT), "signin");
  assert.equal(setupAction({ ...OLD, updateCommand: null }), "install", "no update command: the installer brings the new one");
  for (const [why, p] of Object.entries({
    "no installer here": { ...MISSING, canInstall: false }, "no sign-in command": { ...SIGNED_OUT, loginCommand: null },
    "an old one with neither": { ...OLD, updateCommand: null, canInstall: false }, "ready": READY,
    "switched off": { ...MISSING, enabled: false }, "switched off, signed out": { ...SIGNED_OUT, enabled: false, status: "disabled" },
    "couldn't check": { ...SIGNED_OUT, status: "error" }, "nothing": null
  })) assert.equal(setupAction(p), "", why);
});

// ---------- the row, state by state, in both places ----------

test("not installed: Install, where it comes from, and the command behind Show the command", () => eachPlace((at, where) => {
  const r = parts(draw(MISSING, at()));
  assert.equal(r.status.textContent, "Not installed", where);
  assert.equal(r.button.textContent, "Install", where);
  assert.equal(r.button.dataset.do, "install");
  assert.equal(r.button.getAttribute("aria-label"), "Install: Alpha Agent");
  assert.match(r.open, /Job Hound gets it from alpha\.example and installs it\. Nothing to type\./, where);
  assert.doesNotMatch(r.open, /get-alpha|open it once|Check again|wasn't found/, `${where}: no command and no homework in the open`);
  assert.match(r.more(BY_HAND).textContent, /get-alpha/, where);
  assert.match(parts(draw({ ...MISSING, installFrom: "" }, at())).open, /Job Hound installs it for you\. Nothing to type\./);
}));

test("too old: Update", () => eachPlace((at, where) => {
  const r = parts(draw(OLD, at()));
  assert.match(r.status.textContent, /needs an update/i, where);
  assert.equal(r.button.textContent, "Update", where);
  assert.equal(r.button.dataset.do, "update");
  assert.match(r.open, /It is too old for Job Hound\. Job Hound updates it for you\. Nothing to type\./, where);
  assert.doesNotMatch(r.open, /alpha update/, where);
  assert.match(r.more(BY_HAND).textContent, /alpha update/, where);
}));

test("installed, not signed in: Sign in", () => eachPlace((at, where) => {
  const r = parts(draw(SIGNED_OUT, at()));
  assert.equal(r.status.textContent, at().plain ? "Installed, not connected yet" : "Installed, sign-in needed", where);
  assert.equal(r.button.textContent, "Sign in", where);
  assert.equal(r.button.dataset.do, "signin");
  assert.match(r.open, /Your browser opens on the sign-in page\. Use the account your plan is on\./, where);
  assert.doesNotMatch(r.open, /alpha login|Open it once/, where);
  assert.match(r.more(BY_HAND).textContent, /alpha login/, where);
}));

test("while something runs: what is happening, announced, what the person has to do, and Cancel", () => eachPlace((at, where) => {
  for (const [p, action, words, meanwhile] of [
    [MISSING, "install", "Installing… this can take a few minutes.", "Nothing to do until it is done. Signing in comes next."],
    [OLD, "update", "Updating… this can take a few minutes.", "Nothing to do until it is done."],
    [SIGNED_OUT, "signin", "Waiting for you to sign in…", "Sign in on the page that opens in your browser, with the account your plan is on, then come back here. This changes by itself."]
  ]) {
    const r = parts(draw(p, at({ setup: { alpha: job({ action }) } })));
    assert.equal(r.status.textContent, words, where);
    assert.equal(r.body.querySelector(".pvdetail").textContent, meanwhile, where);
    assert.equal(r.status.getAttribute("role"), "status", where);
    assert.equal(r.button.textContent, "Cancel", where);
    assert.equal(r.button.dataset.do, "stop");
    assert.equal(r.body.querySelectorAll('[data-pv="setup"]').length, 1, "one button at a time");
    assert.equal(r.more(PAGE) || r.more(PAGE_OR_CODE), null, "no address yet, nothing to open");
    assert.ok(r.more(BY_HAND), "the command stays");
  }
}));

test("while signing in, once the address is there: a link, and a box for a code when it takes one", () => eachPlace((at, where) => {
  const r = parts(draw(SIGNED_OUT, at({ setup: { alpha: SIGNIN } })));
  // Someone whose page opened and shows a code looks for the word "code".
  const page = r.more(PAGE_OR_CODE);
  const link = page.querySelector("a");
  assert.equal(link.textContent, "Open the sign-in page", where);
  assert.equal(link.getAttribute("href"), "https://alpha.example/sign-in?state=abc&x=1");
  assert.equal(link.getAttribute("target"), "_blank");
  assert.equal(link.getAttribute("rel"), "noopener noreferrer");
  assert.match(page.textContent, /If that page gives you a code, paste it here/, where);
  assert.ok(page.querySelector('[data-pv="code"]'));
  assert.equal(page.querySelector('[data-pv="sendcode"]').textContent, "Send");
  assert.equal(page.open, false, "closed until it is needed");

  const none = parts(draw(SIGNED_OUT, at({ setup: { alpha: { ...SIGNIN, takesCode: false } } })));
  assert.ok(none.more(PAGE).querySelector("a"), "and no word of one");
  assert.equal(none.body.querySelector('[data-pv="code"]'), null, "no box when it takes no code");
}));

test("the address is used only when it is an https one", () => {
  for (const url of ["http://alpha.example/x", "javascript:alert(1)", "data:text/html,x", " ", "alpha.example/x", "https://", null, 7, { href: "https://x.example" }]) {
    const html = draw(SIGNED_OUT, { setup: { alpha: { ...SIGNIN, url } } });
    assert.doesNotMatch(html, /<a\b|The page didn/, String(url));
    assert.match(html, /Waiting for you to sign in…/);
  }
});

test("after a failure: the server's sentence, Try again for the same thing, and what the program printed", () => eachPlace((at, where) => {
  const failed = job({ state: "failed", message: "Job Hound couldn't download it. Check that this computer is online.", detail: "line one\nline <two>" });
  const r = parts(draw(MISSING, at({ setup: { alpha: failed } })));
  assert.equal(r.status.textContent, "Not installed", where);
  const said = r.body.querySelector(".pvmsg");
  assert.equal(said.textContent, failed.message, where);
  assert.equal(said.getAttribute("role"), "status");
  assert.equal(r.button.textContent, "Try again", where);
  assert.equal(r.button.dataset.do, "install");
  assert.equal(r.more("Details").querySelector("pre").textContent, "line one\nline <two>", where);
  assert.match(r.more(BY_HAND).textContent, /get-alpha/, `${where}: never less than the command they had`);

  assert.equal(parts(draw(MISSING, at({ setup: { alpha: { ...failed, detail: "" } } }))).more("Details"), null);
  assert.equal(parts(draw(SIGNED_OUT, at({ setup: { alpha: { ...failed, action: "signin" } } }))).button.dataset.do, "signin");
  // Done by hand since: the old failure is not held against it.
  assert.doesNotMatch(draw(SIGNED_OUT, at({ setup: { alpha: failed } })), /couldn't download|Try again/);
  assert.doesNotMatch(draw(READY, at({ setup: { alpha: { ...failed, action: "signin" } } })), /couldn't download|Try again/);
}));

test("after an install that worked the row shows the next step, and nothing starts by itself", async () => {
  const t = await panel([MISSING], { alpha: job() });
  t.server.providers = [SIGNED_OUT];
  t.server.setup = {};
  await t.feed();
  assert.equal(t.status(), "Installed, sign-in needed");
  assert.equal(t.button().textContent, "Sign in");
  assert.deepEqual(t.sent(), []);
});

test("the command is the last thing in the row, after everything that helps more", () => eachPlace((at, where) => {
  const failed = job({ state: "failed", message: "That took too long.", detail: "x" });
  const rows = {
    "not installed": draw(MISSING, at()), "failed": draw(MISSING, at({ setup: { alpha: failed } })), "too old": draw(OLD, at()),
    "signing in": draw(SIGNED_OUT, at({ setup: { alpha: SIGNIN } })),
    "refused": draw(MISSING, at({ rowMsg: { alpha: { text: "Not right now.", kind: "bad" } } }))
  };
  for (const [state, html] of Object.entries(rows)) {
    const last = parts(html).body.querySelector(".pvrow").children.at(-1);
    assert.equal(last.dataset.field, "cmd", `${where}, ${state}`);
    assert.equal(last.querySelector("summary").textContent, BY_HAND, `${where}, ${state}`);
  }
}));

test("a long message with a path in it wraps instead of widening the row", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../web/css/panels.css", import.meta.url), "utf8");
  const message = `Job Hound found it, but could not start it: C:\\${"a-long-folder-name".repeat(12)}\\alpha.exe`;
  const said = parts(draw(MISSING, { setup: { alpha: job({ state: "failed", message }) } })).body.querySelector(".pvmsg");
  assert.equal(said.textContent, message);
  for (const cls of ["pvmsg", "pvload", "pvlog", "pvdetail"]) assert.match(css, new RegExp(`\\.${cls}\\{[^}]*overflow-wrap:anywhere`), cls);
});

// ---------- a check that did not work ----------

const SLOW = {
  ...BASE, installed: true, status: "error", timedOut: true,
  error: "Alpha Agent did not answer within 10 s. It may be starting slowly or hung; it is still being checked in the background."
};

test("a check that ran out of time says it is slow and that the page looks again, not that something is broken", () => eachPlace((at, where) => {
  const r = parts(draw(SLOW, at()));
  assert.equal(r.status.textContent, "Couldn't check yet", where);
  assert.match(r.status.className, /\bwarn\b/, where);
  assert.match(r.open, /It is slow to answer, as a program can be the first time\. This page looks again by itself\./, where);
  assert.match(r.open, /press “Check again”/, `${where}: and what to do when that is not enough`);
  assert.doesNotMatch(r.open, /hung|background/, where);
  assert.equal(r.more("Show the command"), null, "it is no command");
  assert.match(r.more("Details").textContent, /did not answer within 10 s/, where);
}));

test("in the walk-through what went wrong with a check is behind Details, not behind Show the command", () => {
  const r = parts(draw({ ...SLOW, timedOut: false, error: "It ended with code 3." }, PLACES["the walk-through"]));
  assert.equal(r.status.textContent, "Couldn't check");
  assert.match(r.open, /Press “Check again” to try once more\./);
  assert.equal(r.more("Show the command"), null);
  assert.match(r.more("Details").textContent, /It ended with code 3\./);
  assert.equal(parts(draw({ ...SLOW, timedOut: false, error: "" }, PLACES["the walk-through"])).more("Details"), null);
});

test("a job in a shape this page doesn't know is no job", () => {
  for (const bad of [job({ action: "format" }), job({ action: "constructor" }), job({ state: "odd" }), "running", [], 4]) {
    assert.equal(parts(draw(MISSING, { setup: { alpha: bad } })).button.textContent, "Install", JSON.stringify(bad));
  }
});

// ---------- where there is no button ----------

test("on a phone there is no button and no job; Agent there says where it is done, and keeps the command out of the way", () => eachPlace((at, where) => {
  for (const p of [MISSING, OLD, SIGNED_OUT]) {
    const html = draw(p, at({ onComputer: false, setup: { alpha: SIGNIN } }));
    assert.doesNotMatch(html, /data-pv="(setup|code|sendcode)"|Nothing to type|Your browser opens|Waiting for you|<a\b/, where);
    if (at().plain) continue;
    const r = parts(html);
    assert.match(r.open, /This is done on the computer Job Hound runs on, in Agent there\./);
    assert.doesNotMatch(r.open, /get-alpha|alpha (login|update)/);
    assert.match(r.more(BY_HAND).textContent, /get-alpha|alpha (login|update)/);
  }
  if (at().plain) assert.match(parts(draw(MISSING, at({ onComputer: false }))).open, /Install it, open it once and connect it to your plan, then press “Check again”\./, where);
}));

test("no installer for this computer, or a location of the user's own: the command as before", () => {
  const p = { ...MISSING, canInstall: false };
  const agent = parts(draw(p));
  assert.equal(agent.button, null);
  assert.match(agent.open, /Run get-alpha in PowerShell\./, "Agent keeps it in the open");
  assert.equal(agent.more("Show the command"), null);
  const walk = parts(draw(p, PLACES["the walk-through"]));
  assert.equal(walk.button, null);
  assert.match(walk.open, /Install it, open it once and connect it to your plan/);
  assert.match(walk.more("Show the command").textContent, /get-alpha/);
});

test("the walk-through shows the buttons and still not the program's location; Agent shows both", () => {
  assert.doesNotMatch(draw(MISSING, PLACES["the walk-through"]), /Program location/);
  assert.match(draw(MISSING), /Program location/);
});

// ---------- a program that is no longer offered ----------

test("a program no longer offered shows only when it is there, has a location set, or is a saved choice", () => {
  const gone = { ...MISSING, id: "delta", displayName: "Delta", offered: false, canInstall: false };
  const shown = (p, extra = {}) => shownProviders({ providers: [READY, p], config: {}, models: normModels(null), ...extra }).some(x => x.id === "delta");
  assert.equal(shown(gone), false);
  assert.equal(shown({ ...gone, offered: true }), true);
  assert.equal(shown({ ...gone, offered: undefined }), true, "a server that doesn't say offers it");
  assert.equal(shown({ ...gone, status: "auth_required", installed: true }), true, "installed");
  assert.equal(shown({ ...gone, status: "disabled", enabled: false, installed: true }), true, "installed and switched off");
  assert.equal(shown({ ...gone, status: "disabled", enabled: false, installed: false }), false, "switched off and not there either");
  assert.equal(shown(gone, { config: { delta: { binaryPath: "D:\\delta.exe" } } }), true, "a location set");
  assert.equal(shown(gone, { config: { delta: { binaryPath: " ", enabled: true } } }), false);
  assert.equal(shown(gone, { models: normModels({ primary: { provider: "delta", model: "d" } }) }), true, "the model for everything");
  assert.equal(shown(gone, { models: normModels({ stages: { score: { provider: "delta", model: "d" } } }) }), true, "the model for one step");
  eachPlace((at, where) => assert.doesNotMatch(providerListHTML({ loaded: true, onComputer: true, providers: [READY, gone], ...at() }), /Delta/, where));
  // The model lists are not affected: a saved choice still names it.
  const sel = { provider: "delta", model: "d", effort: "" };
  assert.match(slotHTML("primary", { providers: [READY, gone], models: normModels({ primary: sel }) }), /Delta \(no longer available\)/);
});

test("with no program ready, the model line points at the buttons when there are any", () => {
  const note = extra => slotHTML("primary", { providers: [MISSING], models: normModels(null), config: {}, ...extra });
  assert.match(note({ onComputer: true }), /No AI program is ready yet\. The buttons above install one and sign in to it\./);
  assert.match(note({ onComputer: true, providers: [{ ...MISSING, canInstall: false }] }), /Install one of the programs above and sign in to it, then press “Check again”\./);
  assert.match(note({ onComputer: false }), /No AI program is ready yet\. Set one up on the computer Job Hound runs on, in Agent there\./);
});

// ---------- hostile text ----------

test("hostile text in what the server passes on stays text", () => eachPlace((at, where) => {
  const X = '"><img src=x onerror=alert(1)></pre></details><script>alert(2)</script>';
  const p = { ...MISSING, id: `a${X}`, displayName: `Alpha${X}`, installFrom: `from${X}`, installHint: X, error: X };
  const signedOut = { ...SIGNED_OUT, id: p.id, displayName: p.displayName, loginHint: X, error: X };
  const states = [
    draw(p, at()),
    draw(p, at({ setup: { [p.id]: job({ state: "failed", message: `No${X}`, detail: `Out${X}` }) } })),
    draw(signedOut, at({ setup: { [p.id]: { ...SIGNIN, url: `https://alpha.example/${X}?q=${X}#${X}` } }, codeDraft: { [p.id]: X }, codeMsg: { [p.id]: { text: X, kind: X } } })),
    draw(p, at({ setupBusy: { [p.id]: "install" } }))
  ];
  for (const html of states) {
    assert.doesNotMatch(html, /<img|<script|"\s*onerror=/i, where);
    const body = miniPage(html).body;
    assert.equal(body.querySelectorAll("img").length + body.querySelectorAll("script").length, 0);
  }
  assert.ok(states[1].includes("Out&quot;&gt;&lt;img"), "it is shown, as text");
  assert.match(miniPage(states[2]).body.querySelector("a").getAttribute("href"), /^https:\/\/alpha\.example\//);
}));

// ---------- pressing them, on the page ----------

const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const gate = () => { let open; const shut = new Promise(r => { open = r; }); return { shut, open }; };

// Agent's section on the small page, over a made-up server that keeps the
// shapes the real one answers with.
async function panel(providers, setup = {}, { trusted = true } = {}) {
  const doc = miniPage(providersSection().html);
  const server = { providers, setup, calls: [], answer: {}, hold: null };
  const events = new EventTarget();
  // The page's own copy of whether this is the computer: false for a while after Job Hound could not be reached (api.js keeps that answer).
  const health = { trusted };
  const clock = { ms: 0 };
  const planned = [];
  const request = async (path, init = {}) => {
    const what = `${init.method || "GET"} ${path}`;
    server.calls.push(init.body === undefined ? what : `${what} ${JSON.stringify(init.body)}`);
    if (what === "GET /api/models") return { models: normModels(null) };
    if (what.startsWith("GET /api/providers")) {
      return structuredClone({ providers: server.providers, config: {}, fetchedAt: "", ...(trusted ? { setup: server.setup } : {}) });
    }
    if (server.hold) await server.hold.shut;
    const a = server.answer[what];
    if (a instanceof Error) throw a;
    if (a) return a(init.body);
    if (init.method === "POST" && path.endsWith("/setup")) { const id = path.split("/")[3]; server.setup[id] = job({ action: init.body.action }); return { id, setup: server.setup[id] }; }
    if (init.method === "DELETE") { const id = path.split("/")[3]; delete server.setup[id]; return { id, setup: null }; }
    if (path.endsWith("/setup/code")) return { id: path.split("/")[3] };
    throw new Error(`unexpected ${what}`);
  };
  const model = wireProviders(doc.body, { request, isComputer: async () => health.trusted, events, doc, later: (fn, ms) => planned.push({ fn, ms }), now: () => clock.ms });
  await settle();
  const find = sel => doc.body.querySelector(sel);
  return {
    doc, server, model, clock, planned, find, health,
    button: () => find('[data-pv="setup"]'), status: () => find(".pvstatus").textContent, code: () => find('[data-pv="code"]'),
    more: field => doc.body.querySelectorAll("details").find(d => d.dataset.field === field),
    sent: () => server.calls.filter(c => !c.startsWith("GET ")),
    looks: () => server.calls.filter(c => c.startsWith("GET /api/providers")).length,
    feed: async (type = "providers") => { events.dispatchEvent(new Event(type)); await settle(); },
    shown: async (hidden = false) => { doc.hidden = hidden; for (const f of doc.listeners.visibilitychange || []) f({ type: "visibilitychange" }); await settle(); }
  };
}

test("one press, one request: the button stops working at once and says Starting… until the server answers", async () => {
  const t = await panel([MISSING]);
  t.server.hold = gate();
  t.button().click();
  assert.equal(t.status(), "Starting…", "at once, not after an answer");
  assert.equal(t.button().getAttribute("aria-disabled"), "true");
  t.button().click();
  t.clock.ms += 5000;
  t.button().click();
  await settle();
  assert.deepEqual(t.sent(), ['POST /api/providers/alpha/setup {"action":"install"}']);
  t.server.hold.open();
  await settle();
  assert.equal(t.status(), "Installing… this can take a few minutes.");
  assert.equal(t.button().textContent, "Cancel");
  assert.equal(t.button().getAttribute("aria-disabled"), null);
});

test("the second half of a double-click does not land on the button that took its place", async () => {
  const t = await panel([MISSING]);
  t.button().click();
  await settle();                            // the server on this computer answers within the double-click
  assert.equal(t.button().textContent, "Cancel");
  t.clock.ms += 200;
  t.button().click();
  await settle();
  assert.equal(t.sent().length, 1, "it did not cancel what it had just started");
  // A press of its own does.
  t.clock.ms += 1000;
  t.button().click();
  assert.equal(t.status(), "Stopping…");
  await settle();
  assert.equal(t.sent()[1], "DELETE /api/providers/alpha/setup");
  assert.equal(t.button().textContent, "Install");
  t.clock.ms += 200;
  t.button().click();
  await settle();
  assert.equal(t.sent().length, 2, "and the second half of that one did not start it again");
});

test("a refusal shows the server's sentence in the row; the next press tries again", async () => {
  const t = await panel([MISSING]);
  t.server.answer["POST /api/providers/alpha/setup"] = new ApiError("Alpha Agent can't be installed from here right now.", { status: 400 });
  t.button().click();
  await settle();
  assert.equal(t.find(".pvmsg.bad").textContent, "Alpha Agent can't be installed from here right now.");
  assert.equal(t.button().textContent, "Install");
  delete t.server.answer["POST /api/providers/alpha/setup"];
  t.clock.ms += 1000;
  t.button().click();
  await settle();
  assert.equal(t.button().textContent, "Cancel");
  assert.equal(t.find(".pvmsg.bad"), null, "the old sentence is gone");
});

test("already running (another window started it): no error, just another look", async () => {
  const t = await panel([MISSING]);
  t.server.answer["POST /api/providers/alpha/setup"] = new ApiError("That is already running.", { status: 409 });
  t.server.setup = { alpha: job() };
  t.button().click();
  await settle();
  assert.equal(t.status(), "Installing… this can take a few minutes.");
  assert.equal(t.find(".pvmsg.bad"), null);
});

test("Try again asks for the same thing", async () => {
  const t = await panel([SIGNED_OUT], { alpha: job({ action: "signin", state: "failed", message: "That took too long." }) });
  assert.equal(t.button().textContent, "Try again");
  t.button().click();
  await settle();
  assert.deepEqual(t.sent(), ['POST /api/providers/alpha/setup {"action":"signin"}']);
  assert.doesNotMatch(t.find("#pv-providers").textContent, /took too long/);
});

test("the program turned out to be there already: the start is answered without a job, and the fresh list shows", async () => {
  const t = await panel([MISSING]);
  t.server.answer["POST /api/providers/alpha/setup"] = () => { t.server.providers = [READY]; return { id: "alpha", setup: null }; };
  const before = t.looks();
  t.button().click();
  assert.equal(t.status(), "Starting…");
  await settle();
  assert.equal(t.looks(), before + 1, "it looked by itself");
  assert.equal(t.status(), "Ready");
  assert.equal(t.find(".pvstatus").getAttribute("role"), "status", "and it is announced");
  assert.equal(t.button(), null);
  assert.equal(t.find(".pvmsg.bad"), null, "no error");
});

test("until that list is there the row says Checking…, not Install once more", async () => {
  const slow = gate();
  let looks = 0;
  const request = async (path, init = {}) => {
    if (init.method === "POST") return { id: "alpha", setup: null };
    if (path === "/api/models") return { models: normModels(null) };
    if (++looks > 1) await slow.shut;
    return structuredClone({ providers: [looks > 1 ? READY : MISSING], config: {}, setup: {} });
  };
  const doc = miniPage(providersSection().html);
  wireProviders(doc.body, { request, isComputer: async () => true, events: new EventTarget(), doc, later: () => {} });
  await settle();
  doc.body.querySelector('[data-pv="setup"]').click();
  await settle();
  assert.equal(doc.body.querySelector(".pvstatus").textContent, "Checking…");
  assert.equal(doc.body.querySelector('[data-pv="setup"]'), null);
  slow.open();
  await settle();
  assert.equal(doc.body.querySelector(".pvstatus").textContent, "Ready");
});

test("the feed came back, or the page is shown again: Agent looks again, and a job that is gone is off the page", async () => {
  const t = await panel([MISSING], { alpha: job() });
  assert.match(t.status(), /^Installing…/);
  // Job Hound was restarted: nothing on the feed says that the job ended.
  t.server.setup = {};
  await t.feed("feed-open");
  assert.equal(t.status(), "Not installed");
  assert.equal(t.button().textContent, "Install");
  t.server.providers = [SIGNED_OUT];
  await t.shown(true);
  assert.equal(t.button().textContent, "Install", "nothing is asked for a page nobody sees");
  await t.shown();
  assert.equal(t.button().textContent, "Sign in");
  // The panel is closed: every listener goes at the next of any of them.
  t.doc.gone = true;
  const before = t.looks();
  await t.feed("feed-open");
  await t.feed();
  await t.shown();
  assert.equal(t.looks(), before);
  assert.deepEqual(t.doc.listeners.visibilitychange, []);
});

test("the buttons are still there when the page's own copy of who it is dates from while Job Hound was away", async () => {
  const t = await panel([MISSING]);
  t.health.trusted = false;
  await t.feed("feed-open");
  assert.equal(t.button()?.textContent, "Install", "the list comes with the jobs, which only this computer is sent");
  // A look that fails says nothing about it either.
  const real = t.server.providers;
  Object.defineProperty(t.server, "providers", { configurable: true, get() { throw new ApiError("Can't reach Job Hound.", { status: 0 }); } });
  await t.feed();
  assert.match(t.find("#pv-providers").textContent, /Can't reach Job Hound\./);
  assert.equal(t.button()?.textContent, "Install");
  Object.defineProperty(t.server, "providers", { configurable: true, writable: true, value: real });
});

test("after a check that ran out of time it looks again a few times, and again a few times for the next one", async () => {
  const t = await panel([SLOW]);
  const run = async () => { let n = 0; while (t.planned.length && n < 20) { n += 1; t.planned.shift().fn(); await settle(); } return n; };
  const first = await run();
  assert.ok(first >= 2 && first <= 5, `${first} looks`);
  t.server.providers = [MISSING];
  await t.feed();
  assert.equal(t.planned.length, 0);
  // Installed since, and slow at its first start.
  t.server.providers = [SLOW];
  await t.feed();
  assert.equal(await run(), first, "an earlier slow program does not use up the looks of this one");
});

test("a running job makes the page ask for nothing by itself", async () => {
  const t = await panel([SIGNED_OUT], { alpha: SIGNIN });
  const before = t.server.calls.length;
  await settle(60);
  assert.equal(t.planned.length, 0);
  assert.equal(t.server.calls.length, before);
});

test("a code: sent once, trimmed, the box emptied, and it says so", async () => {
  const t = await panel([SIGNED_OUT], { alpha: SIGNIN });
  t.more("page").toggle();
  t.code().focus();
  t.code().type_("  ab-12#cd  ");
  t.find('[data-pv="sendcode"]').click();
  t.find('[data-pv="sendcode"]').click();
  await settle();
  assert.deepEqual(t.sent(), ['POST /api/providers/alpha/setup/code {"code":"ab-12#cd"}']);
  assert.equal(t.code().value, "");
  assert.match(t.more("page").textContent, /Sent\. This row changes by itself\. If nothing happens in a minute, copy the code and send it once more\./);
  assert.equal(t.more("page").open, true);
  // Nothing in the box: nothing is sent. Enter sends like the button does.
  t.find('[data-pv="sendcode"]').click();
  await settle();
  assert.equal(t.sent().length, 1);
  t.code().focus();
  t.code().type_("second");
  t.code().fire("keydown", { key: "Enter" });
  await settle();
  assert.equal(t.sent()[1], 'POST /api/providers/alpha/setup/code {"code":"second"}');
});

test("a code that is refused is put back in the box, with the server's sentence", async () => {
  const t = await panel([SIGNED_OUT], { alpha: SIGNIN });
  t.server.answer["POST /api/providers/alpha/setup/code"] = new ApiError("Nothing is waiting for a code.", { status: 409 });
  t.more("page").toggle();
  t.code().focus();
  t.code().type_("ab-12");
  t.find('[data-pv="sendcode"]').click();
  await settle();
  assert.equal(t.code().value, "ab-12");
  assert.match(t.more("page").textContent, /Nothing is waiting for a code\./);
});

test("drawn again by the live feed: a half-typed code, the caret, the focus and what was open are all kept", async () => {
  const t = await panel([SIGNED_OUT, { ...MISSING, id: "beta", displayName: "Beta" }], { alpha: SIGNIN });
  t.more("page").toggle();
  t.more("cmd").toggle();
  t.code().focus();
  t.code().type_("abcd");
  t.code().setSelectionRange(2, 2);
  const old = t.code();
  await t.feed();
  assert.notEqual(t.code(), old, "it was drawn again");
  assert.equal(t.doc.activeElement, t.code());
  t.code().type_("X");
  assert.equal(t.code().value, "abXcd", "typing goes on where it was");
  assert.equal(t.more("page").open, true);
  const commands = t.doc.body.querySelectorAll('[data-field="cmd"]');
  assert.deepEqual(commands.map(d => d.open), [true, false], "each program's own");

  // The focus on one of several "Show the command" comes back to that one.
  commands[1].querySelector("summary").focus();
  await t.feed();
  assert.equal(t.doc.activeElement.parentElement.dataset.id, "beta");
});

test("the keyboard stays with the row from the press to the end", async () => {
  const t = await panel([MISSING]);
  t.button().focus();
  t.button().click();
  assert.equal(t.doc.activeElement, t.button(), "Starting…");
  await settle();
  assert.equal(t.button().textContent, "Cancel");
  assert.equal(t.doc.activeElement, t.button(), "Cancel");
  t.server.setup = {};
  t.server.providers = [SIGNED_OUT];
  await t.feed();
  assert.equal(t.button().textContent, "Sign in");
  assert.equal(t.doc.activeElement, t.button(), "Sign in");
  t.server.providers = [READY];
  await t.feed();
  assert.equal(t.button(), null);
  assert.equal(t.doc.activeElement.dataset.pvRow, "alpha", "no button left: the row itself, not the top of the page");
  assert.equal(t.find(".pvstatus").getAttribute("role"), "status", "and the end is announced");
  await t.feed();
  assert.equal(t.doc.activeElement.dataset.pvRow, "alpha");
});

test("a new sign-in starts with an empty box and nothing left of the last one", async () => {
  const t = await panel([SIGNED_OUT], { alpha: SIGNIN });
  t.more("page").toggle();
  t.code().focus();
  t.code().type_("old code");
  t.server.setup = { alpha: { ...SIGNIN, startedAt: "2026-12-24T11:00:00.000Z" } };
  await t.feed();
  assert.equal(t.code().value, "");
  assert.equal(t.more("page").open, false);
});

test("a look that began before a press does not take the job off the page when it ends after it", async () => {
  const slow = gate();
  let looks = 0;
  const request = async (path, init = {}) => {
    if (init.method === "POST") return { id: "alpha", setup: job() };
    if (path === "/api/models") return { models: normModels(null) };
    if (++looks === 2) await slow.shut;
    return { providers: [MISSING], config: {}, setup: {} };
  };
  const m = createProvidersModel({ request, isComputer: async () => true });
  await m.load();
  const looking = m.load();
  await settle();
  await m.startSetup("alpha", "install");
  slow.open();
  await looking;
  assert.equal(m.state.setup.alpha.state, "running");
});

test("a paired phone is sent no job, and a press it could not have made sends nothing odd", async () => {
  const t = await panel([MISSING], { alpha: job() }, { trusted: false });
  assert.equal(t.button(), null);
  assert.equal(t.model.startSetup("alpha", "format"), null, "only the three things there are");
  assert.equal(t.model.startSetup("alpha", "toString"), null);
  assert.deepEqual(t.sent(), []);
});
