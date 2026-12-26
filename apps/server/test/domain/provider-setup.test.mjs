// domain/provider-setup.mjs: one install, update or sign-in per AI program,
// from the start to its end, and what the app windows are told meanwhile.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createProviderSetup } from "../../src/domain/provider-setup.mjs";
import { fakeRuntime, tempDir, until, T0 } from "../http/core-helpers.mjs";
import { withSetup, setupProviders } from "./provider-setup-fakes.mjs";

const SENTENCE = {
  notFound: "The installer finished, but Job Hound can't find the program yet. Restart Job Hound, then look again.",
  stillOld: "The update finished, but the program Job Hound finds is still the old one.",
  olderCopy: "Job Hound found an older copy at C:\\Tools\\alpha.cmd. Remove that copy, or choose the new one under “Program location”.",
  olderChosen: "The program at C:\\Tools\\alpha.cmd is still the old one. Choose the new one under “Program location”, or empty that field so that Job Hound looks for it.",
  notSignedIn: "The sign-in ended, but Beta still says it isn't signed in. Try again."
};

function make({ stopWaitMs, scriptDir, runtime: given } = {}) {
  const providers = setupProviders();
  const runtime = given === undefined ? withSetup(fakeRuntime(providers), providers) : given;
  const heard = [];
  const events = { publish(type, data) { heard.push({ type, ...data }); } };
  const setup = createProviderSetup({ runtime, events, now: () => new Date(T0), scriptDir, ...(stopWaitMs === undefined ? {} : { stopWaitMs }) });
  return {
    providers, runtime, heard, setup,
    entry: id => providers.find(p => p.id === id),
    job: id => setup.all()[id],
    /** Start one and hand back the runtime's side of it. */
    async begin(id, action) {
      await setup.start(id, action);
      return runtime.setups.at(-1);
    }
  };
}

const SETUP = id => ({ type: "providers", changed: "setup", id });
const CATALOG = { type: "providers", changed: "catalog" };
const refused = (status, pattern) => err => {
  assert.equal(err.status, status, err.message);
  assert.match(err.message, pattern);
  return true;
};

