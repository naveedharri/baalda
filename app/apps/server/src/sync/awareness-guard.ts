/**
 * What one connection may say in a note's awareness (who is here, cursors,
 * pings). The states are relayed to everyone in the note, so a connection may
 * speak only for its own account, under its account's name, in small messages,
 * at a pace no person reaches.
 */
export const AWARENESS_STATE_MAX = 256 * 1024;
export const AWARENESS_BURST = 400;
export const AWARENESS_PER_SEC = 200;
/** An id, a colour, a status: short words. */
const FIELD_MAX = 256;

type State = Record<string, unknown>;
type Fields = Record<string, unknown>;

export interface AwarenessBudget {
  credit: number;
  at: number;
}

/** Take one message out of the connection's budget; false = over it. */
export function admitAwareness(budget: AwarenessBudget, now = Date.now()): boolean {
  budget.credit = Math.min(AWARENESS_BURST, budget.credit + ((now - budget.at) / 1000) * AWARENESS_PER_SEC);
  budget.at = now;
  if (budget.credit < 1) return false;
  budget.credit -= 1;
  return true;
}

/** The one form every build sends. */
export const isPlainColor = (v: unknown): boolean => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

const fieldsOf = (v: unknown): Fields | null => (v && typeof v === "object" ? (v as Fields) : null);
const sizeOf = (state: State): number => {
  try {
    return JSON.stringify(state)?.length ?? 0;
  } catch {
    return Infinity;
  }
};

/**
 * Drop from `incoming` (edited in place) every state this account may not send,
 * and put the account's own name on the rest. A state under another person's id
 * is usually only an echo: apps pass on what they heard from others.
 */
export function guardAwareness(
  incoming: Map<number, State>,
  current: ReadonlyMap<number, State>,
  who: { userId: string; name: string | null },
): void {
  for (const [client, state] of incoming) {
    const user = fieldsOf(state.user);
    const heldBy = fieldsOf(current.get(client)?.user)?.id;
    if ((user && user.id !== who.userId) || (heldBy !== undefined && heldBy !== who.userId)) {
      incoming.delete(client);
      continue;
    }
    if (user) {
      if (who.name) user.name = who.name;
      for (const key of ["name", "color", "status", "moment"]) {
        const v = user[key];
        if (v !== undefined && (typeof v !== "string" || v.length > FIELD_MAX)) delete user[key];
      }
      // Colours go into styles on every other screen.
      for (const key of ["color", "colorLight"]) {
        if (user[key] !== undefined && !isPlainColor(user[key])) delete user[key];
      }
      // A picture too large to pass on goes; the person stays.
      if (user.image !== undefined && sizeOf(state) > AWARENESS_STATE_MAX) delete user.image;
    }
    const ping = fieldsOf(state.ping);
    if (ping && who.name) ping.name = who.name;
    if (sizeOf(state) > AWARENESS_STATE_MAX) incoming.delete(client);
  }
}
