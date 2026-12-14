// Delete my account (#453). Logic and order: members/delete-account.ts.
//
//  GET  /api/me/delete-account   what would happen (the dialog shows it)
//  POST /api/me/delete-account   {email, password?} do it
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { getSession } from "../session.js";
import { auth } from "../../auth/auth.js";
import { billingEnabled } from "../../config.js";
import { isActiveStatus, applySubscriptionState } from "../../billing/store.js";
import { onMembershipTrimmed } from "../../billing/lapse.js";
import { accountIdForOrg } from "../../billing/accounts.js";
import { verifyPassword } from "../../auth/login-pepper.js";
import { clearThrottle, lockedForSeconds, recordFailure, throttledResponse, withPasswordSlot } from "../../auth/signin-throttle.js";
import { dispatchMail, emailEnabled } from "../../email/mailer.js";
import { accountDeletedEmail, memberLeftEmail } from "../../email/templates.js";
import { deletionPreview, removeUserRows, StillOwnerError } from "../../members/delete-account.js";
import { deleteVaultEverywhere, type OrgDeps } from "./orgs.js";
import { closeUserConnections, isUnconfirmedSignIn, SIGN_IN_NOT_CONFIRMED } from "./computers.js";
import { stateFromSnapshot } from "./billing.js";

export const DELETE_ACCOUNT_FEATURE = "delete-account";

const OWNS_SHARED_MESSAGE =
  "You own vaults other people use. Give each one to someone else, or delete it, before you delete your account.";

