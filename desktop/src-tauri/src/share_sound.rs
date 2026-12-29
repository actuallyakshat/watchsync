//! Your Mac's sound for a screen share (see share_sound.m): captured
//! natively, because WebKit can't share system audio, resampled to 48 kHz
//! stereo (matching WebRTC Opus and the call window's single shared
//! AudioContext), and streamed asynchronously to the call window.

use tauri::ipc::{Channel, InvokeResponseBody};

/// Always send 48 kHz stereo to the call window so it can share the mic's
/// 48 kHz AudioContext instead of opening a second one at a conflicting
/// hardware rate (e.g. 44.1 kHz headphones).
pub const TARGET_RATE: u32 = 48_000;

/// Samples are sent in chunks this long (20 ms at 48 kHz): small enough to
/// keep the delay down, big enough not to flood the window.
const CHUNK_FRAMES: usize = 960;

/// Clamp and reject non-finite samples so a glitchy Core Audio buffer can
/// never inject NaN/Inf or full-scale white noise into the call.
#[inline]
fn sanitize(s: f32) -> f32 {
    if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 }
}

/// Stereo interleaved samples → little-endian bytes, ready to send.
fn to_bytes(samples: &[f32]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

/// Mono or stereo frames → sanitized interleaved stereo.
fn stereo(samples: &[f32], channels: u32, into: &mut Vec<f32>) {
    if channels == 1 {
        into.reserve(samples.len() * 2);
        for &s in samples {
            let v = sanitize(s);
            into.extend_from_slice(&[v, v]);
        }
    } else {
        into.reserve(samples.len());
        for &s in samples {
            into.push(sanitize(s));
        }
    }
}

/// Stateful linear stereo resampler to `TARGET_RATE`, continuous across
/// Core Audio callback boundaries.
#[derive(Default)]
struct Resampler {
    pos: f64,
    prev: [f32; 2],
    has_prev: bool,
    scratch: Vec<f32>,
}

impl Resampler {
    fn push(&mut self, samples: &[f32], channels: u32, in_rate: f64, out: &mut Vec<f32>) {
        if samples.is_empty() || !(1..=2).contains(&channels) {
            return;
        }
        let in_rate = if in_rate.is_finite() && (8_000.0..=384_000.0).contains(&in_rate) {
            in_rate
        } else {
            TARGET_RATE as f64
        };
        let target = TARGET_RATE as f64;
        if (in_rate - target).abs() < 1.0 {
            let before = out.len();
            stereo(samples, channels, out);
            if out.len() >= before + 2 {
                let n = out.len();
                self.prev = [out[n - 2], out[n - 1]];
                self.has_prev = true;
                self.pos = 0.0;
            }
            return;
        }

        self.scratch.clear();
        if self.has_prev {
            self.scratch.extend_from_slice(&self.prev);
        }
        stereo(samples, channels, &mut self.scratch);
        let total = self.scratch.len() / 2;
        if total == 0 {
            return;
        }
        if total == 1 {
            self.prev = [self.scratch[0], self.scratch[1]];
            self.has_prev = true;
            return;
        }

        let step = in_rate / target;
        let last = (total - 1) as f64;
        while self.pos < last {
            let i = self.pos.floor() as usize;
            let frac = (self.pos - i as f64) as f32;
            let l0 = self.scratch[i * 2];
            let r0 = self.scratch[i * 2 + 1];
            let l1 = self.scratch[(i + 1) * 2];
            let r1 = self.scratch[(i + 1) * 2 + 1];
            out.push(l0 + (l1 - l0) * frac);
            out.push(r0 + (r1 - r0) * frac);
            self.pos += step;
        }
        self.prev = [self.scratch[(total - 1) * 2], self.scratch[(total - 1) * 2 + 1]];
        self.has_prev = true;
        self.pos -= last;
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use std::ffi::c_void;
    use std::sync::mpsc::{self, SyncSender};
    use std::sync::Mutex;

    type Callback = unsafe extern "C" fn(*mut c_void, *const f32, u32, u32, f64);

    unsafe extern "C" {
        fn ws_sound_available() -> i32;
        fn ws_sound_start(ctx: *mut c_void, cb: Callback, rate: *mut f64) -> i32;
        fn ws_sound_stop();
    }

    struct CaptureState {
        resampler: Resampler,
        pending: Vec<f32>,
    }

    struct Sink {
        /// Bounded queue to the IPC sender thread so Core Audio's IOProc
        /// never blocks on WebKit / Tauri IPC.
        tx: SyncSender<Vec<u8>>,
        state: Mutex<CaptureState>,
    }

    /// The running capture's sink (boxed: the native side holds a pointer).
    static RUNNING: Mutex<Option<Box<Sink>>> = Mutex::new(None);

    unsafe extern "C" fn on_audio(ctx: *mut c_void, samples: *const f32, frames: u32, channels: u32, rate: f64) {
        if ctx.is_null() || samples.is_null() || frames == 0 || !(1..=2).contains(&channels) {
            return;
        }
        let sink = unsafe { &*(ctx as *const Sink) };
        let samples = unsafe { std::slice::from_raw_parts(samples, frames as usize * channels as usize) };
        let Ok(mut st) = sink.state.lock() else { return };
        let CaptureState { resampler, pending } = &mut *st;
        resampler.push(samples, channels, rate, pending);
        while pending.len() >= CHUNK_FRAMES * 2 {
            let chunk: Vec<f32> = pending.drain(..CHUNK_FRAMES * 2).collect();
            let bytes = to_bytes(&chunk);
            // If WebKit is momentarily behind, drop the chunk rather than
            // stalling Core Audio's callback queue.
            let _ = sink.tx.try_send(bytes);
        }
    }

    pub fn available() -> bool {
        unsafe { ws_sound_available() == 1 }
    }

    pub fn start(channel: Channel<InvokeResponseBody>) -> Result<f64, String> {
        let mut running = RUNNING.lock().map_err(|e| e.to_string())?;
        stop_locked(&mut running);
        // Up to ~160 ms queued for IPC; dropping beyond that keeps latency low.
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(8);
        std::thread::spawn(move || {
            while let Ok(bytes) = rx.recv() {
                if channel.send(InvokeResponseBody::Raw(bytes)).is_err() {
                    break;
                }
            }
        });
        let sink = Box::new(Sink {
            tx,
            state: Mutex::new(CaptureState {
                resampler: Resampler::default(),
                pending: Vec::with_capacity(CHUNK_FRAMES * 4),
            }),
        });
        let mut native_rate = 0.0;
        let ctx = &*sink as *const Sink as *mut c_void;
        let status = unsafe { ws_sound_start(ctx, on_audio, &mut native_rate) };
        if status != 0 {
            return Err(if status == -1 { "needs macOS 14.2".into() } else { format!("Core Audio error {status}") });
        }
        *running = Some(sink);
        Ok(TARGET_RATE as f64)
    }

    fn stop_locked(running: &mut Option<Box<Sink>>) {
        if running.is_some() {
            // Waits for the last callback, so the sink (and its sender) can go.
            unsafe { ws_sound_stop() };
            *running = None;
        }
    }

    pub fn stop() {
        if let Ok(mut running) = RUNNING.lock() {
            stop_locked(&mut running);
        }
    }
}

/// Whether this Mac can share its sound (macOS 14.2 and later).
#[tauri::command]
pub fn share_sound_available() -> bool {
    #[cfg(target_os = "macos")]
    return mac::available();
    #[cfg(not(target_os = "macos"))]
    false
}

/// Start sending the Mac's sound (minus WatchSync's own) to `on_audio`, as
/// 48 kHz stereo f32 little-endian chunks. Returns the sample rate (48000).
#[tauri::command]
pub async fn start_share_sound(on_audio: Channel<InvokeResponseBody>) -> Result<f64, String> {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || mac::start(on_audio)).await.map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = on_audio;
        Err("not supported".into())
    }
}

