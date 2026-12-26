// Job Hound desktop shell.
//
// Starts the local server (Node, from the app's own files) or attaches to a
// Job Hound server already running, shows its page in a window, and stays in
// the tray while the server runs scheduled searches. It knows nothing about
// jobs, tasks, providers or models: it talks to the server only over HTTP on
// 127.0.0.1 (GET /api/health), and reads two files of the server's in the
// data folder. run.json: to attach only to a server that proves it uses this
// app's data folder (port.rs, runfile.rs, datadir.rs), and to make the
// one-time links (/open/<ticket>) its window goes through, and the tray's
// Open in browser opens, since the server lets in only a window or browser
// Job Hound opened itself (windows.rs). local-key.json: for the header it
// sends only to the server it started, when it asks how many tasks run
// before it quits or restarts to update (localkey.rs). Neither file's
// secret, nor a link or header made with it, is ever logged.
//
// Or it opens the Job Hound of another computer of the user's, over their
// Tailscale or home network, when desktop.json has a "connect" (settings.rs,
// switch.rs): the window then shows that computer's page, and no server is
// started, attached to or looked for on this one (remote.rs). All it sends
// there itself is a plain GET /api/health (connect.rs).
//
// Command line: job-hound-desktop [--hidden] [--quit]   (see args.rs)
//
// Environment (none is needed in normal use; the rest is for tests and
// development, so a test never touches the real settings, logs or data):
//
//   JOB_HOUND_PORT                 the port to prefer instead of the remembered one or 8787
//   JOB_HOUND_DATA_DIR             passed through to the server untouched: where its data lives.
//                                  The shell reads it too, by the server's own rule (datadir.rs),
//                                  to find run.json and local-key.json
//   JOB_HOUND_DESKTOP_SERVER_DIR   run the staged server folder from here instead of the
//                                  app's own resources (<resources>/server)
//   JOB_HOUND_DESKTOP_CONFIG_DIR   the shell's settings folder (desktop.json, window-state.json)
//                                  instead of %APPDATA%\com.jobhound.desktop; when set, the web
//                                  view's profile also moves, to <this folder>\webview
//   JOB_HOUND_DESKTOP_LOG_DIR      the shell's log folder (desktop.log, server.log) instead of
//                                  %LOCALAPPDATA%\com.jobhound.desktop\logs
//   JOB_HOUND_DESKTOP_DOWNLOAD_DIR where the page's downloads are saved instead of Downloads
//   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
//                                  read by the Windows web view itself and left alone here, e.g.
//                                  --remote-debugging-port=<n> for driving the window in tests
//
// The server is started with the user's environment plus JOB_HOUND_PORT (the
// chosen port) and JOB_HOUND_EXIT_WITH_PARENT=1 (see server.rs).
//
// Updates (update.rs, updater.rs): where they come from and the key they are
// checked with are compiled in by scripts/build.mjs; no variable above
// changes them. A downloaded update waits in <local data>\updates
// (%LOCALAPPDATA%\com.jobhound.desktop\updates), or in <config>\updates when
// JOB_HOUND_DESKTOP_CONFIG_DIR is set.
// An update test build (build.mjs --update-test) refuses to start a server
// unless JOB_HOUND_DATA_DIR, JOB_HOUND_DESKTOP_CONFIG_DIR,
// JOB_HOUND_DESKTOP_LOG_DIR and a JOB_HOUND_PORT other than 8787 are set.
//
// Modules: main.rs wires things together. Logic that can be tested without a
// window is in args, settings, health, port, runfile, localkey, datadir,
// restart, logfile, nav, ask, autostart, server, job, connect, tailscale,
// remote, switch and update, each with unit tests (`cargo test`).
//
// A plugin may put a script into every page, the app's own included, and the
// app's page may call no plugin (capabilities/). So no plugin whose script
// replaces something the page uses: the opener's link script is turned off,
// and the quit question uses rfd, not tauri-plugin-dialog (ask.rs). The
// notification plugin's script replaces window.Notification, which the app
// does not use.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod args;
mod ask;
mod autostart;
mod commands;
mod connect;
mod datadir;
mod health;
#[cfg(windows)]
mod job;
mod localkey;
mod logfile;
mod nav;
mod port;
mod remote;
mod restart;
mod runfile;
mod server;
mod settings;
mod shell;
mod supervisor;
mod switch;
mod tailscale;
mod tray;
mod update;
mod updater;
mod windows;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64};
use std::sync::{mpsc, Arc, Mutex};

use tauri::{Manager, RunEvent};

use crate::logfile::{RollingLog, MAX_BYTES};
use crate::shell::{env_dir, Dirs, Phase, Shell};

