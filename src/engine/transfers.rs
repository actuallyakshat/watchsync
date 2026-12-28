//! File sharing, message routing, and transfer lifecycle methods on [`Engine`].

use super::*;
use crate::share::{Progress, Running};

pub(super) struct Transfer {
    pub(super) view: TransferView,
    pub(super) offer_id: String,
    /// Receiver: the offer, to verify what arrives. Sender: requester's id.
    pub(super) offer: Option<Offer>,
    pub(super) requester_id: String,
    /// Stops the transfer when dropped.
    pub(super) job: Option<Running>,
    pub(super) created: Instant,
}

impl Transfer {
    pub(super) fn is_active(&self) -> bool {
        matches!(self.view.state, TransferState::Waiting | TransferState::Running)
    }

    pub(super) fn is_waiting(&self) -> bool {
        self.view.state == TransferState::Waiting
    }
}

impl Engine {
    // ---------------------------------------------------------------- files

    pub(super) fn my_id(&self) -> String {
        self.endpoint.as_ref().map(net::id_of).unwrap_or_default()
    }

    /// Deliver a message addressed to this Mac.
    pub(super) fn deliver_local(&mut self, msg: Msg) {
        match msg {
            Msg::Signal { from_id, data, .. } => {
                if let Some(signals) = &self.options.signals {
                    let _ = signals.try_send(SignalIn { from: from_id, data });
                }
            }
            Msg::FileRequest { offer_id, from_id, from, direct, .. } => {
                self.serve_request(offer_id, from_id, from, direct)
            }
            Msg::FileCode { offer_id, code, .. } => self.start_download(offer_id, code),
            Msg::FileRefused { offer_id, reason, .. } => self.refused(&offer_id, reason),
            _ => {}
        }
    }

    /// Send a message to whoever it's addressed to (`to` = endpoint id):
    /// the host delivers it; guests hand everything to the host.
    pub(super) fn route(&mut self, msg: Msg) {
        let to = match &msg {
            Msg::FileRequest { to, .. }
            | Msg::FileCode { to, .. }
            | Msg::FileRefused { to, .. }
            | Msg::Signal { to, .. } => to.clone(),
            _ => return,
        };
        if to == self.my_id() {
            self.deliver_local(msg);
            return;
        }
        match &self.role {
            Role::Host { peers } => {
                if let Some(p) = peers.values().find(|p| p.id == to) {
                    let _ = p.tx.send(msg);
                }
            }
            _ => {
                if let Some(tx) = self.host_tx() {
                    let _ = tx.send(msg);
                }
            }
        }
    }

    /// Offer the open movie to the room.
    pub(super) fn share_file(&mut self, method: Method) {
        let (Some(path), Some(fingerprint)) = (self.file_path.clone(), self.fingerprint.clone()) else {
            self.error = Some("Choose your movie first, then share it.".into());
            return;
        };
        let Ok(offer_id) = share::random_hex(8) else { return };
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let offer = Offer {
            offer_id,
            from_id: self.my_id(),
            from: self.name.clone(),
            name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            size,
            fingerprint,
            method,
        };
        if self.my_offer.is_some() {
            self.stop_sharing(); // switching how it's sent
        }
        self.my_offer = Some((offer.clone(), path));
        if self.is_host() {
            self.refresh_peers();
        } else if let Some(tx) = self.host_tx() {
            let _ = tx.send(Msg::Offer(offer));
        }
    }

    pub(super) fn stop_sharing(&mut self) {
        let Some((offer, _)) = self.my_offer.take() else { return };
        // Sends nobody has connected to yet stop; ones in progress finish.
        for t in &mut self.transfers {
            if t.view.direction == Direction::Send && t.is_waiting() {
                t.job = None;
                t.view.state = TransferState::Cancelled;
            }
        }
        if self.is_host() {
            self.refresh_peers();
        } else if let Some(tx) = self.host_tx() {
            let _ = tx.send(Msg::OfferEnd { offer_id: offer.offer_id });
        }
    }

