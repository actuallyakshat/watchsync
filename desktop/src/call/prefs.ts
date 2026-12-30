import { MAX_VOICE_VOLUME } from "./callMedia";
import { DEFAULT_MIC, type MicSettings } from "./micChain";

// Call settings remembered on this Mac. The mic starts off the first time;
// after that a room starts with it the way you last left it. The camera
// always starts off (`cam` is kept, but not used to turn it on).
export interface CallPrefs {
  mic: boolean;
  cam: boolean;
  /** Leave your own camera out of the filmstrip (or corner). */
  hideSelf: boolean;
  layout: "speaker" | "grid";
  /** Size of the expanded call window (logical pixels). */
  size: { width: number; height: number };
  /** Everyone's voices (0–3, where 1 = 100%), and per person, by name. */
  voices: number;
  volumes: Record<string, number>;
  /** How loud each friend's shared sound plays (0–1), by name. */
  shareVolumes: Record<string, number>;
  /** Share your Mac's sound along with your screen (off until you choose). */
  shareSound: boolean;
  /** Turn the movie down while a friend talks. */
  duck: boolean;
  /** Chosen devices ("" = the system default). */
  micId: string;
  camId: string;
  speakerId: string;
  /** Troubleshooting: always relay through iroh, even when direct works. */
  forceRelay: boolean;
  /** How your mic is cleaned up before it's sent. */
  micInput: MicSettings;
}

export const CALL_KEY = "watchsync.call";

export const DEFAULT_PREFS: CallPrefs = {
  mic: false,
  cam: false,
  hideSelf: false,
  layout: "speaker",
  size: { width: 320, height: 200 },
  voices: 1,
  volumes: {},
  shareVolumes: {},
  shareSound: false,
  duck: true,
  micId: "",
  camId: "",
  speakerId: "",
  forceRelay: false,
  micInput: DEFAULT_MIC,
};

export function loadPrefs(): CallPrefs {
  try {
    const p = JSON.parse(localStorage.getItem(CALL_KEY) ?? "null");
    if (!p || typeof p !== "object") return DEFAULT_PREFS;
    const size =
      p.size && Number.isFinite(p.size.width) && Number.isFinite(p.size.height)
        ? { width: clamp(p.size.width, 160, 4000), height: clamp(p.size.height, 100, 3000) }
        : DEFAULT_PREFS.size;
    return {
      mic: p.mic === true,
      cam: p.cam === true,
      hideSelf: p.hideSelf === true,
      layout: p.layout === "grid" ? "grid" : "speaker",
      size,
      voices: voiceVolume(p.voices),
      volumes: volumes(p.volumes, voiceVolume),
      shareVolumes: volumes(p.shareVolumes, shareVolume),
      shareSound: p.shareSound === true,
      duck: p.duck !== false,
      micId: typeof p.micId === "string" ? p.micId : "",
      camId: typeof p.camId === "string" ? p.camId : "",
      speakerId: typeof p.speakerId === "string" ? p.speakerId : "",
      forceRelay: p.forceRelay === true,
      micInput: micSettings(p.micInput),
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(p: CallPrefs) {
  try {
    localStorage.setItem(CALL_KEY, JSON.stringify(p));
  } catch {
    // Storage full or unavailable.
  }
}

function micSettings(m: unknown): MicSettings {
  if (!m || typeof m !== "object") return DEFAULT_MIC;
  const o = m as Record<string, unknown>;
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const num = (v: unknown, fallback: number, lo: number, hi: number) =>
    typeof v === "number" && Number.isFinite(v) ? clamp(v, lo, hi) : fallback;
  return {
    suppress: bool(o.suppress, DEFAULT_MIC.suppress),
    denoise: bool(o.denoise, DEFAULT_MIC.denoise),
    auto: bool(o.auto, DEFAULT_MIC.auto),
    thresholdDb: num(o.thresholdDb, DEFAULT_MIC.thresholdDb, -80, -10),
    volume: num(o.volume, DEFAULT_MIC.volume, 0, 2),
    autoGain: bool(o.autoGain, DEFAULT_MIC.autoGain),
  };
}

const volumes = (o: unknown, parse: (v: unknown) => number): Record<string, number> =>
  Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).map(([k, v]) => [k, parse(v)]));
const voiceVolume = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? clamp(v, 0, MAX_VOICE_VOLUME) : 1);
const shareVolume = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? clamp(v, 0, 1) : 1);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