fn main() {
    let args = args::parse(std::env::args());

    // The window-state file lives with desktop.json. The plugin joins this
    // name onto the standard config folder; an absolute path replaces it.
    let window_state_file = match env_dir("JOB_HOUND_DESKTOP_CONFIG_DIR") {
        Some(dir) => dir.join("window-state.json").to_string_lossy().into_owned(),
        None => "window-state.json".to_string(),
    };

    // The build's config, compiled in: it holds the update address and key,
    // when scripts/build.mjs put them in (update.rs).
    let context = tauri::generate_context!();
    let update_plan = updater::plan_of(context.config());

    let builder = tauri::Builder::default()
        // First, so a second copy hands over its arguments and ends before
        // anything else of it starts.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if args::parse(&argv).quit {
                supervisor::request_quit(app, "--quit from a second copy");
            } else {
                windows::show_requested(app);
            }
        }));
    // "Start when I sign in": on Windows the shell writes the user's own Run
    // entry itself (autostart.rs), never HKLM.
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_autostart::Builder::new().args(["--hidden"]).build());
    // Only with an address and a key: without its config the plugin would
    // not start. Used from Rust only (updater.rs); no page may call it.
    let builder = match &update_plan {
        update::Plan::On { .. } => builder.plugin(tauri_plugin_updater::Builder::new().build()),
        update::Plan::Off(_) => builder,
    };
    let app = builder
        .plugin(tauri_plugin_notification::init())
        // Without its click script: that script, put into every page, sends
        // target=_blank links to the opener command, which the app's page may
        // not call, so the click did nothing. The web view's own new-window
        // request reaches windows.rs, which opens the default browser.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_filename(window_state_file)
                .with_state_flags(windows::state_flags())
                .with_filter(|label| label == windows::MAIN)
                // Restored by windows.rs before the window is shown.
                .skip_initial_state(windows::MAIN)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::retry,
            commands::open_log_folder,
            commands::quit,
            commands::connect,
            commands::cancel_connect,
            commands::change_address,
            commands::use_this_computer,
            commands::main_computer
        ])
        .setup(move |app| {
            if args.quit {
                // Only reached when no other copy is running: nothing to quit.
                app.handle().cleanup_before_exit();
                std::process::exit(0);
            }
            let dirs = Dirs::resolve(app.handle())?;
            let desktop_log = RollingLog::new(dirs.logs.join("desktop.log"), MAX_BYTES);
            // The version from the build's config (what updates compare), not
            // Cargo's.
            desktop_log.line(&format!(
                "{} {} starting, pid {}{}",
                app.package_info().name,
                app.package_info().version,
                std::process::id(),
                if args.hidden { ", hidden (tray only)" } else { "" }
            ));
            let settings_path = dirs.config.join(settings::FILE_NAME);
            let settings = settings::Settings::load(&settings_path);
            if settings.hold() == Some(&settings::Hold::Damaged) {
                desktop_log.line("desktop.json is damaged, but it still names a main computer: no server is started here, and the file stays as it is until the user chooses");
            }
            let (tx, rx) = mpsc::channel();
            app.manage(Shell {
                server_log: Arc::new(RollingLog::new(dirs.logs.join("server.log"), MAX_BYTES)),
                dirs,
                desktop_log,
                tail: Arc::default(),
                settings_path,
                settings: Mutex::new(settings),
                server: Mutex::new(None),
                phase: Mutex::new(Phase::Starting),
                want_window: AtomicBool::new(!args.hidden),
                quitting: AtomicBool::new(false),
                asking_to_quit: AtomicBool::new(false),
                to_supervisor: Mutex::new(tx),
                ui: Mutex::new(()),
                shell_windows: AtomicU32::new(0),
                remote_main: Mutex::new(None),
                remote_windows: AtomicU32::new(0),
                looks: AtomicU64::new(0),
                shell_pages: Mutex::new(HashMap::new()),
                switching: AtomicBool::new(false),
                press: Mutex::new(None),
                another_runs: AtomicBool::new(false),
                main_server: Mutex::new(None),
                browser_limit: Mutex::new(nav::Limit::new()),
                download_limit: Mutex::new(nav::Limit::new()),
                ticket_limit: Mutex::new(nav::Limit::new()),
                let_in_at: Mutex::new(None),
            });
            // Before the tray, which shows update items only when updates run.
            updater::setup(app.handle(), update_plan, args.hidden);
            if let Err(e) = tray::build(app) {
                app.state::<Shell>().log(&format!("the tray icon could not be made: {e}"));
            }
            supervisor::spawn(app.handle().clone(), rx);
            Ok(())
        })
        .build(context)
        .expect("error while building the Job Hound shell");

    app.run(|app, event| match event {
        // The last window closed: Job Hound stays in the tray. Only a quit
        // (app.exit, with a code) ends it.
        RunEvent::ExitRequested { code: None, api, .. } => {
            if !app.try_state::<Shell>().is_some_and(|s| s.quitting()) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => supervisor::on_exit(app),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => windows::show_requested(app),
        _ => {}
    });
}
