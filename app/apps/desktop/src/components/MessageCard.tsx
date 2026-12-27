// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import * as ipc from "../lib/ipc";
import { MessageBody } from "../lib/messages/body";
import { currentMessage, messageShown, resolveMessage, subscribeMessage } from "../lib/messages/center";
import type { PreparedMessage } from "../lib/messages/select";
import { AsyncButton } from "./AsyncButton";
import { MessageAskForm, MessageMedia } from "./MessageParts";
import { MessageIcon, runMessageAction } from "./MessagePopup";

/**
 * A server-driven message as a small card at the bottom right. It never takes
 * the keyboard or blocks the note. With a picture or a video that goes on top;
 * without one the icon sits beside the title and the × on the corner.
 */
export function MessageCard() {
  const m = useSyncExternalStore(subscribeMessage, currentMessage, currentMessage);
  const card = m?.display === "card" ? m : null;
  return createPortal(<AnimatePresence>{card && <Card key={card.key} m={card} />}</AnimatePresence>, document.body);
}

function Card({ m }: { m: PreparedMessage }) {
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => messageShown(m), [m]);

  // Toasts and the small video player share this corner: they sit above the card.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const measure = () => root.style.setProperty("--message-card-lift", `${el.offsetHeight + 16}px`);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => {
      seen.disconnect();
      root.style.removeProperty("--message-card-lift");
    };
  }, []);

  const pictured = !!(m.spec.image || m.spec.video);
  const away = reduce ? { opacity: 0 } : { opacity: 0, x: 24, scale: 0.97 };
  return (
    // Not a dialog: a linked dashboard hides itself while one is open.
    <motion.section
      ref={ref}
      className={`message-card${pictured ? " is-pictured" : ""}`}
      aria-label={m.spec.title}
      initial={away}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={away}
      transition={reduce ? { duration: 0.12 } : { type: "spring", stiffness: 420, damping: 34 }}
    >
      <MessageMedia m={m} />
      <button type="button" className="message-card-close" aria-label="Close" onClick={() => resolveMessage(m, "dismiss")}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
      <div className="message-card-head">
        {!pictured && (
          <span className="message-card-icon" aria-hidden="true">
            <MessageIcon icon={m.spec.icon} />
          </span>
        )}
        <div>
          <h2 className="message-card-title">{m.spec.title}</h2>
          <div className="message-body message-card-body">
            <MessageBody
              text={m.spec.body}
              vars={m.bodyVars}
              onOpenLink={(url) => void ipc.openExternal(url).catch((e) => console.warn("open link failed:", e))}
            />
          </div>
        </div>
      </div>
      <MessageAskForm m={m} />
      {!m.spec.ask && m.actions.length > 0 && (
        // The main action is listed first and sits rightmost.
        <div className="message-card-actions">
          {m.actions.map((a, i) => (
            <AsyncButton
              key={a.id}
              type="button"
              className={i === 0 ? "message-card-primary" : "message-card-quiet"}
              onClick={() => runMessageAction(m, a).catch((e) => console.warn("message action failed:", e))}
            >
              {a.label}
            </AsyncButton>
          ))}
        </div>
      )}
    </motion.section>
  );
}
