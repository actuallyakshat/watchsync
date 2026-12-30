import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import { EMPTY, type Snapshot } from "../api";
import { FakePC, FakeStream, FakeTrack, installFakeRtc } from "../test/fakeRtc";
import { HIDE_KEY } from "../hideActions";
import { CALL_KEY } from "./prefs";

// --- Tauri, mocked ---------------------------------------------------------
const sent: { type: string; [k: string]: unknown }[] = [];
/** What each share asked macOS's picker for, in order. */
const chosen: string[] = [];
let speakers: boolean | null = false;
/** A Bluetooth headset is the default mic, and this is the Mac's own. */
let builtIn: string | null = null;
let headsets: string[] = [];
const listeners = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { cmd: { type: string }; kind?: string }) => {
    if (cmd === "send") sent.push(args!.cmd);
    if (cmd === "choose_share") chosen.push(args!.kind!);
    if (cmd === "output_is_speakers") return speakers;
    if (cmd === "built_in_mic_for_bluetooth") return builtIn;
    if (cmd === "bluetooth_mics") return headsets;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, f: (e: { payload: unknown }) => void) => {
    listeners.set(name, f);
    return () => listeners.delete(name);
  }),
}));
const sizes: [number, number][] = [];
const frames: boolean[] = [];
let resized: (w: number, h: number) => void = () => {};
vi.mock("./win", () => ({
  setWindowSize: vi.fn(async (w: number, h: number) => void sizes.push([w, h])),
  setWindowHidden: vi.fn(async (h: boolean) => void frames.push(h)),
  startResize: vi.fn(),
  onResized: vi.fn(async (f: (w: number, h: number) => void) => {
    resized = f;
    return () => {};
  }),
  restorePosition: vi.fn(async () => {}),
  rememberPosition: vi.fn(async () => () => {}),
}));

const getUserMedia = vi.fn(async (c: MediaStreamConstraints) => new FakeStream([new FakeTrack(c.audio ? "audio" : "video")]));

const getDisplayMedia = vi.fn(async (_c: DisplayMediaStreamOptions) => new FakeStream([new FakeTrack("video")]));

// Sharing the Mac's sound is native; here it's a fake track.
let soundAvailable = false;
const soundStops: (() => void)[] = [];
const startShareSound = vi.fn(async () => {
  const stop = vi.fn();
  soundStops.push(stop);
  return { track: new FakeTrack("audio") as unknown as MediaStreamTrack, stop };
});
vi.mock("./shareSound", () => ({
  shareSoundAvailable: vi.fn(async () => soundAvailable),
  startShareSound: () => startShareSound(),
}));

/** The element whose tooltip says this. */
const tipped = (text: string) => {
  const el = document.querySelector(`[data-tip="${CSS.escape(text)}"]`);
  if (!el) throw new Error(`nothing with the tooltip "${text}"`);
  return el;
};

const { CallApp } = await import("./CallApp");

const room: Snapshot = {
  ...EMPTY,
  name: "Akshat",
  phase: "room",
  my_id: "a",
  player_open: true,
  peers: [
    { name: "Akshat", is_host: true, file: "match", drift_ms: 0, version: "0.5.0", outdated: false, id: "a", mic: false, cam: false },
    { name: "Riya", is_host: false, file: "match", drift_ms: 0, version: "0.5.0", outdated: false, id: "b", mic: true, cam: false },
  ],
};

const emit = (s: Snapshot) => act(() => listeners.get("snapshot")!({ payload: s }));
/** The room with Riya's camera on or off, and the movie fullscreen or not. */
const riya = (cam: boolean, player_fullscreen = false): Snapshot => ({
  ...room,
  player_fullscreen,
  peers: room.peers.map((p) => (p.id === "b" ? { ...p, cam } : p)),
});

beforeEach(() => {
  installFakeRtc();
  sent.length = 0;
  chosen.length = 0;
  sizes.length = 0;
  getDisplayMedia.mockClear();
  startShareSound.mockClear();
  soundStops.length = 0;
  soundAvailable = false;
  localStorage.clear();
  getUserMedia.mockClear();
  speakers = false;
  builtIn = null;
  headsets = [];
  frames.length = 0;
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia, getDisplayMedia }, configurable: true });
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
});

afterEach(() => vi.unstubAllGlobals());

async function start(s: Snapshot = room) {
  render(<CallApp />);
  await waitFor(() => expect(listeners.has("snapshot")).toBe(true));
  emit(s);
}

test("joining a room connects to everyone, mic and camera off the first time", async () => {
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(sent).toContainEqual({ type: "set_call", mic: false, cam: false, screen: false });
  expect(tipped("Riya")).toBeInTheDocument(); // in the strip
});

test("turning the mic on asks for it and tells the room", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ noiseSuppression: true }) }));
  await waitFor(() => expect(sent).toContainEqual({ type: "set_call", mic: true, cam: false, screen: false }));
  expect(sent).toContainEqual({ type: "notify", text: "Mic on" });
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).mic).toBe(true);
});

