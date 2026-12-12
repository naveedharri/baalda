// SPDX-License-Identifier: Apache-2.0
import { sweepInvitationsOnce } from "./sweep.js";
import { sweepInvitationKeys } from "../members/invitation-keys.js";

/**
 * Hourly: two claim queries over the (small) pending-invitation set. A
 * reminder lands within an hour of the 24-hour mark and an expiry notice
 * within an hour of the expiry; neither needs to be sooner (both look back
 * further than that, so a late or missed run only delays them).
 */
export const INVITATION_SWEEP_TICK_MS = 60 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;

async function tick(): Promise<void> {
  try {
    const r = await sweepInvitationsOnce();
    if (r.reminded > 0 || r.reminderFailures > 0 || r.expired > 0) {
      console.log(
        `[invitations] sent ${r.reminded} reminder(s) (${r.reminderFailures} failed), recorded ${r.expired} expiry notice(s)`,
      );
    }
  } catch (err) {
    console.error("[invitations] sweep failed:", err);
  }
  // Seamless keys: invitation key rows that can no longer deliver anything,
  // or whose invitee already holds a current wrap (ids/counts only).
  try {
    const dropped = await sweepInvitationKeys();
    if (dropped > 0) console.log(`[invitations] dropped ${dropped} spent invitation key row(s)`);
  } catch (err) {
    console.error(`[invitations] key sweep failed: ${(err as Error).message}`);
  }
}

/** Started only from `index.ts` (never imported by tests' app factory). */
export function startInvitationSweep(): void {
  if (timer) return;
  timer = setInterval(() => void tick(), INVITATION_SWEEP_TICK_MS);
  if (typeof timer.unref === "function") timer.unref();
}

export function stopInvitationSweep(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
