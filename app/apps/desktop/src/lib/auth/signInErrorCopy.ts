/**
 * What the sign-in form's error box says. The server answers "Invalid email or
 * password" for a wrong password AND for an account created through Google,
 * Microsoft or ChatGPT (which has no password at all) and gives no signal telling them
 * apart, so that hint is held back until it can plausibly be the cause: such a
 * sign-in is offered on this server and the same email has failed at least
 * twice.
 */
export interface SignInErrorCopy {
  message: string;
  hint: string | null;
}

const INVALID_CREDENTIALS = /invalid email or password/i;

/** The button labels, in the order the sign-in card shows them. */
export type SocialLabel = "Google" | "Microsoft" | "ChatGPT";

/** "Signed up with Google? …", naming only the sign-ins this server offers. */
export function noPasswordHint(labels: readonly SocialLabel[]): string | null {
  if (labels.length === 0) return null;
  const names = labels.length < 3 ? labels.join(" or ") : `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}`;
  const button = labels.length === 1 ? `Continue with ${labels[0]}` : "that button";
  return `Signed up with ${names}? Use ${button}, or reset your password.`;
}

export function isInvalidCredentials(error: string): boolean {
  return INVALID_CREDENTIALS.test(error);
}

export function signInErrorCopy(
  error: string,
  opts: { socialLabels: readonly SocialLabel[]; attempts: number },
): SignInErrorCopy {
  if (!isInvalidCredentials(error)) return { message: error, hint: null };
  return {
    message: "Invalid email or password.",
    hint: opts.attempts >= 2 ? noPasswordHint(opts.socialLabels) : null,
  };
}

/**
 * What to say when a Google/Microsoft sign-in didn't finish. The Rust loopback
 * rejects with "Sign-in failed: <code>" (the code Better Auth or the provider
 * gave, forwarded by the server's /api/desktop-auth/finish), "Sign-in timed out"
 * or "Sign-in was interrupted". Plain words for people who never saw an OAuth
 * error; anything unknown gets the generic sentence.
 */
export function socialSignInErrorMessage(
  raw: string,
  label: SocialLabel,
  signUpDomains: readonly string[] | null = null,
): string {
  const code = /sign-in failed:\s*([a-z_']+)/i.exec(raw)?.[1]?.toLowerCase();
  switch (code) {
    case "email_domain_not_allowed":
      return domainRefusal(signUpDomains);
    case "account_not_linked":
      return "This email already has a Baalda account. Sign in the way you did before.";
    case "signup_disabled":
      return "New accounts are turned off here. Ask the person who runs your Baalda.";
    case "email_not_found":
      // OpenAI's address is used only once it is confirmed there.
      if (label === "ChatGPT") {
        return "ChatGPT didn't share a confirmed email address. Confirm your email in ChatGPT, or sign in another way.";
      }
      return `${label} didn't share your email address. Ask your IT team, or sign in another way.`;
    case "access_denied":
      return "Sign-in was cancelled in the browser. Try again when you're ready.";
    case "consent_required":
    case "interaction_required":
      return "Your company needs to allow Baalda first. Ask your IT team.";
  }
  if (/timed out/i.test(raw)) return "The browser didn't finish signing in. Try again.";
  return "Sign-in didn't go through. Try again.";
}

/** "@example.com", "@a.com or @b.com", "@a.com, @b.com or @c.com". */
export function domainList(domains: readonly string[]): string {
  const at = domains.map((d) => "@" + d);
  if (at.length <= 1) return at.join("");
  return at.slice(0, -1).join(", ") + " or " + at[at.length - 1];
}

/** The line under Sign up when the server takes only some addresses (#447). */
export function signUpDomainsHint(domains: readonly string[] | null): string | null {
  if (!domains || domains.length === 0) return null;
  return "Only email addresses ending in " + domainList(domains) + " can make a new account here.";
}

/** A sign-up the server refused because of the address's domain (#447). */
export function domainRefusal(domains: readonly string[] | null): string {
  return domains && domains.length > 0
    ? "New accounts here are only for email addresses ending in " + domainList(domains) + ". Use that address, or ask the person who runs your Baalda."
    : "New accounts here are only for some email addresses. Use your work address, or ask the person who runs your Baalda.";
}

/** What the sign-up form's error box says. */
export function signUpErrorMessage(error: string, domains: readonly string[] | null): string {
  return /email_domain_not_allowed/i.test(error) ? domainRefusal(domains) : error;
}