test("the next room starts with the mic the way you left it, and leaving lets go of it", async () => {
  localStorage.setItem(CALL_KEY, JSON.stringify({ mic: true, cam: false }));
  await start();
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
  const track = (await getUserMedia.mock.results[0].value).getTracks()[0] as FakeTrack;
  emit({ ...EMPTY });
  await waitFor(() => expect(track.readyState).toBe("ended"));
  expect(FakePC.all[0].closed).toBe(true);
});

test("the camera starts off in every room, even if it was on last time", async () => {
  localStorage.setItem(CALL_KEY, JSON.stringify({ mic: false, cam: true }));
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(sent).toContainEqual({ type: "set_call", mic: false, cam: false, screen: false });
  expect(screen.getByRole("button", { name: "Turn your camera on" })).toBeInTheDocument();
});

test("a blocked camera says where to allow it", async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your camera on" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Privacy & Security → Camera");
  expect(sent).not.toContainEqual(expect.objectContaining({ type: "set_call", cam: true }));
});

test("a friend's camera coming on brings the call up", async () => {
  await start();
  const pill = sizes.at(-1)!;
  expect(pill[1]).toBeLessThan(60);
  expect(screen.getByRole("button", { name: "Expand the call" })).toHaveAttribute("data-tip", "Expand");
  emit(riya(true));
  await waitFor(() => expect(sizes.at(-1)).toEqual([320, 200]));
  await userEvent.click(screen.getByRole("button", { name: "Shrink the call" }));
  await waitFor(() => expect(sizes.at(-1)).toEqual(pill));
  // The strip says there's video to see.
  expect(tipped("Riya, camera on")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Expand the call" })).toHaveAttribute("data-tip", "Expand to see video");
});

test("once you shrink the call, only going fullscreen brings it back up", async () => {
  await start(riya(true));
  await userEvent.click(await screen.findByRole("button", { name: "Shrink the call" }));
  emit(riya(false));
  emit(riya(true));
  expect(screen.queryByRole("button", { name: "Shrink the call" })).toBeNull();
  emit(riya(true, true));
  expect(await screen.findByRole("button", { name: "Shrink the call" })).toBeInTheDocument();
});

test("dragging the strip bigger shows the video at that size", async () => {
  await start();
  act(() => resized(480, 300));
  expect(await screen.findByRole("button", { name: "Shrink the call" })).toBeInTheDocument();
  await waitFor(() => expect(sizes.at(-1)).toEqual([480, 300]));
});

test("the movie's keys work from the call window", async () => {
  await start();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard("f");
  expect(sent).toContainEqual({ type: "toggle_play" });
  expect(sent).toContainEqual({ type: "seek_by", seconds: 10 });
  expect(sent).toContainEqual({ type: "toggle_fullscreen" });
});

test("signalling goes to the engine addressed to the right person", async () => {
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  // We have the lower id, so we offer.
  await waitFor(() => expect(sent.some((m) => m.type === "signal" && m.to === "b")).toBe(true));
});

test("friends are asked for video only as big as it's shown, and none while shrunk", async () => {
  // Every observed tile is 320×200 CSS pixels on a 2× screen.
  class RO {
    constructor(private f: (e: { contentRect: { width: number; height: number } }[]) => void) {}
    observe() {
      this.f([{ contentRect: { width: 320, height: 200 } }]);
    }
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", RO);
  vi.stubGlobal("devicePixelRatio", 2);
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  const channel = FakePC.all[0].channels[0];
  channel.readyState = "open";
  channel.onopen?.();
  const wants = () => channel.sent.map((m) => JSON.parse(m).want);
  await waitFor(() => expect(wants().at(-1)).toEqual({ w: 0, h: 0 }));

  emit(riya(true)); // expands
  await waitFor(() => expect(wants().at(-1)).toEqual({ w: 640, h: 448 }));
  await userEvent.click(screen.getByRole("button", { name: "Shrink the call" }));
  await waitFor(() => expect(wants().at(-1)).toEqual({ w: 0, h: 0 }));
});

test("the mic shortcut works from any app and says so on the movie", async () => {
  await start();
  await waitFor(() => expect(listeners.has("call-shortcut")).toBe(true));
  act(() => listeners.get("call-shortcut")!({ payload: "mic" }));
  await waitFor(() => expect(sent).toContainEqual({ type: "set_call", mic: true, cam: false, screen: false }));
  expect(sent).toContainEqual({ type: "notify", text: "Mic on" });
  act(() => listeners.get("call-shortcut")!({ payload: "mic" }));
  await waitFor(() => expect(sent).toContainEqual({ type: "notify", text: "Mic muted" }));
});

test("on speakers with the mic on, it asks for headphones", async () => {
  speakers = true;
  await start();
  expect(screen.queryByRole("button", { name: "You're on speakers" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await userEvent.click(await screen.findByRole("button", { name: "You're on speakers" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Use headphones");
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.queryByRole("status")).toBeNull();
});

test("echo cancellation is on only on speakers, so headphones leave other apps' sound alone", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await start();
    await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
    await waitFor(() => expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ echoCancellation: false }) }));
    const first = (await getUserMedia.mock.results[0].value).getTracks()[0] as FakeTrack;

    // Headphones out: the mic is reopened with echo cancellation.
    speakers = true;
    await act(async () => void vi.advanceTimersByTime(5000));
    await waitFor(() => expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ echoCancellation: true }) }));
    expect(first.readyState).toBe("ended");
    await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: true }));
    const calls = getUserMedia.mock.calls.length;

    // Same output: left alone. Can't tell: cancel echo to be safe.
    await act(async () => void vi.advanceTimersByTime(5000));
    expect(getUserMedia.mock.calls.length).toBe(calls);
    speakers = null;
    await act(async () => void vi.advanceTimersByTime(5000));
    expect(getUserMedia.mock.calls.length).toBe(calls);

    // Headphones back in: off again.
    speakers = false;
    await act(async () => void vi.advanceTimersByTime(5000));
    await waitFor(() => expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ echoCancellation: false }) }));
  } finally {
    vi.useRealTimers();
  }
});

