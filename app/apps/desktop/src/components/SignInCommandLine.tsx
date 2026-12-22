// "Sign in a command line" (Account Settings → Profile, under Your computers):
// allow `baalda login` with the code it shows, from this already signed-in app,
// instead of signing in again in a browser. Same steps and the same warning as
// the server's /device page. Hidden when the server can't do it.
import { useEffect, useState } from "react";
import { authManager } from "../lib/auth/authManager";
import { serverFeatures } from "../lib/serverFeatures";
import { useStore } from "../store";
import { AsyncButton } from "./AsyncButton";

export const CLI_SIGN_IN_FEATURE = "cli-sign-in";

/** "abcd efgh" / "ABCD-EFGH" → "ABCDEFGH"; anything else → null (server `cleanUserCode`). */
export function cleanCliCode(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-Z0-9]{8}$/.test(s) ? s : null;
}

/** Tells "Your computers" to read its list again. */
export const COMPUTERS_CHANGED_EVENT = "baalda:computers-changed";

type Step = { at: "type" } | { at: "ask"; code: string } | { at: "done"; allowed: boolean };

export function SignInCommandLine() {
  const serverUrl = useStore((s) => s.serverUrl);
  const [on, setOn] = useState(false);
  const [step, setStep] = useState<Step>({ at: "type" });
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void serverFeatures(serverUrl, () => authManager.api.getHealth(serverUrl)).then((f) => {
      if (live) setOn(f.has(CLI_SIGN_IN_FEATURE));
    });
    return () => {
      live = false;
    };
  }, [serverUrl]);
  if (!on) return null;

  const shown = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
  async function claim() {
    setError(null);
    const code = cleanCliCode(draft);
    if (!code) {
      setError("That code doesn't look right. It has 8 letters and numbers.");
      return;
    }
    try {
      const status = await authManager.api.claimCliCode(code);
      if (status === "pending") setStep({ at: "ask", code });
      else if (status === null) setError("That code is not right, or it has run out. Run baalda login again for a new one.");
      else setError("This code was already used. Run baalda login again for a new one.");
    } catch {
      setError("Could not check the code. Try again.");
    }
  }
  async function answer(code: string, allow: boolean) {
    setError(null);
    try {
      await authManager.api.answerCliCode(code, allow);
      setStep({ at: "done", allowed: allow });
      setDraft("");
      if (allow) window.dispatchEvent(new Event(COMPUTERS_CHANGED_EVENT));
    } catch {
      setError("That did not work. The code may have run out: run baalda login again.");
    }
  }

  return (
    <div className="profile-row profile-row-top">
      <div className="profile-row-label">
        <span className="profile-row-title">Sign in a command line</span>
        <span className="profile-row-hint">Type the code that baalda login shows.</span>
      </div>
      <div className="profile-row-control cli-sign-in">
        {step.at === "type" && (
          <div className="cli-sign-in-row">
            <input
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void claim();
              }}
              placeholder="ABCD-EFGH"
              aria-label="Code"
              maxLength={12}
              spellCheck={false}
              autoCapitalize="characters"
              autoComplete="off"
            />
            {/* Nothing to press until a code is being typed. */}
            {draft.trim() && (
              <AsyncButton className="primary sm" onClick={claim}>
                Authorize
              </AsyncButton>
            )}
          </div>
        )}
        {step.at === "ask" && (
          <>
            <span className="cli-sign-in-code">{shown(step.code)}</span>
            <span className="profile-row-hint">It must be the same code your command line shows.</span>
            <span className="update-status error">
              Only allow this if you just ran baalda login yourself. If someone sent you this code, choose Don't
              allow: whoever runs that command line could open every vault you can.
            </span>
            <div className="cli-sign-in-row">
              <AsyncButton className="primary sm" onClick={() => answer(step.code, true)}>
                Allow
              </AsyncButton>
              <AsyncButton className="ghost-pill" onClick={() => answer(step.code, false)}>
                Don't allow
              </AsyncButton>
            </div>
          </>
        )}
        {step.at === "done" && (
          <div className="cli-sign-in-row">
            <span className="update-status">
              {step.allowed
                ? "Signed in. Go back to your command line. You can sign it out any time under Your computers."
                : "Not allowed. Nothing was signed in."}
            </span>
            <button type="button" className="ghost-pill" onClick={() => setStep({ at: "type" })}>
              Another code
            </button>
          </div>
        )}
        {error && <span className="update-status error">{error}</span>}
      </div>
    </div>
  );
}
