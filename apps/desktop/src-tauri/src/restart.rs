//! When a server the shell started stops by itself: start it again at most
//! 3 times in 5 minutes, waiting 1 s, 5 s, then 15 s. After that, the
//! problem page. "Try again" there starts the count afresh.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub const WINDOW: Duration = Duration::from_secs(5 * 60);
pub const DELAYS: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(5), Duration::from_secs(15)];

#[derive(Debug, Default)]
pub struct Restarts {
    /// When each restart in the last WINDOW was decided.
    recent: VecDeque<Instant>,
}

impl Restarts {
    pub fn new() -> Self {
        Self::default()
    }

    /// The server stopped at `now`: how long to wait before starting it
    /// again, or None when it has had its three tries.
    pub fn next(&mut self, now: Instant) -> Option<Duration> {
        while self.recent.front().is_some_and(|t| now.saturating_duration_since(*t) >= WINDOW) {
            self.recent.pop_front();
        }
        let delay = *DELAYS.get(self.recent.len())?;
        self.recent.push_back(now);
        Some(delay)
    }

    pub fn reset(&mut self) {
        self.recent.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: fn(u64) -> Duration = Duration::from_secs;

    #[test]
    fn three_tries_with_growing_waits_then_none() {
        let t0 = Instant::now();
        let mut r = Restarts::new();
        assert_eq!(r.next(t0), Some(S(1)));
        assert_eq!(r.next(t0 + S(10)), Some(S(5)));
        assert_eq!(r.next(t0 + S(30)), Some(S(15)));
        assert_eq!(r.next(t0 + S(60)), None);
        assert_eq!(r.next(t0 + S(120)), None, "still within five minutes of the first");
    }

    #[test]
    fn tries_older_than_five_minutes_no_longer_count() {
        let t0 = Instant::now();
        let mut r = Restarts::new();
        r.next(t0);
        r.next(t0 + S(60));
        r.next(t0 + S(120));
        assert_eq!(r.next(t0 + S(200)), None);
        // The first try leaves the window at t0+300: one try is free again,
        // and it waits as the third one does (two still count).
        assert_eq!(r.next(t0 + S(300)), Some(S(15)));
        assert_eq!(r.next(t0 + S(301)), None);
        // Long after: a fresh start.
        assert_eq!(r.next(t0 + S(3600)), Some(S(1)));
    }

    #[test]
    fn a_stop_now_and_then_is_always_restarted_quickly() {
        let t0 = Instant::now();
        let mut r = Restarts::new();
        for i in 0..10 {
            assert_eq!(r.next(t0 + S(400 * i)), Some(S(1)), "stop {i}");
        }
    }

    #[test]
    fn reset_starts_the_count_afresh() {
        let t0 = Instant::now();
        let mut r = Restarts::new();
        r.next(t0);
        r.next(t0);
        r.next(t0);
        assert_eq!(r.next(t0), None);
        r.reset();
        assert_eq!(r.next(t0), Some(S(1)));
    }
}
