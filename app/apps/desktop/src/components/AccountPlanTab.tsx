import { useCallback, useEffect, useRef, useState } from "react";
import type { BillingConfig, BillingUsage, MyBillingAccount } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import {
  classifyBillingConfigResult,
  type BillingConfigState,
  billingErrorMessage,
  discountLine,
  formatBytes,
  formatMoney,
  invitedVaultAction,
  invitedVaultFallbackToast,
  type InvitedVault,
  isLegacyPlan,
  LAPSED_COPY,
  legacyPlanLine,
  peopleTableCopy,
  PLAN_LOAD_ERROR_COPY,
  planName,
  planStatusPill,
  planPriceLine,
  seatUsageLines,
  SELF_HOSTED_PLAN_COPY,
} from "../lib/billing";
import * as ipc from "../lib/ipc";
import { toast } from "../lib/toast";
import { readOrgVaults, useStore } from "../store";
import { AsyncButton } from "./AsyncButton";
import { AccountPeopleGrid } from "./AccountPeopleGrid";
import { ConfirmDialog } from "./ConfirmDialog";
import { ManageSeatsDialog } from "./ManageSeatsDialog";
import { PlanHeader } from "./PlanHeader";
import { SeatUsageBreakdown } from "./SeatUsageBreakdown";
import { UpgradeDialog } from "./UpgradeDialog";
import "./editor.css";

/** Compact absolute date, same shape as the vault Billing tab's. */
function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function plural(n: number, singular: string, pluralNoun: string): string {
  return `${n} ${n === 1 ? singular : pluralNoun}`;
}

type Loaded = {
  state: Exclude<BillingConfigState, "error">;
  config: BillingConfig;
  account: MyBillingAccount | null;
  usage: BillingUsage | null;
};

/** How long the tab waits before its one automatic retry of a failed fetch. */
const RETRY_DELAY_MS = 2000;

/** A request's value, or null when it failed — for the self-hosted page, which
 *  shows what answers and never an error. */
async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/**
 * Account Settings → Plan & Billing (Team model). One billing account per owner:
 * one plan card (name, pill, price line, actions; seat breakdown on Team), the
 * account's usage as tiles, and the people on the account as a table. Usage is per vault and lives in Vault Settings → Usage. Old
 * servers (`model !== "team"`) bill per vault, so this tab only points at each
 * vault's own Billing tab there.
 */
