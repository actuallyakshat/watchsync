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

// (A proper generator: a weak one repeats, which sounds like a tone.)
let seed = 1;
const hiss = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return (((x ^ (x >>> 14)) >>> 0) / 2 ** 31 - 1) * 0.02;
};

test("steady noise is nearly gone once it has listened for a moment", () => {
  const out = run(hiss, 3);
  expect(posted).toEqual([{ ready: true }]);
  expect(rms(out.slice(2 * RATE))).toBeLessThan(rms(Array.from({ length: RATE }, hiss)) * 0.15);
});

test("turned off, or where it can't run, the sound passes unchanged, 10 ms late", () => {
  const tone = (t: number) => 0.1 * Math.sin(2 * Math.PI * 440 * t);
  for (const out of [run(tone, 0.5, wasm, false), run(tone, 0.5, new Uint8Array([1, 2, 3]))]) {
    for (const i of [1000, 5000, 20000]) expect(out[i]).toBeCloseTo(tone((i - 480) / RATE), 5);
  }
  expect(posted).toEqual([{ ready: true }, { ready: false }]);
});
