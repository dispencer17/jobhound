// Where Job Hound keeps its data on this machine.
//
// Everything the server owns — the database, the user's documents, task
// output, the browser profile the apply agent drives — lives in ONE folder
// outside the repo, so nothing personal can end up in git and "back up my
// data" means copying one folder.
//
// Nothing here runs at import time. resolvePaths() reads the environment when
// it is called, and the env/platform/home it reads can be passed in, so a test
// can ask "what would this be on a Mac?" from any machine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const text = v => (typeof v === "string" ? v.trim() : "");

/**
 * @param {string} [dataDir]  explicit data folder; wins over the environment
 * @param {{env?: object, platform?: string, home?: string}} [sys]  for tests
 * @returns {{root, db, documents, tasks, browserProfile, tmp}}  absolute paths
 */
export function resolvePaths(dataDir, { env = process.env, platform = process.platform, home } = {}) {
  // Join with the rules of the platform being asked about, not the one we run
  // on — otherwise the Windows default would come out with "/" on Linux CI.
  const p = platform === "win32" ? path.win32 : path.posix;
  const homeDir = () => text(home) || os.homedir();

  let root = text(dataDir) || text(env.JOB_HOUND_DATA_DIR);
  if (!root) {
    if (platform === "win32") {
      root = p.join(text(env.APPDATA) || p.join(homeDir(), "AppData", "Roaming"), "JobHound");
    } else if (platform === "darwin") {
      root = p.join(homeDir(), "Library", "Application Support", "JobHound");
    } else {
      // The XDG spec says a relative XDG_DATA_HOME is invalid and must be ignored.
      const xdg = text(env.XDG_DATA_HOME);
      root = p.join(xdg && p.isAbsolute(xdg) ? xdg : p.join(homeDir(), ".local", "share"), "job-hound");
    }
  }
  // A relative folder is anchored to the current directory once, here, so the
  // server keeps using the same place even if something later changes cwd.
  root = p.resolve(root);

  return {
    root,
    db: p.join(root, "job-hound.db"),
    documents: p.join(root, "documents"),
    tasks: p.join(root, "tasks"),
    browserProfile: p.join(root, "browser-profile"),
    tmp: p.join(root, "tmp")
  };
}

/**
 * Off Windows: throw when the data folder exists and another account owns it.
 * That account could read everything in it, the key file included, and could
 * have put a key of its own choosing there. A folder that is not there yet
 * will be made as this account's. On Windows the owner is not checked here
 * (the user's own AppData already keeps other accounts out).
 */
export function checkOwner(root, { platform = process.platform, uid = process.geteuid?.() } = {}) {
  if (platform === "win32" || !Number.isInteger(uid)) return;
  let st;
  try { st = fs.statSync(root); }
  catch { return; }
  if (st.uid !== uid) throw new Error(`Job Hound's data folder ${root} belongs to another account. Use a folder of your own.`);
}

// Whether `child` is `parent` or inside it, by the rules of the platform asked
// about (on Windows the names are compared whatever their case).
function isInside(parent, child, platform) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const rel = p.relative(parent, child);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel));
}

/**
 * Create the folders (not the database file — db.mjs does that). Safe to
 * repeat. The data folder holds the database and the key file: anyone who can
 * read it can use this Job Hound as its owner. So on macOS and Linux it is
 * made private to its owner (0700), one another account owns is refused, and
 * one others may read or enter is made private again (on many Linux systems
 * new folders under ~/.local/share can be read by everyone). On Windows Job
 * Hound sets no permissions: the user's own folder already is private, and a
 * data folder outside it gets a warning line.
 * @param {object} paths  resolvePaths() result
 * @param {{platform?: string, log?: (line: string) => void, env?: object, uid?: number}} [sys]  for tests
 */
export function ensurePaths(paths, { platform = process.platform, log = () => {}, env = process.env, uid = process.geteuid?.() } = {}) {
  const strict = platform !== "win32";
  const say = line => { try { log(line); } catch { /* a broken logger must not stop the start */ } };
  checkOwner(paths.root, { platform, uid });
  fs.mkdirSync(path.dirname(paths.root), { recursive: true });
  // The mode only applies when the folder is new; an existing one is checked below.
  fs.mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  if (strict) {
    checkOwner(paths.root, { platform, uid });
    if (fs.statSync(paths.root).mode & 0o077) {
      try {
        fs.chmodSync(paths.root, 0o700);
        say(`The data folder ${paths.root} could be read by other accounts on this computer, so Job Hound made it private.`);
      } catch (e) {
        // Logged, and Job Hound starts: the folder is the user's own, and
        // refusing to start would not make it any more private.
        say(`The data folder ${paths.root} can be read by other accounts on this computer, and Job Hound could not make it private (${e?.code || e?.message || e}).`);
      }
    }
  } else {
    const home = text(env?.USERPROFILE);
    if (home && !isInside(home, paths.root, platform)) {
      say(`The data folder ${paths.root} is outside your user folder. Job Hound can't check who else may read a folder there; ` +
        "if other accounts can, they can read your data and use your Job Hound. Keep the data folder inside your user folder.");
    }
  }
  for (const key of ["documents", "tasks", "browserProfile", "tmp"]) {
    fs.mkdirSync(paths[key], { recursive: true });
  }
  return paths;
}
