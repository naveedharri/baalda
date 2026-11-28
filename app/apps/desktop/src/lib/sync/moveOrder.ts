// Order a set of moves so none lands on a path another still has to leave,
// breaking cycles (a swap: A→B while B→A) through a temporary name.
//
// Rust refuses a rename onto an existing path, so the order is what lets a
// teammate's folder swap land here: each note or file whose twin is still in
// the way waits; a cycle sends one of them to `temp(move)` first, and its
// last step (temp → its real target) waits for the target to be vacated
// like any other move.

import { pathKey } from "../pathIdentity";

export function orderMoves<T extends { from: string; to: string }>(
  moves: readonly T[],
  temp: (move: T) => string,
): T[] {
  const out: T[] = [];
  const waiting = moves.filter((m) => pathKey(m.from) !== pathKey(m.to));
  out.push(...moves.filter((m) => pathKey(m.from) === pathKey(m.to)));
  let broken = 0;
  while (waiting.length > 0) {
    const i = waiting.findIndex((r) => !waiting.some((q) => q !== r && pathKey(q.from) === pathKey(r.to)));
    if (i >= 0) {
      out.push(waiting.splice(i, 1)[0]);
      continue;
    }
    // Everything left waits on another: a cycle. One move steps aside.
    if (broken++ > moves.length) break; // cannot happen; never loop forever
    const r = waiting.shift()!;
    const t = temp(r);
    out.push({ ...r, to: t });
    waiting.push({ ...r, from: t });
  }
  return out;
}

/** A sibling name for a note or file stepping aside in a swap:
 *  `dir/readme (moving 1a2b3c).md`. */
export function swapTempPath(path: string, id: string): string {
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${dir}${stem} (moving ${id.replace(/[^A-Za-z0-9]/g, "").slice(0, 6)})${ext}`;
}
