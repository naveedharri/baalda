import { describe, expect, it } from "vitest";
import { orderMoves, swapTempPath } from "../moveOrder";

const t = (m: { from: string; id: string }) => swapTempPath(m.from, m.id);
const apply = (start: Record<string, string>, moves: Array<{ from: string; to: string }>) => {
  const disk = new Map(Object.entries(start));
  for (const m of moves) {
    if (!disk.has(m.from)) throw new Error("missing " + m.from);
    if (disk.has(m.to)) throw new Error("occupied " + m.to);
    disk.set(m.to, disk.get(m.from)!);
    disk.delete(m.from);
  }
  return Object.fromEntries([...disk].sort());
};

describe("orderMoves", () => {
  it("a swap of two same-named notes goes through one temporary name and lands both", () => {
    const moves = [
      { id: "a1", from: "A/readme.md", to: "B/readme.md" },
      { id: "b1", from: "B/readme.md", to: "A/readme.md" },
    ];
    const ordered = orderMoves(moves, t);
    expect(ordered).toHaveLength(3);
    expect(apply({ "A/readme.md": "alpha", "B/readme.md": "beta" }, ordered)).toEqual({ "A/readme.md": "beta", "B/readme.md": "alpha" });
  });
  it("chains vacate first and need no temporary name", () => {
    const moves = [
      { id: "1", from: "a.md", to: "b.md" },
      { id: "2", from: "b.md", to: "c.md" },
    ];
    const ordered = orderMoves(moves, t);
    expect(ordered.map((m) => m.from)).toEqual(["b.md", "a.md"]);
  });
  it("a whole folder swap: same names and different names mixed", () => {
    const moves = [
      { id: "a1", from: "A/readme.md", to: "B/readme.md" },
      { id: "a2", from: "A/only-a.md", to: "B/only-a.md" },
      { id: "b1", from: "B/readme.md", to: "A/readme.md" },
      { id: "b2", from: "B/x/deep.md", to: "A/x/deep.md" },
    ];
    expect(apply({ "A/readme.md": "ra", "A/only-a.md": "oa", "B/readme.md": "rb", "B/x/deep.md": "d" }, orderMoves(moves, t))).toEqual({
      "A/readme.md": "rb", "A/x/deep.md": "d", "B/only-a.md": "oa", "B/readme.md": "ra",
    });
  });
  it("any mix of moves lands whole, however it is listed", () => {
    let seed = 5;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    for (let run = 0; run < 300; run++) {
      const names = Array.from({ length: 12 }, (_, i) => `n${i}.md`);
      const targets = [...names].sort(() => pick(3) - 1);
      const start = Object.fromEntries(names.slice(0, 9).map((n) => [n, `was ${n}`]));
      const staying = names.slice(0, 9).filter(() => pick(4) === 0);
      const free = targets.filter((x) => !staying.includes(x));
      const moves = names.slice(0, 9).filter((n) => !staying.includes(n)).map((from, i) => ({ id: from, from, to: free[i] })).filter((m) => {
        if (m.from !== m.to) return true;
        staying.push(m.from);
        return false;
      });
      const want = new Map(staying.map((n) => [n, `was ${n}`]));
      for (const m of moves) want.set(m.to, `was ${m.from}`);
      const shuffled = [...moves].sort(() => pick(3) - 1);
      expect(apply(start, orderMoves(shuffled, (m) => `tmp-${m.id}`))).toEqual(Object.fromEntries([...want].sort()));
    }
  });
  it("two very large folders trading names are ordered at once", () => {
    const n = 20_000;
    const moves = Array.from({ length: 2 * n }, (_, i) =>
      i < n ? { id: `a${i}`, from: `A/${i}.md`, to: `B/${i}.md` } : { id: `b${i}`, from: `B/${i - n}.md`, to: `A/${i - n}.md` },
    );
    const began = performance.now();
    expect(orderMoves(moves, t)).toHaveLength(3 * n);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
  it("the temporary name keeps the extension and stays in the same folder", () => {
    expect(swapTempPath("A/read.me.md", "1a-2b-3c-4d")).toBe("A/read.me (moving 1a2b3c).md");
    expect(swapTempPath("pic", "zz")).toBe("pic (moving zz)");
  });
});
