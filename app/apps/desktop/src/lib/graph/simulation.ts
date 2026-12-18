import {
  forceSimulation,
  forceManyBody,
  forceLink,
  forceX,
  forceY,
  forceCollide,
  type Simulation,
  type ForceLink,
  type ForceManyBody,
  type ForceX,
  type ForceY,
  type ForceCollide,
} from "d3-force";
import type { GraphSettings } from "./graphSettings";
import type { GraphNode } from "./buildGraph";

/**
 * d3-force wrapper driven MANUALLY by the canvas renderer.
 *
 * WHY manual ticks: d3-force normally owns an internal timer that fires
 * `tick` events on its own schedule. We stop that timer (`.stop()`) and call
 * `sim.tick()` ourselves from the renderer's requestAnimationFrame loop. This
 * keeps physics and painting on a single frame clock — no double scheduling,
 * no tearing between "where a node is" and "where we drew it", and it lets the
 * renderer pause/resume the sim (e.g. when the tab is hidden or fully settled).
 *
 * d3 INIT ORDER the renderer must follow:
 *   1. sim.nodes(simNodes)            // seed nodes FIRST — forces read this array
 *   2. link.links(simLinks)           // then set links; forceLink resolves the
 *                                     //   {source,target} id strings into node
 *                                     //   refs IN PLACE against the current nodes
 * Setting links before nodes (or swapping nodes without re-setting links) leaves
 * the link force pointing at stale/missing refs. Order matters.
 */

// A wider band than before (was 4..24). The point of sizing by degree is that a
// hub should be unmistakable next to a leaf, and a 6× span reads as "one of these
// is a sun and those are pebbles" where 6..24 read as "all roughly the same".
export const MIN_RADIUS = 3.2;
export const MAX_RADIUS = 40;

/** How far one note's repulsion reaches, in world units. */
const CHARGE_REACH = 160;
/** A link to another folder keeps this share of its pull, and is this much longer. */
const CROSS_FOLDER_PULL = 0.15;
const CROSS_FOLDER_LENGTH = 3;
/** Largest collision radius: d3's collide scans cells as wide as the biggest. */
const COLLIDE_MAX = 24;
/**
 * Above this many notes collision is left out. A note linked from hundreds of
 * others gathers them all on short spokes in one spot, and collide then checks
 * nearly every pair there: on a 10,000-note vault it was ~420 of ~495 ms a tick,
 * so a settings change took 40 s and positions landed twice a second, in jumps.
 * At that size the local repulsion alone keeps neighbours readable.
 */
export const COLLIDE_NODE_LIMIT = 8000;
const parkedCollide = new WeakMap<object, ForceCollide<SimNode>>();
/** Room a note keeps around its middle, in world units. */
export function clearance(n: SimNode): number {
  return Math.min(COLLIDE_MAX, (n.radius || MIN_RADIUS) * 0.55 + 5);
}

/** The folder a note is in; "" at the top of the vault. */
export function folderOf(n: { path: string }): string {
  const cut = n.path.lastIndexOf("/");
  return cut > 0 ? n.path.slice(0, cut) : "";
}

export interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  fx: number | null;
  fy: number | null;
  /** BASE radius from linkCount; renderer applies the nodeSize multiplier later. */
  radius: number;
  /**
   * Centering "mass" derived from a node's degree. It scales the strength of the
   * gravity toward the single center point (0,0): heavier (more edges) → stronger
   * pull → settles closer to the exact center; orphans → weak pull → drift to the
   * edge. Set by the renderer on (re)build; consumed by the x/y forces.
   */
  weight: number;
  /** One of the vault's busiest notes (see markHubs), drawn a little bigger. */
  hub?: boolean;
}

export interface SimLink {
  // Renderer supplies {source: id, target: id}; forceLink().id() rewrites these
  // to SimNode refs during resolution, so the type spans both states.
  source: string | SimNode;
  target: string | SimNode;
}

