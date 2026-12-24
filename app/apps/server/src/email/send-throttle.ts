// SPDX-License-Identifier: Apache-2.0
//
// How often one kind of mail may go to one address (or from one sender) in a
// window. Mail is the one thing an outsider can make this server send to
// anybody, and every message spends the provider's daily quota that password
// resets, verification and invitations all share: a loop on any one of them
// could flood a stranger's inbox and stop everyone else's mail.
//
// In memory (one process), bounded: past `cap` keys the least recently used
// are dropped in O(1) each, never a scan of the whole map per call.

export class MailThrottle {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
    private readonly cap = 20_000,
  ) {}

  /** Count one send for `key` and say whether it may go. */
  take(key: string, now = Date.now()): boolean {
    const stamps = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    const allowed = stamps.length < this.max;
    if (allowed) stamps.push(now);
    // Re-inserted, so the map's order is least recently used first.
    this.hits.delete(key);
    this.hits.set(key, stamps);
    if (this.hits.size > this.cap) {
      let over = this.hits.size - this.cap;
      for (const k of this.hits.keys()) {
        if (over-- <= 0) break;
        this.hits.delete(k);
      }
    }
    return allowed;
  }

  /** Would {@link take} say yes now? Counts nothing. */
  room(key: string, now = Date.now()): boolean {
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs).length < this.max;
  }

  /** Tests only. */
  clear(): void {
    this.hits.clear();
  }

  /** Tests only. */
  get size(): number {
    return this.hits.size;
  }
}

/** Verification mail: three to one address a day (sign-up sends the first). */
export const verificationMailThrottle = new MailThrottle(24 * 60 * 60_000, 3);
/** Invitation mail to one address: five a day, whoever sends it. */
export const invitationRecipientThrottle = new MailThrottle(24 * 60 * 60_000, 5);
/** Invitation mail from one person: fifty an hour (a whole team at once fits). */
export const invitationSenderThrottle = new MailThrottle(60 * 60_000, 50);
/** …and from one person to one address: three a day, so a stranger can't use up
 *  what an address may get from its real team. */
export const invitationPairThrottle = new MailThrottle(24 * 60 * 60_000, 3);
/** Someone who hasn't confirmed their own address yet: enough for a new team. */
export const unconfirmedSenderThrottle = new MailThrottle(24 * 60 * 60_000, 10);
/** "This vault is offered to you" from one person to one address, and from one
 *  person in all: an offer can be withdrawn and made again without end. */
export const offerPairThrottle = new MailThrottle(24 * 60 * 60_000, 3);
export const offerSenderThrottle = new MailThrottle(24 * 60 * 60_000, 10);
/** The whole server's invitation mail per hour, so no number of accounts uses
 *  up what password resets need too. */
export const allInvitationMail = new MailThrottle(60 * 60_000, 500);
/** The whole server's confirm-your-email mail per hour. */
export const allVerificationMail = new MailThrottle(60 * 60_000, 500);

/** One inbox, one count: `name+anything@` lands in the same one as `name@`. */
export function inboxOf(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0) return e;
  const local = e.slice(0, at).split("+")[0] || e.slice(0, at);
  return local + e.slice(at);
}

/** May this person's invitation go to this address now? Counts it when it may. */
export function takeInvitationMail(input: { senderId: string; senderConfirmed: boolean; to: string }): boolean {
  const to = inboxOf(input.to);
  const counts: Array<[MailThrottle, string]> = [
    [invitationSenderThrottle, input.senderId],
    [invitationPairThrottle, `${input.senderId}\u0000${to}`],
    [invitationRecipientThrottle, to],
    [allInvitationMail, "all"],
    ...(input.senderConfirmed ? [] : [[unconfirmedSenderThrottle, input.senderId] as [MailThrottle, string]]),
  ];
  // Asked of all first: a refusal by one uses up none of the others.
  if (!counts.every(([t, key]) => t.room(key))) return false;
  for (const [t, key] of counts) t.take(key);
  return true;
}

/** May a confirm-your-email message go to this address now? Counts it when it may. */
export function takeVerificationMail(to: string): boolean {
  const inbox = inboxOf(to);
  if (!allVerificationMail.room("all") || !verificationMailThrottle.take(inbox)) return false;
  return allVerificationMail.take("all");
}

/** Tests only. */
export function __clearMailThrottles(): void {
  for (const t of [
    verificationMailThrottle, invitationRecipientThrottle, invitationSenderThrottle,
    invitationPairThrottle, offerPairThrottle, offerSenderThrottle, unconfirmedSenderThrottle, allInvitationMail, allVerificationMail,
  ]) t.clear();
}