test("a chosen camera is used, and a missing one falls back to the default", async () => {
  localStorage.setItem(CALL_KEY, JSON.stringify({ camId: "usb-cam" }));
  getUserMedia.mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"));
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your camera on" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  expect(getUserMedia.mock.calls[0][0]).toEqual({ video: expect.objectContaining({ deviceId: { exact: "usb-cam" } }) });
  expect(getUserMedia.mock.calls[1][0]).toEqual({ video: expect.not.objectContaining({ deviceId: expect.anything() }) });
  await waitFor(() => expect(sent).toContainEqual({ type: "set_call", mic: false, cam: true, screen: false }));
});

test("voices and each friend have their own volume, remembered", async () => {
  await start(riya(true));
  await userEvent.click(await screen.findByRole("button", { name: "Call settings" }));
  fireEvent.change(screen.getByRole("slider", { name: "Voices volume" }), { target: { value: "0.9" } });
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).voices).toBeCloseTo(0.9);
  fireEvent.change(screen.getByRole("slider", { name: "Riya's volume" }), { target: { value: "0" } });
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).volumes).toEqual({ Riya: 0 });
  fireEvent.change(screen.getByRole("slider", { name: "Riya's volume" }), { target: { value: "0.5" } });
  await waitFor(() => expect(document.querySelector("audio")!.volume).toBeCloseTo(0.45));
  fireEvent.change(screen.getByRole("slider", { name: "How loud Riya is" }), { target: { value: "2.2" } });
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).volumes).toEqual({ Riya: 2.2 });
  expect(screen.getByText("220%")).toBeInTheDocument();
  expect(document.querySelector("audio")!.volume).toBe(1);
});

test("the call can relay through iroh, on its own or when forced, and says when it does", async () => {
  const turn = { urls: "turn:127.0.0.1:5000?transport=udp", username: "u", credential: "p" };
  await start({ ...riya(true), turn });
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  const servers = FakePC.all[0].config.iceServers!;
  expect(servers).toContainEqual(turn);
  expect(FakePC.all[0].config.iceTransportPolicy).toBe("all");

  await userEvent.click(await screen.findByRole("button", { name: "Call settings" }));
  await userEvent.click(screen.getByText("Troubleshooting"));
  await userEvent.click(screen.getByRole("checkbox", { name: "Always relay the call through iroh" }));
  await waitFor(() => expect(FakePC.all.at(-1)!.config.iceTransportPolicy).toBe("relay"));
  expect(FakePC.all[0].closed).toBe(true);
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).forceRelay).toBe(true);

  FakePC.candidateType = "relay";
  FakePC.all.at(-1)!.connectionState = "connected";
  expect(await screen.findByText("via iroh", {}, { timeout: 4000 })).toBeInTheDocument();
  expect(screen.getByText("Riya: relayed through iroh")).toBeInTheDocument();

  // Once iroh says how its own link travels, both places say so.
  const withIroh = (iroh: "direct" | "relayed"): Snapshot => ({
    ...room,
    turn,
    peers: riya(true).peers.map((p) => (p.id === "b" ? { ...p, iroh } : p)),
  });
  emit(withIroh("direct"));
  expect(await screen.findByText("via iroh · direct")).toBeInTheDocument();
  expect(screen.getByText("Riya: through iroh, which is direct (Mac to Mac)")).toBeInTheDocument();
  emit(withIroh("relayed"));
  expect(await screen.findByText("via iroh relay")).toBeInTheDocument();
  expect(screen.getByText("Riya: through iroh's relay servers (no direct link)")).toBeInTheDocument();
});

