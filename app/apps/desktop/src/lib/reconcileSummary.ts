/**
 * Plain-words summary of what sync did on reconnect (`sync/reconcileReport.ts`).
 *
 * Pure: the banner and Vault Health both render from these, and the tests pin
 * the wording. One line per kind, in a fixed order that puts the ones where the
 * user's own work moved somewhere first.
 */
import type { ReconcileItem, ReconcileKind } from "./sync/reconcileReport";
import { READ_ONLY_DETAIL } from "./sync/readOnlyRejections";
import { isNoteExt } from "./formats";
import { NOT_CREATOR_DETAIL, VIEW_ONLY_DELETE_DETAIL } from "./sync/deletePolicy";
import { SELF_REVOKED_DETAIL } from "./sync/reconcileReport";

export const RECONCILE_KIND_ORDER: readonly ReconcileKind[] = [
  "unsentRemoved",
  "deletedByTeammate",
  "keptLocally",
  "externalEditSaved",
  "conflictKeptServer",
  "selfRevoked",
  "restoredFromServer",
  "renamedConflict",
  "folderKept",
];

/** Short label for a kind, used in the Health list's first column. */
export const RECONCILE_KIND_LABEL: Record<ReconcileKind, string> = {
  deletedByTeammate: "Deleted by a teammate",
  keptLocally: "Kept on this computer",
  selfRevoked: "You removed your access",
  restoredFromServer: "Restored",
  renamedConflict: "Renamed",
  folderKept: "Folder kept",
  externalEditSaved: "Replaced",
  conflictKeptServer: "Teammate's version kept",
  unsentRemoved: "Unsent changes lost",
};

export interface ReconcileLine {
  kind: ReconcileKind;
  count: number;
  text: string;
}

function notes(n: number): string {
  return `${n.toLocaleString()} ${n === 1 ? "note" : "notes"}`;
}

