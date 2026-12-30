<img src=".github/images/icon.png" width="72" alt="">

# Job Hound

Job Hound helps you look for a job. It finds openings that fit you, scores
each one from 1 to 10 on the things that matter to you, shows where every
score came from, and helps you apply.

It runs on your own computer, not on a website. Your job list, your profile
and your resume stay in a folder on your computer. The searching, scoring and
writing are done by an AI program you already have, on the plan you already
pay for.

**[Download Job Hound for Windows](https://github.com/dispencer17/jobhound/releases/latest)** (free and open source)

![A list of seven roles, each with its city, pay, status and a match score](.github/images/list.png)

## Start in five steps

1. Have one of the AI programs in [What you need](#what-you-need), signed in
   to your own plan.
2. [Download the installer](https://github.com/dispencer17/jobhound/releases/latest): the file whose name ends in
   `_x64-setup.exe`.
3. Run it. Windows will warn you: click **More info**, then **Run anyway**
   ([why](#install-it)).
4. Answer the short walk-through: the work you want, where, and what matters
   to you.
5. Add a role from its link, or let the weekly search find some.

Stuck? See [If something goes wrong](#if-something-goes-wrong).

## What it does

- **Finds roles.** Once a week, while Job Hound is running, it looks for
  openings that match the job titles you gave it: on the open web, and on
  the job boards of any employers you pick. New finds appear in your list,
  already scored.
- **Scores them on what matters to you.** Every role gets a score from 1 to
  10 (higher is always better) on each factor you have switched on: pay, how
  well the role fits you, raises, growth, work-life balance, turnover, pace,
  and, for the city, living costs, schools and the nearest major airport. You
  can switch most factors off (pay and role fit always count), add your own
  (for example, a place you want to live near), and decide how much each one
  counts. Researched scores come with the public sources they were based on.
- **Adds a role from its link.** Paste the link to a posting and Job Hound
  reads it and scores it.
- **Tailors your resume** for a role. A Word file (.docx) works best: the
  copy keeps your layout.
- **Fills in applications.** It opens the application in Google Chrome (or
  Microsoft Edge, if you choose it) on your computer and fills it in. It
  stops before sending and waits for you to approve, unless you switch that
  review off.

- **Shows your way in.** Keep track of the people you know and whose turn it
  is to write. On each role, see who could introduce you, or have your AI
  program look for people worth writing to.
- **Finds companies that may hire soon.** It looks for news of growth, such as
  a new site or a big contract, often before a job is posted, and quotes the
  article it found.
- **Puts it on a map.** See where your roles are, or type any job title to see
  where in the U.S. that career is and what it pays there.

- **Shows what it uses.** See the cost and tokens of its AI work, how full
  your plans are, and roughly how much of a limit each task took.

Location research and the map cover the U.S. for now.

### A closer look

The people and companies in these pictures are made up.

**One role:** its scores, your way in, the pay and the city.
![A role opened up, with scores for career, location and company, and a contact who replied yesterday](.github/images/role.png)

**The map:** your roles as dots, and companies that may hire soon as diamonds.
![A map of the United States with roles in six cities](.github/images/map.png)

**Hiring soon:** each find quotes its source.
![Three companies in the news for growth, each with a quote and a link](.github/images/hiring-soon.png)

**People:** who you know, and whose turn it is.
![A list of three contacts with when each last wrote](.github/images/people.png)

## What you need

- A Windows computer. Job Hound is tested on Windows 11. There is no Mac or
  Linux version yet.
- One of these AI programs, installed and signed in to your own plan:

  | Program | Plan it uses | How to get it |
  | --- | --- | --- |
  | Claude Code (2.1.248 or newer) | your Claude Pro or Max plan | in PowerShell: `irm https://claude.ai/install.ps1 \| iex`, then `claude auth login` |
  | OpenAI Codex | your ChatGPT Plus, Pro or Team plan | the Codex desktop app, or `npm install -g @openai/codex` |
  | Gemini CLI | your Google account | `npm install -g @google/gemini-cli`, then run `gemini` once to sign in |
  | Google Antigravity | your Google Antigravity plan | in PowerShell: `irm https://antigravity.google/cli/install.ps1 \| iex`, then run `agy` once to sign in |

  Job Hound starts that program on your computer and talks to it. It is
  meant to run on your plan, not on pay-by-the-token API billing: if an API
  key is set in your environment (`ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or
  `GOOGLE_API_KEY`), Job Hound hides it from the program it starts.

## Install it

1. Open [the latest release](https://github.com/dispencer17/jobhound/releases/latest) and download the file whose
   name ends in `_x64-setup.exe`. Your browser may say the file is not
   commonly downloaded; choose to keep it.
2. Run it. Windows will most likely show a blue box that says **"Windows
   protected your PC"**. Click **More info**, check that the app is the Job
   Hound installer, then click **Run anyway**.
3. The installer puts Job Hound in your own user folder (no administrator
   password needed) and adds it to the Start menu and the desktop.

**Why Windows warns you.** Windows trusts a program at once only when it
carries a code-signing certificate, a paid identity check from a certificate
company. Job Hound does not have one yet, so Windows cannot tell who made it
and warns about it, as it does for any new program without one. This is a
warning, not a finding: Windows has not found anything wrong with the file.
Only download Job Hound from [this project's releases page](https://github.com/dispencer17/jobhound/releases/latest).

Updates are different: each update is signed with this project's own update
key, and Job Hound refuses any update that is not (see "Updates" below).

**If there is no "Run anyway".** Some Windows 11 computers have Smart App
Control switched on, which blocks programs without a certificate and offers no
way past it for one program. Job Hound can't be installed there for now. We
don't suggest switching that protection off for it. A work or school computer
may block it too.

## First launch

Job Hound opens in its own window. The first time, a short walk-through
(about five minutes, eight steps) asks:

1. **Welcome.** You can load a setup file from another computer here. If
   Job Hound already runs on another computer of yours, you can also choose
   "I already use Job Hound on another computer" and use that one (see "On
   your phone or another computer" below).
2. **The work you want:** the job titles you are after, the pay that would
   make a move worth it (optional; used to score pay, and sent to your AI
   program only if you let the apply step answer salary questions with it),
   and hard noes.
3. **Where you live and work:** where you live now, where you would work,
   whether remote roles count, and whether you would move.
4. **What matters to you:** which factors count, your own factors, and how
   to weigh them.
5. **Employers:** starter packs of employers whose job boards every search
   checks. All are off until you pick them.
6. **Connect an AI:** shows which of the programs above it found and whether
   each is ready.
7. **Your resume:** add a resume or CV, now or later.
8. **You're set.** Finish switches the weekly search on.

Each step is saved when you leave it, and "Finish later" keeps your place.
You can change all of it later in **Agent → Setup**, and run the
walk-through again from there.

Closing the window does not stop Job Hound: it keeps running in the system
tray (by the clock) so the weekly search can run. Click the tray icon to open
it again, or use **Quit Job Hound** in the tray icon's menu. The same menu
has **Open in browser**, which opens Job Hound in your default browser,
**Start when I sign in**, and **Connect to another computer…**.

## On your phone or another computer

The Job Hound on one computer can also be used from your phone and from your
other computers. They all show the same list. On the computer Job Hound runs
on, open **Agent → Phones and other computers**, switch it on and choose
how other devices reach this computer:

- **Tailscale (recommended).** Tailscale is a free app that connects your own
  devices privately. Install it on this computer and on the other device, and
  sign in to both with the same account. The connection is private and
  encrypted.
- **This Wi-Fi network.** Not encrypted: anyone else on the same Wi-Fi could
  read what passes between the other device and Job Hound, your resume
  included. Use it only on a network you trust, such as your home Wi-Fi.

Windows may ask once whether to allow Job Hound on the network. Allow it.
Then press **Pair a device**. It shows an address and a 6-digit code.

**On a phone,** scan the QR code, or open the address in the phone's browser,
and enter the code.

**On another computer,** install Job Hound there too. In the first step of
its walk-through choose "I already use Job Hound on another computer", or
choose **Connect to another computer…** in its tray icon's menu. Type the
address (it looks like `100.64.0.10:8787`) and the code. Job Hound on that
computer then shows the list of the first one. If it had a list of its own,
that list stays on that computer, and the two are not mixed. **Use this
computer on its own…**, in the same menu, goes back to it.

The computer Job Hound runs on has to be on, awake and running Job Hound;
**Start when I sign in** in its tray icon's menu starts it for you. Setup can
only be changed there.

## Updates

Job Hound checks for a new version two minutes after it starts and then every
four hours, while **Update automatically** is ticked in the tray icon's menu (it is
ticked unless you untick it). **Check for updates**, in the same menu and at the
foot of the app's page, checks at once. **What's new**, beside it, lists what
changed in each version. A new version is downloaded in the background, its signature is
checked against this project's update key, and a card in the app then says it
is ready. Press **Restart now**, or **Later**: then **Restart to update to**
(and the new version's number) waits at the foot of the page and in the tray
icon's menu.

**With more than one computer,** each one is updated on its own: the main
computer, which Job Hound runs on, and any computer connected to it. A
connected computer shows both versions at the foot of the page, and says so
when the main computer is behind. Update that one there: open Job Hound on it
and choose **Check for updates**.

**What is sent:** to check, Job Hound downloads one small public file,
`latest.json`, from this project's newest release on GitHub; to update, it
downloads the installer from the same place. These are plain downloads: they
carry nothing about you, your data or your job search. GitHub sees what it
sees of any download, such as your computer's internet address, and that the
request came from Tauri's updater. GitHub counts how many times each release
file is downloaded and shows the people who run this project that count, not
who downloaded it.

## If something goes wrong

- **No AI program is found, or it isn't ready.** Open **Agent** in Job Hound:
  it shows each program and what it still needs. After you install or sign in
  to one, look there again.
- **The weekly search didn't run.** It runs only while Job Hound is running
  and the computer is awake. Tick **Start when I sign in** in the tray icon's
  menu. The search also waits until you have finished the walk-through.
- **The window is gone.** Job Hound is still in the tray, by the clock. Click
  its icon; Windows may keep it behind the small arrow.
- **A page says this browser isn't let in.** Open Job Hound with **Open in
  browser** in the tray icon's menu instead of typing the address.
- **Something else.** [Open an issue](https://github.com/dispencer17/jobhound/issues/new/choose).
  Everyone can read issues, so leave out anything private. The logs are in the
  folder named below; look through one before you share any of it.
- **A security problem.** Report it privately: see [SECURITY.md](.github/SECURITY.md).

## Where your data lives

| What | Where (Windows) |
| --- | --- |
| Your roles, profile, setup, resumes and task logs | `%APPDATA%\JobHound` |
| The program | `%LOCALAPPDATA%\Job Hound` |
| The window's own settings | `%APPDATA%\com.jobhound.desktop` |
| Logs (`desktop.log`, `server.log`) | `%LOCALAPPDATA%\com.jobhound.desktop\logs` |

Uninstalling Job Hound (Windows Settings → Apps) leaves `%APPDATA%\JobHound`
alone, so your data is still there if you install it again. Quit Job Hound
before you copy that folder as a backup.

**What leaves your computer.** What your AI program reads (postings, your
profile, your resume when it scores or tailors) goes to that AI's company,
under your own account with them. Job Hound reads the public job boards of the
employers you pick (Greenhouse, Lever, Ashby, SmartRecruiters, Workday,
JazzHR), the page of each role you track (to see if it is still open), the
pages and boards its web search finds, and any link you paste. To them it
calls itself `JobHound/<version>` and sends nothing about you. It also
checks GitHub for updates, and downloads a public list of AI prices from
GitHub, at most once a day, to work out costs on the Usage page. To show how
full your plans are, it asks the AI programs you use, which ask their own
companies. There is no Job Hound
account to sign in to, and Job Hound sends nothing else to the people who
make it.

**On a shared computer:** Job Hound opens only in a browser or window that
Job Hound itself opened for you: the Job Hound window, your default browser
opened with **Open in browser** in the tray icon's menu, or `npm run open`.
The desktop app opens Job Hound only in your default browser. Another
account on the same computer that goes to Job Hound's address gets a page
saying it isn't let in, and while Job Hound is running it cannot read your
roles, profile or resumes or start anything. A browser stays let in for 30
days; then open it again the same way. Use the address Job Hound opens,
`http://127.0.0.1:<port>`, not `localhost`, and don't open it while Job
Hound is stopped: another account's program could be answering there. To
make every browser be let in again from the start, quit Job Hound, delete
`local-key.json` from your data folder and start Job Hound; paired phones
then have to be paired again too, and so do paired computers. Anyone who can read `local-key.json` can
use your Job Hound, so keep copies of the data folder private. With **Phones
and other computers** switched on, open on those devices only the address
Job Hound shows you: another account on this computer that gets your phone
to open a link to a program it runs on this computer could take over your
phone's session, and the same goes for a browser on another computer
(remove the device from Job Hound if that may have happened). This does not
protect you from programs you run under your own account, from the
computer's administrators, or if you move the data folder
(`JOB_HOUND_DATA_DIR`) somewhere other accounts can read.

## For builders

Job Hound is a local Node server (`apps/server`) that serves a web app
(`apps/web`), wrapped in a small [Tauri 2](https://tauri.app) desktop shell
(`apps/desktop`) that starts the server on a Node it ships with and stays in
the tray. AI programs are driven through `packages/agent-runtime`; the browser
that fills in applications goes through `packages/browser-gate-mcp`, which
refuses to send an application before it is approved.

```
apps/server/       the local server: data (SQLite), tasks, the weekly scheduler, pairing other devices
apps/web/          the web app it serves (no build step)
apps/web-test/     the web app's tests, kept out of the served folder
apps/desktop/      the Windows desktop app (Tauri, Rust) and its build scripts
packages/agent-runtime/     one interface over Claude Code, Codex, Gemini CLI and Antigravity
packages/browser-gate-mcp/  the browser the apply step drives, behind a submit gate
```

You need [Node.js](https://nodejs.org) 22.5 or newer (24 is what is tested)
and npm.

```
npm ci            # install the packages the lock file names
npm start         # the server and web app; npm run open opens it
npm run open      # open it in your browser
npm test          # every test suite
npm run providers:check   # which AI programs are installed and signed in, without using any
```

`npm start` and the installed app use the same data folder, so run one or the
other. The server keeps its data in `%APPDATA%\JobHound` on Windows,
`~/Library/Application Support/JobHound` on macOS and
`$XDG_DATA_HOME/job-hound` (or `~/.local/share/job-hound`) on Linux;
`JOB_HOUND_DATA_DIR` moves it, and `JOB_HOUND_PORT` changes the port.

### Building the Windows installer

You also need Rust (stable, with the MSVC toolchain and the Visual Studio C++
build tools) and the WebView2 runtime, which Windows 11 has. The `node` you
build with is copied into the app, so its version must fit
`apps/server/package.json`'s `engines`, and `apps/desktop/licences/` must hold
that Node version's licence text (today: Node 24.14.0). Staging stops and
says where to get it when it is missing.

**First, updates.** `apps/desktop/update-source.json` names this repository
(`"github": "dispencer17/jobhound"`), so a build made from it checks this project's
releases for updates, and takes only installers signed with this project's
update key (`apps/desktop/update-key.pub` is its public half). A build never
needs the private half: releases are signed afterwards, by
`apps/desktop/scripts/release.mjs`. So your build works as it is, but it
would only ever update itself to this project's releases. To build an
installer of your own that never checks for updates and shows no update
controls, set `"github"` to `""` in that file. (A fork that wants updates of
its own needs its own repository name there and its own key pair, made with
`npx tauri signer generate` outside the repository, its public half in
`update-key.pub`.)

```
npm run desktop:build     # stage the server, then the program and the installer (a first build takes several minutes)
```

The installer lands in `apps/desktop/src-tauri/target/release/bundle/nsis/`.
`apps/desktop/README.md` explains the shell, the stage and how to test them.

To help with the code, read [CONTRIBUTING.md](.github/CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE).

Source: https://github.com/dispencer17/jobhound
