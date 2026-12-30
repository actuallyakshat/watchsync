import { act, render, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import { FakeStream, FakeTrack } from "../test/fakeRtc";
import { MAX_VOICE_GAIN, RemoteAudio, VOICE_LEVELER, VOICE_LIMITER } from "./callMedia";
import { CALL_KEY, loadPrefs } from "./prefs";

type Param = { value: number; setValueAtTime: (v: number, t: number) => void; setTargetAtTime: (v: number, t: number) => void };
const param = (): Param => {
  const p: Param = {
    value: 0,
    setValueAtTime: vi.fn((v: number) => {
      p.value = v;
    }),
    setTargetAtTime: vi.fn((v: number) => {
      p.value = v;
    }),
  };
  return p;
};

interface FakeNode {
  kind: string;
  connected: FakeNode[];
  disconnected: boolean;
  connect: (n: FakeNode) => FakeNode;
  disconnect: () => void;
}
function node(kind: string): FakeNode {
  const n: FakeNode = {
    kind,
    connected: [],
    disconnected: false,
    connect(next) {
      n.connected.push(next);
      return next;
    },
    disconnect() {
      n.disconnected = true;
    },
  };
  return n;
}

class FakeAudio {
  static all: FakeAudio[] = [];
  state = "running";
  resumesTo = "running";
  onstatechange: (() => void) | null = null;
  currentTime = 0;
  closed = false;
  audioWorklet = { addModule: vi.fn(async () => {}) };
  destination = node("destination");
  sources: (FakeNode & { stream: unknown })[] = [];
  gains: (FakeNode & { gain: Param })[] = [];
  compressors: (FakeNode & { threshold: Param; knee: Param; ratio: Param; attack: Param; release: Param })[] = [];
  constructor(public options?: AudioContextOptions) {
    FakeAudio.all.push(this);
  }
  async resume() {
    this.state = this.resumesTo;
  }
  async close() {
    this.closed = true;
    this.state = "closed";
  }
  createMediaStreamSource(stream: unknown) {
    const s = Object.assign(node("source"), { stream });
    this.sources.push(s);
    return s;
  }
  createGain() {
    const g = Object.assign(node("gain"), { gain: param() });
    this.gains.push(g);
    return g;
  }
  createDynamicsCompressor() {
    const c = Object.assign(node("compressor"), {
      threshold: param(),
      knee: param(),
      ratio: param(),
      attack: param(),
      release: param(),
    });
    this.compressors.push(c);
    return c;
  }
  set(state: string) {
    this.state = state;
    this.onstatechange?.();
  }
}

beforeEach(() => {
  FakeAudio.all = [];
  localStorage.clear();
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
  vi.stubGlobal("AudioContext", FakeAudio);
});

afterEach(() => vi.unstubAllGlobals());

test("voice playback runs through leveler -> gain -> limiter -> destination, muting the pull-sink element", async () => {
  const stream = new FakeStream([new FakeTrack("audio")]) as unknown as MediaStream;
  const audios = new Set<HTMLAudioElement>();
  const { container, rerender, unmount } = render(
    <RemoteAudio stream={stream} version={1} audios={audios} onBlocked={() => {}} volume={1.5} muted={false} sinkId="" boost />,
  );
  const el = container.querySelector("audio")!;
  await waitFor(() => expect(FakeAudio.all).toHaveLength(1));
  const ctx = FakeAudio.all[0];
  expect(ctx.options?.sampleRate).toBe(48000);
  expect(ctx.audioWorklet.addModule).not.toHaveBeenCalled();

  await waitFor(() => expect(ctx.gains).toHaveLength(1));
  const [source] = ctx.sources;
  const [leveler, limiter] = ctx.compressors;
  const [gain] = ctx.gains;
  expect(source.connected).toEqual([leveler]);
  expect(leveler.connected).toEqual([gain]);
  expect(gain.connected).toEqual([limiter]);
  expect(limiter.connected).toEqual([ctx.destination]);
  expect(leveler.threshold.value).toBe(VOICE_LEVELER.threshold);
  expect(leveler.ratio.value).toBe(VOICE_LEVELER.ratio);
  expect(limiter.threshold.value).toBe(VOICE_LIMITER.threshold);
  expect(limiter.ratio.value).toBe(VOICE_LIMITER.ratio);

  expect(gain.gain.value).toBeCloseTo(1.5);
  expect(el.muted).toBe(true); // raw element only keeps WebKit decoding

  // Raising past the safety cap clamps gain cleanly.
  rerender(<RemoteAudio stream={stream} version={1} audios={audios} onBlocked={() => {}} volume={9} muted={false} sinkId="" boost />);
  await waitFor(() => expect(gain.gain.value).toBe(MAX_VOICE_GAIN));

  // Muting silences immediately.
  rerender(<RemoteAudio stream={stream} version={1} audios={audios} onBlocked={() => {}} volume={2} muted sinkId="" boost />);
  await waitFor(() => expect(gain.gain.value).toBe(0));
  expect(el.muted).toBe(true);

  unmount();
  expect(source.disconnected).toBe(true);
  expect(leveler.disconnected).toBe(true);
  expect(gain.disconnected).toBe(true);
  expect(limiter.disconnected).toBe(true);
  expect(ctx.closed).toBe(true);
});

test("if the audio engine suspends mid-call, playback falls back to the unmuted audio element and recovers", async () => {
  const stream = new FakeStream([new FakeTrack("audio")]) as unknown as MediaStream;
  const audios = new Set<HTMLAudioElement>();
  const { container } = render(
    <RemoteAudio stream={stream} version={1} audios={audios} onBlocked={() => {}} volume={2} muted={false} sinkId="" boost />,
  );
  const el = container.querySelector("audio")!;
  await waitFor(() => expect(el.muted).toBe(true));
  const ctx = FakeAudio.all[0];

  ctx.resumesTo = "suspended";
  act(() => ctx.set("suspended"));
  await waitFor(() => expect(el.muted).toBe(false), { timeout: 2000 });
  expect(el.volume).toBe(1);
  expect(ctx.gains[0].gain.value).toBe(0);

  act(() => ctx.set("running"));
  await waitFor(() => expect(el.muted).toBe(true));
  expect(ctx.gains[0].gain.value).toBe(2);
});

test("shared screen sound (without boost) stays on the plain audio element", async () => {
  const stream = new FakeStream([new FakeTrack("audio")]) as unknown as MediaStream;
  const audios = new Set<HTMLAudioElement>();
  const { container } = render(
    <RemoteAudio stream={stream} version={1} audios={audios} onBlocked={() => {}} volume={0.6} muted={false} sinkId="" />,
  );
  const el = container.querySelector("audio")!;
  await waitFor(() => expect(el.volume).toBeCloseTo(0.6));
  expect(el.muted).toBe(false);
  expect(FakeAudio.all).toHaveLength(0);
});

test("saved voice volumes allow up to 300%, while shared sound stays capped at 100%", () => {
  localStorage.setItem(CALL_KEY, JSON.stringify({ voices: 2.5, volumes: { Riya: 5, Sam: -1 }, shareVolumes: { Riya: 2.5 } }));
  const prefs = loadPrefs();
  expect(prefs.voices).toBe(2.5);
  expect(prefs.volumes).toEqual({ Riya: 3, Sam: 0 });
  expect(prefs.shareVolumes).toEqual({ Riya: 1 });
});
