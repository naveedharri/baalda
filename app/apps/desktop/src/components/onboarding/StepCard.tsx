// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Spinner } from "../Spinner";
import { ArrowLeft } from "./icons";

/**
 * One step of the onboarding. Where you are across the top, one thing to do under it,
 * Back and Next along the bottom. The size is fixed and the top and bottom stay
 * put while the words crossfade. Used by the start pop-up and the questions
 * after sign up.
 */
export function StepCard({
  labelledBy,
  pane,
  paneKey,
  dir,
  step,
  total,
  label,
  back,
  next,
  onClose,
  closeLabel,
  onEscape,
  busy = false,
  backdropClass = "",
  cardClass = "",
  over,
  instant = false,
  aside,
}: {
  labelledBy: string;
  pane: ReactNode;
  paneKey: string;
  /** Which way the new step comes in: 1 forward, -1 back. */
  dir: 1 | -1;
  /** "Step 1 of 2" with a bar; a card that isn't part of a run has a label. */
  step?: number;
  total?: number;
  label?: string;
  back?: { label: string; arrow?: boolean; run: () => void } | null;
  /** Left out where picking is the click itself. */
  next?: { label: string; run: () => void; off?: boolean; busy?: boolean } | null;
  /** Left out where the card can't be closed (a choice has to be made). */
  onClose?: () => void;
  closeLabel?: string;
  /** Escape closes it; the card takes the focus so the key reaches it. */
  onEscape?: () => void;
  busy?: boolean;
  backdropClass?: string;
  cardClass?: string;
  /** Drawn over the card, e.g. the sign in card. */
  over?: ReactNode;
  /** On screen from its first frame (it opens together with what it covers). */
  instant?: boolean;
  /** A quiet link at the top right, beside the step count. */
  aside?: { label: string; title?: string; run: () => void } | null;
}) {
  const reduce = useReducedMotion();
  const card = useRef<HTMLElement | null>(null);
  const takesFocus = onEscape !== undefined || onClose === undefined;
  useEffect(() => {
    if (takesFocus) card.current?.focus();
  }, [takesFocus, paneKey]);

  return (
    <motion.div
      className={`ob-backdrop ${backdropClass}`}
      initial={reduce || instant ? false : { opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: 0.2 } }}
      exit={reduce ? undefined : { opacity: 0, transition: { duration: 0.16 } }}
    >
      <motion.section
        ref={card}
        className={`st-card ${cardClass}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={takesFocus ? -1 : undefined}
        onKeyDown={
          onEscape &&
          ((e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            onEscape();
          })
        }
        initial={reduce || instant ? false : { opacity: 0, y: 14, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1, transition: { duration: 0.3, ease: [0.22, 1, 0.36, 1] } }}
        exit={reduce ? undefined : { opacity: 0, y: 8, scale: 0.98, transition: { duration: 0.16 } }}
      >
        <div className={`st-bar${onClose ? "" : " no-close"}`}>
          <span className="st-count">{step && total ? `Step ${step} of ${total}` : label}</span>
          {step && total && <StepBar step={step} total={total} />}
          {aside && (
            <button type="button" className="st-aside" title={aside.title} onClick={aside.run} disabled={busy}>
              {aside.label}
            </button>
          )}
        </div>
        {onClose && (
          <button type="button" className="ad-close" aria-label={closeLabel ?? "Close"} title="Close" onClick={onClose} disabled={busy}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        )}

        <div className="st-scroll ob-swap">
          <AnimatePresence initial={false}>
            <motion.div
              key={paneKey}
              className="st-pane"
              initial={reduce ? false : { opacity: 0, x: 12 * dir }}
              animate={{ opacity: 1, x: 0, transition: { duration: 0.24, ease: [0.22, 1, 0.36, 1], delay: 0.06 } }}
              exit={reduce ? undefined : { opacity: 0, transition: { duration: 0.12 } }}
            >
              {pane}
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="st-foot">
          {back && (
            <button type="button" className="st-back" onClick={back.run} disabled={busy}>
              {back.arrow !== false && <ArrowLeft size={15} />}
              {back.label}
            </button>
          )}
          {next && (
            <button type="button" className="ad-primary st-next" onClick={next.run} disabled={busy || next.off || next.busy}>
              {next.busy && <Spinner size="xs" tone="on-accent" />}
              {next.label}
            </button>
          )}
        </div>
      </motion.section>
      {over}
    </motion.div>
  );
}

/** One short line per step, filled up to the one you are on. */
export function StepBar({ step, total }: { step: number; total: number }) {
  return (
    <span className="st-segs" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <i key={i} className={i < step ? "is-on" : ""} />
      ))}
    </span>
  );
}

export function StepHead({ id, title, sub, pill }: { id: string; title: string; sub?: ReactNode; pill?: string }) {
  return (
    <header className="st-head">
      <h2 id={id}>
        {title}
        {pill && <span className="ob-pill st-head-pill">{pill}</span>}
      </h2>
      {sub && <p>{sub}</p>}
    </header>
  );
}
