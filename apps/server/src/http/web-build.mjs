// Which build of the web app is in the web folder right now, for
// GET /api/health. The number is the app's own APP_BUILD, in js/version.js,
// which goes up with every change to the app. Read from the file each time
// (it is small, and health is not asked often): an update can
// replace the app's files while this server runs, and a page that was loaded
// after that must not be told that it is old.
import fs from "node:fs";
import path from "node:path";

const BUILD = /^export const APP_BUILD = "(\d{1,9})";/m;

/** The build number as text, or "" when there is none to read. Never throws. */
export async function readWebBuild(webRoot) {
  if (typeof webRoot !== "string" || !webRoot.trim()) return "";
  try {
    const text = await fs.promises.readFile(path.join(path.resolve(webRoot.trim()), "js", "version.js"), "utf8");
    return BUILD.exec(text)?.[1] || "";
  } catch { return ""; }
}
