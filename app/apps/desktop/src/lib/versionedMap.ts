// SPDX-License-Identifier: Apache-2.0

let seq = 0;

/**
 * A Map that carries a number which changes on every mutation (unique across
 * all VersionedMaps, so a replaced map never repeats an old number). Lets a
 * reader that derives something expensive from the map (the sidebar's sorted
 * list of 270,000 folder paths, on every store write) redo it only when the map
 * actually moved.
 */
export class VersionedMap<K, V> extends Map<K, V> {
  version = ++seq;

  override set(key: K, value: V): this {
    super.set(key, value);
    this.version = ++seq;
    return this;
  }

  override delete(key: K): boolean {
    const gone = super.delete(key);
    if (gone) this.version = ++seq;
    return gone;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.version = ++seq;
  }
}
