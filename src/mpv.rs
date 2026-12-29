//! Launches mpv and controls it over its JSON IPC socket.

use anyhow::{Context as _, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

/// How often a volume fade moves.
const FADE_STEP: Duration = Duration::from_millis(25);

#[derive(Debug)]
pub enum MpvEvent {
    /// The `pause` property changed (by us or by the user).
    Pause(bool),
    /// Playback resumed after a seek or file load.
    PlaybackRestart,
    /// The window entered or left fullscreen.
    Fullscreen(bool),
    /// The subtitle size changed (by us, or the F/G keys).
    SubScale(f64),
    /// mpv quit (window closed).
    Exited,
}

/// Where the movie's extra gain is heading.
#[derive(Default)]
struct Fade {
    to: f64,
    task: Option<JoinHandle<()>>,
}

/// PID of the running player, so the app can close it on quit
/// (tokio's kill_on_drop doesn't run when the GUI exits the process).
static PLAYER_PID: AtomicU32 = AtomicU32::new(0);

/// Close the player window, if one is open. Safe to call from any thread.
pub fn kill_player() {
    let pid = PLAYER_PID.swap(0, Ordering::SeqCst);
    if pid != 0 {
        let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TrackKind {
    Audio,
    Subtitle,
}

/// An audio or subtitle track, as the track picker shows it.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Track {
    pub id: i64,
    pub kind: TrackKind,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub selected: bool,
    /// Audio channels (2 = stereo, 6 = 5.1).
    pub channels: Option<u32>,
    pub codec: Option<String>,
}

impl Track {
    fn from_mpv(v: &Value) -> Option<Self> {
        let kind = match v["type"].as_str()? {
            "audio" => TrackKind::Audio,
            "sub" => TrackKind::Subtitle,
            _ => return None,
        };
        let s = |k: &str| v[k].as_str().map(str::to_string);
        Some(Track {
            id: v["id"].as_i64()?,
            kind,
            title: s("title"),
            lang: s("lang"),
            selected: v["selected"].as_bool().unwrap_or(false),
            channels: v["demux-channel-count"].as_u64().map(|c| c as u32),
            codec: s("codec"),
        })
    }
}

/// Personal audio comfort settings (not shared with the room).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Comfort {
    /// Even out loud and quiet parts (no lookahead, so seeks stay instant).
    pub level_volume: bool,
    /// Lift voices out of music and effects.
    pub boost_dialogue: bool,
}

impl Comfort {
    pub fn audio_filters(self) -> String {
        let mut f = Vec::new();
        if self.boost_dialogue {
            f.push("lavfi=[dialoguenhance=original=1:enhance=2:voice=4]");
        }
        if self.level_volume {
            f.push("lavfi=[acompressor=threshold=-24dB:ratio=4:attack=5:release=250:makeup=6]");
        }
        f.join(",")
    }
}

/// Escape text for mpv's property expansion (`$` starts `${...}`).
pub fn osd_escape(text: &str) -> String {
    text.replace('$', "$$")
}

/// mpv options that change which part of the picture is visible. Reset at
/// launch and whenever the room's crop is applied, so they can't diverge.
const VIEW_RESET: [(&str, &str); 5] = [
    ("panscan", "0"),
    ("video-zoom", "0"),
    ("video-pan-x", "0"),
    ("video-pan-y", "0"),
    ("video-aspect-override", "no"),
];

static SOCKET_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Extra mpv arguments for every launch. Tests use this to run headless.
static EXTRA_ARGS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();

/// Set extra mpv CLI flags before the first [`Mpv::launch`]; subsequent calls
/// are ignored because the list lives in a `OnceLock`.
pub fn set_extra_args(args: Vec<String>) {
    let _ = EXTRA_ARGS.set(args);
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;

pub struct Mpv {
    tx: mpsc::UnboundedSender<String>,
    pending: Pending,
    next_id: AtomicU64,
    pid: u32,
    socket: PathBuf,
    /// Extra gain on the movie's sound right now, in dB, and its fade.
    gain: Mutex<f64>,
    fade: Mutex<Fade>,
    _child: Child,
}

impl Drop for Mpv {
    fn drop(&mut self) {
        // kill_on_drop closes the process; forget its PID if it's still ours.
        let _ = PLAYER_PID.compare_exchange(self.pid, 0, Ordering::SeqCst, Ordering::SeqCst);
        // A killed mpv can't remove its own socket file.
        let _ = std::fs::remove_file(&self.socket);
    }
}

/// Find a program in Homebrew's folders or on PATH.
/// Finder-launched apps don't get the shell's PATH, so check Homebrew first.
pub fn find_program(name: &str) -> Option<PathBuf> {
    for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
        let p = Path::new(dir).join(name);
        if p.exists() {
            return Some(p);
        }
    }
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|p| p.exists())
}

