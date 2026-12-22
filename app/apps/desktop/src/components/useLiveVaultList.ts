import { useEffect } from "react";
import { useStore } from "../store";
import { needsInvitationPoll } from "../lib/invitationLive";
import { onVaultListChanged } from "../lib/vaultListLive";

// Several hints can arrive for one change (one per open channel).
const COALESCE_MS = 300;
const POLL_MS = 60_000;

/**
 * Mount once (App). The server's hint re-reads the vault list at once; coming
 * back to the window (at most once a minute) and, while no vault channel is
 * live to carry the hint, a minute poll with the window focused cover the rest.
 */
export function useLiveVaultList(): void {
  const signedIn = useStore((s) => s.session !== null);
  const status = useStore((s) => s.vaultSyncStatus);
  const poll = signedIn && needsInvitationPoll(status);

  useEffect(() => {
    if (!signedIn) return;
    const read = () => void useStore.getState().refreshVaultList();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = onVaultListChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        read();
      }, COALESCE_MS);
    });
    let last = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - last < POLL_MS) return;
      last = now;
      read();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      off();
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [signedIn]);

  useEffect(() => {
    if (!poll) return;
    const id = setInterval(() => {
      if (document.hasFocus()) void useStore.getState().refreshVaultList();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [poll]);
}