/**
 * Velocity retained per tick — the complement of `.velocityDecay(0.7)` below.
 * The flow force needs it to convert "how fast a node should drift" into the
 * per-tick pull that produces that speed once damping is applied.
 */
const VELOCITY_RETAINED = 0.3;

/**
 * Floor the alpha never falls below while the graph is on screen.
 *
 * A d3 layout that reaches equilibrium is *motionless*, and alpha alone can't
 * change that: at equilibrium the forces cancel, so a "hot" settled graph looks
 * exactly like a cold one. What keeps it alive is the flow force below; this
 * floor keeps the restoring forces (link/gravity) barely awake alongside it so
 * the drift stays a drift and never becomes a deformation of the layout.
 *
 * Deliberately TINY. The alpha-scaled forces are the shaky ones at rest:
 * many-body is a Barnes–Hut approximation, so a node crossing a quadtree cell
 * boundary gets a small discontinuous kick, and at any meaningful alpha those
 * kicks are what read as vibration. At 0.012 they are a whisper and the smooth
 * flow field is what you actually see.
 */
export const IDLE_ALPHA = 0.012;

/**
 * Alpha held while a node is being dragged, and the ceiling for any other live
 * disturbance (a settings change, a data refresh).
 *
 * This number IS the smoothness of the whole view, and it used to be 0.3.
 * d3 integrates with a plain explicit step, so alpha is effectively the step
 * size on a stiff system of springs and inverse-square repulsion: past a point
 * every correction overshoots, the next one over-corrects back, and the graph
 * buzzes. Measured over the three seconds after a drag, the mean frame-to-frame
 * direction change of a node goes 18.7° at alpha 0.3 → 5.6° at 0.12 → 2.7° at
 * 0.06, and outright reversals (the thing seen as vibration) go 9.7% → 1.8% →
 * 0.5% of frames. 0.06 is where the motion stops reading as shake and starts
 * reading as weight, while the neighbours still visibly give way — collision is
 * not alpha-scaled, so a dragged node keeps shouldering its neighbours aside
 * exactly as hard as before.
 */
export const DRAG_ALPHA = 0.06;

/**
 * Alpha for a change that genuinely needs the layout to rearrange — a physics
 * slider, or new notes arriving. Higher than a drag because something structural
 * actually has to move, still far below the old 0.3.
 */
export const REARRANGE_ALPHA = 0.15;

/**
 * Resting drift speed, as a fraction of the layout's own radius per second.
 * Relative rather than absolute so a 40-note vault and a 5000-note one drift by
 * the same amount *on screen* — the camera fits the graph, so a fixed
 * world-unit speed would be obvious on one and invisible on the other.
 */
const FLOW_SPEED_FRACTION = 0.017;

/**
 * The flow asks for a velocity; the layout's own springs pull some of it back
 * on the same tick, so a node never reaches the asked-for speed. This is the
 * measured shortfall on settled layouts (see the drift tests), applied so that
 * FLOW_SPEED_FRACTION means what it says on screen rather than four times less.
 */
const FLOW_SPRING_LOSS = 1.9;

/** How hard a node is pulled toward the local flow velocity, per tick. */
const FLOW_RELAX = 0.12;

/**
 * Fraction of the field velocity a node actually reaches in steady state.
 * From v' = (v(1−F) + V·F)·d  ⇒  v = dFV / (1 − d(1−F)).
 */
const FLOW_GAIN =
  (VELOCITY_RETAINED * FLOW_RELAX) /
  (1 - VELOCITY_RETAINED * (1 - FLOW_RELAX));

/**
 * Three long plane waves whose curl makes up the flow. `wavelength` is in units
 * of the layout radius — all of them are BIGGER than the gaps between nodes, on
 * purpose: that is what makes neighbours move together instead of shouldering
 * into each other. `period` is the time (seconds) for the wave to reverse, which
 * is also what bounds how far a node can travel before it is carried back.
 */
