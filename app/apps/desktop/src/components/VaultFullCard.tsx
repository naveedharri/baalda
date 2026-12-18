import { useEffect, useRef, useState } from "react";
import { useStore } from "../store";
import { authManager } from "../lib/auth/authManager";
import { syncManager } from "../lib/sync/docSession";
import {
  heldNotesRetryKey,
  readVaultFullSnooze,
  vaultFullCopy,
  vaultFullSnoozed,
  vaultFullView,
  writeVaultFullSnooze,
  type VaultFullSnooze,
} from "../lib/vaultFull";

/** How often the note count is asked again while the card can show. */
const USAGE_REFRESH_MS = 5 * 60_000;

/**
 * A card at the bottom of the sidebar, above the identity bar, while this
 * synced Free vault is near or at its note limit, until the vault is under
 * the limit or on Team. "Not now" hides it for the server's reminder interval
 * (`reminderHours`), or until another note is held back for the limit,
 * whichever comes first (2026-12-18). The strip on a held-back note itself
 * never hides: it states a fact about that note. The owner gets Get unlimited notes; everyone else is told whom
 * to ask. The count comes from the server (the same usage the plan page reads),
 * asked when the vault changes, after each sync run, and every few minutes.
 */
export function VaultFullCard() {
  const orgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  const myUserId = useStore((s) => s.session?.user.id ?? null);
  const teamModel = useStore((s) => s.billingConfig?.model === "team");
  const syncEnabled = useStore((s) => s.syncEnabled);
  const runPhase = useStore((s) => s.syncProgress?.phase ?? null);
  const members = useStore((s) => s.members);
  const reminderHours = useStore((s) => s.billingConfig?.free?.reminderHours ?? null);
  // Notes held back for the limit right now: a new one ends a "Not now".
  const held = useStore((s) =>
    s.syncEnabled ? syncManager.registry.noteLimitRefusalCount() : 0,
  );
  const [snooze, setSnooze] = useState<VaultFullSnooze | null>(null);
  useEffect(() => setSnooze(orgId ? readVaultFullSnooze(orgId) : null), [orgId]);
  // Re-judge once the snooze runs out while the app stays open.
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 10 * 60_000);
    return () => clearInterval(t);
  }, []);
  const [usage, setUsage] = useState<{
    orgId: string;
    notes: number;
    limit: number | null;
    planLimit: number | null;
    plan: "Free" | "Plus";
  } | null>(null);
  // No limit on the last answer (Team, self-hosted): stop asking after every
  // sync run; the vault changing or a refused note asks again.
  const unlimited = usage?.orgId === orgId && usage.limit === null;
  // The usage answer the held-back notes were last sent again for.
  const retriedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!orgId || !teamModel || !syncEnabled) {
      setUsage(null);
      return;
    }
    let live = true;
    const ask = () =>
      authManager.api
        .getBillingUsage({ orgId })
        .then((u) => {
          if (!live) return;
          const row = u.vaults.find((v) => v.orgId === orgId);
          if (!row) { setUsage(null); return; }
          // Plus counts notes across every vault of the account.
          const accountNotes = (u.limits as { accountNotes?: number | null } | undefined)?.accountNotes ?? null;
          // Room again (an upgrade, notes deleted): the notes held back for the
          // limit go now, not when their hold (up to hours) runs out.
          // Once per answer: a server that still refuses is not asked again
          // until the count or the limit moves.
          const roomFor = (notes: number, limit: number | null) => {
            const key = heldNotesRetryKey(orgId, notes, limit, syncManager.registry.noteLimitRefusalCount(), retriedFor.current);
            if (key === null) return;
            retriedFor.current = key;
            syncManager.retryNoteLimitHolds();
          };
          if (accountNotes !== null) {
            setUsage({ orgId, notes: u.totals.notes, limit: accountNotes, planLimit: accountNotes, plan: "Plus" });
            roomFor(u.totals.notes, accountNotes);
            return;
          }
          // The vault's own limit (a vault from before the Free limit has more
          // room); an older server only sends the account's.
          const limit = row.noteLimit !== undefined ? row.noteLimit : (u.limits?.notesPerVault ?? null);
          setUsage({ orgId, notes: row.notes, limit, planLimit: u.limits?.notesPerVault ?? null, plan: "Free" });
          roomFor(row.notes, limit);
        })
        .catch(() => { /* unknown: keep what we had */ });
    void ask();
    const timer = unlimited ? null : setInterval(() => void ask(), USAGE_REFRESH_MS);
    return () => { live = false; if (timer !== null) clearInterval(timer); };
    // runPhase: a finished run may have added or refused notes (not asked
    // while unlimited); held: a note just refused for the limit.
  }, [orgId, teamModel, syncEnabled, unlimited, unlimited ? false : runPhase === "idle" || runPhase === "error", held]);

  if (!usage || usage.orgId !== orgId) return null;
  const view = vaultFullView(usage.notes, usage.limit, usage.planLimit);
  if (!view) return null;
  if (vaultFullSnoozed(snooze, Date.now(), held, reminderHours)) return null;
  const mine = members.filter((m) => m.organizationId === orgId);
  const canUpgrade = mine.find((m) => m.userId === myUserId)?.role === "owner";
  const owner = mine.find((m) => m.role === "owner");
  const copy = vaultFullCopy(view, canUpgrade, owner?.user?.name || owner?.user?.email || null, usage.plan);
  // The plan's own number, never this vault's larger allowance.
  const shown = usage.planLimit ?? view.limit;
  const reason = usage.plan === "Plus"
    ? `Plus includes ${shown.toLocaleString("en-US")} notes across your vaults. Team has no limit.`
    : `Free includes ${shown.toLocaleString("en-US")} notes per vault. Team has no limit.`;

  return (
    <div className={`vault-full-card${view.full ? " is-full" : ""}`} role="status">
      <div className="vault-full-card-head">
        <span className="vault-full-card-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <path d="M14 3v5h5" />
            <path d="M9 13h6M9 17h4" />
          </svg>
        </span>
        <span className="vault-full-card-titles">
          <span className="vault-full-card-title">{copy.title}</span>
          <span className="vault-full-card-subtitle">{copy.subtitle}</span>
        </span>
      </div>
      <p className="vault-full-card-body">{copy.body}</p>
      <div className="vault-full-card-actions">
      {canUpgrade && (
        <button
          type="button"
          className="vault-full-card-cta"
          onClick={() => useStore.getState().requestUpgradeDialog({ reason })}
        >
          <span>Get unlimited notes</span>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      )}
        <button
          type="button"
          className="vault-full-card-later"
          onClick={() => {
            if (!orgId) return;
            const s = { at: Date.now(), held };
            writeVaultFullSnooze(orgId, s);
            setSnooze(s);
          }}
        >
          Not now
        </button>
      </div>
      <div className="vault-full-card-meter">
        {/* Full: the title already says so, so only the bar stays. */}
        {!view.full && (
          <div className="vault-full-card-meter-row">
            <span>Notes</span>
            <span className="vault-full-card-meter-state">{copy.meter}</span>
          </div>
        )}
        <div
          className="vault-full-card-track"
          role="progressbar"
          aria-label="Notes used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={view.percent}
        >
          <span style={{ width: `${view.percent}%` }} />
        </div>
      </div>
    </div>
  );
}
