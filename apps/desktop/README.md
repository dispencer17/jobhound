# Job Hound desktop app

This folder builds the desktop app: a small [Tauri 2](https://tauri.app)
shell that starts the local server (`apps/server`) on a Node binary shipped
beside it, shows the web app (`apps/web`) in a window and stays in the tray
while the server runs scheduled searches. The window shows the server's own
page (`http://127.0.0.1:<port>/`), the same page a browser or a paired phone
gets, reached through a one-time link that lets the window in (see Run); the
page has no access to the shell.

Windows is built and checked here. macOS and Linux are not built yet.

## Layout

```
package.json        the Tauri CLI (a dev dependency) and the scripts below
scripts/stage.mjs   builds staged/: what the shell ships as its server/ resources
scripts/lib/        the parts of staging (closure, prune, licences, guard, sync, check) and of releases
                    (sign.mjs, the only code that hands the update key to tauri signer; minisign, release-parts)
scripts/build.mjs   the release build: stage, tauri build with this machine's folders remapped, then a scan;
                    also the update test builds (--update-test)
scripts/verify.mjs  drives the built program end to end
scripts/verify-update.mjs  proves the self-update end to end on two update test builds
scripts/verify-browser.mjs proves in a real Edge or Chrome that a one-time link lets a browser in, and
                    that a browser without one is locked out (no build needed)
scripts/version.mjs sets the one version in every place it lives (see Making a release)
scripts/release.mjs builds, signs and checks a release, and says how to publish it (see Making a release)
update-source.json  where updates come from: { "github": "owner/name" }, or "" for none
update-key.pub      the public half of the update key (the private half is never committed)
release-out/        made by release.mjs, one folder per release (git-ignored)
licences/           Node's licence text for each Node version that ships (node-<version>-LICENSE)
licence-approvals.json  the packages that may ship although their licence is not a permissive one
test/               node:test tests of the staging and the build script (no build needed)
src-tauri/          the Rust shell: Cargo.toml, tauri.conf.json, src/, ui/ (its own two pages), icons/,
                    nsis/ (the installer's hook: an update removes the old server folder first)
staged/             made by stage.mjs (git-ignored)
```

## The stage

`scripts/stage.mjs` builds `staged/`, one folder that runs on its own:

```
staged/
  node.exe                       the Node that ran stage.mjs (it must fit apps/server's "engines")
  apps/server/                   package.json and src/
  apps/web/                      the web app the server serves
  node_modules/@job-hound/       agent-runtime and browser-gate-mcp, as real folders
  node_modules/...               every package they need at run time, nothing else
  THIRD-PARTY-LICENSES.txt       each shipped package's name, version, licence and licence texts, and Node's
  staged.json                    what was staged: versions, sizes, flags, platform
```

- **Licences.** Node's licence text (with the licences of the libraries Node
  includes) comes from beside the Node binary when the machine has it, else
  from `licences/node-<version>-LICENSE`; the Windows Node installer has no
  LICENSE file, so the repo keeps one for each Node version that ships.
  Without it staging refuses (and says where to get it). A package whose
  licence is not a permissive one ships only when `licence-approvals.json`
  lists that name, version and licence; otherwise staging refuses before it
  touches `staged/`. Today it lists the Claude agent SDK ("SEE LICENSE IN
  README.md", all rights reserved) as `ship`, decided 2026-12-17: the SDK's
  JavaScript ships with Anthropic's notice in `THIRD-PARTY-LICENSES.txt`,
  and the Claude program does not ship (each person runs their own installed
  Claude Code). A new SDK version needs a new entry. `--with-claude` adds
  the Claude program's own package, which is not listed, so it refuses; the
  decision above is to keep it that way.

- **Which packages.** The dependencies and optional dependencies of
  `apps/server`, `packages/agent-runtime` and `packages/browser-gate-mcp`,
  followed package by package and resolved the way Node resolves them (a
  nested copy before a hoisted one). Optional packages made for another
  platform are left out; dev dependencies and peer dependencies are not
  followed (staged.json lists the peers left out).
- **The Claude program is left out.** The Claude agent SDK's per-platform
  package (`@anthropic-ai/claude-agent-sdk-win32-x64` here, a single
  `claude.exe` of about 363 MB) does not ship; Job Hound uses the user's own
  installed `claude`. `--with-claude` puts it in.
- **Pruned.** Type declarations, source maps, TypeScript sources, a
  package's own top-level documents (README, CHANGELOG), tool settings, and
  folders of tests, docs and examples that nothing in the package loads.
  Every licence and notice file stays.
- **Checked.** Before it finishes, staging looks through the whole folder:
  nothing at the top or in `apps/` but what a stage holds (so no other
  folder of the repository, whatever its name), no folder named secrets or
  .git anywhere, no test folder of ours, no `.env` or `*.local.json` file,
  and no file that contains this repo's folder or the user's name (both read
  from the machine as it runs). Any of these fails the stage.
- **Repeatable.** Staging again only copies what changed and removes what is
  stale; two runs give the same tree.

```
node scripts/stage.mjs                  # staged/, without the Claude program
node scripts/stage.mjs --with-claude    # with it
node scripts/stage.mjs --check          # stage, then prove it runs on its own
node scripts/stage.mjs --out <folder>   # stage into an empty folder outside the repo
```

`--check` copies the stage to a temporary folder and starts the server from
there with the working folder elsewhere, the repo out of reach, a temporary
data folder and a free port. It passes only if `/api/health` answers, the
server keeps its data in that folder (it says where only to a caller that
sends the header made from that folder's `local-key.json` and `run.json`, as
the check does), `/` serves the app, every file the
service worker precaches is served, the Claude agent SDK loads from the copy
(with its program left out or not), and both MCP helpers (the browser gate and
the one that talks to the user) answer an MCP `initialize`. Everything it
started is stopped and the copy removed.

## Build

You need Rust (stable; on Windows the MSVC toolchain and the Visual Studio C++
build tools) and the WebView2 runtime, which Windows 11 has. The `node` on
PATH must fit `apps/server/package.json` "engines" (Node 24 is what is tested):
its binary is the one copied into the app.

From the repo root, once: `npm install`. Then, from `apps/desktop`:

```
npm run stage          # staged/ only
npm run stage:check    # staged/, then the --check run
npm run build:exe      # stage, then the release program: src-tauri/target/release/job-hound-desktop.exe
npm run build          # stage, then the program and the per-user NSIS installer in src-tauri/target/release/bundle/nsis/
```

Both run `scripts/build.mjs`. Rust keeps the source path of every crate
function that can panic, and crates come from the Cargo folder in the user's
home, so a plain `tauri build` writes the user's name into the program a
couple of hundred times. `build.mjs` passes `--remap-path-prefix` for the
Cargo folder, rustup's folder and the repo (in `CARGO_ENCODED_RUSTFLAGS`,
keeping any flags of your own), then looks in the program and the installer
for this repo's folder and the user's name and fails if it finds either. (The
installer's contents are compressed, so that look only counts for the
program; `verify.mjs --installer` runs the installed one.)

