// Two folders that traded names on this disk (`mv A t && mv B A && mv t B`,
// in Finder, a script or an AI). Both names still exist, so nothing vanished
// and the folder-move pairing never saw it: each note went over one by one,
// the folder ids stayed at their old names, and the sharing set on A now
// covered B's notes.
//
// Two kinds of evidence, per note the registry still maps under A:
// - the local index: file identity carries a note's id with its file
//   (`note_file_identity.rs`), so it names a place under B at the same sub-path;
// - its content: a note named alike in both folders keeps its row at its old
//   path (the path wins over identity), so there the evidence is the bytes:
//   the file at A's path no longer hashes to the note's disk base, and the one
//   at the same sub-path under B does. Twins with equal bytes say nothing.

import { pathKey } from "../pathIdentity";

export interface SwapFolder {
  id: string;
  path: string;
}

/** At least this share of a folder's located notes must sit in the other. */
export const SWAP_EVIDENCE = 0.8;
/** The longest ring the server takes in one step (`FOLDER_CYCLE_MAX`). */
export const SWAP_RING_MAX = 20;

export function findFolderRings(input: {
  /** Mapped folders still present on disk, listed on the server at that path. */
  folders: readonly SwapFolder[];
  /** The registry's mapping: where each note was when the two sides agreed. */
  notes: ReadonlyArray<{ relPath: string; docId: string }>;
  /** Where the local index says the note's file is now. */
  indexPathOf: (docId: string) => string | undefined;
  /** The note's disk base, and the indexed hash of a path (content evidence). */
  baseOf?: (docId: string) => string | undefined;
  shaAt?: (path: string) => string | undefined;
}): SwapFolder[][] {
  const under = (p: string, root: string) => pathKey(p).startsWith(pathKey(root) + "/");
  const byKey = new Map(input.folders.map((f) => [pathKey(f.path), f] as const));
  const tallies = new Map<string, Map<string, number>>();
  const locatedOf = new Map<string, number>();
  for (const f of input.folders) {
    const tally = new Map<string, number>();
    const vote = (q: string) => tally.set(q, (tally.get(q) ?? 0) + 1);
    let located = 0;
    for (const n of input.notes) {
      if (!under(n.relPath, f.path)) continue;
      const rest = n.relPath.slice(f.path.length);
      const now = input.indexPathOf(n.docId);
      if (now !== undefined && !under(now, f.path) && pathKey(now) !== pathKey(n.relPath)) {
        located++;
        if (pathKey(now).endsWith(pathKey(rest))) vote(pathKey(now.slice(0, now.length - rest.length)));
        continue;
      }
      const base = input.baseOf?.(n.docId);
      const home = input.shaAt?.(n.relPath);
      const elsewhere =
        base === undefined ? [] : input.folders.filter((g) => g.id !== f.id && input.shaAt?.(g.path + rest) === base);
      if (base !== undefined && home !== undefined && home !== base && elsewhere.length > 0) {
        // Its bytes sit under another folder at the same sub-path. Several
        // folders may hold equal bytes (a template): each gets the vote, and
        // only a pair that points at each other is ever swapped.
        located++;
        for (const g of elsewhere) vote(pathKey(g.path));
        continue;
      }
      // Still its own bytes at home while a twin elsewhere holds the same
      // ones: that says nothing either way.
      if (base !== undefined && home === base && elsewhere.length > 0) continue;
      if (now !== undefined || home !== undefined) located++;
    }
    if (located === 0) continue;
    tallies.set(f.id, tally);
    locatedOf.set(f.id, located);
  }
  const points = (f: SwapFolder, g: SwapFolder) =>
    (tallies.get(f.id)?.get(pathKey(g.path)) ?? 0) >= Math.ceil((locatedOf.get(f.id) ?? Infinity) * SWAP_EVIDENCE);
  // Each folder's best-evidenced new place (most votes first).
  const next = new Map<string, SwapFolder>();
  for (const f of input.folders) {
    const tally = tallies.get(f.id);
    if (!tally) continue;
    for (const [q] of [...tally.entries()].sort((x, y) => y[1] - x[1])) {
      const g = byKey.get(q);
      if (!g || g.id === f.id || !points(f, g) || under(f.path, g.path) || under(g.path, f.path)) continue;
      next.set(f.id, g);
      break;
    }
  }
  const rings: SwapFolder[][] = [];
  const used = new Set<string>();
  // Shallowest first: a moved parent carries its sub-folders, which then
  // match each other too and must not be moved back.
  const order = [...input.folders].sort((x, y) => x.path.split("/").length - y.path.split("/").length);
  for (const f of order) {
    if (used.has(f.id)) continue;
    const ring: SwapFolder[] = [f];
    let g = next.get(f.id);
    while (g && g.id !== f.id && !ring.some((r) => r.id === g!.id) && ring.length < SWAP_RING_MAX) {
      ring.push(g);
      g = next.get(g.id);
    }
    if (!g || g.id !== f.id || ring.length < 2 || ring.some((r) => used.has(r.id))) continue;
    const nested = (x: SwapFolder) =>
      ring.some((r) => r.id !== x.id && under(x.path, r.path)) ||
      rings.some((other) => other.some((r) => under(x.path, r.path) || under(r.path, x.path)));
    if (ring.some(nested)) continue;
    for (const r of ring) used.add(r.id);
    rings.push(ring);
  }
  return rings;
}

/** The two-folder rings of {@link findFolderRings}. */
export function findFolderSwaps(input: Parameters<typeof findFolderRings>[0]): Array<{ a: SwapFolder; b: SwapFolder }> {
  return findFolderRings(input)
    .filter((r) => r.length === 2)
    .map(([a, b]) => ({ a: a!, b: b! }));
}
