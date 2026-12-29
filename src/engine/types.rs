//! Public command, snapshot, and state types for the sync engine, plus input
//! sanitization helpers.

use crate::mpv::{Comfort, PlayerIssue, Track, TrackKind};
use crate::net::{Method, Offer, Reaction};
use crate::relay::TurnInfo;
use crate::share::{self, Progress};
use crate::sync::Crop;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UiCmd {
    Host,
    Join { code: String },
    OpenFile { path: PathBuf },
    /// Try opening the current movie file again (e.g. after repairing mpv).
    RetryFile,
    TogglePlay,
    /// Pause the movie for everyone; nothing if it's paused already.
    Pause,
    SeekBy { seconds: f64 },
    SeekTo { position: f64 },
    SetCrop { crop: Crop },
    /// Subtitle size for everyone (1 = normal).
    SetSubScale { scale: f64 },
    SetName { name: String },
    Chat { text: String },
    /// Pick this person's audio or subtitle track (`id: None` = off).
    SetTrack { kind: TrackKind, id: Option<i64> },
    /// This person's volume levelling / dialogue boost.
    SetComfort { comfort: Comfort },
    /// Offer the open movie to the room, sent the chosen way on request.
    ShareFile {
        #[serde(default)]
        method: Method,
    },
    StopSharing,
    /// Download someone's offered copy.
    GetFile { offer_id: String },
    CancelTransfer { id: u64 },
    React { reaction: Reaction },
    /// This person's mic / camera / screen share went on or off (the call
    /// window owns them).
    SetCall {
        mic: bool,
        cam: bool,
        #[serde(default)]
        screen: bool,
    },
    /// A WebRTC signalling message for the peer with endpoint id `to`.
    Signal { to: String, data: serde_json::Value },
    /// Show a short message on the movie ("Mic muted").
    Notify { text: String },
    /// Turn the movie down on this Mac while a friend talks, or back up.
    Duck { on: bool },
    /// Enter or leave fullscreen in the movie window.
    ToggleFullscreen,
    Leave,
    /// Test only: drop the connection to the host as if the network blinked.
    #[doc(hidden)]
    TestDropHostLink,
    /// Test only: vanish without telling anyone, as if the Mac went to sleep.
    #[doc(hidden)]
    TestCrash,
}

/// Where downloads go and how long to wait for transfers to start.
#[derive(Clone, Debug)]
pub struct Options {
    pub timing: Timing,
    pub downloads: PathBuf,
    /// A send nobody connects to is stopped after this.
    pub send_start_timeout: Duration,
    /// Give up on a download if the sender's app doesn't answer.
    pub request_timeout: Duration,
    /// Where WebRTC signalling from others goes (the call window). Not part
    /// of the snapshot, which may drop all but the latest.
    pub signals: Option<async_channel::Sender<SignalIn>>,
}

/// A signalling message from the peer with endpoint id `from`.
#[derive(Clone, Debug, Serialize)]
pub struct SignalIn {
    pub from: String,
    pub data: serde_json::Value,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            timing: Timing::default(),
            downloads: share::default_downloads(),
            send_start_timeout: Duration::from_secs(120),
            request_timeout: Duration::from_secs(30),
            signals: None,
        }
    }
}

/// At most this many sends at once, so requests can't pile up.
pub(super) const MAX_SENDS: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Send,
    Receive,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferState {
    /// Waiting for the other side (to answer, or to connect).
    Waiting,
    Running,
    /// Received file is being checked.
    Checking,
    Done,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Serialize)]
pub struct TransferView {
    pub id: u64,
    pub direction: Direction,
    /// Who it's from / to.
    pub peer: String,
    pub file: String,
    pub size: u64,
    pub progress: Progress,
    pub state: TransferState,
    pub message: Option<String>,
    /// Where a received file was saved.
    pub path: Option<PathBuf>,
}


/// How quickly connection problems are noticed and handled.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    /// No word from the host for this long means the connection is gone.
    pub silence: Duration,
    /// Keep trying the old host this long before moving to a successor.
    pub old_host_grace: Duration,
    /// How long to try each successor before trying the next.
    pub successor_window: Duration,
    /// Give up on the room after this long without a host.
    pub give_up: Duration,
    /// Host drops a guest it hasn't heard from for this long.
    pub peer_timeout: Duration,
    /// One connection attempt.
    pub attempt: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            silence: Duration::from_secs(6),
            old_host_grace: Duration::from_secs(8),
            successor_window: Duration::from_secs(12),
            give_up: Duration::from_secs(60),
            peer_timeout: Duration::from_secs(10),
            attempt: Duration::from_secs(6),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Home,
    Connecting,
    Room,
}

#[derive(Clone, Copy, PartialEq, Debug, Default, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileStatus {
    #[default]
    NoFile,
    Match,
    Mismatch,
    /// This peer has a file open, but the host's fingerprint isn't known yet.
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
pub struct PeerRow {
    pub name: String,
    pub is_host: bool,
    pub file: FileStatus,
    pub drift_ms: Option<f64>,
    pub version: String,
    /// Runs a different WatchSync version than the host.
    pub outdated: bool,
    /// Endpoint id ("" for apps too old to say): the call's address for them.
    pub id: String,
    pub mic: bool,
    pub cam: bool,
    /// Sharing their screen (or a window) in the call.
    pub screen: bool,
    /// How the call's iroh link to them travels ("direct" or "relayed"),
    /// once there is one. The call uses it when WebRTC can't connect alone.
    pub iroh: Option<String>,
}

