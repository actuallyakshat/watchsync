// The call's system-wide shortcuts, remembered on this Mac. Stored in the
// format the Rust side parses ("Alt+Command+KeyM").
export interface Shortcuts {
  mic: string;
  cam: string;
  /** Hides the call and shows it again. "" is off. */
  hide: string;
}

/** Shift pressed three times quickly (watched for by the Rust side). */
export const TRIPLE_SHIFT = "TripleShift";

export const SHORTCUTS_KEY = "watchsync.shortcuts";
export const DEFAULT_SHORTCUTS: Shortcuts = { mic: "Alt+Command+KeyM", cam: "Alt+Command+KeyV", hide: TRIPLE_SHIFT };

export function savedShortcuts(): Shortcuts {
  try {
    const s = JSON.parse(localStorage.getItem(SHORTCUTS_KEY) ?? "null");
    return s && typeof s.mic === "string" && typeof s.cam === "string"
      ? { mic: s.mic, cam: s.cam, hide: typeof s.hide === "string" ? s.hide : DEFAULT_SHORTCUTS.hide }
      : DEFAULT_SHORTCUTS;
  } catch {
    return DEFAULT_SHORTCUTS;
  }
}

export function saveShortcuts(s: Shortcuts) {
  try {
    localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(s));
  } catch {
    // Storage full or unavailable.
  }
}

/** A key press as a shortcut, or null if it's only modifiers or has none. */
export function fromEvent(e: Pick<KeyboardEvent, "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">): string | null {
  if (/^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(e.code) || !e.code) return null;
  const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Command"].filter(Boolean);
  if (mods.length === 0) return null;
  return [...mods, e.code].join("+");
}

const SYMBOLS: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘" };

/** "Alt+Command+KeyM" → "⌥⌘M". */
export function label(shortcut: string): string {
  if (shortcut === TRIPLE_SHIFT) return "⇧⇧⇧";
  if (!shortcut) return "Off";
  return shortcut
    .split("+")
    .map((p) => SYMBOLS[p] ?? p.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Arrow/, ""))
    .join("");
}
