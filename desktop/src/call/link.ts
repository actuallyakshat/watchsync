// One WebRTC peer connection ("link") to a single friend in the room.

import {
  applyEncoding,
  DUO_VIDEO_BITRATE,
  encodingFor,
  MAX_VIDEO_BITRATE,
  MIN_VIDEO_BITRATE,
  preferHardwareVideo,
  richOpus,
  SCREEN_BITRATE,
  SCREEN_FRAMERATE,
  type Size,
} from "./media";

export interface SignalData {
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit | null;
  /** The sender's connection, and the receiver's as the sender knows it. */
  session?: string;
  to_session?: string | null;
  /** "I started over (new settings): start over too." */
  restart?: boolean;
}

/** How a friend's media reaches us: straight, or relayed through iroh. */
export type Path = "direct" | "relay";

export type Kind = "audio" | "video" | "screen" | "screenAudio";
/** The share's tracks: sent only while in use. */
export const SHARE: Kind[] = ["screen", "screenAudio"];
export const mediaOf = (k: Kind): "audio" | "video" => (k === "audio" || k === "screenAudio" ? "audio" : "video");

export interface Remote {
  id: string;
  /** Their audio and camera, as received (tracks may be silent or black). */
  stream: MediaStream;
  /** Their shared screen and its sound (black or silent unless sharing). */
  screen: MediaStream;
  state: RTCPeerConnectionState;
  /** Bumped whenever `stream`'s tracks change, so views can reattach. */
  version: number;
  /** Bumped whenever `screen`'s tracks change (kept apart from `version` so
   * screen-share tracks don't disturb voice playback). */
  screenVersion: number;
  /** The receiver of their audio, for speaking levels. */
  audio: RTCRtpReceiver | null;
}

export type Send = (to: string, data: SignalData) => void;

export const RETRY_MS = 12_000;
/** A path that's gone quiet this long gets looked for anew. WebRTC itself
 * waits about 30 s to call it failed; a blink fixes itself sooner. */
export const RESTART_ICE_MS = 3_000;

export class Link {
  readonly session = randomId();
  /** The other side's connection, once heard from. */
  remoteSession: string | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  /** The only link in the call / the media goes straight between the Macs. */
  private duo = false;
  private direct = false;
  private pc: RTCPeerConnection;
  private makingOffer = false;
  private ignoreOffer = false;
  private stream = new MediaStream();
  private screen = new MediaStream();
  private version = 0;
  private screenVersion = 0;
  private tx: Record<Kind, RTCRtpTransceiver | null> = { audio: null, video: null, screen: null, screenAudio: null };
  /** The other side's first description has been applied (the answering
   * side has adopted the offer's transceivers). */
  private adopted = false;
  private closed = false;
  /** Size messages travel here (both sides create it as channel 0). */
  private channel: RTCDataChannel | null = null;
  /** How big we show them / they show us. */
  private wanted: Size | null = null;
  private theirWant: Size | null = null;
  /** setParameters calls must not overlap. */
  private encoding: Promise<void> = Promise.resolve();
  /** Impolite peers win offer collisions; the polite one rolls back. */
  private polite: boolean;

  constructor(
    private id: string,
    initiator: boolean,
    config: RTCConfiguration,
    private signal: Send,
    private onChange: () => void,
    private local: (k: Kind) => MediaStreamTrack | null,
    private retryAfter: number,
    private restart: (wait: number) => void,
  ) {
    this.polite = !initiator;
    this.pc = new RTCPeerConnection(config);
    this.pc.onicecandidate = ({ candidate }) => this.send_({ candidate: candidate?.toJSON() ?? null });
    this.pc.onnegotiationneeded = () => void this.offer();
    this.pc.ontrack = ({ track, transceiver }) => {
      // The first audio and video are the voice and camera, any later ones a
      // screen share (both sides see transceivers in the same, m-line order).
      const same = this.pc.getTransceivers().filter((t) => t.receiver.track.kind === track.kind);
      const into = transceiver && same.indexOf(transceiver) > 0 ? this.screen : this.stream;
      let changed = false;
      for (const t of into.getTracks()) {
        if (t.kind === track.kind && t !== track) {
          into.removeTrack(t);
          changed = true;
        }
      }
      if (!into.getTracks().includes(track)) {
        into.addTrack(track);
        changed = true;
      }
      if (changed) {
        if (into === this.screen) this.screenVersion++;
        else this.version++;
        this.onChange();
      }
    };
    this.pc.onconnectionstatechange = () => {
      // A network change (Wi-Fi to Ethernet, a VPN) can break the path:
      // look for a new one rather than give up.
      clearTimeout(this.quiet);
      if (this.pc.connectionState === "failed" && !this.closed) this.pc.restartIce();
      if (this.pc.connectionState === "disconnected") {
        this.quiet = setTimeout(() => {
          if (!this.closed && this.pc.connectionState === "disconnected") this.pc.restartIce();
        }, RESTART_ICE_MS);
      }
      if (this.pc.connectionState === "connected") this.retryAfter = RETRY_MS;
      this.onChange();
    };
    if (initiator) {
      for (const kind of ["audio", "video"] as Kind[]) {
        const t = this.pc.addTransceiver(kind, { direction: "sendrecv" });
        this.tx[kind] = t;
        void this.send(kind, this.local(kind));
      }
      for (const kind of SHARE) {
        this.tx[kind] = this.pc.addTransceiver(mediaOf(kind), { direction: this.local(kind) ? "sendrecv" : "recvonly" });
        void this.send(kind, this.local(kind));
      }
      preferHardwareVideo(this.tx.video);
      preferHardwareVideo(this.tx.screen);
      this.openChannel();
      this.adopted = true;
    }
  }