    fn add_transfer(&mut self, direction: Direction, peer: String, offer: &Offer) -> u64 {
        let id = self.next_transfer;
        self.next_transfer += 1;
        self.transfers.push(Transfer {
            view: TransferView {
                id,
                direction,
                peer,
                file: offer.name.clone(),
                size: offer.size,
                progress: Progress::default(),
                state: TransferState::Waiting,
                message: None,
                path: None,
            },
            offer_id: offer.offer_id.clone(),
            offer: Some(offer.clone()),
            requester_id: String::new(),
            job: None,
            created: Instant::now(),
        });
        id
    }

    fn fail(&mut self, id: u64, message: impl Into<String>) {
        if let Some(t) = self.transfers.iter_mut().find(|t| t.view.id == id) {
            t.job = None;
            t.view.state = TransferState::Failed;
            t.view.message = Some(message.into());
        }
    }

    /// Ask the offerer to send their copy.
    pub(super) fn get_file(&mut self, offer_id: String) {
        let Some(offer) = self.offers.iter().find(|o| o.offer_id == offer_id).cloned() else {
            self.error = Some("That copy isn't on offer anymore.".into());
            return;
        };
        if offer.method == Method::Croc && !share::is_installed() {
            self.error = Some("Receiving movies needs croc. Install it with: brew install croc".into());
            return;
        }
        let busy = self.transfers.iter().any(|t| {
            t.offer_id == offer_id
                && t.view.direction == Direction::Receive
                && (t.is_active() || t.view.state == TransferState::Checking)
        });
        if busy {
            return;
        }
        let dir = self.options.downloads.clone();
        let _ = std::fs::create_dir_all(&dir);
        if let Some(free) = share::free_space(&dir)
            && free < offer.size + 200 * 1024 * 1024
        {
            self.error = Some(format!(
                "Not enough space in {} for {}.",
                dir.display(),
                offer.name
            ));
            return;
        }
        self.add_transfer(Direction::Receive, offer.from.clone(), &offer);
        self.route(Msg::FileRequest {
            offer_id,
            to: offer.from_id.clone(),
            from_id: self.my_id(),
            from: self.name.clone(),
            direct: true,
        });
    }

    /// Someone asked for our offered copy: let them in (direct), or start a
    /// croc session just for them.
    fn serve_request(&mut self, offer_id: String, requester_id: String, requester: String, direct: bool) {
        let refuse = |e: &mut Self, reason: &str| {
            e.route(Msg::FileRefused {
                offer_id: offer_id.clone(),
                to: requester_id.clone(),
                reason: reason.into(),
            })
        };
        // Only ever the file we offered: requests name an offer, never a path.
        let Some((offer, path)) = self.my_offer.clone().filter(|(o, _)| o.offer_id == offer_id) else {
            return refuse(self, "isn't sharing that copy anymore");
        };
        match offer.method {
            Method::Croc if !share::is_installed() => {
                return refuse(self, "needs croc installed to send (brew install croc)");
            }
            Method::Direct if !direct => {
                return refuse(self, "is sending directly, which needs the newest WatchSync. Update yours (or ask the host to)");
            }
            _ => {}
        }
        if !path.is_file() {
            return refuse(self, "doesn't have the movie file anymore");
        }
        if self
            .transfers
            .iter()
            .any(|t| t.view.direction == Direction::Send && t.requester_id == requester_id && t.is_active())
        {
            return; // already sending to them
        }
        if self.transfers.iter().filter(|t| t.view.direction == Direction::Send && t.is_active()).count() >= MAX_SENDS {
            return refuse(self, "is already sending to a few people. Try again in a bit");
        }
        let id = self.add_transfer(Direction::Send, requester.clone(), &offer);
        let started = match offer.method {
            Method::Direct => {
                let job = self.outbox.allow(id, &requester_id, &offer_id, &path, offer.size, self.share_tx.clone());
                Ok((Running::Direct(job), net::DIRECT_CODE.to_string()))
            }
            Method::Croc => share::new_code().and_then(|code| {
                let croc = share::start(id, share::Job::Send { file: &path }, &code, self.share_tx.clone())?;
                Ok((Running::Croc(croc), code))
            }),
        };
        match started {
            Ok((job, code)) => {
                if let Some(t) = self.transfers.iter_mut().find(|t| t.view.id == id) {
                    t.job = Some(job);
                    t.requester_id = requester_id.clone();
                }
                self.route(Msg::FileCode {
                    offer_id,
                    to: requester_id,
                    code,
                });
            }
            Err(e) => {
                self.fail(id, e.to_string());
                refuse(self, "couldn't start sending");
            }
        }
    }

