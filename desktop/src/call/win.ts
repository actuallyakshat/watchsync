// The call window's own frame: size, position, drag-to-resize. Kept apart so
// tests can replace it.
import { availableMonitors, currentMonitor, getCurrentWindow, LogicalPosition, LogicalSize } from "@tauri-apps/api/window";

export async function setWindowSize(width: number, height: number) {
  try {
    await getCurrentWindow().setSize(new LogicalSize(Math.round(width), Math.round(height)));
  } catch (e) {
    console.warn("couldn't resize the call window", e);
  }
}

/** While the call is hidden its window is empty: let clicks through to what's
 * under it, and drop its shadow. (Kept open rather than closed, so WebKit
 * doesn't suspend the call.) */
export async function setWindowHidden(hidden: boolean) {
  try {
    const w = getCurrentWindow();
    await Promise.all([w.setIgnoreCursorEvents(hidden), w.setShadow(!hidden)]);
  } catch (e) {
    console.warn("couldn't hide the call window's frame", e);
  }
}

export function startResize() {
  void getCurrentWindow()
    .startResizeDragging("SouthEast")
    .catch(() => {});
}

/** Logical size after the person resizes the window. */
export function onResized(f: (width: number, height: number) => void): Promise<() => void> {
  const w = getCurrentWindow();
  return w.onResized(async ({ payload }) => {
    try {
      const scale = await w.scaleFactor();
      f(payload.width / scale, payload.height / scale);
    } catch {
      // Window closed mid-resize.
    }
  });
}

// Where the window was last put, per display (by name), in logical pixels.
const POSITION_KEY = "watchsync.call.position";
interface Positions {
  last?: string;
  at: Record<string, { x: number; y: number }>;
}

function load(): Positions {
  try {
    const p = JSON.parse(localStorage.getItem(POSITION_KEY) ?? "null");
    return p && typeof p.at === "object" && p.at !== null ? p : { at: {} };
  } catch {
    return { at: {} };
  }
}

/** Put the window back where it was last left: on the display it was on if
 * that's still connected, else on any display it has been on, else in the
 * top-right corner of this one. */
export async function restorePosition(width: number) {
  try {
    const w = getCurrentWindow();
    const saved = load();
    const monitors = await availableMonitors();
    const names = monitors.map((m) => m.name ?? "");
    const name = (saved.last && names.includes(saved.last) ? saved.last : names.find((n) => saved.at[n])) ?? null;
    if (name && saved.at[name]) {
      const { x, y } = saved.at[name];
      await w.setPosition(new LogicalPosition(x, y));
      return;
    }
    const m = (await currentMonitor()) ?? monitors[0];
    if (!m) return;
    const s = m.scaleFactor;
    const area = m.workArea ?? { position: m.position, size: m.size };
    await w.setPosition(
      new LogicalPosition(area.position.x / s + area.size.width / s - width - 20, area.position.y / s + 20),
    );
  } catch (e) {
    console.warn("couldn't place the call window", e);
  }
}

/** Remember where the person drags the window. */
export async function rememberPosition(): Promise<() => void> {
  const w = getCurrentWindow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unlisten = await w.onMoved(({ payload }) => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const m = await currentMonitor();
        if (!m) return;
        const name = m.name ?? "";
        const saved = load();
        saved.at[name] = { x: payload.x / m.scaleFactor, y: payload.y / m.scaleFactor };
        saved.last = name;
        localStorage.setItem(POSITION_KEY, JSON.stringify(saved));
      } catch {
        // Ignore storage errors or a window closed before the debounce fires.
      }
    }, 400);
  });
  return () => {
    clearTimeout(timer);
    unlisten();
  };
}