test("the mic is cleaned up out of the box, and can be tuned", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  // No settings needed: system noise suppression and levelling are on.
  await waitFor(() =>
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: expect.objectContaining({ noiseSuppression: true, autoGainControl: true }),
    }),
  );
  const mic = (await getUserMedia.mock.results[0].value).getTracks()[0] as FakeTrack;

  await userEvent.click(await screen.findByRole("button", { name: "Expand the call" }));
  await userEvent.click(screen.getByRole("button", { name: "Call settings" }));
  expect(screen.getByRole("checkbox", { name: "Noise suppression" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Set sensitivity automatically" })).toBeChecked();
  expect(screen.queryByRole("slider", { name: "Mic sensitivity" })).toBeNull();

  // Changes apply to the live mic and are remembered.
  await userEvent.click(screen.getByRole("checkbox", { name: "Adjust mic volume automatically" }));
  expect(mic.constraints.at(-1)).toMatchObject({ autoGainControl: false, noiseSuppression: true });
  fireEvent.change(screen.getByRole("slider", { name: "Mic input volume" }), { target: { value: "1.5" } });
  await userEvent.click(screen.getByRole("checkbox", { name: "Set sensitivity automatically" }));
  fireEvent.change(screen.getByRole("slider", { name: "Mic sensitivity" }), { target: { value: "-30" } });
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).micInput).toEqual({
    suppress: true,
    denoise: true,
    auto: false,
    thresholdDb: -65,
    volume: 1.5,
    autoGain: false,
  });
  await userEvent.click(screen.getByRole("checkbox", { name: "Noise suppression" }));
  expect(mic.constraints.at(-1)).toMatchObject({ noiseSuppression: false });
  expect(screen.queryByRole("checkbox", { name: "Set sensitivity automatically" })).toBeNull();
});

/** A pretend Web Audio engine that can stop, like macOS stops it on an
 * output change (plugging in headphones). */
class FakeAudio {
  static last: FakeAudio;
  state: string = "running";
  resumesTo = "running";
  onstatechange: (() => void) | null = null;
  out = new FakeTrack("audio");
  closed = false;
  audioWorklet = { addModule: async () => {} };
  currentTime = 0;
  constructor() {
    FakeAudio.last = this;
  }
  async resume() {
    this.state = this.resumesTo;
  }
  async close() {
    this.closed = true;
  }
  private node = () => ({ connect: (n: unknown) => n, disconnect: () => {} });
  createMediaStreamSource = this.node;
  createBiquadFilter = () => ({ ...this.node(), type: "", frequency: { value: 0 } });
  createGain = () => ({ ...this.node(), gain: { setTargetAtTime: () => {} } });
  createMediaStreamDestination = () => ({ ...this.node(), stream: new FakeStream([this.out]) });
  /** The engine stops (or starts again). */
  set(state: string) {
    this.state = state;
    this.onstatechange?.();
  }
}
class FakeWorkletNode {
  port = { postMessage: () => {}, onmessage: null };
  connect = (n: unknown) => n;
}

test("the processed mic is sent, and the plain mic while processing is stopped", async () => {
  vi.stubGlobal("AudioContext", FakeAudio);
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  const sender = () => FakePC.all[0].transceivers[0].sender.track;
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  const audio = FakeAudio.last;
  const raw = (await getUserMedia.mock.results[0].value).getTracks()[0] as FakeTrack;
  await waitFor(() => expect(sender()).toBe(audio.out));

  // Headphones plugged in: the engine stops and won't restart at once.
  audio.resumesTo = "suspended";
  act(() => audio.set("suspended"));
  await waitFor(() => expect(sender()).toBe(raw), { timeout: 2000 });
  await userEvent.click(screen.getByRole("button", { name: "Expand the call" }));
  await userEvent.click(screen.getByRole("button", { name: "Call settings" }));
  expect(await screen.findByText(/sending your mic as it is/)).toBeInTheDocument();

  // It comes back: processing again.
  act(() => audio.set("running"));
  await waitFor(() => expect(sender()).toBe(audio.out));
  expect(await screen.findByText("Quiet: nothing sent")).toBeInTheDocument();

  // Mic off lets go of everything.
  await userEvent.click(screen.getByRole("button", { name: "Mute your mic" }));
  await waitFor(() => expect(raw.readyState).toBe("ended"));
  expect(audio.out.readyState).toBe("ended");
  expect(audio.closed).toBe(true);
  expect(sender()).toBeNull();
});

/** The room with Riya sharing her screen (or not). */
const riyaShares = (on: boolean): Snapshot => ({
  ...room,
  peers: room.peers.map((p) => (p.id === "b" ? { ...p, screen: on } : p)),
});

test("sharing a window: pick it from the menu, then macOS's window picker", async () => {
  await start();
  // From the strip, the call opens up to ask what to share.
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  expect(await screen.findByRole("menu", { name: "Share" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("menuitem", { name: /A window/ }));

  await waitFor(() => expect(sent).toContainEqual({ type: "set_call", mic: false, cam: false, screen: true }));
  expect(chosen).toEqual(["window"]);
  expect(getDisplayMedia).toHaveBeenCalledWith({ video: expect.objectContaining({ frameRate: { max: 30 } }), audio: false });
  const track = (await getDisplayMedia.mock.results[0].value).getTracks()[0] as FakeTrack & { contentHint?: string };
  expect(track.contentHint).toBe("detail");
  // It goes out on the screen's own transceiver, next to the camera's.
  expect(FakePC.all[0].transceivers[2].sender.track).toBe(track);
  expect(sent).toContainEqual({ type: "notify", text: "Sharing a window" });
  expect(screen.getByRole("status")).toHaveTextContent("You're sharing a window");

  await userEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
  expect(track.readyState).toBe("ended");
  expect(FakePC.all[0].transceivers[2].sender.track).toBe(null);
  await waitFor(() => expect(sent.filter((c) => c.type === "set_call").at(-1)).toEqual({ type: "set_call", mic: false, cam: false, screen: false }));
});

test("the entire screen opens macOS's screen picker", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /Your entire screen/ }));
  await waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "set_call", screen: true })));
  expect(chosen).toEqual(["screen"]);
  expect(sent).toContainEqual({ type: "notify", text: "Sharing your screen" });
});