// Folder regions leave more room between neighbours than the old clusters
// did, so the waves are 1.75x their old length: shorter ones put two
// neighbours in different parts of a wave and they drifted apart.
const FLOW_WAVES = [
  { angle: 0.35, wavelength: 2.45, period: 12, amp: 1.0 },
  { angle: 2.31, wavelength: 1.6, period: 17, amp: 0.55 },
  { angle: 4.19, wavelength: 1.05, period: 8, amp: 0.3 },
];
/**
 * Typical magnitude of the summed waves. RMS, not the sum of the amplitudes:
 * the waves are at different phases and angles, so they never all peak at once
 * and adding them up would over-state the speed by better than a factor of two.
 */
const FLOW_AMP_NORM = Math.sqrt(
  FLOW_WAVES.reduce((s, w) => s + w.amp * w.amp, 0) / 2,
);
/** Mass factor for the lightest nodes — the ones the drift speed is quoted for. */
const FLOW_MASS_BIAS = 0.35;
const LEAF_MASS = 1 / (1 + FLOW_MASS_BIAS * 0.12);
const TAU = Math.PI * 2;
const TICKS_PER_SECOND = 60;

export interface FlowForce {
  (alpha: number): void;
  initialize(nodes: SimNode[]): void;
  /** Layout radius in world units — sets both wavelength and speed. 0 disables. */
  scale(rms: number): FlowForce;
  /** Multiplier on the drift speed. 1 at rest; higher during the entrance. */
  energy(multiplier: number): FlowForce;
}

/**
 * The "alive" force: a slow, perpetual current the whole graph floats in.
 *
 * WHY it exists: everything else here converges. Once the layout settles, a
 * force graph is a still photograph — which is what the graph used to open as,
 * and it read as broken until you grabbed a node and woke it up. This force
 * never converges and never scales with alpha, so the field keeps drifting at
 * rest while the real forces continue to hold the shape.
 *
 * WHY a field and not per-node wander: the first version gave every node its own
 * phase, which meant adjacent nodes routinely drifted in opposite directions —
 * so the link springs and the collision force spent every tick correcting them
 * and the whole graph vibrated. Here the velocity is read from ONE smooth
 * spatial field, so a cluster moves almost as a body and there is nothing for
 * the other forces to fight. It is the curl of a scalar potential, which makes
 * it divergence-free: the flow shears and swirls but never compresses nodes
 * into each other. That is the laminar part.
 *
 * Bounded by construction: each wave reverses on its own period, so a node is
 * carried out and then carried back rather than wandering off.
 *
 * The pull is a relaxation toward the field velocity, not a shove: it doubles as
 * a smoother, bleeding off any high-frequency jitter a node picked up elsewhere.
 */
export function createFlow(): FlowForce {
  let nodes: SimNode[] = [];
  let layout = 0;
  let energy = 1;
  let tick = 0;
  const force = (() => {
    tick += 1;
    if (layout <= 0 || nodes.length === 0) return;
    const seconds = tick / TICKS_PER_SECOND;
    // World units per tick a light node should actually travel at energy 1,
    // converted into the field velocity that produces it.
    const speed =
      ((FLOW_SPEED_FRACTION * layout * energy) / TICKS_PER_SECOND) *
      (FLOW_SPRING_LOSS / (FLOW_GAIN * FLOW_AMP_NORM * LEAF_MASS));
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.fx != null || n.fy != null) continue; // pinned (dragged) — leave alone
      let vx = 0;
      let vy = 0;
      for (let w = 0; w < FLOW_WAVES.length; w++) {
        const { angle, wavelength, period, amp } = FLOW_WAVES[w];
        const ca = Math.cos(angle);
        const sa = Math.sin(angle);
        const k = TAU / (wavelength * layout);
        const phase = k * (n.x * ca + n.y * sa) + (TAU * seconds) / period;
        // v = curl(ψ) for ψ = (amp/k)·sin(phase): perpendicular to the wave
        // vector, constant along it — a sheet of fluid sliding past its
        // neighbour rather than a scatter of independent wanderers.
        const c = Math.cos(phase) * amp;
        vx += sa * c;
        vy += -ca * c;
      }
      // Heavier nodes are less carried: a hub holds its place while the leaves
      // around it drift, which is what makes the motion read as orbital rather
      // than as the whole picture sliding sideways.
      const m = speed * (1 / (1 + FLOW_MASS_BIAS * (n.weight ?? 0.12)));
      n.vx += (vx * m - n.vx) * FLOW_RELAX;
      n.vy += (vy * m - n.vy) * FLOW_RELAX;
    }
  }) as unknown as FlowForce;
  force.initialize = (n: SimNode[]) => {
    nodes = n;
  };
  force.scale = (rms: number) => {
    layout = rms;
    return force;
  };
  force.energy = (multiplier: number) => {
    energy = multiplier;
    return force;
  };
  return force;
}