/** The last path segment, so a line names a file rather than a long path. */
function base(path: string): string {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** Collapse repeats of the same (kind, doc or path): a retry that records the
 *  same outcome twice must not double a count. Keeps the latest record. */
export function dedupeReconcileItems(items: readonly ReconcileItem[]): ReconcileItem[] {
  const byKey = new Map<string, ReconcileItem>();
  for (const it of items) {
    const key = `${it.kind}\u0000${it.docId ?? it.path}`;
    byKey.delete(key);
    byKey.set(key, it);
  }
  return [...byKey.values()];
}

/** `keptLocally` wording for NOTES only. Two causes share this kind: access
 *  removed (D7), and a read-only note whose edit the server refused. The
 *  wording must not claim lost access for the second — the user can still
 *  read the note. */
function keptNotesLine(group: ReconcileItem[]): string {
  const n = group.length;
  const one = n === 1;
  const ro = group.filter((it) => it.detail === READ_ONLY_DETAIL).length;
  if (ro === 0) {
    return `${notes(n)} ${one ? "is" : "are"} only on this computer now: you no longer have access.`;
  }
  if (ro === n) {
    return `${notes(n)} ${one ? "is" : "are"} view only for you, so your ${one ? "change wasn't" : "changes weren't"} saved for the team.`;
  }
  return `${notes(n)} ${one ? "is" : "are"} only on this computer now: you no longer have access, or can only view ${one ? "it" : "them"}.`;
}

function lineFor(kind: ReconcileKind, group: ReconcileItem[]): string {
  const n = group.length;
  const one = n === 1;
  const items = group.every((it) => isNoteExt(it.path)) ? notes(n) : `${n.toLocaleString()} ${one ? "file" : "files"}`;
  switch (kind) {
    case "deletedByTeammate":
      return `${notes(n)} you changed while offline ${one ? "was" : "were"} deleted by a teammate, so your changes are gone too.`;
    case "restoredFromServer": {
      // A delete refused because a member may delete only what they created.
      const notMine = group.filter((it) => it.detail === NOT_CREATOR_DETAIL);
      if (notMine.length === n) {
        return one
          ? `${base(group[0].path)} came back: only the person who made it, or an admin, can delete it.`
          : `${notes(n)} came back: only the person who made them, or an admin, can delete them.`;
      }
      // A delete refused because this person can only view the note.
      if (group.every((it) => it.detail === VIEW_ONLY_DELETE_DETAIL)) {
        return one
          ? `${base(group[0].path)} came back: you can only view it, so you can't delete it.`
          : `${notes(n)} came back: you can only view them, so you can't delete them.`;
      }
      // Binaries are restored too (#215); call them files when any are.
      const what = group.every((it) => isNoteExt(it.path))
        ? notes(n)
        : `${n.toLocaleString()} ${one ? "file" : "files"}`;
      // Not "while offline": a delete made online that never reached the server
      // (refused, or raced the note's registration) lands here too.
      return `${what} you deleted didn't go through, so ${one ? "it came" : "they came"} back. Delete ${one ? "it" : "them"} again to remove ${one ? "it" : "them"} for everyone.`;
    }
    case "renamedConflict": {
      if (!group.every((it) => isNoteExt(it.path))) {
        const it = group[0];
        return one
          ? `Your team already has another file named ${base(it.path)}. Yours is now ${base(it.newPath ?? it.path)}, and both are kept.`
          : `${n.toLocaleString()} files were renamed because your team already has other files with those names. All of them are kept.`;
      }
      if (one) {
        const it = group[0];
        return `1 note was renamed because a teammate's note has the same name: ${base(it.path)} → ${base(it.newPath ?? it.path)}.`;
      }
      return `${notes(n)} were renamed because a teammate's notes have the same names.`;
    }
    case "keptLocally": {
      // A group can mix notes and binaries: describe each kind on its own, so a
      // read-only note's refused edit never inherits the binaries' "access was
      // removed" wording (or vice versa).
      const files = group.filter((it) => !isNoteExt(it.path)).length;
      const noteItems = group.filter((it) => isNoteExt(it.path));
      const parts: string[] = [];
      if (noteItems.length > 0) parts.push(keptNotesLine(noteItems));
      if (files > 0) {
        const oneFile = files === 1;
        parts.push(
          `${files.toLocaleString()} ${oneFile ? "file was" : "files were"} removed from this computer because you no longer have access.`,
        );
      }
      return parts.join(" ");
    }
    case "unsentRemoved": {
      const what = one ? base(group[0].path) : items;
      if (group.every((it) => it.detail === SELF_REVOKED_DETAIL)) {
        return `Changes to ${what} that weren't sent yet are gone: you removed your own access first.`;
      }
      return `Changes to ${what} that weren't sent yet are gone: your access was removed first.`;
    }
    case "selfRevoked":
      return `You removed your own access to ${items}; ${one ? "a copy stays" : "copies stay"} on this computer.`;
    case "externalEditSaved":
      return `${notes(n)} changed by another app while you were offline couldn't be combined with the team's. The team's ${one ? "version replaced it" : "versions replaced them"}.`;
    case "conflictKeptServer":
      return one
        ? `${base(group[0].path)}: a teammate's version was kept instead of yours.`
        : `${notes(n)}: a teammate's version was kept instead of yours.`;
    case "folderKept":
      return one
        ? `Folder ${base(group[0].path)} was kept because you added notes to it.`
        : `${n.toLocaleString()} folders were kept because you added notes to them.`;
  }
}

/** One line per kind present, in {@link RECONCILE_KIND_ORDER}. */
export function summarizeReconcile(items: readonly ReconcileItem[]): ReconcileLine[] {
  const groups = new Map<ReconcileKind, ReconcileItem[]>();
  for (const it of dedupeReconcileItems(items)) {
    const g = groups.get(it.kind);
    if (g) g.push(it);
    else groups.set(it.kind, [it]);
  }
  const out: ReconcileLine[] = [];
  for (const kind of RECONCILE_KIND_ORDER) {
    const g = groups.get(kind);
    if (g && g.length > 0) out.push({ kind, count: g.length, text: lineFor(kind, g) });
  }
  return out;
}
