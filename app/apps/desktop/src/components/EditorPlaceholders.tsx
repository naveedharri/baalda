/* The two states the editor column can show without CodeMirror. They live in
   their own eager module so `App.tsx` can render them as the Suspense
   fallback / empty state for the (lazy) Editor chunk without pulling
   CodeMirror into the startup bundle. Their styles are in `editor.css`, which
   `cssCodeSplit: false` keeps in the one eager stylesheet. */

import { useEffect } from "react";
import { useStore } from "../store";
import { EmptyVaultStart } from "./onboarding/EmptyVaultStart";
import { useStartGuidesOff } from "./onboarding/GettingStarted";
import { openStartAgain, startShownFor } from "./onboarding/StartScreen";
import { madeHere, startDone } from "../lib/gettingStarted";
import { vaultIsEmpty } from "../lib/vault/seed";
import {
  NOTHING_SHARED_TITLE,
  editorEmptyPrompt,
  nothingSharedBody,
} from "../lib/emptyVaultState";
import { useEmptyVaultView } from "./useEmptyVaultView";

/**
 * Placeholder for a note that is still opening.
 *
 * Deliberately lines of text rather than a spinner. A spinner says "wait"; a
 * skeleton says "text is arriving, and roughly this much of it" — and because it
 * occupies the same column as the real content, the note doesn't visibly jump
 * when it swaps in. The bars only appear after a beat (`skeleton-in` has a
 * delay) so a note that opens from the local index in 40ms — the common case —
 * never flashes one. That delay is also what makes it safe as the lazy chunk's
 * fallback: the Editor chunk normally lands well inside it.
 *
 * `immediate` drops that delay. It is for a note-to-note switch, where the
 * previous CodeMirror view has just been destroyed and the pane is empty NOW:
 * holding the bars back there showed a bare surface for the whole beat, which
 * read as the app blanking rather than as a note loading.
 */
export function EditorSkeleton({ immediate = false }: { immediate?: boolean }) {
  return (
    <div
      className="editor-skeleton"
      data-immediate={immediate || undefined}
      role="status"
      aria-label="Opening note"
    >
      {/* `.skel-page` is capped at ~60% of the pane and fades out at its foot,
          so the page reads as "a note's worth of text" at any window height
          without measuring anything: there are more paragraphs here than the
          cap ever shows, and the overflow is simply clipped. */}
      <div className="skel-page">
        <span className="skel-line skel-title" />
        {SKELETON_PARAGRAPHS.map((widths, p) => (
          <div className="skel-group" key={p}>
            {widths.map((w, i) => (
              <span className="skel-line" key={i} style={{ width: `${w}%` }} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/* Paragraph shapes for the skeleton: 3–4 lines each, near-full lines with a
   short last line, so the bars read as prose rather than as a list. Fixed (not
   random) so the placeholder does not reshuffle between renders. */
const SKELETON_PARAGRAPHS: readonly (readonly number[])[] = [
  [96, 88, 93, 61],
  [90, 84, 47],
  [94, 97, 86, 72],
  [89, 92, 38],
  [95, 81, 90, 66],
  [87, 93, 54],
  [92, 85, 96, 70],
  [90, 58],
];

/** How long an empty new vault waits before asking how to start again, so a
 *  pop-up opening with it (Create vault) is never shown twice. */
export const ASK_START_AGAIN_MS = 1000;

/** No note open: the editor column's resting state. */
export function EditorEmpty() {
  const view = useEmptyVaultView();
  // No notes and no folders at all: offer the ways to start, in any vault (each
  // new vault asks how to start, 2026-12-19). A synced folder is only empty once the
  // server has said so: someone who just joined a team's vault is looking at
  // notes that are still on their way.
  const vaultEmpty = useStore((s) => s.tree !== null && (s.tree.children ?? []).length === 0);
  const knownEmpty = useStore((s) => s.openFolderIsSynced === false) || view.state === "empty-vault";
  const vaultPath = useStore((s) => s.vault?.path ?? null);
  const vaultEpoch = useStore((s) => s.vault?.epoch);
  const startChoice = useStore((s) => s.startChoice);
  // Start help switched off (Account Settings): the plain empty page.
  const guidesOff = useStartGuidesOff();
  const canStart = vaultEmpty && knownEmpty && view.canCreateRoot !== false && !guidesOff;
  // A vault this app made that never got a way to start (the app was quit while
  // its pop-up showed) asks again: every new vault goes through it once.
  useEffect(() => {
    // Once per opening: never again right after Back (the vault is on its way
    // out) or after the pop-up from the cards was closed.
    if (!canStart || startChoice || !vaultPath || !madeHere(vaultPath) || startDone(vaultPath) || startShownFor(vaultEpoch)) return;
    const t = setTimeout(() => {
      const st = useStore.getState();
      if (st.vault?.path !== vaultPath || st.startChoice || !st.tree || !vaultIsEmpty(st.tree) || startDone(vaultPath)) return;
      if (startShownFor(st.vault?.epoch)) return;
      openStartAgain();
    }, ASK_START_AGAIN_MS);
    return () => clearTimeout(t);
  }, [canStart, startChoice, vaultPath, vaultEpoch]);
  if (canStart) {
    return (
      <div className="editor-empty">
        <EmptyVaultStart />
      </div>
    );
  }
  if (view.state === "nothing-shared") {
    return (
      <div className="editor-empty">
        <NothingShared ownerName={view.ownerName} vaultName={view.vaultName} />
      </div>
    );
  }
  return (
    <div className="editor-empty">
      <p>{editorEmptyPrompt(view.canCreateRoot)}</p>
    </div>
  );
}

/** "Nothing is shared with you yet." — a member who can read nothing in a
 *  vault that is not empty (`lib/emptyVaultState`). Shared by the editor
 *  column and the sidebar's empty tree; inherits their typography. */
export function NothingShared({
  ownerName,
  vaultName,
}: {
  ownerName: string | null;
  vaultName: string | null;
}) {
  return (
    <div className="nothing-shared">
      <p className="nothing-shared-title">{NOTHING_SHARED_TITLE}</p>
      <p>{nothingSharedBody(ownerName, vaultName)}</p>
    </div>
  );
}