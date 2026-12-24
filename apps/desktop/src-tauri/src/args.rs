//! The shell's command line.
//!
//!   job-hound-desktop [--hidden] [--quit]
//!
//! `--hidden`: start in the tray with no window (how "Start when I sign in"
//! starts it). `--quit`: ask the copy that is already running to quit; with
//! none running, do nothing. Anything else is ignored: Windows and the
//! sign-in entry may pass arguments of their own, and none of them reaches
//! the server's command line.

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Args {
    pub hidden: bool,
    pub quit: bool,
}

/// The full argument list, program name first (as `std::env::args()` and the
/// single-instance plugin hand it over).
pub fn parse<I, S>(argv: I) -> Args
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut args = Args::default();
    for arg in argv.into_iter().skip(1) {
        match arg.as_ref().trim() {
            "--hidden" => args.hidden = true,
            "--quit" => args.quit = true,
            _ => {}
        }
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_given() {
        assert_eq!(parse(["job-hound-desktop.exe"]), Args::default());
        assert_eq!(parse(Vec::<String>::new()), Args::default());
    }

    #[test]
    fn hidden_and_quit() {
        assert_eq!(parse(["x", "--hidden"]), Args { hidden: true, quit: false });
        assert_eq!(parse(["x", "--quit"]), Args { hidden: false, quit: true });
        assert_eq!(parse(["x", "--quit", "--hidden"]), Args { hidden: true, quit: true });
    }

    #[test]
    fn the_program_name_is_not_an_argument() {
        // A program installed as "--quit" (absurd, but it is argv[0]) quits nothing.
        assert_eq!(parse(["--quit"]), Args::default());
    }

    #[test]
    fn unknown_arguments_are_ignored() {
        assert_eq!(parse(["x", "--port", "1", "/background", "--HIDDEN", "--quit=1"]), Args::default());
        assert_eq!(parse(["x", "--flag", "--hidden"]), Args { hidden: true, quit: false });
    }
}
