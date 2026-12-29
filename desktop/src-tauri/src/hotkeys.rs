//! The call's system-wide shortcuts (mic, camera, hide). They work from any app,
//! including the movie in fullscreen, but only while you're in a room, so
//! they don't take ⌥⌘M / ⌥⌘V away from other apps the rest of the time.

use crate::triple_shift;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub const DEFAULT_MIC: &str = "Alt+Command+M";
pub const DEFAULT_CAM: &str = "Alt+Command+V";
/// Shift pressed three times (see triple_shift.rs).
pub const TRIPLE_SHIFT: &str = "TripleShift";

/// What hides and shows the call.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Hide {
    Off,
    TripleShift,
    Keys(Shortcut),
}

pub struct Hotkeys {
    inner: Mutex<State>,
}

struct State {
    mic: Shortcut,
    cam: Shortcut,
    hide: Hide,
    active: bool,
    watch: Option<triple_shift::Watch>,
}

impl Default for Hotkeys {
    fn default() -> Self {
        Self {
            inner: Mutex::new(State {
                mic: DEFAULT_MIC.parse().expect("default mic shortcut"),
                cam: DEFAULT_CAM.parse().expect("default camera shortcut"),
                hide: Hide::TripleShift,
                active: false,
                watch: None,
            }),
        }
    }
}

/// "Alt+Command+M" → a shortcut, or a message saying what's wrong.
pub fn parse(s: &str) -> Result<Shortcut, String> {
    let shortcut: Shortcut = s.parse().map_err(|_| format!("“{s}” isn't a shortcut WatchSync can use"))?;
    if shortcut.mods.is_empty() {
        return Err("Shortcuts need ⌘, ⌥, ⌃ or ⇧, so they don't fire while you type.".into());
    }
    Ok(shortcut)
}

/// "" is off, "TripleShift", or a shortcut like the others.
pub fn parse_hide(s: &str) -> Result<Hide, String> {
    match s {
        "" => Ok(Hide::Off),
        TRIPLE_SHIFT => Ok(Hide::TripleShift),
        keys => parse(keys).map(Hide::Keys),
    }
}

impl Hotkeys {
    /// Change the shortcuts (registered at once if in a room).
    pub fn set<R: Runtime>(&self, app: &AppHandle<R>, mic: &str, cam: &str, hide: &str) -> Result<(), String> {
        let (mic, cam, hide) = (parse(mic)?, parse(cam)?, parse_hide(hide)?);
        if mic == cam || hide == Hide::Keys(mic) || hide == Hide::Keys(cam) {
            return Err("Each shortcut needs different keys.".into());
        }
        let mut s = self.inner.lock().unwrap();
        let old = (s.mic, s.cam, s.hide);
        (s.mic, s.cam, s.hide) = (mic, cam, hide);
        if let Err(e) = apply(app, &mut s) {
            // Keep the ones that worked.
            (s.mic, s.cam, s.hide) = old;
            let _ = apply(app, &mut s);
            return Err(e);
        }
        Ok(())
    }

    /// In a room or not.
    pub fn set_active<R: Runtime>(&self, app: &AppHandle<R>, active: bool) {
        let mut s = self.inner.lock().unwrap();
        if s.active != active {
            s.active = active;
            if let Err(e) = apply(app, &mut s) {
                eprintln!("call shortcuts: {e}");
            }
        }
    }
}

fn apply<R: Runtime>(app: &AppHandle<R>, s: &mut State) -> Result<(), String> {
    let gs = app.global_shortcut();
    s.watch = None;
    gs.unregister_all().map_err(|e| e.to_string())?;
    if !s.active {
        return Ok(());
    }
    let mut shortcuts = vec![(s.mic, "mic"), (s.cam, "cam")];
    match s.hide {
        Hide::Off => {}
        Hide::Keys(keys) => shortcuts.push((keys, "hide")),
        Hide::TripleShift => {
            let app = app.clone();
            s.watch = Some(triple_shift::Watch::start(move || {
                let _ = app.emit_to(crate::CALL, "call-shortcut", "hide");
            }));
        }
    }
    for (shortcut, action) in shortcuts {
        gs.on_shortcut(shortcut, move |app, _, event| {
            if event.state == ShortcutState::Pressed {
                let _ = app.emit_to(crate::CALL, "call-shortcut", action);
            }
        })
        .map_err(|e| format!("{shortcut} is taken by another app ({e})"))?;
    }
    Ok(())
}

/// Main window: use these shortcuts (from Settings). Async, so it runs off
/// the main thread: registering waits on the main thread while holding the
/// lock, which would deadlock if the main thread were the one waiting.
#[tauri::command]
pub async fn set_call_shortcuts(app: AppHandle, mic: String, cam: String, hide: String) -> Result<(), String> {
    app.state::<Hotkeys>().set(&app, &mic, &cam, &hide)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcuts_need_a_modifier_and_must_parse() {
        assert!(parse(DEFAULT_MIC).is_ok() && parse(DEFAULT_CAM).is_ok());
        assert!(parse("Shift+Alt+KeyK").is_ok());
        assert!(parse("M").is_err());
        assert!(parse("Command+Nope").is_err());
    }

    #[test]
    fn hiding_can_be_triple_shift_keys_or_off() {
        assert_eq!(parse_hide(TRIPLE_SHIFT), Ok(Hide::TripleShift));
        assert_eq!(parse_hide(""), Ok(Hide::Off));
        assert!(matches!(parse_hide("Alt+Command+KeyH"), Ok(Hide::Keys(_))));
        assert!(parse_hide("H").is_err());
    }
}
