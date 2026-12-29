import { useEffect, useRef, useState } from "react";
import { Collapse, Stage, Swap, Window, type Act } from "../../kit";
import { useDark } from "../film";
import { CamIcon, CopyIcon, GearIcon, Mark, PauseIcon, PlayIcon, Skip10 } from "../icons";
import "./send.css";

// Sam joined without the movie. Sam asks for Maya's copy, it comes straight
// from Maya's Mac, it's checked, and the room is ready to play. Every string is
// the app's (Room.tsx, Files.tsx, Sidebar.tsx); the numbers follow a 1.1 GB
// file at 24.6 MB/s in src/share.rs's own format.
//
// Plays once and holds the end: a finished download never runs backwards.

type Phase = "offer" | "waiting" | "running" | "checking" | "done";

interface S {
  phase: Phase;
  percent: number;
  playing: boolean;
  seconds: number;
}

/** Some of the app's crop chips, with the little frame each one draws. */
const CROPS: [string, number, number][] = [
  ["Original", 28, 16],
  ["4:3", 21, 16],
  ["16:9", 28, 16],
  ["2.39:1", 28, 12],
];

const SIZE_MB = 1126;
const RATE = 24.6;

const initial: S = { phase: "offer", percent: 0, playing: false, seconds: 0 };
const poster: S = { phase: "done", percent: 100, playing: true, seconds: 3 };

async function script(a: Act<S>) {
  await a.wait(900);
  await a.move({ at: "get", x: 0.86, y: 0.62 });
  await a.wait(300);
  await a.click();
  a.mark("asked");
  await a.set({ phase: "waiting" });
  await a.wait(900);
  a.mark("running");
  await a.set({ phase: "running", percent: 2 });
  const away = a.move(a.layout === "compact" ? { x: 334, y: 120 } : { x: 696, y: 300 });
  for (let p = 5; p <= 100; p += 5) {
    await a.wait(170);
    await a.set({ percent: p });
  }
  await away;
  await a.wait(250);
  await a.set({ phase: "checking" });
  await a.wait(900);
  a.mark("done");
  await a.set({ phase: "done" });
  await a.wait(1500);
  a.mark("play");
  await a.set({ playing: true });
  for (let t = 1; t <= 3; t++) {
    await a.wait(1000);
    await a.set({ seconds: t });
  }
}

const left = (percent: number) => {
  const s = Math.round((SIZE_MB * (1 - percent / 100)) / RATE);
  return s > 0 ? `, ${s}s left` : "";
};

const detail = (s: S) => {
  switch (s.phase) {
    case "offer":
    case "waiting":
      return "Waiting for Maya…";
    case "running":
      return `${s.percent}%, ${RATE} MB/s${left(s.percent)}, direct`;
    case "checking":
      return "Checking the file…";
    case "done":
      return "Done. Saved in Movies › WatchSync and opened.";
  }
};

