// SPDX-License-Identifier: Apache-2.0
import type pg from "pg";
import type { SearchPlace } from "./search-pages.js";

type Queryable = Pick<pg.Pool, "query">;

/** Where a later page of one kind (notes, or files) starts: everything scoring
 *  lower, and of the equal scores all, none, or those after an id. */
export interface KindBound {
  score: number;
  tie: "all" | "none" | { id: string };
}

/** Notes come before files at one score. */
export function kindBound(after: SearchPlace | undefined, kind: "note" | "file"): KindBound | undefined {
  if (!after) return undefined;
  if (after.kind === kind) return { score: after.score, tie: { id: after.id } };
  return { score: after.score, tie: kind === "file" ? "all" : "none" };
}

/** Does this score come after the place? Null: an equal score, so its id decides. */
export function isPast(b: KindBound, score: number): boolean | null {
  if (score !== b.score) return score > 0 && score < b.score;
  return b.tie === "all" ? true : b.tie === "none" ? false : null;
}

/** The scored items after the place. Ids are compared by the database, whose
 *  order for text is not JavaScript's. */
export async function pastBound(
  db: Queryable,
  b: KindBound | undefined,
  scored: ReadonlyMap<string, number>,
): Promise<ReadonlyMap<string, number>> {
  if (!b) return scored;
  const tied = [...scored].filter(([, s]) => isPast(b, s) === null).map(([id]) => id);
  const past = new Set<string>();
  if (tied.length > 0 && typeof b.tie === "object") {
    const { rows } = await db.query<{ id: string }>("SELECT x AS id FROM unnest($1::text[]) AS x WHERE x > $2", [tied, b.tie.id]);
    for (const r of rows) past.add(r.id);
  }
  return new Map([...scored].filter(([id, s]) => isPast(b, s) ?? past.has(id)));
}