#[tauri::command]
pub async fn stop_share_sound() {
    #[cfg(target_os = "macos")]
    let _ = tauri::async_runtime::spawn_blocking(mac::stop).await;
}

/// The app is quitting.
pub fn stop() {
    #[cfg(target_os = "macos")]
    mac::stop();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mono_becomes_stereo_sanitizes_and_bytes_are_little_endian() {
        let mut out = Vec::new();
        stereo(&[0.5, -1.5, f32::NAN, f32::INFINITY], 1, &mut out);
        assert_eq!(out, [0.5, 0.5, -1.0, -1.0, 0.0, 0.0, 0.0, 0.0]);
        stereo(&[0.25, 0.75], 2, &mut out);
        assert_eq!(out.len(), 10);
        assert_eq!(to_bytes(&[1.0]), 1.0f32.to_le_bytes().to_vec());
    }

    #[test]
    fn resamples_44100_to_48000_continuously_across_chunks() {
        let mut r = Resampler::default();
        let mut out = Vec::new();
        // One second of 44100 Hz stereo sine (440 Hz on L, -440 Hz on R) in 512-frame blocks.
        let total_in = 44_100usize;
        let mut idx = 0usize;
        while idx < total_in {
            let n = (total_in - idx).min(512);
            let mut chunk = Vec::with_capacity(n * 2);
            for i in 0..n {
                let t = (idx + i) as f64 / 44_100.0;
                let s = (2.0 * std::f64::consts::PI * 440.0 * t).sin() as f32;
                chunk.push(s);
                chunk.push(-s);
            }
            r.push(&chunk, 2, 44_100.0, &mut out);
            idx += n;
        }
        let frames = out.len() / 2;
        assert!((frames as isize - TARGET_RATE as isize).abs() <= 2, "got {frames} frames");
        // Verify waveform continuity and accuracy against the ideal 48 kHz sine.
        let mut max_err = 0.0f32;
        for i in 0..frames {
            let t = i as f64 / TARGET_RATE as f64;
            let expected = (2.0 * std::f64::consts::PI * 440.0 * t).sin() as f32;
            max_err = max_err.max((out[i * 2] - expected).abs());
            assert!((out[i * 2] + out[i * 2 + 1]).abs() < 1e-5);
        }
        assert!(max_err < 0.01, "max interpolation error {max_err}");
    }

    #[test]
    fn passthrough_at_48000_preserves_exact_samples() {
        let mut r = Resampler::default();
        let mut out = Vec::new();
        r.push(&[0.25, -0.5, 0.75, 0.125], 2, 48_000.0, &mut out);
        assert_eq!(out, [0.25, -0.5, 0.75, 0.125]);
    }
}
