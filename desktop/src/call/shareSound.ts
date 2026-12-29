// Your Mac's sound, for a screen share. WebKit can't capture it, so the app
// does (natively, leaving out WatchSync's own sound: the call and the movie),
// resamples it to 48 kHz stereo, and streams it here as raw float samples,
// which play into a track on the call's single shared 48 kHz AudioContext.
import { Channel, invoke } from "@tauri-apps/api/core";
import { acquireAudioContext, type SharedAudio } from "./audioContext";

export interface SharedSound {
  track: MediaStreamTrack;
  stop(): void;
}

/** This Mac can share its sound (macOS 14.2 and later). */
export const shareSoundAvailable = () => invoke<boolean>("share_sound_available").catch(() => false);

/** Start sharing the Mac's sound; null if it can't be. */
export async function startShareSound(): Promise<SharedSound | null> {
  if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") return null;
  const channel = new Channel<ArrayBuffer>();
  let node: AudioWorkletNode | null = null;
  const early: Float32Array[] = [];
  channel.onmessage = (buf) => {
    // Only accept aligned stereo float32 buffers; ignore malformed payloads
    // (which would otherwise turn into full-scale white noise).
    if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0 || buf.byteLength % 8 !== 0) return;
    const samples = new Float32Array(buf);
    if (node) node.port.postMessage(samples, [samples.buffer]);
    else if (early.length < 10) early.push(samples);
  };
  let audio: SharedAudio | null = null;
  try {
    // Acquire the shared 48 kHz AudioContext first so WebKit's audio graph is
    // already ready before Core Audio's process tap begins delivering chunks.
    audio = await acquireAudioContext(new URL("./pcmPlayer.worklet.js", import.meta.url));
    if (!audio) return null;
    await invoke<number>("start_share_sound", { onAudio: channel });
    const { ctx } = audio;
    node = new AudioWorkletNode(ctx, "pcm-player", { numberOfInputs: 0, outputChannelCount: [2] });
    for (const s of early.splice(0)) node.port.postMessage(s, [s.buffer]);
    const out = ctx.createMediaStreamDestination();
    out.channelCount = 2;
    node.connect(out);
    if (ctx.state !== "running") await ctx.resume().catch(() => {});
    // Not running means silence: say it failed rather than send nothing.
    if (ctx.state !== "running") throw new Error(`audio ${ctx.state}`);
    const track = out.stream.getAudioTracks()[0];
    if (!track) throw new Error("no track");
    const shared = audio;
    const player = node;
    return {
      track,
      stop: () => {
        channel.onmessage = () => {};
        void invoke("stop_share_sound").catch(() => {});
        player.disconnect();
        track.stop();
        shared.release();
      },
    };
  } catch (e) {
    channel.onmessage = () => {};
    console.warn("couldn't share the Mac's sound", e);
    channel.onmessage = () => {};
    void invoke("stop_share_sound").catch(() => {});
    node?.disconnect();
    audio?.release();
    return null;
  }
}
