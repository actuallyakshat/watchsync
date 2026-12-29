import { useEffect, useRef, useState } from "react";
import { cleanName, MAX_NAME } from "../name";
import type { PlayerSetup } from "../api";
import type { UpdateState } from "../update";
import { CheckIcon } from "./Icons";
import { saveHideActions, savedHideActions, type HideActions } from "../hideActions";
import { DEFAULT_SHORTCUTS, fromEvent, label, TRIPLE_SHIFT, type Shortcuts } from "../shortcuts";
import { useInstallAction } from "../useInstallAction";

interface Props {
  name: string;
  version: string;
  update: UpdateState;
  onRename: (name: string) => void;
  onCheck: () => void;
  onUpdate: () => void;
  setup: PlayerSetup | null;
  onInstallHelpers: () => Promise<void>;
  shortcuts: Shortcuts;
  /** Rejects with a message if the shortcuts can't be used. */
  onShortcuts: (s: Shortcuts) => Promise<void>;
}

export function Settings({ name, version, update, onRename, onCheck, onUpdate, setup, onInstallHelpers, shortcuts, onShortcuts }: Props) {
  return (
    <div className="settings">
      <h1 className="page-title">Settings</h1>
      <NameSection name={name} onRename={onRename} />
      <ShortcutsSection shortcuts={shortcuts} onChange={onShortcuts} />
      <HideSection />
      {setup && <HelpersSection setup={setup} onInstall={onInstallHelpers} />}
      <UpdatesSection version={version} update={update} onCheck={onCheck} onUpdate={onUpdate} />
    </div>
  );
}

function NameSection({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  const [draft, setDraft] = useState(name);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Follow the engine's name until the person starts typing.
  useEffect(() => setDraft(name), [name]);
  useEffect(() => () => clearTimeout(savedTimer.current), []);

  const clean = cleanName(draft);
  const changed = clean !== null && clean !== name;

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clean || !changed) return;
    onRename(clean);
    setSaved(true);
    clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 2000);
  };

  return (
    <section className="setting" aria-labelledby="name-head">
      <div className="setting-text">
        <h2 id="name-head">Display name</h2>
        <p>What friends see in the room and in messages like "{clean ?? name} paused".</p>
      </div>
      <form className="setting-control join" onSubmit={save}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={MAX_NAME}
          aria-label="Display name"
          spellCheck={false}
          autoCorrect="off"
          className="name-input"
        />
        <button className="primary" type="submit" disabled={!changed}>
          {saved ? "Saved" : "Save"}
        </button>
      </form>
    </section>
  );
}

function UpdatesSection({
  version,
  update,
  onCheck,
  onUpdate,
}: {
  version: string;
  update: UpdateState;
  onCheck: () => void;
  onUpdate: () => void;
}) {
  let status: React.ReactNode = null;
  let action: React.ReactNode = (
    <button className="ghost" onClick={onCheck}>
      Check for updates
    </button>
  );
  switch (update.kind) {
    case "checking":
      status = (
        <>
          <span className="spinner" /> Checking for updates…
        </>
      );
      action = null;
      break;
    case "latest":
      status = (
        <>
          <CheckIcon /> You're up to date
        </>
      );
      break;
    case "check_failed":
      status = <span className="bad">Couldn't reach GitHub. Check your internet connection.</span>;
      action = (
        <button className="ghost" onClick={onCheck}>
          Try again
        </button>
      );
      break;
    case "available":
      status = <span className="signal-text">WatchSync {update.version} is available</span>;
      action = (
        <button className="primary" onClick={onUpdate}>
          Update to {update.version}
        </button>
      );
      break;
    case "installing":
      status = (
        <>
          <span className="spinner" /> {update.percent === null ? "Updating…" : `Downloading ${update.percent}%`}
        </>
      );
      action = null;
      break;
    case "failed":
      status = <span className="bad" title={update.message}>The update didn't install: {update.message}</span>;
      action = (
        <button className="primary" onClick={onUpdate}>
          Try again
        </button>
      );
      break;
  }

  return (
    <section className="setting" aria-labelledby="updates-head">
      <div className="setting-text">
        <h2 id="updates-head">Updates</h2>
        <p>
          You have WatchSync <span className="mono">{version}</span>. It looks for new versions on its own and shows
          them in the sidebar.
        </p>
        {status && (
          <p className="setting-status" aria-live="polite">
            {status}
          </p>
        )}
      </div>
      <div className="setting-control">{action}</div>
    </section>
  );
}

