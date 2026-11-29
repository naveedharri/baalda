import { useEffect, useRef, useState } from "react";
import { BRAND_NAME } from "../lib/brand";
import { runConfetti } from "../lib/celebrate/celebrate";
import * as ipc from "../lib/ipc";
import type { ReleaseVideo } from "../lib/releaseNotes";

const TONES = ["violet", "green", "orange", "sky", "pink"] as const;

/**
 * The release's video, above the notes: its own thumbnail with a play button
 * and the title. Tapping it opens the video on YouTube in the browser
 * (2026-11-30): inside the Mac app YouTube refuses to play an embedded player
 * ("Error 153", the app's pages have no web address to show it), so nothing
 * plays in place.
 */
function WhatsNewVideo({ video }: { video: ReleaseVideo }) {
  // The full-size thumbnail first; not every video has one, so fall back to
  // the medium one, then to the plain dark frame.
  const [thumb, setThumb] = useState<"maxresdefault" | "mqdefault" | null>("maxresdefault");
  const title = video.title || "Watch what\u2019s new";
  const open = () => void ipc.openExternal(video.url).catch(() => {});
  return (
    <div className="whats-new-video-block">
      <div className="whats-new-player-frame">
        <button type="button" className="whats-new-poster" onClick={open} aria-label={`Watch ${title} on YouTube`}>
          {thumb && (
            <img
              src={`https://i.ytimg.com/vi/${video.id}/${thumb}.jpg`}
              alt=""
              draggable={false}
              onError={() => setThumb((t) => (t === "maxresdefault" ? "mqdefault" : null))}
            />
          )}
          <span className="whats-new-poster-play" aria-hidden="true" />
          <span className="whats-new-poster-title">{title}</span>
        </button>
      </div>
      <div className="whats-new-video-row">
        <button type="button" className="whats-new-youtube" onClick={open}>
          Watch on YouTube
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M7 17 17 7M8 7h9v9" />
          </svg>
        </button>
      </div>
    </div>
  );
}

/**
 * The What's New card after an update: the version (no logo since
 * 2026-11-30), the release's video when it has
 * one, its points as coloured tiles, Awesome, and confetti. Escape, the
 * backdrop and Awesome all close it.
 */
export function WhatsNewDialog({
  version,
  notes,
  video,
  onClose,
}: {
  version: string;
  notes: { title: string; detail: string }[];
  video: ReleaseVideo | null;
  onClose: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    return runConfetti(canvasRef.current);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <canvas ref={canvasRef} className="celebrate-confetti" aria-hidden="true" />
      <div className="modal-backdrop" onClick={onClose}>
        <div
          className={`modal whats-new${video ? " has-video" : ""}`}
          role="dialog"
          aria-label="What's new"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="whats-new-hero">
            <h2 className="whats-new-title">
              {BRAND_NAME} <span className="whats-new-title-version">v{version}</span>
            </h2>
            <p className="whats-new-sub">Updated and ready. Here&rsquo;s what&rsquo;s new.</p>
          </div>
          {video && <WhatsNewVideo video={video} />}
          {notes.length > 0 && (
            <ul className="whats-new-notes">
              {notes.map((n, i) => (
                <li key={i} className={`tone-${TONES[i % TONES.length]}`} style={{ animationDelay: `${(video ? 190 : 120) + i * 70}ms` }}>
                  <span className="whats-new-tile" aria-hidden="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                  </span>
                  <span className="whats-new-text">
                    {n.title && <b>{n.title}</b>}
                    {n.detail && <span>{n.detail}</span>}
                  </span>
                  {i === 0 && <span className="whats-new-tag">NEW</span>}
                </li>
              ))}
            </ul>
          )}
          <button className="primary whats-new-cta" autoFocus onClick={onClose}>
            Awesome
          </button>
        </div>
      </div>
    </>
  );
}