  setDuo(duo: boolean) {
    if (duo === this.duo) return;
    this.duo = duo;
    if (this.tx.video?.sender.track) this.encode();
  }

  private setDirect(direct: boolean) {
    if (direct === this.direct) return;
    this.direct = direct;
    if (this.tx.video?.sender.track) this.encode();
  }

  want(size: Size) {
    if (this.wanted && this.wanted.w === size.w && this.wanted.h === size.h) return;
    this.wanted = size;
    this.tell();
  }

  private openChannel() {
    if (this.channel || typeof this.pc.createDataChannel !== "function") return;
    try {
      const c = this.pc.createDataChannel("watchsync", { negotiated: true, id: 0 });
      c.onopen = () => this.tell();
      c.onmessage = (e) => {
        try {
          const m = JSON.parse(String(e.data));
          if (m && Number.isFinite(m.want?.w) && Number.isFinite(m.want?.h)) {
            this.theirWant = { w: m.want.w, h: m.want.h };
            this.encode();
          }
        } catch {
          // Not ours.
        }
      };
      this.channel = c;
    } catch (e) {
      console.warn("no size channel to", this.id, e);
    }
  }

  private tell() {
    if (this.wanted && this.channel?.readyState === "open") this.channel.send(JSON.stringify({ want: this.wanted }));
  }

  /** Match what we send to how big they show it. */
  private encode() {
    const sender = this.tx.video?.sender;
    if (!sender || this.closed) return;
    this.encoding = this.encoding
      .then(async () => {
        if (this.closed) return;
        const settings = sender.track?.getSettings?.();
        const src = settings?.width && settings?.height ? { w: settings.width, h: settings.height } : null;
        const e = encodingFor(src, this.theirWant, this.duo && this.direct ? DUO_VIDEO_BITRATE : MAX_VIDEO_BITRATE);
        await applyEncoding(
          sender,
          { active: e.active, scaleResolutionDownBy: e.scale, maxBitrate: e.maxBitrate, maxFramerate: 30 },
          { scaleResolutionDownBy: e.scale, maxBitrate: e.active ? e.maxBitrate : MIN_VIDEO_BITRATE, maxFramerate: 30 },
        );
      })
      .catch((err) => console.warn("couldn't set video quality for", this.id, err));
  }

