import { useEffect, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { authManager } from "../lib/auth/authManager";
import type { AccountDeletionPreview } from "../lib/api";
import { serverFeatures } from "../lib/serverFeatures";
import { forgetRememberedPassword } from "../lib/rememberedPassword";
import { toast } from "../lib/toast";
import { useStore } from "../store";

/** The server feature (`GET /health`) that turns this on. */
export const DELETE_ACCOUNT_FEATURE = "delete-account";

/** "A, B and C" */
function names(list: ReadonlyArray<{ name: string }>): string {
  const n = list.map((v) => v.name);
  return n.length <= 1 ? (n[0] ?? "") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
}

/** Words for a refused delete, in the app's plain language. */
export function deleteRefusalMessage(e: unknown): string {
  const body = (e as { body?: { message?: unknown; code?: unknown } } | null)?.body;
  if (typeof body?.message === "string" && body.message) return body.message;
  if (body?.code === "TOO_MANY_ATTEMPTS") return "Too many wrong passwords. Wait a few minutes and try again.";
  return "Your account couldn't be deleted. Nothing was changed. Try again in a moment.";
}

/**
 * Account Settings → Profile → Delete account (#453). The dialog says what
 * goes before anything is asked: vaults only you use are deleted, the others
 * you leave, and a vault other people use must be given away or deleted
 * first. Typing your email (and your password, when the account has one)
 * confirms it. Afterwards this computer signs out; the notes on it stay.
 */
export function DeleteAccount() {
  const serverUrl = useStore((s) => s.serverUrl);
  const [on, setOn] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    void serverFeatures(serverUrl, () => authManager.api.getHealth(serverUrl)).then((f) => {
      if (live) setOn(f.has(DELETE_ACCOUNT_FEATURE));
    });
    return () => {
      live = false;
    };
  }, [serverUrl]);
  if (!on) return null;
  return (
    <div className="profile-row">
      <div className="profile-row-label">
        <span className="profile-row-title">Delete account</span>
        <span className="profile-row-hint">Remove your account from Baalda. The notes on this computer stay.</span>
      </div>
      <div className="profile-row-control">
        <button type="button" className="ghost-pill delete-account-btn" onClick={() => setOpen(true)}>
          Delete account…
        </button>
      </div>
      {open && <DeleteAccountDialog onClose={() => setOpen(false)} />}
    </div>
  );
}

function DeleteAccountDialog({ onClose }: { onClose: () => void }) {
  const serverUrl = useStore((s) => s.serverUrl);
  const [preview, setPreview] = useState<AccountDeletionPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    authManager.api
      .getAccountDeletionPreview()
      .then((p) => live && setPreview(p))
      .catch(() => live && setLoadError("Couldn't check your account. Check your connection and try again."));
    return () => {
      live = false;
    };
  }, []);

  const blocked = (preview?.ownedShared.length ?? 0) > 0;
  const ready =
    !!preview && !blocked && email.trim().toLowerCase() === preview.email.toLowerCase() && (!preview.hasPassword || password.length > 0);

  const run = async () => {
    if (!preview) return;
    setError(null);
    try {
      await authManager.api.deleteAccount(email.trim(), preview.hasPassword ? password : undefined);
    } catch (e) {
      // No answer from the server (the connection dropped): it may have
      // finished anyway. If our session is gone, it did.
      const answered = typeof (e as { body?: { message?: unknown } } | null)?.body?.message === "string";
      const verdict = answered ? "valid" : await authManager.revalidateSession().catch(() => "unreachable");
      if (verdict !== "gone") {
        setError(deleteRefusalMessage(e));
        return;
      }
    }
    await forgetRememberedPassword(serverUrl, preview.email).catch(() => undefined);
    onClose();
    toast("Your account was deleted. Your notes stay on this computer.", "success", { ttl: 10_000 });
    // A vault that was deleted with the account and is open stays open, as a
    // local vault. Then the session (gone on the server) is forgotten here and
    // the app lands where an ended session lands; every file stays.
    await useStore.getState().keepOpenVaultAfterAccountDeleted(preview.ownedAlone.map((v) => v.orgId)).catch(() => undefined);
    await authManager.revalidateSession().catch(() => undefined);
    useStore.getState().handleSessionExpired();
  };

  return (
    <ConfirmDialog
      title={blocked ? "First give away your shared vaults" : "Delete your account?"}
      confirmLabel="Delete account"
      cancelLabel={blocked ? "Close" : "Cancel"}
      confirmDisabled={!ready}
      onCancel={onClose}
      onConfirm={run}
    >
      {!preview && !loadError && <p className="muted">Checking your account…</p>}
      {loadError && <div className="auth-error">{loadError}</div>}
      {preview && blocked && (
        <>
          <p>
            You own {preview.ownedShared.length === 1 ? "a vault" : "vaults"} other people use: <b>{names(preview.ownedShared)}</b>.
          </p>
          <p className="confirm-note">
            Give each one to someone else (People and access, then the ⋯ next to their name), or delete it. Then come back here.
          </p>
        </>
      )}
      {preview && !blocked && (
        <>
          <ul className="delete-account-list">
            <li>Your account goes, and every computer it is signed in on is signed out.</li>
            {preview.ownedAlone.length > 0 && (
              <li>
                {preview.ownedAlone.length === 1 ? "The vault" : "The vaults"} only you use{" "}
                {preview.ownedAlone.length === 1 ? "is" : "are"} deleted from Baalda: <b>{names(preview.ownedAlone)}</b>. Their
                notes stay on this computer.
              </li>
            )}
            {preview.memberOf.length > 0 && (
              <li>
                You leave <b>{names(preview.memberOf)}</b>. What you wrote there stays with the team.
              </li>
            )}
            {preview.plan && <li>Your paid plan stops. You won't be charged again.</li>}
          </ul>
          <p className="confirm-note">This can't be undone.</p>
          <label className="delete-account-field">
            <span>Type your email, {preview.email}</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" spellCheck={false} />
          </label>
          {preview.hasPassword && (
            <label className="delete-account-field">
              <span>Your password</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </label>
          )}
          {error && <div className="auth-error">{error}</div>}
        </>
      )}
    </ConfirmDialog>
  );
}
