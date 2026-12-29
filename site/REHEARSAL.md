# Rehearsal: the landing page's demos

| Demo | Story | Starting point |
|---|---|---|
| `Sync` | Maya presses space, both Macs stop on one frame; Sam presses space, both go on. The keys and screens are real controls: a press ends the script and the visitor drives. | stageshow's `window-row` (two at one height), without chrome because both movies are fullscreen |
| `Call` | ⌥⌘V turns your camera on over the movie, Maya's camera comes on, the strip opens; shrinking it resets the loop | `HeroCall` from the calls explainer, `hero-demo` |
| `Send` | Get Maya's copy, progress, check, "Same file as the host", play. Plays once, then offers a replay | `loading`, `static-card` |

The movie is a real clip, so its own cuts carry most of the motion.

- **One decoder.** `Sync` draws one `<video>` to every canvas, copying the first screen to the rest. Two draws straight from the video landed on different frames.
- **Strings** are the app's (`Room.tsx`, `Files.tsx`, `Sidebar.tsx`, `engine/mod.rs`); the numbers follow `src/share.rs`'s format for a 1.1 GB file.

## Checked

Filmed at 1280 and 390 wide with stageshow's `film.mjs --gate`; whole page at 320 to 1440 wide, light, dark and reduced motion, in Chrome. The hero also runs in Playwright's WebKit at Mac and phone sizes. On the built files: both screens match pixel for pixel while playing, the space bars work by click and keyboard, both copy buttons copy, replay works, `/join/` still opens the app link.

## Gate result

`Sync` passes at both widths. `Call` and `Send` **fail** the gate, at both widths, on these lines only. They were left as they are:

- `Call`, *uneven gutters*: the call window floats in the corner of a fullscreen movie, as in the app.
- `Send`, *mixed icons*: the filled glyph is WatchSync's logo, above the app's outline icons.
- `Send` on a phone, *narrower than tall* and *loose list*: the window is cropped to the panel the story is in, and its sections aren't list rows.

## Not checked

Safari itself, Firefox, a real phone, and autoplay under Low Power Mode (the stills are drawn if the clip is refused).
