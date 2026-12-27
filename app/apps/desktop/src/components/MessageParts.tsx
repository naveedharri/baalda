// SPDX-License-Identifier: Apache-2.0
// What a popup and a side card share: the picture or video, and the question.
import { useState } from "react";
import { answerMessage, messageBeingAnswered } from "../lib/messages/center";
import type { PreparedMessage } from "../lib/messages/select";
import { toast } from "../lib/toast";
import { AsyncButton } from "./AsyncButton";
import { playVideo } from "./onboarding/StartVideo";

/** The message's picture, or its video's cover with a play button. Null when it has neither. */
export function MessageMedia({ m }: { m: PreparedMessage }) {
  const { image, video } = m.spec;
  const [broken, setBroken] = useState(false);
  const picture = image && !broken ? <img src={image.url} alt={image.alt ?? ""} onError={() => setBroken(true)} /> : null;
  if (video) {
    const title = video.title ?? m.spec.title;
    return (
      <button
        type="button"
        className="message-media is-video"
        aria-label={`Play video: ${title}`}
        onClick={(e) => playVideo({ id: video.youtube, title }, e.currentTarget)}
      >
        {picture}
        <span className="message-play" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
            <path d="M8.5 5.2v13.6L19 12z" />
          </svg>
        </span>
      </button>
    );
  }
  return picture ? <div className="message-media">{picture}</div> : null;
}

const MOUTH: Record<string, string> = {
  good: "M8.5 14q3.5 3.5 7 0",
  okay: "M8.5 15h7",
  bad: "M8.5 16q3.5-3.5 7 0",
};

/** The question: its choices, then (once one is picked) a few words and Send. */
export function MessageAskForm({ m }: { m: PreparedMessage }) {
  const [choice, setChoice] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  const ask = m.spec.ask;
  if (!ask) return null;
  const faces = ask.choices.every((c) => c.face && MOUTH[c.face]);
  const send = async () => {
    if (!choice) return;
    setFailed(false);
    try {
      await answerMessage(m, choice, text);
      toast("Thank you. Your answer was sent.", "success");
    } catch (e) {
      console.warn("message answer failed:", e);
      setFailed(true);
    }
  };
  return (
    <div className="message-ask">
      <div className={`message-choices${faces ? "" : " is-list"}`} role="group" aria-label={m.spec.title}>
        {ask.choices.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={choice === c.id}
            onClick={() => {
              messageBeingAnswered(m);
              setChoice(c.id);
            }}
          >
            {faces && (
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d={`M9 10h.01M15 10h.01${MOUTH[c.face!]}`} />
              </svg>
            )}
            {c.label}
          </button>
        ))}
      </div>
      {choice && ask.text && (
        <textarea
          rows={2}
          maxLength={2000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Tell us more (optional)"
          placeholder="Tell us more (optional)"
        />
      )}
      {failed && (
        <p className="message-ask-error" role="alert">
          Your answer was not sent. Check your internet and try again.
        </p>
      )}
      {choice && (
        <div className="message-card-actions">
          <AsyncButton type="button" className="message-card-primary" onClick={send}>
            Send
          </AsyncButton>
        </div>
      )}
    </div>
  );
}
