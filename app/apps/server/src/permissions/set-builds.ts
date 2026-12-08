// SPDX-License-Identifier: Apache-2.0
/**
 * How "the notes and files this person can read in this vault" is built when
 * many requests want it at once (2026-12 load test at ten times production).
 *
 * For a vault of 700k notes one such set is about 80 MB of ids and takes
 * seconds of database time. Every request built its own: a desktop paging
 * through `GET /api/notes` rebuilt it for each of its 144 pages, and a few
 * MCP searches at once ran the server out of memory. Three rules here, none of
 * which hands anyone an answer older than the last change they could have
 * heard about:
 *
 *  1. **Join a build that is running.** Two requests for the same person and
 *     vault that arrive together share one build, as long as no access or
 *     structure change was announced since it started reading
 *     ({@link vaultSetGeneration}). A build still waiting for a slot has read
 *     nothing yet, so joining it is as fresh as starting one.
 *  2. **Bound how many run at once** ({@link SET_BUILD_SLOTS}), so these
 *     builds can never take every database connection and every byte of heap
 *     while cheap requests queue behind them. Only builds on the shared pool
 *     wait for a slot: a caller inside a transaction already holds a
 *     connection, and making it wait could deadlock.
 *  3. **A paged listing reuses its first page's set** ({@link forListingPage}).
 *     A listing is already a snapshot taken when its first page was asked for
 *     (the desktop dates it from then: `serverRevokedAt`), and its later pages
 *     keep that set only while nothing was announced in between and for at
 *     most {@link LISTING_SET_TTL_MS}. The first page always builds afresh.
 *
 * Every announcement that makes apps re-read a vault (`acl-changed`,
 * `registry-changed`, `member-removed`; sent or received) moves the vault's
 * generation first, so an app that heard about a change never gets a set
 * built before it.
 */

/** Builds allowed at once; the pool has `PG_POOL_MAX` (30) connections. */
export const SET_BUILD_SLOTS = 6;
/** A running build is joined only this soon after it started reading. */
export const JOIN_WINDOW_MS = 2_000;
/** How long a paged listing may keep using its first page's set. */
export const LISTING_SET_TTL_MS = 60_000;
/** Paged listings remembered at once (each can be tens of MB on a huge vault). */
const LISTING_SET_MAX = 16;

const generations = new Map<string, number>();

/** Moves whenever an access or structure change is announced for the vault. */
export function vaultSetGeneration(vaultId: string): number {
  return generations.get(vaultId) ?? 0;
}

/** Called before every announcement (and on receiving one) for the vault. */
export function bumpVaultSetGeneration(vaultId: string): void {
  generations.set(vaultId, vaultSetGeneration(vaultId) + 1);
  for (const [key, entry] of listingSets) if (entry.vaultId === vaultId) listingSets.delete(key);
}

let free = SET_BUILD_SLOTS;
const waiters: Array<() => void> = [];

async function withSlot<T>(run: () => Promise<T>): Promise<T> {
  if (free > 0) free--;
  else await new Promise<void>((resolve) => waiters.push(resolve));
  try {
    return await run();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else free++;
  }
}

interface Running {
  generation: number;
  /** When it got its slot and began reading; null while it waits. */
  startedAt: number | null;
  value: Promise<Set<string>>;
}
const running = new Map<string, Running>();

/**
 * Rule 1 and 2. `pooled` is false for a caller holding its own connection:
 * it neither joins nor waits (a transaction must read its own snapshot).
 */
export function buildSet(
  key: string,
  vaultId: string,
  pooled: boolean,
  build: () => Promise<Set<string>>,
  now: () => number = Date.now,
): Promise<Set<string>> {
  if (!pooled) return build();
  const generation = vaultSetGeneration(vaultId);
  const hit = running.get(key);
  if (
    hit &&
    hit.generation === generation &&
    (hit.startedAt === null || now() - hit.startedAt <= JOIN_WINDOW_MS)
  ) {
    return hit.value;
  }
  const entry: Running = { generation, startedAt: null, value: undefined as unknown as Promise<Set<string>> };
  entry.value = withSlot(async () => {
    entry.startedAt = now();
    return build();
  });
  running.set(key, entry);
  const done = () => {
    if (running.get(key) === entry) running.delete(key);
  };
  entry.value.then(done, done);
  return entry.value;
}

interface ListingSet {
  vaultId: string;
  generation: number;
  builtAt: number;
  value: unknown;
}
const listingSets = new Map<string, ListingSet>();

/**
 * Rule 3: the set (or folder visibility) for one page of a paged listing. `firstPage` builds afresh
 * and remembers it; a later page reuses it while the vault's generation is the
 * one the first page saw and it is younger than {@link LISTING_SET_TTL_MS}.
 */
export async function forListingPage<T>(
  key: string,
  vaultId: string,
  firstPage: boolean,
  build: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const generation = vaultSetGeneration(vaultId);
  if (!firstPage) {
    const hit = listingSets.get(key);
    if (hit && hit.generation === generation && now() - hit.builtAt <= LISTING_SET_TTL_MS) return hit.value as T;
  }
  const builtAt = now();
  const value = await build();
  // Remembered only if nothing was announced while it was being built.
  if (vaultSetGeneration(vaultId) === generation) {
    listingSets.delete(key);
    listingSets.set(key, { vaultId, generation, builtAt, value });
    while (listingSets.size > LISTING_SET_MAX) listingSets.delete(listingSets.keys().next().value as string);
  }
  return value;
}

/** Tests only. */
export function resetSetBuilds(): void {
  generations.clear();
  running.clear();
  listingSets.clear();
}
