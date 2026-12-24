// Giving a vault to another member (#452). Logic: members/vault-transfer.ts.
//
//  GET    /api/orgs/:orgId/transfer          owner/admin: the open offer, or null
//  POST   /api/orgs/:orgId/transfer          owner: {toUserId} offer the vault
//  DELETE /api/orgs/:orgId/transfer          owner cancels / the member declines
//  POST   /api/orgs/:orgId/transfer/accept   the member accepts
//  GET    /api/me/vault-transfers            offers waiting for me
import { inboxOf, offerPairThrottle, offerSenderThrottle } from "../../email/send-throttle.js";
import { Hono } from "hono";
import { pool } from "../../db/pool.js";
import { getSession } from "../session.js";
import { orgRole } from "../../permissions/lookup.js";
import { dispatchMail, emailEnabled } from "../../email/mailer.js";
import { vaultOfferMadeEmail, vaultOfferedEmail, vaultTransferredEmail } from "../../email/templates.js";
import { announceToUser } from "../../sync/user-events.js";
import { recheckAccount } from "../../billing/lapse.js";
import {
  acceptOffer,
  endOffer,
  offerForVault,
  offersForUser,
  offerVault,
  TRANSFER_DAYS,
  TransferError,
} from "../../members/vault-transfer.js";
import { clearOwnSettings } from "./orgs.js";
import { isUnconfirmedSignIn, notConfirmedYet } from "./computers.js";

export const VAULT_TRANSFER_FEATURE = "vault-transfer";

export interface VaultTransferDeps {
  disconnectDoc: (vaultId: string, docId: string) => void;
  onAclChanged: (vaultId: string, users?: readonly string[]) => void;
}

function fail(c: { json: (b: unknown, s: number) => Response }, err: unknown): Response {
  if (err instanceof TransferError) return c.json(err.body(), err.status);
  throw err;
}

export function createVaultTransferRoutes(deps: VaultTransferDeps): Hono {
  const routes = new Hono();

  routes.get("/me/vault-transfers", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const offers = await offersForUser(s.userId);
    return c.json({
      offers: offers.map((o) => ({ orgId: o.orgId, orgName: o.orgName, fromName: o.fromName, fromEmail: o.fromEmail, expiresAt: o.expiresAt })),
    });
  });

  routes.get("/orgs/:orgId/transfer", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, s.userId);
    if (!role) return c.json({ error: "Unknown vault" }, 404);
    const o = await offerForVault(orgId);
    // The person it is for sees it too (their own notice reads the list above).
    if (o && role !== "owner" && role !== "admin" && o.toUserId !== s.userId) return c.json({ offer: null });
    return c.json({
      offer: o ? { toUserId: o.toUserId, toName: o.toName, toEmail: o.toEmail, fromUserId: o.fromUserId, expiresAt: o.expiresAt } : null,
    });
  });

  routes.post("/orgs/:orgId/transfer", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const body = (await c.req.json().catch(() => null)) as { toUserId?: unknown } | null;
    const toUserId = typeof body?.toUserId === "string" ? body.toUserId : "";
    if (!toUserId) return c.json({ error: "toUserId required" }, 400);
    if (s.sessionId && (await isUnconfirmedSignIn(s.sessionId))) {
      return c.json(notConfirmedYet("give the vault away"), 403);
    }
    try {
      const previous = await offerForVault(orgId);
      const offer = await offerVault({ orgId, ownerId: s.userId, toUserId });
      if (previous && previous.toUserId !== offer.toUserId) {
        announceToUser(previous.toUserId, { t: "vault-transfer-gone", orgId });
      }
      announceToUser(offer.toUserId, { t: "vault-transfer", orgId, orgName: offer.orgName, fromName: offer.fromName });
      // Sending the same offer again changes nothing for them: no second email.
      // Past the limits the offer itself still shows in their app.
      if (
        emailEnabled() &&
        previous?.toUserId !== offer.toUserId &&
        offerSenderThrottle.room(s.userId) &&
        offerPairThrottle.take(`${s.userId}\u0000${inboxOf(offer.toEmail)}`) &&
        offerSenderThrottle.take(s.userId)
      ) {
        dispatchMail(
          "vault offered",
          vaultOfferedEmail({ to: offer.toEmail, organizationName: offer.orgName, fromName: offer.fromName, days: TRANSFER_DAYS }),
        );
      }
      // The owner hears of it too, while there is still time to cancel.
      if (emailEnabled() && previous?.toUserId !== offer.toUserId) {
        dispatchMail(
          "vault offer made",
          vaultOfferMadeEmail({ to: offer.fromEmail, organizationName: offer.orgName, toName: offer.toName, days: TRANSFER_DAYS }),
        );
      }
      return c.json({ offer: { toUserId: offer.toUserId, toName: offer.toName, toEmail: offer.toEmail, fromUserId: offer.fromUserId, expiresAt: offer.expiresAt } });
    } catch (err) {
      return fail(c, err);
    }
  });

  routes.delete("/orgs/:orgId/transfer", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    try {
      const ended = await endOffer({ orgId, userId: s.userId });
      if (!ended) return c.json({ ended: false });
      // Both apps drop the offer: the person it was for, and the owner's
      // People and access tab (it shows "Waiting for …").
      announceToUser(ended.offer.toUserId, { t: "vault-transfer-gone", orgId });
      announceToUser(ended.offer.fromUserId, { t: "vault-transfer-gone", orgId });
      return c.json({ ended: true, by: ended.by });
    } catch (err) {
      return fail(c, err);
    }
  });

  routes.post("/orgs/:orgId/transfer/accept", async (c) => {
    const s = await getSession(c);
    if (!s) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    let result;
    try {
      result = await acceptOffer({ orgId, userId: s.userId }, clearOwnSettings);
    } catch (err) {
      return fail(c, err);
    }
    // Roles flipped both ways for two people: their sockets carry the old
    // read-only flag until they reconnect, as after any role change.
    const { rows: vaults } = await pool.query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [orgId]);
    const vaultIds = vaults.map((v) => v.id);
    if (vaultIds.length) {
      const { rows: docs } = await pool.query<{ id: string; vault_id: string }>(
        `SELECT id, vault_id FROM notes WHERE vault_id = ANY($1) UNION ALL SELECT id, vault_id FROM files WHERE vault_id = ANY($1)`,
        [vaultIds],
      );
      for (const d of docs) deps.disconnectDoc(d.vault_id, d.id);
    }
    // Named, so both people's apps re-list at once instead of waiting out a braked re-check.
    const changed = [result.offer.fromUserId, result.offer.toUserId];
    for (const v of vaultIds) deps.onAclChanged(v, changed);
    for (const id of [result.fromAccount, result.toAccount]) {
      if (id) await recheckAccount(id).catch((err) => console.error("[transfer] lapse recheck failed:", err));
    }
    // The hint that ends the offer also makes both apps re-read their role.
    for (const id of changed) announceToUser(id, { t: "vault-transfer-gone", orgId });
    if (emailEnabled()) {
      dispatchMail(
        "vault transferred",
        vaultTransferredEmail({ to: result.offer.fromEmail, organizationName: result.offer.orgName, newOwnerName: result.offer.toName }),
      );
    }
    return c.json({ accepted: true, orgId, role: "owner" });
  });

  return routes;
}
