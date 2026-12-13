// SIGNUP_EMAIL_DOMAINS (#447): a self-hosted server can let only addresses at
// its own domains create an account. Checked where Better Auth creates a user
// (auth.ts `databaseHooks.user.create.before`), so password sign-up, Google,
// Microsoft and the page AI tools connect through are all covered. Accounts
// that already exist keep signing in. Agent accounts are written directly and
// never reach the hook.

/** The refusal code: the app turns it into words, an older app shows it as is. */
export const EMAIL_DOMAIN_NOT_ALLOWED = "email_domain_not_allowed";

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/**
 * `example.com, @Example.org` → `["example.com", "example.org"]`. Unset or
 * blank means anyone may sign up (null). A value that names no valid domain,
 * or holds one that is not a domain, stops the server at start: a typo here
 * must never quietly open sign-up to everyone or close it to everyone.
 */
export function parseSignupDomains(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === "") return null;
  const entries = raw
    .split(/[\s,;]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, ""))
    .filter(Boolean);
  const bad = entries.filter((d) => !DOMAIN.test(d));
  if (bad.length > 0 || entries.length === 0) {
    throw new Error(
      `SIGNUP_EMAIL_DOMAINS must list email domains like "example.com,example.org"; not a domain: ${bad.join(", ") || "(none given)"}`,
    );
  }
  return [...new Set(entries)];
}

/** May this address create an account? Exact domain match, any letter case. */
export function emailDomainAllowed(email: string | null | undefined, domains: readonly string[] | null): boolean {
  if (!domains) return true;
  const at = (email ?? "").trim().toLowerCase().lastIndexOf("@");
  if (at < 1) return false;
  const domain = (email ?? "").trim().toLowerCase().slice(at + 1).replace(/\.$/, "");
  return domains.includes(domain);
}