/// Is mpv installed?
pub fn is_installed() -> bool {
    find_program("mpv").is_some()
}

/// Homebrew, if installed.
pub fn find_brew() -> Option<PathBuf> {
    find_program("brew")
}

/// Run `brew install mpv` (blocking; takes a minute or two).
pub fn install_with_brew() -> Result<()> {
    brew_install("mpv")
}

/// `brew install <formula>` (blocking). Assumes the installed binary is named
/// the same as `formula`.
pub fn brew_install(formula: &str) -> Result<()> {
    let out = run_brew(&["install", formula], false)?;
    if out.status.success() && find_program(formula).is_some() {
        Ok(())
    } else {
        let last = stderr_last_line(&out.stderr).unwrap_or_else(|| "unknown error".into());
        bail!("brew install {formula} failed: {last}")
    }
}

/// How many lines of mpv's stderr to keep for startup error diagnostics.
const STDERR_KEEP_LINES: usize = 12;
/// Max characters of stderr detail to include in a [`PlayerIssue`].
const STDERR_MAX_CHARS: usize = 1500;

/// What kind of problem stopped mpv from starting.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PlayerIssueKind {
    LibraryMismatch,
    OsTooOld,
    Crash,
    EarlyExit,
}

/// A structured report of why mpv failed to start, shown to the user with
/// an optional one-click Homebrew repair.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PlayerIssue {
    pub kind: PlayerIssueKind,
    pub message: String,
    pub detail: Option<String>,
    pub can_repair: bool,
}

/// Returned by [`Mpv::launch`] when mpv exits before opening its IPC socket.
#[derive(Debug, Clone)]
pub struct MpvLaunchError {
    pub issue: PlayerIssue,
}

impl std::fmt::Display for MpvLaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.issue.message)
    }
}

impl std::error::Error for MpvLaunchError {}

/// All Homebrew `mpv` binaries present in the standard prefixes.
pub fn find_all_mpv() -> Vec<PathBuf> {
    ["/opt/homebrew/bin/mpv", "/usr/local/bin/mpv"]
        .into_iter()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect()
}

/// The Homebrew binary belonging to the `mpv` we launch, if any.
/// Prefers a `brew` sitting beside `mpv` so Apple Silicon Macs with a
/// leftover Intel Homebrew in `/usr/local` repair the right prefix.
pub fn brew_for_mpv() -> Option<PathBuf> {
    if let Some(mpv) = find_program("mpv")
        && let Some(sibling) = mpv.parent().map(|d| d.join("brew"))
        && sibling.exists()
    {
        return Some(sibling);
    }
    find_brew()
}

