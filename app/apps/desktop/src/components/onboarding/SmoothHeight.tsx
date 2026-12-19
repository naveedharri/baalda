// SPDX-License-Identifier: Apache-2.0
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";

/**
 * A box whose height glides to fit its content instead of jumping. The content
 * is measured (ResizeObserver) and the box animates to that height, so nothing
 * is ever stretched. Pair with `.ob-swap` (a one-cell grid) to crossfade the
 * old and new content in the same place while the height glides.
 */
export function SmoothHeight({
  children,
  className,
  duration = 0.28,
}: {
  children: ReactNode;
  className?: string;
  duration?: number;
}) {
  const reduce = useReducedMotion();
  const inner = useRef<HTMLDivElement | null>(null);
  const [h, setH] = useState<number | "auto">("auto");
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setH(el.offsetHeight);
    measure();
    // Border-box, so padding counts too: a padding change (or the stylesheet
    // arriving after the first measure) must re-measure, or the box clips.
    const ro = new ResizeObserver(measure);
    ro.observe(el, { box: "border-box" });
    return () => ro.disconnect();
  }, []);
  return (
    <motion.div
      className={`ob-smooth${className ? ` ${className}` : ""}`}
      initial={false}
      animate={{ height: h }}
      transition={reduce ? { duration: 0 } : { duration, ease: [0.22, 1, 0.36, 1] }}
    >
      <div ref={inner}>{children}</div>
    </motion.div>
  );
}
