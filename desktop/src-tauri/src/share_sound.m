// Your Mac's sound, for a screen share: everything that's playing except
// WatchSync itself. Friends' voices are played by WatchSync's WebKit helper
// and the movie by mpv, which WatchSync started; sending either back would
// make friends hear themselves, or the movie twice. A Core Audio process tap
// (macOS 14.2+) captures the rest; the processes WatchSync is responsible for
// are kept out, and the list is updated as they come and go.
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/CoreAudio.h>
#import <Foundation/Foundation.h>
#include <dlfcn.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdlib.h>
#include <unistd.h>

/// Interleaved float frames; `channels` is 1 or 2; `rate` is the tap's
/// current sample rate in Hz.
typedef void (*ws_sound_cb)(void *ctx, const float *samples, uint32_t frames, uint32_t channels, double rate);

static AudioObjectID gTap = kAudioObjectUnknown;
static AudioObjectID gDevice = kAudioObjectUnknown;
static AudioDeviceIOProcID gProc = NULL;
static dispatch_queue_t gQueue = NULL;     // IOProc callbacks only
static dispatch_queue_t gCtrlQueue = NULL; // property listeners (never blocks IOProc)
static AudioObjectPropertyListenerBlock gProcessListener = NULL;
static AudioObjectPropertyListenerBlock gRateListener = NULL;
static NSArray<NSNumber *> *gExcluded = nil;
static id gDesc = nil; // CATapDescription
static _Atomic bool gRunning = false;
static _Atomic double gRate = 48000.0;
static float *gScratch = NULL;
static size_t gScratchCap = 0;

static const AudioObjectPropertyAddress kProcessList = {
    kAudioHardwarePropertyProcessObjectList, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
static const AudioObjectPropertyAddress kNominalRate = {
    kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};

int ws_sound_available(void) {
  if (@available(macOS 14.2, *)) return 1;
  return 0;
}

/// The process that macOS holds responsible for `pid` (an app, for its
/// helpers and the programs it starts). Returns <= 0 on failure.
static pid_t responsible(pid_t pid) {
  static pid_t (*fn)(pid_t) = NULL;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    fn = (pid_t (*)(pid_t))dlsym(RTLD_DEFAULT, "responsibility_get_pid_responsible_for_pid");
  });
  return fn ? fn(pid) : pid;
}

/// Audio process objects that are WatchSync, or that WatchSync started.
static NSArray<NSNumber *> *ours(void) {
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &kProcessList, 0, NULL, &size) != noErr) return @[];
  UInt32 n = size / sizeof(AudioObjectID);
  AudioObjectID *ids = calloc(n ? n : 1, sizeof(AudioObjectID));
  NSMutableArray *out = [NSMutableArray array];
  if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &kProcessList, 0, NULL, &size, ids) == noErr) {
    pid_t me = getpid();
    // Run from Terminal (development), the app isn't its own responsible
    // process; whatever it starts shares that one.
    pid_t mine = responsible(me);
    for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) {
      AudioObjectPropertyAddress a = {kAudioProcessPropertyPID, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
      pid_t pid = 0;
      UInt32 s = sizeof(pid);
      if (AudioObjectGetPropertyData(ids[i], &a, 0, NULL, &s, &pid) != noErr) continue;
      pid_t r = responsible(pid);
      if (pid == me || (r > 0 && (r == me || (mine > 0 && r == mine)))) [out addObject:@(ids[i])];
    }
  }
  free(ids);
  return [out sortedArrayUsingSelector:@selector(compare:)];
}

