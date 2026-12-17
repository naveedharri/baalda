import { describe, expect, it } from "vitest";
import { VersionedMap } from "../versionedMap";

// The sidebar rebuilds its folder list only when this number moves, so it must
// move on EVERY change of the contents (several seeds of random operations).
describe("VersionedMap", () => {
  for (const seed of [1, 7, 42]) {
    it(`changes its version whenever its contents change (seed ${seed})`, () => {
      let s = seed;
      const rnd = (n: number) => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) % n;
      let m = new VersionedMap<string, string>();
      const seen = new Set<number>([m.version]);
      for (let i = 0; i < 2000; i++) {
        const before = JSON.stringify([...m]);
        const v = m.version;
        const op = rnd(10);
        if (op < 5) m.set("k" + rnd(30), "v" + rnd(3));
        else if (op < 8) m.delete("k" + rnd(30));
        else if (op < 9) m.clear();
        else m = new VersionedMap(m); // a reassignment (a rename remap)
        if (JSON.stringify([...m]) !== before) expect(m.version).not.toBe(v);
        if (m.version !== v) {
          expect(seen.has(m.version)).toBe(false); // never an old number again
          seen.add(m.version);
        }
      }
    });
  }
});
