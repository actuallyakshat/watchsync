import { useEffect, useRef, useState, type RefObject } from "react";

// One film, drawn on every screen that asks for it. Two <video> elements
// drift apart by a frame or two; copies of one decoded frame can't, and the
// page is about not drifting.
export class Film {
  private video: HTMLVideoElement;
  private still = new Image();
  private screens = new Set<HTMLCanvasElement>();
  private frame = 0;
  private playing = false;
  private visible = false;
  /** Showing the still: the first play carries on from its frame. */
  private fromStill = false;

  constructor(src: string, poster: string, private posterAt: number) {
    const v = document.createElement("video");
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = "none";
    v.src = src;
    v.addEventListener("seeked", () => this.draw());
    this.video = v;
    this.still.onload = () => this.draw();
    this.still.src = poster;
  }

  /** Seconds into the clip. */
  get time() {
    return this.video.readyState >= 2 ? this.video.currentTime : this.posterAt;
  }

  /** Whether frames are really moving (autoplay can be refused). */
  get running() {
    return !this.video.paused && this.video.readyState >= 2;
  }

  attach(c: HTMLCanvasElement) {
    // Full-size screens first: the others copy from them.
    this.screens = new Set([...this.screens, c].sort((a, b) => b.width - a.width));
    this.draw();
    return () => {
      this.screens.delete(c);
    };
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.sync();
  }

  /** The still is what people are looking at, so play on from there. */
  startAtStill() {
    this.fromStill = this.video.readyState < 2;
  }

  setPlaying(playing: boolean) {
    this.playing = playing;
    this.sync();
  }

  private sync() {
    if (this.playing && this.visible) {
      if (this.fromStill) this.video.currentTime = this.posterAt;
      this.fromStill = false;
      this.video.play().then(this.tick, () => {});
    } else {
      this.video.pause();
      cancelAnimationFrame(this.frame);
      this.draw();
    }
  }

  private tick = () => {
    cancelAnimationFrame(this.frame);
    this.draw();
    if (!this.video.paused) this.frame = requestAnimationFrame(this.tick);
  };

  private draw() {
    const from = this.video.readyState >= 2 ? this.video : this.still.complete && this.still.naturalWidth ? this.still : null;
    if (!from) return;
    // The video can move on between two draws, so only the first screen reads
    // it; the others copy that screen.
    let source: CanvasImageSource = from;
    for (const c of this.screens) {
      c.getContext("2d")?.drawImage(source, 0, 0, c.width, c.height);
      if (source === from && c.width > 100) source = c;
    }
  }
}

/** Whether the element is on (or near) the screen, in a tab being looked at. */
export function useOnScreen(ref: RefObject<Element | null>): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let near = false;
    const update = () => setOn(near && !document.hidden);
    const io = new IntersectionObserver(([e]) => {
      near = e.isIntersecting;
      update();
    });
    io.observe(el);
    document.addEventListener("visibilitychange", update);
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [ref]);
  return on;
}

/** A canvas that shows the film. */
export function useScreen(film: Film) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => (ref.current ? film.attach(ref.current) : undefined), [film]);
  return ref;
}

/** The system's light or dark setting, followed live. */
export function useDark(): boolean {
  const query = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return dark;
}
