// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { closeStartVideo, openExternal, showStartVideo, startVideoNative } from "../../lib/ipc";
import { toLogicalBounds } from "../../lib/appZoom";

/** The short video that shows a new vault being set up, on YouTube. */
export const START_VIDEO_ID = "KI73txuiDCc";
const START_VIDEO_TITLE = "Set up your second brain in 3 steps";
const embedUrl = (id: string) => `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0&playsinline=1&modestbranding=1&cc_load_policy=0&iv_load_policy=3`;
const youtubeUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

/** A YouTube video by its 11-character id. */
export type Video = { id: string; title: string };
const START_VIDEO: Video = { id: START_VIDEO_ID, title: START_VIDEO_TITLE };

// One player for the app, outside the start pop-up, so a video made small
// keeps playing while they pick a way and after the vault opens.
type Mode = "big" | "mini";
type State = { mode: Mode; from: DOMRect | null; video: Video } | null;
let state: State = null;
let anchor: HTMLElement | null = null;
const subs = new Set<() => void>();
function set(next: State) {
  state = next;
  subs.forEach((f) => f());
}
/** Play a video over the app, growing out of `from` (and back into it). */
export function playVideo(video: Video, from: HTMLElement): void {
  anchor = from;
  set({ mode: "big", from: from.getBoundingClientRect(), video });
}
function useVideo(): State {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => void subs.delete(f)),
    () => state,
  );
}

// YouTube plays only on a page that says which website it is on: the app's
// own page is not one on macOS and Linux, so there the player is a native view
// of its own given baalda.com as its address (start_video.rs). Windows keeps it
// in the page.
let native: Promise<boolean> | null = null;
function playsNatively(): Promise<boolean> {
  native ??= startVideoNative().catch(() => false);
  return native;
}

/** "Watch video" beside the start pop-up's title. Optional: nothing waits for it. */
export function WatchVideoButton() {
  return (
    <button
      type="button"
      className="st-watch"
      ref={(el) => {
        if (el) anchor = el;
      }}
      onPointerEnter={() => void playsNatively()}
      onClick={(e) => playVideo(START_VIDEO, e.currentTarget)}
    >
      <YouTubeMark />
      <span>Watch video</span>
      <span className="st-watch-meta">· 3 steps</span>
    </button>
  );
}

function YouTubeMark() {
  return (
    <svg width="24" height="17" viewBox="0 0 28 20" aria-hidden="true" className="st-watch-yt">
      <rect width="28" height="20" rx="5.5" fill="#ff0033" />
      <path d="M11.2 6.2v7.6L17.6 10z" fill="#fff" />
    </svg>
  );
}

function useViewport() {
  const [vp, setVp] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const on = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return vp;
}

