// The real RNNoise, run on a pretend audio thread with made-up sounds.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const RATE = 48000;
const BLOCK = 128;
type Processor = {
  process(i: Float32Array[][], o: Float32Array[][]): boolean;
  port: { onmessage: (e: { data: unknown }) => void };
};
let Denoise: new (o: object) => Processor;
let posted: unknown[] = [];
const wasm = readFileSync(createRequire(import.meta.url).resolve("@sapphi-red/web-noise-suppressor/rnnoise.wasm"));

beforeAll(async () => {
  class Base {
    port = { postMessage: (m: unknown) => posted.push(m), onmessage: null };
  }
  Object.assign(globalThis, {
    AudioWorkletProcessor: Base,
    registerProcessor: (_: string, p: typeof Denoise) => (Denoise = p),
  });
  await import("./denoise.worklet.js");
});
beforeEach(() => void (posted = []));

function run(sound: (t: number) => number, seconds: number, bytes: Uint8Array = wasm, on = true) {
  const d = new Denoise({ processorOptions: { wasm: bytes } });
  d.port.onmessage({ data: { on } });
  const out: number[] = [];
  for (let n = 0; n < seconds * RATE; n += BLOCK) {
    const input = Float32Array.from({ length: BLOCK }, (_, i) => sound((n + i) / RATE));
    const output = new Float32Array(BLOCK);
    d.process([[input]], [[output]]);
    out.push(...output);
  }
  return out;
}
const rms = (x: number[]) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);

/** A fan: low rumbling noise. */
function fan() {
  let seed = 1;
  let low = 0;
  return () => {
    seed = (seed * 48271) % 2147483647;
    low = low * 0.95 + (seed / 2147483647 - 0.5) * 0.02;
    return low;
  };
}
const voice = (t: number) =>
  0.1 * Math.max(0, Math.sin(2 * Math.PI * 3 * t)) ** 0.5 * [1, 2, 3, 4, 5].reduce((a, h) => a + Math.sin(2 * Math.PI * 180 * h * t) / h, 0);

test("a fan is gone, and a voice is still there", () => {
  const noise = fan();
  const out = run(noise, 2);
  expect(posted).toEqual([{ ready: true }]);
  const before = fan();
  expect(rms(out.slice(RATE))).toBeLessThan(rms(Array.from({ length: RATE }, before)) * 0.05);

  const under = fan();
  const both = run((t) => voice(t) + under(), 2);
  const alone = Array.from({ length: RATE }, (_, i) => voice(1 + i / RATE));
  expect(rms(both.slice(RATE)) / rms(alone)).toBeGreaterThan(0.7);
});

test("turned off, or where it can't run, the sound passes unchanged, 10 ms late", () => {
  const tone = (t: number) => 0.1 * Math.sin(2 * Math.PI * 440 * t);
  for (const out of [run(tone, 0.5, wasm, false), run(tone, 0.5, new Uint8Array([1, 2, 3]))]) {
    for (const i of [1000, 5000, 20000]) expect(out[i]).toBeCloseTo(tone((i - 480) / RATE), 5);
  }
  expect(posted).toEqual([{ ready: true }, { ready: false }]);
});
