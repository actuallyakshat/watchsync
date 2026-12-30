// Call settings dialog: camera, mic (with live meter and voice gate),
// speaker (where supported), voices volume, and connection troubleshooting.
import { useEffect, useRef, useState } from "react";
import { CAN_PICK_SPEAKER, MAX_VOICE_VOLUME, pathLabel } from "./callMedia";
import type { Kind, Path } from "./mesh";
import type { MicSettings } from "./micChain";
import type { CallPrefs } from "./prefs";

export type MeterReading = { level: number; open: boolean; thresholdDb: number } | "unprocessed" | null;

const dbOf = (level: number) => 20 * Math.log10(Math.max(level, 1e-6));
/** Where a level sits on the meter, 0–100 (−70 dB to 0 dB). */
const meterPct = (db: number) => Math.min(100, Math.max(0, ((db + 70) / 70) * 100));

/** Camera, mic (and speaker, where WebKit allows) and how loud voices are. */
export function CallSettings({
  prefs,
  onVoices,
  onDevice,
  onSpeaker,
  headsetMic,
  onDuck,
  friends,
  onVolume,
  onForceRelay,
  onMicInput,
  micMeter,
  paths,
  relayAvailable,
  onClose,
}: {
  prefs: CallPrefs;
  onVoices: (v: number) => void;
  onDevice: (kind: Kind, id: string) => void;
  onSpeaker: (id: string) => void;
  /** The mic in use is a Bluetooth headset's. */
  headsetMic: boolean;
  onDuck: (on: boolean) => void;
  friends: { id: string; name: string; volume: number }[];
  onVolume: (name: string, v: number) => void;
  onForceRelay: (on: boolean) => void;
  onMicInput: (s: MicSettings) => void;
  /** Live input level and gate state; "unprocessed" if the mic is sent as
   * it is; null with the mic off. */
  micMeter: () => MeterReading;
  paths: { id: string; name: string; path: Path | null; iroh: "direct" | "relayed" | null }[];
  relayAvailable: boolean;
  onClose: () => void;
}) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    const load = () => void md.enumerateDevices().then(setDevices).catch(() => {});
    load();
    md.addEventListener?.("devicechange", load);
    return () => md.removeEventListener?.("devicechange", load);
  }, []);
  const of = (kind: MediaDeviceKind) => devices.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default");
  const select = (label: string, kind: MediaDeviceKind, value: string, onChange: (id: string) => void) => (
    <label className="call-setting">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        <option value="">System default</option>
        {of(kind).map((d, i) => (
          <option key={d.deviceId} value={d.deviceId}>
            {d.label || `${label} ${i + 1}`}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="call-settings" role="dialog" aria-label="Call settings">
      {select("Camera", "videoinput", prefs.camId, (id) => onDevice("video", id))}
      {select("Microphone", "audioinput", prefs.micId, (id) => onDevice("audio", id))}
      {headsetMic && (
        <p className="call-hint warn">
          This headset's mic makes everything you hear, the movie too, sound like a phone call.
          {prefs.micId && (
            <button className="call-link" onClick={() => onDevice("audio", "")}>
              Use the Mac's mic
            </button>
          )}
        </p>
      )}
      <MicInput settings={prefs.micInput} onChange={onMicInput} meter={micMeter} />
      {CAN_PICK_SPEAKER && select("Speaker", "audiooutput", prefs.speakerId, onSpeaker)}
      <label className="call-setting range">
        <span>Voices</span>
        <input
          type="range"
          min={0}
          max={MAX_VOICE_VOLUME}
          step={0.05}
          value={prefs.voices}
          onChange={(e) => onVoices(Number(e.target.value))}
          aria-label="Voices volume"
        />
        <output className="call-value">{Math.round(prefs.voices * 100)}%</output>
      </label>
      {friends.map((f) => (
        <label key={f.id} className="call-setting friend range">
          <span>{f.name}</span>
          <input
            type="range"
            min={0}
            max={MAX_VOICE_VOLUME}
            step={0.05}
            value={f.volume}
            onChange={(e) => onVolume(f.name, Number(e.target.value))}
            aria-label={`How loud ${f.name} is`}
          />
          <output className="call-value">{Math.round(f.volume * 100)}%</output>
        </label>
      ))}
      <label className="call-check">
        <input type="checkbox" checked={prefs.duck} onChange={(e) => onDuck(e.target.checked)} />
        Lower the movie while friends talk
      </label>
      <details className="call-trouble">
        <summary>Troubleshooting</summary>
        <label className="call-check">
          <input
            type="checkbox"
            checked={prefs.forceRelay}
            disabled={!relayAvailable}
            onChange={(e) => onForceRelay(e.target.checked)}
          />
          Always relay the call through iroh
        </label>
        <p className="call-hint">
          Normally used only when your Macs can't connect directly. Turn on to test it, or if the call cuts out.
        </p>
        {paths.map((p) => (
          <p key={p.id} className="call-path">
            {p.name}: {pathLabel(p.path, p.iroh, "settings")}
          </p>
        ))}
      </details>
      <button className="call-settings-done" onClick={onClose}>
        Done
      </button>
    </div>
  );
}

/** Noise suppression, sensitivity, input volume, and a live meter. */
function MicInput({
  settings: s,
  onChange,
  meter,
}: {
  settings: MicSettings;
  onChange: (s: MicSettings) => void;
  meter: () => MeterReading;
}) {
  const [reading, setLive] = useState(meter);
  const live = typeof reading === "object" ? reading : null;
  const read = useRef(meter);
  read.current = meter;
  useEffect(() => {
    const timer = setInterval(() => setLive(read.current()), 100);
    return () => clearInterval(timer);
  }, []);
  const set = (change: Partial<MicSettings>) => onChange({ ...s, ...change });
  const threshold = s.auto ? (live?.thresholdDb ?? null) : s.thresholdDb;

  return (
    <div className="mic-input">
      <div className="mic-meter" aria-hidden="true">
        <i className={live?.open ? "open" : ""} style={{ width: `${live ? meterPct(dbOf(live.level)) : 0}%` }} />
        {s.suppress && threshold !== null && <b style={{ left: `${meterPct(threshold)}%` }} />}
      </div>
      <p className="call-hint" aria-live="polite">
        {reading === "unprocessed"
          ? "Mic processing isn't available right now: sending your mic as it is."
          : !live
            ? "Turn your mic on to test it."
            : live.open
              ? "Sending your voice"
              : "Quiet: nothing sent"}
      </p>
      <label className="call-check">
        <input type="checkbox" checked={s.suppress} onChange={(e) => set({ suppress: e.target.checked })} />
        Noise suppression
      </label>
      <p className="call-hint">Keeps typing, clicks and background noise out. Your voice opens it.</p>
      {s.suppress && (
        <>
          <label className="call-check">
            <input type="checkbox" checked={s.denoise} onChange={(e) => set({ denoise: e.target.checked })} />
            Remove noise while you talk too
          </label>
          <label className="call-check">
            <input type="checkbox" checked={s.auto} onChange={(e) => set({ auto: e.target.checked })} />
            Set sensitivity automatically
          </label>
          {!s.auto && (
            <label className="call-setting">
              <span>Sensitivity</span>
              <input
                type="range"
                min={-80}
                max={-15}
                step={1}
                value={-s.thresholdDb - 95}
                onChange={(e) => set({ thresholdDb: -95 - Number(e.target.value) })}
                aria-label="Mic sensitivity"
                data-tip="More sensitive picks up quieter speech, and more noise"
              />
            </label>
          )}
        </>
      )}
      <label className="call-setting">
        <span>Input volume</span>
        <input
          type="range"
          min={0}
          max={2}
          step={0.05}
          value={s.volume}
          onChange={(e) => set({ volume: Number(e.target.value) })}
          aria-label="Mic input volume"
        />
      </label>
      <label className="call-check">
        <input type="checkbox" checked={s.autoGain} onChange={(e) => set({ autoGain: e.target.checked })} />
        Adjust mic volume automatically
      </label>
    </div>
  );
}
