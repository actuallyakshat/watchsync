Watch the same movie with friends on separate Macs, in sync. Everyone plays their own copy; pause, play or seek on any Mac and it happens for everyone. No accounts.

## New in 0.8.3: natural voice boost

- **Louder, clearer friends out of the box**: incoming call voices now run through a gentle leveler and safety limiter on the call's shared 48 kHz audio engine, lifting quiet speech by ~5 dB while keeping loud moments from clipping or jumping up. Falls back automatically if macOS interrupts Web Audio mid-call.
- **Volume boost up to 300%**: both the master **Voices** slider and each friend's volume slider now go up to 300% with percentage readouts (in Call Settings and on tile hover), so you don't need to crank your Mac's volume to hear a quiet friend.

## New in 0.8.2: in-app mpv repair

- **Built-in mpv repair**: if `mpv` crashes right after launch (for example, after an interrupted Homebrew upgrade leaves libraries like `ffmpeg` out of step), WatchSync now explains what happened and offers a **Fix mpv** button. With your go-ahead, it updates `mpv` and its outdated libraries with Homebrew (falling back to reinstalling `mpv` if needed) and reopens your movie automatically.
- **Real error details**: WatchSync now keeps `mpv`'s startup error output instead of hiding it, with a collapsible **Technical details** section and **Copy details** button if the issue needs a closer look.

## New in 0.8.1

- **Fixed reassigning call shortcuts**: clicking a shortcut button in Settings now captures key presses reliably on macOS (including **Mic**, **Camera**, and **Hide call**), and combinations like `Shift+Space` or `Shift+Arrow` no longer control movie playback while recording.

## New in 0.8.0: quick-hide privacy key, per-friend video hide, and better call sound

- **Hide the call at once**: press **Shift three times quickly** from any app to clear the call off your screen. By default it hides the call, mutes your mic, turns off your camera, silences friends' sound, stops screen sharing, and pauses the movie — and you can tick or untick each action (or pick a different shortcut) in Settings. Press it again to bring everything back.
- **Hide a friend's video just for you**: hover any friend's tile to hide their video locally without affecting them (and stop downloading their video while hidden).
- **Fixed screen-share sound breaking call audio**: sharing your screen with your Mac's sound on now shares a single 48 kHz audio engine with the mic and resamples system audio cleanly, preventing white noise and audio dropouts.
- **Better call and movie sound**:
  - **On-device noise removal (RNNoise)** cleans up fans and room noise underneath your voice while you talk.
  - **Movie ducking**: the movie dips gently while friends talk and comes back smoothly after (toggle in call settings).
  - **Cleaner Bluetooth and headphone audio**: on headphones, macOS voice processing stays off so the movie isn't dulled; with a Bluetooth headset on System default, the call uses your Mac's built-in mic instead of dropping your headset into phone-call mode.
- **Polished icons, animations, and call UI** across the floating call window and main app.

## New in 0.7.3

- **Show call brings the call to the middle of your screen**, on the display WatchSync is on, even if you'd left it in a corner or on another display.

## New in 0.7.2: direct sends that use your whole upload

- **Much faster direct sends on busy home Wi-Fi**: many home routers queue so much data while you upload that every reply waits a second or more, and a direct send crawled at a fraction of your upload speed. WatchSync now paces sending to what your connection can really carry, so the queue stays short and sends can use your full upload. Only the sender needs 0.7.2.
- **A smoother call while sending**: the same short queue means your voice and video don't lag behind a movie upload.

## New in 0.7.1

- **Faster croc**: croc 11.3.3 and later connect your Macs directly when they can, instead of always going through croc's public relay. If your croc is older, WatchSync says so and updates it in one click. Your friend needs the newer croc too.
- **Clearer call badge**: when the call can't connect on its own and goes through iroh, the badge now says whether that link is still direct (**via iroh · direct**) or on iroh's relay servers (**via iroh relay**). Some networks (phone hotspots, some providers) block the call's own direct connection; iroh often still gets through directly.

## New in 0.7.0: much faster movie sending

- **Share directly**: your copy goes straight from your Mac to your friend's over the room's own connection, instead of through a shared public server. Between two homes that's usually as fast as your upload. If your networks don't allow a direct link, it goes through a relay. The progress line shows which: **direct** or **through a relay (slower)**.
- **Or share with croc**, the old way, now quicker to start. Choose when you share: **Share directly** or **Share with croc**. Getting a direct copy needs nothing extra installed.
- **Picks up where it stopped**: if a direct download drops, **Try again** continues from there instead of starting over.
- Only the friend who asked can download your copy, and it's checked on arrival as before.

