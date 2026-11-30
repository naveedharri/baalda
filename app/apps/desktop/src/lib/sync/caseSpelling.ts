// Capitals-only renames (and Unicode-form-only ones count as no change).
//
// Paths compare case-insensitively everywhere (#98), because on macOS and
// Windows `Notes` and `notes` are one directory. The cost was that a rename
// that only changed capitals never travelled: not from disk, not from the
// server. Neither side's spelling alone says who changed it: a folder two
// devices created as `CaseF` and `casef` disagrees forever without anyone
// renaming anything. So each item keeps the name BOTH sides last spelled the
// same way (`agreed`, its own last segment only, so a parent's capitals never
// hold its children), and acts only when exactly one side moved off it:
//
//   disk === agreed, server differs  → a teammate renamed it: rename on disk
//   server === agreed, disk differs  → renamed here: send it to the server
//   neither                          → never agreed (or both moved): leave it
//
// Never-agreed mismatches (old vaults, the #98 shape, two devices' folders)
// therefore stay exactly as they are, and a pass that acts settles: after it,
// both sides spell the item the same and the record follows.

import { pathKey } from "../pathIdentity";

export interface SpellingItem {
  id: string;
  /** Full path on this disk. */
  disk: string;
  /** Full path the server lists. */
  server: string;
}

export interface SpellingAction {
  kind: "folder" | "note";
  dir: "toDisk" | "toServer";
  id: string;
  /** The path being changed, on the side being changed. */
  from: string;
  /** Its new path on that side (only the last segment's spelling differs). */
  to: string;
}

const nfc = (s: string) => s.normalize("NFC");
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const nameOf = (p: string) => (p.includes("/") ? p.slice(p.lastIndexOf("/") + 1) : p);
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const depth = (p: string) => p.split("/").length;

function judge(
  kind: "folder" | "note",
  item: SpellingItem,
  agreed: Map<string, string>,
  refused: ReadonlySet<string>,
): SpellingAction | null {
  if (pathKey(parentOf(item.disk)) !== pathKey(parentOf(item.server))) return null; // a move, not a spelling
  const nd = nfc(nameOf(item.disk));
  const ns = nfc(nameOf(item.server));
  if (pathKey(nd) !== pathKey(ns)) return null; // a real rename: not ours
  if (nd === ns) {
    agreed.set(item.id, ns);
    return null;
  }
  const a = agreed.get(item.id);
  if (a === nd && !refused.has(`${item.id}\u0000${ns}`)) {
    return { kind, dir: "toDisk", id: item.id, from: item.disk, to: join(parentOf(item.disk), nameOf(item.server)) };
  }
  if (a === ns && !refused.has(`${item.id}\u0000${nd}`)) {
    return { kind, dir: "toServer", id: item.id, from: item.server, to: join(parentOf(item.server), nameOf(item.disk)) };
  }
  return null;
}

/**
 * Plan one pass. Folders first, shallowest first, and only one depth per pass
 * (a deeper folder's or a note's path is only known once its parent's
 * spelling settled); `more` says another pass is owed. `agreed` is the
 * updated record (entries for items not seen are kept).
 */
export function planSpellings(input: {
  folders: readonly SpellingItem[];
  notes: readonly SpellingItem[];
  agreed: ReadonlyMap<string, string>;
  /** `id\u0000name` the server refused (pushes) or the disk refused (renames
   *  here) this session: not tried again until the next launch. */
  refused?: ReadonlySet<string>;
}): { actions: SpellingAction[]; agreed: Map<string, string>; more: boolean } {
  const agreed = new Map(input.agreed);
  const refused = input.refused ?? new Set<string>();
  const folderActions: SpellingAction[] = [];
  for (const f of [...input.folders].sort((a, b) => depth(a.disk) - depth(b.disk))) {
    const act = judge("folder", f, agreed, refused);
    if (act) folderActions.push(act);
  }
  const noteActions: SpellingAction[] = [];
  for (const n of input.notes) {
    const act = judge("note", n, agreed, refused);
    if (act) noteActions.push(act);
  }
  if (folderActions.length > 0) {
    const top = Math.min(...folderActions.map((a) => depth(a.from)));
    const now = folderActions.filter((a) => depth(a.from) === top);
    return { actions: now, agreed, more: folderActions.length > now.length || noteActions.length > 0 };
  }
  return { actions: noteActions, agreed, more: false };
}
