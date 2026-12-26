// A stand-in for the browser a sign-in opens on Windows: a harmless program
// (a copy of ping, asking this computer itself for a minute) under a name of
// its own, started the way a page is opened there, through ShellExecute. What
// asks for that is a small PowerShell command, so that it can be the sign-in
// program itself or a helper of it.
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { windowsSystemProgram } from "../../src/binary.mjs";

/** Arguments that keep a copy of ping running for a minute. */
export const RUNS_ON = Object.freeze(["-n", "60", "127.0.0.1"]);

/** Put a program that does nothing at `folder`\`name`. → its path */
export function harmlessProgram(folder, name) {
  mkdirSync(folder, { recursive: true });
  copyFileSync(windowsSystemProgram("PING.EXE"), join(folder, name));
  return join(folder, name);
}

/**
 * What opens "the browser" FAKE_BROWSER and writes { pid, browserPid } to the
 * file FAKE_BROWSER_RECORD; then it goes, or stays when FAKE_HELPER is "stays".
 */
export const OPENER = Object.freeze({
  command: windowsSystemProgram("WindowsPowerShell", "v1.0", "powershell.exe"),
  args: Object.freeze(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", [
    `$b = Start-Process -FilePath $env:FAKE_BROWSER -ArgumentList '${RUNS_ON.join(" ")}' -WindowStyle Hidden -PassThru`,
    "[IO.File]::WriteAllText($env:FAKE_BROWSER_RECORD, (ConvertTo-Json @{ pid = $PID; browserPid = $b.Id }))",
    "if ($env:FAKE_HELPER -eq 'stays') { Start-Sleep 60 }"
  ].join("; ")])
});