`build:exe` copies the stage to `src-tauri/target/release/server/`, so the
program runs from the build folder as it is. To build with the Claude program
inside, stage first with `node scripts/stage.mjs --with-claude`, then run
`npx tauri build` with the same `CARGO_ENCODED_RUSTFLAGS` (the build scripts
stage without it).

With `update-source.json` naming a repository, the build also gets the update
address and the public key (see [Updates](#updates)). A build never signs
anything and never has the private key: every `TAURI_SIGNING_` variable is
taken out of the environment of `stage.mjs` and `tauri build` (so no crate's
build script or npm tool can read it), and `createUpdaterArtifacts` is
false. `release.mjs` signs the installer afterwards, in a process of its
own. With `"github": ""` the program never checks for updates.

From the repo root: `npm run desktop:build`, `npm run desktop:verify`.

## Run

```
src-tauri/target/release/job-hound-desktop.exe              # or the installed "Job Hound"
src-tauri/target/release/job-hound-desktop.exe --hidden     # tray only, no window (how sign-in start runs it)
src-tauri/target/release/job-hound-desktop.exe --quit       # ask the running copy to quit
```

Moving a data folder from a build older than the setup work (one with a
profile but no `setup` row): bring the setup in before this build first
starts on it, with `npm run import:supabase -w @job-hound/server -- --setup
<your setup file> --from-folder <a folder>` (or a sign-in import), or with ↑
Import in ⚙ Agent → Setup straight after it starts. Until a setup is stored the
scheduler starts no weekly search and the status says why; Run now still runs,
on the defaults (3-bedroom housing, no employer packs, none of your own
places), says so in its log, and leaves the location figures on tracked roles
as they are.

It prefers port 8787. If this user's own Job Hound server already runs (for
example one started with `npm start` on the same data folder), the app
attaches to it, on whatever port it uses, and leaves it running when it
quits. "Own" means the server proves it uses the app's data folder: a running
server keeps `run.json` in its data folder (its port, its process id and a
secret new on every start), and answers `GET /api/health?proof=<nonce>` with
an HMAC of the nonce keyed by that secret. The app works the data folder out
by the server's own rule (`JOB_HOUND_DATA_DIR`, else `%APPDATA%\JobHound`),
reads `run.json` there, sends a fresh random nonce and checks the answer, and
only from the port `run.json` names. A port on 127.0.0.1 is shared by every
Windows account on the computer, so a Job Hound that answers on 8787 but
cannot prove this (another account's, or a development server with another
data folder) is treated like any other program there, after one more ask half
a second later (the app's own server writes `run.json` just after it starts
listening).

That decides what the desktop app attaches to. The server, for its part,
lets a browser on this computer in only when it carries the pass Job Hound
gave it through a one-time link, `http://127.0.0.1:<port>/open/<ticket>` (an
HttpOnly cookie and a token the page keeps), and a program only when it sends
the header made from the data folder's key (`local-key.json`) and the running
server's `run.json`; another Windows account's browser gets the locked page,
and its requests to `/api` are refused.
The app sends its window through a fresh link each time it sends it to the
server (the first load, after the server restarts or moves to another port,
and Try again on the locked page). It sends the header only to the server it
started, and only to ask whether a task is running before it quits or
restarts to update; the proof it asks for first carries nothing.

If another program answers there, it picks another port once (the first free
one of 8788-8799, then 18787-18799, all below the range Windows hands out and
reserves blocks of), starts its server there, and once that server runs
remembers the port and says so. Something that takes connections but does
not answer, or answers 503, is taken for a busy Job Hound only when
`run.json` says the app's own server is on that port and its process is
alive: the app asks again for up to 30 s and then shows the problem page
rather than moving. Otherwise it is a taken port. When `run.json` names a
port other than the preferred one and the listener there stays silent for
those 30 s, the preferred port decides instead (the file may be stale, its
process id given to another program). A port that nothing answers on but that
cannot be used is tried a few more times first.

One server per data folder: before it opens anything, a server takes a hold
on its data folder, `run.lock`, and keeps it while it runs (on Windows the
file is open with no sharing, so no other program can open it, and the
system lets go of it however the server ends). A server that cannot get the
hold, or finds that the port `run.json` names proves itself, does not start:
it waits up to 10 s for the other server to answer, prints one line (naming
that server's port once it has answered) and exits with code 20. When the
server the app started exits with 20, the app attaches to the running one
instead (after it proves itself), and saves no port. A clean stop removes
`run.json` and `run.lock`; a `run.json` left by a server that was killed is
replaced at the next start. To copy the data folder as a backup, quit Job
Hound first: `run.lock` cannot be read while a server runs, and the database
may be part way through a write.

- Closing the window keeps Job Hound running in the tray (the first time, a
  notification says so). The tray icon, or starting the program again, opens
  the window.
- **Open in browser** (the tray menu, under Open Job Hound) opens Job Hound in
  the default browser through a fresh one-time link; before the server runs
  it opens the window instead. The default browser is the only one the app
  lets in.
- Quit (the tray's Quit Job Hound, or `--quit`) asks first if a task is
  running, or, when the server did not say, whether to quit anyway. `--quit`
  with no copy running does nothing.
- If the server stops by itself it is started again (after 1 s, 5 s, 15 s).
  If it cannot start, or stops 3 times within 5 minutes, a problem page shows
  what went wrong and the last lines of `server.log`, with Try again, Open the
  log folder and Quit.

- Links to other sites open in the default browser, and so does a new
  window the page opens on its own server (through a one-time link);
  downloads go to Downloads, at most 3 in 5 s and 10 a minute; the rest are
  refused and the log says how many.
- "Start when I sign in" (the tray menu) writes the user's own
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` entry, never the
  machine-wide one, and turns it back on in Task Manager's Startup apps list
  when ticked.

The server is started without `NODE_OPTIONS`, `NODE_PATH` and
`JOB_HOUND_WEB_ROOT` from the user's environment, and it writes no task
progress to `server.log` (each task keeps its own); `desktop.log` names no
downloaded file. For tests and development (none is needed in normal use;
see the top of `src-tauri/src/main.rs`):

| Variable | Effect |
| --- | --- |
| `JOB_HOUND_PORT` | the port to prefer |
| `JOB_HOUND_DATA_DIR` | passed on to the server: where its data lives (the app reads it too, to find `run.json`) |
| `JOB_HOUND_DESKTOP_SERVER_DIR` | run a staged folder from elsewhere instead of the bundled one |
| `JOB_HOUND_DESKTOP_CONFIG_DIR` | the shell's settings folder (and the web view's profile) |
| `JOB_HOUND_DESKTOP_LOG_DIR` | the shell's log folder |
| `JOB_HOUND_DESKTOP_DOWNLOAD_DIR` | where downloads from the page are saved |

To run a stage by hand: `<stage>/node.exe <stage>/apps/server/src/index.mjs`
(in a Windows terminal it prints a one-time link that opens it in a browser).

## Updates

Job Hound updates itself the way T3 Code does: each release of a public
GitHub repository carries the Windows installer, its signature (`.sig`) and
`latest.json`, and the installed app reads
`https://github.com/<owner>/<name>/releases/latest/download/latest.json`.

- **Where from.** `update-source.json` names the repository. With `"github":
  ""` the build gets no address and no key: the app never checks, its
  tray has no update items, and desktop.log says so once at start.
  `scripts/build.mjs` compiles the address and the key (`update-key.pub`)
  into the program (merged into `tauri.conf.json` with `tauri build
  --config`); no environment variable, argument or file beside the installed
  program can change them. The shell refuses settings that would weaken the
  check (plain http in a real build, an address that is not a GitHub
  release's `latest.json`, no key, downgrades allowed, a signature that need
  not name its version) and then never checks.
- **Signed.** After the build, `release.mjs` signs the installer with the
  update key's private half (`tauri signer sign --app-version`, in a process
  of its own), and the signature names the version it was made for
  (`requireSignedVersion`). The app downloads the installer only from the
  release `latest.json` came from (`https://github.com/<owner>/<name>/
  releases/download/v<version>/...`, the version `latest.json` announces) and
  only up to 200 MB, and takes it only when its signature checks out against
  the key built into it, it was signed for the version `latest.json`
  announces, that version is newer than the running one, and the file is a
  Windows program. There is no Windows code-signing certificate (decided):
  SmartScreen may warn on a first install from the browser; an update the
  app downloads itself carries no mark of the web.
- **When.** Two minutes after start, then once a day while it runs, and
  whenever the tray's **Check for updates** is picked. A timed check that
  fails writes one line in desktop.log and shows nothing; Check for updates
  always ends with a notice ("You have the newest version of Job Hound
  (0.1.0).", "Couldn't check for updates: …").
- **Update automatically**, a tick in the tray menu (`"updates"` in
  desktop.json, on unless it says `false`): off stops the timed checks and
  the background downloads; Check for updates still works.
- **Ready.** A newer version is downloaded in the background into the
  app's own local folder, `%LOCALAPPDATA%\com.jobhound.desktop\updates` (not
  the shared temporary folder, where another program could swap the file
  before it runs), then one notice and one question:
  "Job Hound <version> is ready. Restart to update now?" (**Restart now** /
  **Later**), asked once per version in a run. After a start in the tray only
  (`--hidden`, as at sign-in) the question waits until the window is first
  shown, so it never takes the focus at sign-in. **Later** keeps **Restart to
  update to <version>** in the tray menu. If the downloaded file is gone by
  then, the update is no longer ready and the next check downloads it
  again.
- **Restart to update.** If a task is running in the server this app
  started, the quit question comes first, and **Keep running** cancels the
  update for now. Then the app stops its server and ends anything the server
  left running (its Job Object), so no `node.exe` or server file is in use,
  writes `"updateStarted"` in desktop.json, and hands over to `cmd.exe` (from
  the system folder, working in it, every program named by its full path),
  which waits for the app to end, runs the installer in passive mode (a
  progress bar, no questions; `/P /UPDATE /R`) and waits for it. Before it
  copies anything, the installer (`src-tauri/nsis/installer-hooks.nsh`)
  makes sure no Job Hound runs from its folder and removes the old `server`
  folder, so no file only the old version shipped is left behind (an update
  does not run the uninstaller). The installer starts the new version (with
  its window if one was open, else in the tray only), which logs "updated
  from <old> to <new>". If the
  installer fails or is cancelled, `cmd.exe` starts the old version again,
  and it logs "the update from <old> to <new> did not install …". A server
  the app attached to but did not start is left alone. A copy that runs from
  a build folder rather than where its installer put it never updates itself
  (it compares its folder with its uninstall entry's).
- **What is sent where.** Only to GitHub: on each check one HTTPS request
  for `latest.json` and, when there is a newer version, one for its installer
  (served from GitHub's download host). The request carries nothing about the
  user, their data or this computer beyond what any download carries (the
  address; the user agent, the updater plugin's `tauri-plugin-updater/
  <version>` for `latest.json` and `job-hound-updater` for the installer; and
  the computer's internet address, which GitHub sees); the address has no
  placeholders, so not even the running version is sent.

### Update test builds

`scripts/build.mjs --update-test --version <x.y.z> --update-port <port>
[--key-dir <folder>] [--out <folder>]` builds another product, "Job Hound
Update Test" (`com.jobhound.desktop.updatetest`), so it never installs over,
or shares a folder or a sign-in entry with, a real Job Hound. It checks
`http://127.0.0.1:<port>/latest.json` (plain http is allowed for that build
only, and the installer only from that address's own host and port), its
installer is signed after the build, as a release's is, with a throwaway key
made by `tauri signer` in `--key-dir` (or in a temporary folder removed
afterwards; no signing variable of the environment reaches the build or the
signer, so the real key is never used), and its server reports the version
given and ships a file only that version has
(`update-test-only-in-<version>.txt`). It builds in `src-tauri/target/update-test` (its
own Cargo target folder: the real program and installer in
`src-tauri/target/release` are never replaced; the first test build compiles
every crate there, about 4 minutes, later ones only the shell, 2 to 3
minutes; the folder takes about 2 GB), and
`--out` copies the installer, its `.sig` and `update-test.json` there.

A test build is marked: its product name is in the program (a real build's
scan refuses a program that holds it), its installer's name starts with it,
`update-test.json` says `"updateTest": true`, and its signature checks out
only against the throwaway key. It refuses to start a server unless it has
its own data, settings and log folders (`JOB_HOUND_DATA_DIR`,
`JOB_HOUND_DESKTOP_CONFIG_DIR`, `JOB_HOUND_DESKTOP_LOG_DIR`) and a
`JOB_HOUND_PORT` other than 8787, and it checks five seconds after start
instead of two minutes. Release tooling must refuse anything with these marks.

`scripts/verify-update.mjs` (`npm run verify:update`) builds two of them
(0.9.1 and 0.9.2), installs the older silently into a temporary folder,
serves `latest.json` and the installers from `127.0.0.1`, and checks, each
run with its own folders and port: an offer of the running version (nothing
downloaded), a tampered installer and one signed for another version (both
refused, the old version keeps running), Update automatically off (no timed
check; Check for updates from the tray menu finds, downloads and asks;
Later keeps the old version and the tray item; the question is not asked
twice; the tick switches back on), a start in the tray only (the question
waits for the window), a running task (the quit question; Keep running
cancels), an installer that fails (the old version starts again and says
so), and Restart now (the server is gone before the installer runs, the new
version starts by itself, its server reports the new version, the old
version's own file is gone from the server folder, the roles added before
are still there). Then it uninstalls the test program and
checks that nothing of it is left. `--old <folder> --new <folder>
[--key-dir <folder>]` reuses two builds. About 7 minutes with the builds
(5 of them building), 2 without.

### macOS and Linux

Not built yet. The shell's update decisions (`src/update.rs`: the download
only from the release `latest.json` came from, the size limit, the folder it
waits in) are the same there; `src/updater.rs` uses the plugin's own install
on those platforms (it replaces the app bundle or the AppImage, then the app
restarts) instead of the Windows hand-over to `cmd.exe`, and the NSIS hook
has no part there (a whole bundle is replaced, so no old file is left).
Still needed: the update files (`.app.tar.gz` on macOS, the AppImage on
Linux). Tauri makes them only with `createUpdaterArtifacts`, which also signs
them inside `tauri build` and so would put the key in the build; keep the
build keyless by packing the bundle after the build (a `tar.gz` of the
`.app`) and signing it with `lib/sign.mjs` in the publish job, as the
Windows installer is. Also needed: their entries in `latest.json`
(`darwin-aarch64`, `darwin-x86_64`, `linux-x86_64`), code signing and
notarisation on macOS, which Gatekeeper expects of a downloaded app, a check
of "installed here" for those platforms if a build folder copy should not
update itself there either, and a check like `verify-update.mjs` on each.
For releases: `release.mjs` builds and checks the Windows installer only (it
refuses on other systems); each platform would add its bundle, `.sig` and
`latest.json` entry to the same release, built without the key on its own
runner (a matrix in the workflow's build job) and signed and merged into one
`latest.json` in the publish job.

## Making a release

A release is a version tag `v<x.y.z>` on the public repository and, on its
GitHub release, the installer, its signature, `latest.json` and
`SHA256SUMS.txt`. Installed copies read `latest.json` of the newest release
(`https://github.com/<owner>/<name>/releases/latest/download/latest.json`),
so a release is live for everyone as soon as it is published. Two scripts
make it:

```
node scripts/version.mjs               # the version in each place it lives; exit code 1 if they disagree
node scripts/version.mjs <x.y.z>       # set it in all of them (it must be higher than now; --force if not)
node scripts/release.mjs               # build, sign, write release-out/v<version>/, check it, print the gh command
node scripts/release.mjs --publish     # ...and run that command
node scripts/release.mjs --build-only  # the first half: build and check, no key needed
node scripts/release.mjs --from-build [--publish]
                                       # the second half: sign the build in release-out/v<version>/, check, publish
node scripts/release.mjs --trial --update-key <throwaway public key>
                                       # all of it from the working tree as it is, with a throwaway key; never published
```

(`npm run set-version -- <x.y.z>` and `npm run release -- <options>` here
do the same.)

### Once, before the first release

1. **The public repository** exists and `update-source.json` names it
   (`"github": "owner/name"`). Until then `release.mjs` refuses: a build
   without it never looks for updates.
2. **The update key.** `update-key.pub` is its public half. Before the
   first release, while no copy is installed and replacing it costs nothing,
   make the pair the releases will be signed with: with a password, outside
   any repository (`npx tauri signer generate -w <a folder
   outside any repository>\updater.key`, which asks for the password), put
   its public half (`updater.key.pub`) in `update-key.pub` and commit that,
   and from then on give `release.mjs` the key's file and password in
   `TAURI_SIGNING_PRIVATE_KEY_PATH` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
   Keep the key file and its password apart, each in two places that are
   neither this computer nor a git repository (for example a password
   manager and an encrypted USB drive). Whoever has both, and can also put
   files on the public repository's releases, can make every installed Job
   Hound install their program.
3. **Give it to the release workflow**, in the public repository: Settings,
   Environments, New environment named `release`. Under Deployment branches
   and tags choose Selected branches and tags and add a tag rule `v*`, so
   only a version tag's run reaches it (a required reviewer there makes each
   release wait for your click). Then, in that environment, add two secrets:
   `TAURI_SIGNING_PRIVATE_KEY`, the whole text of the key file, and
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, its password (left out only for a
   key without one). Use environment secrets, not repository secrets: the
   workflow's build job, which runs every package's code, runs outside that
   environment and never sees them. GitHub never shows them again, does not
   give them to forks or pull requests, and hides them in logs.

### Each release

1. **Choose the version**: `x.y.z`, higher than the last release's
   (installed copies take only a newer version). `node scripts/version.mjs
   0.2.0` sets it in all nine places: `tauri.conf.json` (what updates
   compare), `Cargo.toml` and this crate's entry in `Cargo.lock`,
   `apps/server/package.json` (what the server's health answer, and so the
   page, shows), this package's `package.json`, both of their entries in the
   root `package-lock.json`, and the web app's own copy (`PRODUCT_VERSION` in
   `apps/web/js/version.js` and the header in `apps/web/index.html`). It
   changes nothing else in those files. If the web app itself changed, bump
   its build as well (`apps/web/js/version.js` says how).
2. **Test and commit**: `npm test` at the root, then commit.
3. **Try it** (optional): `node scripts/release.mjs --trial --update-key
   <throwaway public key>` makes the whole release from the working tree as
   it is, uncommitted changes and all, signed with a throwaway key (never
   the real one; see below), into `release-out/v<version>-trial/` (with
   `TRIAL.txt`), and checks it. Its installer and latest file have names no
   release uses (`Job-Hound-TRIAL_<version>_x64-setup.exe`,
   `trial-latest.json`), and it prints no command that would publish it. It
   builds in `src-tauri/target/release-trial` (its own Cargo folder, about
   1.6 GB; the first trial compiles every crate, about 3.5 minutes, later
   ones under a minute), so `src-tauri/target/release` never holds a trial's
   program.
4. **Publish**, one of two ways:
   - **By the workflow** (the usual way). Commit and push the version
     change. Then: `git tag v0.2.0` and `git push origin v0.2.0`.
     `.github/workflows/release.yml` runs two jobs, one release at a time.
     The build job, with no secret and read-only access, installs the
     packages (`npm ci --ignore-scripts`), runs every test and runs
     `release.mjs --build-only --tag v0.2.0`, which refuses unless the tag is
     the version in the code, the repository is the one `update-source.json`
     names and the tree is clean, then hands the unsigned build to the
     publish job for a day. The publish job, in the `release` environment,
     runs `release.mjs --from-build --publish --tag v0.2.0`: it refuses a
     build of another version, commit or repository, signs the installer,
     checks everything, and publishes only if GitHub has no release as new.
     The release gets the default notes (how to install, what each file is);
     write what changed on the release's page afterwards, or with `gh release
     edit v0.2.0 --repo <owner/name> --notes-file <file>`.
   - **By hand**, from a clean tree: `node scripts/release.mjs [--notes
     <file>]` (or `--build-only`, then `--from-build`). It gives the signer
     the key in `TAURI_SIGNING_PRIVATE_KEY_PATH` (its file) or
     `TAURI_SIGNING_PRIVATE_KEY` (its text, or a path to it), with
     `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; with neither key variable set it
     refuses and names both (there is no default place it looks, since the
     key is kept outside any repository). Fill in
     `release-out/v<version>/notes.md` if you did not give `--notes`. Push
     the tag to the public repository (on the commit of this version), then
     run the two lines it printed (`cd
     ...` and `gh release create ...`), or run it again with `--from-build
     --publish`. gh must be signed in (`gh auth login`) to an account that
     may write to the public repository.
5. **Check** that
   `https://github.com/<owner>/<name>/releases/latest/download/latest.json`
   names the new version, and that an installed copy finds it with **Check
   for updates**.

What `release.mjs` refuses, before it builds anything (exit code 2, every
reason at once): no repository in `update-source.json`; the version not the
same in every place, or `--tag` not `v<that version>`; in GitHub Actions, a
repository other than the one named; uncommitted changes (`git status`; a
trial allows them); `tauri.conf.json` named as an update test build, or a
build folder of the update tests; no signing key (`--build-only` needs
none); with `--from-build`, no build in the release's folder, or one of
another version, commit or repository, or a trial's; with `--publish`, no
`gh` on PATH; `--publish` with `--trial` or `--build-only`. A trial also
refuses without `--update-key`, without a key variable, when the key file it
is given is the real one (the `.pub` file beside it holds `update-key.pub`'s
key), and when `--update-key` is `update-key.pub`'s key; and if its signature checks
out against `update-key.pub` anyway (the real key given as text), its folder
is removed. With `--publish`, it first asks GitHub for the repository's
newest release and stops (exit code 1, nothing uploaded) unless this
version is newer: installed copies read the newest release's `latest.json`,
so an older version published last would hold every copy back.

What it writes, in `release-out/v<version>/`:

| File | What it is |
| --- | --- |
| `Job-Hound_<version>_x64-setup.exe` | the installer (tauri names it `Job Hound_...`; GitHub would turn the space into a dot, and `latest.json`'s address would miss it) |
| `Job-Hound_<version>_x64-setup.exe.sig` | its signature, made by `tauri signer sign --app-version` after the build: minisign, the version in its trusted comment |
| `latest.json` | `version`, `notes` (a link to the release's page), `pub_date`, and `platforms["windows-x86_64"]` with the signature and the installer's address on this release |
| `SHA256SUMS.txt` | the SHA-256 of the three files above |
| `notes.md` | the release's notes on GitHub (not uploaded): `--notes`, or install notes with a place to say what changed |
| `release.json` | what was built and checked, and from which commit (not uploaded) |
| `build/` | the program and `build.json` (what was built, of which version, commit and repository), for the checks and `--from-build` (not uploaded) |
| `TRIAL.txt` | a trial only, in `release-out/v<version>-trial/`, where the installer is `Job-Hound-TRIAL_...` and the latest file `trial-latest.json` |

What it checks in that folder, as the installed app will take it (exit code
1 and nothing published if one fails): the signature checks out against
`update-key.pub` (the same minisign check the app makes) and names this
version; `latest.json` has the shape the updater reads, announces this
version, and its address is this tag's download of the installer in the
folder, with the `.sig` file's signature; the sums match; the program and
the installer hold neither this repo's folder nor the user's name nor an
update test build's mark (`build.mjs`'s scan); the version in both programs'
Windows version resource is this one; and the program carries this
repository's `latest.json` address and the public key.

**The key reaches the signer alone.** The build gets no signing variable
(`build.mjs` takes every `TAURI_SIGNING_` one out). `lib/sign.mjs` runs
`tauri signer sign` in a process of its own, with the key's text in
`TAURI_SIGNING_PRIVATE_KEY` or its file in `TAURI_SIGNING_PRIVATE_KEY_PATH`
(a path given in `TAURI_SIGNING_PRIVATE_KEY` is passed on as a path, which
the signer needs), the password in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
(empty when it is not set), and no GitHub token. `release.mjs` never reads,
prints or copies the key, every line it shows (its own, the build's, the
signer's and gh's) has those variables' values (and any GitHub token's)
replaced by their names, and gh gets no signing variable.

**A trial before the public repository exists**, with a throwaway key so
the real one is not needed:

```
npx tauri signer generate --ci -w <a temporary folder>\trial.key        # --ci: no password, which a throwaway key does not need
$env:TAURI_SIGNING_PRIVATE_KEY_PATH = "<a temporary folder>\trial.key"  # PowerShell; in bash, VAR=... before the command
node scripts/release.mjs --trial --github someone/job-hound-trial --update-key <a temporary folder>\trial.key.pub
```

`--github` and `--update-key` (trial only) stand in for `update-source.json`
and `update-key.pub`: the program built carries them and the signature is
checked against that key, so no installed Job Hound would take a trial's
installer. Delete the temporary folder afterwards.

### If the key is lost

No one can recover it, and nothing else signs an update installed copies
will take. Make a new key pair with a password, outside any repository
(`npx tauri signer generate -w <a folder outside any repository>\updater.key`,
which asks for the password and replaces nothing without `--force`), put
the new public half (`updater.key.pub`) in `update-key.pub`, update the
`release` environment's two secrets, and release a new version. Copies
installed before cannot update themselves to it or to any later one: each
person has to download and run the new installer once, by hand (it installs
over the old copy, and the data in `%APPDATA%\JobHound` stays). Say so in
that release's notes.

If the key may have leaked, the same steps apply, and remove the old key
from the `release` environment's secrets at once. (A smoother move, one last
release signed with the old key that carries the new public key, is
possible with Tauri, but `release.mjs` checks the signature against
`update-key.pub` and so does not make that release yet.)

## Where things live (Windows)

The app's identifier (`src-tauri/tauri.conf.json`, today `com.jobhound.desktop`)
names the shell's folders.

| What | Where |
| --- | --- |
| Job Hound's data (the same as `npm start`) and its key, `local-key.json`; `run.json` and `run.lock` while a server runs on it | `%APPDATA%\JobHound` |
| The shell's settings: `desktop.json` (a fallback port, whether the close notice was shown, `"updates": false` when Update automatically is off, `"updateStarted"` from a restart to update until the next start reads it) and `window-state.json` (the window's size and place) | `%APPDATA%\com.jobhound.desktop` |
| A downloaded update, until the restart (only the newest; removed by the next check) | `%LOCALAPPDATA%\com.jobhound.desktop\updates` |
| Logs: `desktop.log` (the shell) and `server.log` (the server's output), each rolled to `.1` at 5 MB (emptied instead, with a line saying so, when another program holds it open) | `%LOCALAPPDATA%\com.jobhound.desktop\logs` |
| The web view's profile (the app's local copy, its service worker) | `%LOCALAPPDATA%\com.jobhound.desktop\EBWebView` |
| The installed program (per-user install) | `%LOCALAPPDATA%\Job Hound` |

Uninstalling does not remove `%APPDATA%\JobHound`.

## Verify and test

```
npm run verify         # scripts/verify.mjs: starts the built program with a temporary data folder and a
                       # test port, drives the real window and prints a line per check (--help for options).
                       # First run: the walk-through shows at Welcome, Next and Finish later are stored by
                       # the server, Finish setup opens it again (never Finish, which switches the search on)
node scripts/verify.mjs --installer "src-tauri/target/release/bundle/nsis/Job Hound_0.1.0_x64-setup.exe"
                       # the install cycle: installs silently into a temporary folder, checks the
                       # installed program the same way, uninstalls, and checks nothing is left
npm test               # the staging tests (closure, prune rules, licences and approvals, guard), the
                       # build script's remap and scan, the shell's plugin wiring, the server's side of
                       # test/fixtures/server-identity.json (data folder, proof, exit code 20, the key's
                       # cookies, page tokens, headers and tickets), the scripts' program header, then one
                       # slow test that stages for real and runs --check; JOB_HOUND_SKIP_SLOW=1 skips it
npm run test:rust      # the shell's unit tests (cargo test), the shell's side of server-identity.json included
npm run verify:update  # scripts/verify-update.mjs: the self-update end to end on two update test builds
                       # (see Update test builds); about 7 minutes
npm run verify:browser # scripts/verify-browser.mjs: the server from source on a temporary data folder and
                       # a free port, and a headless Edge (else Chrome) in three fresh temporary profiles: a
                       # link handed over and a link another page sends it to each let the browser in (the
                       # cookie, the page token, every /api request 200, a reload stays in); a browser with
                       # no link gets the locked page. "not checked" when neither browser starts
```

`verify.mjs` drives the window, which the app lets in through a one-time
link, and sends its own requests with the header made from each run's data
folder. Its "locked out" check asks with neither: `/` as a page load gets the
locked page (401), `/api/jobs` gets 401 with `locked: true`, the app's files
still load, and the same `/api/jobs` with the header gets 200. Its stand-in
servers say health API 2 and send `/open` on to `/`.

`npm test` includes the release tooling's tests (`version.test.mjs`,
`minisign.test.mjs`, `sign.test.mjs`, `release.test.mjs`,
`release-workflow.test.mjs`, `installer-hooks.test.mjs`): the version's
places on a temporary copy of them, `release.mjs` on a made-up repository
with a pretend build and a pretend signer (a throwaway key held in memory),
its phases, refusals and checks, `--publish` with a fake `gh` (the newest
release asked first), `lib/sign.mjs` and the signature check against
throwaway keys made by `tauri signer`, and the release workflow and the
installer's hook read as text. A real build runs only in a trial (Making a
release).

A second Windows account cannot be driven from here, so `verify.mjs` stands
one in: a real Job Hound server with a data folder of its own on the app's
preferred port. The app must not attach to it.

From the repo root, `npm run test:desktop` runs the staging tests.

## Not done yet

- **Releases.** None has been made yet, so an update check finds nothing: one
  line in desktop.log, or a "Couldn't check for updates" notice when it was
  asked for. The release workflow has not run yet (it can only run in the
  public repository), and nothing has been signed with the real key.
  `release.mjs` cannot yet make a key-rotation release (signed with the old
  key, carrying the new one).
- **Code signing.** The program and installer are unsigned, so Windows
  SmartScreen warns on first run.
- **macOS and Linux builds**, and a build workflow in CI. Stage on each
  platform with that platform's Node; on macOS ship Node as an external binary
  so the bundler signs it.
- **Downloading the Claude program on first use.** Today it is either the
  user's own `claude` or built in with `--with-claude`.
- Bumping the web app's version stamps.
