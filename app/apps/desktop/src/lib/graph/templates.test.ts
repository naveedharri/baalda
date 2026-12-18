import { describe, expect, it } from "vitest";
import { CORE_LABEL, CURVE_SEGMENTS, templateLayout, writeCurve, type TemplateNode } from "./templates";

const nodes = Array.from({ length: 300 }, (_, i) => ({
  id: `n${i}`,
  path: `${["A", "B", "C"][i % 3]}/n${i}.md`,
  linkCount: (i * 7) % 23,
}));

/** A vault with uneven folders, subfolders and a few very busy notes. */
function vault(count: number): TemplateNode[] {
  const places = ["", "Solo", "Team/A", "Team/B", "Team", "Growth/Big", "Growth/Big", "Growth/Big", "Growth", "Logs"];
  return Array.from({ length: count }, (_, i) => {
    const dir = i === 1 ? "Solo" : places[(i * 7) % 10 === 1 ? 5 : (i * 7) % 10];
    return {
      id: `v${i}`,
      path: dir ? `${dir}/v${i}.md` : `v${i}.md`,
      linkCount: i % 9 === 0 ? 0 : Math.round(count / (1 + (i % 97))),
    };
  });
}

describe.each(["orbit", "radial", "ring"] as const)("%s", (shape) => {
  it.each([1, 2, 5, 40, 225, 1000, 3000])("draws %i notes in view, none on top of another", (count) => {
    const { pos, size, outer, squash } = templateLayout(vault(count), shape);
    let touching = 0;
    for (let i = 0; i < count; i++) {
      const x = pos[i * 2];
      const y = pos[i * 2 + 1];
      expect(size[i]).toBeGreaterThan(0);
      expect(Math.hypot(x, y / squash)).toBeLessThanOrEqual(outer + 1e-3);
      for (let j = i + 1; j < count; j++) {
        const d = Math.hypot(x - pos[j * 2], y - pos[j * 2 + 1]);
        if (d < (size[i] + size[j]) * 0.99) touching++;
      }
    }
    expect(touching).toBe(0);
  });

  it("names every top-level folder once and counts every note", () => {
    const { sections } = templateLayout(vault(225), shape);
    const names = sections.map((s) => s.label);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["Team", "Growth", "Logs", "Root"]));
    expect(names.includes(CORE_LABEL)).toBe(shape === "orbit");
    expect(sections.reduce((sum, s) => sum + s.count, 0)).toBe(225);
  });
});

describe("graph templates", () => {
  it("draws the same picture every time", () => {
    const a = templateLayout(nodes, "radial");
    const b = templateLayout(nodes, "radial");
    expect(Array.from(a.pos)).toEqual(Array.from(b.pos));
  });

  it("keeps radial notes inside the disc and ring notes on the band", () => {
    const radial = templateLayout(nodes, "radial");
    const ring = templateLayout(nodes, "ring");
    for (let i = 0; i < nodes.length; i++) {
      expect(Math.hypot(radial.pos[i * 2], radial.pos[i * 2 + 1])).toBeLessThanOrEqual(radial.r * 1.05);
      expect(Math.hypot(ring.pos[i * 2], ring.pos[i * 2 + 1])).toBeGreaterThanOrEqual(ring.r * 0.99);
    }
  });

  it("gives each folder its own group", () => {
    const { group } = templateLayout(nodes, "ring");
    expect(new Set(group).size).toBe(3);
    expect(group[0]).not.toBe(group[1]);
  });

  it("writes a link as connected pieces from one end to the other", () => {
    const out = new Float32Array(CURVE_SEGMENTS * 4);
    writeCurve(10, 0, 0, 10, 0.5, out, 0);
    expect(out[0]).toBe(10);
    expect(out[1]).toBe(0);
    expect(out[out.length - 2]).toBeCloseTo(0);
    expect(out[out.length - 1]).toBeCloseTo(10);
  });
});
