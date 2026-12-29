import { fromEvent, label, savedShortcuts, SHORTCUTS_KEY, TRIPLE_SHIFT } from "./shortcuts";

const key = (code: string, mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}) => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

test("a key press becomes a shortcut only with a modifier and a real key", () => {
  expect(fromEvent(key("KeyM", { altKey: true, metaKey: true }))).toBe("Alt+Command+KeyM");
  expect(fromEvent(key("KeyM"))).toBeNull();
  expect(fromEvent(key("MetaLeft", { metaKey: true }))).toBeNull();
  expect(fromEvent(key("Digit1", { ctrlKey: true, shiftKey: true }))).toBe("Control+Shift+Digit1");
});

test("shortcuts read the way macOS menus show them", () => {
  expect(label("Alt+Command+KeyM")).toBe("⌥⌘M");
  expect(label("Control+Shift+Digit1")).toBe("⌃⇧1");
  expect(label("Command+F5")).toBe("⌘F5");
});

test("shortcuts saved before hiding existed keep, with Shift three times to hide", () => {
  localStorage.setItem(SHORTCUTS_KEY, JSON.stringify({ mic: "Command+F5", cam: "Command+F6" }));
  expect(savedShortcuts()).toEqual({ mic: "Command+F5", cam: "Command+F6", hide: TRIPLE_SHIFT });
  localStorage.removeItem(SHORTCUTS_KEY);
  expect(label(TRIPLE_SHIFT)).toBe("⇧⇧⇧");
  expect(label("")).toBe("Off");
});
