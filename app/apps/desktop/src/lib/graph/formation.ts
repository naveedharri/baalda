import type { Force, Simulation } from "d3-force";
import { clearance, folderOf, layoutScale, type SimLink, type SimNode } from "./simulation";

const GOLDEN = 2.399963;

/**
 * Entrance seed: start the notes already sorted, so the live simulation only has
 * to relax the picture. Each top-level folder gets a disc, its subfolders sit in
 * discs inside it, and a subfolder's notes fill theirs with the busiest in the
 * middle. Nothing is random, so a reopen forms the same way.
 */
export function seedByFolder(nodes: SimNode[]): void {
  const tops = new Map<string, Map<string, SimNode[]>>();
  for (const n of nodes) {
    const dir = folderOf(n);
    const top = dir.split("/")[0];
    let subs = tops.get(top);
    if (!subs) tops.set(top, (subs = new Map()));
    const list = subs.get(dir);
    if (list) list.push(n);
    else subs.set(dir, [n]);
  }
  const reach = (list: SimNode[]) => 1.1 * Math.sqrt(list.reduce((sum, n) => sum + clearance(n) ** 2, 0)) + 10;
  /** Middles for discs of these radii, biggest first from the centre out. */
  const spiral = (radii: number[]) => {
    let filled = 0;
    return radii.map((rad, k) => {
      const d = k === 0 ? 0 : Math.sqrt(filled) + rad;
      filled += rad * rad * 1.3;
      return { x: Math.cos(k * GOLDEN) * d, y: Math.sin(k * GOLDEN) * d };
    });
  };
  const discs = [...tops.values()].map((subs) => {
    const parts = [...subs.values()]
      .map((list) => ({ list, rad: reach(list) }))
      .sort((a, b) => b.rad - a.rad);
    return { parts, rad: Math.sqrt(parts.reduce((sum, p) => sum + p.rad * p.rad * 1.3, 0)) + 20 };
  });
  discs.sort((a, b) => b.rad - a.rad);
  const middles = spiral(discs.map((d) => d.rad));
  discs.forEach(({ parts }, k) => {
    const inner = spiral(parts.map((p) => p.rad));
    parts.forEach(({ list, rad }, j) => {
      list.sort((a, b) => b.linkCount - a.linkCount);
      list.forEach((n, i) => {
        const d = rad * Math.sqrt(i / list.length);
        n.x = middles[k].x + inner[j].x + Math.cos(i * GOLDEN) * d;
        n.y = middles[k].y + inner[j].y + Math.sin(i * GOLDEN) * d;
        n.vx = n.vy = 0;
      });
    });
  });
}

// Tuned 2026-10-30: ~170 live ticks. The faster 0.035 cooling (~75 ticks) stopped
// before the hubs had pushed their clusters apart, so the flowers never opened.
// Live bloom entrance (how force-graph and Obsidian do it: the visible settle IS
// the animation). From the cluster seed, a few warm-up ticks run before the
// first paint with collision off, then the loop ticks live from BLOOM_ALPHA with
// faster cooling; collision joins once things have spread, and the normal slow
// cooling comes back when the bloom is over.
const BLOOM_ALPHA = 0.6;
const BLOOM_DECAY = 0.02;
const BLOOM_WARMUP_TICKS = 15;
const BLOOM_COLLIDE_BELOW = 0.15;
const BLOOM_END_ALPHA = 0.03;
const BLOOM_SETTLE_SPEED = 0.0008;
const BLOOM_MAX_HOLD = 400;
export type BloomJob = {
  decay: number;
  collide: Force<SimNode, SimLink> | undefined;
  held: number;
  scale: number;
};

export function beginBloom(
  sim: Simulation<SimNode, SimLink>,
  running?: BloomJob | null,
): BloomJob {
  // A reseed can start a new bloom while one is still running, when collision is
  // detached and the cooling sped up: carry the originals over, or collision
  // would be lost for the rest of the session.
  const job: BloomJob = {
    decay: running?.decay ?? sim.alphaDecay(),
    collide: running?.collide ?? sim.force("collide"),
    held: 0,
    scale: 0,
  };
  sim.force("collide", null);
  sim.alpha(BLOOM_ALPHA).alphaDecay(BLOOM_DECAY);
  sim.tick(BLOOM_WARMUP_TICKS);
  return job;
}

/**
 * Called once per frame before the live tick; true once the bloom is over.
 *
 * The end is judged by MOTION, not by alpha alone: alpha reaching its floor
 * while the clusters were still pushing apart froze the view mid-bloom (a
 * click's drag reheat was what let it finish). Below BLOOM_END_ALPHA it holds
 * alpha there until the mean node speed drops under BLOOM_SETTLE_SPEED of the
 * layout's radius per tick, capped at BLOOM_MAX_HOLD ticks.
 */
export function bloomStep(sim: Simulation<SimNode, SimLink>, job: BloomJob): boolean {
  if (job.collide && !sim.force("collide") && sim.alpha() < BLOOM_COLLIDE_BELOW) {
    sim.force("collide", job.collide);
  }
  if (sim.alpha() > BLOOM_END_ALPHA) return false;
  const nodes = sim.nodes();
  if (job.held % 20 === 0) job.scale = layoutScale(nodes);
  job.held++;
  let speed = 0;
  for (const n of nodes) speed += Math.hypot(n.vx, n.vy);
  speed /= Math.max(1, nodes.length);
  if (job.held < BLOOM_MAX_HOLD && speed > job.scale * BLOOM_SETTLE_SPEED) {
    sim.alpha(BLOOM_END_ALPHA);
    return false;
  }
  sim.alphaDecay(job.decay);
  if (job.collide && !sim.force("collide")) sim.force("collide", job.collide);
  return true;
}
