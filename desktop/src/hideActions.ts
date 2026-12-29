// What hiding the call does besides clearing it off the screen. Chosen in the
// main window's settings, read by the call window (they share storage).
export interface HideActions {
  /** Turn your mic off (it comes back with the call, if it was on). */
  mic: boolean;
  /** Turn your camera off. */
  cam: boolean;
  /** Silence your friends. */
  sound: boolean;
  /** Stop sharing your screen. */
  share: boolean;
  /** Pause the movie, for everyone. */
  pause: boolean;
}

export const HIDE_KEY = "watchsync.hide";
export const ALL_HIDE_ACTIONS: HideActions = { mic: true, cam: true, sound: true, share: true, pause: true };

export function savedHideActions(): HideActions {
  try {
    const s = JSON.parse(localStorage.getItem(HIDE_KEY) ?? "null") ?? {};
    // On unless turned off: the safe side, for ones added later too.
    return { mic: s.mic !== false, cam: s.cam !== false, sound: s.sound !== false, share: s.share !== false, pause: s.pause !== false };
  } catch {
    return ALL_HIDE_ACTIONS;
  }
}

export function saveHideActions(a: HideActions) {
  try {
    localStorage.setItem(HIDE_KEY, JSON.stringify(a));
  } catch {
    // Storage full or unavailable.
  }
}
