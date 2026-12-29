// Puts RNNoise (see denoise.worklet.js) in the call's audio.
import { acquireAudioContext } from "./audioContext";

export interface Denoiser {
  node: AudioWorkletNode;
  set(on: boolean): void;
  close(): void;
}

/** RNNoise's code. Inlined as base64 (the CSP doesn't let the page fetch
 * files), and only loaded once a mic is turned on. */
async function rnnoise(): Promise<ArrayBuffer> {
  const { default: url } = await import("@sapphi-red/web-noise-suppressor/rnnoise.wasm?url&inline");
  return Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0)).buffer;
}

/** Null if this Mac can't run it: the mic goes on without. */
export async function startDenoiser(): Promise<Denoiser | null> {
  let audio: Awaited<ReturnType<typeof acquireAudioContext>> = null;
  try {
    const wasm = await rnnoise();
    audio = await acquireAudioContext(new URL("./denoise.worklet.js", import.meta.url));
    if (!audio) return null;
    const node = new AudioWorkletNode(audio.ctx, "denoise", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: { wasm },
    });
    node.port.onmessage = (e) => {
      if (!e.data.ready) console.warn("noise removal isn't available on this Mac");
    };
    const { release } = audio;
    return {
      node,
      set: (on) => node.port.postMessage({ on }),
      close: () => {
        node.port.onmessage = null;
        node.disconnect?.();
        release();
      },
    };
  } catch (e) {
    console.warn("no noise removal:", e);
    audio?.release();
    return null;
  }
}
