// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, useRef } from "react";
import "./wizard.css";

/**
 * A dialog that changes size between wizard steps (Add agent: a small name
 * step, then a large access board) grows or shrinks smoothly from its old size
 * instead of jumping: the box eases from the old size to the new one while the
 * new step's content fades up into it. Called right after the new step is laid
 * out (useLayoutEffect), with the box's size measured just before the switch.
 * A switch during a running morph starts from wherever the box is now.
 */
export const MORPH_MS = 460;
export const MORPH_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const CONTENT_MS = 320;
const CONTENT_DELAY_MS = 110;
const CONTENT_STAGGER_MS = 45;

type Size = { width: number; height: number };

export function measureBox(el: HTMLElement | null | undefined): Size | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { width: r.width, height: r.height } : null;
}

/** Stops a running morph, leaving the box at its CSS size. */
export function stopMorph(box: HTMLElement): void {
  if (typeof box.getAnimations !== "function") return;
  for (const a of box.getAnimations({ subtree: true })) if ((a as Animation & { id?: string }).id?.startsWith("wizard-morph")) a.cancel();
}

/**
 * Morphs `box` from `from` to its current laid-out size; `content` (the parts
 * that changed: the body, the buttons) fades up one after another. Returns the
 * size animation, or null when nothing needs to move (no animation support,
 * same size). Reduced motion: only a short fade.
 */
export function morphBox(box: HTMLElement, from: Size | null, content: readonly Element[]): Animation | null {
  if (!from || typeof box.animate !== "function") return null;
  const to = measureBox(box);
  if (!to) return null;
  const reduce = typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fade = (el: Element, i: number) => {
    if (typeof (el as HTMLElement).animate !== "function") return;
    const a = (el as HTMLElement).animate(
      reduce
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }],
      reduce
        ? { duration: 150, easing: "ease-out", fill: "backwards" }
        : { duration: CONTENT_MS, delay: CONTENT_DELAY_MS + i * CONTENT_STAGGER_MS, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "backwards" },
    );
    (a as Animation & { id: string }).id = "wizard-morph-content";
  };
  content.forEach(fade);
  if (reduce || (Math.abs(from.width - to.width) < 1 && Math.abs(from.height - to.height) < 1)) return null;
  const prevOverflow = box.style.overflow;
  box.style.overflow = "hidden";
  const anim = box.animate(
    [
      { width: `${from.width}px`, height: `${from.height}px` },
      { width: `${to.width}px`, height: `${to.height}px` },
    ],
    { duration: MORPH_MS, easing: MORPH_EASE },
  );
  (anim as Animation & { id: string }).id = "wizard-morph";
  const done = () => { box.style.overflow = prevOverflow; };
  anim.addEventListener("finish", done);
  anim.addEventListener("cancel", done);
  return anim;
}

/**
 * The wizard's side: put `headRef` on the dialog's head (the title and the
 * steps, which stay put) and call `beforeStep()` just before changing step.
 * Same-size steps (New access group) still get the content fading up, and the
 * steps line filling in (wizard.css), so every wizard moves the same way.
 */
export function useWizardMorph(step: unknown) {
  const headRef = useRef<HTMLDivElement>(null);
  const sizeBefore = useRef<Size | null>(null);
  const boxOf = () => headRef.current?.closest<HTMLElement>(".modal") ?? null;
  const beforeStep = () => {
    const box = boxOf();
    sizeBefore.current = measureBox(box);
    if (box) stopMorph(box);
  };
  useLayoutEffect(() => {
    const from = sizeBefore.current;
    sizeBefore.current = null;
    const box = boxOf();
    if (!box || !from) return;
    morphBox(box, from, [...box.children].filter((c) => c !== headRef.current));
  }, [step]);
  return { headRef, beforeStep };
}
