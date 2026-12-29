//! The sync engine. Runs on a tokio runtime and owns all state: the room,
//! the mpv player and the shared playback state. The UI sends it `UiCmd`s
//! and renders the `Snapshot`s it publishes.

mod transfers;
mod types;

use types::{CHAT_KEEP, MAX_SENDS, clean_chat, clean_name, clean_sub_scale};
pub use types::*;

use crate::fingerprint::fingerprint;
use crate::mpv::{Comfort, Mpv, MpvEvent, MpvLaunchError, PlayerIssue, Track};
use crate::net::{self, HostLink, Intent, Method, Msg, NetEvent, Offer, PeerInfo, Reaction};
use crate::relay::Relay;
use crate::share::{self, TransferEvent};
use crate::sync::{
    ClockSync, Correction, Crop, PLAY_LEAD_MS, PlaybackState, correction, crop_geometry,
    format_time, now_ms,
};
use iroh::Endpoint;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, timeout};
use transfers::Transfer;

/// How much quieter the movie plays while a friend talks, in dB: under the
/// voice, but still easy to follow.
const DUCK_DB: f64 = -9.0;

enum Role {
    None,
    Host {
        peers: HashMap<u64, Peer>,
    },
    Guest {
        /// None while reconnecting.
        link: Option<HostLink>,
        lost: Option<Lost>,
    },
}

/// A guest that has lost its host.
struct Lost {
    since: Instant,
    /// The old host's code, for retrying it first.
    old_code: String,
    old_id: String,
    /// Set when the host said who takes over.
    successor: Option<String>,
    /// Background connection attempt in flight (its number).
    attempting: Option<u64>,
    last_attempt: Instant,
}

struct Peer {
    tx: mpsc::UnboundedSender<Msg>,
    name: String,
    fingerprint: Option<String>,
    drift_ms: Option<f64>,
    version: String,
    /// Endpoint id and address code ("" for 0.2.x apps).
    id: String,
    code: String,
    /// When their Mac was last heard from (by the network, not the engine).
    alive: net::Liveness,
    offer: Option<Offer>,
    mic: bool,
    cam: bool,
    screen: bool,
}


const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a new room waits for its short invite code to be published
/// before falling back to the long link.
const INVITE_TIMEOUT: Duration = Duration::from_secs(6);

/// Someone whose connection drops and comes back within this long (a
/// network blip) isn't announced as having left and joined again.
const REJOIN_GRACE: Duration = Duration::from_secs(10);

/// Connected, but nothing except keepalives for this long: the other Mac's
/// app is stuck (its network still answers). Treat it as gone, so a stuck
/// host is replaced and a stuck guest doesn't stay in the list forever.
const STUCK: Duration = Duration::from_secs(30);

/// After we pause/unpause mpv ourselves, pause events within this window are ours.
const OWN_PAUSE_GRACE: Duration = Duration::from_millis(400);

enum BgEvent {
    Checked {
        id: u64,
        path: PathBuf,
        expected: String,
        fingerprint: Option<String>,
    },
}

struct Engine {
    timing: Timing,
    options: Options,
    share_tx: mpsc::UnboundedSender<(u64, TransferEvent)>,
    bg_tx: mpsc::UnboundedSender<BgEvent>,
    /// Direct sends waiting for their friend to connect.
    outbox: share::Outbox,
    /// This person's offer and the file behind it.
    my_offer: Option<(Offer, PathBuf)>,
    /// Every offer in the room (from the host).
    offers: Vec<Offer>,
    transfers: Vec<Transfer>,
    next_transfer: u64,
    /// The open movie's path.
    file_path: Option<PathBuf>,
    /// The host's file name we last looked for, and what we found.
    searched_for: Option<String>,
    found: Option<FoundFile>,
    name: String,
    ui: async_channel::Sender<Snapshot>,
    net_tx: mpsc::UnboundedSender<NetEvent>,
    mpv_tx: mpsc::UnboundedSender<(u64, MpvEvent)>,

    phase: Phase,
    role: Role,
    endpoint: Option<Endpoint>,
    /// Accepting guests on `endpoint` (this Mac is the host).
    serving: Arc<AtomicBool>,
    /// The call's fallback relay, while in a room.
    relay: Option<Relay>,
    /// The host's address code (what guests dial and reconnect to).
    code: Option<String>,
    /// The room's short invite code ("abc-defg-hij"), if it has one.
    invite: Option<String>,
    /// Host: keeps `invite` pointing at this Mac.
    invite_publisher: Option<net::InvitePublisher>,
    /// Numbers host connections and attempts so stale ones are ignored.
    next_conn: u64,
    reconnects: u32,
    /// Host: guests whose connection dropped, by endpoint id, with their
    /// name and when. Announced as "left" only if they don't come back soon.
    departed: HashMap<String, (String, Instant)>,
    chat: Vec<ChatLine>,
    tracks: Vec<Track>,
    /// A friend is talking: the movie plays quieter on this Mac.
    duck: bool,
    comfort: Comfort,
    /// (player generation, comfort) last applied to mpv.
    applied_comfort: Option<(u64, Comfort)>,
    error: Option<String>,
    player_issue: Option<PlayerIssue>,

    state: PlaybackState,
    clock: ClockSync,
    room_peers: Vec<PeerInfo>,

    mpv: Option<Arc<Mpv>>,
    mpv_gen: u64,
    mpv_paused: bool,
    speed: f64,
    file_name: Option<String>,
    fingerprint: Option<String>,
    duration: f64,
    drift_ms: Option<f64>,

    last_pause_cmd: Instant,
    /// No drift correction / user-seek detection until then (after our own seeks).
    quiet_until: Instant,
    /// Don't fight mpv's pause state until then (we asked the host for a change).
    hold_until: Instant,
    ticks: u64,

    /// The room's picture crop (host decides, everyone applies).
    crop: Crop,
    crop_by: Option<String>,
    /// (player generation, crop) last applied to mpv.
    applied_crop: Option<(u64, Crop)>,
    /// The room's subtitle size, like the crop.
    sub_scale: f64,
    sub_scale_by: Option<String>,
    applied_sub_scale: Option<(u64, f64)>,

    /// This person's mic / camera / screen share in the call.
    mic: bool,
    cam: bool,
    screen: bool,
    player_fullscreen: bool,
}

/// Start the sync engine with default [`Options`].
///
/// `ui` should be `bounded(1)` because snapshots are sent with `force_send`
/// (dropping stale frames). Closing `cmds` shuts the engine loop down.
pub async fn run(
    name: String,
    ui: async_channel::Sender<Snapshot>,
    cmds: async_channel::Receiver<UiCmd>,
) {
    run_with(name, ui, cmds, Options::default()).await
}

