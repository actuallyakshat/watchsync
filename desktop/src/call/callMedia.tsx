// Audio/video helpers for the call window: device capture, error copy,
// local mic metering, remote audio playback, and connection path labels.
import { useEffect, useRef } from "react";
import { builtInMicForBluetooth } from "../api";
import { CALL_SAMPLE_RATE } from "./audioContext";
import type { Kind, Path } from "./mesh";
import { micConstraints, type MicSettings } from "./micChain";

export const VIDEO: MediaTrackConstraints = {
  width: { ideal: 1920 },
  height: { ideal: 1080 },
  frameRate: { ideal: 30, max: 30 },
};

/** Choosing where call sound plays needs setSinkId, which WebKit may lack. */
export const CAN_PICK_SPEAKER = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

/** Plays one person's voice, or their shared screen's sound. */
export function RemoteAudio({
  stream,
  version,
  audios,
  onBlocked,
  volume,
  muted,
  sinkId,
}: {
  stream: MediaStream;
  version: number;
  audios: Set<HTMLAudioElement>;
  onBlocked: () => void;
  volume: number;
  /** The call is hidden: nobody is heard. */
  muted: boolean;
  sinkId: string;
}) {
  const el = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (el.current) el.current.volume = Math.min(1, Math.max(0, volume));
  }, [volume]);
  // React sets `muted` only when it creates the element.
  useEffect(() => {
    if (el.current) el.current.muted = muted;
  }, [muted]);
  useEffect(() => {
    const a = el.current;
    if (CAN_PICK_SPEAKER && a && typeof a.setSinkId === "function") void a.setSinkId(sinkId).catch(() => {});
  }, [sinkId]);
  useEffect(() => {
    const a = el.current;
    if (!a) return;
    audios.add(a);
    if (a.srcObject !== stream) a.srcObject = stream;
    a.play().catch((e: unknown) => {
      if (e instanceof DOMException && e.name === "NotAllowedError") onBlocked();
    });
    return () => void audios.delete(a);
  }, [stream, version, audios, onBlocked]);
  return <audio ref={el} autoPlay muted={muted} />;
}

export interface Meter {
  level: () => number;
  close: () => void;
}
export const SILENT: Meter = { level: () => 0, close: () => {} };

/** A live level meter on our own mic (0–1, like WebRTC's audioLevel). */
export function meter(track: MediaStreamTrack): Meter {
  try {
    // Same rate as the shared one (see audioContext.ts).
    const ctx = new AudioContext({ sampleRate: CALL_SAMPLE_RATE });
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    return {
      level: () => {
        if (track.readyState === "ended") return 0;
        if (ctx.state === "suspended") void ctx.resume();
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        return Math.sqrt(sum / buf.length);
      },
      close: () => void ctx.close().catch(() => {}),
    };
  } catch {
    return SILENT;
  }
}

export function deviceError(kind: Kind, e: unknown): string {
  const what = kind === "audio" ? "microphone" : "camera";
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return `WatchSync can't use your ${what}. Allow it in System Settings → Privacy & Security → ${kind === "audio" ? "Microphone" : "Camera"}.`;
  if (name === "NotFoundError" || name === "OverconstrainedError") return `No ${what} found.`;
  if (name === "NotReadableError") return `Your ${what} is busy in another app.`;
  return `Couldn't turn on your ${what}.`;
}

/** The id of the mic with this name. Names are hidden until a mic has been
 * allowed once. */
async function micNamed(name: string): Promise<string | null> {
  const all = (await navigator.mediaDevices.enumerateDevices?.().catch(() => [])) ?? [];
  return all.find((d) => d.kind === "audioinput" && d.deviceId && d.label.startsWith(name))?.deviceId ?? null;
}

/** Camera or mic, the chosen one if it's still there, else the default. In
 * place of a Bluetooth headset's mic, the Mac's own: see
 * `builtInMicForBluetooth`. */
export async function capture(kind: Kind, deviceId: string, mic: MicSettings, echo: boolean): Promise<MediaStream> {
  const base = kind === "audio" ? micConstraints(mic, echo) : VIDEO;
  const request = (c: MediaTrackConstraints) => navigator.mediaDevices.getUserMedia(kind === "audio" ? { audio: c } : { video: c });
  if (deviceId) {
    try {
      return await request({ ...base, deviceId: { exact: deviceId } });
    } catch (e) {
      const gone = e instanceof DOMException && (e.name === "OverconstrainedError" || e.name === "NotFoundError");
      if (!gone) throw e; // else unplugged: use the default
    }
  }
  const builtIn = kind === "audio" ? await builtInMicForBluetooth().catch(() => null) : null;
  if (!builtIn) return request(base);
  let id = await micNamed(builtIn);
  let stream: MediaStream | null = null;
  if (!id) {
    // The first time ever: ask for the default, and then names are known.
    stream = await request(base);
    id = await micNamed(builtIn);
    if (!id) return stream;
    for (const t of stream.getTracks()) t.stop();
  }
  return request({ ...base, deviceId: { exact: id } }).catch(() => request(base));
}

/** Human-readable description of how a friend's call media reaches us. */
export function pathLabel(
  path: Path | null,
  iroh: "direct" | "relayed" | null | undefined,
  variant: "short" | "tip" | "settings",
): string {
  if (path !== "relay") return path === "direct" ? "direct" : "connecting…";
  if (variant === "short") {
    return iroh === "direct" ? "via iroh · direct" : iroh === "relayed" ? "via iroh relay" : "via iroh";
  }
  if (variant === "tip") {
    return iroh === "direct"
      ? "The call goes through iroh's link, which is still direct, Mac to Mac"
      : iroh === "relayed"
        ? "No direct connection: relayed through iroh's servers"
        : "The call goes through iroh";
  }
  return iroh === "direct"
    ? "through iroh, which is direct (Mac to Mac)"
    : iroh === "relayed"
      ? "through iroh's relay servers (no direct link)"
      : "relayed through iroh";
}