/**
 * The layout's own radius: RMS distance from its centroid. Everything
 * scale-relative (flow speed, flow wavelength) is measured against this, so the
 * graph behaves identically whether it holds 40 notes or 5000.
 */
export function layoutScale(nodes: SimNode[]): number {
  if (nodes.length === 0) return 0;
  let cx = 0;
  let cy = 0;
  for (const n of nodes) {
    cx += n.x;
    cy += n.y;
  }
  cx /= nodes.length;
  cy /= nodes.length;
  let sum = 0;
  for (const n of nodes) {
    const dx = n.x - cx;
    const dy = n.y - cy;
    sum += dx * dx + dy * dy;
  }
  return Math.sqrt(sum / nodes.length);
}

/**
 * Radius from degree. Still sublinear — a 1200-link hub cannot be 1200× a leaf —
 * but on a gentler exponent than √ so the mid-tier actually spreads out.
 *
 * `^0.62` rather than `^0.5`: with √, degrees 1 and 9 differ by 3× in radius
 * while 100 and 900 also differ by 3×, which flattens exactly the range most
 * notes live in. The higher exponent keeps pulling the low-to-mid range apart
 * before the clamp catches the true outliers.
 */
export function nodeRadius(linkCount: number): number {
  return Math.max(
    MIN_RADIUS,
    Math.min(MIN_RADIUS + Math.pow(Math.max(0, linkCount), 0.62) * 2.4, MAX_RADIUS),
  );
}

/**
 * Centering mass for a node, from its degree. Real-physics feel: the heaviest
 * node (most edges) gets the strongest pull toward the one center point and
 * settles dead-center; equal-weight nodes settle at an equal distance (they can
 * crowd close but repulsion/collision keeps them apart); orphans get the weakest
 * pull and are left on the rim. Consumed as an x/y force strength multiplier.
 */
export function centerWeight(linkCount: number, maxDegree: number): number {
  const importance = maxDegree > 0 ? linkCount / maxDegree : 0;
  // Floor so even orphans drift gently inward. The exponent is well under 1
  // because `importance` is a ratio against the single biggest hub: on a
  // heavy-tailed vault almost every node scores near 0, so a linear (or worse,
  // super-linear) curve would give the entire graph the floor weight and only the
  // one hub any mass at all. 0.45 lifts the middle of the distribution enough
  // that a moderately-linked note is meaningfully heavier than a leaf.
  return 0.12 + Math.pow(importance, 0.45) * 1.9;
}

/**
 * Inertia by weight. d3 treats every node as the same mass, so a 300-link hub
 * gets shoved around by its leaves exactly as hard as they get shoved by it.
 * Dividing each node's velocity change this tick by a mass that grows with its
 * size makes a hub hold its ground and the leaves do the moving around it.
 * Area-proportional like the charge, capped so a giant hub is not immovable.
 */
