// Removes noise from your voice while you talk (typing, fans, a fridge),
// which the voice gate can't: the gate only works between words. RNNoise, a
// small neural network, runs on the audio thread in 10 ms frames (your voice
// comes out 20 ms late; 10 ms with it off). Loaded from the bytes in
// `processorOptions.wasm`; if that fails, the sound passes untouched.
//
// Settings arrive on the port: { on }. It reports { ready } once.

const FRAME = 480; // samples, at the 48 kHz RNNoise needs
const SCALE = 32768; // RNNoise works on 16-bit sample values

class Denoise extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.on = true;
    this.in = new Float32Array(FRAME);
    this.out = new Float32Array(FRAME);
    this.at = 0;
    this.rnn = null;
    this.port.onmessage = (e) => (this.on = e.data.on);
    try {
      this.rnn = load(options.processorOptions.wasm);
    } catch {
      // No WebAssembly here: pass the sound on.
    }
    this.port.postMessage({ ready: this.rnn !== null });
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    for (let i = 0; i < output.length; i++) {
      output[i] = this.out[this.at];
      this.in[this.at] = input ? input[i] : 0;
      if (++this.at === FRAME) {
        this.at = 0;
        this.frame();
      }
    }
    return true;
  }

  frame() {
    const { rnn, in: from, out: to } = this;
    if (!rnn) return to.set(from);
    // Run even when off, so its idea of the noise is current when it's on.
    for (let i = 0; i < FRAME; i++) rnn.samples[i] = from[i] * SCALE;
    rnn.process();
    if (!this.on) return to.set(from);
    for (let i = 0; i < FRAME; i++) to[i] = rnn.samples[i] / SCALE;
  }
}

function load(bytes) {
  let memory;
  const env = {
    // Returns nothing on purpose: WebAssembly would turn a returned array
    // into a number by way of a string of all 16 MB of it.
    emscripten_memcpy_big: (to, from, n) => {
      new Uint8Array(memory.buffer).copyWithin(to, from, from + n);
    },
    emscripten_resize_heap: () => 0, // its starting memory is plenty
    __assert_fail: () => {
      throw new Error("rnnoise");
    },
  };
  const x = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env }).exports;
  memory = x.memory;
  x.__wasm_call_ctors();
  if (x.rnnoise_get_frame_size() !== FRAME) throw new Error("rnnoise frame size");
  const state = x.rnnoise_create(0);
  const at = x.malloc(FRAME * 4);
  return {
    samples: new Float32Array(memory.buffer, at, FRAME),
    process: () => x.rnnoise_process_frame(state, at, at),
  };
}

registerProcessor("denoise", Denoise);
