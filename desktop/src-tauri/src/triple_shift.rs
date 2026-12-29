//! Pressing Shift three times quickly, from any app: hides the call.
//!
//! macOS's global shortcuts can't be a modifier key on its own, and watching
//! the keyboard needs the Accessibility permission, which macOS forgets on
//! every update of an ad-hoc signed app. So while you're in a room this asks
//! macOS, many times a second, which modifiers are down and how many keys and
//! clicks there have been. It never learns which keys were pressed.
//!
//! Only clean taps count: Shift by itself, down briefly, with nothing typed
//! or clicked in between. Capital letters and Shift-clicks never add up.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const TAPS: u8 = 3;
/// Held longer than this, it's not a tap.
const HOLD: Duration = Duration::from_millis(350);
/// Longest pause between taps.
const GAP: Duration = Duration::from_millis(400);
const IDLE_POLL: Duration = Duration::from_millis(25);
/// Between taps, look more often.
const BUSY_POLL: Duration = Duration::from_millis(12);

/// The keyboard and mouse at one moment.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Sample {
    pub shift: bool,
    /// ⌘, ⌥, ⌃ or fn is down.
    pub other_modifier: bool,
    /// Key presses and mouse clicks so far, ever.
    pub others: u32,
}

#[derive(Default)]
pub struct Detector {
    taps: u8,
    down: Option<Instant>,
    last_up: Option<Instant>,
    others: Option<u32>,
    /// Something else happened while Shift was down: not a tap.
    spoiled: bool,
}

impl Detector {
    /// True when the third tap is let go.
    pub fn step(&mut self, s: Sample, now: Instant) -> bool {
        let typed = self.others.replace(s.others).is_some_and(|n| n != s.others);
        if typed || s.other_modifier {
            self.taps = 0;
            self.spoiled = self.down.is_some() || s.shift;
        }
        match (self.down, s.shift) {
            (None, true) => {
                if self.last_up.is_some_and(|t| now.duration_since(t) > GAP) {
                    self.taps = 0;
                }
                self.down = Some(now);
            }
            (Some(since), false) => {
                self.down = None;
                self.last_up = Some(now);
                let clean = !std::mem::take(&mut self.spoiled) && now.duration_since(since) <= HOLD;
                self.taps = if clean { self.taps + 1 } else { 0 };
                if self.taps == TAPS {
                    self.taps = 0;
                    return true;
                }
            }
            _ => {}
        }
        false
    }

    fn busy(&self) -> bool {
        self.down.is_some() || self.taps > 0 && self.last_up.is_some_and(|t| t.elapsed() <= GAP)
    }
}

/// Watches until dropped.
pub struct Watch {
    stop: Arc<AtomicBool>,
}

impl Watch {
    pub fn start(pressed: impl Fn() + Send + 'static) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        std::thread::spawn(move || {
            let mut detector = Detector::default();
            while !stopped.load(Ordering::Relaxed) {
                if detector.step(sample(), Instant::now()) {
                    pressed();
                }
                std::thread::sleep(if detector.busy() { BUSY_POLL } else { IDLE_POLL });
            }
        });
        Self { stop }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

#[cfg(target_os = "macos")]
fn sample() -> Sample {
    // CGEventSource.h and CGEventTypes.h.
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceFlagsState(state: i32) -> u64;
        fn CGEventSourceCounterForEventType(state: i32, event: u32) -> u32;
    }
    const SESSION: i32 = 0;
    const SHIFT: u64 = 0x0002_0000;
    const CONTROL: u64 = 0x0004_0000;
    const OPTION: u64 = 0x0008_0000;
    const COMMAND: u64 = 0x0010_0000;
    const FN: u64 = 0x0080_0000;
    /// Left, right and other mouse button down, key down.
    const PRESSES: [u32; 4] = [1, 3, 25, 10];
    // SAFETY: both only read the session's input state.
    unsafe {
        let flags = CGEventSourceFlagsState(SESSION);
        Sample {
            shift: flags & SHIFT != 0,
            other_modifier: flags & (CONTROL | OPTION | COMMAND | FN) != 0,
            others: PRESSES
                .iter()
                .fold(0, |n, e| n.wrapping_add(CGEventSourceCounterForEventType(SESSION, *e))),
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn sample() -> Sample {
    Sample::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Plays (milliseconds, sample) steps; how many times it fired.
    fn play(steps: &[(u64, Sample)]) -> usize {
        let start = Instant::now();
        let mut d = Detector::default();
        d.step(Sample::default(), start);
        steps.iter().filter(|(ms, s)| d.step(*s, start + Duration::from_millis(*ms))).count()
    }

    fn at(shift: bool, others: u32) -> Sample {
        Sample { shift, others, ..Sample::default() }
    }

    /// Clean taps: `down` ms held, `gap` ms apart.
    fn taps(n: u64, down: u64, gap: u64) -> Vec<(u64, Sample)> {
        (0..n)
            .flat_map(|i| {
                let t = 100 + i * (down + gap);
                [(t, at(true, 0)), (t + down, at(false, 0))]
            })
            .collect()
    }

    #[test]
    fn three_quick_taps_fire_once() {
        assert_eq!(play(&taps(2, 80, 120)), 0);
        assert_eq!(play(&taps(3, 80, 120)), 1);
        assert_eq!(play(&taps(5, 80, 120)), 1);
        assert_eq!(play(&taps(6, 80, 120)), 2);
    }

    #[test]
    fn slow_taps_and_long_holds_dont() {
        assert_eq!(play(&taps(3, 80, 600)), 0);
        assert_eq!(play(&taps(3, 500, 100)), 0);
    }

    #[test]
    fn typing_capitals_doesnt() {
        // Shift down, a letter, Shift up, three times: "ABC".
        let steps: Vec<_> = (0..3u64)
            .flat_map(|i| {
                let (t, n) = (100 + i * 200, i as u32);
                [(t, at(true, n)), (t + 40, at(true, n + 1)), (t + 80, at(false, n + 1))]
            })
            .collect();
        assert_eq!(play(&steps), 0);
    }

    #[test]
    fn a_key_or_click_between_taps_starts_over() {
        let mut steps = taps(3, 80, 120);
        for (ms, s) in &mut steps {
            if *ms > 400 {
                s.others = 1; // typed between the second and third tap
            }
        }
        assert_eq!(play(&steps), 0);
    }

    #[test]
    fn a_key_seen_in_the_same_look_as_the_press_spoils_it() {
        let mut steps = taps(2, 80, 120);
        steps.extend([(500, at(true, 1)), (580, at(false, 1))]);
        assert_eq!(play(&steps), 0);
    }

    #[test]
    fn other_modifiers_dont_count() {
        let mut steps = taps(3, 80, 120);
        steps[2].1.other_modifier = true;
        assert_eq!(play(&steps), 0);
    }

    #[test]
    fn it_works_again_after_typing() {
        let mut steps = vec![(10, at(true, 0)), (40, at(true, 1)), (60, at(false, 1))];
        steps.extend(taps(3, 80, 120).into_iter().map(|(ms, s)| (ms + 100, Sample { others: 1, ..s })));
        assert_eq!(play(&steps), 1);
    }

    #[test]
    fn this_mac_answers() {
        println!("{:?}", sample());
    }
}