test("closing macOS's picker isn't an error", async () => {
  getDisplayMedia.mockImplementationOnce(async () => {
    await new Promise((r) => setTimeout(r, 700)); // a person looked, then closed it
    throw new DOMException("cancelled", "NotAllowedError");
  });
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(getDisplayMedia).toHaveBeenCalled());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(sent).not.toContainEqual(expect.objectContaining({ type: "set_call", screen: true }));
});

test("stopping from macOS's menu bar, or leaving the room, ends the share", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "set_call", screen: true })));
  const first = (await getDisplayMedia.mock.results[0].value).getTracks()[0] as FakeTrack;
  act(() => first.onended!());
  await waitFor(() => expect(sent.filter((c) => c.type === "set_call").at(-1)).toMatchObject({ screen: false }));
  expect(screen.getByRole("button", { name: "Share your screen" })).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(getDisplayMedia).toHaveBeenCalledTimes(2));
  const second = (await getDisplayMedia.mock.results[1].value).getTracks()[0] as FakeTrack;
  await waitFor(() => expect(screen.getByRole("button", { name: "Stop sharing your screen" })).toBeInTheDocument());
  emit({ ...EMPTY });
  await waitFor(() => expect(second.readyState).toBe("ended"));
});

test("a friend sharing brings the call up, big enough to read, with their screen on the big spot", async () => {
  await start();
  const pill = sizes.at(-1)!;
  expect(pill[1]).toBeLessThan(60);
  emit(riyaShares(true));
  await waitFor(() => expect(sizes.at(-1)).toEqual([640, 400]));
  expect(await screen.findByText("Riya's screen")).toBeInTheDocument();
  // Their screen is shown whole.
  expect(document.querySelector(".tile.screen")).not.toBeNull();

  // In the grid it's a tile of its own; clicking it puts it back on the big spot.
  await userEvent.click(screen.getByRole("button", { name: "Grid view" }));
  expect(screen.getByText("Riya's screen")).toBeInTheDocument();
  expect(screen.getByText("Riya")).toBeInTheDocument();
  await userEvent.click(screen.getByText("Riya's screen").closest(".tile")!);
  expect(screen.getByRole("button", { name: "Unpin" })).toBeInTheDocument();

  emit(riyaShares(false));
  await waitFor(() => expect(screen.queryByText("Riya's screen")).toBeNull());
});

test("when macOS refuses outright, it says where to allow screen sharing", async () => {
  getDisplayMedia.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /Your entire screen/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Screen & System Audio Recording");
});

/** Start sharing a window from the strip; resolves once it's going out. */
async function shareWindow() {
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "set_call", screen: true })));
}

test("your Mac's sound goes with the share, on its own track, and can be turned off", async () => {
  soundAvailable = true;
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  // Off until you choose it; then remembered.
  const box = await screen.findByRole("checkbox", { name: /Share sound from this Mac/ });
  expect(box).not.toBeChecked();
  await userEvent.click(box);
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).shareSound).toBe(true);
  await userEvent.click(screen.getByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(startShareSound).toHaveBeenCalledTimes(1));
  const sound = (await startShareSound.mock.results[0].value).track;
  await waitFor(() => expect(FakePC.all[0].transceivers[3].sender.track).toBe(sound));
  // The voice stays on its own transceiver.
  expect(FakePC.all[0].transceivers[0].sender.track).toBe(null);

  await userEvent.click(screen.getByRole("button", { name: "Stop sharing sound" }));
  expect(soundStops[0]).toHaveBeenCalled();
  expect(FakePC.all[0].transceivers[3].sender.track).toBe(null);
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).shareSound).toBe(false);
  // The screen is still shared.
  expect(FakePC.all[0].transceivers[2].sender.track).not.toBe(null);

  await userEvent.click(screen.getByRole("button", { name: "Share sound" }));
  await waitFor(() => expect(startShareSound).toHaveBeenCalledTimes(2));
  // Stopping the share stops its sound too.
  await userEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
  expect(soundStops[1]).toHaveBeenCalled();
});

test("by default only the screen goes, and sound can be added while sharing", async () => {
  soundAvailable = true;
  await start();
  await shareWindow();
  expect(startShareSound).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Share sound" })).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(screen.getByRole("button", { name: "Share sound" }));
  await waitFor(() => expect(startShareSound).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("button", { name: "Stop sharing sound" })).toHaveAttribute("aria-pressed", "true");
});