    /// The sender said go: start receiving.
    fn start_download(&mut self, offer_id: String, code: String) {
        let Some(t) = self.transfers.iter_mut().find(|t| {
            t.offer_id == offer_id
                && t.view.direction == Direction::Receive
                && t.is_waiting()
                && t.job.is_none()
        }) else {
            return;
        };
        let id = t.view.id;
        let Some(offer) = t.offer.clone() else { return };
        let into = self.options.downloads.clone();
        let started = if offer.method == Method::Direct && code == net::DIRECT_CODE {
            self.receive_direct(id, &offer).map(Running::Direct)
        } else {
            share::start(id, share::Job::Receive { into: &into }, &code, self.share_tx.clone()).map(Running::Croc)
        };
        match started {
            Ok(job) => {
                if let Some(t) = self.transfers.iter_mut().find(|t| t.view.id == id) {
                    t.job = Some(job);
                }
            }
            Err(e) => self.fail(id, e.to_string()),
        }
    }

    /// Connect to the offerer's Mac and download their copy.
    fn receive_direct(&self, id: u64, offer: &Offer) -> anyhow::Result<share::Direct> {
        let endpoint = self.endpoint.clone().ok_or_else(|| anyhow::anyhow!("not in a room"))?;
        let name = share::safe_file_name(&offer.name).ok_or_else(|| anyhow::anyhow!("the file name wasn't usable"))?;
        // Their address code (relay and direct addresses) from the room
        // list, else just their id (iroh looks the rest up).
        let addr = self
            .room_peers
            .iter()
            .find(|p| p.id == offer.from_id && !p.code.is_empty())
            .and_then(|p| net::decode_code(&p.code).ok())
            .or_else(|| offer.from_id.parse::<iroh::EndpointId>().ok().map(iroh::EndpointAddr::from))
            .ok_or_else(|| anyhow::anyhow!("couldn't find their Mac"))?;
        let downloads = &self.options.downloads;
        std::fs::create_dir_all(downloads)?;
        Ok(share::receive(
            id,
            endpoint,
            addr,
            offer.offer_id.clone(),
            offer.size,
            share::partial_path(downloads, &name, &offer.fingerprint),
            downloads.join(&name),
            self.share_tx.clone(),
        ))
    }

    fn refused(&mut self, offer_id: &str, reason: String) {
        let ids: Vec<(u64, String)> = self
            .transfers
            .iter()
            .filter(|t| t.offer_id == offer_id && t.view.direction == Direction::Receive && t.is_waiting())
            .map(|t| (t.view.id, t.view.peer.clone()))
            .collect();
        for (id, who) in ids {
            self.fail(id, format!("{who} {reason}"));
        }
    }

