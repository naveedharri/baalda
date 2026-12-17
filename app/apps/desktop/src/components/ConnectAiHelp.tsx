// SPDX-License-Identifier: Apache-2.0
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import * as ipc from "../lib/ipc";
import { toast } from "../lib/toast";

export type HelpStep = { icon: ReactNode; title: string; text: ReactNode; action?: ReactNode };

/** A 24px line icon, the app's usual stroke. */
export function LineIcon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

/** Opens a web page from a help step. */
export function HelpLink({ url, children }: { url: string; children: ReactNode }) {
  return (
    <button
      type="button"
      className="secondary sm"
      onClick={() =>
        void ipc.openExternal(url).catch((e) =>
          toast(`Couldn't open the page: ${e instanceof Error ? e.message : String(e)}`, "error"),
        )
      }
    >
      {children}
    </button>
  );
}

/**
 * The ? beside a Connect AI card's title, and the small how-to it opens right
 * under itself. A see-through `.modal-backdrop` sits behind
 * it, so a click outside closes the help and not Vault settings.
 */
export function ConnectAiHelp({ title, steps, foot }: { title: string; steps: HelpStep[]; foot?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const close = () => {
    setOpen(false);
    setAt(null);
    btn.current?.focus();
  };

  // Under the button, or above it when there is no room; always on screen.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const b = btn.current?.getBoundingClientRect();
      const c = card.current;
      if (!b || !c) return;
      const gap = 12;
      const below = b.bottom + 8;
      const above = b.top - 8 - c.offsetHeight;
      const fits = below + c.offsetHeight + gap <= window.innerHeight;
      setAt({
        left: Math.max(gap, Math.min(b.left - 20, window.innerWidth - c.offsetWidth - gap)),
        top: Math.max(gap, fits ? below : above >= gap ? above : window.innerHeight - c.offsetHeight - gap),
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  // Focus moves in once the card is placed (it can't take focus while hidden).
  const placed = !!at;
  useEffect(() => {
    if (placed) card.current?.focus();
  }, [placed]);

  // Escape closes the help only: caught before Vault settings hears it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  return (
    <>
      <button
        ref={btn}
        type="button"
        className="icon-btn ai-help-btn"
        aria-label={title}
        title={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <LineIcon>
          <circle cx="12" cy="12" r="9" />
          <path d="M9.4 9.2a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.3-2.6 3.9M12 17h.01" />
        </LineIcon>
      </button>
      {open &&
        createPortal(
          <div
            className="modal-backdrop ai-help-backdrop"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              if (e.target === e.currentTarget) close();
            }}
          >
            <div
              ref={card}
              className="ai-help"
              role="dialog"
              aria-modal="true"
              aria-label={title}
              tabIndex={-1}
              style={at ?? { left: 0, top: 0, visibility: "hidden" }}
            >
              <header className="ai-help-head">
                <b>{title}</b>
                <button type="button" className="icon-btn" aria-label="Close" title="Close" onClick={close}>
                  <LineIcon>
                    <path d="M6 6l12 12M18 6L6 18" />
                  </LineIcon>
                </button>
              </header>
              <ol className="ai-help-steps">
                {steps.map((s, i) => (
                  <li key={s.title}>
                    <span className="ai-row-icon">{s.icon}</span>
                    <div className="ai-help-words">
                      <b>
                        {i + 1}. {s.title}
                      </b>
                      <span>{s.text}</span>
                      {s.action && <span className="ai-help-actions">{s.action}</span>}
                    </div>
                  </li>
                ))}
              </ol>
              {foot && <p className="ai-help-foot">{foot}</p>}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