/// Start the sync engine with custom [`Options`]. See [`run`] for the channel contract.
pub async fn run_with(
    name: String,
    ui: async_channel::Sender<Snapshot>,
    cmds: async_channel::Receiver<UiCmd>,
    options: Options,
) {
    let timing = options.timing;
    let (share_tx, mut share_rx) = mpsc::unbounded_channel();
    let (bg_tx, mut bg_rx) = mpsc::unbounded_channel();
    let (net_tx, mut net_rx) = mpsc::unbounded_channel();
    let (mpv_tx, mut mpv_rx) = mpsc::unbounded_channel();
    let now = Instant::now();
    let mut e = Engine {
        timing,
        options,
        share_tx,
        bg_tx,
        outbox: share::Outbox::default(),
        my_offer: None,
        offers: Vec::new(),
        transfers: Vec::new(),
        next_transfer: 1,
        file_path: None,
        searched_for: None,
        found: None,
        name,
        ui,
        net_tx,
        mpv_tx,
        phase: Phase::Home,
        role: Role::None,
        endpoint: None,
        serving: Arc::new(AtomicBool::new(false)),
        relay: None,
        code: None,
        invite: None,
        invite_publisher: None,
        next_conn: 1,
        reconnects: 0,
        departed: HashMap::new(),
        chat: Vec::new(),
        tracks: Vec::new(),
        duck: false,
        comfort: Comfort::default(),
        applied_comfort: None,
        error: None,
        player_issue: None,
        state: PlaybackState::default(),
        clock: ClockSync::default(),
        room_peers: Vec::new(),
        mpv: None,
        mpv_gen: 0,
        mpv_paused: true,
        speed: 1.0,
        file_name: None,
        fingerprint: None,
        duration: 0.0,
        drift_ms: None,
        last_pause_cmd: now,
        quiet_until: now,
        hold_until: now,
        ticks: 0,
        crop: Crop::Original,
        crop_by: None,
        applied_crop: None,
        sub_scale: 1.0,
        sub_scale_by: None,
        applied_sub_scale: None,
        mic: false,
        cam: false,
        screen: false,
        player_fullscreen: false,
    };
    e.publish();

    let mut tick = tokio::time::interval(Duration::from_millis(100));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        // Wake up exactly at a scheduled start, not just on the next tick.
        let until_start = e.time_until_start();
        tokio::select! {
            _ = tokio::time::sleep(until_start.unwrap_or(Duration::from_secs(3600))),
                if until_start.is_some() => e.enforce().await,
            cmd = cmds.recv() => match cmd {
                Ok(cmd) => e.on_ui(cmd).await,
                Err(_) => break, // window closed
            },
            Some(ev) = net_rx.recv() => e.on_net(ev).await,
            Some((generation, ev)) = mpv_rx.recv() => e.on_mpv(generation, ev).await,
            Some((id, ev)) = share_rx.recv() => e.on_transfer(id, ev).await,
            Some(ev) = bg_rx.recv() => match ev {
                BgEvent::Checked { id, path, expected, fingerprint } => {
                    e.on_checked(id, path, expected, fingerprint).await;
                }
            },
            _ = tick.tick() => e.on_tick().await,
        }
        e.publish();
    }
}

impl Engine {
    /// Sender to the host, if connected as a guest.
    fn host_tx(&self) -> Option<&mpsc::UnboundedSender<Msg>> {
        match &self.role {
            Role::Guest { link: Some(l), .. } => Some(&l.tx),
            _ => None,
        }
    }

    fn host_now(&self) -> f64 {
        match self.role {
            Role::Guest { .. } => now_ms() + self.clock.offset(),
            _ => now_ms(),
        }
    }

    /// Time until a scheduled "play" starts, if one is pending.
    fn time_until_start(&self) -> Option<Duration> {
        let host_now = self.host_now();
        (self.mpv.is_some() && self.state.playing && host_now < self.state.anchor_ms)
            .then(|| Duration::from_secs_f64((self.state.anchor_ms - host_now) / 1000.0))
    }

    fn is_host(&self) -> bool {
        matches!(self.role, Role::Host { .. })
    }

    fn quiet_for(&mut self, secs: f64) {
        let until = Instant::now() + Duration::from_secs_f64(secs);
        self.quiet_until = self.quiet_until.max(until);
    }

    // ---------------------------------------------------------------- UI

    async fn on_ui(&mut self, cmd: UiCmd) {
        // The call sends these on its own: they don't dismiss an error the
        // person hasn't read yet.
        if !matches!(cmd, UiCmd::Signal { .. } | UiCmd::SetCall { .. } | UiCmd::Duck { .. } | UiCmd::Notify { .. }) {
            self.error = None;
        }
        match cmd {
            UiCmd::Host => {
                if self.phase != Phase::Home {
                    return;
                }
                self.phase = Phase::Connecting;
                self.publish();
                match timeout(CONNECT_TIMEOUT, net::bind()).await {
                    Ok(Ok(endpoint)) => {
                        self.start_listening(&endpoint, true).await;
                        self.code = Some(net::code_of(&endpoint));
                        self.endpoint = Some(endpoint);
                        self.publish_invite(net::new_invite(), true).await;
                        self.role = Role::Host {
                            peers: HashMap::new(),
                        };
                        self.phase = Phase::Room;
                        self.refresh_peers();
                    }
                    Ok(Err(e)) => self.fail_to_home(format!("Couldn't start a room: {e}")),
                    Err(_) => self.fail_to_home("Couldn't start a room: timed out. Are you online?".into()),
                }
            }
            UiCmd::Join { code } => {
                if self.phase != Phase::Home {
                    return;
                }
                self.phase = Phase::Connecting;
                self.publish();
                let invite = net::parse_invite(&code);
                let code = net::extract_code(&code);
                let attempt = async {
                    let endpoint = net::bind().await?;
                    let code = match &invite {
                        Some(invite) => net::resolve_invite(&endpoint, invite).await?,
                        None => code,
                    };
                    let hello = net::hello(&self.name, &endpoint);
                    let link = net::connect(&endpoint, &code, self.next_conn, hello, self.net_tx.clone()).await?;
                    anyhow::Ok((endpoint, link))
                };
                match timeout(CONNECT_TIMEOUT, attempt).await {
                    Ok(Ok((endpoint, link))) => {
                        self.start_listening(&endpoint, false).await;
                        self.next_conn += 1;
                        self.endpoint = Some(endpoint);
                        self.code = Some(link.code.clone());
                        self.invite = invite;
                        self.connected_to(link, true);
                        self.phase = Phase::Room;
                    }
                    Ok(Err(e)) => self.fail_to_home(format!("Couldn't join: {e}")),
                    Err(_) => self.fail_to_home("Couldn't join: timed out. Is the host still online?".into()),
                }
            }
            UiCmd::OpenFile { path } => self.open_file(path).await,
            UiCmd::RetryFile => {
                if let Some(path) = self.file_path.clone() {
                    self.open_file(path).await;
                } else {
                    self.player_issue = None;
                }
            }
            UiCmd::TogglePlay => {
                if self.state.playing {
                    let position = self.current_position().await;
                    self.submit(Intent::Pause { position }).await;
                } else {
                    self.submit(Intent::Play).await;
                }
            }
            UiCmd::Pause => {
                if self.state.playing {
                    let position = self.current_position().await;
                    self.submit(Intent::Pause { position }).await;
                }
            }
            UiCmd::SeekBy { seconds } => {
                let position = self.state.expected_position(self.host_now()) + seconds;
                self.seek_to(position).await;
            }
            UiCmd::SeekTo { position } => self.seek_to(position).await,
            UiCmd::SetCrop { crop } => {
                if crop != self.crop {
                    self.submit(Intent::SetCrop { crop }).await;
                }
            }
            UiCmd::SetSubScale { scale } => {
                let scale = clean_sub_scale(scale);
                if scale != self.sub_scale {
                    self.submit(Intent::SetSubScale { scale }).await;
                }
            }
            UiCmd::SetName { name } => self.rename(name).await,
            UiCmd::Chat { text } => {
                if let Some(text) = clean_chat(&text) {
                    self.add_chat(self.name.clone(), Some(text.clone()), None, true);
                    self.relay(Msg::Chat { from: self.name.clone(), text }, None);
                }
            }
            UiCmd::SetTrack { kind, id } => {
                if let Some(mpv) = self.mpv.clone()
                    && mpv.set_track(kind, id).await.is_ok()
                {
                    self.tracks = mpv.tracks().await.unwrap_or_default();
                }
            }
            UiCmd::ShareFile { method } => self.share_file(method),
            UiCmd::StopSharing => self.stop_sharing(),
            UiCmd::GetFile { offer_id } => self.get_file(offer_id),
            UiCmd::CancelTransfer { id } => self.cancel_transfer(id),
            UiCmd::SetComfort { comfort } => {
                self.comfort = comfort;
                self.apply_comfort().await;
            }
            UiCmd::React { reaction } => {
                self.add_chat(self.name.clone(), None, Some(reaction), true);
                self.relay(Msg::React { from: self.name.clone(), reaction }, None);
            }
            UiCmd::SetCall { mic, cam, screen } => {
                self.mic = mic;
                self.cam = cam;
                self.screen = screen;
                if self.is_host() {
                    self.refresh_peers();
                } else if let Some(tx) = self.host_tx() {
                    let _ = tx.send(Msg::Call { mic, cam, screen });
                }
            }
            UiCmd::Signal { to, data } => {
                let from_id = self.my_id();
                self.route(Msg::Signal { to, from_id, data });
            }
            UiCmd::Notify { text } => {
                if let Some(text) = clean_chat(&text) {
                    self.osd(&text).await;
                }
            }
            UiCmd::Duck { on } => {
                self.duck = on;
                self.apply_duck();
            }
            UiCmd::ToggleFullscreen => {
                if let Some(mpv) = self.mpv.clone() {
                    let _ = mpv.toggle_fullscreen().await;
                }
            }
            UiCmd::Leave => self.leave().await,
            UiCmd::TestDropHostLink => {
                if let Role::Guest { link: Some(l), .. } = &self.role {
                    l.connection.close(0u32.into(), b"test");
                }
            }
            UiCmd::TestCrash => {
                // Close without HostLeaving: guests must notice on their own.
                self.role = Role::None;
                if let Some(endpoint) = self.endpoint.take() {
                    endpoint.close().await;
                }
                self.leave().await;
            }
        }
    }

