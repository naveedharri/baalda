// The list of vaults this person is in, kept current while the app is open.
//
// The server sends a `vaults-changed` hint, addressed to the USER, over whatever
// vault channel is open when they make, join, leave or delete a vault on any
// computer or with the command line. Before, such a vault showed only after a
// restart. The sync engine only relays, so it never imports the store;
// components/useLiveVaultList.ts listens.
import type { Organization } from "./api";

const listeners = new Set<() => void>();

export function onVaultListChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Called by the vault sync engine for every `vaults-changed` frame. */
export function notifyVaultListChanged(): void {
  for (const fn of [...listeners]) fn();
}

/**
 * The list to show after a re-read (pure). Returns `shown` itself when nothing
 * changed, so nothing redraws. The OPEN vault's row stays even when the server
 * no longer lists it: losing that one has its own confirmed path (its folder,
 * its notice), which a list refresh must not pre-empt.
 */
export function nextVaultList(
  shown: readonly Organization[],
  listed: readonly Organization[],
  openOrgId: string | null,
): Organization[] {
  const next = [...listed];
  const at = openOrgId ? shown.findIndex((o) => o.id === openOrgId) : -1;
  if (at >= 0 && !next.some((o) => o.id === openOrgId)) next.splice(Math.min(at, next.length), 0, shown[at]);
  const same =
    next.length === shown.length &&
    next.every((o, i) => o.id === shown[i].id && o.name === shown[i].name && (o.logo ?? null) === (shown[i].logo ?? null));
  return same ? (shown as Organization[]) : next;
}
