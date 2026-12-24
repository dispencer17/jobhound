// open-browser.mjs (npm run open): opens the Job Hound running on a data
// folder in this computer's browser, with a one-minute ticket made from that
// folder's run.json. Nothing here opens a real browser: the launcher, the
// run file reader and the server's proof are stand-ins.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBrowser, parseOpenArgs, browserCommand } from "../../src/open-browser.mjs";
import { openTicketFor, parseTicket } from "../../src/core/runfile.mjs";
import { tempDir } from "./core-helpers.mjs";

const SECRET = "5a5b5c5d5e5f606162636465666768696a6b6c6d6e6f70717273747576777879";
const NOW = Date.parse("2026-12-18T09:00:00.000Z");
const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const newDir = () => { const d = tempDir(); dirs.push(d); return d; };

/** openBrowser with everything outside it replaced. → { code, out, err, launched } */
async function opening({ argv = [], env = {}, platform = "win32", run = { port: 4321, pid: 1, secret: SECRET }, proved = true, launchError } = {}) {
  const out = [], err = [], launched = [], asked = [];
  const code = await openBrowser({
    argv, env, platform, clock: () => NOW,
    out: l => out.push(l), err: l => err.push(l),
    readRun: root => { asked.push(root); return run; },
    proves: async (port, secret) => { asked.push(`prove ${port} ${secret === SECRET}`); return proved; },
    launch: async (command, args) => { if (launchError) throw launchError; launched.push({ command, args }); }
  });
  return { code, out, err, launched, asked };
}

// The ticket in a link, checked as the server would: its mac, and a minute to live.
function ticketOf(link, port = 4321) {
  const m = new RegExp(`^http://127\\.0\\.0\\.1:${port}/open/(\\S+)$`).exec(link);
  assert.ok(m, link);
  const t = parseTicket(m[1]);
  assert.ok(t, m[1]);
  assert.equal(m[1], openTicketFor(SECRET, t.expires, t.nonce), "made with the run file's secret");
  assert.equal(t.expires, NOW + 60_000, "it works for one minute");
  return m[1];
}

describe("parseOpenArgs", () => {
  test("the data folder, --print, --file and --help, in both spellings", () => {
    assert.deepEqual(parseOpenArgs([], {}), { dataDir: undefined, print: false, file: false });
    assert.deepEqual(parseOpenArgs(["--data-dir", "D:/jh", "--print"], {}), { dataDir: "D:/jh", print: true, file: false });
    assert.deepEqual(parseOpenArgs(["--data-dir=D:/jh data", "--file"], {}), { dataDir: "D:/jh data", print: false, file: true });
    assert.deepEqual(parseOpenArgs([], { JOB_HOUND_DATA_DIR: "E:/env" }), { dataDir: "E:/env", print: false, file: false });
    assert.deepEqual(parseOpenArgs(["--data-dir", "F:/flag"], { JOB_HOUND_DATA_DIR: "E:/env" }).dataDir, "F:/flag");
    assert.deepEqual(parseOpenArgs(["--help"], {}), { help: true });
    assert.deepEqual(parseOpenArgs(["--print", "-h"], {}), { help: true });
  });

  test("what cannot be used is a sentence", () => {
    for (const [argv, pattern] of [
      [["--port", "1"], /"--port" is not an option/],
      [["print"], /"print" is not an option/],
      [["--data-dir"], /--data-dir needs a folder after it/],
      [["--data-dir", "--print"], /--data-dir needs a folder after it/],
      [["--print=yes"], /--print takes no value/]
    ]) assert.throws(() => parseOpenArgs(argv, {}), pattern, argv.join(" "));
  });
});

