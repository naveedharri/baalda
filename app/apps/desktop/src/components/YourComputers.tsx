// "Your computers" (Account Settings → Profile): every computer or app signed
// in to this account, newest use first after this one, with Sign out for the
// others (lib/signIns.ts). Hidden when the server has no such list.
import { useCallback, useEffect, useState } from "react";
import { authManager } from "../lib/auth/authManager";
import type { SignInRow } from "../lib/api";
import { deviceKind, deviceMeta, deviceName, sortComputers, type DeviceKind } from "../lib/computers";
import { signOutSignIn } from "../lib/signIns";
import { useStore } from "../store";
import { AsyncButton } from "./AsyncButton";
import { COMPUTERS_CHANGED_EVENT } from "./SignInCommandLine";

function DeviceIcon({ kind }: { kind: DeviceKind }) {
  const common = { width: 18, height: 18, viewBox: "0 0 24 24", "aria-hidden": true } as const;
  if (kind === "mac") {
    return (
      <svg {...common} fill="currentColor">
        <path d="M16.37 12.6c-.02-2.2 1.8-3.26 1.88-3.31-1.03-1.5-2.62-1.7-3.18-1.72-1.35-.14-2.64.8-3.33.8-.69 0-1.74-.78-2.87-.76-1.47.02-2.83.86-3.59 2.18-1.53 2.66-.39 6.6 1.1 8.75.73 1.05 1.6 2.24 2.73 2.2 1.1-.05 1.51-.71 2.84-.71 1.32 0 1.7.71 2.86.69 1.18-.02 1.93-1.07 2.65-2.13.84-1.22 1.18-2.4 1.2-2.47-.03-.01-2.3-.88-2.32-3.52zM14.2 6.13c.6-.73 1.01-1.75.9-2.76-.87.04-1.92.58-2.54 1.3-.56.64-1.05 1.67-.92 2.66.97.08 1.96-.49 2.56-1.2z" />
      </svg>
    );
  }
  if (kind === "windows") {
    return (
      <svg {...common} fill="currentColor">
        <path d="M3 5.5 10.2 4.5v7H3zM11.2 4.36 21 3v8.5h-9.8zM3 12.5h7.2v7L3 18.5zM11.2 12.5H21V21l-9.8-1.36z" />
      </svg>
    );
  }
  if (kind === "linux") {
    return (
      <svg {...common} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3c-2 0-3 1.7-3 4 0 1.3-.5 2.4-1.4 3.6C6.5 12 5.5 13.6 5.5 15.5c0 .7.1 1.3.4 1.9" />
        <path d="M12 3c2 0 3 1.7 3 4 0 1.3.5 2.4 1.4 3.6 1.1 1.4 2.1 3 2.1 4.9 0 .7-.1 1.3-.4 1.9" />
        <path d="M8 18.5c-1.3.3-2.5.9-2.5 1.6 0 .8 1.6.9 3 .9 1 0 1.6-.5 1.6-1.2 0-.8-1-1.5-2.1-1.3zM16 18.5c1.3.3 2.5.9 2.5 1.6 0 .8-1.6.9-3 .9-1 0-1.6-.5-1.6-1.2 0-.8 1-1.5 2.1-1.3z" />
        <path d="M10.6 7.2h.01M13.4 7.2h.01M11 9.3c.6.4 1.4.4 2 0" />
      </svg>
    );
  }
  if (kind === "mobile") {
    return (
      <svg {...common} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
        <rect x="7" y="3" width="10" height="18" rx="2.2" />
        <path d="M11 18h2" />
      </svg>
    );
  }
  return (
    <svg {...common} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4.5" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16.5V20" />
    </svg>
  );
}

export function YourComputers() {
  const userId = useStore((s) => s.session?.user.id);
  const [rows, setRows] = useState<SignInRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setRows(await authManager.api.listComputers().catch(() => null));
  }, []);
  useEffect(() => {
    if (userId) void load();
  }, [userId, load]);
  useEffect(() => {
    // A command line allowed from this app shows up once it first asks the
    // server, a moment after it collects its sign-in.
    const later = () => setTimeout(() => void load(), 4000);
    window.addEventListener(COMPUTERS_CHANGED_EVENT, later);
    return () => window.removeEventListener(COMPUTERS_CHANGED_EVENT, later);
  }, [load]);
  if (!rows || rows.length === 0) return null;
  const now = Date.now();
  return (
    <div className="profile-row profile-row-top">
      <div className="profile-row-label">
        <span className="profile-row-title">Your computers</span>
        <span className="profile-row-hint">Where your account is signed in. Sign out any you don't know.</span>
      </div>
      <div className="profile-row-control">
        <ul className="computers-list">
          {sortComputers(rows).map((r) => (
            <li key={r.id} className="computers-item">
              <span className={`computers-icon computers-icon-${deviceKind(r.platform)}`}>
                <DeviceIcon kind={deviceKind(r.platform)} />
              </span>
              <span className="computers-text">
                <span className="computers-name">
                  {deviceName(r)}
                  {r.thisComputer && <span className="computers-tag computers-tag-this">This computer</span>}
                  {r.needsAnswer && <span className="computers-tag computers-tag-new">New sign-in</span>}
                </span>
                <span className="computers-meta">{deviceMeta(r, now)}</span>
              </span>
              {!r.thisComputer && (
                <AsyncButton
                  className="ghost-pill computers-signout"
                  onClick={async () => {
                    setError(null);
                    try {
                      await signOutSignIn(r.id);
                    } catch (e) {
                      const code = (e as { body?: { code?: unknown } } | null)?.body?.code;
                      setError(
                        code === "sign_in_not_confirmed"
                          ? "This computer was signed in only recently, so it can't sign out the others yet. Do it from a computer that was signed in before, or reset your password: that signs out every computer."
                          : "Could not sign it out. Try again.",
                      );
                    }
                    await load();
                  }}
                >
                  Sign out
                </AsyncButton>
              )}
            </li>
          ))}
        </ul>
        {error && <span className="update-status error">{error}</span>}
      </div>
    </div>
  );
}