    async fn seek_to(&mut self, position: f64) {
        let mut position = position.max(0.0);
        if self.duration > 0.0 {
            position = position.min((self.duration - 1.0).max(0.0));
        }
        self.submit(Intent::Seek { position }).await;
    }

    /// Change this person's display name, live if they're in a room.
    async fn rename(&mut self, name: String) {
        let Some(name) = clean_name(&name) else { return };
        if name == self.name {
            return;
        }
        self.name = name.clone();
        if self.is_host() {
            self.refresh_peers();
        } else if let Some(tx) = self.host_tx() {
            let _ = tx.send(Msg::Rename { name });
        }
    }

    fn add_chat(&mut self, from: String, text: Option<String>, reaction: Option<Reaction>, mine: bool) {
        self.chat.push(ChatLine {
            from,
            text,
            reaction,
            mine,
            at_ms: now_ms(),
        });
        if self.chat.len() > CHAT_KEEP {
            self.chat.remove(0);
        }
    }

    /// Send chat/reactions on: a guest to the host, the host to everyone
    /// except `skip` (the peer it came from).
    fn relay(&self, msg: Msg, skip: Option<u64>) {
        match &self.role {
            Role::Host { peers } => {
                for (id, p) in peers {
                    if Some(*id) != skip {
                        let _ = p.tx.send(msg.clone());
                    }
                }
            }
            _ => {
                if let Some(tx) = self.host_tx() {
                    let _ = tx.send(msg);
                }
            }
        }
    }

    /// Someone else's chat line or reaction arrived: log it and show it on the movie.
    async fn heard(&mut self, from: String, text: Option<String>, reaction: Option<Reaction>) {
        let osd = match (&text, reaction) {
            (Some(t), _) => format!("{from}: {t}"),
            (None, Some(r)) => format!("{from} {}", r.phrase()),
            _ => return,
        };
        self.add_chat(from, text, reaction, false);
        self.osd(&osd).await;
    }

    fn fail_to_home(&mut self, error: String) {
        self.error = Some(error);
        self.phase = Phase::Home;
        self.role = Role::None;
        if let Some(endpoint) = self.endpoint.take() {
            tokio::spawn(async move { endpoint.close().await });
        }
        self.serving.store(false, Ordering::SeqCst);
        self.relay = None;
        self.invite = None;
        self.invite_publisher = None;
        self.departed.clear();
    }

    /// Who takes over if the host leaves: the earliest-joined guest that
    /// can host (0.2.x apps can't), in the host's member list order.
    fn successors(&self, excluding: &str) -> Vec<PeerInfo> {
        self.room_peers
            .iter()
            .filter(|p| !p.is_host && !p.id.is_empty() && !p.code.is_empty() && p.id != excluding)
            .cloned()
            .collect()
    }

