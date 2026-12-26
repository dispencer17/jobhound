// A made-up provider program for the setup tests: what `<program> login` and
// `<program> update` do as far as the runtime can see. It opens no browser and
// contacts nothing. FAKE_SIGN_IN picks what it does; FAKE_RECORD names a file
// it writes what it was given to.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const mode = process.env.FAKE_SIGN_IN || "code";
const record = (extra = {}) => {
  if (!process.env.FAKE_RECORD) return;
  writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: process.env, ...extra }));
};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const forever = () => setInterval(() => {}, 1000);

const ADDRESS = "https://sign-in.example.com/oauth/authorize?client_id=demo&state=st4te-secret&code_challenge=ch4llenge";

function readLine() {
  return new Promise(resolve => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end >= 0) { process.stdin.pause(); resolve(text.slice(0, end).replace(/\r$/, "")); }
    });
    process.stdin.on("end", () => resolve(null));
  });
}

if (mode === "code") {
  // The address arrives in two pieces, with colours, and then a prompt.
  record();
  process.stdout.write("Opening browser to sign in…\n");
  process.stdout.write(`If the browser didn't open, visit:\n\u001b[36m${ADDRESS.slice(0, 50)}`);
  await wait(120);
  process.stdout.write(`${ADDRESS.slice(50)}\u001b[39m\nPaste code here if prompted > `);
  const code = await readLine();
  record({ code });
  if (code === "good-code-123#st4te-secret") {
    console.log("\nLogin successful.");
    process.exit(0);
  }
  // A careless program repeats what it was given, whole and in parts.
  console.error(`\nInvalid code: ${code}`);
  console.error(`Request to https://sign-in.example.com/token?code=${encodeURIComponent(code || "")}&x=1 failed: ${String(code).split("#")[0]}`);
  process.exit(1);
}

if (mode === "no-line-end") {
  record();
  process.stdout.write(`Visit ${ADDRESS}`);
  forever();
}

if (mode === "local-address-first") {
  record();
  process.stderr.write(`Starting local login server on http://localhost:1455.\nIf your browser did not open, go to:\n\n${ADDRESS}\n`);
  process.stderr.write("Help: https://help.example.com/sign-in\n");
  await wait(100);
  process.exit(0);
}

if (mode === "sleep") {
  // Waits, and so does the program it started.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  record({ childPid: child.pid });
  console.log("waiting");
  forever();
}

if (mode === "opens-browser") {
  // Waits, with the page open in a browser its helper started. FAKE_NATIVE: a
  // program of its own that it runs as well, as an npm package does.
  const { OPENER, RUNS_ON } = await import("./stand-in-browser.mjs");
  const helper = spawn(OPENER.command, OPENER.args, { stdio: "ignore", windowsHide: true });
  const native = process.env.FAKE_NATIVE ? spawn(process.env.FAKE_NATIVE, RUNS_ON, { stdio: "ignore", windowsHide: true }) : null;
  record({ helperPid: helper.pid, nativePid: native?.pid });
  console.log("waiting");
  forever();
}

if (mode === "waits-with-a-child") {
  // The same as "leaves-a-child", but it is still waiting itself.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit", detached: true, windowsHide: true });
  child.unref();
  record({ childPid: child.pid });
  console.log("waiting");
  forever();
}

if (mode === "leaves-a-child") {
  // Ends well, but something it started keeps its output open (a browser does).
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "inherit", detached: true, windowsHide: true });
  child.unref();
  record({ childPid: child.pid });
  process.stdout.write("done\n", () => process.exit(0));
}

if (mode === "odd-bytes") {
  process.stdout.write(Buffer.from([0x63, 0x61, 0x66, 0xc3]));
  await wait(80);
  process.stdout.write(Buffer.from([0xa9, 0x20, 0x81, 0xff, 0x0a]));
  process.stdout.write("  1%\r 50%\r100%\r\n");
  process.exit(3);
}

if (mode === "loud") {
  // First a line of 200,000 characters without a space in it.
  process.stdout.write(`${"ab.cd+".repeat(200000 / 6)}\n`);
  const line = `${"x".repeat(99)}\n`;
  for (let i = 0; i < 300; i++) if (!process.stdout.write(line.repeat(100))) await new Promise(r => process.stdout.once("drain", r));
  process.stdout.write("the last line\n", () => process.exit(4));
}
