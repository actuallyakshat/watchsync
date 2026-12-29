import { useEffect, useRef, type ReactNode } from "react";
import { Stage, useReducedMotion, type Act } from "../../kit";
import { useOnScreen } from "../film";
import { CamIcon, CollapseIcon, ExpandIcon, GearIcon, GridIcon, MicIcon, ShareScreenIcon } from "../icons";
import "./call.css";

// The call over a fullscreen movie. You press ⌥⌘V without leaving the movie,
// Maya's camera comes on, and the strip opens to show Maya, as it does in
// the app. Shrinking it back to the strip is what resets the loop.
//
// Sizes and colours are the app's (.call in desktop/src/styles.css), at 1:1.

interface S {
  cam: boolean;
  maya: boolean;
  open: boolean;
  talking: boolean;
  controls: boolean;
}

const initial: S = { cam: false, maya: false, open: false, talking: false, controls: false };
const poster: S = { cam: true, maya: true, open: true, talking: true, controls: false };
const media = `${import.meta.env.BASE_URL}media/`;

async function script(a: Act<S>) {
  await a.wait(1300);
  a.mark("shortcut");
  await a.key("alt+cmd+v");
  await a.set({ cam: true });
  await a.wait(1000);
  await a.set({ maya: true });
  await a.wait(650);
  a.mark("open");
  await a.set({ open: true });
  await a.wait(900);
  await a.set({ talking: true });
  await a.wait(3000);
  await a.set({ talking: false });
  a.mark("shrink");
  const over = a.move({ at: "shrink", x: 0.5, y: 0.5 });
  await a.wait(320);
  await a.set({ controls: true });
  await over;
  await a.wait(260);
  await a.click();
  await a.set({ open: false, controls: false });
  await a.wait(500);
  await a.set({ maya: false });
  await a.wait(150);
  await a.move(a.layout === "compact" ? { x: 60, y: 250 } : { x: 700, y: 400 });
  await a.wait(500);
  await a.key("alt+cmd+v");
  await a.set({ cam: false });
  await a.wait(700);
}

export default function Call() {
  const host = useRef<HTMLDivElement>(null);
  const film = useRef<HTMLVideoElement>(null);
  const onScreen = useOnScreen(host);
  const reduced = useReducedMotion();

  useEffect(() => {
    if (onScreen && !reduced) film.current?.play().catch(() => {});
    else film.current?.pause();
  }, [onScreen, reduced]);

  return (
    <div ref={host}>
      <Stage
        width={1168}
        height={560}
        compact={{ below: 600, width: 358, height: 380 }}
        initial={initial}
        poster={poster}
        script={script}
        theme="dark"
        keys="bottom-left"
        cursor={{ at: { wide: { x: 700, y: 400 }, compact: { x: 60, y: 250 } } }}
        className="call-demo"
        fill
      >
        {(s) => (
          <>
            <video ref={film} className="call-film" src={`${media}snow.mp4`} poster={`${media}snow.jpg`} muted loop playsInline preload="none" aria-hidden="true" />
            <div className="call" data-open={s.open || undefined}>
              <div className="call-strip">
                <span className="call-people">
                  <span className="call-avatar" data-cam={s.maya || undefined}>
                    <span>M</span>
                  </span>
                </span>
                <Button on>
                  <MicIcon />
                </Button>
                <Button on={s.cam}>
                  <CamIcon off={!s.cam} />
                </Button>
                <Button plain>
                  <ShareScreenIcon />
                </Button>
                <Button plain>
                  <ExpandIcon />
                </Button>
              </div>

              <div className="call-tiles">
                <div className="call-tile" data-talking={s.talking || undefined}>
                  <img src={`${media}maya.jpg`} alt="" />
                  <span className="call-name">Maya</span>
                </div>
                <div className="call-corner">
                  <img src={`${media}sam.jpg`} alt="" />
                  <span className="call-name">You</span>
                </div>
                <div className="call-controls" data-show={s.controls || undefined}>
                  <Button on>
                    <MicIcon />
                  </Button>
                  <Button on>
                    <CamIcon />
                  </Button>
                  <Button plain>
                    <ShareScreenIcon />
                  </Button>
                  <i />
                  <Button plain>
                    <GridIcon />
                  </Button>
                  <Button plain>
                    <GearIcon />
                  </Button>
                  <Button plain target="shrink">
                    <CollapseIcon />
                  </Button>
                </div>
              </div>
            </div>
          </>
        )}
      </Stage>
    </div>
  );
}

function Button({ children, on, plain, target }: { children: ReactNode; on?: boolean; plain?: boolean; target?: string }) {
  return (
    <span className="call-btn" data-state={plain ? undefined : on ? "on" : "off"} data-target={target}>
      {children}
    </span>
  );
}
