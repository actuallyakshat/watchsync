// One shared 48 kHz AudioContext for the call window (used by the mic chain,
// shared Mac sound, and natural voice boost on playback). WebKit on macOS
// shares one GPU audio engine across the window; opening a second AudioContext
// — especially at a different hardware sample rate like 44.1 kHz alongside
// the 48 kHz mic chain — can wedge WebKit's audio unit into silence or white
// noise until restart.

export const CALL_SAMPLE_RATE = 48000;
const START_TIMEOUT_MS = 800;
/** A stopped audio engine gets this long to restart before falling back. */
export const FALLBACK_MS = 500;
const RETRY_RESUME_MS = 200;

export interface SharedAudio {
  ctx: AudioContext;
  running(): boolean;
  onRunning(f: (running: boolean) => void): void;
  release(): void;
}

interface State {
  ctx: AudioContext;
  ctor: typeof AudioContext;
  refs: number;
  modules: Map<string, Promise<void>>;
  listeners: Set<(running: boolean) => void>;
  wasRunning: boolean;
  retry: ReturnType<typeof setTimeout> | undefined;
  fallback: ReturnType<typeof setTimeout> | undefined;
}

let shared: State | null = null;

function notify(s: State, running: boolean) {
  if (running === s.wasRunning) return;
  s.wasRunning = running;
  for (const f of s.listeners) f(running);
}

function teardown(s: State) {
  clearTimeout(s.retry);
  clearTimeout(s.fallback);
  s.retry = undefined;
  s.fallback = undefined;
  s.listeners.clear();
  s.ctx.onstatechange = null;
  if (shared === s) shared = null;
  void s.ctx.close().catch(() => {});
}

function getOrCreate(): State {
  if (shared && shared.ctx.state !== "closed" && shared.ctor === AudioContext) return shared;
  if (shared) teardown(shared);
  // Pinned to 48 kHz: matches WebRTC Opus and prevents a Bluetooth headset in
  // call mode (16–24 kHz) or 44.1 kHz headphones from forcing a sample-rate
  // mismatch inside WebKit's GPU audio process.
  const ctx = new AudioContext({ latencyHint: "interactive", sampleRate: CALL_SAMPLE_RATE });
  const s: State = {
    ctx,
    ctor: AudioContext,
    refs: 0,
    modules: new Map(),
    listeners: new Set(),
    wasRunning: true,
    retry: undefined,
    fallback: undefined,
  };
  ctx.onstatechange = () => {
    clearTimeout(s.retry);
    clearTimeout(s.fallback);
    if (ctx.state === "running") return notify(s, true);
    if (ctx.state === "closed") return;
    // "suspended" or WebKit's "interrupted" (e.g. headphones plugged in or a
    // Core Audio tap starting): try to resume immediately, retry once after
    // Core Audio settles, and fall back to the raw mic if it stays down.
    void ctx.resume().catch(() => {});
    s.retry = setTimeout(() => {
      if (shared === s && ctx.state !== "running" && ctx.state !== "closed") void ctx.resume().catch(() => {});
    }, RETRY_RESUME_MS);
    s.fallback = setTimeout(() => {
      if (shared === s) notify(s, (ctx.state as string) === "running");
    }, FALLBACK_MS);
  };
  shared = s;
  return s;
}

/** Ask WebKit to resume the shared context (call inside a user gesture). */
export function resumeSharedAudio() {
  if (shared && shared.ctx.state !== "running" && shared.ctx.state !== "closed") {
    void shared.ctx.resume().catch(() => {});
  }
}

/** Acquire the call window's shared 48 kHz AudioContext, and register
 * `moduleUrl` on it when provided. Caller must call `release()` when done. */
export async function acquireAudioContext(moduleUrl?: URL): Promise<SharedAudio | null> {
  if (typeof AudioContext === "undefined") return null;
  if (moduleUrl && typeof AudioWorkletNode === "undefined") return null;
  const s = getOrCreate();
  s.refs++;
  try {
    if (moduleUrl) {
      const key = moduleUrl.href;
      let loading = s.modules.get(key);
      if (!loading) {
        loading = s.ctx.audioWorklet.addModule(moduleUrl).catch((e) => {
          s.modules.delete(key);
          throw e;
        });
        s.modules.set(key, loading);
      }
      await loading;
    }
    if (s.ctx.state !== "running") {
      await Promise.race([s.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, START_TIMEOUT_MS))]);
    }
    if (s.ctx.state !== "running") throw new Error(`audio ${s.ctx.state}`);
  } catch (e) {
    s.refs--;
    if (s.refs <= 0) teardown(s);
    throw e;
  }

  let released = false;
  let listener: ((running: boolean) => void) | null = null;
  return {
    ctx: s.ctx,
    running: () => !released && s.wasRunning,
    onRunning: (f) => {
      if (listener) s.listeners.delete(listener);
      listener = f;
      if (!released) s.listeners.add(f);
    },
    release: () => {
      if (released) return;
      released = true;
      if (listener) s.listeners.delete(listener);
      listener = null;
      s.refs--;
      if (s.refs <= 0) teardown(s);
    },
  };
}