export const MASS_MAX = 5;
function createMass() {
  let nodes: SimNode[] = [];
  let mass = new Float32Array(0);
  let lastVx = new Float32Array(0);
  let lastVy = new Float32Array(0);
  const force = (alpha: number) => {
    // At rest the layout only drifts; weight there would just make hubs lag.
    const active = alpha > IDLE_ALPHA * 2;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const m = active ? mass[i] : 1;
      if (m <= 1) {
        lastVx[i] = n.vx * VELOCITY_RETAINED;
        lastVy[i] = n.vy * VELOCITY_RETAINED;
        continue;
      }
      // Only the change since last tick is scaled, so a heavy node keeps its
      // momentum (and its share of the drift) instead of being frozen.
      n.vx = lastVx[i] + (n.vx - lastVx[i]) / m;
      n.vy = lastVy[i] + (n.vy - lastVy[i]) / m;
      lastVx[i] = n.vx * VELOCITY_RETAINED;
      lastVy[i] = n.vy * VELOCITY_RETAINED;
    }
  };
  force.initialize = (ns: SimNode[]) => {
    nodes = ns;
    mass = new Float32Array(ns.length);
    lastVx = new Float32Array(ns.length);
    lastVy = new Float32Array(ns.length);
    for (let i = 0; i < ns.length; i++) {
      const rel = ((ns[i].radius || MIN_RADIUS) / MIN_RADIUS) ** 2;
      mass[i] = Math.min(MASS_MAX, Math.max(1, Math.sqrt(rel)));
    }
  };
  return force;
}

/** Fewest links a hub can have. */
export const HUB_MIN_LINKS = 6;

/**
 * Mark the hubs: the busiest notes BY RANK, not every note past a fixed link
 * count. With a fixed bar a 5k vault had hundreds of "hubs", each drawn big and
 * each pushing the others away, which is a fog, not a set of starbursts. About
 * √n/2 of them (6..60), and never one with fewer than HUB_MIN_LINKS links.
 */
export function markHubs(nodes: SimNode[]): void {
  const want = Math.max(6, Math.min(60, Math.round(Math.sqrt(nodes.length) * 0.5)));
  const degrees = nodes.map((n) => n.linkCount ?? 0).sort((a, b) => b - a);
  const bar = Math.max(HUB_MIN_LINKS, degrees[Math.min(want, degrees.length) - 1] ?? Infinity);
  for (const n of nodes) n.hub = (n.linkCount ?? 0) >= bar;
}

/** Pull toward the middle of a note's own folder, and of its top-level one. */
const FOLDER_PULL = 0.3;
const SECTION_PULL = 0.06;
/** How firmly two folders' regions push apart, and the room left between them. */
const FOLDER_PUSH = 0.5;
const FOLDER_GAP = 14;
const SECTION_GAP = 46;
/** Only this many regions (the biggest) are kept apart: the pass is pairwise. */
const FOLDER_PUSH_MAX = 150;

interface Region {
  nodes: SimNode[];
  top: string;
  x: number;
  y: number;
  /** Radius the region fills, measured from where its notes are. */
  r: number;
  px: number;
  py: number;
}

/**
 * Folder regions. Without them a vault whose notes link across folders became
 * one mixed web with the same colour scattered in several places. Each note is
 * drawn toward the middle of its folder (and gently toward its top-level
 * folder's), and regions that overlap push each other apart as whole bodies.
 * Notes at the vault root form a region like any folder.
 */
/**
 * A force that acts only while the layout forms (or a note is dragged), never
 * at rest. Centring left on at rest kept drawing every note inward, and the
 * folders slid back into one ball; repulsion left on at rest slowly pushed the
 * whole web apart, since at the idle floor it outlasts the shared-out links.
 * Its setters (strength, distanceMax, ...) still reach the wrapped force.
 */
function formingOnly<F extends ForceX<SimNode> | ForceY<SimNode> | ForceManyBody<SimNode>>(f: F): F {
  const gated = ((alpha: number) => {
    if (alpha > IDLE_ALPHA * 2) f(alpha);
  }) as unknown as F;
  const target = gated as unknown as Record<string, unknown>;
  const source = f as unknown as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (typeof source[key] !== "function") continue;
    target[key] = (...args: unknown[]) => {
      const r = (source[key] as (...a: unknown[]) => unknown)(...args);
      return r === f ? gated : r;
    };
  }
  return gated;
}