    /// Stop sends nobody connected to, and requests nobody answered.
    pub(super) fn expire_transfers(&mut self) {
        let (send_limit, ask_limit) = (self.options.send_start_timeout, self.options.request_timeout);
        for t in &mut self.transfers {
            if !t.is_waiting() {
                continue;
            }
            let age = t.created.elapsed();
            let expired = match t.view.direction {
                Direction::Send => age > send_limit,
                Direction::Receive => age > if t.job.is_some() { send_limit } else { ask_limit },
            };
            if expired {
                t.view.state = TransferState::Failed;
                t.view.message = Some(match t.view.direction {
                    Direction::Send => format!("{} didn't connect", t.view.peer),
                    Direction::Receive if t.job.is_some() => format!("Couldn't connect to {}", t.view.peer),
                    Direction::Receive => format!("{}'s app didn't answer", t.view.peer),
                });
                t.job = None;
            }
        }
    }

    pub(super) async fn on_transfer(&mut self, id: u64, ev: TransferEvent) {
        let Some(t) = self.transfers.iter_mut().find(|t| t.view.id == id) else { return };
        if matches!(t.view.state, TransferState::Cancelled | TransferState::Failed | TransferState::Done) {
            return;
        }
        match ev {
            TransferEvent::Started => t.view.state = TransferState::Running,
            TransferEvent::Progress(p) => {
                t.view.state = TransferState::Running;
                t.view.progress = p;
            }
            TransferEvent::Finished(Err(e)) => {
                t.job = None;
                t.view.state = TransferState::Failed;
                t.view.message = Some(e);
            }
            TransferEvent::Finished(Ok(())) => {
                t.job = None;
                if t.view.direction == Direction::Send {
                    t.view.state = TransferState::Done;
                    return;
                }
                // Received: check it's exactly the offered copy off the engine
                // loop so `Checking` is published immediately and ticks keep running.
                let offer = t.offer.clone();
                t.view.state = TransferState::Checking;
                let Some(offer) = offer else { return };
                let Some(name) = share::safe_file_name(&offer.name) else {
                    return self.fail(id, "the file name wasn't usable");
                };
                let path = self.options.downloads.join(name);
                let expected = offer.fingerprint;
                let bg_tx = self.bg_tx.clone();
                tokio::spawn(async move {
                    let p = path.clone();
                    let fp = tokio::task::spawn_blocking(move || fingerprint(&p))
                        .await
                        .ok()
                        .and_then(Result::ok);
                    let _ = bg_tx.send(BgEvent::Checked {
                        id,
                        path,
                        expected,
                        fingerprint: fp,
                    });
                });
            }
        }
    }

    pub(super) async fn on_checked(&mut self, id: u64, path: PathBuf, expected: String, fp: Option<String>) {
        if !self.transfers.iter().any(|t| t.view.id == id && t.view.state == TransferState::Checking) {
            return;
        }
        if fp.as_deref() != Some(expected.as_str()) {
            return self.fail(id, "the file that arrived doesn't match the offered copy");
        }
        if let Some(t) = self.transfers.iter_mut().find(|t| t.view.id == id) {
            t.view.state = TransferState::Done;
            t.view.progress.percent = 100;
            t.view.path = Some(path.clone());
        }
        // Use it now, unless already watching a matching copy.
        if self.fingerprint.as_deref() != Some(expected.as_str()) {
            self.open_file(path).await;
        }
    }

    pub(super) fn cancel_transfer(&mut self, id: u64) {
        if let Some(t) = self.transfers.iter_mut().find(|t| t.view.id == id)
            && t.is_active()
        {
            t.job = None; // stops it (and its caffeinate)
            t.view.state = TransferState::Cancelled;
            // Cancelling means "don't want it": don't leave gigabytes
            // in a hidden partial file. (A failed download keeps it,
            // to resume.)
            if t.view.direction == Direction::Receive
                && let Some(o) = t.offer.as_ref().filter(|o| o.method == Method::Direct)
                && let Some(name) = share::safe_file_name(&o.name)
            {
                let _ = std::fs::remove_file(share::partial_path(&self.options.downloads, &name, &o.fingerprint));
            }
        }
    }

}
