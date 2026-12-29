// Pure WebRTC media, SDP, and encoding helpers shared by peer links.

export const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

/** Sent at most this fast; adaptive bitrate works below it. */
export const MAX_VIDEO_BITRATE = 2_500_000;
/** ...and in a two-person call over a direct link, where there's only one
 * picture to send and no relay to squeeze through. */
export const DUO_VIDEO_BITRATE = 4_000_000;
/** Bitrate floor for a small but visible picture. */
export const MIN_VIDEO_BITRATE = 150_000;
const FULL_HD = 1920 * 1080;
/** A shared screen: sharp text matters more than smooth motion. */
export const SCREEN_BITRATE = 4_000_000;
export const SCREEN_FRAMERATE = 30;

export interface Size {
  w: number;
  h: number;
}

/** How to encode our camera for someone showing it at `want` device pixels
 * (null: they haven't said, so send everything; 0×0: they aren't looking).
 * Tiles crop to fill, so the picture must cover the tile in both directions. */
export function encodingFor(src: Size | null, want: Size | null, max = MAX_VIDEO_BITRATE): { active: boolean; scale: number; maxBitrate: number } {
  if (want && (want.w <= 0 || want.h <= 0)) return { active: false, scale: 1, maxBitrate: MIN_VIDEO_BITRATE };
  if (!want || !src || src.w <= 0 || src.h <= 0) return { active: true, scale: 1, maxBitrate: max };
  const scale = Math.max(1, Math.min(src.w / want.w, src.h / want.h));
  const pixels = (src.w / scale) * (src.h / scale);
  // Bitrate grows a little slower than the pixel count.
  const maxBitrate = Math.round(Math.min(max, Math.max(MIN_VIDEO_BITRATE, max * (pixels / FULL_HD) ** 0.75)));
  return { active: true, scale: Math.round(scale * 100) / 100, maxBitrate };
}

/** Voice bitrate. Opus defaults to ~32 kbps, which sounds like a phone;
 * Discord sends about 64. Even four people stay well under 1 Mbps. */
export const VOICE_BITRATE = 96_000;
const OPUS_PARAMS: Record<string, string> = {
  maxaveragebitrate: String(VOICE_BITRATE),
  maxplaybackrate: "48000",
  "sprop-maxcapturerate": "48000",
  useinbandfec: "1",
};

/** Asks the other side to send full-band, high-bitrate Opus. Applied to
 * the description we *receive*: WebRTC sets up our encoder from their
 * Opus parameters, so this is what changes the sound we send. */
export function richOpus(sdp: string): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(eol);
  const pts = new Set<string>();
  for (const l of lines) {
    const m = /^a=rtpmap:(\d+) opus\/48000/i.exec(l);
    if (m) pts.add(m[1]);
  }
  if (!pts.size) return sdp;
  const fmtp = (pt: string, existing: string) => {
    const params = new Map<string, string>();
    for (const kv of existing.split(";")) {
      const [k, v = ""] = kv.trim().split("=");
      if (k) params.set(k, v);
    }
    for (const [k, v] of Object.entries(OPUS_PARAMS)) params.set(k, v);
    return `a=fmtp:${pt} ${[...params].map(([k, v]) => `${k}=${v}`).join(";")}`;
  };
  const withFmtp = new Set<string>();
  const out = lines.map((l) => {
    const m = /^a=fmtp:(\d+) (.*)$/.exec(l);
    if (!m || !pts.has(m[1])) return l;
    withFmtp.add(m[1]);
    return fmtp(m[1], m[2]);
  });
  return out
    .flatMap((l) => {
      const m = /^a=rtpmap:(\d+) /.exec(l);
      return m && pts.has(m[1]) && !withFmtp.has(m[1]) ? [l, fmtp(m[1], "")] : [l];
    })
    .join(eol);
}

/** Round a tile's size so tiny resizes don't renegotiate quality. */
export function roundSize({ w, h }: Size): Size {
  const step = (n: number) => (n <= 0 ? 0 : Math.ceil(n / 64) * 64);
  return { w: step(w), h: step(h) };
}

/** H.264 first: Macs encode and decode it in hardware. */
export function preferHardwareVideo(t: RTCRtpTransceiver | null) {
  const caps = typeof RTCRtpReceiver !== "undefined" ? RTCRtpReceiver.getCapabilities?.("video") : null;
  if (!t || !caps || !t.setCodecPreferences) return;
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === "video/h264");
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== "video/h264");
  try {
    t.setCodecPreferences([...h264, ...rest]);
  } catch {
    // Keep the browser's order.
  }
}

/** Apply encoding parameters to a sender, falling back to `fallback` if WebKit
 * rejects one of the primary fields (such as `active` or `degradationPreference`). */
export async function applyEncoding(
  sender: RTCRtpSender,
  primary: Partial<RTCRtpEncodingParameters>,
  fallback: Partial<RTCRtpEncodingParameters>,
  degradationPreference?: "balanced" | "maintain-framerate" | "maintain-resolution",
) {
  const p = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
  if (!p.encodings?.length) p.encodings = [{}];
  Object.assign(p.encodings[0], primary);
  if (degradationPreference) p.degradationPreference = degradationPreference;
  try {
    await sender.setParameters(p);
  } catch {
    const q = sender.getParameters();
    if (!q.encodings?.length) q.encodings = [{}];
    Object.assign(q.encodings[0], fallback);
    await sender.setParameters(q);
  }
}