type Box = { left: number; top: number; width: number; height: number };
const BAR = 54; // the title and buttons above the big player
function bigBox(w: number, h: number): Box {
  const width = Math.max(320, Math.min(w - 120, ((h - 2 * BAR - 64) * 16) / 9, 1280));
  const height = (width * 9) / 16;
  return { left: (w - width) / 2, top: Math.max(BAR + 20, (h - height) / 2 + BAR / 2), width, height };
}
function miniBox(w: number, h: number): Box {
  const width = Math.min(336, w - 32);
  const height = (width * 9) / 16;
  return { left: w - width - 20, top: Math.max(16, h - height - 20 - cardLift()), width, height };
}
/** Room for a side card (`MessageCard`) in the same corner. */
function cardLift(): number {
  return parseFloat(document.documentElement.style.getPropertyValue("--message-card-lift")) || 0;
}
function rectBox(r: DOMRect): Box {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/** The player: grows out of the button over the whole window, plays by itself,
 *  and can be made small in a corner or closed (X, Esc or a click outside). */
export function StartVideoHost() {
  const v = useVideo();
  const reduce = useReducedMotion();
  const { w, h } = useViewport();
  const close = () => set(null);

  useEffect(() => {
    if (v?.mode !== "big") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [v?.mode]);

  const big = v?.mode === "big";
  const box = v ? (big ? bigBox(w, h) : miniBox(w, h)) : null;
  // Back into the button when it is still on screen, else a quiet fade.
  const home = () => (anchor && anchor.isConnected ? rectBox(anchor.getBoundingClientRect()) : null);
  const ease = [0.22, 1, 0.36, 1] as const;
  const [moving, setMoving] = useState(false);

  return createPortal(
    <AnimatePresence>
      {v && box && (
        <motion.div key="video" className={`sv-layer${big ? " is-big" : ""}`}>
          <AnimatePresence>
            {big && (
              <motion.div
                key="dim"
                className="sv-dim"
                onClick={close}
                initial={reduce ? false : { opacity: 0 }}
                animate={{ opacity: 1, transition: { duration: 0.28 } }}
                exit={reduce ? undefined : { opacity: 0, transition: { duration: 0.2 } }}
              />
            )}
          </AnimatePresence>
          <motion.div
            className={`sv-frame${big ? " is-big" : " is-mini"}`}
            role="dialog"
            aria-label={v.video.title}
            onAnimationStart={() => setMoving(true)}
            onAnimationComplete={() => setMoving(false)}
            initial={reduce || !v.from ? { ...box, opacity: 0 } : { ...rectBox(v.from), opacity: 0, borderRadius: 12 }}
            animate={{ ...box, opacity: 1, borderRadius: big ? 16 : 14, transition: reduce ? { duration: 0 } : { duration: 0.46, ease, opacity: { duration: 0.18 } } }}
            exit={
              reduce
                ? { opacity: 0, transition: { duration: 0 } }
                : { ...(home() ?? box), opacity: 0, borderRadius: 12, transition: { duration: 0.28, ease: [0.4, 0, 0.7, 0.2], opacity: { duration: 0.28, ease: "easeIn" } } }
            }
          >
            <div className="sv-bar">
              {big && (
                <span className="sv-title">
                  <YouTubeMark />
                  {v.video.title}
                </span>
              )}
              <span className="sv-actions">
                <button
                  type="button"
                  aria-label={big ? "Make the video small" : "Make the video big"}
                  title={big ? "Keep watching in a corner" : "Make it big again"}
                  onClick={() => set({ mode: big ? "mini" : "big", from: null, video: v.video })}
                >
                  {big ? <SmallIcon /> : <BigIcon />}
                </button>
                <button type="button" aria-label="Close the video" title="Close" onClick={close}>
                  <CloseIcon />
                </button>
              </span>
            </div>
            <VideoSurface moving={moving} video={v.video} />
            {big && (
              <p className="sv-hint" style={{ top: box.height + 14 } as CSSProperties}>
                Press Esc or click outside to close. Not playing? <a
                  href={youtubeUrl(v.video.id)}
                  onClick={(e) => {
                    // Opened here: the click may never reach the app's link guard.
                    e.preventDefault();
                    console.info("[start-video] Watch it on YouTube clicked");
                    openExternal(youtubeUrl(v.video.id)).then(
                      () => console.info("[start-video] browser asked to open the video"),
                      (err) => console.error("[start-video] could not open the browser", err),
                    );
                  }}
                >
                  Watch it on YouTube
                </a>
              </p>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/** The player itself: the native view laid over this box (hidden while the
 *  box moves, since a native view can't follow the animation), else an iframe. */
function VideoSurface({ moving, video }: { moving: boolean; video: Video }) {
  const [where, setWhere] = useState<"native" | "page" | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const present = useIsPresent();
  useEffect(() => {
    let live = true;
    void playsNatively().then((n) => live && setWhere(n ? "native" : "page"));
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (where !== "native") return;
    let frame = 0;
    let busy = false;
    let last = "";
    let failed = false;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      if (busy || failed || !box.current) return;
      const r = box.current.getBoundingClientRect();
      const visible = present && !moving && !document.hidden && r.width > 1 && r.height > 1;
      const bounds = toLogicalBounds({ x: r.x, y: r.y, width: Math.max(1, r.width), height: Math.max(1, r.height) });
      const key = JSON.stringify([bounds, visible]);
      if (key === last) return;
      last = key;
      busy = true;
      showStartVideo(bounds, visible, video.id)
        .catch((e) => {
          failed = true;
          console.error("[start-video]", e);
          setWhere("page");
        })
        .finally(() => {
          busy = false;
        });
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [where, moving, present, video.id]);
  // Gone with the player: closed at once, before the box shrinks away.
  useEffect(() => {
    if (where === "native" && !present) void closeStartVideo().catch(() => {});
  }, [where, present]);
  useEffect(() => () => void closeStartVideo().catch(() => {}), []);
  if (where === "page") {
    return (
      <iframe
        className="sv-video"
        src={embedUrl(video.id)}
        title={video.title}
        allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
        allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin"
      />
    );
  }
  return (
    <div ref={box} className="sv-video sv-native" aria-hidden="true">
      <YouTubeMark />
    </div>
  );
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}
function SmallIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <rect x="2.5" y="4" width="15" height="12" rx="2.5" />
      <rect x="10" y="10" width="5.5" height="4" rx="1" fill="currentColor" stroke="none" />
    </svg>
  );
}
function BigIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 3h4v4M7 13H3V9M13 3 9 7M3 13l4-4" />
    </svg>
  );
}
