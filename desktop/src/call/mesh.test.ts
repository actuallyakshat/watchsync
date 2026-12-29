import { FakePC, FakeTrack, installFakeRtc } from "../test/fakeRtc";
import { vi } from "vitest";
import { DUO_VIDEO_BITRATE, GRACE_MS, MAX_VIDEO_BITRATE, MIN_VIDEO_BITRATE, Mesh, RESTART_ICE_MS, RETRY_MS, SCREEN_BITRATE, encodingFor, richOpus, roundSize, type SignalData } from "./mesh";

beforeEach(() => {
  installFakeRtc();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => vi.useRealTimers());

/** Meshes for each id, with signalling delivered between them in order
 * (unless `drop` says to lose it, like a room with no host for a moment). */
function room(ids: string[]) {
  const meshes = new Map<string, Mesh>();
  const queue: [string, string, SignalData][] = [];
  let drop: (data: SignalData) => boolean = () => false;
  const add = (id: string) => {
    const m = new Mesh(id, (to, data) => queue.push([id, to, data]), () => {});
    meshes.set(id, m);
    return m;
  };
  for (const id of ids) add(id);
  const deliver = async () => {
    for (let i = 0; i < 50; i++) {
      await new Promise<void>((r) => queueMicrotask(r));
      while (queue.length) {
        const [from, to, data] = queue.shift()!;
        if (!drop(data)) await meshes.get(to)?.onSignal(from, data);
      }
    }
  };
  return { meshes, deliver, queue, add, dropIf: (f: typeof drop) => (drop = f) };
}

const connect = async (r: ReturnType<typeof room>) => {
  for (const [id, m] of r.meshes) m.sync([...r.meshes.keys()].filter((x) => x !== id));
  await r.deliver();
};

test("two people end up sending each other audio and video", async () => {
  const { meshes, deliver } = room(["a", "b"]);
  const mic = new FakeTrack("audio");
  meshes.get("a")!.setTrack("audio", mic as unknown as MediaStreamTrack);
  for (const [id, m] of meshes) m.sync(["a", "b"].filter((x) => x !== id).concat(id));
  await deliver();

  const [pa, pb] = FakePC.all;
  // Only the lower id created transceivers; the other adopted them.
  expect(pa.transceivers.map((t) => t.kind)).toEqual(["audio", "video", "video", "audio"]);
  // A share's screen and sound have transceivers, but nothing is sent on them.
  expect(pb.transceivers.map((t) => t.direction)).toEqual(["sendrecv", "sendrecv", "recvonly", "recvonly"]);
  expect(pa.transceivers[0].sender.track).toBe(mic);
  expect(pa.signalingState).toBe("stable");

  const remoteOfA = meshes.get("b")!.remotes()[0];
  expect(remoteOfA.id).toBe("a");
  expect(remoteOfA.stream.getTracks().map((t) => t.kind).sort()).toEqual(["audio", "video"]);

  // B turns the camera on later: no renegotiation, just the track.
  const cam = new FakeTrack("video");
  meshes.get("b")!.setTrack("video", cam as unknown as MediaStreamTrack);
  await deliver();
  expect(pb.transceivers[1].sender.track).toBe(cam);
  expect(pb.transceivers[1].sender.params.encodings[0].maxBitrate).toBe(MAX_VIDEO_BITRATE);
});

test("people who leave are hung up on after a grace period, and a new room starts fresh", async () => {
  const { meshes } = room(["a", "b", "c"]);
  const a = meshes.get("a")!;
  a.sync(["b", "c"]);
  expect(a.remotes().map((r) => r.id).sort()).toEqual(["b", "c"]);
  a.sync(["b"]);
  expect(FakePC.all[1].closed).toBe(false);
  vi.advanceTimersByTime(GRACE_MS);
  expect(FakePC.all[1].closed).toBe(true);
  expect(a.remotes().map((r) => r.id)).toEqual(["b"]);
  a.setMyId("a2");
  expect(a.remotes()).toEqual([]);
  expect(FakePC.all[0].closed).toBe(true);
});

test("a friend whose connection to the host blinks stays in the call", async () => {
  const r = room(["a", "b", "c"]);
  await connect(r);
  const before = FakePC.all.length;
  const a = r.meshes.get("a")!;
  a.sync(["c"]); // b dropped off the host's list…
  vi.advanceTimersByTime(5_000);
  a.sync(["b", "c"]); // …and came back
  vi.advanceTimersByTime(GRACE_MS);
  expect(FakePC.all.length).toBe(before);
  expect(FakePC.all.every((pc) => !pc.closed)).toBe(true);
});

test("a new host's list starts with just them, without hanging up on anyone", async () => {
  const r = room(["a", "b", "c"]);
  await connect(r);
  const b = r.meshes.get("b")!;
  b.sync([]); // b takes over; nobody has reconnected yet
  vi.advanceTimersByTime(3_000);
  b.sync(["c"]);
  vi.advanceTimersByTime(3_000);
  b.sync(["a", "c"]);
  vi.advanceTimersByTime(GRACE_MS);
  expect(FakePC.all.every((pc) => !pc.closed)).toBe(true);
});

test("when the other side starts over, we start over with them", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  const [oldA, oldB] = FakePC.all;
  // a's call window reloads: a fresh connection, offered under a new session.
  oldA.close();
  r.add("a").sync(["b"]);
  await r.deliver();
  expect(oldB.closed).toBe(true);
  const [newA, newB] = FakePC.all.slice(2);
  expect(newA.connectionState).toBe("connected");
  expect(newB.signalingState).toBe("stable");
  expect(r.meshes.get("b")!.remotes()[0].stream.getTracks()).toHaveLength(2);
});