export default function Send() {
  const dark = useDark();
  const [run, setRun] = useState(0);
  const again = useRef<HTMLButtonElement>(null);
  const [ended, setEnded] = useState(false);
  const play = async (a: Act<S>) => {
    await script(a);
    setEnded(true);
  };
  const scriptRef = useRef(play);
  useEffect(() => setEnded(false), [run]);

  return (
    <div className="send-host">
      <Stage
        key={run}
        width={760}
        height={612}
        compact={{ below: 560, width: 358, height: 408 }}
        initial={initial}
        poster={poster}
        script={scriptRef.current}
        play="once"
        theme={dark ? "dark" : "light"}
        fidelity="realistic"
        cursor={{ at: { wide: { x: 696, y: 300 }, compact: { x: 334, y: 120 } } }}
        className="send"
      >
        {(s, _rect, layout) => {
          const compact = layout === "compact";
          const has = s.phase === "done";
          return (
            <Window
              className="send-window"
              {...(compact ? { title: "WatchSync" } : { sidebar: <Side has={has} />, sidebarWidth: 188 })}
              body={{ "data-crop": "" }}
            >
              <div className="send-room">
                <div className="send-title">
                  <Swap id={String(has)}>{has ? "Sintel 2010" : "Choose your copy of the movie"}</Swap>
                </div>
                <Collapse open={has}>
                  <div className="send-match">Same file as the host</div>
                </Collapse>

                {/* A phone has room for the file or the player, not both: the
                    player opens once there's something to play. */}
                <Collapse open={has || !compact}>
                  <div className="send-player" data-ready={has || undefined}>
                    <div className="send-track">
                      <i style={{ width: `${s.seconds * 0.12}%` }} />
                    </div>
                    <div className="send-times">
                      <span>0:0{s.seconds}</span>
                      <span>{has ? "14:48" : "--:--"}</span>
                    </div>
                    <div className="send-buttons">
                      <span>
                        <Skip10 back />
                      </span>
                      <b data-playing={s.playing || undefined}>
                        <PlayIcon />
                        <PauseIcon />
                      </b>
                      <span>
                        <Skip10 />
                      </span>
                    </div>
                    <div className="send-activity" data-live={s.playing || undefined}>
                      <i />
                      <Swap id={`${has}${s.playing}`}>
                        {s.playing
                          ? "Maya pressed play"
                          : has
                            ? compact
                              ? "Space pauses for everyone."
                              : "Space pauses for everyone, here or in the movie window."
                            : "Controls work once you've chosen your copy of the movie."}
                      </Swap>
                    </div>
                  </div>
                </Collapse>

                <div className="send-head">Movie file</div>
                <Collapse open={!has}>
                  <div className="send-offer">
                    <span>
                      <b>Maya</b> can send you their copy of Sintel, straight from their Mac.
                    </span>
                    <span className="send-get" data-target="get" data-busy={s.phase !== "offer" || undefined}>
                      Get Maya's copy (1.1 GB)
                    </span>
                  </div>
                </Collapse>
                <Collapse open={s.phase !== "offer"}>
                  <div className="send-transfer" data-done={has || undefined}>
                    <span>Getting Sintel from Maya</span>
                    <div className="send-bar">
                      <i style={{ width: `${s.percent}%` }} />
                    </div>
                    <span className="send-detail">{detail(s)}</span>
                  </div>
                </Collapse>

                {/* On a phone this makes way for the transfer. */}
                <Collapse open={!compact || s.phase === "offer"}>
                  <div className="send-head">Picture</div>
                  <div className="send-crops">
                    {CROPS.slice(0, compact ? 3 : 4).map(([label, w, h]) => (
                      <span key={label} data-on={label === "Original" || undefined}>
                        <i style={{ width: w, height: h }} />
                        {label}
                      </span>
                    ))}
                  </div>
                </Collapse>
              </div>
            </Window>
          );
        }}
      </Stage>
      <button ref={again} type="button" className="replay" data-show={ended || undefined} tabIndex={ended ? 0 : -1} onClick={() => setRun((n) => n + 1)}>
        Play it again
      </button>
    </div>
  );
}

function Side({ has }: { has: boolean }) {
  return (
    <div className="send-side">
      <div className="send-brand">
        <Mark size={18} />
        WatchSync
      </div>
      <div className="send-label">In this room</div>
      <div className="send-person" data-has>
        <i />
        <span>Maya</span>
        <small>host</small>
      </div>
      <div className="send-person" data-has={has || undefined}>
        <i />
        <span>Sam</span>
        <small>
          <Swap id={String(has)}>{has ? "in sync" : "no movie yet"}</Swap>
        </small>
      </div>
      <div className="send-chat">
        <span>
          <b>Maya</b> i have it, one sec
        </span>
        <span>
          <b>Sam</b> getting snacks
        </span>
        <span>
          <b>Maya</b> no spoilers this time
        </span>
        <span>
          <b>Sam</b> that was once
        </span>
      </div>
      <div className="send-foot">
        <span>
          <CopyIcon />
          Copy invite link
        </span>
        <span>
          <CamIcon />
          Show call
        </span>
        <span>
          <GearIcon />
          Settings
        </span>
      </div>
    </div>
  );
}