/** mpv and croc, which WatchSync uses under the hood. */
function HelpersSection({ setup, onInstall }: { setup: PlayerSetup; onInstall: () => Promise<void> }) {
  const { busy, error, run: install } = useInstallAction(onInstall);
  const missing = [!setup.installed && "mpv", !setup.croc && "croc"].filter(Boolean) as string[];

  return (
    <section className="setting" aria-labelledby="helpers-head">
      <div className="setting-text">
        <h2 id="helpers-head">Helper apps</h2>
        <ul className="helpers">
          <li>
            <span className={`person-dot ${setup.installed ? "match" : "mismatch"}`} />
            mpv plays the movie {setup.installed ? "" : "(not installed)"}
          </li>
          <li>
            <span className={`person-dot ${setup.croc ? "match" : "mismatch"}`} />
            croc sends movies to friends {setup.croc ? "" : "(not installed)"}
          </li>
        </ul>
        {missing.length > 0 && !setup.has_brew && (
          <p>Install with Homebrew in Terminal: brew install {missing.join(" ")}</p>
        )}
        {error && <p className="error-text">{error}</p>}
      </div>
      <div className="setting-control">
        {missing.length === 0 ? (
          <span className="setting-status">
            <CheckIcon /> All set
          </span>
        ) : (
          setup.has_brew && (
            <button className="primary" onClick={install} disabled={busy}>
              {busy ? "Installing…" : `Install ${missing.join(" and ")}`}
            </button>
          )
        )}
      </div>
    </section>
  );
}

function ShortcutsSection({ shortcuts, onChange }: { shortcuts: Shortcuts; onChange: (s: Shortcuts) => Promise<void> }) {
  const [recording, setRecording] = useState<keyof Shortcuts | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Shift taps so far while recording, with nothing in between. */
  const shifts = useRef(0);

  const change = async (next: Shortcuts) => {
    try {
      await onChange(next);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  const record = (which: keyof Shortcuts, e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") return setRecording(null);
    if (which === "hide" && !e.repeat) {
      shifts.current = e.key === "Shift" ? shifts.current + 1 : 0;
      const choice = shifts.current === 3 ? TRIPLE_SHIFT : e.key === "Backspace" || e.key === "Delete" ? "" : null;
      if (choice !== null) {
        setRecording(null);
        return void change({ ...shortcuts, hide: choice });
      }
    }
    const shortcut = fromEvent(e);
    if (!shortcut) return; // still holding modifiers
    setRecording(null);
    void change({ ...shortcuts, [which]: shortcut });
  };
  const recordRef = useRef(record);
  recordRef.current = record;

  // Listen on window in capture phase: macOS WKWebView doesn't focus buttons on
  // click, and capture stops Shift+Space / Shift+Arrow from reaching the player.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => recordRef.current(recording, e);
    const onBlur = () => setRecording(null);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [recording]);

  const field = (which: keyof Shortcuts, what: string) => (
    <button
      type="button"
      className={`shortcut ${recording === which ? "recording" : ""}`}
      onClick={(e) => {
        shifts.current = 0;
        const next = recording === which ? null : which;
        setRecording(next);
        if (next) e.currentTarget.focus();
      }}
      onBlur={() => setRecording(null)}
      aria-label={`${what} shortcut`}
    >
      {recording === which ? "Press keys…" : label(shortcuts[which])}
    </button>
  );

  const isDefault = shortcuts.mic === DEFAULT_SHORTCUTS.mic && shortcuts.cam === DEFAULT_SHORTCUTS.cam && shortcuts.hide === DEFAULT_SHORTCUTS.hide;
  return (
    <section className="setting" aria-labelledby="shortcuts-head">
      <div className="setting-text">
        <h2 id="shortcuts-head">Call shortcuts</h2>
        <p>Turn your mic and camera on or off from any app, even with the movie fullscreen. They only work while you're in a room.</p>
        <p>
          <b>Hide call</b> clears the call off your screen at once. Do it again to bring it back. {recording === "hide" ? "Press Shift three times or a shortcut. Delete turns it off." : "Press Shift three times quickly, or pick your own keys. Typing capitals doesn't set it off."}
        </p>
        {error && (
          <p className="setting-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="setting-control shortcuts">
        <label>
          Mic {field("mic", "Mic")}
        </label>
        <label>
          Camera {field("cam", "Camera")}
        </label>
        <label>
          Hide call {field("hide", "Hide call")}
        </label>
        {!isDefault && (
          <button className="link" onClick={() => void change(DEFAULT_SHORTCUTS)}>
            Reset
          </button>
        )}
      </div>
    </section>
  );
}

const HIDE_CHOICES: [keyof HideActions, string][] = [
  ["mic", "Turn off my mic"],
  ["cam", "Turn off my camera"],
  ["sound", "Silence friends"],
  ["share", "Stop sharing my screen"],
  ["pause", "Pause the movie for everyone"],
];

function HideSection() {
  const [actions, setActions] = useState<HideActions>(savedHideActions);
  return (
    <section className="setting" aria-labelledby="hide-head">
      <div className="setting-text">
        <h2 id="hide-head">When you hide the call</h2>
        <p>What else happens at once. Bringing the call back turns your mic and friends' sound back on. Your camera, screen share and the movie wait for you.</p>
      </div>
      <div className="setting-control checks" role="group" aria-labelledby="hide-head">
        {HIDE_CHOICES.map(([key, what]) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={actions[key]}
              onChange={(e) => {
                const next = { ...actions, [key]: e.target.checked };
                setActions(next);
                saveHideActions(next);
              }}
            />
            {what}
          </label>
        ))}
      </div>
    </section>
  );
}
