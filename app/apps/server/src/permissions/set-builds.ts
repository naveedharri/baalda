import { randomUUID } from "node:crypto";
import type { PubSub } from "../sync/pubsub.js";
// SPDX-License-Identifier: Apache-2.0
/**
 * How "the notes and files this person can read in this vault" is built when
 * many requests want it at once.
 *
 * For a big vault one such set is a lot of ids and database time. Every
 * request built its own: a desktop paging through `GET /api/notes` rebuilt it
 * for each of its pages. Three rules here, none of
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

/** Called before every announcement for the vault: here, and on every other
 *  server instance (`connectSetGenerations`), so a listing paged on another
 *  instance never keeps a set from before an access change it was not told of. */
export function bumpVaultSetGeneration(vaultId: string): void {
  bumpVaultSetGenerationHere(vaultId);
  tellPeers?.(vaultId);
}

/** The same, on this instance only: for an announcement another instance made
 *  (it has already told the rest). */
export function bumpVaultSetGenerationHere(vaultId: string): void {
  generations.set(vaultId, vaultSetGeneration(vaultId) + 1);
  for (const [key, entry] of listingSets) if (entry.vaultId === vaultId) listingSets.delete(key);
}

export const SET_GENERATION_TOPIC = "set-generation";
let tellPeers: ((vaultId: string) => void) | null = null;

/** Joins this instance to every other one's announcements (index.ts, once). */
export async function connectSetGenerations(
  pubsub: PubSub,
  onPeerChange: (vaultId: string) => void = () => {},
): Promise<void> {
  const instanceId = randomUUID();
  await pubsub.subscribe(SET_GENERATION_TOPIC, (payload) => {
    try {
      const m = JSON.parse(new TextDecoder().decode(payload)) as { from?: string; vaultId?: unknown };
      if (m.from !== instanceId && typeof m.vaultId === "string") {
        bumpVaultSetGenerationHere(m.vaultId);
        onPeerChange(m.vaultId);
      }
    } catch {
      // A malformed message changes nothing.
    }
  });
  tellPeers = (vaultId) => {
    void pubsub
      .publish(SET_GENERATION_TOPIC, new TextEncoder().encode(JSON.stringify({ from: instanceId, vaultId })))
      .catch((err) => console.error("[sets] telling other instances failed:", err));
  };
}

/** Tests only. */
export function __disconnectSetGenerations(): void {
  tellPeers = null;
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
  /** Which store this is, so a timer can name it without holding the set. */
  id: number;
  vaultId: string;
  generation: number;
  builtAt: number;
  value: unknown;
}
const listingSets = new Map<string, ListingSet>();
let lastListingId = 0;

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
    const id = ++lastListingId;
    listingSets.delete(key);
    listingSets.set(key, { id, vaultId, generation, builtAt, value });
    while (listingSets.size > LISTING_SET_MAX) listingSets.delete(listingSets.keys().next().value as string);
    // Let go of it once no page may use it: kept until pushed out, sixteen
    // sets of a large vault's ids sat in memory long after their listings
    // ended. The timer names the set by key and id only: holding the set
    // itself kept every pushed-out one alive for its whole minute.
    const expire = setTimeout(() => {
      if (listingSets.get(key)?.id === id) listingSets.delete(key);
    }, LISTING_SET_TTL_MS + 1_000);
    expire.unref?.();
  }
  return value;
}

/**
 * The set a paged listing of this vault built moments ago, if it still stands
 * (same generation, inside {@link LISTING_SET_TTL_MS}): for a request that
 * belongs to the same pass of the same app. A desktop's pull lists the notes
 * (paged) and then asks for the files in one unpaged request, which used to
 * build the identical set a second time, on every pull of every device (on a
 * large vault: seconds and tens of MB each). Undefined when there is none, and
 * the caller builds its own.
 */
export function recentListingSet<T>(key: string, vaultId: string, now: () => number = Date.now): T | undefined {
  const hit = listingSets.get(key);
  if (!hit || hit.vaultId !== vaultId) return undefined;
  if (hit.generation !== vaultSetGeneration(vaultId) || now() - hit.builtAt > LISTING_SET_TTL_MS) return undefined;
  return hit.value as T;
}

/** Tests only: how many paged listings' sets are held. */
export function listingSetsHeld(): number {
  return listingSets.size;
}

/** Tests only. */
export function resetSetBuilds(): void {
  generations.clear();
  running.clear();
  listingSets.clear();
}