  async path(): Promise<Path | null> {
    if (this.closed || typeof this.pc.getStats !== "function") return null;
    try {
      const stats = await this.pc.getStats();
      let pairId: string | undefined;
      stats.forEach((s) => {
        if (s.type === "transport" && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      });
      let pair: { localCandidateId?: string } | undefined;
      stats.forEach((s) => {
        if (s.type !== "candidate-pair") return;
        if (pairId ? s.id === pairId : s.nominated && s.state === "succeeded") pair = s;
      });
      if (!pair?.localCandidateId) return null;
      const path = stats.get(pair.localCandidateId)?.candidateType === "relay" ? "relay" : "direct";
      this.setDirect(path === "direct");
      return path;
    } catch {
      return null;
    }
  }

  view(): Remote {
    return {
      id: this.id,
      stream: this.stream,
      screen: this.screen,
      state: this.pc.connectionState,
      version: this.version,
      screenVersion: this.screenVersion,
      audio: this.tx.audio?.receiver ?? null,
    };
  }

  async send(kind: Kind, track: MediaStreamTrack | null) {
    if (this.closed) return;
    const isShare = SHARE.includes(kind);
    if (isShare && track !== null && !this.tx[kind]) this.shareDirection(kind, true);
    const t = this.tx[kind];
    if (!t) return; // adopted later, with the current track
    try {
      // Attach or clear the track before changing transceiver direction, so
      // negotiationneeded fires with the new track already in place.
      await t.sender.replaceTrack(track);
      if (this.closed || this.local(kind) !== track) return;
      if (isShare) this.shareDirection(kind, track !== null);
      if (kind === "audio" && track) this.prioritiseVoice();
      if (kind === "video" && track) this.encode();
      if (kind === "screen" && track) this.encodeScreen();
    } catch (e) {
      console.warn("couldn't switch the call's", kind, e);
    }
  }

  /** Send the share only while sharing (see mesh.ts). */
  private shareDirection(kind: Kind, sharing: boolean) {
    let t = this.tx[kind];
    if (!t) {
      // Connected to an app that offered no transceiver for it (older, or
      // the offer hasn't arrived yet): add one when there's something to send.
      if (!sharing || !this.adopted) return;
      t = this.tx[kind] = this.pc.addTransceiver(mediaOf(kind), { direction: "sendrecv" });
      if (kind === "screen") preferHardwareVideo(t);
      return;
    }
    const want: RTCRtpTransceiverDirection = sharing ? "sendrecv" : "recvonly";
    if (t.direction !== want) t.direction = want; // renegotiates
  }

  /** When there isn't room for everything, the voice goes first. */
  private prioritiseVoice() {
    const sender = this.tx.audio?.sender;
    if (!sender || this.closed) return;
    this.encoding = this.encoding
      .then(() => (this.closed ? undefined : applyEncoding(sender, { priority: "high", networkPriority: "high" }, {})))
      .catch(() => {}); // not in this WebKit: as before
  }

  /** Text on a shared screen stays sharp; motion may get choppy. */
  private encodeScreen() {
    const sender = this.tx.screen?.sender;
    if (!sender || this.closed) return;
    this.encoding = this.encoding
      .then(async () => {
        if (this.closed) return;
        await applyEncoding(
          sender,
          { active: true, scaleResolutionDownBy: 1, maxBitrate: SCREEN_BITRATE, maxFramerate: SCREEN_FRAMERATE },
          { maxBitrate: SCREEN_BITRATE },
          "maintain-resolution",
        );
      })
      .catch((err) => console.warn("couldn't set screen quality for", this.id, err));
  }

  async onSignal({ description, candidate, session, to_session }: SignalData) {
    if (this.closed) return;
    // Meant for a connection of ours that's been replaced, or from one of
    // theirs that has been.
    if (to_session && to_session !== this.session) return;
    if (session && this.remoteSession && session !== this.remoteSession) return;
    if (session) this.remoteSession = session;
    try {
      if (description) {
        const collision =
          description.type === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
        this.ignoreOffer = !this.polite && collision;
        if (this.ignoreOffer) return;
        await this.pc.setRemoteDescription(description.sdp ? { ...description, sdp: richOpus(description.sdp) } : description);
        if (description.type === "offer") {
          this.adopt();
          this.adopted = true;
          await this.pc.setLocalDescription();
          this.send_({ description: this.pc.localDescription!.toJSON() });
        }
      } else if (candidate !== undefined) {
        try {
          await this.pc.addIceCandidate(candidate ?? undefined);
        } catch (e) {
          if (!this.ignoreOffer) throw e;
        }
      }
    } catch (e) {
      console.warn("call signalling with", this.id, "failed", e);
    }
  }

  close() {
    this.closed = true;
    if (this.watchdog) clearTimeout(this.watchdog);
    clearTimeout(this.quiet);
    if (this.channel) this.channel.onopen = this.channel.onmessage = null;
    this.channel?.close();
    this.pc.onicecandidate = this.pc.onnegotiationneeded = this.pc.ontrack = this.pc.onconnectionstatechange = null;
    this.pc.close();
  }

  private async offer() {
    if (this.closed) return;
    try {
      this.makingOffer = true;
      await this.pc.setLocalDescription();
      this.send_({ description: this.pc.localDescription!.toJSON() });
      // The offering side owns retries, so the two never start over at once.
      if (!this.polite) this.armWatchdog();
    } catch (e) {
      console.warn("call offer to", this.id, "failed", e);
    } finally {
      this.makingOffer = false;
    }
  }

  private send_(data: SignalData) {
    this.signal(this.id, { ...data, session: this.session, to_session: this.remoteSession });
  }

  private armWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (!this.closed && this.pc.connectionState !== "connected") this.restart(this.retryAfter);
    }, this.retryAfter);
  }

  /** The answering side: use the transceivers the offer created (the first
   * video one for the camera, the second for a shared screen). */
  private adopt() {
    for (const t of this.pc.getTransceivers()) {
      const media = t.receiver.track.kind;
      if (media !== "audio" && media !== "video") continue;
      if (Object.values(this.tx).includes(t)) continue;
      const kind: Kind = media === "audio" ? (this.tx.audio ? "screenAudio" : "audio") : this.tx.video ? "screen" : "video";
      if (this.tx[kind]) continue;
      this.tx[kind] = t;
      t.direction = SHARE.includes(kind) && !this.local(kind) ? "recvonly" : "sendrecv";
      if (media === "video") preferHardwareVideo(t);
      void this.send(kind, this.local(kind));
    }
    // Sharing with an app whose offer had no transceiver for it: add ours.
    for (const kind of SHARE) {
      if (!this.tx[kind] && this.local(kind)) {
        this.adopted = true;
        void this.send(kind, this.local(kind));
      }
    }
    // The offer carries the size channel's m-line by now.
    this.openChannel();
  }
}

function randomId(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