Sending directly needs 0.7.0 on both Macs (and on the host's). Friends on an older version are told to update; croc still works for them.

## New in 0.6.1: a better call

- **Pin anything**: hover a tile to pin it to the big spot: a friend, their shared screen, or yourself. Pin a friend while they share and their screen stays in view, small.
- **A filmstrip**: everyone else sits in small tiles beside (or under) the big one. Click one to bring it up. In a small window, the most useful one sits in the corner.
- **Share your Mac's sound** with your screen: tick "Share sound from this Mac" in the share menu, or use the sound button while sharing. The movie and the call are never included, so nobody hears them twice. Friends get a separate volume for it. Needs macOS 14.2 or later; the first time, macOS asks to allow System Audio Recording.
- **Tooltips** on every button in the call window.
- A tidier grid: tiles keep their shape and fill the window.

Everyone in the call needs 0.6.1.

## New in 0.6.0: share your screen

- **Share your screen or a window**, like Google Meet: click the screen button in the call window, choose **Your entire screen** or **A window**, then pick it in macOS's picker. Stop with the red button, or from the macOS menu bar.
- **See what a friend shares**: when someone starts sharing, the call opens up and shows their screen whole in the big spot. In the grid it's a tile of its own; click it to pin it.
- **Crisper voices**: the call now sends full-band, higher-bitrate audio, so voices sound less like a phone.

Everyone in the call needs 0.6.0 to see shared screens. The first time you share, macOS may ask to allow WatchSync in System Settings → Privacy & Security → Screen & System Audio Recording. Choosing what to share uses macOS's picker, from macOS 14 (Sonoma) on.

## New in 0.5.3

- **Your camera starts off in every room**, even if you left it on last time. Turn it on when you're ready. Your mic still starts the way you left it.

## New in 0.5.2: a steadier room

- **No more "left" then "joined"** popping up mid-movie when nobody went anywhere. A busy or briefly throttled Mac no longer looks like it dropped out, and if someone's connection really does blink and come straight back, nobody is told.
- **A frozen host gets replaced**: if the host's app stops responding, the next person takes over instead of everyone waiting on it.
- **Handing over is sturdier**: if the person the host handed the room to has also dropped off, the next in line takes over.

## New in 0.5.1: a better call

- **Short invite codes**, like `abc-defg-hij`, instead of a long link. Long links still work.
- **See friends right away**: when someone turns their camera on, the call expands to show them. Dragging the strip bigger shows video too, and a green dot marks who has their camera on.
- **⌥⌘M / ⌥⌘V** turn your mic and camera on or off from any app, even with the movie fullscreen, while you're in a room. Change them in Settings → Call shortcuts.
- **Quality to match**: friends send you video only as big as you show it (up to 1080p30), and nothing while the call is shrunk.
- **Your own mix**: a Voices volume and one per friend. Pick your camera and mic in the call window's settings (the gear).
- **Clean mic out of the box**: typing, mouse clicks and background noise stay out, with nothing to set up. Your voice opens the mic; the call settings have a live meter, sensitivity and input volume if you want to tune it.
- **Headphones**: on speakers with your mic on, WatchSync asks for headphones, since friends would hear the movie twice.
- **Gets through**: if two Macs can't connect directly, the call relays through iroh. Call settings → Troubleshooting can force it and shows each friend's path.
- The call window comes back where you left it.
- **Subtitle size is the same for everyone**: change it in the app or with F and G in the movie window.

Everyone in the call needs 0.5.1.

## New in 0.5.0: video calls

Being in a room is now being in a call. Mic and camera start off; turn them on from the small call window that floats on top of everything, including the movie in fullscreen. Use headphones, or your friends will hear the movie twice.

## Install

With Homebrew:

```bash
brew install --cask actuallyakshat/tap/watchsync
```

Without Homebrew, paste this into Terminal (installs Homebrew, then WatchSync):

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/actuallyakshat/watchsync/main/scripts/install.sh)"
```

Both also install mpv, the video player WatchSync uses. Works on Apple Silicon and Intel Macs.

## Watch together

1. One person clicks **Host a room**, then **Copy room code**, and sends the code to the group.
2. Everyone else copies the code and clicks **Join with copied code**.
3. Everyone clicks **Choose movie…** and picks their copy. The **Watching** list shows **same file** in green when your copy matches the host's.
4. Press Play. Space, arrow keys and the seek bar in the movie window work for everyone too.

## Good to know

- Everyone needs the exact same file (same rip). Otherwise the timing will be off.
- Use headphones on the call.
- If the host quits, the next person who joined takes over.
