// SPDX-License-Identifier: Apache-2.0
import { useSyncExternalStore } from "react";
import { readOrgVaults, useStore } from "../store";

/**
 * The open folder is a synced vault's. Sync on says so; so does the signed-in
 * vault opening with this folder while its sync starts again: a start that
 * fails for a passing reason (no internet, the server restarting) turns
 * `syncEnabled` off until its retry, and reading that as "Local only" made the
 * pill flip between Local only and Synced with every retry.
 */
export function isSyncedFolder(
  s: { syncEnabled: boolean; session: { activeOrganizationId?: string | null } | null; vault: { path: string } | null },
  orgVaults: Record<string, string>,
): boolean {
  if (s.syncEnabled) return true;
  const org = s.session?.activeOrganizationId;
  const path = s.vault?.path;
  return !!org && !!path && orgVaults[org] === path;
}

export function useSyncedFolder(): boolean {
  return useStore((s) => isSyncedFolder(s, readOrgVaults()));
}

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

/** Whether this computer has a network at all (the webview's own answer). */
export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine !== false,
    () => true,
  );
}