test("an offer lost while the room had no host is retried", async () => {
  const r = room(["a", "b"]);
  r.dropIf((d) => d.description?.type === "offer");
  await connect(r);
  expect(FakePC.all[0].connectionState).toBe("new");
  r.dropIf(() => false);
  vi.advanceTimersByTime(RETRY_MS);
  await r.deliver();
  expect(FakePC.all[0].closed).toBe(true);
  const fresh = FakePC.all.find((pc) => !pc.closed && pc.transceivers.length && pc.localDescription?.type === "offer");
  expect(fresh?.connectionState).toBe("connected");
});

test("signals are handled in order, even when they arrive all at once", async () => {
  const r = room(["a", "b"]);
  r.meshes.get("a")!.sync(["b"]);
  await r.deliver();
  // Replay a's offer and a candidate to a fresh b without waiting in between.
  const fresh = new Mesh("b", () => {}, () => {});
  const offer = { description: FakePC.all[0].localDescription!.toJSON(), session: "s1" };
  const a = fresh.onSignal("a", offer);
  const c = fresh.onSignal("a", { candidate: { candidate: "x" }, session: "s1" });
  await Promise.all([a, c]);
  const pc = FakePC.all.at(-1)!;
  expect(pc.signalingState).toBe("stable");
  expect(pc.candidates).toEqual([{ candidate: "x" }]);
});

test("signals that arrive before the window knows who it is aren't lost", async () => {
  const r = room(["a"]);
  const b = r.add("b");
  b.setMyId(""); // still starting up
  r.meshes.get("a")!.sync(["b"]);
  await r.deliver();
  b.setMyId("b");
  await r.deliver();
  expect(r.meshes.get("a")!.remotes()[0].state).toBe("connected");
});

test("a broken connection looks for a new path", () => {
  const { meshes } = room(["a", "b"]);
  meshes.get("a")!.sync(["b"]);
  const pc = FakePC.all[0];
  pc.connectionState = "failed";
  pc.onconnectionstatechange?.();
  expect(pc.restarts).toBe(1);
});

test("signals for someone not yet listed still connect", async () => {
  const { meshes, deliver } = room(["a", "b"]);
  meshes.get("a")!.sync(["b"]); // b hasn't seen a in the room list yet
  await deliver();
  expect(meshes.get("b")!.remotes().map((r) => r.id)).toEqual(["a"]);
});

test("the picture is encoded just big enough for how it's shown", () => {
  const hd = { w: 1920, h: 1080 };
  expect(encodingFor(hd, null)).toEqual({ active: true, scale: 1, maxBitrate: MAX_VIDEO_BITRATE });
  // A 640×400 tile crops a 16:9 picture to fill: it needs 711×400.
  const small = encodingFor(hd, { w: 640, h: 400 });
  expect(small.scale).toBe(2.7);
  expect(small.maxBitrate).toBeLessThan(MAX_VIDEO_BITRATE / 3);
  expect(small.maxBitrate).toBeGreaterThan(MIN_VIDEO_BITRATE);
  // Never upscaled; nothing sent when not shown.
  expect(encodingFor(hd, { w: 3840, h: 2160 }).scale).toBe(1);
  expect(encodingFor(hd, { w: 0, h: 0 }).active).toBe(false);
  expect(roundSize({ w: 641, h: 399 })).toEqual({ w: 704, h: 448 });
});

