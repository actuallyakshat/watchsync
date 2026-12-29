// What happens to your mic before friends hear it: a high-pass filter
// (desk thumps, rumble), noise removal (noise under your voice; see
// denoise.worklet.js), the voice gate (typing, clicks, room noise; see
// voiceGate.worklet.js), then your input volume. If any of it isn't
// available, or the audio engine stops mid-call (macOS stops it on an output
// change, like plugging in headphones), the mic is sent as it is rather
// than not at all.
import { acquireAudioContext, FALLBACK_MS, type SharedAudio } from "./audioContext";
import { startDenoiser, type Denoiser } from "./denoise";

export { FALLBACK_MS };

export interface MicSettings {
  /** Keep typing, clicks and background noise out. */
  suppress: boolean;
  /** ...and take it out from under your voice too (RNNoise). */
  denoise: boolean;
  /** Sensitivity follows the room (else `thresholdDb`). */
  auto: boolean;
  thresholdDb: number;
  /** Input volume, 0–2 (1 = as the mic gives it). */
  volume: number;
  /** Let the system level your voice (WebKit's auto gain). */
  autoGain: boolean;
}

export const DEFAULT_MIC: MicSettings = { suppress: true, denoise: true, auto: true, thresholdDb: -50, volume: 1, autoGain: true };

/** Whether to cancel echo, from what `outputIsSpeakers` says: only when
 * sound may be coming out of speakers (or we can't tell). On macOS, echo
 * cancellation runs the mic through Apple's voice processing, which turns
 * down and dulls every other app's sound (Spotify, the movie) for as long as
 * the mic is on. With headphones there's no echo to cancel, so we don't pay
 * that price, as Discord doesn't. */
export function wantsEchoCancellation(speakers: boolean | null | undefined): boolean {
  return speakers !== false;
}

/** The system's own processing for the mic, from our settings. */
export function micConstraints(s: MicSettings, echoCancellation: boolean): MediaTrackConstraints {
  return { echoCancellation, noiseSuppression: s.suppress, autoGainControl: s.autoGain };
}

export interface MicChain {
  /** The processed track (what's sent). */
  track: MediaStreamTrack;
  set(s: MicSettings): void;
  /** Your level in the voice band, 0–1 (what the gate listens to). */
  level(): number;
  /** Your voice is being let through right now. */
  open(): boolean;
  /** Where the gate opens, in dB (to draw on the meter). */
  thresholdDb(): number;
  /** Processing is running (else send the raw mic). */
  running(): boolean;
  /** Called when processing stops (after a try to restart it) or resumes. */
  onRunning(f: (running: boolean) => void): void;
  close(): void;
}

/** Meter readings older than this mean the gate has stopped reporting. */
const STALE_MS = 300;

export async function processMic(raw: MediaStreamTrack, settings: MicSettings): Promise<MicChain | null> {
  let audio: SharedAudio | null = null;
  let denoiser: Denoiser | null = null;
  try {
    audio = await acquireAudioContext(new URL("./voiceGate.worklet.js", import.meta.url));
    if (!audio) return null;
    const { ctx } = audio;
    denoiser = await startDenoiser();

    const source = ctx.createMediaStreamSource(new MediaStream([raw]));
    const lowCut = ctx.createBiquadFilter();
    lowCut.type = "highpass";
    lowCut.frequency.value = 85;
    const gate = new AudioWorkletNode(ctx, "voice-gate", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
    });
    const volume = ctx.createGain();
    const out = ctx.createMediaStreamDestination();
    source.connect(lowCut);
    (denoiser ? lowCut.connect(denoiser.node) : lowCut).connect(gate).connect(volume).connect(out);

    let report = { level: 0, open: false, thresholdDb: -60 };
    let reportAt = 0;
    gate.port.onmessage = (e) => {
      report = e.data;
      reportAt = performance.now();
    };
    const fresh = () => performance.now() - reportAt < STALE_MS;
    const apply = (s: MicSettings) => {
      denoiser?.set(s.suppress && s.denoise);
      gate.port.postMessage({ suppress: s.suppress, auto: s.auto, thresholdDb: s.thresholdDb });
      volume.gain.setTargetAtTime(Math.min(2, Math.max(0, s.volume)), ctx.currentTime, 0.02);
    };
    apply(settings);

    const track = out.stream.getAudioTracks()[0];
    const shared = audio;
    return {
      track,
      set: apply,
      level: () => (fresh() ? report.level : 0),
      open: () => fresh() && report.open,
      thresholdDb: () => report.thresholdDb,
      running: () => shared.running(),
      onRunning: (f) => shared.onRunning(f),
      close: () => {
        gate.port.onmessage = null;
        track.stop();
        source.disconnect?.();
        lowCut.disconnect?.();
        denoiser?.close();
        gate.disconnect?.();
        volume.disconnect?.();
        shared.release();
      },
    };
  } catch (e) {
    console.warn("sending the mic without processing:", e);
    denoiser?.close();
    audio?.release();
    return null;
  }
}
