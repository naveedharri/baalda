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