test("each person sends their camera at the size the other shows it", async () => {
  const r = room(["a", "b"]);
  const cam = new FakeTrack("video");
  r.meshes.get("b")!.setTrack("video", cam as unknown as MediaStreamTrack);
  await connect(r);
  const [pa, pb] = FakePC.all;
  FakePC.openChannels(pa, pb);
  const bVideo = pb.transceivers[1].sender;
  await r.deliver();
  expect(bVideo.params.encodings[0]).toMatchObject({ active: true, scaleResolutionDownBy: 1 });

  r.meshes.get("a")!.setWanted("b", { w: 640, h: 400 });
  await r.deliver();
  expect(bVideo.params.encodings[0].scaleResolutionDownBy).toBeGreaterThan(2);

  r.meshes.get("a")!.setWanted("b", { w: 0, h: 0 }); // a shrank the call
  await r.deliver();
  expect(bVideo.params.encodings[0].active).toBe(false);
});

test("changing the relay setting starts the call over on both sides, whoever changes it", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  const relayOnly = { iceServers: [], iceTransportPolicy: "relay" as const };

  r.meshes.get("a")!.setConfig(relayOnly); // the offering side
  await r.deliver();
  let live = FakePC.all.filter((pc) => !pc.closed);
  expect(live).toHaveLength(2);
  expect(live.find((pc) => pc.config.iceTransportPolicy === "relay")?.connectionState).toBe("connected");

  r.meshes.get("b")!.setConfig(relayOnly); // the answering side asks a to start over
  await r.deliver();
  live = FakePC.all.filter((pc) => !pc.closed);
  expect(live).toHaveLength(2);
  expect(live.every((pc) => pc.config.iceTransportPolicy === "relay")).toBe(true);
  expect(live.some((pc) => pc.connectionState === "connected")).toBe(true);
});

test("each friend's path is read from WebRTC's stats", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  FakePC.candidateType = "relay";
  expect(await r.meshes.get("a")!.paths()).toEqual(new Map([["b", "relay"]]));
  FakePC.candidateType = "host";
  expect(await r.meshes.get("a")!.paths()).toEqual(new Map([["b", "direct"]]));
});

test("quality still adapts where WebKit won't pause a sender", async () => {
  const r = room(["a", "b"]);
  r.meshes.get("b")!.setTrack("video", new FakeTrack("video") as unknown as MediaStreamTrack);
  await connect(r);
  const [pa, pb] = FakePC.all;
  const sender = pb.transceivers[1].sender;
  const set = sender.setParameters.bind(sender);
  sender.setParameters = async (p) => {
    if ("active" in p.encodings[0]) throw new DOMException("no", "InvalidModificationError");
    return set(p);
  };
  FakePC.openChannels(pa, pb);
  r.meshes.get("a")!.setWanted("b", { w: 640, h: 400 });
  await r.deliver();
  expect(sender.params.encodings[0].scaleResolutionDownBy).toBeGreaterThan(2);
  r.meshes.get("a")!.setWanted("b", { w: 0, h: 0 });
  await r.deliver();
  expect(sender.params.encodings[0].maxBitrate).toBe(MIN_VIDEO_BITRATE);
});

describe("richOpus", () => {
  const sdp = (...lines: string[]) => ["v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 0", ...lines, ""].join("\r\n");

  test("raises Opus's bitrate, keeping what was there", () => {
    const out = richOpus(sdp("a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=1", "a=rtpmap:0 PCMU/8000"));
    expect(out).toContain("a=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=96000;maxplaybackrate=48000;sprop-maxcapturerate=48000\r\n");
    expect(out).toContain("a=rtpmap:0 PCMU/8000\r\n");
    expect(out.split("a=fmtp:").length).toBe(2);
  });

  test("adds the parameters when Opus has none, to every Opus payload", () => {
    const out = richOpus(sdp("a=rtpmap:111 OPUS/48000/2", "a=rtpmap:63 opus/48000/2", "a=fmtp:63 useinbandfec=0"));
    expect(out).toContain("a=rtpmap:111 OPUS/48000/2\r\na=fmtp:111 maxaveragebitrate=96000;");
    expect(out).toContain("a=fmtp:63 useinbandfec=1;maxaveragebitrate=96000;");
    expect(out.split("a=fmtp:").length).toBe(3);
  });

  test("leaves a description without Opus alone", () => {
    const s = sdp("a=rtpmap:0 PCMU/8000");
    expect(richOpus(s)).toBe(s);
  });
});