test("a Mac that can't share sound doesn't offer it", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await screen.findByRole("menu", { name: "Share" });
  expect(screen.queryByRole("checkbox", { name: /Share sound/ })).toBeNull();
  await userEvent.click(screen.getByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: "set_call", screen: true })));
  expect(startShareSound).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Share sound" })).toBeNull();
});

test("a friend's shared sound plays at its own volume", async () => {
  await start({ ...riyaShares(true), peers: riyaShares(true).peers.map((p) => (p.id === "b" ? { ...p, cam: true } : p)) });
  await screen.findByText("Riya's screen");
  const ofRiya = () => [...document.querySelectorAll("audio")].map((a) => a as HTMLAudioElement);
  // Her voice, and her screen's sound.
  await waitFor(() => expect(ofRiya()).toHaveLength(2));
  fireEvent.change(screen.getByRole("slider", { name: "Riya's screen sound volume" }), { target: { value: "0.3" } });
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).shareVolumes).toEqual({ Riya: 0.3 });
  await waitFor(() => expect(ofRiya()[1].volume).toBeCloseTo(0.3));
  expect(ofRiya()[0].volume).toBeCloseTo(1);
});

test("pin a friend while they share: they go big, their screen goes small", async () => {
  const both = { ...riyaShares(true), peers: riyaShares(true).peers.map((p) => (p.id === "b" ? { ...p, cam: true } : p)) };
  await start(both);
  await screen.findByText("Riya's screen");
  // Their screen takes the big spot by itself.
  expect(document.querySelector(".stage")).toHaveTextContent("Riya's screen");

  await userEvent.click(screen.getByRole("button", { name: "Pin Riya" }));
  expect(document.querySelector(".stage")).toHaveTextContent("Riya");
  expect(document.querySelector(".stage")).not.toHaveTextContent("Riya's screen");
  // The screen is still in view, small.
  expect(document.querySelector(".corner")).toHaveTextContent("Riya's screen");

  // Pinning the screen instead swaps them; unpinning goes back to automatic.
  await userEvent.click(screen.getByRole("button", { name: "Pin Riya's screen" }));
  expect(document.querySelector(".stage")).toHaveTextContent("Riya's screen");
  await userEvent.click(screen.getByRole("button", { name: "Unpin Riya's screen" }));
  expect(screen.queryByRole("button", { name: "Unpin" })).toBeNull();
  expect(document.querySelector(".stage")).toHaveTextContent("Riya's screen");
});

test("with room for it, the others sit in a filmstrip beside the big spot", async () => {
  class RO {
    constructor(private f: ResizeObserverCallback) {}
    observe(el: Element) {
      const big = el.classList.contains("call-area");
      this.f([{ contentRect: { width: big ? 800 : 200, height: big ? 450 : 112 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", RO);
  await start({ ...riyaShares(true), peers: riyaShares(true).peers.map((p) => (p.id === "b" ? { ...p, cam: true } : p)) });
  await screen.findByText("Riya's screen");
  await waitFor(() => expect(document.querySelector(".spotlight.strip-right")).not.toBeNull());
  const strip = document.querySelector(".filmstrip")!;
  // Riya's camera, and you (shown by default; you can hide yourself).
  expect(strip).toHaveTextContent("Riya");
  expect(strip).toHaveTextContent("Akshat");
  await userEvent.click(screen.getByRole("button", { name: "Show yourself" }));
  expect(document.querySelector(".filmstrip")).not.toHaveTextContent("Akshat");
  // Clicking a small tile brings it to the big spot.
  await userEvent.click(document.querySelector(".filmstrip .tile")!);
  expect(document.querySelector(".stage")).not.toHaveTextContent("Riya's screen");
});

test("buttons explain themselves on hover, inside the strip when it's collapsed", async () => {
  await start();
  await userEvent.hover(screen.getByRole("button", { name: "Turn your mic on" }));
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Unmute (M)");
  // Collapsed, there's no room above: the hint takes the people's place.
  expect(document.querySelector(".pill-hint")).not.toBeNull();
  await userEvent.unhover(screen.getByRole("button", { name: "Turn your mic on" }));
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

  emit(riya(true)); // expands
  await userEvent.hover(await screen.findByRole("button", { name: "Call settings" }));
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Settings: camera, mic and sound");
  expect(screen.getByRole("tooltip")).toHaveClass("tip");
});

test("hovering a friend in the strip keeps them there (no flicker)", async () => {
  await start(riya(false));
  const avatar = tipped("Riya");
  await userEvent.hover(avatar);
  await new Promise((r) => setTimeout(r, 450)); // past the tooltip delay
  expect(avatar).toBeInTheDocument();
  expect(document.querySelector(".pill-hint")).toBeNull();
});

test("Escape closes the share menu", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await screen.findByRole("menu", { name: "Share" });
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
});

/** The call shortcut was pressed, from any app. */
const press = async (action: string) => act(async () => listeners.get("call-shortcut")!({ payload: action }));
const live = (kind: string) =>
  getUserMedia.mock.calls.filter((c) => (kind === "audio" ? c[0].audio : c[0].video)).length;

test("hiding the call empties the window and turns off mic, camera and sound; showing it brings back all but the camera", async () => {
  await start(riya(true));
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await userEvent.click(screen.getByRole("button", { name: "Turn your camera on" }));
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: true, cam: true }));
  const tracks = await Promise.all(getUserMedia.mock.results.map(async (r) => (await r.value).getTracks()[0] as FakeTrack));
  const audio = document.querySelector("audio")!;
  expect(audio.muted).toBe(false);

  await press("hide");
  expect(document.body).not.toHaveTextContent("Riya");
  expect(document.querySelector("button, video")).toBeNull();
  expect(tracks.map((t) => t.readyState)).toEqual(["ended", "ended"]);
  expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: false, cam: false });
  // The same player, silenced: not a new one that has to start again.
  expect(document.querySelector("audio")).toBe(audio);
  expect(audio.muted).toBe(true);
  expect(frames.at(-1)).toBe(true);
  // No message on the movie: someone's looking.
  expect(sent.filter((c) => c.type === "notify" && /hid/i.test(String(c.text)))).toEqual([]);

  await press("hide");
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: true, cam: false }));
  expect(audio.muted).toBe(false);
  expect(frames.at(-1)).toBe(false);
  expect(screen.getByRole("button", { name: "Turn your camera on" })).toBeInTheDocument();
});

