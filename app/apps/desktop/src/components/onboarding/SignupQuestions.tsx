// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence } from "motion/react";
import { useStore } from "../../store";
import {
  FOR_WHOM,
  HEARD_FROM,
  HEARD_OTHER_MAX,
  SIGNUP_QUESTIONS_ON,
  readSignupAnswers,
  saveSignupAnswers,
  type ForWhom,
  type HeardFrom,
} from "../../lib/signupQuestions";
import { StepCard } from "./StepCard";
import { authManager } from "../../lib/auth/authManager";

/**
 * Two one-tap questions after someone creates an account, on one screen, in the
 * same look as the start pop-up. Both are optional, and it never shows twice
 * for the same account on this device.
 */
export function SignupQuestions() {
  const open = useStore((s) => s.signupQuestions);
  const userId = useStore((s) => s.session?.user.id ?? null);
  const serverUrl = useStore((s) => s.serverUrl);
  const show = SIGNUP_QUESTIONS_ON && open && userId !== null && readSignupAnswers(serverUrl, userId) === null;
  // Hidden for now, signed out, another account, or asked before: drop the request quietly.
  useEffect(() => {
    if (open && !show) useStore.getState().setSignupQuestions(false);
  }, [open, show]);

  return createPortal(
    <AnimatePresence>
      {show && <Questions key={userId} userId={userId as string} serverUrl={serverUrl} />}
    </AnimatePresence>,
    document.body,
  );
}

function Questions({ userId, serverUrl }: { userId: string; serverUrl: string }) {
  const [heard, setHeard] = useState<HeardFrom | null>(null);
  const [other, setOther] = useState("");
  const [forWhom, setForWhom] = useState<ForWhom | null>(null);

  const close = (skipped: boolean) => {
    const heardOther = heard === "other" ? other.trim() || null : null;
    const answers = skipped
      ? { heard: null, heardOther: null, forWhom: null, skipped }
      : { heard, heardOther, forWhom, skipped };
    saveSignupAnswers(serverUrl, userId, answers);
    // Best effort: an older server (404) or no connection just keeps it here.
    authManager.api.saveSignupAnswers(answers).catch(() => {});
    useStore.getState().setSignupQuestions(false);
  };

  return (
    <StepCard
      labelledBy="sq-heard"
      backdropClass="sq-backdrop"
      cardClass="sq-card"
      label="About you"
      paneKey="questions"
      dir={1}
      onClose={() => close(true)}
      closeLabel="Skip these questions"
      onEscape={() => close(true)}
      back={{ label: "Skip", arrow: false, run: () => close(true) }}
      next={{ label: "Continue", off: heard === null && forWhom === null, run: () => close(false) }}
      pane={
        <>
          <Choices id="sq-heard" label="How did you hear about Baalda?" options={HEARD_FROM} value={heard} onPick={setHeard}>
            {heard === "other" && (
              <input
                className="sq-other"
                autoFocus
                value={other}
                maxLength={HEARD_OTHER_MAX}
                placeholder="Where did you hear about it?"
                aria-label="Where did you hear about Baalda?"
                spellCheck={false}
                onChange={(e) => setOther(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    close(false);
                  }
                }}
              />
            )}
          </Choices>
          <Choices
            id="sq-for"
            label="Who is it for?"
            options={FOR_WHOM}
            value={forWhom}
            onPick={setForWhom}
            icons={WHO_ICONS}
          />
        </>
      }
    />
  );
}

/** One question. Tapping the picked answer again clears it. `children`
 *  shows under the answers (the "Other" box). */
function Choices<T extends string>({
  id,
  label,
  options,
  value,
  onPick,
  icons,
  children,
}: {
  id: string;
  label: string;
  options: readonly { id: T; label: string }[];
  value: T | null;
  onPick: (id: T | null) => void;
  icons?: Record<T, ReactNode>;
  children?: ReactNode;
}) {
  return (
    <div className="sq-group" role="group" aria-labelledby={id}>
      <h2 id={id}>{label}</h2>
      <div className="sq-chips">
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            className={`sq-chip${value === o.id ? " is-on" : ""}`}
            aria-pressed={value === o.id}
            onClick={() => onPick(value === o.id ? null : o.id)}
          >
            {icons?.[o.id]}
            {o.label}
          </button>
        ))}
      </div>
      {children}
    </div>
  );
}

const svg = {
  width: 18,
  height: 18,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};
const WHO_ICONS: Record<ForWhom, ReactNode> = {
  me: (
    <svg {...svg}>
      <circle cx="12" cy="8" r="3.8" />
      <path d="M4.8 20c.6-3.8 3.5-5.8 7.2-5.8s6.6 2 7.2 5.8" />
    </svg>
  ),
  team: (
    <svg {...svg}>
      <circle cx="9" cy="8.5" r="3.4" />
      <path d="M2.6 19.500c.5-3.5 3.1-5.3 6.4-5.300s5.9 1.8 6.4 5.300M15.6 5.400a3.3 3.3 0 0 1 0 6.200M17.8 14.500c2 .6 3.3 2.3 3.7 5" />
    </svg>
  ),
  clients: (
    <svg {...svg}>
      <rect x="3" y="7.5" width="18" height="12" rx="2.5" />
      <path d="M8.5 7.500V6a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v1.500M3 12.500h18M12 11.500v2" />
    </svg>
  ),
};