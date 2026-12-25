import { useEffect, useRef, useState } from "react";
import { exitThen } from "../lib/exitMotion";
import { createPortal } from "react-dom";
import { authManager } from "../lib/auth/authManager";
import * as ipc from "../lib/ipc";
import { useStore } from "../store";
import { syncManager } from "../lib/sync/docSession";
import type { MyBillingAccount } from "../lib/api";
import {
  upgradeHeadline,
  freeControlsLine,
  freePlanIncludes,
  plusPerMonth,
  plusPlanIncludes,
  perSeatPerMonth,
  checkoutPlanLine,
  planPriceText,
  LEGACY_PRO_BENEFITS,
  legacyFreePlanExplanation,
  TEAM_BENEFITS,
  defaultSeats,
  formatMoney,
  yearlySavingsLabel,
  checkoutPollDelay,
  teamCheckoutPaid,
  billingErrorText,
} from "../lib/billing";
import { CheckIcon } from "./CheckIcon";
import { toast } from "../lib/toast";
import { celebrateOverWindow } from "../lib/celebrate/celebrate";
import { LazyAvatar } from "./Face";

/** Poll budget while waiting for the checkout to be paid (cadence: `checkoutPollDelay`). */
const POLL_BUDGET_MS = 10 * 60 * 1000;

/**
 * Format an amount (minor units) as a compact price, e.g. "$10", "$97".
 *
 * Takes the two fields it reads rather than a `BillingPlan` so the
 * Subscriptions list can price a row from the provider snapshot on it
 * (`amount`/`currency`), which is not a plan (#109).
 */
export function formatPrice(money: { amount: number; currency: string }): string {
  const major = money.amount / 100;
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: money.currency.toUpperCase(),
      maximumFractionDigits: Number.isInteger(major) ? 0 : 2,
    }).format(major);
  } catch {
    // Unknown currency code — fall back to a bare number.
    return `${major}`;
  }
}

export const perLabel = (interval: "month" | "year") =>
  interval === "month" ? "/mo" : "/yr";

/**
 * Upgrade-to-Team flow (ShareDialog modal pattern). Shows the plan card with a
 * monthly/yearly toggle built from `billingConfig.plans`, kicks off a hosted
 * checkout, then WAITS: the browser redirect is never treated as proof of
 * payment — only a `status: "active"` from polling unlocks Team. On a server
 * with `model: "team"` the checkout targets the caller's billing ACCOUNT with a
 * seat count; an older server keeps the per-vault checkout.
 *
 * `orgId` names the vault being upgraded, defaulting to the active one. The
 * Subscriptions list passes it explicitly: it can upgrade any vault the user
 * owns, including one they are not currently working in (#109).
 */