function createFolderRegions() {
  let regions: Region[] = [];
  let sections: Region[] = [];
  const measure = (g: Region) => {
    let x = 0;
    let y = 0;
    for (const n of g.nodes) {
      x += n.x;
      y += n.y;
    }
    g.x = x / g.nodes.length;
    g.y = y / g.nodes.length;
    let sum = 0;
    for (const n of g.nodes) sum += (n.x - g.x) ** 2 + (n.y - g.y) ** 2;
    // A filled disc's RMS is its radius over the root of 2.
    g.r = Math.SQRT2 * Math.sqrt(sum / g.nodes.length) + 8;
    g.px = g.py = 0;
  };
  const force = (alpha: number) => {
    // Shapes the layout while it forms; at rest it would only fight the drift.
    if (alpha <= IDLE_ALPHA * 2) return;
    for (const g of regions) measure(g);
    for (const g of sections) measure(g);
    const count = Math.min(regions.length, FOLDER_PUSH_MAX);
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        const a = regions[i];
        const b = regions[j];
        const want = a.r + b.r + (a.top === b.top ? FOLDER_GAP : SECTION_GAP);
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d = Math.hypot(dx, dy);
        if (d >= want) continue;
        if (d < 1e-3) {
          // Exactly on top of each other: any direction, but always the same one.
          dx = Math.cos(i + j);
          dy = Math.sin(i + j);
          d = 1;
        }
        // The smaller region does more of the moving.
        const share = b.nodes.length / (a.nodes.length + b.nodes.length);
        const k = ((want - d) / d) * FOLDER_PUSH * alpha;
        a.px -= dx * k * share;
        a.py -= dy * k * share;
        b.px += dx * k * (1 - share);
        b.py += dy * k * (1 - share);
      }
    }
    for (const g of regions) {
      for (const n of g.nodes) {
        n.vx += g.px + (g.x - n.x) * FOLDER_PULL * alpha;
        n.vy += g.py + (g.y - n.y) * FOLDER_PULL * alpha;
      }
    }
    for (const g of sections) {
      for (const n of g.nodes) {
        n.vx += (g.x - n.x) * SECTION_PULL * alpha;
        n.vy += (g.y - n.y) * SECTION_PULL * alpha;
      }
    }
  };
  const groupBy = (ns: SimNode[], key: (n: SimNode) => string): Region[] => {
    const by = new Map<string, Region>();
    for (const n of ns) {
      const k = key(n);
      let g = by.get(k);
      if (!g) by.set(k, (g = { nodes: [], top: k.split("/")[0], x: 0, y: 0, r: 0, px: 0, py: 0 }));
      g.nodes.push(n);
    }
    return [...by.values()].sort((a, b) => b.nodes.length - a.nodes.length);
  };
  force.initialize = (ns: SimNode[]) => {
    regions = groupBy(ns, folderOf);
    sections = groupBy(ns, (n) => folderOf(n).split("/")[0]);
  };
  return force;
}

export function createSimulation(
  settings: GraphSettings,
): Simulation<SimNode, SimLink> {
  const sim = forceSimulation<SimNode, SimLink>()
    .force("charge", formingOnly(forceManyBody<SimNode>()))
    .force(
      "link",
      forceLink<SimNode, SimLink>().id((d) => d.id),
    )
    // Centering: an even, gentle pull toward the middle while the layout forms, set by Gravity.
    .force("x", formingOnly(forceX<SimNode>(0)))
    .force("y", formingOnly(forceY<SimNode>(0)))
    .force("collide", forceCollide<SimNode>())
    // The one force that never converges — see createFlow(). Starts disabled;
    // the renderer sizes it to the layout on every rebuild.
    // After the layout forces, before the drift: heavy notes resist being
    // pushed, but the ambient drift carries every note alike.
    .force("mass", createMass())
    .force("flow", createFlow())
    // Gives each folder a region of its own in the one shared web.
    .force("folders", createFolderRegions())
    // Slow, calm cooling (~650 ticks to settle). Stretched 1.5x vs the baseline
    // 0.0155 so the (now more damped) motion still reaches equilibrium.
    .alphaDecay(0.0103)
    // Damping: 0.70 — heavy friction so nodes drift back slowly and calmly after
    // a drag (~2x slower again vs 0.52; steady velocity ∝ (1-vd)/vd).
    // Keep VELOCITY_RETAINED (= 1 - this) in step: the drift force inverts it.
    .velocityDecay(0.7)
    // CRUCIAL: renderer ticks manually inside its own rAF loop.
    .stop();

  configureForces(sim, settings);
  return sim;
}

