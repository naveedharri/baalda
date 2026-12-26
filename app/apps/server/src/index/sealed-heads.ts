// SPDX-License-Identifier: Apache-2.0
//
// Recently searched vocabularies, kept in memory exactly as they are stored: sealed.
//
// Every search reads the vocabulary of each of the vault's segments, and on a large
// vault that is most of what the search costs. They change only when a segment is
// written, so one search after another read the same bytes from disk again. Nothing
// here can be read without the vault's key, which each search still brings itself, and
// a search only uses an entry after its own look at the table says that very row is
// still the stored one (`version` is the transaction that wrote it).

/** One segment as stored. */
export interface SealedHead {
  docs: number;
  ids: string;
  head: Buffer;
}

interface Entry extends SealedHead {
  version: string;
  bytes: number;
  usedAt: number;
}

/** All of them together never hold more than this. */
export const SEALED_HEADS_MAX_BYTES = 96 * 1024 * 1024;
/** Let go once nobody searched with it for this long. */
export const SEALED_HEADS_IDLE_MS = 10 * 60_000;

export class SealedHeads {
  private readonly entries = new Map<string, Entry>();
  private held = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly maxBytes = SEALED_HEADS_MAX_BYTES,
    private readonly now: () => number = Date.now,
  ) {}

  static key(vaultId: string, kind: string, seg: number): string {
    return `${vaultId}\u0000${kind}\u0000${seg}`;
  }

  /** The segment, when the kept copy is the row the caller just saw. */
  get(key: string, version: string): SealedHead | null {
    const e = this.entries.get(key);
    if (!e) return null;
    if (e.version !== version) {
      this.drop(key);
      return null;
    }
    e.usedAt = this.now();
    // Last used, last to go.
    this.entries.delete(key);
    this.entries.set(key, e);
    return e;
  }

  /**
   * Keep one. Room is made only by letting go of segments no search used since
   * `searchStartedAt`: a vault with more than fits would otherwise push out its own
   * segments one after the other and find none of them the next time.
   */
  put(key: string, version: string, value: SealedHead, searchStartedAt: number): void {
    this.drop(key);
    const bytes = value.head.length + value.ids.length;
    if (bytes > this.maxBytes) return;
    for (const [k, e] of this.entries) {
      if (this.held + bytes <= this.maxBytes) break;
      if (e.usedAt >= searchStartedAt) return;
      this.drop(k);
    }
    this.entries.set(key, { ...value, version, bytes, usedAt: this.now() });
    this.held += bytes;
    this.timer ??= setTimeout(() => this.dropIdle(), SEALED_HEADS_IDLE_MS).unref();
  }

  /** Bytes held now. */
  get size(): number {
    return this.held;
  }

  dropIdle(): void {
    this.timer = null;
    for (const [k, e] of this.entries) if (this.now() - e.usedAt >= SEALED_HEADS_IDLE_MS) this.drop(k);
    if (this.entries.size > 0) this.timer = setTimeout(() => this.dropIdle(), SEALED_HEADS_IDLE_MS / 2).unref();
  }

  private drop(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.held -= e.bytes;
    this.entries.delete(key);
  }
}
