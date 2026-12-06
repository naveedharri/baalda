import { isValidProfileImage } from "./profile-image.js";

/**
 * What a Microsoft sign-in may tell Better Auth about the person (#404).
 *
 * Better Auth's built-in `microsoft` provider reads the ID token and lets
 * `mapProfileToUser` override what it derived; this module is that override.
 *
 * **The email is not trusted by name.** Google is in `trustedProviders`
 * (auth.ts): Google verifies the addresses it hands out. Microsoft does not:
 * on the multi-tenant endpoint (`common`) anyone can create their own Entra
 * tenant and give a user there any `mail` value, someone else's included (the
 * "nOAuth" attack). Linking such a sign-in onto the existing Baalda account
 * with that address would hand the account over. So Microsoft stays out of
 * `trustedProviders`, and Better Auth links only when `emailVerified` is true,
 * which this module decides:
 *
 * - Microsoft says so itself: `email_verified`, or the address is in
 *   `verified_primary_email` / `verified_secondary_email` (Better Auth's own
 *   rule, kept), or `xms_edov` (Microsoft checked the address: its domain's
 *   owner is verified, or it is a personal Microsoft account's address, which
 *   Microsoft confirms by a code at sign-up; personal accounts send it as "1"). These are optional claims the app
 *   registration has to ask for; see docs/DEPLOY.md.
 * - The server is limited to ONE company (`MICROSOFT_TENANT_ID` is a tenant
 *   GUID), the token is from that tenant, and the person is a member there,
 *   not a guest: that company's own admin controls those addresses.
 *
 * Anything else is unverified: a new person still gets an account (like an
 * unverified password sign-up), but an address that already has an account is
 * refused with `account_not_linked` instead of being taken over.
 */

/** The consumer (personal Microsoft account) tenant. */
export const MICROSOFT_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";

const TENANT_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Deliberately simple: one @, no spaces, a dot in the domain. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The claims this module reads. Everything is optional: tokens vary by
 *  account type and by which optional claims the app registration asks for. */
export interface MicrosoftClaims {
  email?: unknown;
  preferred_username?: unknown;
  picture?: unknown;
  tid?: unknown;
  idp?: unknown;
  acct?: unknown;
  email_verified?: unknown;
  xms_edov?: unknown;
  verified_primary_email?: unknown;
  verified_secondary_email?: unknown;
}

export interface MicrosoftUserFields {
  email: string | undefined;
  emailVerified: boolean;
  image: string | undefined;
}

/** The tenant a server is limited to, or null when it takes any tenant
 *  (`common`, `organizations`, `consumers`, or a domain name we can't
 *  compare against the token's `tid`). */
export function singleTenantId(tenantId: string | undefined): string | null {
  if (!tenantId || !TENANT_GUID_RE.test(tenantId)) return null;
  const id = tenantId.toLowerCase();
  return id === MICROSOFT_CONSUMER_TENANT_ID ? null : id;
}

/** A member (not a guest) of the one tenant this server is limited to. `acct`
 *  (an optional claim) says it outright; without it, a guest's token carries
 *  `idp` (their home tenant's issuer) and a member's does not. */
function isSingleTenantMember(claims: MicrosoftClaims, tenant: string | null): boolean {
  if (!tenant) return false;
  if (typeof claims.tid !== "string" || claims.tid.toLowerCase() !== tenant) return false;
  if (claims.acct === 0 || claims.acct === "0") return true;
  if (claims.acct !== undefined) return false;
  return claims.idp === undefined;
}

/** Microsoft's "yes" for a boolean claim. `xms_edov` arrives as the TEXT "1"
 *  on personal accounts (seen on a real token, 2026-12-05); reading only the
 *  boolean left every such sign-in unverified. Exactly these four values:
 *  "0" and "false" are truthy strings, so no truthiness check. */
function saysYes(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || v === "true";
}

function listHas(list: unknown, email: string): boolean {
  if (!Array.isArray(list)) return false;
  const want = email.toLowerCase();
  return list.some((v) => typeof v === "string" && v.toLowerCase() === want);
}

/** `data:image/jpeg;base64, …` (Better Auth puts a space after the comma)
 *  → the same picture with no whitespace, or undefined when it still isn't a
 *  value `isValidProfileImage` accepts (too big, odd shape). */
export function normaliseMicrosoftPhoto(picture: unknown): string | undefined {
  if (typeof picture !== "string" || picture.length === 0) return undefined;
  const cleaned = picture.startsWith("data:") ? picture.replace(/\s+/g, "") : picture;
  return isValidProfileImage(cleaned) ? cleaned : undefined;
}

export function microsoftUserFields(
  claims: MicrosoftClaims,
  opts: { tenantId: string | undefined },
): MicrosoftUserFields {
  const tenant = singleTenantId(opts.tenantId);
  const member = isSingleTenantMember(claims, tenant);
  const claimed = typeof claims.email === "string" && EMAIL_RE.test(claims.email.trim())
    ? claims.email.trim()
    : undefined;
  // Work accounts with no mailbox carry no `email` claim, and Better Auth then
  // refuses the sign-in (`email_not_found`). Their sign-in name usually IS an
  // address; it stands in, but proves nothing unless the person is a member
  // of the one company this server is limited to.
  const fallback =
    claimed === undefined &&
    typeof claims.preferred_username === "string" &&
    EMAIL_RE.test(claims.preferred_username.trim())
      ? claims.preferred_username.trim().toLowerCase()
      : undefined;
  const email = claimed ?? fallback;

  let emailVerified = false;
  if (claimed !== undefined) {
    emailVerified =
      claims.email_verified === true ||
      listHas(claims.verified_primary_email, claimed) ||
      listHas(claims.verified_secondary_email, claimed) ||
      saysYes(claims.xms_edov) ||
      member;
  } else if (fallback !== undefined) {
    emailVerified = member;
  }

  return { email, emailVerified, image: normaliseMicrosoftPhoto(claims.picture) };
}