    /// Leave the room and close the player. A host hands the room over to
    /// the next person; leaving alone ends it.
    async fn leave(&mut self) {
        if let Role::Host { peers } = &self.role
            && !peers.is_empty()
        {
            let me = self.my_id();
            if let Some(next) = self.successors(&me).first() {
                self.broadcast(Msg::HostLeaving {
                    successor: next.id.clone(),
                });
            }
        }
        self.role = Role::None;
        // Close properly so the others see us leave right away instead of
        // after a network timeout (after a moment, so HostLeaving goes out).
        if let Some(endpoint) = self.endpoint.take() {
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                endpoint.close().await
            });
        }
        self.serving.store(false, Ordering::SeqCst);
        self.relay = None;
        self.code = None;
        self.invite = None;
        self.invite_publisher = None;
        self.phase = Phase::Home;
        self.room_peers.clear();
        self.departed.clear();
        self.state = PlaybackState::default();
        self.clock = ClockSync::default();
        self.crop = Crop::Original;
        self.crop_by = None;
        self.sub_scale = 1.0;
        self.sub_scale_by = None;
        self.chat.clear();
        self.my_offer = None;
        self.offers.clear();
        self.searched_for = None;
        self.found = None;
        // The next room starts without a movie.
        self.file_path = None;
        self.file_name = None;
        self.fingerprint = None;
        self.duration = 0.0;
        self.player_issue = None;
        for t in &mut self.transfers {
            if t.job.take().is_some() {
                t.view.state = TransferState::Cancelled;
            }
        }
        self.reset_player();
        // The call window sets these again when it joins the next call.
        self.mic = false;
        self.cam = false;
        self.screen = false;
        self.duck = false;
    }

    /// Drop any open mpv handle and clear all player-derived state.
    fn reset_player(&mut self) {
        self.mpv = None;
        self.mpv_gen += 1;
        self.mpv_paused = true;
        self.speed = 1.0;
        self.drift_ms = None;
        self.applied_crop = None;
        self.applied_sub_scale = None;
        self.applied_comfort = None;
        self.tracks.clear();
        self.player_fullscreen = false;
    }

    async fn set_crop(&mut self, crop: Crop, by: String, announce: bool) {
        if announce {
            self.osd(&format!("{by} set the picture to {}", crop.label())).await;
        }
        self.crop = crop;
        self.crop_by = Some(by);
        self.apply_crop().await;
    }

    async fn set_sub_scale(&mut self, scale: f64, by: String, announce: bool) {
        let scale = clean_sub_scale(scale);
        if announce {
            self.osd(&format!("{by} set subtitles to {}%", (scale * 100.0).round())).await;
        }
        self.sub_scale = scale;
        self.sub_scale_by = Some(by);
        self.apply_sub_scale().await;
    }

    /// Apply the room's crop to the player if it isn't already. Needs the
    /// video size, which exists only after the first frame is decoded, so
    /// this is retried from the heartbeat until it sticks.
    async fn apply_crop(&mut self) {
        let Some(mpv) = self.mpv.clone() else { return };
        let wanted = (self.mpv_gen, self.crop);
        if self.applied_crop == Some(wanted) {
            return;
        }
        let Ok((w, h, dw, dh)) = mpv.video_size().await else {
            return;
        };
        let geometry = crop_geometry(w, h, dw, dh, self.crop);
        if mpv.set_crop(&geometry).await.is_ok() {
            self.applied_crop = Some(wanted);
        }
    }

    /// Apply the room's subtitle size to the player if it isn't already.
    async fn apply_sub_scale(&mut self) {
        let Some(mpv) = self.mpv.clone() else { return };
        let wanted = (self.mpv_gen, self.sub_scale);
        if self.applied_sub_scale != Some(wanted) && mpv.set_sub_scale(self.sub_scale).await.is_ok() {
            self.applied_sub_scale = Some(wanted);
        }
    }

    /// Apply this person's audio comfort settings to the player.
    async fn apply_comfort(&mut self) {
        let Some(mpv) = self.mpv.clone() else { return };
        let wanted = (self.mpv_gen, self.comfort);
        if self.applied_comfort != Some(wanted) && mpv.set_comfort(self.comfort).await.is_ok() {
            self.applied_comfort = Some(wanted);
        }
    }

    /// Fade the movie down or up. Its own volume setting isn't touched.
    fn apply_duck(&self) {
        if let Some(mpv) = &self.mpv {
            mpv.fade_gain(if self.duck { DUCK_DB } else { 0.0 });
        }
    }

    async fn current_position(&self) -> f64 {
        if let Some(mpv) = &self.mpv
            && let Ok(pos) = mpv.time_pos().await
        {
            return pos;
        }
        self.state.expected_position(self.host_now())
    }

    async fn open_file(&mut self, path: PathBuf) {
        let p = path.clone();
        self.fingerprint = tokio::task::spawn_blocking(move || fingerprint(&p))
            .await
            .ok()
            .and_then(Result::ok);
        self.file_name = path.file_name().map(|n| n.to_string_lossy().into_owned());
        if self.my_offer.is_some() {
            self.stop_sharing(); // the offer was for the previous file
        }
        self.file_path = Some(path.clone());
        self.found = None;
        self.player_issue = None;

        // Replace any previous player. Events are tagged with a generation so
        // the old player's "exited" event doesn't close the new one.
        self.reset_player();
        let generation = self.mpv_gen;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let forward = self.mpv_tx.clone();
        tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                if forward.send((generation, ev)).is_err() {
                    break;
                }
            }
        });

        let start = self.state.expected_position(self.host_now());
        self.quiet_for(3.0);
        match Mpv::launch(&path, start, tx).await {
            Ok(mpv) => {
                let mpv = Arc::new(mpv);
                self.duration = mpv.duration().await.unwrap_or(0.0);
                self.mpv = Some(mpv);
                self.resync().await;
                self.apply_crop().await;
                self.apply_sub_scale().await;
                self.apply_comfort().await;
                self.apply_duck();
            }
            Err(e) => {
                if let Some(launch_err) = e.downcast_ref::<MpvLaunchError>() {
                    self.player_issue = Some(launch_err.issue.clone());
                    self.error = None;
                } else {
                    self.error = Some(e.to_string());
                }
            }
        }
        if self.is_host() {
            self.refresh_peers();
        }
    }

    // ---------------------------------------------------------- intents

    /// Ask for a change. The host applies it; guests forward it to the host.
    async fn submit(&mut self, intent: Intent) {
        if self.is_host() {
            let name = self.name.clone();
            self.apply_intent(intent, name).await;
        } else if let Some(tx) = self.host_tx() {
            let _ = tx.send(Msg::Intent(intent));
            // Let mpv keep whatever the user just did until the host answers.
            self.hold_until = Instant::now() + Duration::from_millis(1500);
        }
    }

    /// Host only: turn an intent into a new authoritative state and broadcast it.
    async fn apply_intent(&mut self, intent: Intent, by: String) {
        let now = now_ms();
        let mut s = self.state.clone();
        match intent {
            Intent::Play => {
                if s.playing {
                    // Someone's player is out of step: resend the current state.
                    self.broadcast(Msg::State(self.state.clone()));
                    return;
                }
                s.playing = true;
                s.anchor_ms = now + PLAY_LEAD_MS;
                s.action = "pressed play".into();
            }
            Intent::Pause { position } => {
                s.playing = false;
                s.position = position.max(0.0);
                s.anchor_ms = now;
                s.action = format!("paused at {}", format_time(position));
            }
            Intent::SetSubScale { scale } => {
                let scale = clean_sub_scale(scale);
                self.broadcast(Msg::SubScale { scale, by: by.clone() });
                self.set_sub_scale(scale, by, true).await;
                return;
            }
            Intent::SetCrop { crop } => {
                self.broadcast(Msg::Crop { crop, by: by.clone() });
                self.set_crop(crop, by, true).await;
                return;
            }
            Intent::Seek { position } => {
                s.position = position.max(0.0);
                s.anchor_ms = if s.playing { now + PLAY_LEAD_MS } else { now };
                s.action = format!("jumped to {}", format_time(position));
            }
        }
        s.version += 1;
        s.by = by;
        self.broadcast(Msg::State(s.clone()));
        self.apply_state(s).await;
    }

    async fn apply_state(&mut self, s: PlaybackState) {
        if s.version < self.state.version {
            return;
        }
        let changed = s.version != self.state.version;
        // A reconnect or a new host resends a state that says "keep going":
        // don't seek for that, let speed nudging close any small gap.
        let host_now = self.host_now();
        let gentle = s.playing == self.state.playing
            && (s.expected_position(host_now) - self.state.expected_position(host_now)).abs() < 0.25;
        self.state = s;
        if gentle {
            self.hold_until = Instant::now();
            self.enforce().await;
            return;
        }
        self.hold_until = Instant::now();
        if changed
            && let (Some(mpv), Some(label)) = (self.mpv.clone(), self.state.label())
        {
            mpv.show_text(&label).await;
        }
        self.resync().await;
    }

    /// Snap the player to the shared state (after a state change or file open).
    async fn resync(&mut self) {
        let Some(mpv) = self.mpv.clone() else { return };
        let host_now = self.host_now();
        if self.state.should_be_paused(host_now)
            && !self.mpv_paused
            && mpv.set_pause(true).await.is_ok()
        {
            self.mpv_paused = true;
            self.last_pause_cmd = Instant::now();
        }
        let target = self.state.expected_position(host_now);
        if let Ok(pos) = mpv.time_pos().await
            && (pos - target).abs() > 0.02
            && mpv.seek(target).await.is_ok()
        {
            self.quiet_for(1.5);
        }
        if self.speed != 1.0 && mpv.set_speed(1.0).await.is_ok() {
            self.speed = 1.0;
        }
        // Unpausing happens in `enforce`, exactly at the scheduled time.
        self.enforce().await;
    }

    // ------------------------------------------------------------- tick

    async fn on_tick(&mut self) {
        self.ticks += 1;
        self.enforce().await;
        if self.ticks.is_multiple_of(3) {
            self.reconnect_step().await;
        }
        if self.ticks.is_multiple_of(5) {
            self.correct_drift().await;
        }
        if self.ticks.is_multiple_of(10) {
            self.heartbeat().await;
        }
    }

    /// Make mpv's paused/playing match the shared state (start on schedule).
    async fn enforce(&mut self) {
        let Some(mpv) = self.mpv.clone() else { return };
        if Instant::now() < self.hold_until {
            return;
        }
        let want_paused = self.state.should_be_paused(self.host_now());
        if want_paused != self.mpv_paused && mpv.set_pause(want_paused).await.is_ok() {
            self.mpv_paused = want_paused;
            self.last_pause_cmd = Instant::now();
            if !want_paused {
                // time-pos is jumpy right after resuming
                self.quiet_for(1.0);
            }
        }
    }

    async fn correct_drift(&mut self) {
        let Some(mpv) = self.mpv.clone() else { return };
        let now = Instant::now();
        if now < self.quiet_until || now < self.hold_until {
            return;
        }
        let Ok(actual) = mpv.time_pos().await else { return };
        let host_now = self.host_now();
        let expected = self.state.expected_position(host_now);
        self.drift_ms = Some((actual - expected) * 1000.0);

        if self.state.should_be_paused(host_now) {
            // Paused: just make sure we're on the same frame.
            if (actual - expected).abs() > 0.25 && mpv.seek(expected).await.is_ok() {
                self.quiet_for(1.5);
            }
            return;
        }
        match correction(actual, expected, self.speed) {
            Correction::None => {}
            Correction::Speed(speed) => {
                if mpv.set_speed(speed).await.is_ok() {
                    self.speed = speed;
                }
            }
            Correction::Seek(target) => {
                // Aim slightly ahead to cover the time the seek itself takes.
                if mpv.seek(target + 0.1).await.is_ok() {
                    self.quiet_for(1.5);
                }
                if mpv.set_speed(1.0).await.is_ok() {
                    self.speed = 1.0;
                }
            }
        }
    }

    async fn heartbeat(&mut self) {
        if let Some(mpv) = self.mpv.clone()
            && self.duration <= 0.0
        {
            self.duration = mpv.duration().await.unwrap_or(0.0);
        }
        self.apply_crop().await;
        self.apply_sub_scale().await;
        self.apply_comfort().await;
        self.expire_transfers();
        self.look_for_host_movie().await;
        // The person may switch tracks in the movie window too (j, #).
        if let Some(mpv) = self.mpv.clone() {
            self.tracks = mpv.tracks().await.unwrap_or_default();
        } else {
            self.tracks.clear();
        }
        if self.is_host() {
            self.prune_silent_peers().await;
            self.announce_departures().await;
            self.refresh_peers();
        } else if let Role::Guest { link: Some(l), .. } = &self.role {
            let _ = l.tx.send(Msg::Ping { t0: now_ms() });
            let _ = l.tx.send(Msg::Status {
                fingerprint: self.fingerprint.clone(),
                drift_ms: self.drift_ms,
            });
            if l.alive.idle() > self.timing.silence || l.alive.quiet() > STUCK {
                // Nothing from the host for a while (or only keepalives from
                // a stuck app): treat it as gone.
                self.host_lost(None);
            }
        }
    }

    // ---------------------------------------------------------------- mpv

    async fn on_mpv(&mut self, generation: u64, ev: MpvEvent) {
        if generation != self.mpv_gen {
            return;
        }
        match ev {
            MpvEvent::Pause(paused) => {
                self.mpv_paused = paused;
                if self.last_pause_cmd.elapsed() < OWN_PAUSE_GRACE {
                    return; // our own command echoing back
                }
                if paused == self.state.should_be_paused(self.host_now()) {
                    return;
                }
                // The user pressed space / clicked in the mpv window.
                if paused {
                    let position = self.current_position().await;
                    self.submit(Intent::Pause { position }).await;
                } else {
                    self.submit(Intent::Play).await;
                }
            }
            MpvEvent::PlaybackRestart => {
                self.apply_crop().await;
                if Instant::now() < self.quiet_until {
                    return; // a seek we made
                }
                let Some(mpv) = self.mpv.clone() else { return };
                let Ok(pos) = mpv.time_pos().await else { return };
                let expected = self.state.expected_position(self.host_now());
                if (pos - expected).abs() > 1.0 {
                    // The user seeked in the mpv window: share it.
                    self.quiet_for(1.5);
                    self.submit(Intent::Seek { position: pos }).await;
                }
            }
            MpvEvent::Fullscreen(on) => self.player_fullscreen = on,
            MpvEvent::SubScale(value) => {
                let scale = clean_sub_scale(value);
                // Only once the room's size is on this player: before that,
                // this is just its own starting value being reported.
                if self.applied_sub_scale != Some((self.mpv_gen, self.sub_scale)) || scale == self.sub_scale {
                    return;
                }
                // The person pressed F/G in the movie window: share it. Take
                // it now, so the player isn't set back while the host answers.
                self.sub_scale = scale;
                self.applied_sub_scale = Some((self.mpv_gen, scale));
                self.submit(Intent::SetSubScale { scale }).await;
            }
            MpvEvent::Exited => {
                self.mpv = None;
                self.drift_ms = None;
                self.player_fullscreen = false;
            }
        }
    }

    // ------------------------------------------------------------ network

    async fn on_net(&mut self, ev: NetEvent) {
        match ev {
            NetEvent::PeerJoined { id, tx, alive } => {
                if let Role::Host { peers } = &mut self.role {
                    peers.insert(
                        id,
                        Peer {
                            tx,
                            name: "Someone".into(),
                            fingerprint: None,
                            drift_ms: None,
                            version: String::new(),
                            id: String::new(),
                            code: String::new(),
                            alive,
                            offer: None,
                            mic: false,
                            cam: false,
                            screen: false,
                        },
                    );
                }
            }
            NetEvent::FromPeer { id, msg } => self.on_peer_msg(id, msg).await,
            NetEvent::PeerLeft { id } => {
                let left = match &mut self.role {
                    Role::Host { peers } => peers.remove(&id),
                    _ => None,
                };
                if let Some(p) = left {
                    self.departed_peer(p.id, p.name).await;
                    self.refresh_peers();
                }
            }
            NetEvent::FromHost { conn, msg } => {
                if !matches!(&self.role, Role::Guest { link: Some(l), .. } if l.conn == conn) {
                    return; // an old connection
                }
                match msg {
                    Msg::Pong { t0, host_ms } => self.clock.add_sample(t0, host_ms, now_ms()),
                    Msg::State(s) => self.apply_state(s).await,
                    Msg::Peers(list) => {
                        if let Some(host) = list.iter().find(|p| p.is_host && !p.invite.is_empty()) {
                            self.invite = Some(host.invite.clone());
                        }
                        self.room_peers = list;
                    }
                    Msg::Crop { crop, by } => {
                        let announce = crop != self.crop;
                        self.set_crop(crop, by, announce).await;
                    }
                    Msg::SubScale { scale, by } => {
                        let announce = clean_sub_scale(scale) != self.sub_scale;
                        self.set_sub_scale(scale, by, announce).await;
                    }
                    Msg::HostLeaving { successor } => self.host_lost(Some(successor)),
                    Msg::Chat { from, text } => {
                        if let Some(text) = clean_chat(&text) {
                            self.heard(from, Some(text), None).await;
                        }
                    }
                    Msg::React { from, reaction } => self.heard(from, None, Some(reaction)).await,
                    Msg::Offers(list) => self.offers = list,
                    msg @ (Msg::FileRequest { .. } | Msg::FileCode { .. } | Msg::FileRefused { .. } | Msg::Signal { .. }) => {
                        self.deliver_local(msg);
                    }
                    _ => {}
                }
            }
            NetEvent::HostLost { conn } => {
                if matches!(&self.role, Role::Guest { link: Some(l), .. } if l.conn == conn) {
                    self.host_lost(None);
                }
            }
            NetEvent::Connected { attempt, result } => {
                let Role::Guest { lost: Some(lost), .. } = &mut self.role else {
                    return;
                };
                if lost.attempting != Some(attempt) {
                    return; // stale, or we left meanwhile
                }
                lost.attempting = None;
                match result {
                    Ok(link) => {
                        let new_host = link.code != lost.old_code;
                        self.connected_to(link, new_host);
                        self.reconnects += 1;
                        self.error = None;
                        self.osd("Reconnected").await;
                    }
                    Err(_) => lost.last_attempt = Instant::now(),
                }
            }
        }
    }

    /// Now talking to the host over `link`.
    fn connected_to(&mut self, link: HostLink, new_host: bool) {
        if new_host {
            // A different Mac's clock: measure afresh, and don't correct
            // drift until the first measurements are in.
            self.clock = ClockSync::default();
            self.quiet_for(2.5);
        }
        for _ in 0..5 {
            let _ = link.tx.send(Msg::Ping { t0: now_ms() });
        }
        let _ = link.tx.send(Msg::Call {
            mic: self.mic,
            cam: self.cam,
            screen: self.screen,
        });
        // Guests never publish the invite (the host does).
        self.invite_publisher = None;
        self.role = Role::Guest {
            link: Some(link),
            lost: None,
        };
    }

    /// The host is gone (or said who takes over). Keep playing; reconnect in
    /// the background.
    fn host_lost(&mut self, successor: Option<String>) {
        let Role::Guest { link, lost } = &mut self.role else {
            return;
        };
        if let Some(l) = link.take() {
            l.connection.close(0u32.into(), b"lost");
            let old_id = self
                .room_peers
                .iter()
                .find(|p| p.is_host)
                .map(|p| p.id.clone())
                .unwrap_or_default();
            *lost = Some(Lost {
                since: Instant::now(),
                old_code: l.code,
                old_id,
                successor,
                attempting: None,
                last_attempt: Instant::now() - Duration::from_secs(60),
            });
        } else if let (Some(l), Some(s)) = (lost.as_mut(), successor) {
            l.successor = Some(s);
        }
    }

    /// While lost: retry the old host, then the successor (or become it).
    async fn reconnect_step(&mut self) {
        let Role::Guest { lost: Some(lost), .. } = &self.role else {
            return;
        };
        if lost.attempting.is_some() || lost.last_attempt.elapsed() < Duration::from_secs(1) {
            return;
        }
        let elapsed = lost.since.elapsed();
        if elapsed > self.timing.give_up {
            self.leave().await;
            self.error = Some("Lost the room: nobody could take over as host.".into());
            return;
        }
        let my_id = self.my_id();
        let mut candidates = self.successors(&lost.old_id);
        let window = self.timing.successor_window;
        let target = match &lost.successor {
            // The host told us who takes over.
            Some(next) if elapsed < window => candidates.iter().find(|p| &p.id == next).cloned(),
            None if elapsed < self.timing.old_host_grace => None, // keep trying the old host for now
            named => {
                // Nobody took over in time (the one named may be gone too):
                // go down the line, the same way on every Mac.
                let start = match named {
                    Some(next) => {
                        candidates.retain(|p| &p.id != next);
                        window
                    }
                    None => self.timing.old_host_grace,
                };
                let i = ((elapsed - start).as_secs_f64() / window.as_secs_f64()) as usize;
                candidates.get(i).cloned()
            }
        };
        let code = match &target {
            Some(p) if p.id == my_id => {
                self.become_host().await;
                return;
            }
            Some(p) => p.code.clone(),
            None if lost.successor.is_none() => lost.old_code.clone(),
            None => return, // named successor isn't in our list yet
        };
        let (Some(endpoint), Role::Guest { lost: Some(lost), .. }) = (self.endpoint.clone(), &mut self.role)
        else {
            return;
        };
        let attempt = self.next_conn;
        self.next_conn += 1;
        lost.attempting = Some(attempt);
        lost.last_attempt = Instant::now();
        let hello = net::hello(&self.name, &endpoint);
        let events = self.net_tx.clone();
        let limit = self.timing.attempt;
        tokio::spawn(async move {
            let result = match timeout(limit, net::connect(&endpoint, &code, attempt, hello, events.clone())).await {
                Ok(Ok(link)) => Ok(link),
                Ok(Err(e)) => Err(e.to_string()),
                Err(_) => Err("timed out".into()),
            };
            let _ = events.send(NetEvent::Connected { attempt, result });
        });
    }

    /// Take over as host, carrying on from where the room is.
    async fn become_host(&mut self) {
        let Some(endpoint) = self.endpoint.clone() else { return };
        // Re-anchor the shared state on this Mac's clock.
        let host_now = self.host_now();
        let mut s = self.state.clone();
        if s.playing {
            let wait = (s.anchor_ms - host_now).max(0.0);
            s.position = s.expected_position(host_now);
            s.anchor_ms = now_ms() + wait;
        } else {
            s.anchor_ms = now_ms();
        }
        s.version += 1;
        s.by = self.name.clone();
        s.action = "is now the host".into();
        self.clock = ClockSync::default();
        self.state = s;
        // Guests dialling us before now were turned away; they retry.
        self.serving.store(true, Ordering::SeqCst);
        self.code = Some(net::code_of(&endpoint));
        // Keep the room's invite working: point it at this Mac now.
        let invite = self.invite.clone().unwrap_or_else(net::new_invite);
        self.publish_invite(invite, false).await;
        self.role = Role::Host {
            peers: HashMap::new(),
        };
        self.departed.clear();
        self.error = None;
        self.refresh_peers();
        self.osd("You're now the host").await;
    }

    /// Host: start pointing `invite` at this Mac. With `wait`, the room falls
    /// back to the long link if the code can't be published in time; without,
    /// it keeps the code and keeps retrying in the background.
    async fn publish_invite(&mut self, invite: String, wait: bool) {
        self.invite_publisher = None;
        self.invite = None;
        let Some(endpoint) = &self.endpoint else { return };
        let Ok((publisher, first)) = net::publish_invite(endpoint, &invite) else { return };
        if wait && !matches!(timeout(INVITE_TIMEOUT, first).await, Ok(Ok(()))) {
            return;
        }
        self.invite_publisher = Some(publisher);
        self.invite = Some(invite);
    }

    /// Host: drop guests we haven't heard from (their connection died quietly).
    async fn prune_silent_peers(&mut self) {
        let timeout = self.timing.peer_timeout;
        let gone: Vec<Peer> = match &mut self.role {
            Role::Host { peers } => {
                let ids: Vec<u64> = peers
                    .iter()
                    .filter(|(_, p)| p.alive.idle() > timeout || p.alive.quiet() > STUCK)
                    .map(|(id, _)| *id)
                    .collect();
                ids.iter().filter_map(|id| peers.remove(id)).collect()
            }
            _ => return,
        };
        for p in gone {
            self.departed_peer(p.id, p.name).await;
        }
    }

    /// Host: a guest's connection is gone. They may be back in a moment (a
    /// network blip), so say they left only if they aren't.
    async fn departed_peer(&mut self, id: String, name: String) {
        if id.is_empty() {
            // An app too old to say who it is: can't tell a return apart.
            self.osd(&format!("{name} left")).await;
        } else {
            self.departed.insert(id, (name, Instant::now()));
        }
    }

    /// Host: announce guests who dropped off and didn't come back.
    async fn announce_departures(&mut self) {
        let gone: Vec<String> = self
            .departed
            .iter()
            .filter(|(_, (_, at))| at.elapsed() > REJOIN_GRACE)
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            if let Some((name, _)) = self.departed.remove(&id) {
                self.osd(&format!("{name} left")).await;
            }
        }
    }

    /// Handle incoming connections on a new endpoint (guests if `host`, and
    /// friends' call relays), and start the call's relay.
    async fn start_listening(&mut self, endpoint: &Endpoint, host: bool) {
        self.serving = Arc::new(AtomicBool::new(host));
        let (others_tx, mut others_rx) = mpsc::unbounded_channel::<iroh::endpoint::Connection>();
        let (relay_tx, relay_rx) = mpsc::unbounded_channel();
        net::listen(endpoint.clone(), self.net_tx.clone(), self.serving.clone(), others_tx);
        // Calls' relay connections to the relay, downloads to the outbox.
        let outbox = self.outbox.clone();
        tokio::spawn(async move {
            while let Some(conn) = others_rx.recv().await {
                if conn.alpn() == net::ALPN_FILE {
                    outbox.accept(conn);
                } else {
                    let _ = relay_tx.send(conn); // dropped if the relay didn't start
                }
            }
        });
        self.relay = match Relay::start(endpoint.clone(), relay_rx).await {
            Ok(r) => Some(r),
            Err(e) => {
                eprintln!("call relay unavailable: {e}");
                None
            }
        };
    }

    /// Guest without a movie: look for the host's file, by exact name, once
    /// per name. Suggests it; opening is the person's choice.
    async fn look_for_host_movie(&mut self) {
        if self.is_host() || self.file_path.is_some() {
            return;
        }
        let Some(name) = self.room_peers.iter().find(|p| p.is_host).and_then(|p| p.file_name.clone())
        else {
            return;
        };
        if self.searched_for.as_deref() == Some(name.as_str()) {
            return;
        }
        self.searched_for = Some(name.clone());
        self.found = tokio::task::spawn_blocking(move || crate::find::find_by_name(&name))
            .await
            .ok()
            .flatten()
            .map(|path| FoundFile {
                folder: crate::find::describe_folder(&path),
                path,
            });
    }


    async fn on_peer_msg(&mut self, id: u64, msg: Msg) {
        let Role::Host { peers } = &mut self.role else {
            return;
        };
        let Some(peer) = peers.get_mut(&id) else {
            return;
        };
        match msg {
            Msg::Hello {
                name,
                version,
                id: peer_id,
                code,
            } => {
                let name = clean_name(&name).unwrap_or_else(|| "Someone".into());
                peer.name = name.clone();
                peer.version = version;
                peer.id = peer_id.clone();
                peer.code = code;
                // Reconnecting after a blip: drop the stale entry for this Mac,
                // and don't announce them (they never really left).
                let mut back = false;
                if !peer_id.is_empty() {
                    let before = peers.len();
                    peers.retain(|other, p| *other == id || p.id != peer_id);
                    let was_departed = self.departed.remove(&peer_id).is_some();
                    back = was_departed || peers.len() != before;
                }
                let Some(peer) = peers.get(&id) else { return };
                let _ = peer.tx.send(Msg::State(self.state.clone()));
                let _ = peer.tx.send(Msg::Crop {
                    crop: self.crop,
                    by: self.crop_by.clone().unwrap_or_default(),
                });
                let _ = peer.tx.send(Msg::SubScale {
                    scale: self.sub_scale,
                    by: self.sub_scale_by.clone().unwrap_or_default(),
                });
                if !back {
                    self.osd(&format!("{name} joined")).await;
                }
                self.refresh_peers();
            }
            Msg::Rename { name } => {
                if let Some(name) = clean_name(&name) {
                    peer.name = name;
                    self.refresh_peers();
                }
            }
            Msg::Ping { t0 } => {
                let _ = peer.tx.send(Msg::Pong {
                    t0,
                    host_ms: now_ms(),
                });
            }
            Msg::Status {
                fingerprint,
                drift_ms,
            } => {
                peer.fingerprint = fingerprint;
                peer.drift_ms = drift_ms;
            }
            Msg::Intent(intent) => {
                let name = peer.name.clone();
                self.apply_intent(intent, name).await;
            }
            // Chat: the host vouches for who sent it.
            Msg::Chat { text, .. } => {
                let from = peer.name.clone();
                if let Some(text) = clean_chat(&text) {
                    self.relay(Msg::Chat { from: from.clone(), text: text.clone() }, Some(id));
                    self.heard(from, Some(text), None).await;
                }
            }
            Msg::Offer(mut offer) => {
                // The host vouches for who offers it.
                offer.from_id = peer.id.clone();
                offer.from = peer.name.clone();
                if !offer.from_id.is_empty() {
                    peer.offer = Some(offer);
                    self.refresh_peers();
                }
            }
            Msg::OfferEnd { .. } => {
                peer.offer = None;
                self.refresh_peers();
            }
            Msg::FileRequest { offer_id, to, direct, .. } => {
                let (from_id, from) = (peer.id.clone(), peer.name.clone());
                if from_id.is_empty() {
                    return;
                }
                self.route(Msg::FileRequest { offer_id, to, from_id, from, direct });
            }
            msg @ (Msg::FileCode { .. } | Msg::FileRefused { .. }) => self.route(msg),
            Msg::Call { mic, cam, screen } => {
                if (peer.mic, peer.cam, peer.screen) != (mic, cam, screen) {
                    peer.mic = mic;
                    peer.cam = cam;
                    peer.screen = screen;
                    self.refresh_peers();
                }
            }
            Msg::Signal { to, data, .. } => {
                // The host vouches for who sent it.
                let from_id = peer.id.clone();
                if !from_id.is_empty() {
                    self.route(Msg::Signal { to, from_id, data });
                }
            }
            Msg::React { reaction, .. } => {
                let from = peer.name.clone();
                self.relay(Msg::React { from: from.clone(), reaction }, Some(id));
                self.heard(from, None, Some(reaction)).await;
            }
            _ => {}
        }
    }

    fn broadcast(&self, msg: Msg) {
        if let Role::Host { peers } = &self.role {
            for p in peers.values() {
                let _ = p.tx.send(msg.clone());
            }
        }
    }

    /// Host only: rebuild the member list and send it to everyone.
    fn refresh_peers(&mut self) {
        let Role::Host { peers } = &self.role else {
            return;
        };
        let (my_id, my_code) = self
            .endpoint
            .as_ref()
            .map(|e| (net::id_of(e), net::code_of(e)))
            .unwrap_or_default();
        let mut list = vec![PeerInfo {
            name: self.name.clone(),
            is_host: true,
            fingerprint: self.fingerprint.clone(),
            drift_ms: self.drift_ms,
            version: net::APP_VERSION.to_string(),
            id: my_id,
            code: my_code,
            file_name: self.file_name.clone(),
            mic: self.mic,
            cam: self.cam,
            screen: self.screen,
            invite: self.invite.clone().unwrap_or_default(),
        }];
        // Join order: this is also the order of succession.
        let mut others: Vec<_> = peers.iter().collect();
        others.sort_by_key(|(id, _)| **id);
        list.extend(others.into_iter().map(|(_, p)| PeerInfo {
            name: p.name.clone(),
            is_host: false,
            fingerprint: p.fingerprint.clone(),
            drift_ms: p.drift_ms,
            version: p.version.clone(),
            id: p.id.clone(),
            code: p.code.clone(),
            file_name: None,
            mic: p.mic,
            cam: p.cam,
            screen: p.screen,
            invite: String::new(),
        }));
        self.room_peers = list.clone();
        self.broadcast(Msg::Peers(list));
        let mut offers: Vec<Offer> = self.my_offer.iter().map(|(o, _)| o.clone()).collect();
        offers.extend(peers.values().filter_map(|p| p.offer.clone()));
        self.offers = offers.clone();
        self.broadcast(Msg::Offers(offers));
    }

    async fn osd(&self, text: &str) {
        if let Some(mpv) = &self.mpv {
            mpv.show_text(text).await;
        }
    }

    // ------------------------------------------------------------ snapshot

    fn publish(&self) {
        if let Some(relay) = &self.relay {
            relay.set_peers(self.room_peers.iter().map(|p| (p.id.as_str(), p.code.as_str())));
        }
        let host = self.room_peers.iter().find(|p| p.is_host);
        let host_fp = host.and_then(|p| p.fingerprint.as_deref());
        let host_version = host.map(|p| p.version.as_str()).unwrap_or_default();
        let status = |fp: &Option<String>| match (fp.as_deref(), host_fp) {
            (None, _) => FileStatus::NoFile,
            (Some(a), Some(b)) if a == b => FileStatus::Match,
            (Some(_), Some(_)) => FileStatus::Mismatch,
            (Some(_), None) => FileStatus::Unknown,
        };
        let me = self.my_id();
        let peers = self
            .room_peers
            .iter()
            .map(|p| PeerRow {
                name: p.name.clone(),
                is_host: p.is_host,
                file: status(&p.fingerprint),
                drift_ms: p.drift_ms,
                version: p.version.clone(),
                outdated: !p.is_host && p.version != host_version,
                id: p.id.clone(),
                mic: p.mic,
                cam: p.cam,
                screen: p.screen,
                iroh: self.relay.as_ref().and_then(|r| r.path(&p.id)),
            })
            .collect();
        let snapshot = Snapshot {
            name: self.name.clone(),
            phase: self.phase,
            is_host: self.is_host(),
            connected: !matches!(self.role, Role::None),
            code: self.code.clone(),
            file_name: self.file_name.clone(),
            player_open: self.mpv.is_some(),
            playing: self.state.playing,
            position: self.state.expected_position(self.host_now()),
            duration: self.duration,
            last_action: self.state.label(),
            peers,
            error: self.error.clone(),
            player_issue: self.player_issue.clone(),
            my_drift_ms: self.drift_ms,
            player_socket: self.mpv.as_ref().map(|m| m.socket().to_path_buf()),
            my_file: status(&self.fingerprint),
            crop: self.crop,
            crop_by: self.crop_by.clone(),
            crop_applied: self.applied_crop == Some((self.mpv_gen, self.crop)),
            sub_scale: self.sub_scale,
            sub_scale_by: self.sub_scale_by.clone(),
            reconnecting: matches!(self.role, Role::Guest { link: None, .. }),
            reconnects: self.reconnects,
            chat: self.chat.clone(),
            tracks: self.tracks.clone(),
            comfort: self.comfort,
            invite_link: self
                .invite
                .as_deref()
                .or(self.code.as_deref())
                .filter(|_| self.is_host())
                .map(net::invite_link),
            offers: self.offers.iter().filter(|o| o.from_id != me).cloned().collect(),
            sharing: self.my_offer.is_some(),
            sharing_method: self.my_offer.as_ref().map(|(o, _)| o.method),
            transfers: self.transfers.iter().map(|t| t.view.clone()).collect(),
            found: self.found.clone(),
            my_id: me,
            mic: self.mic,
            cam: self.cam,
            screen: self.screen,
            player_fullscreen: self.player_fullscreen,
            turn: self.relay.as_ref().map(|r| r.info.clone()),
        };
        // Bounded(1) channel: replace any snapshot the UI hasn't drawn yet.
        let _ = self.ui.force_send(snapshot);
    }
}


