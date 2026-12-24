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
  interface Step { move: T; from: string; to: string; done: boolean }
  const steps: Step[] = [];
  for (const move of moves) {
    const from = pathKey(move.from);
    const to = pathKey(move.to);
    if (from === to) out.push(move);
    else steps.push({ move, from, to, done: false });
  }
  /** How many moves still have to leave a path, and who waits for it. */
  const leaving = new Map<string, number>();
  const waiting = new Map<string, Step[]>();
  const ready: Step[] = [];
  for (const s of steps) leaving.set(s.from, (leaving.get(s.from) ?? 0) + 1);
  const place = (s: Step): void => {
    if (!leaving.get(s.to)) {
      ready.push(s);
      return;
    }
    const line = waiting.get(s.to);
    if (line) line.push(s);
    else waiting.set(s.to, [s]);
  };
  const vacate = (from: string): void => {
    const left = (leaving.get(from) ?? 1) - 1;
    leaving.set(from, left);
    if (left > 0) return;
    ready.push(...(waiting.get(from) ?? []));
    waiting.delete(from);
  };
  for (const s of steps) place(s);
  let next = 0;
  for (let r = 0; ; ) {
    if (r < ready.length) {
      const s = ready[r++];
      s.done = true;
      out.push(s.move);
      vacate(s.from);
      continue;
    }
    // Everything left waits on another: a cycle. One move steps aside.
    while (next < steps.length && steps[next].done) next++;
    if (next === steps.length) return out;
    const s = steps[next++];
    const aside = temp(s.move);
    s.done = true;
    out.push({ ...s.move, to: aside });
    const rest: Step = { move: { ...s.move, from: aside }, from: pathKey(aside), to: s.to, done: false };
    // It waits in its old place in line, now from its temporary name.
    const line = waiting.get(s.to)!;
    line[line.indexOf(s)] = rest;
    leaving.set(rest.from, (leaving.get(rest.from) ?? 0) + 1);
    vacate(s.from);
  }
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