/// Check that the installed `mpv` can actually run (`mpv --version`).
pub fn check_mpv() -> std::result::Result<(), String> {
    let Some(bin) = find_program("mpv") else {
        return Err("mpv was not found.".into());
    };
    let out = std::process::Command::new(bin)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("Couldn't run mpv: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let tail = stderr_tail(&out.stderr);
    if let Some(detail) = tail {
        Err(detail)
    } else {
        Err(format!("mpv exited with {}.", out.status))
    }
}

/// Build the list of formulae to upgrade: always `mpv`, plus only those
/// installed dependencies of `mpv` that are currently outdated.
fn upgrade_targets(deps: &[&str], outdated: &[&str]) -> Vec<String> {
    let mut targets = vec!["mpv".to_string()];
    for d in deps {
        let d = d.trim();
        if d.is_empty() || d == "mpv" {
            continue;
        }
        if outdated.iter().any(|o| o.trim() == d) && !targets.iter().any(|t| t == d) {
            targets.push(d.to_string());
        }
    }
    targets
}

/// Does brew's output indicate another Homebrew process holds the lock?
fn is_brew_locked(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("already in progress")
        || lower.contains("another active homebrew")
        || lower.contains("could not lock")
}

/// Repair a broken Homebrew `mpv` install (blocking):
/// 1. `brew update`
/// 2. `brew upgrade --formula mpv <outdated mpv deps>`
/// 3. Verify `mpv --version`
/// 4. If still broken, `brew reinstall mpv` and verify again
pub fn repair_with_brew(on_step: impl Fn(&str)) -> Result<()> {
    let brew = brew_for_mpv().ok_or_else(|| anyhow!("Homebrew is not installed"))?;
    let mut brew_error: Option<String> = None;

    on_step("Updating Homebrew…");
    let update = run_brew_bin(&brew, &["update"], false)?;
    if !update.status.success() {
        let err = stderr_last_line(&update.stderr)
            .or_else(|| stderr_last_line(&update.stdout));
        if err.as_deref().is_some_and(is_brew_locked) {
            bail!(
                "Homebrew is busy right now (another update may be running). \
                 Wait for it to finish, then try again."
            );
        }
        brew_error = err;
    }

    on_step("Updating mpv and its libraries…");
    let deps_out = run_brew_bin(&brew, &["deps", "--installed", "mpv"], false).ok();
    let outdated_out = run_brew_bin(&brew, &["outdated", "--formula", "--quiet"], false).ok();
    let deps_text = deps_out
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let outdated_text = outdated_out
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let deps: Vec<&str> = deps_text.lines().collect();
    let outdated: Vec<&str> = outdated_text.lines().collect();
    let targets = upgrade_targets(&deps, &outdated);

    let mut upgrade_args = vec!["upgrade", "--formula"];
    upgrade_args.extend(targets.iter().map(String::as_str));
    let upgrade = run_brew_bin(&brew, &upgrade_args, false)?;
    if !upgrade.status.success() {
        let err = stderr_last_line(&upgrade.stderr)
            .or_else(|| stderr_last_line(&upgrade.stdout));
        if err.as_deref().is_some_and(is_brew_locked) {
            bail!(
                "Homebrew is busy right now (another update may be running). \
                 Wait for it to finish, then try again."
            );
        }
        if err.is_some() {
            brew_error = err;
        }
    }

    on_step("Checking mpv…");
    if check_mpv().is_ok() {
        return Ok(());
    }

    on_step("Reinstalling mpv…");
    let reinstall = run_brew_bin(&brew, &["reinstall", "mpv"], false)?;
    if !reinstall.status.success() {
        let err = stderr_last_line(&reinstall.stderr)
            .or_else(|| stderr_last_line(&reinstall.stdout));
        if err.as_deref().is_some_and(is_brew_locked) {
            bail!(
                "Homebrew is busy right now (another update may be running). \
                 Wait for it to finish, then try again."
            );
        }
        if err.is_some() {
            brew_error = err;
        }
    }

    on_step("Checking mpv…");
    match check_mpv() {
        Ok(()) => Ok(()),
        Err(mpv_err) => {
            let mut msg = format!("mpv still couldn't start after repairing it: {mpv_err}");
            if let Some(err) = brew_error {
                msg.push_str(&format!("\nHomebrew reported: {err}"));
            }
            let copies = find_all_mpv();
            if copies.len() > 1 {
                let list = copies
                    .iter()
                    .map(|p| p.display().to_string())
                    .collect::<Vec<_>>()
                    .join(" and ");
                msg.push_str(&format!(
                    "\nThis Mac has two copies of mpv ({list}), which can conflict."
                ));
            }
            bail!("{msg}")
        }
    }
}

/// Run Homebrew with `args` (blocking), optionally letting brew auto-update.
pub(crate) fn run_brew(args: &[&str], auto_update: bool) -> Result<std::process::Output> {
    let brew = find_brew().ok_or_else(|| anyhow!("Homebrew is not installed"))?;
    run_brew_bin(&brew, args, auto_update)
}

fn run_brew_bin(
    brew: &Path,
    args: &[&str],
    auto_update: bool,
) -> Result<std::process::Output> {
    let mut cmd = std::process::Command::new(brew);
    cmd.args(args);
    if !auto_update {
        cmd.env("HOMEBREW_NO_AUTO_UPDATE", "1");
    }
    cmd.output().context("couldn't run brew")
}

/// Last non-empty lines of stderr, joined and capped to [`STDERR_MAX_CHARS`].
fn stderr_tail(stderr: &[u8]) -> Option<String> {
    let lines: Vec<String> = String::from_utf8_lossy(stderr)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .rev()
        .take(STDERR_KEEP_LINES)
        .map(str::to_string)
        .collect();
    format_stderr_lines(&lines.into_iter().rev().collect::<Vec<_>>())
}

fn format_stderr_lines(lines: &[String]) -> Option<String> {
    let cleaned: Vec<&str> = lines.iter().map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    if cleaned.is_empty() {
        return None;
    }
    let joined = cleaned.join("\n");
    if joined.chars().count() <= STDERR_MAX_CHARS {
        return Some(joined);
    }
    let tail: String = joined
        .chars()
        .rev()
        .take(STDERR_MAX_CHARS)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    Some(format!("…{tail}"))
}

/// Turn an early mpv exit + captured stderr lines into a clear [`PlayerIssue`].
pub fn diagnose_launch_failure(status: ExitStatus, stderr_lines: &[String]) -> PlayerIssue {
    let detail = format_stderr_lines(stderr_lines);
    let lower = detail.as_deref().unwrap_or("").to_ascii_lowercase();

    let os_too_old = lower.contains("built for newer macos")
        || lower.contains("requires macos")
        || lower.contains("newer than running os")
        || lower.contains("minos ");
    if os_too_old {
        return PlayerIssue {
            kind: PlayerIssueKind::OsTooOld,
            message: "This version of the video player (mpv) needs a newer version of macOS than this Mac is running.".into(),
            detail,
            can_repair: false,
        };
    }

    let lib_mismatch = lower.contains("library not loaded")
        || lower.contains("symbol not found")
        || lower.contains("image not found")
        || lower.contains("dyld")
        || lower.contains("reason: tried:")
        || lower.contains("incompatible library version");
    if lib_mismatch {
        return PlayerIssue {
            kind: PlayerIssueKind::LibraryMismatch,
            message: "The video player (mpv) couldn't start because one of its libraries is out of date or missing. Updating mpv and its libraries usually fixes this.".into(),
            detail,
            can_repair: true,
        };
    }

    if status.signal() == Some(6) {
        return PlayerIssue {
            kind: PlayerIssueKind::Crash,
            message: format!(
                "The video player (mpv) crashed right after starting ({status}). Updating mpv and its libraries usually fixes this."
            ),
            detail,
            can_repair: true,
        };
    }

    PlayerIssue {
        kind: PlayerIssueKind::EarlyExit,
        message: format!("The video player (mpv) quit right away ({status})."),
        detail,
        can_repair: true,
    }
}

/// Last non-empty line of a command's stderr (lossy UTF-8), if any.
pub(crate) fn stderr_last_line(stderr: &[u8]) -> Option<String> {
    String::from_utf8_lossy(stderr)
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

fn find_mpv() -> Result<PathBuf> {
    find_program("mpv").ok_or_else(|| anyhow!("mpv is not installed. Run: brew install mpv"))
}

impl Mpv {
    /// Start mpv paused at `start` seconds. Overwrites the process-global
    /// `PLAYER_PID` tracked by [`kill_player`].
    pub async fn launch(
        file: &Path,
        start: f64,
        events: mpsc::UnboundedSender<MpvEvent>,
    ) -> Result<Self> {
        let bin = find_mpv()?;
        // Unique per player, so we never touch someone's own mpv session.
        let n = SOCKET_COUNTER.fetch_add(1, Ordering::Relaxed);
        let socket = std::env::temp_dir()
            .join(format!("watchsync-{}-{n}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);

        let mut child = Command::new(bin)
            .arg(format!("--input-ipc-server={}", socket.display()))
            .arg("--pause")
            .arg(format!("--start={start:.3}"))
            .arg("--keep-open=yes")
            .arg("--force-window=yes")
            .arg("--osd-bar=yes")
            .arg("--sub-auto=fuzzy")
            .arg("--hr-seek=yes")
            // Fullscreen on the current desktop instead of a separate macOS
            // Space, so the call window can float on top of the movie.
            .arg("--native-fs=no")
            // Everyone must see the same picture: start from a neutral view.
            .args(VIEW_RESET.iter().map(|(k, v)| format!("--{k}={v}")))
            .arg("--title=WatchSync — ${filename}")
            .args(EXTRA_ARGS.get().into_iter().flatten())
            .arg("--")
            .arg(file)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("failed to start mpv")?;
        let pid = child.id().unwrap_or(0);
        PLAYER_PID.store(pid, Ordering::SeqCst);

        // Drain stderr continuously so mpv never blocks on a full pipe, while
        // keeping the last lines for diagnosing startup crashes (e.g. dyld).
        let stderr_lines = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(STDERR_KEEP_LINES)));
        let stderr_task = child.stderr.take().map(|stderr| {
            let buf = stderr_lines.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let mut guard = buf.lock().unwrap();
                    if guard.len() == STDERR_KEEP_LINES {
                        guard.pop_front();
                    }
                    guard.push_back(trimmed.to_string());
                }
            })
        });

        // Wait for mpv to create its socket; clean up PID and socket on early failure.
        let stream = match wait_for_socket(&mut child, &socket, stderr_task, &stderr_lines).await {
            Ok(s) => s,
            Err(e) => {
                let _ = PLAYER_PID.compare_exchange(pid, 0, Ordering::SeqCst, Ordering::SeqCst);
                let _ = std::fs::remove_file(&socket);
                return Err(e);
            }
        };
        let (tx, pending) = spawn_ipc_tasks(stream, events);

        let mpv = Self {
            tx,
            pending,
            next_id: AtomicU64::new(1),
            pid,
            socket,
            gain: Mutex::new(0.0),
            fade: Mutex::default(),
            _child: child,
        };
        mpv.command(json!(["observe_property", 1, "pause"])).await?;
        mpv.command(json!(["observe_property", 2, "fullscreen"])).await?;
        mpv.command(json!(["observe_property", 3, "sub-scale"])).await?;
        Ok(mpv)
    }

    /// The IPC socket path (lets tests act like a user pressing keys).
    pub fn socket(&self) -> &Path {
        &self.socket
    }

    async fn command(&self, args: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let msg = json!({ "command": args, "request_id": id });
        if self.tx.send(msg.to_string()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            bail!("mpv is not running");
        }
        match tokio::time::timeout(Duration::from_secs(2), rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => {
                self.pending.lock().unwrap().remove(&id);
                Err(anyhow!("mpv closed the connection"))
            }
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(anyhow!("mpv did not reply"))
            }
        }
    }

    pub async fn time_pos(&self) -> Result<f64> {
        self.command(json!(["get_property", "time-pos"]))
            .await?
            .as_f64()
            .ok_or_else(|| anyhow!("time-pos unavailable"))
    }

    pub async fn duration(&self) -> Result<f64> {
        self.command(json!(["get_property", "duration"]))
            .await?
            .as_f64()
            .ok_or_else(|| anyhow!("duration unavailable"))
    }

    pub async fn set_pause(&self, paused: bool) -> Result<()> {
        self.command(json!(["set_property", "pause", paused])).await?;
        Ok(())
    }

    pub async fn set_speed(&self, speed: f64) -> Result<()> {
        self.command(json!(["set_property", "speed", speed])).await?;
        Ok(())
    }

    pub async fn seek(&self, position: f64) -> Result<()> {
        self.command(json!(["seek", position.max(0.0), "absolute+exact"]))
            .await?;
        Ok(())
    }

    /// Coded and display size of the video: (w, h, dw, dh).
    /// Fails until the first frame has been decoded.
    pub async fn video_size(&self) -> Result<(u32, u32, u32, u32)> {
        let p = self.command(json!(["get_property", "video-params"])).await?;
        let get = |k: &str| p[k].as_u64().map(|v| v as u32);
        match (get("w"), get("h"), get("dw"), get("dh")) {
            (Some(w), Some(h), Some(dw), Some(dh)) => Ok((w, h, dw, dh)),
            _ => Err(anyhow!("video size unavailable")),
        }
    }

    /// Set `video-crop` ("" = none) and undo any local zoom/pan.
    pub async fn set_crop(&self, geometry: &str) -> Result<()> {
        for (k, v) in VIEW_RESET {
            self.command(json!(["set_property", k, v])).await?;
        }
        self.command(json!(["set_property", "video-crop", geometry])).await?;
        Ok(())
    }

    /// Audio and subtitle tracks in the file.
    pub async fn tracks(&self) -> Result<Vec<Track>> {
        let list = self.command(json!(["get_property", "track-list"])).await?;
        Ok(list
            .as_array()
            .map(|a| a.iter().filter_map(Track::from_mpv).collect())
            .unwrap_or_default())
    }

    /// Pick an audio or subtitle track (`None` = off).
    pub async fn set_track(&self, kind: TrackKind, id: Option<i64>) -> Result<()> {
        let prop = match kind {
            TrackKind::Audio => "aid",
            TrackKind::Subtitle => "sid",
        };
        let value = id.map_or(json!("no"), |i| json!(i));
        self.command(json!(["set_property", prop, value])).await?;
        Ok(())
    }

    /// Volume levelling / dialogue boost, as audio filters.
    pub async fn set_comfort(&self, comfort: Comfort) -> Result<()> {
        self.command(json!(["set_property", "af", comfort.audio_filters()]))
            .await?;
        Ok(())
    }

    /// Fade the movie's sound to `to` dB of extra gain (0 = as it is), on top
    /// of the volume the person set with mpv's own keys. Down quickly, so the
    /// first words are heard; back up slowly. mpv before 0.39 has no
    /// `volume-gain`: nothing happens there.
    pub fn fade_gain(self: &Arc<Self>, to: f64) {
        let mut fade = self.fade.lock().unwrap();
        if fade.to == to {
            return; // there, or on its way
        }
        fade.to = to;
        if let Some(old) = fade.task.take() {
            old.abort();
        }
        let from = *self.gain.lock().unwrap();
        let steps = if to < from { 10 } else { 32 };
        // Weak, so a fade doesn't keep a closed player running.
        let mpv = Arc::downgrade(self);
        fade.task = Some(tokio::spawn(async move {
            for i in 1..=steps {
                let Some(mpv) = mpv.upgrade() else { return };
                let gain = if i == steps { to } else { from + (to - from) * f64::from(i) / f64::from(steps) };
                // Noted first: a new fade that interrupts goes on from here.
                *mpv.gain.lock().unwrap() = gain;
                if mpv.command(json!(["set_property", "volume-gain", gain])).await.is_err() {
                    return;
                }
                drop(mpv);
                tokio::time::sleep(FADE_STEP).await;
            }
        }));
    }

    pub async fn set_sub_scale(&self, scale: f64) -> Result<()> {
        self.command(json!(["set_property", "sub-scale", scale])).await.map(|_| ())
    }

    pub async fn toggle_fullscreen(&self) -> Result<()> {
        self.command(json!(["cycle", "fullscreen"])).await.map(|_| ())
    }

    /// Show text on the movie. Escaped, so names and chat can't expand mpv
    /// properties (`${path}` would otherwise reveal the file's location).
    pub async fn show_text(&self, text: &str) {
        let _ = self.command(json!(["show-text", osd_escape(text), 3000])).await;
    }

    /// What mpv makes of `text` after property expansion (for tests).
    pub async fn expand_text(&self, text: &str) -> Result<String> {
        self.command(json!(["expand-text", text]))
            .await?
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow!("no text"))
    }
}