describe("starting", () => {
  test("the runtime gets the provider, the action and a way to stop it; the job says what is under way", async () => {
    const t = make();
    const job = await t.setup.start("alpha", "install");
    assert.deepEqual(job, { action: "install", state: "running", startedAt: T0, url: "", takesCode: false, message: "", detail: "" });
    assert.deepEqual(t.setup.all(), { alpha: job });
    const [call] = t.runtime.setups;
    assert.deepEqual([call.id, call.action, call.signal.aborted], ["alpha", "install", false]);
    assert.deepEqual(t.heard, [SETUP("alpha")]);
  });

  test("two at once: one job, and the second is told so", async () => {
    const t = make();
    const [one, two] = await Promise.allSettled([t.setup.start("alpha", "install"), t.setup.start("alpha", "install")]);
    assert.equal(one.status, "fulfilled");
    assert.equal(two.status, "rejected");
    refused(409, /already/)(two.reason);
    assert.equal(t.runtime.setups.length, 1);
    await assert.rejects(t.setup.start("alpha", "signin"), refused(409, /Alpha/));
    // Another program is not held up by it.
    await t.setup.start("beta", "signin");
    assert.deepEqual(Object.keys(t.setup.all()).sort(), ["alpha", "beta"]);
  });

  test("an action it does not know is refused before anything happens", async () => {
    const t = make();
    for (const action of ["uninstall", "", undefined, null, 5, ["install"], "constructor", "INSTALL"]) {
      await assert.rejects(t.setup.start("alpha", action), refused(400, /"install", "update" or "signin"/), String(action));
    }
    assert.equal(t.runtime.setups.length, 0);
    assert.deepEqual(t.heard, []);
  });

  test("not possible: a sentence, and the slot is free again", async () => {
    const t = make();
    t.runtime.onSetup = () => null;
    await assert.rejects(t.setup.start("alpha", "install"), refused(400, /can't install Alpha/));
    Object.assign(t.entry("beta"), { installed: false, status: "not_installed", needsUpdate: true });
    await assert.rejects(t.setup.start("beta", "update"), refused(400, /can't update Beta/));
    Object.assign(t.entry("beta"), { installed: true, status: "auth_required", needsUpdate: false });
    await assert.rejects(t.setup.start("beta", "signin"), refused(400, /can't sign in to Beta/));
    assert.deepEqual(t.setup.all(), {});
    t.runtime.onSetup = () => {};
    assert.equal((await t.setup.start("alpha", "install")).state, "running");
  });

  // The list a person sees can be a minute old. What it offers may have been
  // done in a terminal meanwhile, and the runtime then says there is nothing to do.
  for (const [id, action, now] of [
    ["alpha", "install", { installed: true, status: "auth_required" }],
    ["alpha", "install", { installed: true, status: "error", timedOut: true }],
    ["alpha", "update", { installed: true, status: "ready", authenticated: true, needsUpdate: false }],
    ["beta", "signin", { status: "ready", authenticated: true }]
  ]) {
    test(`${action}, but it is ${now.status} already: no job and no error, and every window is told to look`, async () => {
      const t = make();
      Object.assign(t.entry(id), now);
      t.runtime.onSetup = () => null;
      assert.equal(await t.setup.start(id, action), null);
      assert.deepEqual(t.runtime.looks.at(-1), { id, opts: { refresh: true, probeTimeoutMs: 30000 } }, "a full look, which the list is then read from");
      assert.deepEqual(t.setup.all(), {});
      assert.deepEqual(t.heard.at(-1), CATALOG);
    });
  }

  for (const [what, id, action, now, pattern] of [
    ["signing in to one that is gone", "beta", "signin", { installed: false, status: "not_installed" }, /can't find Beta on this computer\. Install it first/],
    ["updating one that is gone", "beta", "update", { installed: false, status: "not_installed" }, /can't find Beta on this computer\. Install it first/],
    ["a look that fails", "alpha", "install", { status: "error" }, /couldn't check Alpha just now\. Try again/],
    ["one that was switched off meanwhile", "alpha", "install", { status: "disabled" }, /switched off/],
    ["one it has no installer for", "alpha", "install", { canInstall: false }, /can't install Alpha by itself/]
  ]) {
    test(`${what}: a sentence that fits, and every window is told to look`, async () => {
      const t = make();
      Object.assign(t.entry(id), now);
      t.runtime.onSetup = () => null;
      await assert.rejects(t.setup.start(id, action), refused(400, pattern));
      assert.deepEqual(t.setup.all(), {});
      assert.deepEqual(t.heard.at(-1), CATALOG);
    });
  }

  test("a second press while it looks again is told to wait, and a cancel then ends it without a word", async () => {
    const t = make();
    t.runtime.onSetup = () => null;
    const looking = Promise.withResolvers();
    t.runtime.onLook = async (id, entry, opts) => { if (opts.refresh) await looking.promise; return entry; };
    const first = t.setup.start("alpha", "install");
    await until(() => t.runtime.looks.some(l => l.opts.refresh), "the look");
    await assert.rejects(t.setup.start("alpha", "install"), refused(409, /already/));
    const cancelled = t.setup.cancel("alpha");
    looking.resolve();
    await cancelled;
    assert.equal(await first, null);
    assert.deepEqual(t.setup.all(), {});
  });

  test("the installer's script gets a folder of Job Hound's own, and what a killed Job Hound left there is cleared", async t0 => {
    const root = tempDir();
    t0.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const scriptDir = path.join(root, "setup");
    fs.mkdirSync(path.join(scriptDir, "jobhound-setup-abc"), { recursive: true });
    fs.writeFileSync(path.join(scriptDir, "jobhound-setup-abc", "install.ps1"), "left");
    fs.writeFileSync(path.join(root, "other.txt"), "kept");
    const t = make({ scriptDir });
    assert.deepEqual(fs.readdirSync(root), ["other.txt"]);
    assert.equal((await t.begin("alpha", "install")).scriptDir, scriptDir);
    // None there, or one that cannot be cleared: Job Hound starts all the same.
    make({ scriptDir });
    make({ scriptDir: "bad\0name" });
  });

  test("a runtime that cannot do any of it (an older one) means not possible, never a crash", async () => {
    for (const runtime of [fakeRuntime(setupProviders()), {}, null]) {
      const t = make({ runtime });
      await assert.rejects(t.setup.start("alpha", "install"), refused(400, /can't install/));
      assert.deepEqual(t.setup.all(), {});
    }
  });

  test("a program that is switched off is not set up", async () => {
    const t = make();
    t.runtime.registry.configure("alpha", { enabled: false });
    await assert.rejects(t.setup.start("alpha", "install"), refused(400, /switched off/));
    assert.equal(t.runtime.setups.length, 0);
  });

  test("a runtime that throws is a job that could not be started", async () => {
    const t = make();
    t.runtime.onSetup = () => { throw new Error("spawn failed\n    at somewhere"); };
    await t.setup.start("alpha", "install");
    await until(() => t.job("alpha")?.state === "failed", "the job to fail");
    assert.equal(t.job("alpha").message, "Job Hound couldn't start it. Try again.");
    assert.equal(t.job("alpha").detail, "spawn failed");
  });
});

describe("the sign-in page's address", () => {
  test("the first https address is shown, once, and the windows are told", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    assert.equal(t.job("beta").takesCode, true);
    t.heard.length = 0;
    call.onUrl("https://beta.example/sign-in?state=abc");
    assert.equal(t.job("beta").url, "https://beta.example/sign-in?state=abc");
    assert.deepEqual(t.heard, [SETUP("beta")]);
    call.onUrl("https://beta.example/other");
    assert.equal(t.job("beta").url, "https://beta.example/sign-in?state=abc");
    assert.equal(t.heard.length, 1);
  });

  test("anything else is not passed on", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    t.heard.length = 0;
    for (const url of ["http://beta.example/", "javascript:alert(1)", "file:///c:/x", "beta.example", "", null, undefined, 5, {},
      "https://", "https://beta.example/a b", "https://beta.example/\nx", ` https://beta.example/`, `https://beta.example/${"a".repeat(4096)}`]) {
      call.onUrl(url);
      assert.equal(t.job("beta").url, "", String(url).slice(0, 40));
    }
    assert.deepEqual(t.heard, []);
    const longest = `https://beta.example/${"a".repeat(4096 - 21)}`;
    assert.equal(longest.length, 4096);
    call.onUrl(longest);
    assert.equal(t.job("beta").url, longest);
  });

  test("one given before the runtime has answered is kept", async () => {
    const t = make();
    t.runtime.onSetup = call => { call.onUrl("https://beta.example/early"); };
    assert.equal((await t.setup.start("beta", "signin")).url, "https://beta.example/early");
  });

  test("a failed job no longer shows it, nor asks for a code", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    call.onUrl("https://beta.example/sign-in");
    call.finish({ reason: "failed" });
    await until(() => t.job("beta").state === "failed", "the job to fail");
    assert.deepEqual([t.job("beta").url, t.job("beta").takesCode], ["", false]);
    call.onUrl("https://beta.example/late");
    assert.equal(t.job("beta").url, "");
  });
});

describe("the pasted code", () => {
  test("goes to the program, without the spaces a copy brings along", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    t.setup.sendCode("beta", "  abc#123 ");
    t.setup.sendCode("beta", "x".repeat(4096));
    assert.deepEqual(call.codes, ["abc#123", "x".repeat(4096)]);
  });

  test("a code that cannot be one is refused, and never repeated in the answer", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    for (const code of ["", "   ", undefined, null, 5, {}, "abc\ndef", "abc\n", "a\u0000b", "a\u001b[31m", "a\u007f", "a\u0085", "x".repeat(4097)]) {
      assert.throws(() => t.setup.sendCode("beta", code), err => {
        assert.equal(err.status, 400);
        assert.ok(!err.message.includes("abc"));
        return true;
      }, String(code).slice(0, 20));
    }
    assert.deepEqual(call.codes, []);
  });

  test("nothing waits for one: no job, a job that takes none, a program that stopped reading, a failed job", async () => {
    const t = make();
    assert.throws(() => t.setup.sendCode("beta", "abc"), refused(409, /waiting for a code/));
    await t.begin("alpha", "install");
    assert.throws(() => t.setup.sendCode("alpha", "abc"), refused(409, /waiting for a code/));
    const call = await t.begin("beta", "signin");
    call.reads = false;
    assert.throws(() => t.setup.sendCode("beta", "abc"), refused(409, /waiting for a code/));
    call.finish({ reason: "failed" });
    await until(() => t.job("beta").state === "failed", "the job to fail");
    assert.throws(() => t.setup.sendCode("beta", "abc"), refused(409, /waiting for a code/));
  });
});

describe("a job that worked", () => {
  for (const [id, action, after] of [
    ["alpha", "install", { status: "auth_required", installed: true }],
    ["alpha", "update", { status: "ready", installed: true, authenticated: true, needsUpdate: false }],
    ["beta", "signin", { status: "ready", authenticated: true }],
    ["beta", "signin", { status: "no_models", authenticated: true }]
  ]) {
    test(`${action}, then ${after.status}: looked at afresh while still running, then gone, and the list is announced`, async () => {
      const t = make();
      const call = await t.begin(id, action);
      const looking = Promise.withResolvers();
      t.runtime.looks.length = 0;
      t.runtime.onLook = async (which, entry) => { await looking.promise; return entry; };
      Object.assign(t.entry(id), after);
      call.finish({ ok: true });
      await until(() => t.runtime.looks.length === 1, "the look");
      assert.deepEqual(t.runtime.looks, [{ id, opts: { refresh: true, probeTimeoutMs: 30000 } }]);
      assert.equal(t.job(id).state, "running");
      t.heard.length = 0;
      looking.resolve();
      await until(() => !t.job(id), "the job to be over");
      assert.deepEqual(t.heard, [SETUP(id), CATALOG]);
      assert.equal(t.runtime.looks.length, 1);
    });
  }

  test("a look that joined one begun before the program was there is not believed: it looks once more", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    t.runtime.looks.length = 0;
    t.runtime.onLook = (id, entry) => (t.runtime.looks.length === 1 ? entry : { ...entry, status: "ready", authenticated: true });
    call.finish({ ok: true });
    await until(() => !t.job("beta"), "the job to be over");
    assert.equal(t.runtime.looks.length, 2);
    assert.deepEqual(t.heard.at(-1), CATALOG);
  });
});

describe("a job that failed", () => {
  for (const [id, action, reason, message] of [
    ["alpha", "install", "offline", "Job Hound couldn't reach alpha.example. Check the internet connection and try again."],
    ["alpha", "install", "certificate", "This computer or its network is checking secure connections in a way Job Hound doesn't trust, so it couldn't download safely from alpha.example. Whoever looks after this computer can help, or use the command below."],
    ["alpha", "install", "download", "The download from alpha.example didn't work. Try again in a few minutes."],
    ["alpha", "install", "blocked", "This computer's security settings stopped the installer. Whoever looks after this computer may need to allow it."],
    ["alpha", "install", "failed", "The installer stopped before it was done."],
    ["alpha", "update", "failed", "The installer stopped before it was done."],
    ["beta", "signin", "failed", "Signing in didn't finish. Try again."],
    ["beta", "signin", "timeout", "It took too long, so Job Hound stopped it. Try again."],
    ["alpha", "install", "start", "Job Hound couldn't start it. Try again."],
    ["alpha", "install", "", "The installer stopped before it was done."],
    ["alpha", "install", "constructor", "The installer stopped before it was done."]
  ]) {
    test(`${action}, reason "${reason}": ${message}`, async () => {
      const t = make();
      const call = await t.begin(id, action);
      t.heard.length = 0;
      call.finish({ reason, detail: "line one\nline two" });
      await until(() => t.job(id).state === "failed", "the job to fail");
      assert.deepEqual(t.job(id), { action, state: "failed", startedAt: T0, url: "", takesCode: false, message, detail: "line one\nline two" });
      assert.deepEqual(t.heard, [SETUP(id)]);
    });
  }

  test("a runtime that names no maker still gives a sentence", async () => {
    const t = make();
    delete t.entry("alpha").installFrom;
    const call = await t.begin("alpha", "install");
    call.finish({ reason: "offline" });
    await until(() => t.job("alpha").state === "failed", "the job to fail");
    assert.equal(t.job("alpha").message, "Job Hound couldn't reach the internet. Check the internet connection and try again.");
  });

  test("the program's last words are kept to 2,000 characters of text", async () => {
    const t = make();
    (await t.begin("alpha", "install")).finish({ reason: "failed", detail: `${"a".repeat(3000)}the end` });
    await until(() => t.job("alpha").state === "failed", "the job to fail");
    assert.equal(t.job("alpha").detail.length, 2000);
    assert.ok(t.job("alpha").detail.endsWith("the end"));
    (await t.begin("alpha", "install")).finish({ reason: "failed", detail: { not: "text" } });
    await until(() => t.job("alpha").state === "failed", "the second job to fail");
    assert.equal(t.job("alpha").detail, "");
  });

  test("it stays until a new start, which replaces it", async () => {
    const t = make();
    (await t.begin("alpha", "install")).finish({ reason: "failed" });
    await until(() => t.job("alpha").state === "failed", "the job to fail");
    const again = await t.setup.start("alpha", "install");
    assert.deepEqual([again.state, again.message], ["running", ""]);
  });

  for (const [what, id, action, after, message] of [
    ["installed, but not found", "alpha", "install", { status: "not_installed" }, SENTENCE.notFound],
    ["updated, but not found", "alpha", "update", { status: "not_installed" }, SENTENCE.notFound],
    ["updated, but still too old", "alpha", "update", { status: "not_installed", needsUpdate: true, binaryPath: "C:\\Tools\\alpha.cmd" }, SENTENCE.olderCopy],
    ["updated, but still too old, and where is not said", "alpha", "update", { status: "not_installed", needsUpdate: true }, SENTENCE.stillOld],
    ["not signed in after all", "beta", "signin", { status: "auth_required" }, SENTENCE.notSignedIn]
  ]) {
    test(`the program says it went well, but it is ${what}`, async () => {
      const t = make();
      const call = await t.begin(id, action);
      Object.assign(t.entry(id), after);
      t.heard.length = 0;
      call.finish({ ok: true, detail: "All done!" });
      await until(() => t.job(id).state === "failed", "the job to fail");
      assert.equal(t.job(id).message, message);
      assert.equal(t.job(id).detail, "All done!");
      assert.deepEqual(t.heard, [SETUP(id)]);
    });
  }

  test("still too old where the user told Job Hound to look: removing it would not help", async () => {
    const t = make();
    t.runtime.registry.configure("alpha", { binaryPath: "C:\\Tools\\alpha.cmd" });
    const call = await t.begin("alpha", "update");
    Object.assign(t.entry("alpha"), { status: "not_installed", needsUpdate: true, binaryPath: "C:\\Tools\\alpha.cmd" });
    call.finish({ ok: true });
    await until(() => t.job("alpha").state === "failed", "the job to fail");
    assert.equal(t.job("alpha").message, SENTENCE.olderChosen);
  });

  for (const [what, look] of [
    ["ran out of time", (id, entry) => ({ ...entry, status: "error", timedOut: true })],
    ["failed", (id, entry) => ({ ...entry, status: "error", error: "no answer" })],
    ["threw", () => { throw new Error("no"); }],
    ["found nothing", () => null]
  ]) {
    test(`a sign-in whose look ${what} is not called a failure: the job goes, and the list says how it is`, async () => {
      const t = make();
      const call = await t.begin("beta", "signin");
      t.runtime.onLook = look;
      t.heard.length = 0;
      call.finish({ ok: true });
      await until(() => !t.job("beta"), "the job to be over");
      assert.deepEqual(t.heard, [SETUP("beta"), CATALOG]);
    });
  }
});

describe("stopping", () => {
  test("cancel stops the program, waits for its end, and drops the job", async () => {
    const t = make();
    const call = await t.begin("alpha", "install");
    call.deaf = true;
    t.heard.length = 0;
    let over = false;
    const cancelled = t.setup.cancel("alpha").then(() => { over = true; });
    assert.equal(call.signal.aborted, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(over, false, "the program is still ending");
    await assert.rejects(t.setup.start("alpha", "install"), refused(409, /Alpha/), "no second installer beside one that is still ending");
    call.finish({ reason: "cancelled" });
    await cancelled;
    assert.deepEqual(t.setup.all(), {});
    assert.deepEqual(t.heard, [SETUP("alpha")]);
    assert.equal((await t.setup.start("alpha", "install")).state, "running");
  });

  test("one that ended well while it was being stopped is dropped all the same, with no look", async () => {
    const t = make();
    const call = await t.begin("alpha", "install");
    call.deaf = true;
    t.runtime.looks.length = 0;
    const cancelled = t.setup.cancel("alpha");
    call.finish({ ok: true });
    await cancelled;
    assert.deepEqual(t.setup.all(), {});
    assert.equal(t.runtime.looks.length, 0);
  });

  test("a code is not sent to a program that is being stopped", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    call.deaf = true;
    const cancelled = t.setup.cancel("beta");
    assert.throws(() => t.setup.sendCode("beta", "abc"), refused(409, /waiting for a code/));
    call.finish();
    await cancelled;
  });

  test("cancelled before the runtime has answered: nothing is left behind", async () => {
    const t = make();
    const answer = Promise.withResolvers();
    t.runtime.onSetup = () => answer.promise;
    const started = t.setup.start("alpha", "install");
    await until(() => t.runtime.setups.length === 1, "the runtime to be asked");
    const cancelled = t.setup.cancel("alpha");
    answer.resolve();
    await cancelled;
    assert.equal(await started, null);
    assert.equal(t.runtime.setups[0].signal.aborted, true);
    assert.deepEqual(t.setup.all(), {});
  });

  test("cancelled during the look afterwards: gone at once, whatever the look finds", async () => {
    const t = make();
    const call = await t.begin("beta", "signin");
    const looking = Promise.withResolvers();
    t.runtime.looks.length = 0;
    t.runtime.onLook = async (id, entry) => { await looking.promise; return entry; };
    call.finish({ ok: true });
    await until(() => t.runtime.looks.length === 1, "the look");
    await t.setup.cancel("beta");
    assert.deepEqual(t.setup.all(), {});
    looking.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(t.setup.all(), {});
  });

  test("a failed job is dropped; cancelling nothing does nothing", async () => {
    const t = make();
    (await t.begin("alpha", "install")).finish({ reason: "failed" });
    await until(() => t.job("alpha").state === "failed", "the job to fail");
    t.heard.length = 0;
    await t.setup.cancel("alpha");
    assert.deepEqual(t.setup.all(), {});
    assert.deepEqual(t.heard, [SETUP("alpha")]);
    await t.setup.cancel("alpha");
    await t.setup.cancel("nobody");
    assert.equal(t.heard.length, 1);
  });

  test("one the runtime reports as cancelled is dropped, not failed", async () => {
    const t = make();
    (await t.begin("alpha", "install")).finish({ reason: "cancelled" });
    await until(() => !t.job("alpha"), "the job to be over");
    assert.deepEqual(t.heard.at(-1), SETUP("alpha"));
  });

  test("a program that will not end is given up on, and its late end does not touch the next job", async () => {
    const t = make({ stopWaitMs: 20 });
    const first = await t.begin("alpha", "install");
    first.deaf = true;
    await t.setup.cancel("alpha");
    assert.deepEqual(t.setup.all(), {});
    const second = await t.begin("alpha", "install");
    first.finish({ reason: "failed", detail: "the old one" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(t.job("alpha").state, "running");
    second.finish({ reason: "failed", detail: "the new one" });
    await until(() => t.job("alpha").state === "failed", "the second job to fail");
    assert.equal(t.job("alpha").detail, "the new one");
  });

  test("close() stops every job, waits for them, and lets nothing new begin", async () => {
    const t = make();
    const a = await t.begin("alpha", "install");
    const b = await t.begin("beta", "signin");
    a.deaf = true;
    let closed = false;
    const closing = t.setup.close().then(() => { closed = true; });
    assert.deepEqual([a.signal.aborted, b.signal.aborted], [true, true]);
    await assert.rejects(t.setup.start("beta", "signin"), refused(503, /closing/));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    a.finish({ reason: "cancelled" });
    await closing;
    assert.deepEqual(t.setup.all(), {});
    await t.setup.close();
  });

  test("close() does not wait for ever, and with nothing under way not at all", async () => {
    const t = make({ stopWaitMs: 20 });
    (await t.begin("alpha", "install")).deaf = true;
    await t.setup.close();
    assert.deepEqual(t.setup.all(), {});
    await make().setup.close();
  });
});

test("nothing about a job is printed", async t0 => {
  const printed = [];
  for (const name of ["log", "info", "warn", "error", "debug"]) t0.mock.method(console, name, (...args) => { printed.push(args.join(" ")); });
  const t = make();
  const call = await t.begin("beta", "signin");
  call.onUrl("https://beta.example/sign-in?state=abc");
  t.setup.sendCode("beta", "abc");
  call.finish({ reason: "failed", detail: "words" });
  await until(() => t.job("beta").state === "failed", "the job to fail");
  t.runtime.onSetup = () => { throw new Error("no"); };
  await t.setup.start("alpha", "install");
  await t.setup.close();
  assert.deepEqual(printed, []);
});
