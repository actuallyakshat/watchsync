import { useEffect, useMemo, useRef, useState } from "react";
import { Stage, Swap, useReducedMotion, type Act } from "../../kit";
import { Film, useOnScreen, useScreen } from "../film";
import { PauseIcon, PlayIcon } from "../icons";
import "./sync.css";

// The hero: one movie on two Macs. Maya presses space and both stop on the
// same frame; Sam presses space and both go on. The keys are real: press one
// (or click a screen) and the visitor takes over from the script.
//
// Both screens draw the same decoded frame, so they match exactly.

type Who = "Sam" | "Maya";

interface S {
  playing: boolean;
  /** Whose space key is down. */
  key: Who | null;
  /** The app's activity line: "Maya paused at 8:21". */
  by: Who;
  action: string;
}

const media = `${import.meta.env.BASE_URL}media/`;

/** Where the clip sits in the movie, for the times people read. */
const CLIP_STARTS = 497;
/** The frame Maya stops on, in clip seconds: the poster is this frame too. */
const STOP_AT = 4.4;

const clock = (clip: number) => {
  const s = Math.floor(CLIP_STARTS + clip);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const initial: S = { playing: true, key: null, by: "Sam", action: "pressed play" };
const poster: S = { playing: false, key: null, by: "Maya", action: `paused at ${clock(STOP_AT)}` };

export default function Sync() {
  const film = useMemo(() => new Film(`${media}dusk.mp4`, `${media}dusk.jpg`, STOP_AT), []);
  const host = useRef<HTMLDivElement>(null);
  const onScreen = useOnScreen(host);
  const reduced = useReducedMotion();
  /** Set once the visitor presses something; the script is over then. */
  const [mine, setMine] = useState<S | null>(null);
  const shown = useRef<S>(initial);

  useEffect(() => film.setVisible(onScreen), [film, onScreen]);

  const script = useMemo(
    () => async (a: Act<S>) => {
      // Wait for the frame worth stopping on. If the browser won't play the
      // clip, the still is that frame already, so don't wait forever.
      for (let i = 0; i < 90 && !(film.running && film.time >= STOP_AT && film.time < STOP_AT + 1); i++) await a.wait(100);
      a.mark("pause");
      await a.set({ key: "Maya" });
      await a.wait(110);
      await a.set({ playing: false, by: "Maya", action: `paused at ${clock(film.time)}` });
      await a.wait(140);
      await a.set({ key: null });
      await a.wait(2600);
      a.mark("play");
      await a.set({ key: "Sam" });
      await a.wait(110);
      await a.set({ by: "Sam", action: "pressed play" });
      await a.wait(140);
      await a.set({ key: null });
      // Play is scheduled half a second ahead, so every Mac starts together.
      await a.wait(250);
      await a.set({ playing: true });
      await a.wait(1500);
    },
    [film],
  );

  const press = (who: Who) => {
    if (reduced && !mine) film.startAtStill();
    const playing = !shown.current.playing;
    setMine({ playing, key: null, by: who, action: playing ? "pressed play" : `paused at ${clock(film.time)}` });
  };

  return (
    <div ref={host} className="sync-host">
      <Stage
        width={1168}
        height={456}
        compact={{ below: 760, width: 358, height: 604 }}
        initial={mine ?? initial}
        poster={mine ?? poster}
        script={mine ? undefined : script}
        className="sync"
        unframed
      >
        {(scripted) => {
          const s = mine ?? scripted;
          shown.current = s;
          return (
            <>
              <Playing film={film} playing={s.playing && !(reduced && !mine)} />
              <Mac film={film} who="Sam" friend="Maya" s={s} onPress={press} />
              <Mac film={film} who="Maya" friend="Sam" s={s} onPress={press} />
              <p className="sync-activity" aria-live={mine ? "polite" : "off"}>
                <i />
                <Swap id={`${s.by} ${s.action}`}>
                  {s.by} {s.action}
                </Swap>
              </p>
            </>
          );
        }}
      </Stage>
    </div>
  );
}

/** Tells the film what the scene says. */
function Playing({ film, playing }: { film: Film; playing: boolean }) {
  useEffect(() => film.setPlaying(playing), [film, playing]);
  return null;
}

function Mac({ film, who, friend, s, onPress }: { film: Film; who: Who; friend: Who; s: S; onPress: (who: Who) => void }) {
  const picture = useScreen(film);
  const glow = useScreen(film);
  const verb = s.playing ? "Pause" : "Play";
  return (
    <div className="mac" data-who={who}>
      <canvas ref={glow} className="mac-glow" width={24} height={14} aria-hidden="true" />
      <div className="mac-screen" onClick={() => onPress(who)}>
        <canvas ref={picture} className="mac-picture" width={1120} height={476} aria-hidden="true" />
        <span className="mac-friend">
          <img src={`${media}${friend.toLowerCase()}.jpg`} alt="" />
          <span>{friend}</span>
        </span>
      </div>
      <div className="mac-foot">
        <span className="mac-name">{who}'s Mac</span>
        <button type="button" className="space" data-down={s.key === who || undefined} onClick={() => onPress(who)} aria-label={`${verb} from ${who}'s Mac`}>
          <span className="space-icon" data-playing={s.playing || undefined}>
            <PlayIcon />
            <PauseIcon />
          </span>
          space
        </button>
      </div>
    </div>
  );
}