/// Keep up with WatchSync's processes (the movie opening, WebKit starting
/// its audio). Runs on `gCtrlQueue`.
static void refreshExcluded(void) API_AVAILABLE(macos(14.2)) {
  if (!atomic_load(&gRunning) || gTap == kAudioObjectUnknown || !gDesc) return;
  NSArray *now = ours();
  if ([now isEqualToArray:gExcluded]) return;
  gExcluded = now;
  CATapDescription *desc = gDesc;
  desc.processes = now;
  AudioObjectPropertyAddress a = {kAudioTapPropertyDescription, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
  CFTypeRef ref = (__bridge CFTypeRef)desc;
  AudioObjectSetPropertyData(gTap, &a, 0, NULL, sizeof(ref), &ref);
}

/// Track sample-rate shifts on the tap's aggregate device (e.g. headphones
/// plugged in or switched) so the resampler follows them immediately.
static void refreshRate(void) {
  if (!atomic_load(&gRunning) || gDevice == kAudioObjectUnknown) return;
  Float64 r = 0.0;
  UInt32 s = sizeof(r);
  if (AudioObjectGetPropertyData(gDevice, &kNominalRate, 0, NULL, &s, &r) == noErr && r >= 8000.0 && r <= 384000.0) {
    atomic_store(&gRate, r);
  }
}

/// Reusable scratch buffer for `gQueue` (interleaving or extracting stereo).
static float *scratch(size_t count) {
  if (count > gScratchCap) {
    float *next = realloc(gScratch, count * sizeof(float));
    if (!next) return NULL;
    gScratch = next;
    gScratchCap = count;
  }
  return gScratch;
}

static bool validFloat32Pcm(const AudioStreamBasicDescription *fmt) {
  if (fmt->mFormatID != kAudioFormatLinearPCM) return false;
  if (!(fmt->mFormatFlags & kAudioFormatFlagIsFloat)) return false;
  if (fmt->mFormatFlags & kAudioFormatFlagIsBigEndian) return false;
  if (fmt->mBitsPerChannel != 32) return false;
  if (fmt->mSampleRate < 8000.0 || fmt->mSampleRate > 384000.0) return false;
  return true;
}

void ws_sound_stop(void) {
  if (@available(macOS 14.2, *)) {
    // Stop delivering audio immediately, even if Core Audio fires a late
    // callback during a device change.
    atomic_store(&gRunning, false);
    if (gProcessListener) {
      AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &kProcessList, gCtrlQueue, gProcessListener);
      gProcessListener = NULL;
    }
    if (gRateListener && gDevice != kAudioObjectUnknown) {
      AudioObjectRemovePropertyListenerBlock(gDevice, &kNominalRate, gCtrlQueue, gRateListener);
      gRateListener = NULL;
    }
    if (gDevice != kAudioObjectUnknown && gProc) {
      AudioDeviceStop(gDevice, gProc);
      AudioDeviceDestroyIOProcID(gDevice, gProc);
    }
    gProc = NULL;
    // Drain both queues so nothing touches the caller's context or globals
    // after this returns.
    if (gQueue) dispatch_sync(gQueue, ^{});
    if (gCtrlQueue) dispatch_sync(gCtrlQueue, ^{});
    if (gDevice != kAudioObjectUnknown) AudioHardwareDestroyAggregateDevice(gDevice);
    gDevice = kAudioObjectUnknown;
    if (gTap != kAudioObjectUnknown) AudioHardwareDestroyProcessTap(gTap);
    gTap = kAudioObjectUnknown;
    gDesc = nil;
    gExcluded = nil;
    free(gScratch);
    gScratch = NULL;
    gScratchCap = 0;
  }
}

