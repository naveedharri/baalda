// diff-match-patch helpers for the bridge. We diff the CRDT's *current*
// serialization against the incoming file text and replay the result as
// Y.Text insert/delete ops, so concurrent edits merge as operations rather
// than being clobbered by a blind overwrite (spec 03 §5).

import { diff_match_patch, DIFF_DELETE, DIFF_EQUAL, DIFF_INSERT } from "diff-match-patch";
import * as Y from "yjs";

export type Diff = [number, string];

/** Places a piece of one text may sit in the other before the search for a
 *  shared half is skipped: in very repetitive text it compares the whole text
 *  at every one of them, and the library's own time limit does not cover it. */
const MAX_HALF_MATCH_PLACES = 64;

/** The longest end of `a` that `b` starts with, in time in line with their
 *  length: every step either moves on in `a` or falls back in `b`. */
export function commonOverlap(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  // `fall[i]`: the longest start of `b` that also ends at `b[i]`, short of all of it.
  const fall = new Uint32Array(n);
  for (let i = 1, k = 0; i < n; i++) {
    const c = b.charCodeAt(i);
    while (k > 0 && c !== b.charCodeAt(k)) k = fall[k - 1];
    if (c === b.charCodeAt(k)) k++;
    fall[i] = k;
  }
  let k = 0;
  for (let i = a.length - n; i < a.length; i++) {
    const c = a.charCodeAt(i);
    while (k > 0 && c !== b.charCodeAt(k)) k = fall[k - 1];
    if (c === b.charCodeAt(k)) k++;
  }
  return k;
}

class BoundedDiff extends diff_match_patch {
  /** The library's own search starts over at every possible length, outside its
   *  time limit: seconds on very repetitive text. Same answer, one pass. */
  diff_commonOverlap_(a: string, b: string): number {
    return commonOverlap(a, b);
  }

  diff_halfMatch_(a: string, b: string): string[] {
    const none = null as unknown as string[]; // the library's own "no match"
    const long = a.length > b.length ? a : b;
    const short = a.length > b.length ? b : a;
    if (long.length < 4 || short.length * 2 < long.length) return none;
    for (const start of [Math.ceil(long.length / 4), Math.ceil(long.length / 2)]) {
      const seed = long.substring(start, start + Math.floor(long.length / 4));
      let places = 0;
      for (let at = short.indexOf(seed); at !== -1; at = short.indexOf(seed, at + 1)) {
        if (++places > MAX_HALF_MATCH_PLACES) return none;
      }
    }
    return super.diff_halfMatch_(a, b);
  }
}

/** Minimal char-level diff from `oldText` to `newText`. */
export function computeDiff(oldText: string, newText: string): Diff[] {
  const dmp = new BoundedDiff();
  return dmp.diff_main(oldText, newText) as Diff[];
}

/**
 * Fraction of content that churns in this diff, relative to the combined size
 * of both versions. ~1.0 for a whole-file rewrite, ~0 for a tiny edit.
 */
export function changeRatio(diffs: Diff[], oldLen: number, newLen: number): number {
  let changed = 0;
  for (const [op, data] of diffs) {
    if (op !== DIFF_EQUAL) changed += data.length;
  }
  const base = oldLen + newLen;
  return base === 0 ? 0 : changed / base;
}

/**
 * Apply a diff to a Y.Text as insert/delete ops. Indices are UTF-16 code units,
 * which is exactly how both diff-match-patch and Y.Text count, so unicode /
 * surrogate pairs round-trip faithfully. Must be called inside `doc.transact`.
 */
export function applyDiff(text: Y.Text, diffs: Diff[]): void {
  let index = 0;
  for (const [op, data] of diffs) {
    if (op === DIFF_EQUAL) {
      index += data.length;
    } else if (op === DIFF_DELETE) {
      text.delete(index, data.length);
    } else {
      // DIFF_INSERT
      text.insert(index, data);
      index += data.length;
    }
  }
}

/** Shortest pull insertion stripped from a disk hunk that merely CONTAINS it
 *  (an exact whole-hunk match is always stripped). Shorter fragments are too
 *  likely to be a coincidental part of a genuine external edit. */
const MIN_STRIPPED_PULL_INSERT = 8;

/**
 * Remove from a pre-pull → file diff the text the pull already delivered.
 *
 * `preToFile` is diffed against the doc as it was BEFORE the pull. When the
 * file already holds the server's newer text, every peer insertion shows up
 * here as an insert of its own, and applying it would type the peer's text a
 * second time under this device's client id. So:
 *  - `liveToFile` has no inserts ⇒ the file brings nothing the live doc lacks:
 *    keep only the deletions (deleting an item twice is harmless in a CRDT);
 *  - otherwise strip each pull insertion (`preToLive`'s inserts) out of the
 *    insert hunk that carries it, keeping the genuinely new bytes.
 * A diff with nothing of the pull in it is returned as it was.
 */
export function withoutPullInsertions(
  preToFile: Diff[],
  preToLive: Diff[],
  liveToFile: Diff[],
): Diff[] {
  if (!liveToFile.some(([op]) => op === DIFF_INSERT)) {
    return preToFile.filter(([op]) => op !== DIFF_INSERT);
  }
  const pulled = preToLive.filter(([op]) => op === DIFF_INSERT).map(([, t]) => t);
  if (pulled.length === 0) return preToFile;
  const out: Diff[] = [];
  for (const [op, data] of preToFile) {
    if (op !== DIFF_INSERT) {
      out.push([op, data]);
      continue;
    }
    let rest = data;
    for (let i = 0; i < pulled.length && rest.length > 0; i++) {
      const s = pulled[i];
      if (s.length === 0) continue;
      if (s !== rest && s.length < MIN_STRIPPED_PULL_INSERT) continue;
      const at = rest.indexOf(s);
      if (at < 0) continue;
      rest = rest.slice(0, at) + rest.slice(at + s.length);
      pulled[i] = ""; // each pull insertion is consumed once
    }
    if (rest.length > 0) out.push([DIFF_INSERT, rest]);
  }
  return out;
}