/// One line in the room's chat: a message or a reaction.
#[derive(Clone, Debug, Serialize)]
pub struct ChatLine {
    pub from: String,
    pub text: Option<String>,
    pub reaction: Option<Reaction>,
    pub mine: bool,
    pub at_ms: f64,
}

/// Longest chat message, in characters.
pub const MAX_CHAT: usize = 300;
/// Chat lines kept.
pub(super) const CHAT_KEEP: usize = 100;

#[derive(Clone, Default, Debug, Serialize)]
pub struct Snapshot {
    pub name: String,
    pub phase: Phase,
    pub is_host: bool,
    pub connected: bool,
    pub code: Option<String>,
    pub file_name: Option<String>,
    pub player_open: bool,
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub last_action: Option<String>,
    pub peers: Vec<PeerRow>,
    pub error: Option<String>,
    /// Structured error when mpv failed to start (offers in-app repair).
    pub player_issue: Option<PlayerIssue>,
    /// This player's measured offset from where the room is (ms).
    pub my_drift_ms: Option<f64>,
    /// mpv's control socket (for tests).
    pub player_socket: Option<PathBuf>,
    /// Whether this player's file matches the host's.
    pub my_file: FileStatus,
    /// The room's shared picture crop.
    pub crop: Crop,
    pub crop_by: Option<String>,
    /// Whether the crop is actually applied to this player.
    pub crop_applied: bool,
    /// The room's subtitle size (1 = normal) and who set it.
    pub sub_scale: f64,
    pub sub_scale_by: Option<String>,
    /// Lost the host; reconnecting (or waiting for a new host) in the background.
    pub reconnecting: bool,
    /// How many times this session has reconnected after losing the host.
    pub reconnects: u32,
    /// Recent chat and reactions, oldest first.
    pub chat: Vec<ChatLine>,
    /// Audio and subtitle tracks in this person's file.
    pub tracks: Vec<Track>,
    pub comfort: Comfort,
    /// The link to share (only the host has a working one).
    pub invite_link: Option<String>,
    /// Copies others in the room offer to send.
    pub offers: Vec<Offer>,
    /// This person offers their open movie.
    pub sharing: bool,
    /// How the offered copy is sent.
    pub sharing_method: Option<Method>,
    pub transfers: Vec<TransferView>,
    /// The host's movie, found on this Mac by its exact name (not opened yet).
    pub found: Option<FoundFile>,
    /// This Mac's endpoint id in the room (the call's address for us).
    pub my_id: String,
    pub mic: bool,
    pub cam: bool,
    pub screen: bool,
    /// The movie window is fullscreen.
    pub player_fullscreen: bool,
    /// This Mac's fallback relay for the call (a TURN server on 127.0.0.1).
    pub turn: Option<TurnInfo>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FoundFile {
    pub path: PathBuf,
    /// "Downloads › Movies"
    pub folder: String,
}


/// Longest display name, in characters.
pub const MAX_NAME: usize = 32;

/// Subtitle sizes go from half to triple, in 5% steps.
pub const SUB_SCALE_MIN: f64 = 0.5;
pub const SUB_SCALE_MAX: f64 = 3.0;

pub(super) fn clean_sub_scale(scale: f64) -> f64 {
    if !scale.is_finite() {
        return 1.0;
    }
    (scale.clamp(SUB_SCALE_MIN, SUB_SCALE_MAX) * 20.0).round() / 20.0
}

/// One line, trimmed, at most MAX_CHAT characters; None if empty.
pub(super) fn clean_chat(text: &str) -> Option<String> {
    clean_line(text, MAX_CHAT)
}

/// One line, trimmed, at most `limit` characters; None if empty.
fn clean_line(text: &str, limit: usize) -> Option<String> {
    let one_line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(limit)
        .collect();
    let t = one_line.trim();
    (!t.is_empty()).then(|| t.to_string())
}

/// One line, trimmed, at most MAX_NAME characters; None if empty.
pub(super) fn clean_name(name: &str) -> Option<String> {
    clean_line(name, MAX_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subtitle_sizes_are_kept_sensible() {
        assert_eq!(clean_sub_scale(1.13), 1.15);
        assert_eq!(clean_sub_scale(9.0), SUB_SCALE_MAX);
        assert_eq!(clean_sub_scale(0.1), SUB_SCALE_MIN);
        assert_eq!(clean_sub_scale(f64::NAN), 1.0);
    }

    #[test]
    fn chat_is_one_trimmed_line() {
        assert_eq!(clean_chat("  hi\nthere\t "), Some("hi there".into()));
        assert_eq!(clean_chat("   "), None);
        assert_eq!(clean_chat(&"x".repeat(500)).unwrap().len(), MAX_CHAT);
    }

    #[test]
    fn names_are_cleaned_like_chat() {
        assert_eq!(clean_name("  Riya\n "), Some("Riya".into()));
        assert_eq!(clean_name("\t\n "), None);
        assert_eq!(clean_name(&"a".repeat(80)).unwrap().len(), MAX_NAME);
    }
}
