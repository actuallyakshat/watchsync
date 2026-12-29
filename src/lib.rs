//! WatchSync core: everything except the desktop app shell (`desktop/src-tauri`),
//! so it can be tested on its own.

pub mod engine;
pub mod find;
pub mod fingerprint;
pub mod mpv;
pub mod net;
pub mod relay;
pub mod share;
pub mod stun;
pub mod sync;