test("nothing in the call brings it back while it's hidden, or turns the mic on", async () => {
  await start(riya(false));
  await press("hide");
  emit(riya(true, true));
  emit(riyaShares(true));
  await press("mic");
  expect(document.body).toHaveTextContent("");
  expect(live("audio")).toBe(0);
  // "Show call" in the main window does.
  await act(async () => listeners.get("call-expand")!({ payload: null }));
  expect(document.querySelector(".stage")).toHaveTextContent("Riya's screen");
});

test("a mic still being opened when the call is hidden doesn't stay on", async () => {
  let open!: (s: FakeStream) => void;
  getUserMedia.mockImplementationOnce(() => new Promise((r) => (open = r)));
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  await press("hide");
  const track = new FakeTrack("audio");
  await act(async () => open(new FakeStream([track])));
  expect(track.readyState).toBe("ended");
  expect(sent.some((c) => c.type === "set_call" && c.mic)).toBe(false);
});

test("a friend's video can be hidden just for you, and isn't asked for meanwhile", async () => {
  class RO {
    constructor(private f: ResizeObserverCallback) {}
    observe() {
      this.f([{ contentRect: { width: 320, height: 200 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", RO);
  await start(riya(true));
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  const channel = FakePC.all[0].channels[0];
  channel.readyState = "open";
  channel.onopen?.();
  const want = () => JSON.parse(channel.sent.at(-1)!).want;
  expect(want().w).toBeGreaterThan(0);

  const before = sent.length;
  await userEvent.click(await screen.findByRole("button", { name: "Hide Riya's video" }));
  expect(want()).toEqual({ w: 0, h: 0 });
  expect(screen.getByText("Video hidden")).toBeInTheDocument();
  expect(sent.length).toBe(before); // nobody's told

  // Shrunk, their camera going off and on doesn't bring the call up.
  await userEvent.click(screen.getByRole("button", { name: "Shrink the call" }));
  emit(riya(false, true));
  emit(riya(true, true));
  expect(document.querySelector(".pill")).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Expand the call" }));
  await userEvent.click(screen.getByRole("button", { name: "Show Riya's video" }));
  expect(want().w).toBeGreaterThan(0);
});

test("the movie is turned down while a friend talks, unless you'd rather not", async () => {
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  let level = 0.3;
  FakePC.all[0].transceivers[0].receiver.getSynchronizationSources = () => [{ audioLevel: level }];
  const ducks = () => sent.filter((c) => c.type === "duck").map((c) => c.on);
  await waitFor(() => expect(ducks()).toEqual([true]), { timeout: 2000 });
  level = 0;
  await waitFor(() => expect(ducks()).toEqual([true, false]), { timeout: 3000 });
  await userEvent.click(screen.getByRole("button", { name: "Expand the call" }));
  await userEvent.click(screen.getByRole("button", { name: "Call settings" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Lower the movie while friends talk" }));
  level = 0.3;
  await new Promise((r) => setTimeout(r, 700));
  expect(ducks()).toEqual([true, false]);
});

test("with a Bluetooth headset, the Mac's own mic is used, so the movie keeps its full sound", async () => {
  builtIn = "MacBook Pro Microphone";
  const enumerateDevices = vi.fn(async () => [
    { kind: "audioinput", deviceId: "pods", label: "AirPods" },
    { kind: "audioinput", deviceId: "mac", label: "MacBook Pro Microphone" },
  ]);
  Object.assign(navigator.mediaDevices, { enumerateDevices });
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
  expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ deviceId: { exact: "mac" } }) });
});

test("picking a headset's mic says what it does to the movie, and offers the Mac's", async () => {
  headsets = ["AirPods"];
  localStorage.setItem(CALL_KEY, JSON.stringify({ micId: "pods" }));
  const pods = Object.assign(new FakeTrack("audio"), { label: "AirPods" });
  getUserMedia.mockResolvedValueOnce(new FakeStream([pods]));
  await start(riya(true));
  await userEvent.click(await screen.findByRole("button", { name: "Turn your mic on" }));
  await userEvent.click(await screen.findByRole("button", { name: "Use the Mac's mic" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  expect(JSON.parse(localStorage.getItem(CALL_KEY)!).micId).toBe("");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Use the Mac's mic" })).toBeNull());
});

test("a mic that's unplugged is replaced by the default one, not left off", async () => {
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ mic: true }));
  const mic = (await getUserMedia.mock.results[0].value).getTracks()[0] as FakeTrack;
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(now + 60_000);
  await act(async () => mic.onended?.());
  clock.mockRestore();
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: true }));
});

test("the first time ever, mic names are blank until one is open: the headset's is let go for the Mac's", async () => {
  builtIn = "MacBook Pro Microphone";
  const enumerateDevices = vi.fn(async () => {
    const allowed = getUserMedia.mock.calls.length > 0;
    return ["AirPods", "MacBook Pro Microphone"].map((label, i) => ({
      kind: "audioinput",
      deviceId: allowed ? `d${i}` : "",
      label: allowed ? label : "",
    }));
  });
  Object.assign(navigator.mediaDevices, { enumerateDevices });
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ deviceId: { exact: "d1" } }) });
  const headset = (await getUserMedia.mock.results[0].value).getTracks()[0] as FakeTrack;
  expect(headset.readyState).toBe("ended");
});