/**
 * Re-apply tunable params WITHOUT touching node positions — safe to call live
 * as sliders move. Only force parameters change; nodes()/links() are untouched.
 */
export function configureForces(
  sim: Simulation<SimNode, SimLink>,
  settings: GraphSettings,
): void {
  const n = Math.max(1, sim.nodes().length);
  // Every number here is the slider's own, scaled but never clamped flat, so
  // each slider changes the picture over its whole range.
  //
  // Repulsion per note, by its size: a well-linked note holds open more room.
  // Cut off at a short range, so it spaces neighbours without emptying the
  // middle of a big vault, and stays cheap.
  const charge = sim.force("charge") as ForceManyBody<SimNode>;
  charge
    .strength((d: SimNode) => settings.charge * Math.min(3, 0.6 + (d.radius || MIN_RADIUS) / (MIN_RADIUS * 4)))
    .distanceMin(4)
    .distanceMax(CHARGE_REACH)
    .theta(1.2);

  // Links. Strength is shared out over a note's links (d3's own rule), or a note
  // with a hundred of them is dragged a hundred times as hard and the whole vault
  // balls up around it. A link to another folder only leans: the folders hold
  // their regions, and the line itself already shows the connection.
  const link = sim.force("link") as ForceLink<SimNode, SimLink>;
  const degree = new Map<SimNode, number>();
  for (const l of link.links()) {
    for (const end of [l.source as SimNode, l.target as SimNode]) {
      degree.set(end, (degree.get(end) ?? 0) + 1);
    }
  }
  const home = new Map(sim.nodes().map((d) => [d, folderOf(d)]));
  const sameFolder = (l: SimLink) => home.get(l.source as SimNode) === home.get(l.target as SimNode);
  link
    .distance((l) => settings.linkDistance * (sameFolder(l) ? 1 : CROSS_FOLDER_LENGTH))
    .strength((l) => {
      const shared = Math.min(degree.get(l.source as SimNode) ?? 1, degree.get(l.target as SimNode) ?? 1);
      return (settings.linkStrength * 1.5 * (sameFolder(l) ? 1 : CROSS_FOLDER_PULL)) / Math.max(1, shared);
    });

  // Gravity: how tightly the folders gather around the middle. The floor only
  // stops a loose note from drifting off.
  const gravity = 0.004 + settings.gravity * 0.12;
  (sim.force("x") as ForceX<SimNode>).strength(gravity);
  (sim.force("y") as ForceY<SimNode>).strength(gravity);

  // Collision keeps notes from overlapping. Strength is deliberately short of 1:
  // it is the one force d3 does NOT scale by alpha, so at rest it is the loudest
  // thing in the sim. Resolving an overlap in one hard step made settled
  // neighbours trade tiny corrections every tick, which is felt as vibration;
  // easing them apart over several ticks reads as weight instead.
  let collide = sim.force("collide") as ForceCollide<SimNode> | undefined;
  if (n > COLLIDE_NODE_LIMIT) {
    if (collide) {
      parkedCollide.set(sim, collide);
      sim.force("collide", null);
    }
    return;
  }
  if (!collide) {
    collide = parkedCollide.get(sim) ?? forceCollide<SimNode>();
    sim.force("collide", collide);
  }
  collide.radius(clearance).strength(0.7);
}