describe("openBrowser", () => {
  test("--help prints how to use it, and opens nothing", async () => {
    const r = await opening({ argv: ["--help"] });
    assert.equal(r.code, 0);
    assert.match(r.out[0], /^Usage: npm run open/);
    assert.match(r.out[0], /--print/);
    assert.deepEqual(r.launched, []);
    assert.deepEqual(r.asked, [], "it did not even look for run.json");
  });

  test("a bad option is one sentence and exit 1", async () => {
    const r = await opening({ argv: ["--nope"] });
    assert.equal(r.code, 1);
    assert.equal(r.err.length, 1);
    assert.match(r.err[0], /"--nope" is not an option/);
  });

  test("no server on the data folder: one sentence naming the folder, exit 1", async () => {
    const r = await opening({ argv: ["--data-dir", "D:/jh"], run: null });
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, [`Job Hound is not running on this data folder (${path.resolve("D:/jh")}). Start it with npm start or the Job Hound app.`]);
    assert.deepEqual(r.launched, []);
  });

  test("a server on run.json's port that does not prove it uses this data folder: one sentence, exit 1, no ticket", async () => {
    const r = await opening({ proved: false });
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, ["run.json names port 4321, but the Job Hound there did not prove it uses this data folder. Start Job Hound again."]);
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.launched, []);
    assert.ok(r.asked.includes("prove 4321 true"), "asked with the file's own secret");
  });

  test("--print prints the link and opens nothing", async () => {
    const r = await opening({ argv: ["--print"] });
    assert.equal(r.code, 0);
    assert.equal(r.out.length, 1);
    ticketOf(r.out[0]);
    assert.deepEqual(r.launched, []);
    assert.deepEqual(r.err, []);
  });

  test("on Windows the link goes straight to the default browser, as start does", async () => {
    const r = await opening({ platform: "win32", env: { ComSpec: "C:\\Windows\\system32\\cmd.exe" } });
    assert.equal(r.code, 0);
    assert.deepEqual(r.out, ["Opened Job Hound in your browser."]);
    assert.equal(r.launched.length, 1);
    const { command, args } = r.launched[0];
    assert.equal(command, "C:\\Windows\\system32\\cmd.exe");
    assert.deepEqual(args.slice(0, -1), ["/d", "/c", "start", '""']);
    ticketOf(args.at(-1));
  });

  test("on Linux without --file it asks for the link to be pasted: no command line ever holds it", async () => {
    const r = await opening({ platform: "linux" });
    assert.equal(r.code, 0);
    assert.equal(r.out[0], "Paste this link into your browser's address bar within a minute (it works once):");
    ticketOf(r.out[1]);
    assert.deepEqual(r.launched, []);
  });

  test("on macOS, and on Linux with --file, a private file in the data folder holds the link, and the browser opens the file", async () => {
    for (const [platform, argv, command] of [["darwin", [], "open"], ["linux", ["--file"], "xdg-open"]]) {
      const root = newDir();
      const tmp = path.join(root, "tmp");
      fs.mkdirSync(tmp);
      // Left by earlier runs: one older than two minutes goes, a fresh one and other files stay.
      const old = path.join(tmp, "open-00112233445566778899aabbccddeeff.html");
      const fresh = path.join(tmp, "open-ffeeddccbbaa99887766554433221100.html");
      const other = path.join(tmp, "notes.html");
      for (const f of [old, fresh, other]) fs.writeFileSync(f, "x");
      const threeMinutesAgo = new Date(Date.now() - 3 * 60_000);
      fs.utimesSync(old, threeMinutesAgo, threeMinutesAgo);
      fs.utimesSync(other, threeMinutesAgo, threeMinutesAgo);

      const r = await opening({ platform, argv: ["--data-dir", root, ...argv] });
      assert.equal(r.code, 0, r.err.join("\n"));
      assert.deepEqual(r.out, ["Opened Job Hound in your browser."]);
      assert.equal(r.launched.length, 1);
      assert.equal(r.launched[0].command, command);
      const [file] = r.launched[0].args;
      assert.equal(r.launched[0].args.length, 1);
      assert.match(path.basename(file), /^open-[0-9a-f]{32}\.html$/);
      assert.equal(path.dirname(file), tmp);
      const html = fs.readFileSync(file, "utf8");
      const link = /location\.replace\("([^"]+)"\)/.exec(html)?.[1];
      ticketOf(link);
      assert.ok(html.includes(`<a href="${link}">Continue</a>`), html);
      assert.equal([...html.matchAll(/<script>/g)].length, 1, "one fixed script");
      if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(old), false, "an old link file is removed");
      assert.equal(fs.existsSync(fresh), true);
      assert.equal(fs.existsSync(other), true, "only its own files");
    }
  });

  test("a browser that cannot be started is a sentence and exit 1", async () => {
    const r = await opening({ platform: "win32", launchError: Object.assign(new Error("spawn cmd.exe ENOENT"), { code: "ENOENT" }) });
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, ["Job Hound could not open your browser (ENOENT). Run npm run open -- --print and paste the link into your browser within a minute."]);
  });

  test("the data folder comes from the flag, then JOB_HOUND_DATA_DIR, as the server's does", async () => {
    const fromEnv = await opening({ argv: ["--print"], env: { JOB_HOUND_DATA_DIR: "E:/env" } });
    assert.equal(fromEnv.asked[0], path.resolve("E:/env"));
    const fromFlag = await opening({ argv: ["--print", "--data-dir", "F:/flag"], env: { JOB_HOUND_DATA_DIR: "E:/env" } });
    assert.equal(fromFlag.asked[0], path.resolve("F:/flag"));
  });
});

describe("browserCommand", () => {
  test("only a link to /open on 127.0.0.1 is handed to a program", () => {
    assert.throws(() => browserCommand("win32", "http://127.0.0.1:4321/open/x & calc", {}), /not a link/);
    assert.throws(() => browserCommand("win32", "https://elsewhere.example/", {}), /not a link/);
    const ok = browserCommand("win32", "http://127.0.0.1:4321/open/1.2.ab", {});
    assert.deepEqual(ok.args, ["/d", "/c", "start", '""', "http://127.0.0.1:4321/open/1.2.ab"]);
    assert.equal(ok.command, "cmd.exe");
  });
});