async fn wait_for_socket(
    child: &mut Child,
    socket: &Path,
    mut stderr_task: Option<JoinHandle<()>>,
    stderr_lines: &Arc<Mutex<VecDeque<String>>>,
) -> Result<UnixStream> {
    for _ in 0..100 {
        if let Ok(s) = UnixStream::connect(socket).await {
            return Ok(s);
        }
        if let Ok(Some(status)) = child.try_wait() {
            // Let the stderr reader finish flushing the final crash line(s).
            if let Some(task) = stderr_task.take() {
                let _ = tokio::time::timeout(Duration::from_millis(250), task).await;
            }
            let lines: Vec<String> = stderr_lines.lock().unwrap().iter().cloned().collect();
            let issue = diagnose_launch_failure(status, &lines);
            return Err(MpvLaunchError { issue }.into());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(anyhow!("mpv did not open its control socket"))
}

fn spawn_ipc_tasks(
    stream: UnixStream,
    events: mpsc::UnboundedSender<MpvEvent>,
) -> (mpsc::UnboundedSender<String>, Pending) {
    let (read_half, mut write_half) = stream.into_split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if write_half.write_all(line.as_bytes()).await.is_err()
                || write_half.write_all(b"\n").await.is_err()
            {
                break;
            }
        }
    });

    let pending: Pending = Arc::default();
    let pending_r = pending.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(read_half).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(event) = v.get("event").and_then(Value::as_str) {
                let ev = match event {
                    "property-change" => match v["name"].as_str() {
                        Some("pause") => v["data"].as_bool().map(MpvEvent::Pause),
                        Some("fullscreen") => v["data"].as_bool().map(MpvEvent::Fullscreen),
                        Some("sub-scale") => v["data"].as_f64().map(MpvEvent::SubScale),
                        _ => None,
                    },
                    "playback-restart" => Some(MpvEvent::PlaybackRestart),
                    _ => None,
                };
                if let Some(ev) = ev {
                    let _ = events.send(ev);
                }
            } else if let Some(id) = v.get("request_id").and_then(Value::as_u64) {
                let reply = if v["error"] == "success" {
                    Ok(v.get("data").cloned().unwrap_or(Value::Null))
                } else {
                    Err(anyhow!("mpv: {}", v["error"]))
                };
                if let Some(waiter) = pending_r.lock().unwrap().remove(&id) {
                    let _ = waiter.send(reply);
                }
            }
        }
        let _ = events.send(MpvEvent::Exited);
    });

    (tx, pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status_from_signal(sig: i32) -> ExitStatus {
        ExitStatus::from_raw(sig)
    }

    fn status_from_code(code: i32) -> ExitStatus {
        ExitStatus::from_raw(code << 8)
    }

    #[test]
    fn diagnoses_missing_dylib_as_library_mismatch() {
        let lines = vec![
            "dyld[12345]: Library not loaded: /opt/homebrew/opt/ffmpeg/lib/libavcodec.61.dylib".into(),
            "  Referenced from: <ABC> /opt/homebrew/Cellar/mpv/0.40.0/bin/mpv".into(),
            "  Reason: tried: '/opt/homebrew/opt/ffmpeg/lib/libavcodec.61.dylib' (no such file)".into(),
        ];
        let issue = diagnose_launch_failure(status_from_signal(6), &lines);
        assert_eq!(issue.kind, PlayerIssueKind::LibraryMismatch);
        assert!(issue.can_repair);
        assert!(issue.detail.as_deref().unwrap().contains("Library not loaded"));
    }

    #[test]
    fn diagnoses_macos_too_old_as_not_repairable() {
        let lines = vec![
            "dyld[999]: Library not loaded: ... (built for macOS 15.0 which is newer than running OS)".into(),
        ];
        let issue = diagnose_launch_failure(status_from_signal(6), &lines);
        assert_eq!(issue.kind, PlayerIssueKind::OsTooOld);
        assert!(!issue.can_repair);
    }

    #[test]
    fn diagnoses_sigabrt_without_stderr_as_repairable_crash() {
        let issue = diagnose_launch_failure(status_from_signal(6), &[]);
        assert_eq!(issue.kind, PlayerIssueKind::Crash);
        assert!(issue.can_repair);
        assert!(issue.detail.is_none());
    }

    #[test]
    fn diagnoses_generic_exit_with_stderr() {
        let lines = vec!["Error parsing option foo".into()];
        let issue = diagnose_launch_failure(status_from_code(1), &lines);
        assert_eq!(issue.kind, PlayerIssueKind::EarlyExit);
        assert!(issue.can_repair);
        assert_eq!(issue.detail.as_deref(), Some("Error parsing option foo"));
    }

    #[test]
    fn upgrade_targets_only_include_mpv_and_its_outdated_deps() {
        let deps = ["ffmpeg", "libplacebo", "lua", "mpv", ""];
        let outdated = ["ffmpeg", "postgresql@16", "node", "lua"];
        assert_eq!(upgrade_targets(&deps, &outdated), vec!["mpv", "ffmpeg", "lua"]);
    }

    #[test]
    fn detects_brew_lock_messages() {
        assert!(is_brew_locked("Error: A `brew upgrade` process has already locked ... Another active Homebrew update process is already in progress."));
        assert!(is_brew_locked("Error: Could not lock file"));
        assert!(!is_brew_locked("Error: No available formula with the name foo"));
    }

    #[test]
    fn stderr_tail_keeps_last_non_empty_lines_and_caps_length() {
        let big = format!("line1\n\n{}\nline_last\n", "x".repeat(STDERR_MAX_CHARS + 100));
        let tail = stderr_tail(big.as_bytes()).unwrap();
        assert!(tail.starts_with('…'));
        assert!(tail.ends_with("line_last"));
        assert!(tail.chars().count() <= STDERR_MAX_CHARS + 1);
    }
}
