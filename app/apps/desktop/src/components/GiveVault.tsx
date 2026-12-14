import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { Avatar } from "./Avatar";
import { CheckIcon } from "./CheckIcon";
import { authManager } from "../lib/auth/authManager";
import type { MemberOverview, OpenVaultTransfer } from "../lib/api";
import { serverFeatures } from "../lib/serverFeatures";
import { toast } from "../lib/toast";
import { VAULT_TRANSFER_FEATURE } from "../lib/vaultTransfers";
import { onVaultTransferHint } from "../lib/vaultTransferLive";
import { useStore } from "../store";

/** Past this many people the list gets a search box. */
const SEARCH_FROM = 6;

const nameOf = (m: Pick<MemberOverview, "name" | "email" | "userId">) => m.name || m.email || m.userId;

/** Whether this server can transfer a vault's ownership (#452). */
export function useTransferFeature(): boolean {
  const serverUrl = useStore((s) => s.serverUrl);
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    void serverFeatures(serverUrl, () => authManager.api.getHealth(serverUrl)).then((f) => {
      if (live) setOn(f.has(VAULT_TRANSFER_FEATURE));
    });
    return () => {
      live = false;
    };
  }, [serverUrl]);
  return on;
}

/** The people who could take the vault (not you, not agents) and the open offer. */
function useTransferState(orgId: string, on: boolean) {
  const myUserId = useStore((s) => s.session?.user.id ?? null);
  const [people, setPeople] = useState<MemberOverview[] | null>(null);
  const [transfer, setTransfer] = useState<OpenVaultTransfer | null>(null);
  // The people couldn't be loaded (offline, say): say so instead of "Loading…".
  const [loadFailed, setLoadFailed] = useState(false);
  const reload = useCallback(async () => {
    const [ov, t] = await Promise.all([
      authManager.api.getMembersOverview(orgId).catch(() => null),
      authManager.api.getVaultTransfer(orgId).catch(() => null),
    ]);
    if (ov) setPeople(ov.members.filter((m) => m.userId !== myUserId && !m.agent));
    setLoadFailed(!ov);
    setTransfer(t);
  }, [orgId, myUserId]);
  useEffect(() => {
    if (on) void reload();
  }, [on, reload]);
  // They accepted or declined on their computer.
  useEffect(() => onVaultTransferHint((hint) => {
    if (hint.orgId === orgId) void reload();
  }), [orgId, reload]);
  return { people, transfer, setTransfer, loadFailed, reload };
}

/** What transferring ownership means, said the same way everywhere (#452). */
export function GiveVaultCopy({ name, replacing }: { name: string; replacing?: string | null }) {
  return (
    <p className="confirm-note">
      {name} becomes the owner when they accept. You stay as an admin. If the vault is on Team, {name} needs Team too,
      and their plan pays for it from then on.
      {replacing ? ` Your offer to ${replacing} is cancelled.` : ""}
    </p>
  );
}

/**
 * Pick the new owner and send the offer. Used by Vault Settings → General
 * and Account Settings → Vaults → a vault's page.
 */