const asTrack = (t: FakeTrack) => t as unknown as MediaStreamTrack;

test("sharing a screen sends it alongside the camera, and only while sharing", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  const [pa, pb] = FakePC.all;
  const b = r.meshes.get("b")!;
  const cam = new FakeTrack("video");
  b.setTrack("video", asTrack(cam));
  await r.deliver();
  // Nobody shares: the screen's m-line carries nothing either way. (Apps
  // older than screen sharing would take a second video for the camera.)
  expect(pa.remoteSends).toEqual([true, true, false, false]);
  expect(pb.remoteSends).toEqual([true, true, false, false]);

  // B (the answering side) shares: that renegotiates, from B.
  const screen = new FakeTrack("video");
  b.setTrack("screen", asTrack(screen));
  await r.deliver();
  expect(pb.transceivers[2].direction).toBe("sendrecv");
  expect(pb.transceivers[2].sender.track).toBe(screen);
  expect(pb.transceivers[1].sender.track).toBe(cam);
  expect(pb.transceivers[2].sender.params.encodings[0].maxBitrate).toBe(SCREEN_BITRATE);
  expect(pa.remoteSends).toEqual([true, true, true, false]);
  expect([pa.signalingState, pb.signalingState]).toEqual(["stable", "stable"]);

  // A sees B's camera and screen apart.
  const ofB = r.meshes.get("a")!.remotes()[0];
  expect(ofB.screen.getTracks()).toEqual([pa.transceivers[2].receiver.track]);
  expect(ofB.stream.getVideoTracks()).toEqual([pa.transceivers[1].receiver.track]);

  // Stopping goes back to receive-only.
  b.setTrack("screen", null);
  await r.deliver();
  expect(pb.transceivers[2].direction).toBe("recvonly");
  expect(pb.transceivers[2].sender.track).toBe(null);
  expect(pa.remoteSends).toEqual([true, true, false, false]);

  // The offering side can share too.
  r.meshes.get("a")!.setTrack("screen", asTrack(new FakeTrack("video")));
  await r.deliver();
  expect(pb.remoteSends).toEqual([true, true, true, false]);
  expect(b.remotes()[0].screen.getTracks()).toEqual([pb.transceivers[2].receiver.track]);
});

test("someone joining while you share gets your screen straight away", async () => {
  const r = room(["a", "b"]);
  r.meshes.get("b")!.setTrack("screen", asTrack(new FakeTrack("video")));
  r.meshes.get("a")!.setTrack("screen", asTrack(new FakeTrack("video")));
  await connect(r);
  const [pa, pb] = FakePC.all;
  expect(pa.transceivers.map((t) => t.direction)).toEqual(["sendrecv", "sendrecv", "sendrecv", "recvonly"]);
  expect(pb.transceivers.map((t) => t.direction)).toEqual(["sendrecv", "sendrecv", "sendrecv", "recvonly"]);
  expect([pa.remoteSends[2], pb.remoteSends[2]]).toEqual([true, true]);
});

test("sharing with an older app that offered no screen adds one", async () => {
  // "a" runs an app from before screen sharing: its offer has two m-lines.
  const r = room(["b"]);
  const b = r.meshes.get("b")!;
  b.sync(["a"]);
  await b.onSignal("a", { description: { type: "offer", sdp: "audio:sendrecv,video:sendrecv" }, session: "old" });
  const pb = FakePC.all[0];
  expect(pb.transceivers.length).toBe(2);

  const screen = new FakeTrack("video");
  b.setTrack("screen", asTrack(screen));
  await r.deliver();
  expect(pb.transceivers.length).toBe(3);
  expect(pb.transceivers[2].sender.track).toBe(screen);
  // B offers the new m-line itself.
  expect(pb.signalingState).toBe("have-local-offer");
  expect(pb.localDescription?.sdp).toBe("audio:sendrecv,video:sendrecv,video:sendrecv");
});

