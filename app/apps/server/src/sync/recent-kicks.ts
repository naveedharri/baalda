// SPDX-License-Identifier: Apache-2.0
//
// A kick closes the sockets a note has open. One still being let in at that
// moment (its access was read, its note is loading) isn't in that list and
// would open with the access it had before. So kicks are remembered for a
// while, and a socket that finds one newer than its own start is closed: it
// reconnects and is judged again.

/** Kicks kept. Past this the oldest go, and a socket older than those counts as kicked. */
const MAX_KEPT = 50_000;

let seq = 0;
let forgotten = 0;
const kicks = new Map<string, number>();

function note(key: string): void {
  kicks.delete(key); // to the end: the map is in order of the newest kick
  kicks.set(key, ++seq);
  if (kicks.size > MAX_KEPT) {
    const [oldest, at] = kicks.entries().next().value as [string, number];
    kicks.delete(oldest);
    forgotten = at;
  }
}

export const kickedDoc = (documentName: string): void => note(`doc:${documentName}`);
export const kickedUser = (userId: string): void => note(`user:${userId}`);

/** Where a socket stands when it starts being let in. */
export const kickMark = (): number => seq;

/** Was this note or person kicked since `mark`? */
export function kickedSince(mark: number, documentName: string, userId: string | undefined): boolean {
  if (mark < forgotten) return true;
  if ((kicks.get(`doc:${documentName}`) ?? 0) > mark) return true;
  return userId !== undefined && (kicks.get(`user:${userId}`) ?? 0) > mark;
}