export function TransferOwnershipDialog({
  orgId,
  vaultName,
  onClose,
  onSent,
}: {
  orgId: string;
  vaultName: string;
  onClose: () => void;
  onSent?: (t: OpenVaultTransfer) => void;
}) {
  const { people, transfer, loadFailed, reload } = useTransferState(orgId, true);
  const [pick, setPick] = useState("");
  const [query, setQuery] = useState("");
  const picked = people?.find((m) => m.userId === pick) ?? null;
  const q = query.trim().toLowerCase();
  const shown = !people ? [] : q ? people.filter((m) => `${m.name ?? ""} ${m.email ?? ""}`.toLowerCase().includes(q)) : people;
  const send = async () => {
    if (!picked) return;
    try {
      const t = await authManager.api.offerVaultTransfer(orgId, picked.userId);
      onSent?.(t);
      onClose();
      toast(`Sent. ${nameOf(picked)} becomes the owner when they accept.`);
    } catch (e) {
      const msg = (e as { body?: { message?: unknown } } | null)?.body?.message;
      toast(typeof msg === "string" && msg ? msg : "The offer couldn't be sent. Try again in a moment.");
    }
  };
  const replacing = transfer && picked && transfer.toUserId !== picked.userId ? transfer.toName : null;
  return (
    <ConfirmDialog
      title={`Transfer ownership of ${vaultName}?`}
      confirmLabel="Send offer"
      tone="accent"
      confirmDisabled={!picked}
      onConfirm={send}
      onCancel={onClose}
    >
      {people === null && loadFailed ? (
        <p className="muted">
          Couldn't load the people in this vault. Check your internet connection, then{" "}
          <button type="button" className="link-btn" onClick={() => void reload()}>
            try again
          </button>
          .
        </p>
      ) : people === null ? (
        <p className="muted">Loading…</p>
      ) : people.length === 0 ? (
        <p>Invite someone first. Only people in this vault can become the owner.</p>
      ) : (
        <>
          {people.length > SEARCH_FROM && (
            <input
              className="transfer-search"
              type="search"
              placeholder="Search people"
              aria-label="Search people"
              value={query}
              autoFocus
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
          <div className="transfer-people" role="radiogroup" aria-label="New owner">
            {shown.length === 0 && <p className="muted transfer-none">No one matches "{query.trim()}".</p>}
            {shown.map((m) => {
              const on = m.userId === pick;
              return (
                <button
                  key={m.userId}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={`transfer-person${on ? " is-picked" : ""}`}
                  onClick={() => setPick(m.userId)}
                >
                  <Avatar label={nameOf(m)} image={m.image} userId={m.userId} />
                  <span className="transfer-person-names">
                    <span className="transfer-person-name">{nameOf(m)}</span>
                    {m.name && m.email && <span className="transfer-person-email">{m.email}</span>}
                  </span>
                  <span className="transfer-person-check" aria-hidden="true">{on && <CheckIcon size={12} />}</span>
                </button>
              );
            })}
          </div>
          {picked ? (
            <GiveVaultCopy name={nameOf(picked)} replacing={replacing} />
          ) : (
            <p className="confirm-note">Choose who becomes the owner. You stay as an admin.</p>
          )}
        </>
      )}
    </ConfirmDialog>
  );
}

/**
 * Vault Settings → General → Danger zone → Transfer ownership (#452). Owner
 * only. With nobody else in the vault it says to invite someone first; while
 * an offer waits it names who, with Cancel offer.
 */
export function GiveVaultCard({ orgId, vaultName }: { orgId: string; vaultName: string }) {
  const on = useTransferFeature();
  const { people, transfer, setTransfer } = useTransferState(orgId, on);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!on || people === null) return null;

  const cancelOffer = async () => {
    setBusy(true);
    try {
      await authManager.api.endVaultTransfer(orgId);
      setTransfer(null);
      toast("Offer cancelled.");
    } catch {
      toast("The offer couldn't be cancelled. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const hint = transfer
    ? `Waiting for ${transfer.toName} to accept.`
    : people.length
      ? "Make someone else the owner. You stay as an admin."
      : "Invite someone first. Only people in this vault can become the owner.";

  return (
    <div className="vault-local-only-card">
      <span className="vault-local-only-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="9" cy="8" r="4" />
          <path d="M2 21v-1a6 6 0 0 1 9-5.2" />
          <path d="M15 18h7M19 15l3 3-3 3" />
        </svg>
      </span>
      <div className="vault-local-only-copy">
        <strong>Transfer ownership</strong>
        <span className="field-hint">{hint}</span>
      </div>
      {transfer ? (
        <button className="vault-local-only-action" disabled={busy} onClick={() => void cancelOffer()}>
          Cancel offer
        </button>
      ) : (
        <button className="vault-local-only-action" disabled={!people.length} onClick={() => setPicking(true)}>
          Transfer
        </button>
      )}
      {picking && (
        <TransferOwnershipDialog orgId={orgId} vaultName={vaultName} onClose={() => setPicking(false)} onSent={setTransfer} />
      )}
    </div>
  );
}