test("a share's sound goes on its own transceiver, apart from the voice", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  const [pa, pb] = FakePC.all;
  const b = r.meshes.get("b")!;
  const mic = new FakeTrack("audio");
  b.setTrack("audio", asTrack(mic));
  const sound = new FakeTrack("audio");
  b.setTrack("screen", asTrack(new FakeTrack("video")));
  b.setTrack("screenAudio", asTrack(sound));
  await r.deliver();
  expect(pb.transceivers[3].direction).toBe("sendrecv");
  expect(pb.transceivers[3].sender.track).toBe(sound);
  expect(pb.transceivers[0].sender.track).toBe(mic);
  expect(pa.remoteSends).toEqual([true, true, true, true]);

  // A hears B's voice and B's shared sound apart (each with its own volume).
  const ofB = r.meshes.get("a")!.remotes()[0];
  expect(ofB.stream.getAudioTracks()).toEqual([pa.transceivers[0].receiver.track]);
  expect(ofB.screen.getAudioTracks()).toEqual([pa.transceivers[3].receiver.track]);

  // Turning the sound off keeps the screen going.
  b.setTrack("screenAudio", null);
  await r.deliver();
  expect(pa.remoteSends).toEqual([true, true, true, false]);
});

test("screen-share tracks don't bump the voice stream's version and attach before renegotiation", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  const [pa, pb] = FakePC.all;
  const voiceBefore = r.meshes.get("a")!.remotes()[0].version;
  const screenBefore = r.meshes.get("a")!.remotes()[0].screenVersion;

  // Verify replaceTrack completes before direction flips and triggers an offer.
  const order: string[] = [];
  const tx = pb.transceivers[2];
  const origReplace = tx.sender.replaceTrack.bind(tx.sender);
  tx.sender.replaceTrack = async (t) => {
    order.push("replaceTrack");
    return origReplace(t);
  };
  const origOffer = pb.onnegotiationneeded;
  pb.onnegotiationneeded = () => {
    order.push("negotiationneeded");
    origOffer?.();
  };

  r.meshes.get("b")!.setTrack("screen", asTrack(new FakeTrack("video")));
  await r.deliver();
  expect(order).toEqual(["replaceTrack", "negotiationneeded"]);

  const ofB = r.meshes.get("a")!.remotes()[0];
  expect(ofB.version).toBe(voiceBefore);
  expect(ofB.screenVersion).toBeGreaterThan(screenBefore);
  expect(pa.remoteSends).toEqual([true, true, true, false]);
});

test("a new connection to someone asks for their video at the size it's shown", async () => {
  const r = room(["a", "b"]);
  r.meshes.get("b")!.setTrack("video", new FakeTrack("video") as unknown as MediaStreamTrack);
  await connect(r);
  FakePC.openChannels(FakePC.all[0], FakePC.all[1]);
  r.meshes.get("a")!.setWanted("b", { w: 0, h: 0 }); // hidden
  r.meshes.get("a")!.setConfig({ iceServers: [] }); // starts over
  await r.deliver();
  const [pa, pb] = FakePC.all.filter((pc) => !pc.closed).sort((x, y) => y.channels.length - x.channels.length);
  FakePC.openChannels(pa, pb);
  await r.deliver();
  const sending = [pa, pb].map((pc) => pc.transceivers[1].sender).find((s) => s.track)!;
  expect(sending.params.encodings[0].active).toBe(false);
});

test("a path that goes quiet is looked for again soon, but not over a blink", async () => {
  const r = room(["a", "b"]);
  await connect(r);
  const [pa] = FakePC.all;
  const be = (state: string) => {
    pa.connectionState = state;
    pa.onconnectionstatechange?.();
  };
  be("disconnected");
  vi.advanceTimersByTime(RESTART_ICE_MS - 100);
  be("connected");
  vi.advanceTimersByTime(RESTART_ICE_MS);
  expect(pa.restarts).toBe(0);
  be("disconnected");
  vi.advanceTimersByTime(RESTART_ICE_MS);
  expect(pa.restarts).toBe(1);
});

test("with two people and a direct link the camera gets more bandwidth; not relayed, nor with three", async () => {
  const r = room(["a", "b"]);
  const a = r.meshes.get("a")!;
  a.setTrack("video", new FakeTrack("video") as unknown as MediaStreamTrack);
  await connect(r);
  const sender = FakePC.all[0].transceivers[1].sender;
  const bitrate = async (type: string) => {
    FakePC.candidateType = type;
    await a.paths();
    await r.deliver();
    return sender.params.encodings[0].maxBitrate;
  };
  expect(await bitrate("host")).toBe(DUO_VIDEO_BITRATE);
  expect(await bitrate("relay")).toBe(MAX_VIDEO_BITRATE);
  expect(await bitrate("host")).toBe(DUO_VIDEO_BITRATE);
  a.sync(["b", "c"]);
  await r.deliver();
  expect(sender.params.encodings[0].maxBitrate).toBe(MAX_VIDEO_BITRATE);
});
