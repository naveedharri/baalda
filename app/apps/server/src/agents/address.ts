/**
 * Agent addresses (#435). Pure, so the mailer can use it without a database.
 * An agent's `"user"` row needs an email (Better Auth: NOT NULL UNIQUE); it
 * gets one under the reserved `.invalid` top-level domain (RFC 2606), which no
 * mail can reach and no Google account can have.
 */

/** Every agent address ends with this. `.invalid` is reserved (RFC 2606). */
export const AGENT_EMAIL_DOMAIN = "agents.baalda.invalid";

export function agentEmail(userId: string): string {
  return `agent-${userId}@${AGENT_EMAIL_DOMAIN}`;
}

/** An address no mail should ever go to: an agent's, or any `.invalid` one. */
export function isUndeliverableEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = email.slice(at + 1).trim().toLowerCase().replace(/\.$/, "");
  return domain === "invalid" || domain.endsWith(".invalid");
}

export function isAgentEmail(email: string | null | undefined): boolean {
  return !!email && email.trim().toLowerCase().endsWith(`@${AGENT_EMAIL_DOMAIN}`);
}