export function UpgradeDialog({
  onClose,
  orgId: orgIdProp,
  reason,
}: {
  onClose: () => void;
  orgId?: string;
  /** Why the dialog opened (a limit was hit): one muted line under the heading. */
  reason?: string;
}) {
  const billingConfig = useStore((s) => s.billingConfig);
  const activeOrgId = useStore((s) => s.session?.activeOrganizationId ?? null);
  const orgId = orgIdProp ?? activeOrgId;
  // The store's own view of this vault's plan. The checkout success page hands
  // back into the app with a deep link that refreshes both of these, so while
  // we are waiting they can turn "pro" before our next 3-second poll — and the
  // dialog should not keep a spinner up over a fact the rest of the app shows.
  const storeSaysPro = useStore((s) => {
    if (!orgId) return false;
    // Team model: the vault's billing account turned Team (the deep-link
    // hand-back refreshes this list).
    if (s.myBilling?.vaults.some((v) => v.orgId === orgId && (v.accountPlan === "team" || v.accountPlan === "plus"))) return true;
    if (s.myBilling?.vaults.some((v) => v.orgId === orgId && v.plan === "pro")) return true;
    return orgId === activeOrgId && s.orgBilling?.status === "active";
  });

  const teamMode = billingConfig?.model === "team" && !!billingConfig.team;
  const team = billingConfig?.team;
  const currency = team?.currency ?? "usd";
  // Team servers price per seat; old servers send whole-vault `plans`. Both
  // reduce to {interval, amount, currency} for the cards below.
  const plans: { interval: "month" | "year"; amount: number; currency: string; label?: string }[] =
    teamMode
      ? (team?.prices ?? []).map((p) => ({ interval: p.interval, amount: p.perSeat, currency }))
      : (billingConfig?.plans ?? []);
  const monthly = plans.find((p) => p.interval === "month");
  const yearly = plans.find((p) => p.interval === "year");
  const minSeats = team?.minSeats ?? 3;
  // Plus (one price for the whole account) shows only when the server offers it.
  const plus = teamMode ? (billingConfig?.plus ?? null) : null;

  const [account, setAccount] = useState<MyBillingAccount | null>(null);
  const used = account?.seats.used ?? 0;
  // No seat picker here: the checkout page lets the buyer change the count.
  // We send the default (plan minimum, or everyone already counted).
  const seats = defaultSeats(used, minSeats);
  const currentPlan = account?.plan ?? "free";
  const onPlus = currentPlan === "plus";
  // Plus → Team keeps the subscription and its interval; seats cover everyone
  // on the account and every invitation that holds one.
  const switchSeats = defaultSeats(used + (account?.seats.reserved ?? 0), minSeats);
  const switchInterval: "month" | "year" = account?.interval ?? "month";
  // Which plan the last checkout or move was for (the success words).
  const [bought, setBought] = useState<"plus" | "team">("team");
  useEffect(() => {
    if (!teamMode) return;
    let live = true;
    authManager.api
      .getBillingAccount()
      .then((a) => {
        if (!live) return;
        setAccount(a);
      })
      .catch(() => {
        /* checkout falls back to the plan minimum */
      });
    return () => {
      live = false;
    };
  }, [teamMode, minSeats]);

  const [interval, setInterval] = useState<"month" | "year">(yearly && !monthly ? "year" : "month");
  const [phase, setPhase] = useState<"plan" | "waiting" | "success" | "timeout" | "switch">("plan");
  const headline = upgradeHeadline(reason);
  const [busyPlan, setBusyPlan] = useState<"plus" | "team" | null>(null);
  const [busy, setBusy] = useState(false);
  const [switchedAlready, setSwitchedAlready] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The checkout URL the waiting screen's "Open checkout again" reopens.
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  // The provider's checkout id: the poll asks the server to reconcile it, so
  // unlocking never waits on a webhook.
  const checkoutIdRef = useRef<string | null>(null);

  const timerRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);

  const selected = interval === "month" ? monthly : yearly;

  // Yearly savings vs paying monthly for a year — computed, never hardcoded.
  const saveLabel = teamMode
    ? yearlySavingsLabel(billingConfig)
    : monthly && yearly && monthly.amount > 0 && yearly.amount < monthly.amount * 12
      ? `Save ${Math.round((1 - yearly.amount / (monthly.amount * 12)) * 100)}%`
      : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Paid: notes this computer held back for the note limit can go now, not
  // when their hold runs out.
  useEffect(() => {
    if (phase === "success") syncManager.retryNoteLimitHolds();
  }, [phase]);

  // A plan for the whole account leaves no screen to dismiss: the window
  // closes into Account Settings → Plan & Billing, which shows the new plan,
  // and a toast names it. Per-vault Pro (older servers) keeps its own screen.
  const landedRef = useRef(false);
  useEffect(() => {
    if (phase !== "success" || !teamMode || landedRef.current) return;
    landedRef.current = true;
    toast(bought === "plus" ? "Welcome to Plus! Your vaults have more room now." : "Welcome to Team! Your seats are ready.");
    onClose();
    useStore.getState().requestAccountSettings("plan");
    celebrateOverWindow();
  }, [phase, teamMode, bought, onClose]);

  // Stop any in-flight poll when the dialog unmounts.
  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  // Waiting (or timed out), and the store already knows this vault is Pro:
  // that is the success we were polling for — stop polling and show it.
  useEffect(() => {
    if (!storeSaysPro) return;
    if (phase !== "waiting" && phase !== "timeout") return;
    cancelledRef.current = true;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    setPhase("success");
  }, [storeSaysPro, phase]);

  /** One billing check: on `active`, flip to success + refresh the store. */
  const checkActive = async (): Promise<boolean> => {
    if (!teamMode && !orgId) return false;
    try {
      let paid: boolean;
      if (teamMode) {
        const checkoutId = checkoutIdRef.current;
        let acct: MyBillingAccount | null = null;
        if (checkoutId) {
          try {
            acct = await authManager.api.reconcileTeamCheckout(checkoutId);
          } catch {
            // An older server without the route, or a provider hiccup: read
            // the stored account instead (a webhook may still land).
            acct = null;
          }
        }
        acct ??= await authManager.api.getBillingAccount();
        paid = teamCheckoutPaid(acct);
      } else {
        paid = (await authManager.api.getOrgBilling(orgId!)).status === "active";
      }
      if (paid) {
        setPhase("success");
        await useStore.getState().refreshOrgBilling();
        // The Subscriptions list this may have been opened from is a second
        // reader of the same fact — leaving it stale would show the vault we
        // just upgraded as Free.
        await useStore.getState().refreshMyBilling();
        return true;
      }
    } catch {
      /* transient — keep polling */
    }
    return false;
  };

  const startPolling = () => {
    cancelledRef.current = false;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    const started = Date.now();
    const deadline = started + POLL_BUDGET_MS;
    const tick = async () => {
      if (cancelledRef.current) return;
      const done = await checkActive();
      if (done || cancelledRef.current) return;
      if (Date.now() >= deadline) {
        setPhase("timeout");
        return;
      }
      timerRef.current = window.setTimeout(
        () => void tick(),
        checkoutPollDelay(Date.now() - started),
      );
    };
    timerRef.current = window.setTimeout(() => void tick(), checkoutPollDelay(0));
  };

  const startCheckout = async (product: "plus" | "team" = "team") => {
    if ((!teamMode && !orgId) || busy) return;
    setBusy(true);
    setBusyPlan(product);
    setError(null);
    setBought(product);
    try {
      const res: { url: string; checkoutId?: string } = teamMode
        ? await authManager.api.teamCheckout(
            product === "plus" ? { plan: "plus", interval } : { seats, interval },
          )
        : await authManager.api.createBillingCheckout(orgId!, interval);
      const { url } = res;
      checkoutIdRef.current = res.checkoutId ?? null;
      setCheckoutUrl(url);
      // The checkout exists now: a browser that won't open still goes to the
      // waiting screen, which offers the link again.
      setPhase("waiting");
      startPolling();
      try {
        await ipc.openExternal(url);
      } catch (e) {
        setError(billingErrorText(e, "browser"));
      }
    } catch (e) {
      setError(billingErrorText(e, "checkout"));
    } finally {
      setBusy(false);
      setBusyPlan(null);
    }
  };

  /** Plus → Team on the same subscription (after the "switch" screen). */
  const switchToTeam = async () => {
    if (busy || switchedAlready) return;
    setBusy(true);
    setError(null);
    setBought("team");
    try {
      await authManager.api.switchToTeam({ seats: switchSeats });
      setPhase("success");
    } catch (e) {
      setError(billingErrorText(e, "switch"));
      // Already on Team (only the seat count failed, or another computer moved
      // it): asking again would only be refused, so the screen stops offering it.
      const code = (e as { body?: { code?: unknown } })?.body?.code;
      if (code === "seats_after_switch_failed" || code === "not_on_plus") setSwitchedAlready(true);
    } finally {
      setBusy(false);
      // Either way the plan may have moved: every screen reads it again.
      void useStore.getState().refreshOrgBilling();
      void useStore.getState().refreshMyBilling();
      void useStore.getState().refreshLocks();
    }
  };

  /** Stop any poll in flight and go back to choosing a plan (the dialog stays open). */
  const backToPlans = () => {
    cancelledRef.current = true;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    setChecking(false);
    setError(null);
    setPhase("plan");
  };

  const reopenCheckout = async () => {
    if (!checkoutUrl) return;
    setError(null);
    try {
      await ipc.openExternal(checkoutUrl);
    } catch (e) {
      setError(billingErrorText(e, "browser"));
    }
  };

  const checkAgain = async () => {
    if (checking) return;
    // An explicit retry: no poll is running on the timeout screen, and Back
    // (which sets this) must win over a check that answers after it.
    cancelledRef.current = false;
    setChecking(true);
    const done = await checkActive();
    setChecking(false);
    // If still not active, remain on the timeout screen so they can retry.
    if (!done && !cancelledRef.current) setPhase("timeout");
  };

  // Portalled to <body> so the fixed backdrop can never be trapped inside the
  // Settings card this opens from: any transform/filter between here and <body>
  // becomes this dialog's containing block, and settings is several nested cards
  // deep. (Those cards animate opacity only for the same reason — see
  // `components/SettingsModal.tsx`.)
  return createPortal(
    // Team mode opts into the large-modal size (`.is-page` on both the
    // backdrop and the panel) for plan selection only: a big centred panel over
    // the usual dimming backdrop, above Settings (z 300 over 200), which stays
    // visible, dimmed. The waiting/timeout/success phases swap the panel to
    // `.is-compact` (vault mode's content-height size) — a class swap on the
    // same element, so nothing remounts.
    <div className={`modal-backdrop${teamMode ? " is-page" : ""}`} onClick={onClose}>
      <div
        className={`modal upgrade-dialog${
          teamMode ? (phase === "plan" ? " is-tiers is-page" : " is-tiers is-compact") : ""
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Team mode opens as a full page (2026-12-18): it covers the whole
            window, so this strip keeps the window draggable by its top. */}
        {teamMode && <div className="upgrade-drag" data-tauri-drag-region aria-hidden="true" />}
        <div className="modal-header">
          <span>{teamMode ? "Upgrade" : "Upgrade to Pro"}</span>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="modal-page-body">
        <div className="modal-page-content">

        {phase === "plan" && teamMode && (
          <>
            {/* Opened by a limit: say why they are here. From Settings: the usual heading. */}
            <h2 className="upgrade-tiers-heading">{headline.heading ?? "Get your whole team on the same page"}</h2>
            {headline.line && <p className="upgrade-reason muted">{headline.line}</p>}
            {(monthly && yearly) || (plus?.prices.length ?? 0) > 1 ? (
              <div className="upgrade-interval">
                <div className="segmented upgrade-tier-toggle" role="radiogroup" aria-label="Billing interval">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={interval === "month"}
                    className={interval === "month" ? "active" : ""}
                    onClick={() => setInterval("month")}
                  >
                    Monthly
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={interval === "year"}
                    className={interval === "year" ? "active" : ""}
                    onClick={() => setInterval("year")}
                  >
                    Yearly
                    {saveLabel && <span className="upgrade-tier-save">{saveLabel}</span>}
                  </button>
                </div>
              </div>
            ) : null}
            <div className={`upgrade-tiers${plus ? " has-three" : ""}`}>
              <section className="upgrade-tier" aria-label="Free plan">
                {/* Every card has the same eight rows (icon, head, tagline,
                    price, controls, action, list head, list) so the subgrid
                    lines them up; Free fills Team-only rows with placeholders. */}
                <div className="upgrade-tier-people">
                  <TierFaces count={2} />
                </div>
                <div className="upgrade-tier-head">
                  <span className="upgrade-tier-name">Free</span>
                </div>
                <div className="upgrade-tier-tagline">For you and one teammate</div>
                <div className="upgrade-tier-price">
                  <span className="upgrade-amount">{formatMoney(0, currency)}</span>
                  <span className="upgrade-tier-unit">
                    <span>{currency.toUpperCase()}</span>
                    <span>/ month</span>
                  </span>
                </div>
                <div className="upgrade-tier-controls upgrade-tier-muted">
                  {freeControlsLine(billingConfig)}
                </div>
                <div className="upgrade-tier-action">
                  <button
                    type="button"
                    className="ghost-pill upgrade-tier-cta is-current"
                    disabled
                    style={currentPlan === "free" ? undefined : { visibility: "hidden" }}
                    aria-hidden={currentPlan === "free" ? undefined : true}
                  >
                    Your current plan
                  </button>
                </div>
                <div className="upgrade-tier-list-head">Free includes:</div>
                <ul className="upgrade-features">
                  {freePlanIncludes(billingConfig).map((item) => (
                    <li key={item} className="has-icon">
                      <FeatureIcon text={item} />
                      {item}
                    </li>
                  ))}
                </ul>
              </section>

              {plus && (
                <section className="upgrade-tier" aria-label="Plus plan">
                  <div className="upgrade-tier-people">
                    <TierFaces count={2} />
                  </div>
                  <div className="upgrade-tier-head">
                    <span className="upgrade-tier-name">Plus</span>
                  </div>
                  <div className="upgrade-tier-tagline">More room for you and one teammate</div>
                  <div className="upgrade-tier-price">
                    {plusPerMonth(plus, interval) != null && (
                      <>
                        {/* Per month for the whole account; a yearly price is
                            shown spread over its 12 months. */}
                        <span className="upgrade-amount">
                          {formatMoney(plusPerMonth(plus, interval)!, plus.currency)}
                        </span>
                        <span className="upgrade-tier-unit">
                          <span>{plus.currency.toUpperCase()}</span>
                          <span>/ month</span>
                        </span>
                      </>
                    )}
                  </div>
                  <div className="upgrade-tier-controls upgrade-tier-muted" aria-hidden="true" />
                  <div className="upgrade-tier-action">
                    {onPlus ? (
                      <button type="button" className="ghost-pill upgrade-tier-cta is-current" disabled>
                        Your current plan
                      </button>
                    ) : (
                      <button
                        className="ghost-pill upgrade-tier-cta is-buy"
                        disabled={busy || plusPerMonth(plus, interval) == null || currentPlan === "team"}
                        aria-busy={busyPlan === "plus"}
                        onClick={() => void startCheckout("plus")}
                      >
                        {busyPlan === "plus" && <span className="btn-spinner" aria-hidden="true" />}
                        <span>Get Plus</span>
                      </button>
                    )}
                  </div>
                  <div className="upgrade-tier-list-head">Everything in Free, and:</div>
                  <ul className="upgrade-features">
                    {plusPlanIncludes(billingConfig).map((item) => (
                      <li key={item} className="has-icon">
                        <FeatureIcon text={item} />
                        {item}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="upgrade-tier is-featured" aria-label="Team plan">
                <div className="upgrade-tier-people">
                  {/* Three and a plus: three people or more. */}
                  <TierFaces count={3} plus />
                  <span className="upgrade-tier-badge">Most popular</span>
                </div>
                <div className="upgrade-tier-head">
                  <span className="upgrade-tier-name">Team</span>
                </div>
                <div className="upgrade-tier-tagline">For teams of {minSeats} or more</div>
                <div className="upgrade-tier-price">
                  {selected && (
                    <>
                      {/* Always per seat per month: a yearly price is shown
                          spread over its 12 months. The checkout shows the total. */}
                      <span className="upgrade-amount">{formatMoney(perSeatPerMonth(selected), currency)}</span>
                      <span className="upgrade-tier-unit">
                        <span>{currency.toUpperCase()}</span>
                        <span>/ seat / month</span>
                      </span>
                    </>
                  )}
                </div>

                {/* Empty on purpose (2026-12-18): the seat count and the total are
                    on the checkout page; the row only keeps the two cards'
                    buttons level. */}
                <div className="upgrade-tier-controls upgrade-tier-muted" aria-hidden="true" />

                <div className="upgrade-tier-action">
                  <button
                    className="primary upgrade-tier-cta"
                    disabled={busy || (!onPlus && !selected)}
                    aria-busy={busyPlan === "team"}
                    onClick={() => {
                      if (onPlus) {
                        setError(null);
                        setPhase("switch");
                      } else void startCheckout("team");
                    }}
                  >
                    {busyPlan === "team" && <span className="btn-spinner" aria-hidden="true" />}
                    <span>{onPlus ? "Switch to Team" : "Get Team"}</span>
                  </button>
                  {error && <div className="auth-error">{error}</div>}
                </div>

                <div className="upgrade-tier-list-head">
                  {plus ? "Everything in Plus, and:" : "Everything in Free, and:"}
                </div>
                <ul className="upgrade-features">
                  {(plus ? TEAM_BENEFITS.filter((b) => b !== "Standalone file sync") : TEAM_BENEFITS).map((benefit) => (
                    <li key={benefit} className="has-icon">
                      <FeatureIcon text={benefit} />
                      {benefit}
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </>
        )}

        {phase === "plan" && !teamMode && (
          <>
            {reason && <p className="upgrade-reason muted">{reason}</p>}
            <p className="upgrade-lead">
              <strong>Pro</strong> adds unlimited members and standalone file sync to this
              vault. Pick how you'd like to pay.
            </p>
            <p className="muted">{legacyFreePlanExplanation(billingConfig?.freeLimits)}</p>

            <div
              className="upgrade-plans"
              role="radiogroup"
              aria-label="Billing interval"
            >
              {monthly && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={interval === "month"}
                  className={`upgrade-plan-card${interval === "month" ? " selected" : ""}`}
                  onClick={() => setInterval("month")}
                >
                  <span className="upgrade-plan-head">
                    <span className="upgrade-plan-cadence">Monthly</span>
                  </span>
                  <span className="upgrade-price">
                    <span className="upgrade-amount">{formatPrice(monthly)}</span>
                    <span className="upgrade-per">{perLabel("month")}</span>
                  </span>
                  <span className="upgrade-plan-note" />
                </button>
              )}
              {yearly && (
                <button
                  type="button"
                  role="radio"
                  aria-checked={interval === "year"}
                  className={`upgrade-plan-card${interval === "year" ? " selected" : ""}`}
                  onClick={() => setInterval("year")}
                >
                  <span className="upgrade-plan-head">
                    <span className="upgrade-plan-cadence">Yearly</span>
                    {saveLabel && <span className="upgrade-save-badge">{saveLabel}</span>}
                  </span>
                  <span className="upgrade-price">
                    <span className="upgrade-amount">{formatPrice(yearly)}</span>
                    <span className="upgrade-per">{perLabel("year")}</span>
                  </span>
                  <span className="upgrade-plan-note" />
                </button>
              )}
            </div>

            <ul className="upgrade-features">
              {LEGACY_PRO_BENEFITS.map((benefit) => (
                <li key={benefit}>{benefit}</li>
              ))}
            </ul>
            {error && <div className="auth-error">{error}</div>}

            <button
              className="primary upgrade-cta"
              disabled={busy || !selected || !orgId}
              aria-busy={busy}
              onClick={() => void startCheckout()}
            >
              {busy && <span className="btn-spinner" aria-hidden="true" />}
              <span>
                Upgrade
                {selected ? `, ${formatPrice(selected)}${perLabel(selected.interval)}` : ""}
              </span>
            </button>
          </>
        )}

        {phase === "switch" && (
          <div className="upgrade-switch">
            <div className="upgrade-pay-title big">Switch to Team?</div>
            <p className="upgrade-pay-text">Your plan changes right away.</p>
            <div className="upgrade-switch-plans">
              <div className="upgrade-switch-tile">
                <span className="upgrade-switch-tag">Now</span>
                <span className="upgrade-switch-name">Plus</span>
                <span className="upgrade-switch-price">
                  {planPriceText({
                    plan: "plus",
                    cents: plus?.prices.find((p) => p.interval === switchInterval)?.amount,
                    currency: plus?.currency ?? currency,
                    interval: switchInterval,
                  })}
                </span>
                {plus && (
                  <span className="upgrade-switch-note">
                    Up to {plus.people} {plus.people === 1 ? "person" : "people"}
                  </span>
                )}
              </div>
              <span className="upgrade-switch-arrow" aria-hidden="true">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 8h10M9 4l4 4-4 4" />
                </svg>
              </span>
              <div className="upgrade-switch-tile new">
                <span className="upgrade-switch-tag">New</span>
                <span className="upgrade-switch-name">Team</span>
                <span className="upgrade-switch-price">
                  {planPriceText({
                    plan: "team",
                    cents: team?.prices.find((p) => p.interval === switchInterval)?.perSeat,
                    currency,
                    interval: switchInterval,
                  })}
                </span>
                <span className="upgrade-switch-note">
                  {switchSeats} {switchSeats === 1 ? "seat" : "seats"} to start
                </span>
              </div>
            </div>
            <div className="upgrade-switch-info">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <circle cx="10" cy="10" r="7.5" />
                <path d="M10 9v4.5" />
                <circle cx="10" cy="6.4" r=".5" fill="currentColor" />
              </svg>
              <span>Today you pay only the difference for the rest of this billing period.</span>
            </div>
            {error && <div className="auth-error">{error}</div>}
            <div className="upgrade-waiting-actions">
              {switchedAlready ? (
                <button className="primary sm" onClick={onClose}>
                  Close
                </button>
              ) : (
                <>
                  <button
                    className="primary sm"
                    disabled={busy}
                    aria-busy={busy}
                    onClick={() => void switchToTeam()}
                  >
                    {busy && <span className="btn-spinner" aria-hidden="true" />}
                    <span>Switch to Team</span>
                  </button>
                  <button className="ghost-pill sm" disabled={busy} onClick={backToPlans}>
                    Back
                  </button>
                </>
              )}
            </div>
            <div className="upgrade-switch-foot">You can cancel anytime.</div>
          </div>
        )}

        {(phase === "waiting" || phase === "timeout") && (
          <div className="upgrade-pay">
            <div className="upgrade-steps">
              <div className="upgrade-step done">
                <span className="upgrade-step-dot">
                  <CheckIcon size={14} />
                </span>
                Pick a plan
              </div>
              <span className="upgrade-step-line done" aria-hidden="true" />
              <div className="upgrade-step now" aria-current="step">
                <span className="upgrade-step-dot">
                  <span className="btn-spinner accent" aria-hidden="true" />
                </span>
                Pay in your browser
              </div>
              <span className="upgrade-step-line" aria-hidden="true" />
              <div className="upgrade-step">
                <span className="upgrade-step-dot">3</span>
                All set
              </div>
            </div>
            <div className="upgrade-pay-card">
              <span className="upgrade-pay-chip">
                {checkoutPlanLine(
                  !teamMode
                    ? { plan: "pro", cents: selected?.amount, currency: selected?.currency ?? currency, interval }
                    : bought === "plus"
                      ? {
                          plan: "plus",
                          cents: plus?.prices.find((p) => p.interval === interval)?.amount,
                          currency: plus?.currency ?? currency,
                          interval,
                        }
                      : { plan: "team", cents: selected?.amount, currency, interval },
                )}
              </span>
              <div className="upgrade-pay-title">
                {phase === "waiting" ? "Waiting for your payment" : "Still waiting on payment"}
              </div>
              <p className="upgrade-pay-text">
                {phase === "waiting"
                  ? "Finish the checkout in your browser. You can leave this window open: it moves on by itself when the payment goes through."
                  : "We haven't seen the payment yet. If you finished the checkout, it can take a moment. Check again below."}
              </p>
              {phase === "waiting" && (
                <div className="upgrade-pay-status">
                  <span className="btn-spinner accent" aria-hidden="true" />
                  Looking for your payment…
                </div>
              )}
              {error && <div className="auth-error">{error}</div>}
              <div className="upgrade-pay-actions">
                {phase === "waiting" ? (
                  <>
                    <button className="ghost-pill sm" onClick={backToPlans}>
                      Cancel
                    </button>
                    {checkoutUrl && (
                      <button className="primary sm" onClick={() => void reopenCheckout()}>
                        Open checkout again
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button className="ghost-pill sm" onClick={backToPlans}>
                      Back
                    </button>
                    <button
                      className="primary sm"
                      disabled={checking}
                      aria-busy={checking}
                      onClick={() => void checkAgain()}
                    >
                      {checking && <span className="btn-spinner" aria-hidden="true" />}
                      <span>Check again</span>
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {phase === "success" && (
          <div className="upgrade-waiting">
            <div className="upgrade-success-mark" aria-hidden="true">
              <CheckIcon size={22} />
            </div>
            <div className="subhead">
              {!teamMode ? "You're on Pro" : bought === "plus" ? "You're on Plus" : "You're on Team"}
            </div>
            <div className="muted">
              {!teamMode
                ? "This vault now has unlimited members and standalone file sync."
                : bought === "plus"
                  ? "Your vaults now sync standalone files, with more room for notes and attachments."
                  : "Your vaults now sync standalone files, and your seats are ready for your team."}
            </div>
            <button className="primary sm" onClick={onClose}>
              Done
            </button>
          </div>
        )}
        </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The 40px plan glyph at the top of each Upgrade card. Same paths as the app's
 * folder row icon (the member Access board) and the people icon (Vault Settings
 * → Members and access), drawn thinner at this size.
 */
/** A line icon for each plan feature, picked by what the line is about (the
 *  lines come from the server's limits, so by words, not position). */
function FeatureIcon({ text }: { text: string }) {
  const t = text.toLowerCase();
  const paths =
    t.includes("agent") ? (
      <><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 8V4M9 13h.01M15 13h.01M9.5 17h5" /></>
    ) : t.includes("people") ? (
      <><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>
    ) : t.includes("vault") && !t.includes("per vault") ? (
      <><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></>
    ) : t.includes("notes") ? (
      <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" /></>
    ) : t.includes("attachment") || t.includes("file") ? (
      <><path d="m21.4 11.6-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" /></>
    ) : t.includes("mcp") || t.includes("ai") ? (
      <><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></>
    ) : t.includes("collaboration") ? (
      <><path d="M4 4l7 17 2.5-7.5L21 11z" /></>
    ) : t.includes("support") ? (
      <><path d="M21 12a9 9 0 1 1-3.5-7.1L21 4v5h-5" /><path d="M12 7v5l3 2" /></>
    ) : (
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    );
  return (
    <svg className="upgrade-feature-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths}
    </svg>
  );
}

/** Fixed seeds: the same three characters on every computer. */
const TIER_FACES = ["baalda-plan-ana", "baalda-plan-ben", "baalda-plan-cleo"] as const;

/**
 * The faces at the top of each plan card (the app's
 * own people instead of line icons): Free and Plus two people, Team three and
 * a plus (three or more). The same illustrated characters as every profile picture.
 */
function TierFaces({ count, plus = false }: { count: number; plus?: boolean }) {
  return (
    <span className="upgrade-tier-faces" aria-hidden="true">
      {TIER_FACES.slice(0, count).map((seed, i) => (
        <LazyAvatar key={seed} label={"ABC"[i]!} userId={seed} />
      ))}
      {plus && <span className="upgrade-tier-faces-plus">+</span>}
    </span>
  );
}

/**
 * The app-wide Upgrade dialog, opened from any screen through
 * `useStore.getState().requestUpgradeDialog({ reason })` (a limit nudge, the
 * Turn-on-sync refusal). Mounted once beside `App` in `main.tsx`.
 */
export function UpgradeDialogHost() {
  const request = useStore((s) => s.upgradeDialogRequest);
  if (!request) return null;
  return (
    <UpgradeDialog
      key={request.token}
      orgId={request.orgId}
      reason={request.reason}
      onClose={() => exitThen(() => useStore.getState().clearUpgradeDialogRequest())}
    />
  );
}
