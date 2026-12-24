//! "Start when I sign in": started with `--hidden` (tray only) when the user
//! signs in to Windows.
//!
//! On Windows this is one value in the user's own Run key,
//! HKCU\Software\Microsoft\Windows\CurrentVersion\Run, named after the
//! product, "Job Hound" (the name the uninstaller removes; an update test
//! build's is its own, so it never touches Job Hound's). Never HKLM: tauri-plugin-autostart
//! (auto-launch's default "dynamic" mode) writes HKLM\...\Run when the app
//! runs as administrator, which starts one user's per-user install for every
//! account, which the per-user uninstaller does not remove, and which
//! unticking from a normal run cannot remove either. So the plugin is used
//! only on macOS and Linux, and this module writes the HKCU value itself.
//!
//! Task Manager's Startup tab can switch the entry off without removing it
//! (Explorer\StartupApproved\Run); that counts as off, and ticking it again
//! switches it back on.

#[cfg(windows)]
pub use imp::*;

#[cfg(windows)]
mod imp {
    use std::io;
    use std::path::Path;

    use windows_registry::{Key, Type, CURRENT_USER};

    pub const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    pub const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    /// The uninstaller deletes HKCU\...\Run "${PRODUCTNAME}": the same name.
    /// The product's name is used; this only when it is missing.
    pub const NAME: &str = "Job Hound";
    /// What Task Manager writes for an entry that is switched on.
    const APPROVED_ON: [u8; 12] = [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const ERROR_FILE_NOT_FOUND: i32 = 0x8007_0002_u32 as i32;

    /// Where the entry lives. `for_this_user()` in the app; tests use a
    /// scratch key of their own.
    pub struct SignIn {
        pub root: &'static Key,
        pub run: String,
        pub approved: String,
        pub name: String,
    }

    /// The command line Windows runs at sign-in.
    pub fn command_line(exe: &Path) -> String {
        format!("\"{}\" --hidden", exe.display())
    }

    impl SignIn {
        /// `product`: the build's product name (package_info().name).
        pub fn for_this_user(product: &str) -> SignIn {
            let name = if product.trim().is_empty() { NAME } else { product };
            SignIn { root: CURRENT_USER, run: RUN.into(), approved: APPROVED.into(), name: name.into() }
        }

        pub fn is_enabled(&self) -> io::Result<bool> {
            match self.root.open(&self.run).and_then(|k| k.get_string(&self.name)) {
                Ok(_) => {}
                Err(e) if e.code().0 == ERROR_FILE_NOT_FOUND => return Ok(false),
                Err(e) => return Err(e.into()),
            }
            // Switched off in Task Manager: the value's last eight bytes are
            // the time it was switched off; all zeros means on.
            match self.root.open(&self.approved).and_then(|k| k.get_value(&self.name)) {
                Ok(v) => Ok(v.len() < 8 || v.iter().rev().take(8).all(|b| *b == 0)),
                Err(e) if e.code().0 == ERROR_FILE_NOT_FOUND => Ok(true),
                Err(e) => Err(e.into()),
            }
        }

        pub fn enable(&self, exe: &Path) -> io::Result<()> {
            self.root.create(&self.run)?.set_string(&self.name, command_line(exe))?;
            // Switched off in Task Manager earlier: switch it back on (where
            // Task Manager keeps such values; as auto-launch does).
            match self.root.options().write().open(&self.approved) {
                Ok(k) => Ok(k.set_bytes(&self.name, Type::Bytes, &APPROVED_ON)?),
                Err(e) if e.code().0 == ERROR_FILE_NOT_FOUND => Ok(()),
                Err(e) => Err(e.into()),
            }
        }

        pub fn disable(&self) -> io::Result<()> {
            match self.root.options().write().open(&self.run).and_then(|k| k.remove_value(&self.name)) {
                Ok(()) => Ok(()),
                Err(e) if e.code().0 == ERROR_FILE_NOT_FOUND => Ok(()),
                Err(e) => Err(e.into()),
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// A scratch place under HKCU\Software, never the real Run key; the
        /// test removes it.
        struct Scratch(String);
        impl Scratch {
            fn new(name: &str) -> (Scratch, SignIn) {
                let base = format!(r"Software\JobHoundDesktopTest-{name}-{}", std::process::id());
                let _ = CURRENT_USER.remove_tree(&base);
                let s = SignIn { root: CURRENT_USER, run: format!(r"{base}\Run"), approved: format!(r"{base}\Approved"), name: NAME.into() };
                (Scratch(base), s)
            }
        }
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = CURRENT_USER.remove_tree(&self.0);
            }
        }

        #[test]
        fn the_real_entry_is_the_users_own_run_key() {
            let s = SignIn::for_this_user("Job Hound");
            assert_eq!(s.root.as_raw(), CURRENT_USER.as_raw());
            assert_eq!(s.run, r"Software\Microsoft\Windows\CurrentVersion\Run");
            assert_eq!(s.name, "Job Hound");
        }

        #[test]
        fn the_entry_is_named_after_the_product_so_an_update_test_build_never_touches_job_hounds() {
            // The uninstaller removes the value named after its own product.
            assert_eq!(SignIn::for_this_user("Another Product").name, "Another Product");
            assert_eq!(SignIn::for_this_user("").name, NAME);
        }

        #[test]
        fn on_and_off() {
            let (_scratch, s) = Scratch::new("onoff");
            let exe = Path::new(r"C:\Users\someone\AppData\Local\Job Hound\job-hound-desktop.exe");
            assert!(!s.is_enabled().unwrap());
            s.disable().unwrap(); // nothing to remove: fine
            s.enable(exe).unwrap();
            assert!(s.is_enabled().unwrap());
            assert_eq!(
                CURRENT_USER.open(&s.run).unwrap().get_string(NAME).unwrap(),
                r#""C:\Users\someone\AppData\Local\Job Hound\job-hound-desktop.exe" --hidden"#
            );
            s.disable().unwrap();
            assert!(!s.is_enabled().unwrap());
            assert!(CURRENT_USER.open(&s.run).unwrap().get_string(NAME).is_err());
        }

        #[test]
        fn switched_off_in_task_manager_is_off_and_ticking_switches_it_back_on() {
            let (_scratch, s) = Scratch::new("approved");
            let exe = Path::new(r"C:\x\job-hound-desktop.exe");
            s.enable(exe).unwrap();
            // What Task Manager writes when the entry is switched off: 3, then a time.
            let off = [3u8, 0, 0, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x01];
            CURRENT_USER.create(&s.approved).unwrap().set_bytes(NAME, Type::Bytes, &off).unwrap();
            assert!(!s.is_enabled().unwrap());
            s.enable(exe).unwrap();
            assert!(s.is_enabled().unwrap());
        }
    }
}
