import { vi } from "vitest";
import { FakeStream, FakeTrack } from "../test/fakeRtc";

let channelHandler: ((msg: unknown) => void) | null = null;
const invoked: string[] = [];

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    set onmessage(f: (msg: unknown) => void) {
      channelHandler = f;
    }
  },
  invoke: vi.fn(async (cmd: string) => {
    invoked.push(cmd);
    if (cmd === "start_share_sound") return 48000;
  }),
}));

const { processMic, DEFAULT_MIC } = await import("./micChain");
const { startShareSound } = await import("./shareSound");

class FakeAudio {
  static created: FakeAudio[] = [];
  state = "running";
  onstatechange: (() => void) | null = null;
  closed = false;
  currentTime = 0;
  loaded: string[] = [];
  audioWorklet = {
    addModule: async (url: URL) => {
      this.loaded.push(url.href);
    },
  };
  constructor(public options?: AudioContextOptions) {
    FakeAudio.created.push(this);
  }
  async resume() {
    this.state = "running";
  }
  async close() {
    this.closed = true;
    this.state = "closed";
  }
  private node = () => ({ connect: (n: unknown) => n, disconnect: () => {} });
  createMediaStreamSource = this.node;
  createBiquadFilter = () => ({ ...this.node(), type: "", frequency: { value: 0 } });
  createGain = () => ({ ...this.node(), gain: { setTargetAtTime: () => {} } });
  createMediaStreamDestination = () => ({ ...this.node(), channelCount: 1, stream: new FakeStream([new FakeTrack("audio")]) });
}

class FakeWorkletNode {
  static last: FakeWorkletNode;
  posted: unknown[] = [];
  disconnected = false;
  port = {
    postMessage: (m: unknown) => this.posted.push(m),
    onmessage: null as ((e: { data: unknown }) => void) | null,
  };
  constructor(
    public ctx: unknown,
    public name: string,
  ) {
    FakeWorkletNode.last = this;
  }
  connect = (n: unknown) => n;
  disconnect = () => {
    this.disconnected = true;
  };
}

beforeEach(() => {
  FakeAudio.created = [];
  invoked.length = 0;
  channelHandler = null;
  vi.stubGlobal("AudioContext", FakeAudio);
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  vi.stubGlobal("MediaStream", FakeStream);
});

afterEach(() => vi.unstubAllGlobals());

test("mic processing and shared Mac sound share a single 48 kHz AudioContext", async () => {
  const mic = await processMic(new FakeTrack("audio") as unknown as MediaStreamTrack, DEFAULT_MIC);
  expect(mic).not.toBeNull();
  expect(FakeAudio.created).toHaveLength(1);
  expect(FakeAudio.created[0].options?.sampleRate).toBe(48000);

  const sound = await startShareSound();
  expect(sound).not.toBeNull();
  // No second AudioContext opened (avoids WebKit GPU audio-unit conflicts).
  expect(FakeAudio.created).toHaveLength(1);
  expect(FakeAudio.created[0].closed).toBe(false);

  // Stopping shared sound leaves the mic's AudioContext running.
  sound!.stop();
  expect(invoked).toContain("stop_share_sound");
  expect(FakeAudio.created[0].closed).toBe(false);

  // Closing the mic too finally closes the shared context.
  mic!.close();
  expect(FakeAudio.created[0].closed).toBe(true);
});

test("malformed channel payloads are ignored instead of becoming noise", async () => {
  const sound = await startShareSound();
  expect(sound).not.toBeNull();
  const player = FakeWorkletNode.last;
  player.posted.length = 0;

  // Non-ArrayBuffer, empty, or misaligned byte lengths are dropped.
  channelHandler?.([1, 2, 3, 4, 5, 6, 7, 8]);
  channelHandler?.(new ArrayBuffer(0));
  channelHandler?.(new ArrayBuffer(6));
  expect(player.posted).toHaveLength(0);

  // Valid stereo float32 ArrayBuffer (8 bytes = 1 stereo frame) gets through.
  const ok = new Float32Array([0.25, -0.25]);
  channelHandler?.(ok.buffer);
  expect(player.posted).toHaveLength(1);

  sound!.stop();
});
