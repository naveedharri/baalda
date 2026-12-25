import { useEffect, useState } from "react";
import { useStore } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";

/**
 * "Join this vault?" for an invitation link opened by someone who is signed
 * in. Nothing is joined before the click. A failure is said here: toasts only
 * show while a vault is open.
 */
export function InviteConfirmHost() {
  const invite = useStore((s) => s.inviteConfirm);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [invite?.id]);
  if (!invite) return null;
  const answer = (join: boolean) => useStore.getState().answerInviteConfirm(join);
  return (
    <ConfirmDialog
      key={invite.id}
      title={`Join ${invite.organizationName}?`}
      confirmLabel="Join"
      cancelLabel="Not now"
      tone="accent"
      onConfirm={() =>
        answer(true).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      }
      onCancel={() => void answer(false)}
    >
      <p>
        <b>{invite.inviterName ?? "Someone"}</b> invited {invite.email}. The notes in this vault will be saved on this
        computer, and the people in it will see your name.
      </p>
      <p>Join only if you know who invited you.</p>
      {error && <p className="ad-error" role="alert">{error}</p>}
    </ConfirmDialog>
  );
}
