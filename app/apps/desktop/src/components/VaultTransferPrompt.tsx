import { useEffect, useState, useSyncExternalStore } from "react";
import { Banner } from "./Banner";
import { ConfirmDialog } from "./ConfirmDialog";
import { useNoticeSlot } from "./useNoticeSlot";
import { toast } from "../lib/toast";
import type { VaultTransferOffer } from "../lib/api";
import {
  acceptRefusalMessage,
  acceptVaultTransfer,
  currentVaultTransfer,
  declineVaultTransfer,
  notNowVaultTransfer,
  startVaultTransferWatch,
  subscribeVaultTransfers,
} from "../lib/vaultTransfers";

/**
 * Someone wants to give this person a vault (#452). A choice is waiting, so it
 * doesn't fade; "Not now" hides it until the window next gets focus. Accept
 * asks once more, since only the other person can give it back. Mounted once
 * in the notice column; it also runs the watch.
 */
export function VaultTransferPrompt() {
  useEffect(() => startVaultTransferWatch(), []);
  const o = useSyncExternalStore(subscribeVaultTransfers, currentVaultTransfer, currentVaultTransfer);
  const [confirming, setConfirming] = useState<VaultTransferOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const visible = useNoticeSlot("vault-transfer", o != null);
  const accept = async (offer: VaultTransferOffer) => {
    try {
      await acceptVaultTransfer(offer.orgId);
      toast(`You now own ${offer.orgName}.`, "success");
    } catch (e) {
      toast(acceptRefusalMessage(e), "error");
    } finally {
      setConfirming(null);
    }
  };
  const decline = async () => {
    if (!o) return;
    setBusy(true);
    try {
      await declineVaultTransfer(o.orgId);
    } catch {
      toast("That didn't go through. Try again in a moment.", "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Banner show={visible}>
        <span>
          {o?.fromName ?? "The owner"} wants to give you the vault <b>{o?.orgName ?? ""}</b>.
        </span>
        <div className="banner-actions">
          <button className="ghost-pill" disabled={busy} onClick={() => o && notNowVaultTransfer(o.orgId)}>
            Not now
          </button>
          <button className="ghost-pill" disabled={busy} onClick={() => void decline()}>
            Decline
          </button>
          <button className="primary" disabled={busy} onClick={() => o && setConfirming(o)}>
            Accept
          </button>
        </div>
      </Banner>
      {confirming && (
        <ConfirmDialog
          title={`Become the owner of ${confirming.orgName}?`}
          confirmLabel="Accept"
          tone="accent"
          onCancel={() => setConfirming(null)}
          onConfirm={() => accept(confirming)}
        >
          <p>
            You will manage the vault and its people. {confirming.fromName} stays in it and can still edit everything.
          </p>
          <p className="confirm-note">
            If the vault is on Team, you need Team too, and your plan pays for it from now on. Only you can give it back later.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
