// The call's media: one RTCPeerConnection to every other person in the room
// (a mesh; fine for the 2–4 people WatchSync calls are for). Signalling
// (offers, answers, ICE candidates) travels through the engine and the
// room's host; the media goes straight between Macs.
//
// Negotiation follows the "perfect negotiation" pattern, so either side may
// renegotiate at any time without glare. Whoever has the lower endpoint id
// creates the audio and video transceivers; the other side adopts the ones
// that arrive with the first offer. Turning the mic or camera on or off only
// swaps the track on an existing transceiver, so it never renegotiates.
//
// Two more carry a screen share: the second video one the screen, the second
// audio one its sound. They stay receive-only until used: older apps take
// any second video for the camera (or second audio for the voice), so they
// send only while someone is sharing. Starting or stopping renegotiates.
//
// The call must outlive the room's own trouble: a guest's connection blinking
// or the host handing over briefly shortens the member list, but the media
// path is direct and fine. So a person missing from the list is hung up on
// only after a grace period. Each connection has a session id, so an offer
// from a replaced connection (the other side reloaded, or gave up and
// started over) replaces ours too, and stale answers and candidates are
// dropped. The side that offers retries if a connection never comes up
// (an offer lost while the room had no host).

import { Link, RETRY_MS, type Kind, type Path, type Remote, type Send, type SignalData } from "./link";
import { ICE_SERVERS, roundSize, type Size } from "./media";

export { RESTART_ICE_MS, RETRY_MS, type Kind, type Path, type Remote, type SignalData } from "./link";
export {
  DUO_VIDEO_BITRATE,
  encodingFor,
  ICE_SERVERS,
  MAX_VIDEO_BITRATE,
  MIN_VIDEO_BITRATE,
  richOpus,
  roundSize,
  SCREEN_BITRATE,
  SCREEN_FRAMERATE,
  VOICE_BITRATE,
  type Size,
} from "./media";

/** Someone missing from the room list this long is hung up on. */
export const GRACE_MS = 45_000;
/** Longest wait between retries for someone who never answers (an older app). */
export const MAX_RETRY_MS = 120_000;
/** Signals kept while we don't know our own id yet (the window is starting). */
const EARLY_SIGNALS = 100;

/** Key-order-independent JSON string for comparing RTCConfiguration values. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export class Mesh {
  private links = new Map<string, Link>();
  private tracks: Record<Kind, MediaStreamTrack | null> = { audio: null, video: null, screen: null, screenAudio: null };
  private leaving = new Map<string, ReturnType<typeof setTimeout>>();
  /** How big each person is shown. Outlives their connection, so a new one
   * (after a network change) asks for the same. */
  private wanted = new Map<string, Size>();
  private early: [string, SignalData][] = [];
  /** Signals are handled one at a time, in order: a candidate must not
   * overtake the offer it belongs to. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private myId: string,
    private signal: Send,
    private onChange: () => void,
    private config: RTCConfiguration = { iceServers: ICE_SERVERS },
  ) {}

  /** ICE servers and policy for connections. Changing them starts every
   * connection over (the other side is told to, too). */
  setConfig(config: RTCConfiguration) {
    if (canonicalJson(config) === canonicalJson(this.config)) return;
    this.config = config;
    for (const id of [...this.links.keys()]) {
      this.links.get(id)!.close();
      this.links.delete(id);
      const fresh = this.link(id);
      // The offering side's fresh offer tells the other side; the answering
      // side has to ask.
      if (!(this.myId < id)) this.signal(id, { restart: true, session: fresh.session });
    }
    this.onChange();
  }

  /** How each friend's media gets here, as far as WebRTC says. */
  async paths(): Promise<Map<string, Path | null>> {
    const out = new Map<string, Path | null>();
    await Promise.all([...this.links].map(async ([id, l]) => out.set(id, await l.path())));
    return out;
  }

  /** A new room (or none): drop every connection made as the old self. */
  setMyId(id: string) {
    if (id === this.myId) return;
    this.closeLinks();
    this.myId = id;
    const early = this.early;
    this.early = [];
    for (const [from, data] of early) void this.onSignal(from, data);
  }

  /** Keep a connection to these people (endpoint ids); hang up on the rest
   * once they've been gone for the grace period. */
  sync(ids: string[]) {
    if (!this.myId) return;
    const wanted = new Set(ids.filter((id) => id && id !== this.myId));
    for (const id of this.links.keys()) {
      if (wanted.has(id) || this.leaving.has(id)) continue;
      this.leaving.set(
        id,
        setTimeout(() => {
          this.leaving.delete(id);
          this.links.get(id)?.close();
          this.links.delete(id);
          this.wanted.delete(id);
          this.setDuo();
          this.onChange();
        }, GRACE_MS),
      );
    }
    for (const id of wanted) {
      const timer = this.leaving.get(id);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.leaving.delete(id);
      }
      this.link(id);
    }
    this.onChange();
  }

  onSignal(from: string, data: SignalData): Promise<void> {
    this.chain = this.chain.then(() => this.handle(from, data)).catch((e) => console.warn("call signal failed", e));
    return this.chain;
  }

  private async handle(from: string, data: SignalData) {
    if (!from || from === this.myId) return;
    if (!this.myId) {
      if (this.early.length < EARLY_SIGNALS) this.early.push([from, data]);
      return;
    }
    let link = this.link(from);
    if (data.restart) {
      link.close();
      this.links.delete(from);
      this.link(from);
      this.onChange();
      return;
    }
    // Their side started a new connection: start ours over to match.
    if (data.description?.type === "offer" && data.session && link.remoteSession && data.session !== link.remoteSession) {
      link.close();
      this.links.delete(from);
      link = this.link(from);
    }
    await link.onSignal(data);
  }

  /** How big we're showing this person's video, in device pixels (0×0:
   * not at all). They scale what they send to match. */
  setWanted(id: string, size: Size) {
    const want = roundSize(size);
    this.wanted.set(id, want);
    this.links.get(id)?.want(want);
  }

  /** Send this track to everyone (null = stop sending). */
  setTrack(kind: Kind, track: MediaStreamTrack | null) {
    this.tracks[kind] = track;
    for (const link of this.links.values()) void link.send(kind, track);
  }

  track(kind: Kind): MediaStreamTrack | null {
    return this.tracks[kind];
  }

  remotes(): Remote[] {
    return [...this.links.values()].map((l) => l.view());
  }

  close() {
    this.early = [];
    this.wanted.clear();
    this.closeLinks();
    this.myId = "";
  }

  private closeLinks() {
    for (const timer of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
    for (const link of this.links.values()) link.close();
    this.links.clear();
    this.onChange();
  }

  private link(id: string, retryAfter = RETRY_MS): Link {
    let link = this.links.get(id);
    if (!link) {
      const restart = (wait: number) => {
        if (this.links.get(id) !== link) return;
        link!.close();
        this.links.delete(id);
        this.link(id, Math.min(wait * 2, MAX_RETRY_MS));
        this.onChange();
      };
      link = new Link(id, this.myId < id, this.config, this.signal, this.onChange, (k) => this.tracks[k], retryAfter, restart);
      this.links.set(id, link);
      const want = this.wanted.get(id);
      if (want) link.want(want);
      this.setDuo();
    }
    return link;
  }

  /** With one friend, their picture gets the bandwidth of the rest. */
  private setDuo() {
    for (const link of this.links.values()) link.setDuo(this.links.size === 1);
  }
}