/**
 * What `base` → `file` changed, as a diff to apply to `live` (which moved on
 * from `base` in its own way): a plain-text three-way merge, for when the doc
 * state that read `base` is not known. Text only `live` has is never deleted.
 */
export function rebaseDiff(base: string, live: string, file: string): Diff[] {
  // Stretches of `base` still in `live`: [start in base, start in live, length].
  const kept: [number, number, number][] = [];
  let b = 0;
  let l = 0;
  for (const [op, data] of computeDiff(base, live)) {
    if (op === DIFF_EQUAL) kept.push([b, l, data.length]);
    if (op !== DIFF_INSERT) b += data.length;
    if (op !== DIFF_DELETE) l += data.length;
  }
  const out: Diff[] = [];
  let done = 0; // how much of `live` is in `out`
  const upTo = (at: number) => {
    if (at > done) out.push([DIFF_EQUAL, live.slice(done, at)]);
    done = Math.max(done, at);
  };
  let i = 0;
  b = 0;
  const changes = withoutPullInsertions(
    computeDiff(base, file),
    computeDiff(base, live),
    computeDiff(live, file),
  );
  for (const [op, data] of changes) {
    if (op === DIFF_INSERT) {
      // Right after the last text before it that `live` still has.
      while (i + 1 < kept.length && kept[i + 1][0] < b) i++;
      const k = kept[i];
      if (k && k[0] < b) upTo(k[1] + Math.min(b - k[0], k[2]));
      out.push([DIFF_INSERT, data]);
      continue;
    }
    const end = b + data.length;
    if (op === DIFF_DELETE) {
      for (let j = i; j < kept.length && kept[j][0] < end; j++) {
        const [kb, kl, len] = kept[j];
        const from = Math.max(b, kb);
        const to = Math.min(end, kb + len);
        if (from >= to) continue;
        upTo(kl + from - kb);
        out.push([DIFF_DELETE, live.slice(done, kl + to - kb)]);
        done = kl + to - kb;
      }
    }
    b = end;
  }
  upTo(live.length);
  return out;
}

/** Ids of file edits start here, past every id Yjs picks itself (32 bits). */
export const FILE_EDIT_IDS = 2 ** 32;

/** Name `parts` with 52 bits (cyrb53). Not a secret, only a name. */
function nameOf(parts: readonly string[]): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (const s of parts) {
    for (let i = 0; i <= s.length; i++) {
      const c = i < s.length ? s.charCodeAt(i) : 0x1ffff; // where each part ends counts too
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }
  }
  const x = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  const y = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return FILE_EDIT_IDS + (((y >>> 0) & 0x7ffff) * 2 ** 32 + (x >>> 0));
}

/**
 * Apply what a FILE changed to `doc` as operations every copy of Baalda that
 * reads the same change from the same place makes identically: the client id is
 * named after what is inserted and between which characters. Two apps on one
 * folder, or a folder that OneDrive or iCloud also copies, take one edit in
 * twice; under random ids both stayed, each copy wrote the doubled text back to
 * the file, and the note grew. Same ids and same content merge into one.
 *
 * The id is only ever used with exactly these operations, so reusing it is safe:
 * a doc that already holds them takes only the deletions. Returns the id, or
 * null when nothing was inserted.
 */
export function applyFileDiff(doc: Y.Doc, diffs: Diff[], origin: unknown): number | null {
  const name = "content";
  let id: number | null = null;
  if (diffs.some(([op]) => op === DIFF_INSERT)) {
    const trial = new Y.Doc();
    Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(trial);
    const mine = trial.clientID;
    trial.transact(() => applyDiff(trial.getText(name), diffs));
    const at = (o: { client: number; clock: number } | null | undefined) =>
      o ? `${o.client === mine ? "self" : o.client}:${o.clock}` : "-";
    const parts: string[] = [];
    for (const s of Y.decodeUpdate(Y.encodeStateAsUpdate(trial, before)).structs) {
      if (!(s instanceof Y.Item) || s.id.client !== mine) continue;
      parts.push(at(s.origin as never), at(s.rightOrigin as never), (s.content as { str?: string }).str ?? "");
    }
    trial.destroy();
    id = nameOf(parts);
  }
  const own = doc.clientID;
  // Already in: this change was taken in before, here or by the other copy.
  const known = id !== null && Y.getState(doc.store, id) > 0;
  const todo = known ? diffs.filter(([op]) => op !== DIFF_INSERT) : diffs;
  if (id !== null) doc.clientID = id;
  try {
    doc.transact(() => applyDiff(doc.getText(name), todo), origin);
  } finally {
    doc.clientID = own;
  }
  return known ? null : id;
}

/** Delete every character `client` typed into `doc` that is still there. */
export function dropInsertsOf(doc: Y.Doc, client: number, origin: unknown): void {
  const text = doc.getText("content");
  const runs: [number, number][] = [];
  let at = 0;
  for (let it = text._start; it; it = it.right) {
    if (it.deleted || !it.countable) continue;
    if (it.id.client === client) runs.push([at, it.length]);
    at += it.length;
  }
  if (runs.length === 0) return;
  doc.transact(() => {
    for (const [from, len] of runs.reverse()) text.delete(from, len);
  }, origin);
}

/** The ids of file edits in `update`. */
export function fileEditIds(update: Uint8Array): number[] {
  return [...Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update)).keys()].filter((c) => c >= FILE_EDIT_IDS);
}