/// Start capturing; `cb` is called on a private queue. Returns 0 and the
/// initial sample rate, or a Core Audio error (-1: needs macOS 14.2).
int ws_sound_start(void *ctx, ws_sound_cb cb, double *rate) {
  if (@available(macOS 14.2, *)) {
    ws_sound_stop();
    if (!gQueue) gQueue = dispatch_queue_create("watchsync.share-sound", DISPATCH_QUEUE_SERIAL);
    if (!gCtrlQueue) gCtrlQueue = dispatch_queue_create("watchsync.share-sound.ctrl", DISPATCH_QUEUE_SERIAL);

    gExcluded = ours();
    CATapDescription *desc = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:gExcluded];
    desc.name = @"WatchSync screen share";
    desc.UUID = [NSUUID UUID];
    desc.privateTap = YES;
    desc.muteBehavior = CATapUnmuted; // you keep hearing it too
    gDesc = desc;
    OSStatus st = AudioHardwareCreateProcessTap(desc, &gTap);
    if (st != noErr) {
      gTap = kAudioObjectUnknown;
      ws_sound_stop();
      return st;
    }

    // macOS 15+ can return kAudioHardwareBadObjectError briefly while
    // coreaudiod finishes publishing the tap object.
    AudioObjectPropertyAddress fa = {kAudioTapPropertyFormat, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
    AudioStreamBasicDescription tapFormat = {0};
    for (int attempt = 0; attempt < 10; attempt++) {
      UInt32 fs = sizeof(tapFormat);
      st = AudioObjectGetPropertyData(gTap, &fa, 0, NULL, &fs, &tapFormat);
      if (st != kAudioHardwareBadObjectError) break;
      usleep(15000);
    }
    if (st != noErr || !validFloat32Pcm(&tapFormat)) {
      ws_sound_stop();
      return st != noErr ? st : 'fmt?';
    }

    // Tap-only private aggregate device: no hardware sub-devices (so we never
    // compete with WebKit's VoiceProcessingIO or inherit hardware input
    // channels) and no drift compensation against a non-existent clock master.
    NSDictionary *agg = @{
      @kAudioAggregateDeviceNameKey : @"WatchSync screen share",
      @kAudioAggregateDeviceUIDKey : [NSUUID UUID].UUIDString,
      @kAudioAggregateDeviceIsPrivateKey : @YES,
      @kAudioAggregateDeviceIsStackedKey : @NO,
      @kAudioAggregateDeviceTapAutoStartKey : @YES,
      @kAudioAggregateDeviceTapListKey : @[ @{
        @kAudioSubTapUIDKey : desc.UUID.UUIDString,
        @kAudioSubTapDriftCompensationKey : @NO,
      } ],
    };
    st = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)agg, &gDevice);
    if (st != noErr) {
      gDevice = kAudioObjectUnknown;
      ws_sound_stop();
      return st;
    }

    // Verify the aggregate device's actual input format rather than assuming
    // it matches the tap's metadata.
    AudioObjectPropertyAddress devFmtAddr = {
        kAudioDevicePropertyStreamFormat, kAudioDevicePropertyScopeInput, kAudioObjectPropertyElementMain};
    AudioStreamBasicDescription devFormat = {0};
    UInt32 dfs = sizeof(devFormat);
    OSStatus dst = AudioObjectGetPropertyData(gDevice, &devFmtAddr, 0, NULL, &dfs, &devFormat);
    if (dst == noErr && !validFloat32Pcm(&devFormat)) {
      ws_sound_stop();
      return 'fmt?';
    }
    double initialRate = (dst == noErr && devFormat.mSampleRate >= 8000.0) ? devFormat.mSampleRate : tapFormat.mSampleRate;
    Float64 nom = 0.0;
    UInt32 ns = sizeof(nom);
    if (AudioObjectGetPropertyData(gDevice, &kNominalRate, 0, NULL, &ns, &nom) == noErr && nom >= 8000.0 && nom <= 384000.0) {
      initialRate = nom;
    }
    atomic_store(&gRate, initialRate);
    *rate = initialRate;

    atomic_store(&gRunning, true);
    st = AudioDeviceCreateIOProcIDWithBlock(&gProc, gDevice, gQueue,
        ^(const AudioTimeStamp *now, const AudioBufferList *in, const AudioTimeStamp *inTime, AudioBufferList *out,
          const AudioTimeStamp *outTime) {
          if (!atomic_load(&gRunning) || !in || in->mNumberBuffers == 0) return;
          double curRate = atomic_load(&gRate);
          if (in->mNumberBuffers == 1) {
            // Interleaved.
            const AudioBuffer b = in->mBuffers[0];
            UInt32 ch = b.mNumberChannels ? b.mNumberChannels : 1;
            if (!b.mData || b.mDataByteSize < sizeof(float) * ch) return;
            UInt32 frames = b.mDataByteSize / (sizeof(float) * ch);
            if (ch <= 2) {
              cb(ctx, b.mData, frames, ch, curRate);
            } else {
              // Multi-channel interleaved: take the first two channels.
              float *both = scratch((size_t)frames * 2);
              if (!both) return;
              const float *src = (const float *)b.mData;
              for (UInt32 i = 0; i < frames; i++) {
                both[2 * i] = src[i * ch];
                both[2 * i + 1] = src[i * ch + 1];
              }
              cb(ctx, both, frames, 2, curRate);
            }
          } else {
            // One buffer per channel: interleave the first two.
            const AudioBuffer l = in->mBuffers[0], r = in->mBuffers[1];
            if (!l.mData || !r.mData) return;
            UInt32 frames = MIN(l.mDataByteSize, r.mDataByteSize) / sizeof(float);
            if (frames == 0) return;
            float *both = scratch((size_t)frames * 2);
            if (!both) return;
            const float *lp = (const float *)l.mData;
            const float *rp = (const float *)r.mData;
            for (UInt32 i = 0; i < frames; i++) {
              both[2 * i] = lp[i];
              both[2 * i + 1] = rp[i];
            }
            cb(ctx, both, frames, 2, curRate);
          }
        });
    if (st == noErr) st = AudioDeviceStart(gDevice, gProc);
    if (st != noErr) {
      ws_sound_stop();
      return st;
    }

    gProcessListener = ^(UInt32 n, const AudioObjectPropertyAddress *addrs) {
      refreshExcluded();
    };
    AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &kProcessList, gCtrlQueue, gProcessListener);

    gRateListener = ^(UInt32 n, const AudioObjectPropertyAddress *addrs) {
      refreshRate();
    };
    AudioObjectAddPropertyListenerBlock(gDevice, &kNominalRate, gCtrlQueue, gRateListener);
    return 0;
  }
  return -1;
}
