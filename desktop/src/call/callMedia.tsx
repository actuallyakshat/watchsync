// Audio/video helpers for the call window: device capture, error copy,
// local mic metering, remote audio playback, and connection path labels.
import { useEffect, useRef, useState } from "react";
import { builtInMicForBluetooth } from "../api";
import { acquireAudioContext, CALL_SAMPLE_RATE, type SharedAudio } from "./audioContext";
import type { Kind, Path } from "./mesh";
import { micConstraints, type MicSettings } from "./micChain";

export const VIDEO: MediaTrackConstraints = {
  width: { ideal: 1920 },
  height: { ideal: 1080 },
  frameRate: { ideal: 30, max: 30 },
};

/** Max value for the Voices and per-friend volume sliders (300%). */
export const MAX_VOICE_VOLUME = 3;
/** Safety cap when multiplying master Voices and a friend's slider together. */
export const MAX_VOICE_GAIN = 4;

/** Gentle leveler on incoming voices. By WebKit/CoreAudio's automatic makeup
 * gain curve, −15 dB / 2.5:1 adds ~+5.4 dB to quiet speech while leaving
 * already-loud speech near its original level. */
export const VOICE_LEVELER = { threshold: -15, knee: 20, ratio: 2.5, attack: 0.005, release: 0.15 };
/** Safety limiter after gain so boosting past 100% never clips or crackles. */
export const VOICE_LIMITER = { threshold: -2, knee: 4, ratio: 20, attack: 0.002, release: 0.08 };

/** Choosing where call sound plays needs setSinkId, which WebKit may lack. */
export const CAN_PICK_SPEAKER = typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;

function configureCompressor(node: DynamicsCompressorNode, p: typeof VOICE_LEVELER, time: number) {
  node.threshold.setValueAtTime(p.threshold, time);
  node.knee.setValueAtTime(p.knee, time);
  node.ratio.setValueAtTime(p.ratio, time);
  node.attack.setValueAtTime(p.attack, time);
  node.release.setValueAtTime(p.release, time);
}

/** Plays one person's voice, or their shared screen's sound.
 * When `boost` is set, voice audio runs through the shared 48 kHz AudioContext
 * with a gentle leveler, gain up to 300% (capped at 4×), and a safety limiter;
 * the `<audio>` element stays attached and muted so WebKit keeps decoding the
 * WebRTC stream, and unmutes automatically if Web Audio is unavailable or
 * suspended. */
export function RemoteAudio({
  stream,
  version,
  audios,
  onBlocked,
  volume,
  muted,
  sinkId,
  boost = false,
}: {
  stream: MediaStream;
  version: number;
  audios: Set<HTMLAudioElement>;
  onBlocked: () => void;
  volume: number;
  /** The call is hidden: nobody is heard. */
  muted: boolean;
  sinkId: string;
  /** Level and allow boosting above 100% (used for voices, not shared sound). */
  boost?: boolean;
}) {
  const el = useRef<HTMLAudioElement>(null);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const boostedRef = useRef(false);
  const failedRef = useRef(false);
  const applyGainRef = useRef<((immediate?: boolean) => void) | null>(null);
  const [retry, setRetry] = useState(0);

  const syncElement = () => {
    const a = el.current;
    if (!a) return;
    a.volume = Math.min(1, Math.max(0, volumeRef.current));
    a.muted = mutedRef.current || boostedRef.current;
  };

  useEffect(() => {
    syncElement();
    applyGainRef.current?.(muted);
  }, [volume, muted]);

  useEffect(() => {
    const a = el.current;
    if (CAN_PICK_SPEAKER && a && typeof a.setSinkId === "function") void a.setSinkId(sinkId).catch(() => {});
  }, [sinkId]);

  useEffect(() => {
    const a = el.current;
    if (!a) return;
    audios.add(a);
    const onPlay = () => {
      if (failedRef.current) {
        failedRef.current = false;
        setRetry((n) => n + 1);
      }
    };
    a.addEventListener?.("play", onPlay);
    if (a.srcObject !== stream) a.srcObject = stream;
    a.play().catch((e: unknown) => {
      if (e instanceof DOMException && e.name === "NotAllowedError") onBlocked();
    });
    return () => {
      a.removeEventListener?.("play", onPlay);
      audios.delete(a);
    };
  }, [stream, version, audios, onBlocked]);

  const audioTrackId = stream.getAudioTracks()[0]?.id ?? null;
  const needsElSink = Boolean(
    sinkId && CAN_PICK_SPEAKER && !(typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype),
  );

  useEffect(() => {
    if (!boost || !audioTrackId || needsElSink) {
      boostedRef.current = false;
      failedRef.current = false;
      syncElement();
      return;
    }
    let cancelled = false;
    let shared: SharedAudio | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let leveler: DynamicsCompressorNode | null = null;
    let gain: GainNode | null = null;
    let limiter: DynamicsCompressorNode | null = null;
    let running = false;

    const applyGain = (immediate = false) => {
      if (!shared || !gain) return;
      const target = !running || mutedRef.current ? 0 : Math.min(MAX_VOICE_GAIN, Math.max(0, volumeRef.current));
      const now = shared.ctx.currentTime;
      if (immediate || target === 0) gain.gain.setValueAtTime(target, now);
      else gain.gain.setTargetAtTime(target, now, 0.02);
    };

    void acquireAudioContext()
      .then((audio) => {
        if (!audio) return;
        if (cancelled) return audio.release();
        shared = audio;
        failedRef.current = false;
        const { ctx } = audio;
        source = ctx.createMediaStreamSource(stream);
        gain = ctx.createGain();
        if (typeof ctx.createDynamicsCompressor === "function") {
          leveler = ctx.createDynamicsCompressor();
          configureCompressor(leveler, VOICE_LEVELER, ctx.currentTime);
          limiter = ctx.createDynamicsCompressor();
          configureCompressor(limiter, VOICE_LIMITER, ctx.currentTime);
          source.connect(leveler).connect(gain).connect(limiter).connect(ctx.destination);
        } else {
          source.connect(gain).connect(ctx.destination);
        }
        running = audio.running();
        boostedRef.current = running;
        applyGainRef.current = applyGain;
        applyGain(true);
        syncElement();
        audio.onRunning((isRunning) => {
          if (cancelled) return;
          running = isRunning;
          boostedRef.current = isRunning;
          applyGain(true);
          syncElement();
        });
      })
      .catch((e) => {
        if (cancelled) return;
        console.warn("playing voice without boost:", e);
        failedRef.current = true;
        boostedRef.current = false;
        syncElement();
      });

    return () => {
      cancelled = true;
      applyGainRef.current = null;
      boostedRef.current = false;
      source?.disconnect?.();
      leveler?.disconnect?.();
      gain?.disconnect?.();
      limiter?.disconnect?.();
      shared?.release();
      syncElement();
    };
  }, [boost, stream, audioTrackId, needsElSink, retry]);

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