export function AccountPlanTab() {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [upgrading, setUpgrading] = useState(false);
  const [managingSeats, setManagingSeats] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** One attempt. Throws on anything that is not a definitive answer. */
  const fetchOnce = useCallback(async (refresh = false): Promise<Loaded> => {
    let config: BillingConfig;
    let state: BillingConfigState;
    try {
      config = await authManager.api.probeBillingConfig();
      state = classifyBillingConfigResult(config);
    } catch (e) {
      state = classifyBillingConfigResult(e);
      if (state !== "disabled") throw e;
      config = { enabled: false };
    }
    if (state === "error") throw new Error("unclassifiable billing config");
    if (state === "disabled") {
      // Billing off (self-hosted without a provider): the account routes may
      // 404 too. Show whatever answers; never an error for this case.
      const [account, usage] = await Promise.all([
        orNull(authManager.api.getBillingAccount({ refresh })),
        orNull(authManager.api.getBillingUsage()),
      ]);
      return { state, config, account, usage };
    }
    if (state === "vault") return { state, config, account: null, usage: null };
    const [account, usage] = await Promise.all([
      authManager.api.getBillingAccount({ refresh }),
      authManager.api.getBillingUsage(),
    ]);
    return { state, config, account, usage };
  }, []);

  /** A failed fetch is never a verdict: retry once after 2 s, then show the
   *  error with Try again. */
  const load = useCallback(async (opts: { refresh?: boolean } = {}) => {
    setError(null);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const loaded = await fetchOnce(opts.refresh === true);
        if (mounted.current) setData(loaded);
        return;
      } catch {
        if (attempt === 0) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
    if (mounted.current) setError(PLAN_LOAD_ERROR_COPY);
  }, [fetchOnce]);

  const organizations = useStore((s) => s.organizations);

  // The mount load asks the server to re-read the live subscription once;
  // reloads after an action read the stored account.
  useEffect(() => {
    void load({ refresh: true });
  }, [load]);

  if (error) {
    return (
      <>
        <div className="auth-error">{error}</div>
        <AsyncButton className="secondary" onClick={load}>
          Try again
        </AsyncButton>
      </>
    );
  }
  if (!data) return <PlanSkeleton />;

  const { config, account, usage } = data;
  if (data.state === "disabled") {
    return (
      <SelfHostedPlan account={account} usage={usage} fallbackVaults={organizations.length} />
    );
  }
  if (data.state === "vault" || !account) {
    return (
      <div className="muted perm-empty">
        Billing is per vault on this server; manage it in each vault's settings.
      </div>
    );
  }

  const ownsVaults = account.vaults.length > 0;
  const isTeam = account.plan === "team";
  // Plus: one price for the account, no seats; limits count across the account.
  const isPlus = account.plan === "plus";
  const isPaid = isTeam || isPlus;
  const statusPill = planStatusPill(account, formatDate);
  const discount = discountLine({ ...account, currency: config.team?.currency ?? "usd" });

  // The store's billing mirror and locks feed Vault Settings and the lapse
  // padlocks; a plan change here must reach them too, not only this tab.
  const refreshShared = () => {
    const st = useStore.getState();
    void st.refreshMyBilling();
    void st.refreshOrgBilling();
    void st.refreshLocks();
  };

  // A vault in the Invited popover opens that vault's Vault Settings → Members and
  // access (the two settings dialogs are exclusive, so this closes Account
  // Settings). Another vault is switched to first; one with no folder on this
  // device cannot be, so the Vaults tab is the way in.
  const openInvitedVault = async (v: InvitedVault) => {
    const st = useStore.getState();
    const action = invitedVaultAction({
      orgId: v.orgId,
      activeOrgId: st.session?.activeOrganizationId ?? null,
      openPath: st.vault?.path ?? null,
      boundPath: readOrgVaults()[v.orgId] ?? null,
    });
    if (action === "vaults-tab") {
      st.requestAccountSettings("vaults");
      toast(invitedVaultFallbackToast(v.name), "neutral");
      return;
    }
    if (action === "switch-then-members") {
      try {
        await st.setActiveOrganization(v.orgId);
      } catch {
        // The switch reports its own failure; stay where we are.
      }
      if (useStore.getState().session?.activeOrganizationId !== v.orgId) return;
    }
    useStore.getState().requestSettings("members");
  };

  const run = async (fn: () => Promise<unknown>, done: string): Promise<boolean> => {
    setActionError(null);
    try {
      await fn();
      toast(done);
      await load();
      refreshShared();
      return true;
    } catch (e) {
      const message = billingErrorMessage(e);
      setActionError(message);
      toast(message, "error");
      return false;
    }
  };

  const openPortal = async () => {
    setActionError(null);
    try {
      const { url } = await authManager.api.accountPortalUrl();
      await ipc.openExternal(url);
    } catch (e) {
      setActionError(billingErrorMessage(e));
    }
  };

  // ---- Header line under the plan name ----
  const seatsBought = account.seats.purchased;
  const legacy = isTeam && isLegacyPlan(account);
  const peopleCopy = peopleTableCopy({ ...account, legacyPlan: legacy });
  const summary = legacy
    ? legacyPlanLine(account, config.team?.currency ?? "usd", formatDate)
    : isTeam
    ? [
        planPriceLine(account.plan, account.interval, config.team),
        seatsBought != null ? plural(seatsBought, "seat", "seats") : null,
        account.currentPeriodEnd
          ? `${account.cancelAtPeriodEnd ? "cancels on" : "renews"} ${formatDate(account.currentPeriodEnd)}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : isPlus
    ? [
        planPriceLine("plus", account.interval, config.team, config.plus),
        account.currentPeriodEnd
          ? `${account.cancelAtPeriodEnd ? "cancels on" : "renews"} ${formatDate(account.currentPeriodEnd)}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "For you and one teammate · $0";

  // ---- Usage tiles: meters against the Free ceilings, plain counts on Team ----
  const syncedVaults = usage ? (usage.totals.vaults ?? usage.vaults.length) : 0;
  const vaultLimit = isTeam ? null : (usage?.limits.vaults ?? account.limits.vaults);
  const peopleLimit = isTeam ? null : (usage?.limits.people ?? account.limits.people);
  const freeBase = config.free?.syncedVaults ?? null;
  const [bytesValue, bytesUnit] = formatBytes(usage?.totals.storageBytes ?? 0).split(" ");
  // Plus counts notes and attachments across the whole account.
  const noteLimit = isPlus ? (usage?.limits.accountNotes ?? account.limits.accountNotes ?? null) : null;
  const storageLimit = isPlus
    ? (usage?.limits.accountStorageBytes ?? account.limits.accountStorageBytes ?? null)
    : null;
  const tiles: {
    key: string;
    caption: string;
    value: string;
    sub: string;
    meter: { used: number; limit: number } | null;
  }[] = usage
    ? [
        {
          key: "vaults",
          caption: "Synced vaults",
          value: String(syncedVaults),
          sub:
            vaultLimit != null
              ? freeBase != null && vaultLimit > freeBase
                ? `of ${vaultLimit} · includes vaults you had before`
                : `of ${vaultLimit}`
              : syncedVaults === 1 ? "vault" : "vaults",
          meter: vaultLimit != null ? { used: syncedVaults, limit: vaultLimit } : null,
        },
        {
          key: "people",
          caption: "People",
          value: String(usage.totals.people),
          sub:
            peopleLimit != null
              ? `of ${peopleLimit} on this account`
              : usage.totals.people === 1 ? "person" : "people",
          meter: peopleLimit != null ? { used: usage.totals.people, limit: peopleLimit } : null,
        },
        {
          key: "notes",
          caption: "Notes",
          value: String(usage.totals.notes),
          sub: noteLimit != null ? `of ${noteLimit.toLocaleString("en-US")} across your vaults` : "across your vaults",
          meter: noteLimit != null ? { used: usage.totals.notes, limit: noteLimit } : null,
        },
        {
          key: "attachments",
          caption: "Attachments",
          value: bytesValue ?? "0",
          sub: storageLimit != null ? `${bytesUnit ?? "B"} of ${formatBytes(storageLimit)}` : (bytesUnit ?? "B"),
          meter: storageLimit != null ? { used: usage.totals.storageBytes ?? 0, limit: storageLimit } : null,
        },
      ]
    : [];

  // ---- Team with seats bought: plan card + seats card side by side ----
  const twoCards = isTeam && !legacy && seatsBought != null;
  const iv = account.interval ?? "month";
  const perSeat = config.team?.prices.find((p) => p.interval === iv)?.perSeat ?? null;
  const currency = config.team?.currency ?? "usd";
  const total = perSeat != null && seatsBought != null ? formatMoney(perSeat * seatsBought, currency) : null;
  const totalSub = [
    perSeat != null && seatsBought != null
      ? `${plural(seatsBought, "seat", "seats")} × ${formatMoney(perSeat, currency)}`
      : null,
    account.currentPeriodEnd
      ? `${account.cancelAtPeriodEnd ? "cancels on" : "renews"} ${formatDate(account.currentPeriodEnd)}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const cancelOrResume =
    account.cancelAtPeriodEnd || account.lapsed ? (
      <AsyncButton
        className="secondary"
        onClick={() => run(() => authManager.api.accountResume(), "Plan resumed.")}
      >
        Resume plan
      </AsyncButton>
    ) : (
      <AsyncButton
        type="button"
        className="link-btn plan-cancel"
        onClick={() => {
          setActionError(null);
          setConfirmCancel(true);
        }}
      >
        Cancel plan
      </AsyncButton>
    );

  return (
    <>
      {twoCards ? (
        <div className="plan-cards">
          <div className="billing-card plan-card">
            <div className="billing-plan-head">
              <span className="billing-plan-name">Team</span>
              {statusPill && <span className={`billing-status ${statusPill.tone}`}>{statusPill.label}</span>}
            </div>
            {total ? (
              <>
                <div className="plan-total">
                  {total}
                  <span> / {iv}</span>
                </div>
                {totalSub && <div className="billing-section-note muted">{totalSub}</div>}
              </>
            ) : (
              <div className="billing-section-note">{summary}</div>
            )}
            {discount && <div className="plan-discount">{discount}</div>}
            {account.lapsed && <div className="auth-error">{LAPSED_COPY}</div>}
            <div className="plan-card-spacer" />
            {account.canManage ? (
              <div className="plan-card-actions">
                <AsyncButton className="secondary" onClick={openPortal}>
                  Manage billing
                </AsyncButton>
                {cancelOrResume}
              </div>
            ) : (
              <div className="billing-section-note">
                {ownsVaults
                  ? "Billing is handled by the vault owner."
                  : "You don't own any vaults; billing is handled by each vault's owner."}
              </div>
            )}
          </div>
          <div className="billing-card seats-card">
            <div className="seats-card-head">
              <span className="seats-card-title">Seats</span>
              {account.canManage && (
                <AsyncButton className="plan-ink-btn" onClick={() => setManagingSeats(true)}>
                  Add seats
                </AsyncButton>
              )}
            </div>
            <SeatUsageBreakdown
              layout="ring"
              seats={account.seats}
              canManage={account.canManage}
              showManage={false}
              onManage={() => setManagingSeats(true)}
              invitedByVault={account.invitedByVault}
              onOpenInvitedVault={(v) => void openInvitedVault(v)}
            />
          </div>
        </div>
      ) : (
      <div className={`billing-card${isPaid ? " plan-pro" : ""}`}>
        <div className="plan-page-head">
          <div className="plan-page-summary">
            <PlanHeader name={planName(account.plan)} pill={statusPill} />
            <div className="billing-section-note">{summary}</div>
            {discount && <div className="billing-section-note muted">{discount}</div>}
            {account.complimentaryUntil && (
              <div className="billing-section-note">
                Complimentary Team until {formatDate(account.complimentaryUntil)}
              </div>
            )}
          </div>
          {account.canManage && (
            <div className="plan-page-actions">
              {!isPaid ? (
                <button className="primary" onClick={() => setUpgrading(true)}>
                  {config.plus ? "Upgrade" : "Upgrade to Team"}
                </button>
              ) : (
                <>
                  <AsyncButton className="secondary" onClick={openPortal}>
                    Manage billing
                  </AsyncButton>
                  {account.cancelAtPeriodEnd || account.lapsed ? (
                    <AsyncButton
                      className="secondary"
                      onClick={() => run(() => authManager.api.accountResume(), "Plan resumed.")}
                    >
                      Resume plan
                    </AsyncButton>
                  ) : (
                    <AsyncButton
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setActionError(null);
                        setConfirmCancel(true);
                      }}
                    >
                      Cancel plan
                    </AsyncButton>
                  )}
                  {isPlus ? (
                    <button className="primary" onClick={() => setUpgrading(true)}>
                      Switch to Team
                    </button>
                  ) : (
                    !legacy && (
                      <AsyncButton className="primary" onClick={() => setManagingSeats(true)}>
                        Add or change seats
                      </AsyncButton>
                    )
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {isTeam &&
          (account.seats.purchased != null ? (
            <SeatUsageBreakdown
              seats={account.seats}
              canManage={account.canManage}
              showManage={false}
              onManage={() => setManagingSeats(true)}
              invitedByVault={account.invitedByVault}
              onOpenInvitedVault={(v) => void openInvitedVault(v)}
            />
          ) : (
            seatUsageLines(account.seats, formatDate).map((line) => (
              <div key={line} className="billing-section-note">
                {line}
              </div>
            ))
          ))}
        {account.lapsed && <div className="auth-error">{LAPSED_COPY}</div>}
        {!account.canManage && (
          <div className="billing-section-note">
            {ownsVaults
              ? "Billing is handled by the vault owner."
              : "You don't own any vaults; billing is handled by each vault's owner."}
          </div>
        )}
      </div>
      )}
      {actionError && !confirmCancel && <div className="auth-error">{actionError}</div>}

      {/* ---- Usage on this account ---- */}
      {ownsVaults && tiles.length > 0 && (
        <>
          <div className="subhead">Usage on this account</div>
          <div className="vault-usage-tiles">
            {tiles.map((t) => {
              const full = !!t.meter && t.meter.limit > 0 && t.meter.used >= t.meter.limit;
              const pct =
                t.meter && t.meter.limit > 0
                  ? Math.min(100, Math.round((t.meter.used / t.meter.limit) * 100))
                  : 0;
              return (
                <div key={t.key} className="vault-usage-tile">
                  <span className="vault-usage-caption">{t.caption}</span>
                  <span className="vault-usage-value">{t.value}</span>
                  <span className="vault-usage-sub" title={t.sub}>
                    {t.sub}
                  </span>
                  {t.meter && (
                    <div
                      className={`vault-usage-meter${full ? " is-full" : ""}`}
                      role="meter"
                      aria-label={t.caption}
                      aria-valuemin={0}
                      aria-valuemax={t.meter.limit}
                      aria-valuenow={t.meter.used}
                    >
                      <span style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* ---- People on this account (owners only) ---- */}
      {account.canManage && account.people.length > 0 && (
        <>
          <div className="subhead">People on this account</div>
          {peopleCopy.note && <div className="billing-section-note muted">{peopleCopy.note}</div>}
          <AccountPeopleGrid people={account.people} seatTag={!!peopleCopy.seatColumn} />
        </>
      )}

      {upgrading && (
        <UpgradeDialog
          onClose={() => {
            setUpgrading(false);
            void load();
          }}
        />
      )}
      {managingSeats && (
        <ManageSeatsDialog
          account={account}
          config={config}
          formatDate={formatDate}
          onClose={() => setManagingSeats(false)}
          onChanged={() => {
            void load();
            refreshShared();
          }}
          onResume={() => run(() => authManager.api.accountResume(), "Plan resumed.")}
          onKeepSeats={() =>
            run(
              () => authManager.api.setSeats(account.seats.purchased ?? 0),
              "Seat change cancelled.",
            )
          }
        />
      )}
      {confirmCancel && (
        <ConfirmDialog
          title={isPlus ? "Cancel the Plus plan?" : "Cancel the Team plan?"}
          confirmLabel="Cancel plan"
          cancelLabel="Keep it"
          onCancel={() => setConfirmCancel(false)}
          onConfirm={async () => {
            const ok = await run(
              () => authManager.api.accountCancel(),
              "Plan will cancel at the end of the period.",
            );
            if (ok) setConfirmCancel(false);
          }}
        >
          <p>
            {isPlus
              ? `Plus stays on until ${account.currentPeriodEnd ? formatDate(account.currentPeriodEnd) : "the end of the current period"}. After that, if your account has more people, agents or synced vaults than Free includes, sync becomes read-only for your vaults until you resume.`
              : account.currentPeriodEnd
              ? `Team stays on until ${formatDate(account.currentPeriodEnd)}. After that, sync becomes read-only for vaults with more than ${config.free?.people ?? 2} people until you resume.`
              : `Team stays on until the end of the current period. After that, sync becomes read-only for vaults with more than ${config.free?.people ?? 2} people until you resume.`}
          </p>
          {actionError && <div className="auth-error">{actionError}</div>}
        </ConfirmDialog>
      )}
    </>
  );
}

/**
 * Plan & Billing on a server with billing off (self-hosted without a provider):
 * no plan to buy, so no Upgrade. Usage and people come from the account routes
 * when they answer; otherwise the vault count falls back to the account's
 * vault list and sections without data are left out.
 */
function SelfHostedPlan({
  account,
  usage,
  fallbackVaults,
}: {
  account: MyBillingAccount | null;
  usage: BillingUsage | null;
  fallbackVaults: number;
}) {
  const vaults = usage ? (usage.totals.vaults ?? usage.vaults.length) : fallbackVaults;
  const tiles: { key: string; caption: string; value: string; sub: string }[] = [
    { key: "vaults", caption: "Synced vaults", value: String(vaults), sub: vaults === 1 ? "vault" : "vaults" },
  ];
  if (usage) {
    const [bytesValue, bytesUnit] = formatBytes(usage.totals.storageBytes ?? 0).split(" ");
    tiles.push(
      {
        key: "people",
        caption: "People",
        value: String(usage.totals.people),
        sub: usage.totals.people === 1 ? "person" : "people",
      },
      { key: "notes", caption: "Notes", value: String(usage.totals.notes), sub: "across your vaults" },
      { key: "attachments", caption: "Attachments", value: bytesValue ?? "0", sub: bytesUnit ?? "B" },
    );
  }
  const people = account?.canManage ? account.people : [];
  return (
    <>
      <div className="billing-card">
        <div className="plan-page-head">
          <div className="plan-page-summary">
            <div className="billing-plan-head">
              <span className="billing-plan-name">Self-hosted</span>
              <span className="billing-status none">No limits</span>
            </div>
            <div className="billing-section-note">{SELF_HOSTED_PLAN_COPY}</div>
          </div>
        </div>
      </div>

      {(usage || vaults > 0) && (
        <>
          <div className="subhead">Usage on this account</div>
          <div className="vault-usage-tiles">
            {tiles.map((t) => (
              <div key={t.key} className="vault-usage-tile">
                <span className="vault-usage-caption">{t.caption}</span>
                <span className="vault-usage-value">{t.value}</span>
                <span className="vault-usage-sub" title={t.sub}>
                  {t.sub}
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      {account && people.length > 0 && (
        <>
          <div className="subhead">People on this account</div>
          <AccountPeopleGrid people={people} />
        </>
      )}
    </>
  );
}

/** Plan & Billing while the account loads: the two cards' shapes, shimmering. */
function PlanSkeleton() {
  return (
    <div className="plan-cards plan-skeleton" aria-busy="true" aria-label="Loading your plan">
      <div className="billing-card plan-card">
        <span className="skel-line" style={{ width: 90, height: 11 }} />
        <span className="skel-line" style={{ width: 140, height: 28, marginTop: 14 }} />
        <span className="skel-line" style={{ width: "70%", height: 12, marginTop: 14 }} />
        <span className="skel-line" style={{ width: "55%", height: 12, marginTop: 8 }} />
        <span className="skel-line" style={{ width: 130, height: 34, marginTop: 24, borderRadius: 10 }} />
      </div>
      <div className="billing-card plan-card plan-skeleton-seats">
        <span className="plan-skeleton-ring" />
        <span className="plan-skeleton-legend">
          <span className="skel-line" style={{ width: 120, height: 12 }} />
          <span className="skel-line" style={{ width: 90, height: 12 }} />
          <span className="skel-line" style={{ width: 100, height: 12 }} />
        </span>
      </div>
    </div>
  );
}