export function createAccountDeleteRoutes(deps: OrgDeps): Hono {
  const routes = new Hono();

  routes.get("/me/delete-account", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const p = await deletionPreview(s.userId);
    if (!p) return c.json({ error: "Authentication required" }, 401);
    c.header("Cache-Control", "no-store");
    return c.json(p);
  });

  routes.post("/me/delete-account", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    // A new sign-in nobody has confirmed can't sign out the older computers,
    // so it can't delete the account either (it signs out every computer).
    const raw = await auth.api.getSession({ headers: c.req.raw.headers }).catch(() => null);
    const sid = (raw?.session as { id?: string } | undefined)?.id;
    if (sid && (await isUnconfirmedSignIn(sid))) return c.json(SIGN_IN_NOT_CONFIRMED, 403);
    const body = (await c.req.json().catch(() => null)) as { email?: unknown; password?: unknown } | null;
    const typed = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const preview = await deletionPreview(s.userId);
    if (!preview) return c.json({ error: "Authentication required" }, 401);
    if (!typed || typed !== preview.email.toLowerCase()) {
      return c.json({ error: "email_mismatch", message: "Type your email address exactly as it is." }, 400);
    }

    // A password account says its password too, through the sign-in throttle:
    // a wrong one counts as a failed sign-in (#237).
    if (preview.hasPassword) {
      const password = typeof body?.password === "string" ? body.password : "";
      if (!password || password.length > 1024) {
        return c.json({ error: "password_required", message: "Type your password." }, 400);
      }
      const verdict = await withPasswordSlot(preview.email, async () => {
        const wait = await lockedForSeconds(preview.email);
        if (wait > 0) return throttledResponse(wait);
        const { rows } = await pool.query<{ password: string }>(
          `SELECT password FROM account WHERE "userId" = $1 AND "providerId" = 'credential' AND password IS NOT NULL LIMIT 1`,
          [s.userId],
        );
        if (!rows[0] || !(await verifyPassword({ hash: rows[0].password, password }))) {
          await recordFailure(preview.email);
          return c.json({ error: "wrong_password", message: "That password isn't right." }, 401);
        }
        await clearThrottle(preview.email);
        return "ok" as const;
      });
      if (verdict === null) return throttledResponse(1);
      if (verdict !== "ok") return verdict;
    }

    if (preview.ownedShared.length > 0) {
      return c.json({ error: "owns_shared_vaults", message: OWNS_SHARED_MESSAGE, vaults: preview.ownedShared }, 409);
    }

    // Money first: the account's plan stops at the end of the period already
    // paid. A provider that won't cancel stops here, before anything goes.
    if (billingEnabled() && deps.billingProvider) {
      const { rows: subs } = await pool.query<{
        organization_id: string | null;
        provider_subscription_id: string | null;
        status: string;
        billing_account_id: string;
      }>(
        `SELECT s.organization_id, s.provider_subscription_id, s.status, s.billing_account_id
           FROM subscriptions s JOIN billing_accounts b ON b.id = s.billing_account_id
          WHERE b.owner_user_id = $1 AND s.deleted_at IS NULL`,
        [s.userId],
      );
      for (const sub of subs) {
        if (!sub.provider_subscription_id || !isActiveStatus(sub.status)) continue;
        try {
          const snap = await deps.billingProvider.cancelSubscription(sub.provider_subscription_id, "period_end");
          await applySubscriptionState(pool, stateFromSnapshot(sub.organization_id, snap, { accountId: sub.billing_account_id }));
        } catch (err) {
          console.error("[delete-account] the provider would not cancel a subscription:", (err as Error).message);
          return c.json(
            {
              error: "subscription_cancel_failed",
              message: "We couldn't stop your paid plan. Nothing was deleted. Try again, or cancel it in Plan & Billing first.",
            },
            502,
          );
        }
      }
    }

    // Vaults used by them alone go, like Delete vault. Asked again for each:
    // someone may have joined since the preview, and nobody else's vault is
    // ever deleted by this.
    for (const v of preview.ownedAlone) {
      const { rows } = await pool.query<{ others: string }>(
        `SELECT count(*)::text AS others FROM member x
          WHERE x."organizationId" = $1 AND x."userId" <> $2
            AND NOT EXISTS (SELECT 1 FROM agent_accounts a WHERE a.user_id = x."userId")`,
        [v.orgId, s.userId],
      );
      if (Number(rows[0]?.others ?? 0) > 0) {
        return c.json({ error: "owns_shared_vaults", message: OWNS_SHARED_MESSAGE, vaults: [{ ...v, people: Number(rows[0]?.others) }] }, 409);
      }
      const accountId = await accountIdForOrg(pool, v.orgId).catch(() => null);
      const out = await deleteVaultEverywhere(deps, v.orgId, s.userId, "account");
      if (!out.ok) return c.json({ error: out.error, message: out.message }, 502);
      await onMembershipTrimmed(pool, v.orgId, accountId);
    }

    // The vaults they leave, read while the memberships still exist: their
    // owners (for the email) and every doc (to drop the live sockets).
    const { rows: left } = await pool.query<{ org_id: string; org_name: string; owner_email: string | null }>(
      `SELECT o.id AS org_id, o.name AS org_name, ou.email AS owner_email
         FROM member m JOIN organization o ON o.id = m."organizationId"
         LEFT JOIN member om ON om."organizationId" = o.id AND om.role = 'owner'
         LEFT JOIN "user" ou ON ou.id = om."userId"
        WHERE m."userId" = $1 AND m.role <> 'owner'`,
      [s.userId],
    );
    const leftOrgIds = left.map((l) => l.org_id);
    const { rows: docs } = leftOrgIds.length
      ? await pool.query<{ id: string; vault_id: string }>(
          `SELECT n.id, n.vault_id FROM notes n JOIN vaults v ON v.id = n.vault_id WHERE v.organization_id = ANY($1::text[])
           UNION ALL
           SELECT f.id, f.vault_id FROM files f JOIN vaults v ON v.id = f.vault_id WHERE v.organization_id = ANY($1::text[])`,
          [leftOrgIds],
        )
      : { rows: [] as Array<{ id: string; vault_id: string }> };
    const { rows: leftVaults } = leftOrgIds.length
      ? await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = ANY($1::text[])", [leftOrgIds])
      : { rows: [] as Array<{ id: string }> };
    const { rows: meRows } = await pool.query<{ name: string }>(`SELECT name FROM "user" WHERE id = $1`, [s.userId]);

    try {
      await removeUserRows(s.userId, preview.email, leftOrgIds);
    } catch (err) {
      if (err instanceof StillOwnerError) {
        return c.json({ error: "owns_shared_vaults", message: OWNS_SHARED_MESSAGE, vaults: [] }, 409);
      }
      throw err;
    }

    // Every live connection of theirs closes; their apps find no session and
    // sign out, keeping every file. Then the sockets of the vaults they left
    // drop and those vaults' members re-read who can see what.
    closeUserConnections(s.userId);
    for (const d of docs) deps.disconnectDoc(d.vault_id, d.id);
    for (const v of leftVaults) deps.onAclChanged(v.id, [s.userId]);
    for (const l of left) {
      await onMembershipTrimmed(pool, l.org_id).catch((err) => console.error("[delete-account] seat recount failed:", err));
      if (emailEnabled() && l.owner_email) {
        dispatchMail(
          "member-left notice",
          memberLeftEmail({ to: l.owner_email, organizationName: l.org_name, memberName: meRows[0]?.name ?? null, memberEmail: preview.email }),
        );
      }
    }
    if (emailEnabled()) dispatchMail("account deleted", accountDeletedEmail({ to: preview.email }));
    c.header("Cache-Control", "no-store");
    return c.json({ deleted: true, vaultsDeleted: preview.ownedAlone.length, vaultsLeft: left.length });
  });

  return routes;
}