test("hiding the call brings the movie back up, though a friend is still talking", async () => {
  await start();
  await waitFor(() => expect(FakePC.all).toHaveLength(1));
  FakePC.all[0].transceivers[0].receiver.getSynchronizationSources = () => [{ audioLevel: 0.3 }];
  const ducks = () => sent.filter((c) => c.type === "duck").map((c) => c.on);
  await waitFor(() => expect(ducks()).toEqual([true]), { timeout: 2000 });
  await press("hide");
  await waitFor(() => expect(ducks()).toEqual([true, false]), { timeout: 1000 });
  await new Promise((r) => setTimeout(r, 500));
  expect(ducks()).toEqual([true, false]);
});

test("leaving the room while the call is hidden gives the next call a normal window, at its old size", async () => {
  await start(riya(true));
  const size = localStorage.getItem(CALL_KEY);
  await press("hide");
  act(() => resized(...sizes.at(-1)!)); // macOS reports the shrink
  expect(frames.at(-1)).toBe(true);
  emit({ ...EMPTY });
  await waitFor(() => expect(frames.at(-1)).toBe(false));
  expect(localStorage.getItem(CALL_KEY)).toBe(size);
  emit(riya(true));
  expect(document.body).toHaveTextContent("Riya");
});

test("hiding the call stops your share and pauses the movie, and neither starts again by itself", async () => {
  await start(riya(true));
  await shareWindow();
  const share = (await getDisplayMedia.mock.results[0].value).getTracks()[0] as FakeTrack;
  await press("hide");
  expect(share.readyState).toBe("ended");
  await waitFor(() => expect(sent.filter((c) => c.type === "set_call").at(-1)).toMatchObject({ screen: false }));
  expect(sent.filter((c) => c.type === "pause")).toHaveLength(1);
  expect(sent.some((c) => c.type === "notify" && /Stopped/.test(String(c.text)))).toBe(false);

  await press("hide");
  expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  expect(sent.filter((c) => c.type === "pause" || c.type === "toggle_play")).toHaveLength(1);
});

test("a share still being picked when the call is hidden never starts", async () => {
  let pick!: (s: FakeStream) => void;
  getDisplayMedia.mockImplementationOnce(() => new Promise((r) => (pick = r)));
  await start();
  await userEvent.click(screen.getByRole("button", { name: "Share your screen" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /A window/ }));
  await waitFor(() => expect(getDisplayMedia).toHaveBeenCalled());
  await press("hide");
  const track = new FakeTrack("video");
  await act(async () => pick(new FakeStream([track])));
  expect(track.readyState).toBe("ended");
  expect(sent.some((c) => c.type === "set_call" && c.screen)).toBe(false);
});

test("hiding the call leaves alone whatever's unticked in Settings", async () => {
  await start(riya(true));
  await userEvent.click(screen.getByRole("button", { name: "Turn your mic on" }));
  await userEvent.click(screen.getByRole("button", { name: "Turn your camera on" }));
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: true, cam: true }));
  await shareWindow();
  // Chosen in the other window, after this one opened.
  localStorage.setItem(HIDE_KEY, JSON.stringify({ mic: false, cam: false, sound: false, share: false, pause: false }));
  const before = sent.length;
  await press("hide");
  expect(document.body).toHaveTextContent("");
  expect(document.querySelector("audio")!.muted).toBe(false);
  // The mic can still be turned off and on from the keyboard.
  await press("mic");
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: false }));
  await press("mic");
  await waitFor(() => expect(sent.at(-1)).toMatchObject({ type: "set_call", mic: true, cam: true, screen: true }));
  expect(sent.slice(before).some((c) => c.type === "pause")).toBe(false);
});
