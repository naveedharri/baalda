import { useCallback, useEffect, useRef, useState } from "react";
import type { Simulation, ForceLink } from "d3-force";
import type { Graph } from "../lib/graph/buildGraph";
import { beginBloom, bloomStep, seedByFolder, type BloomJob } from "../lib/graph/formation";
import { layoutPending, saveLayout, takeLayout } from "../lib/graph/prelayout";
import {
  createSimulation,
  configureForces,
  nodeRadius,
  markHubs,
  centerWeight,
  layoutScale,
  IDLE_ALPHA,
  DRAG_ALPHA,
  REARRANGE_ALPHA,
  type FlowForce,
  type SimNode,
  type SimLink,
} from "../lib/graph/simulation";
import { assignColors, type LegendEntry } from "../lib/graph/graphColor";
import {
  loadSettings,
  saveSettings,
  DEFAULT_SETTINGS,
  type GraphSettings,
} from "../lib/graph/graphSettings";
import { useGraphData } from "../lib/graph/useGraphData";
import { WebGLGraphRenderer, type RenderNode } from "../lib/graph/webglRenderer";
import { SimClient } from "../lib/graph/simClient";
import { graphDebugEnabled } from "../lib/graph/graphDebug";
import {
  GLOBE_MIN_NODES,
  GLOBE_SPIN,
  clampPitch,
  faceRotation,
  facing,
  easeFrame,
  frameOf,
  toSphere,
  yawToward,
  type GlobeFrame,
  type GlobeRotation,
  type SpherePoint,
} from "../lib/graph/globe";
import {
  CURVE_SEGMENTS,
  curvePull,
  isTemplate,
  templateLayout,
  writeCurve,
  type TemplateLayout,
  type TemplateShape,
} from "../lib/graph/templates";
import type { GraphShape } from "../lib/graph/graphSettings";
import { useStore } from "../store";
import { GraphControls } from "./GraphControls";
import { Spinner } from "./Spinner";
import "./graph.css";

// ---------------------------------------------------------------------------
// Immersive, physics-driven note graph. Physics is d3-force (see simulation.ts),
// but we own the clock: the sim's internal timer is stopped and we call
// sim.tick() ourselves inside a requestAnimationFrame loop so painting and
// physics share one frame. React owns only React-y things — data loading, the
// settings panel, the counts the loading states use. Camera / hover / drag / positions all live in
// refs so interaction never triggers a reconciliation pass.
// ---------------------------------------------------------------------------

const MIN_SCALE = 0.08;
const MAX_SCALE = 6;
const CLICK_DRAG_THRESHOLD = 4; // px moved before a pointerdown counts as a drag
const LABEL_FADE_START = 1.5; // camera.k at which labels begin to appear (labelScale 1)
const LABEL_FADE_END = 2.4; // camera.k at which labels are fully opaque (labelScale 1)
const DEFAULT_FONT_FAMILY = "sans-serif";
const FALLBACK_ACCENT = "#7f73ff";

// How the graph opens (redesign): every note starts where its cluster will be
// (seedByFolder in lib/graph/formation.ts), and the forces then bloom the
// clusters open live on screen, one tick per frame (beginBloom / bloomStep), the
// way force-graph and Obsidian do it. The bloom ends once the notes have stopped
// moving, after which the physics rests at a whisper (IDLE_ALPHA / DRAG_ALPHA)
// and the flow field in simulation.ts carries the gentle resting drift.
// Must match the `graph-heartbeat` keyframes duration in graph.css — the CSS
// drives the scale pulse, this drives the light pulse, and they have to peak
// together or the graph reads as two effects rather than one heartbeat.
const INTRO_MS = 1150;


const CAMERA_EASE = 0.08;
// Opening from a ready layout: how long the notes take to grow into place, and
// how close to the middle they start.
const ASSEMBLE_MS = 900;
const ASSEMBLE_FROM = 0.35;

// Below this alpha the layout is done moving into place, so the auto-fit camera
// locks — a couple of seconds after open, or immediately after a refresh. Without the lock the ambient drift keeps nudging the
// bounding box and the whole viewport breathes its zoom by a percent or two,
// which reads as the picture wobbling rather than the nodes drifting.
const FIT_LOCK_ALPHA = 0.02;
// Redesign: below this the layout's motion is invisible, so the graph rests
// (no ticks, no frames) until something wakes it.
const REST_ALPHA = 0.025;

// How hard a *data refresh* re-energizes the layout. The first build needs real
// energy to find a shape from seeded positions; later rebuilds already have a
// settled layout and only need to absorb what changed, so they get a small warm
// nudge. Reheating those to 1 was what made the graph appear to "reset": every
// `file-changed` event (a whole storm of them while a vault syncs) threw the
// entire layout back to maximum energy and it visibly flew apart and re-settled.
const REHEAT_FIRST = 1;
const REHEAT_REFRESH = 0.1;
/** A big vault's first layout on the worker, from the folder seed. */
const REHEAT_SEED = 0.6;

// Smallest a node may be drawn on screen, in CSS px of radius. Applied in
// quadrature by the shader (see webglRenderer's VERT), so it is a lift for the
// leaves rather than a ceiling everything piles up against.
const MIN_NODE_PX = 2.1;
/** How far outside a dot (screen px) the pointer still picks it; the nearest dot wins. */
const HOVER_SLOP_PX = 9;

// Largest a node is DRAWN, in world units. The physics radius (MAX_RADIUS in
// simulation.ts) also sets collision clearance and the repulsion range, so it
// stays large to keep clusters apart; only the painted disc is capped.
const DRAW_MAX_RADIUS = 40;
// Hubs (the notes the others connect to) are drawn this much bigger than their
// physics radius alone would make them, so each starburst has an obvious centre
// without covering the notes around it.
const HUB_DRAW_BOOST = 1.3;
function drawRadius(n: SimNode): number {
  const r = Math.min(n.radius, DRAW_MAX_RADIUS);
  return n.hub ? r * HUB_DRAW_BOOST : r;
}

// Fallback cap for the global scope on the 2D canvas, which only stays smooth
// up to a few hundred nodes. The GPU (WebGL) renderer draws the whole vault, so
// this cap only applies when WebGL is unavailable.
const GLOBAL_2D_CAP = 600;
const WEBGL_ENABLED = true;

/**
 * Redesign: the graph's backdrop and edge colours follow the page theme (warm
 * charcoal in dark, cream in light), cached per theme so a frame never reads
 * computed styles.
 */
type GraphTheme = Parameters<WebGLGraphRenderer["setTheme"]>[0];
// The graph is dark in every app theme, so these never follow the page.
const GRAPH_THEME: GraphTheme = {
  core: [0.016, 0.016, 0.02], // #040405, near black
  mid: [0.008, 0.008, 0.01],
  rim: [0, 0, 0],
  line: [0.42, 0.62, 0.86, 0.34],
  hl: [0.62, 0.82, 1, 0.8],
};

/** Light each note sheds around it. Off: plain dots look cleaner than haloed ones. */
const GLOW = 0;
/** Dots are drawn at this share of the size the layouts make room for: small, calm dots. */
const DOT_SCALE = 0.6;
/** On Orbit, Radial and Ring no note is drawn more than this many times the smallest. */
const HUB_MAX_RATIO = 1.8;
/** Strength of the soft light round the most linked notes, so they stand out. */
const HUB_SHINE = 0.9;
/** Orbit: the outermost orbit turns once in this many seconds; inner ones are quicker. */
const ORBIT_TURN_S = 420;
/** Above this many notes Orbit holds still: turning them all costs too much per frame. */
const ORBIT_SPIN_MAX = 3000;
/** Likewise for links: each is redrawn as several curve pieces every frame. */
const ORBIT_SPIN_LINKS_MAX = 6000;
/** Orbit's entrance: each note glides out for this long, the outer ones starting later. */
const UNFURL_MS = 1100;
const UNFURL_STAGGER_MS = 700;
/** Pieces per drawn orbit ring. */
const RING_SEGMENTS = 120;
const GLOW_ORBIT = 0;

// Links thin out as their number grows. Every line at one fixed opacity piles
// up: a few hundred read as crisp threads, ten thousand as a grey haze that
// hides where one cluster ends and the next begins. Falloff as the 0.75 power
// from EDGE_DENSITY_REF links, so a vault twice as linked keeps about the same
// overall brightness. The floor stays low: at 0.5, 40,000 links (a 10,000-note
// vault) still summed to a solid white disc that hid every node behind it.
const EDGE_DENSITY_REF = 800;
const EDGE_DENSITY_FLOOR = 0.06;
function edgeDensityScale(edges: number): number {
  return Math.max(EDGE_DENSITY_FLOOR, Math.min(1, (EDGE_DENSITY_REF / Math.max(1, edges)) ** 0.75));
}
let densityThemeCache: { base: GraphTheme; edges: number; value: GraphTheme } | null = null;
function themeForEdges(edges: number): GraphTheme {
  const base = GRAPH_THEME;
  if (densityThemeCache?.base === base && densityThemeCache.edges === edges) {
    return densityThemeCache.value;
  }
  const [r, g, b, a] = base.line!;
  const value = { ...base, line: [r, g, b, a * edgeDensityScale(edges)] as typeof base.line };
  densityThemeCache = { base, edges, value };
  return value;
}

// Above this node count, the global graph runs its force layout in a Web Worker
// (see simWorker.ts) so a huge vault (50k+) can settle without freezing the UI
// thread. At or below it, the sim runs inline — proven smooth up to ~5.5k and it
// keeps drag/interaction latency zero. If the Worker API is unavailable, the
// global sim is capped to this size so the main thread can never lock up.
const WORKER_THRESHOLD = 8000;



// Edges are quiet connective threads (source-over), not the old additive bloom
// that washed the whole field into a purple haze.

// Names shown without hovering: the busiest notes, this many at a "Labels"
// setting of 1. Ones that would overlap a name already placed stay hidden.
const LABELS_AT_ONE = 60;
/** Links drawn behind a hover or a title filter keep this share of their opacity. */
const EDGE_DIM = 0.25;
/** How much of a link's colour comes from the folders it joins (0–255). */
const EDGE_TINT = 120;
/** Less on Orbit, where every link crosses the others: one quiet blue web. */
const EDGE_TINT_ORBIT = 50;
/** On Orbit links stay in the background so the orbits read; a hover brings a note's forward. */
const ORBIT_LINK_FADE = 0.4;
/** Opacity of Orbit's orbit rings. */
const ORBIT_RING_ALPHA = 0.26;
/** Up to this many notes, a name looks for a spot that covers none of them. */
const CLEAR_NAMES_MAX = 800;
/** Zoomed in, up to this many of the notes on screen are named too (busiest first). */
const ZOOM_NAMES_MAX = 150;
/** Zoomed in means fewer than this share of the notes are on screen. */
const ZOOM_NAMES_SHARE = 0.6;
/** Screen area each note name gets: a graph drawn small (zoomed out, or in a
 *  small window) names fewer notes, so the names never bury it. */
const NAME_AREA_PX = 18000;
/** Names shrink with the graph, down to this share of their size. */
const NAME_MIN_SCALE = 0.82;

type NameTag = {
  node: SimNode;
  el: HTMLDivElement;
  w: number;
  h: number;
  /** Size as measured; w and h are this times the frame's name scale. */
  w0: number;
  h0: number;
  /** Which side of its note it was last placed on, so a drifting name stays put. */
  side: number;
};
/** A folder's name. x0/y0 is its place in the layout; on Orbit it travels round
 *  with the orbit at `ring` (0: it stays), and x/y is where it is this frame. */
type FolderTag = { x: number; y: number; x0: number; y0: number; ring: number; el: HTMLDivElement; w: number; h: number };

/** Rebuild the name tags in `layer`; positions are set per frame. */
function syncHubLabels(
  layer: HTMLDivElement | null,
  nodes: SimNode[],
  labelScale: number,
  /** Notes named because they are on screen while zoomed in, after the busiest. */
  extra: SimNode[] = [],
  /** The tags shown now: a note still named keeps its tag, so it doesn't jump. */
  previous: NameTag[] = [],
): NameTag[] {
  if (!layer) return [];
  const busiest = nodes
    .filter((n) => n.linkCount > 0)
    .sort((a, b) => b.linkCount - a.linkCount)
    .slice(0, Math.round(labelScale * LABELS_AT_ONE));
  const named = [...new Set([...busiest, ...extra])];
  const keep = new Map(previous.filter((t) => t.el.isConnected).map((t) => [t.node, t]));
  const wanted = new Set(named);
  for (const t of previous) if (!wanted.has(t.node)) t.el.remove();
  layer.querySelectorAll(".graph-hub-label").forEach((el) => {
    if (![...keep.values()].some((t) => t.el === el)) el.remove();
  });
  const fresh = named.filter((n) => !keep.has(n));
  const els = fresh.map((node) => {
    const el = document.createElement("div");
    el.className = "graph-hub-label";
    el.textContent = node.title;
    layer.appendChild(el);
    return el;
  });
  // Measured once when made; the per-frame pass only moves them.
  const made = new Map(fresh.map((node, i) => [node, { node, el: els[i], w: els[i].offsetWidth, h: els[i].offsetHeight, w0: els[i].offsetWidth, h0: els[i].offsetHeight, side: 0 }]));
  return named.map((node) => keep.get(node) ?? made.get(node)!);
}

/** Rebuild the folder names around Radial and Ring. */
function syncFolderLabels(
  layer: HTMLDivElement | null,
  sections: TemplateLayout["sections"],
  colorOf: (label: string) => string | undefined,
): FolderTag[] {
  if (!layer) return [];
  layer.querySelectorAll(".graph-folder-label").forEach((el) => el.remove());
  const els = sections.map(({ label, count }) => {
    const el = document.createElement("div");
    el.className = "graph-folder-label";
    el.textContent = label;
    const color = colorOf(label);
    if (color) el.style.setProperty("--folder-color", color);
    const total = document.createElement("span");
    total.textContent = count.toLocaleString();
    el.appendChild(total);
    layer.appendChild(el);
    return el;
  });
  return sections.map((section, i) => ({
    x: section.x,
    y: section.y,
    x0: section.x,
    y0: section.y,
    ring: section.ring ?? 0,
    el: els[i],
    w: els[i].offsetWidth,
    h: els[i].offsetHeight,
  }));
}

/** Middle of a w×h tag placed `gap` px outward of (x, y) along (dx, dy). */
function outward(x: number, y: number, dx: number, dy: number, gap: number, w: number, h: number) {
  return {
    x: x + dx * (gap + w / 2),
    y: y + dy * (gap + h / 2),
  };
}

type Box = { x0: number; x1: number; y0: number; y1: number };

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

/**
 * Middle of a note's name: below it, or above, right or left of it when the
 * place below would cover another name or another note. Null when no side is
 * free: the note's name then shows on hover, or once there is room on zooming in.
 */
function freeSide(
  tag: NameTag,
  x: number,
  y: number,
  gap: number,
  names: Box[],
  dots: Box[],
  namedDots: Box[],
) {
  const spots = [
    { x, y: y + gap + tag.h / 2 },
    { x, y: y - gap - tag.h / 2 },
    { x: x + gap + tag.w / 2, y },
    { x: x - gap - tag.w / 2, y },
  ];
  for (const others of [[...names, ...dots], [...names, ...namedDots]]) {
    for (let k = 0; k < spots.length; k++) {
      const side = (tag.side + k) % spots.length;
      const at = spots[side];
      const box = { x0: at.x - tag.w / 2, x1: at.x + tag.w / 2, y0: at.y - tag.h / 2, y1: at.y + tag.h / 2 };
      if (others.some((o) => boxesOverlap(o, box))) continue;
      tag.side = side;
      return at;
    }
  }
  return null;
}

/** Size of a hover tag, estimated from its text (they are never measured). */
function tipSize(title: string, main: boolean): { w: number; h: number } {
  return {
    w: Math.min(220, title.length * (main ? 7 : 6.4) + (main ? 18 : 14)),
    h: main ? 22 : 19,
  };
}

/** Parse "#rgb"/"#rrggbb" or "rgb()/rgba()" into [r,g,b] 0–255; grey on failure. */
function parseColor(c: string): [number, number, number] {
  const s = c.trim();
  if (s.startsWith("#")) {
    let h = s.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (h.length >= 6) {
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
      ];
    }
  }
  const m = s.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const p = m[1].split(",").map((v) => parseFloat(v));
    return [p[0] || 0, p[1] || 0, p[2] || 0];
  }
  return [150, 150, 160];
}


type Drag =
  // On the globe a press never grabs a note: dragging spins the globe, and
  // `pick` is the note under the press, opened if the press turns out a click.
  | { type: "pan"; lastX: number; lastY: number; moved: boolean; pick?: SimNode | null }
  | {
      type: "node";
      node: SimNode;
      startX: number;
      startY: number;
      moved: boolean;
    }
  // Orbit / Radial / Ring: a note dragged off its fixed spot. It follows the pointer
  // and springs back to its place when let go.
  | {
      type: "spot";
      node: SimNode;
      startX: number;
      startY: number;
      fromDx: number;
      fromDy: number;
      moved: boolean;
    };

/** A note's place on the globe this frame: screen-world position and depth. */
type Placed = SimNode & {
  gx?: number;
  gy?: number;
  gz?: number;
  /** Radius it is drawn at (world units); hit-testing and labels read this too. */
  gr?: number;
  /** Its fill this frame, 0–255, for colouring its links. */
  rgb?: [number, number, number];
};

/** Seconds a released Orbit / Radial / Ring note takes to spring back to its spot. */
const TEMPLATE_SPRING_S = 1.1;

/** Switching shape glides every note from where it was to where it goes. */
const MORPH_MS = 850;

/** A note this far round the edge is turned to face you before it opens. */
const GLOBE_FACE_TO_OPEN = 0.55;
/** Notes are hidden once they turn this far behind the rim (depth z, -1..1)… */
const GLOBE_HIDE_Z = -0.02;
/** …after fading out over this much depth as they reach it. */
const GLOBE_RIM_FADE = 0.14;
/** Roughly the globe body's colour (webglRenderer's sphere), so notes fading
 *  round the rim fade into the surface instead of turning into dark dots. */
const GLOBE_BODY: [number, number, number] = [0.09, 0.1, 0.14];
/** Spin rests this long after the last touch before turning again. */
const GLOBE_SPIN_REST_MS = 3500;
/** Radians of turn per pixel dragged. */
const GLOBE_DRAG_TURN = 0.006;
/** The sphere is drawn at this share of the flat layout's radius. */
const GLOBE_SCALE = 0.92;
/** How far the globe zooms out from, and in on, its fitted size. */
const GLOBE_ZOOM_MIN = 0.4;
const GLOBE_ZOOM_MAX = 8;

interface Camera {
  x: number;
  y: number;
  k: number;
}

interface Colors {
  edge: string;
  edgeHighlight: string;
  nodeFallback: string;
  accent: string;
  label: string;
  labelActive: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Read the resolved (var()-free) colors the canvas paints with. */
function readColors(el: Element): Colors {
  const cs = getComputedStyle(el);
  const get = (name: string) => cs.getPropertyValue(name).trim();
  return {
    edge: get("--border-strong") || "rgba(120,120,140,0.25)",
    edgeHighlight: get("--accent") || FALLBACK_ACCENT,
    nodeFallback: get("--text-tertiary") || "#9a9aa5",
    accent: get("--accent") || FALLBACK_ACCENT,
    // Labels sit on the always-dark canvas, so they use fixed light-on-dark tones.
    label: "rgba(231, 226, 217, 0.55)",
    labelActive: "#f3eee6",
  };
}

/**
 * Build the full SimNode array for a graph, reusing existing node objects so
 * positions/velocities survive a data refresh. New nodes are seeded on a
 * golden-angle spiral near the origin (never all stacked at 0,0, which would
 * blow up the repulsion force on the first tick).
 */
function buildSimNodes(
  graph: Graph,
  previous: Map<string, SimNode>,
  seededEdges: number,
): { nodes: SimNode[]; reseeded: boolean } {
  const built = buildSimNodesRaw(graph, previous);
  markHubs(built);
  // Reseed when most of the graph is new, not only on the very first build:
  // the vault index often lands in stages (an empty or partial first answer,
  // then the rest), and notes arriving after the seed used to be dropped on
  // the old spiral with no cluster, settling into a cloud instead of flowers.
  const arrived = built.reduce((c, n) => c + (previous.has(n.id) ? 0 : 1), 0);
  // Same for links: notes can land before their links do, and a seed with no
  // links has no hubs to gather around.
  const linksArrived = graph.edges.length > seededEdges * 2 + 10;
  const reseeded = arrived > built.length * 0.5 || linksArrived;
  if (reseeded) seedByFolder(built);
  return { nodes: built, reseeded };
}

function buildSimNodesRaw(graph: Graph, previous: Map<string, SimNode>): SimNode[] {
  const n = Math.max(graph.nodes.length, 1);
  const spread = 60 + Math.sqrt(n) * 40;
  const maxDegree = graph.nodes.reduce((m, node) => Math.max(m, node.linkCount), 0);
  return graph.nodes.map((node, i) => {
    // Degree drives BOTH the visual size (bigger = more links) and the centering
    // mass (heavier → stronger pull to the single center point).
    const weight = centerWeight(node.linkCount, maxDegree);
    const prev = previous.get(node.id);
    if (prev) {
      prev.title = node.title;
      prev.path = node.path;
      prev.linkCount = node.linkCount;
      prev.radius = nodeRadius(node.linkCount);
      prev.weight = weight;
      return prev;
    }
    // Seed by weight: heavy nodes near the center, light ones farther out (on a
    // golden-angle spoke) so they drift only a little into their resting orbit.
    const angle = i * 2.399963;
    const r = spread * (1 - Math.min(weight, 1)) + 12;
    return {
      id: node.id,
      title: node.title,
      path: node.path,
      linkCount: node.linkCount,
      radius: nodeRadius(node.linkCount),
      weight,
      x: Math.cos(angle) * r,
      y: Math.sin(angle) * r,
      vx: 0,
      vy: 0,
      fx: null,
      fy: null,
    };
  });
}

// Undirected adjacency (node id -> neighbor ids), memoized per Graph instance so
// navigating between notes doesn't rebuild it from the full edge list each time.
const adjacencyCache = new WeakMap<Graph, Map<string, string[]>>();
function adjacencyOf(graph: Graph): Map<string, string[]> {
  const cached = adjacencyCache.get(graph);
  if (cached) return cached;
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const list = adj.get(a);
    if (list) list.push(b);
    else adj.set(a, [b]);
  };
  for (const e of graph.edges) {
    link(e.source, e.target);
    link(e.target, e.source);
  }
  adjacencyCache.set(graph, adj);
  return adj;
}

/** Ids within `depth` link-hops of `startId` (inclusive), following links in
 *  both directions — the node set of the local graph. */
function neighborhoodIds(graph: Graph, startId: string, depth: number): Set<string> {
  const adj = adjacencyOf(graph);
  const seen = new Set<string>([startId]);
  let frontier = [startId];
  for (let d = 0; d < depth && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const nb of adj.get(id) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return seen;
}

export function GraphView({ onClose }: { onClose: () => void }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const hubLayerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Separate GPU canvas for the global scope (a canvas can hold only one context
  // type, so WebGL gets its own; the 2D canvas keeps the local view).
  const webglCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // Whether the GPU renderer initialized. Read imperatively by `rebuild` to
  // decide the global fallback; mirrored to state (`webglError`) for the UI.
  const webglOkRef = useRef(false);
  const [webglError, setWebglError] = useState<string | null>(null);
  // On-screen WebGL diagnostic (updated imperatively, sampled to state below).
  // Shown only in dev builds or with the explicit flag (see graphDebug.ts).
  const [showDiag] = useState(() => graphDebugEnabled());
  const diagRef = useRef("");
  const [diag, setDiag] = useState("");
  // Hover tooltip for the WebGL global view: the hovered note's name + position
  // (canvas-local px). Set only when the hovered node changes.
  // Hover: the hovered note's name plus one tag per linked note, at each
  // node's screen position (canvas-local px). Set only when the hovered node changes.
  const [hoverTips, setHoverTips] = useState<
    { id: string; title: string; x: number; y: number; main: boolean }[]
  >([]);
  // Bounded self-heal: the graph can mount before the vault is fully open and
  // come back empty; retry a few times so it fills in instead of getting stuck.
  const emptyRetriesRef = useRef(0);
  // One-shot: fit the WebGL camera to the graph on (re)entry, then the user's
  // pan/zoom (shared `S.camera`) takes over.
  const webglNeedsFitRef = useRef(true);

  const { graph, loading, error, refresh } = useGraphData();
  // Only the Web Worker path (8k+ nodes) can set this. Inline layouts are
  // pre-settled synchronously before their first frame, so there is no window
  // in which they'd need to hide; the worker has one, and this covers it.
  const [settling, setSettling] = useState(false);

  // Settings live in BOTH a ref (read from inside the imperative canvas/sim
  // code, which can't see React state closures) and React state (drives the
  // controls panel). applyPatch keeps them in lockstep.
  const settingsRef = useRef<GraphSettings>(loadSettings());
  const [settings, setSettings] = useState<GraphSettings>(settingsRef.current);

  const [legend, setLegend] = useState<LegendEntry[]>([]);
  const [showControls, setShowControls] = useState(false);
  const [counts, setCounts] = useState({ nodes: 0, edges: 0, total: 0 });
  const [refreshSpin, setRefreshSpin] = useState(false);

  const openNotePath = useStore((s) => s.openNote?.path ?? null);
  const openNotePathRef = useRef(openNotePath);
  openNotePathRef.current = openNotePath;

  // One d3 simulation for the component's whole life (survives re-renders and
  // StrictMode remounts because refs persist). It is deliberately never allowed
  // to go cold: the alpha target floors at IDLE_ALPHA so the restoring forces
  // stay awake under the perpetual drift (see simulation.ts).
  const simRef = useRef<Simulation<SimNode, SimLink> | null>(null);
  if (!simRef.current) {
    simRef.current = createSimulation(settingsRef.current).alphaTarget(IDLE_ALPHA);
  }

  const graphRef = useRef<Graph | null>(null);
  const vaultPath = useStore((st) => st.vault?.path ?? null);
  const vaultPathRef = useRef(vaultPath);
  vaultPathRef.current = vaultPath;
  // Closing keeps this layout, so the next open is the same shape at once.
  useEffect(
    () => () => {
      const g = graphRef.current;
      const nodes = S.visNodes;
      if (!vaultPathRef.current || !g || S.bloom || S.assemble || settingsRef.current.scope !== "global") return;
      saveLayout(vaultPathRef.current, g, settingsRef.current, nodes);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Mutable, non-reactive state driving the canvas.
  const S = useRef({
    nodesById: new Map<string, SimNode>(),
    visNodes: [] as SimNode[],
    // Same array objects we hand to forceLink().links(): d3 rewrites their
    // source/target from id strings to SimNode refs IN PLACE, so after the call
    // we can read them as resolved links for drawing.
    visEdges: [] as SimLink[],
    // visNodes sorted small→large radius, so bigger ("nearer") orbs paint over
    // smaller ones and depth reads correctly. Order only changes on rebuild.
    drawOrder: [] as SimNode[],
    // One-shot: has the 2D canvas been wiped since the GPU renderer took over?
    cleared2d: false,
    colorById: new Map<string, string>(),
    hubLabels: [] as NameTag[],
    // Names for what is on screen when zoomed in: the camera they were picked
    // for, when the camera last moved, and when they were last picked.
    zoomKey: "",
    zoomMovedAt: 0,
    zoomBuiltAt: 0,
    zoomDirty: false,
    zoomExtra: [] as SimNode[],
    zoomTimer: 0,
    folderLabels: [] as FolderTag[],
    // Notes the title filter matches, or null with no filter.
    found: { query: "", nodes: null as SimNode[] | null, set: null as Set<SimNode> | null },
    camera: { x: 0, y: 0, k: 1 } as Camera,
    hoveredId: null as string | null,
    drag: null as Drag | null,
    rafId: null as number | null,
    needsDraw: true,
    restFrames: 0,
    bloom: null as BloomJob | null,
    // Opening from a background layout: notes grow from near the middle to
    // their finished spots (positions are final; only the view animates in).
    assemble: null as { t0: number; nodes: SimNode[]; to: Float32Array } | null,
    // Big graphs: the latest positions from the layout worker. Notes glide
    // toward them every frame instead of jumping when a batch lands (a batch
    // can be a tenth of a second apart on a 10,000-note vault).
    workerTarget: null as Float32Array | null,
    // The first worker layout is hidden until it settles; its entrance plays then.
    introPending: false,
    easeLast: 0,
    cameraFitted: false,
    // Bumped whenever note positions change (a sim tick, a worker frame, the
    // assemble step). Per-frame caches compare against it, so a spinning globe
    // or a resting template reuses work instead of redoing it every frame.
    layoutRev: 0,
    lastSpinDraw: 0,
    // The camera re-frames until this time after a shape switch, even at rest.
    fitUntil: 0,
    // When the dev readout last asked the GPU for its error state.
    diagAt: 0,
    // When the hover tags were last placed again (see loop).
    tipsAt: 0,
    // The person has zoomed or panned, so a window resize leaves the view alone.
    userCamera: false,
    // The shape drawn last frame; a change starts a morph from where notes were.
    view: "flat" as GraphShape,
    morph: null as { t0: number; from: Float32Array; fromR: Float32Array; nodes: SimNode[] } | null,
    // Orbit / Radial / Ring positions for the current visible set (they never move).
    template: null as
      | (TemplateLayout & { shape: TemplateShape; nodes: SimNode[]; index: Map<SimNode, number>; smallest: number })
      | null,
    // Orbit: seconds its orbits have turned (stands still while a note is hovered
    // or dragged), when that was last advanced, and when the entrance started.
    orbitClock: 0,
    orbitLast: 0,
    unfurlT0: 0,
    // Orbit / Radial / Ring: notes the user dragged off their spot, as world offsets.
    templateOffsets: new Map<SimNode, { dx: number; dy: number }>(),
    // Released notes springing back to their Orbit / Radial / Ring spot.
    templateSprings: new Map<SimNode, { dx: number; dy: number; t0: number }>(),
    seededEdges: 0,
    idleTimer: 0,
    // Large global graphs offload the force sim to a Web Worker so the UI thread
    // never blocks. `useWorker` is set per-rebuild; `workerActive` mirrors the
    // worker's "still settling" state (drives redraws); `workerGen` drops stale
    // position buffers after a rebuild; `indexById` maps a node id to its slot
    // in the position buffer for drag fix/release.
    useWorker: false,
    workerActive: false,
    workerGen: 0,
    indexById: new Map<string, number>(),
    // Startup "come to life" burst: timestamp when the graph first got data, and
    // a one-time flag so the energizing velocity kick is applied only once.
    introStart: 0,
    introKicked: false,
    colors: {
      edge: "rgba(120,120,140,0.25)",
      edgeHighlight: FALLBACK_ACCENT,
      nodeFallback: "#9a9aa5",
      accent: FALLBACK_ACCENT,
      label: "rgba(205, 210, 224, 0.6)",
      labelActive: "#f2f4fb",
    } as Colors,
    fontFamily: DEFAULT_FONT_FAMILY,
    // Globe view: rotation, an eased turn toward a note, the smoothed frame the
    // flat layout is unfolded in, and when the person last touched it.
    globe: {
      rot: { yaw: 0, pitch: 0 } as GlobeRotation,
      target: null as GlobeRotation | null,
      frame: null as GlobeFrame | null,
      lastTouch: 0,
      // Zoom on top of the fit. The globe has no camera of its own to steer, so
      // nothing can move it off the middle of the window.
      zoom: 1,
      lastT: 0,
      on: false,
    },
  }).current;

  // Set by the canvas effect once it defines the real draw scheduler. Starts as
  // a no-op so callers (rebuild, applyPatch) are safe before that effect runs.
  const requestDrawRef = useRef<() => void>(() => {});
  // Recomputes per-node colors from the current visible set + accent, and pushes
  // the legend to React state. Also set by the canvas effect (needs S.accent).
  const recolorRef = useRef<() => void>(() => {});

  // Force-layout Web Worker for large global graphs. Created once, lives for the
  // component's whole life (like simRef). Its streamed positions are written
  // straight into the current render nodes, so the renderer/edges/hover code all
  // keep reading the same objects — the only difference is the sim math happens
  // off-thread. Created lazily and defensively: if Worker isn't available the
  // ref stays null and rebuild() caps the global sim so the main thread is safe.
  const workerRef = useRef<SimClient | null>(null);
  if (workerRef.current === null && typeof Worker !== "undefined") {
    try {
      workerRef.current = new SimClient(
        (buf, alpha, gen) => {
          if (gen !== S.workerGen) return; // stale layout, ignore
          const vn = S.visNodes;
          if (buf.length !== vn.length * 2) return; // set changed under us
          // Don't jump: the draw loop eases each note toward this (easeToTarget).
          S.workerTarget = buf;
          S.workerActive = alpha > 0.005;
          S.needsDraw = true;
          requestDrawRef.current();
        },
        (gen) => {
          if (gen !== S.workerGen) return;
          S.workerActive = false;
          S.needsDraw = true;
          // The FIRST settle of a hidden layout: restart the entrance clock so
          // the fade begins now rather than having elapsed invisibly while the
          // worker was still working. Not on later settles: replaying the
          // entrance dimmed every link to half and back after each setting
          // change, which read as a flicker.
          if (S.introPending) {
            S.introPending = false;
            S.introStart = performance.now();
          }
          setSettling(false);
          requestDrawRef.current();
        },
      );
    } catch {
      workerRef.current = null;
    }
  }
  // Tear the worker down for good on final unmount. Deferred a tick because
  // StrictMode unmounts and remounts every effect in dev: disposing straight
  // away leaves this ref on a dead worker, and the settle never reports back.
  const workerDisposeRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    window.clearTimeout(workerDisposeRef.current);
    return () => {
      workerDisposeRef.current = window.setTimeout(() => workerRef.current?.dispose(), 0);
    };
  }, []);

  // Recompute visible nodes/edges from the latest graph + filter settings, feed
  // them to the simulation, refresh colors, and reheat. Called on data change
  // and whenever a filter setting changes.
  const rebuild = useCallback(() => {
    const sim = simRef.current;
    const g = graphRef.current;
    if (!sim || !g) return;
    const s = settingsRef.current;

    const { nodes: all, reseeded } = buildSimNodes(g, S.nodesById, S.seededEdges);
    if (reseeded) S.seededEdges = g.edges.length;
    S.nodesById = new Map(all.map((n) => [n.id, n]));

    // Local scope: draw only the open note's neighborhood (a handful of nodes,
    // so it stays smooth on any vault and re-centers as you move between notes).
    // Falls back to the global overview when nothing is open.
    const openNode =
      s.scope === "local"
        ? all.find((n) => n.path === openNotePathRef.current)
        : undefined;

    let visNodes: SimNode[];
    if (openNode) {
      const keep = neighborhoodIds(g, openNode.id, Math.max(1, s.localDepth));
      visNodes = all.filter((n) => keep.has(n.id));
    } else {
      // Global overview: HIDE by degree/orphans (search DIMS at draw-time). With
      // the GPU renderer we draw the whole set; without it (WebGL unavailable) we
      // fall back to the 2D canvas and cap to the most-connected nodes so it
      // stays smooth. The header reports the full total, so the cap is visible.
      visNodes = all.filter(
        (n) => !(s.hideOrphans && n.linkCount === 0) && n.linkCount >= s.minDegree,
      );
      if (!webglOkRef.current && visNodes.length > GLOBAL_2D_CAP) {
        visNodes = [...visNodes]
          .sort((a, b) => b.linkCount - a.linkCount)
          .slice(0, GLOBAL_2D_CAP);
      } else if (
        workerRef.current === null &&
        visNodes.length > WORKER_THRESHOLD
      ) {
        // No Web Worker available to offload the layout — cap the live sim so a
        // huge vault can't lock up the main thread. (When the worker exists, the
        // full set goes to it below instead of being capped.)
        visNodes = [...visNodes]
          .sort((a, b) => b.linkCount - a.linkCount)
          .slice(0, WORKER_THRESHOLD);
      }
    }
    const visible = new Set(visNodes.map((n) => n.id));
    const links: SimLink[] = g.edges
      .filter((e) => visible.has(e.source) && visible.has(e.target))
      .map((e) => ({ source: e.source, target: e.target }));

    // d3 init order: nodes() BEFORE link.links() so the link force resolves
    // {source,target} ids against the current node array.
    sim.nodes(visNodes);
    (sim.force("link") as ForceLink<SimNode, SimLink>).links(links);
    // Re-apply forces now that the node count is known — repulsion scales with
    // it, so a 5k global graph spreads while a small local one stays compact.
    configureForces(sim, s);

    // Only the first build gets a full reheat. After that, warm the layout just
    // enough to absorb the change (and never *cool* one that's already hotter).
    const first = !S.introKicked;
    sim.alpha(first ? REHEAT_FIRST : Math.max(sim.alpha(), REHEAT_REFRESH));

    // When real data lands (or most of it arrives late and was reseeded), the
    // seed already holds the cluster skeleton: a short warm-up takes out the
    // first jolt, then the loop blooms it live, one tick per frame. Not for the
    // worker path (8k+ notes), which settles off-thread instead (see
    // `worker.init(..., first)` below).
    let finished: Float32Array | undefined;
    if ((first || reseeded) && visNodes.length > 0) {
      const willUseWorker =
        !openNode && workerRef.current !== null && visNodes.length > WORKER_THRESHOLD;
      const ready =
        !openNode && vaultPathRef.current ? takeLayout(vaultPathRef.current, g, s) : null;
      // Opened while the background layout is still going: wait for it, so a big
      // vault opens into the same finished shape instead of starting a second
      // layout from scratch. The loop must not tick this many notes meanwhile.
      const pending =
        first && willUseWorker && !ready && vaultPathRef.current
          ? layoutPending(vaultPathRef.current, g, s)
          : null;
      if (pending) {
        S.useWorker = true;
        S.workerActive = false;
        setSettling(true);
        setCounts({ nodes: visNodes.length, edges: links.length, total: g.nodes.length });
        void pending.then(() => {
          if (hubLayerRef.current) rebuild();
        });
        return;
      }
      const covered = ready ? visNodes.filter((n) => ready.has(n.id)).length : 0;
      if (ready && covered >= visNodes.length * 0.95) {
        // The background layout is finished: open straight into it.
        const to = new Float32Array(visNodes.length * 2);
        visNodes.forEach((n, i) => {
          const p = ready.get(n.id);
          if (p) { n.x = p.x; n.y = p.y; }
          n.vx = n.vy = 0;
          to[i * 2] = n.x;
          to[i * 2 + 1] = n.y;
        });
        sim.alpha(IDLE_ALPHA);
        S.bloom = null;
        S.assemble = { t0: performance.now(), nodes: visNodes, to };
        finished = to;
        setSettling(false);
      } else if (!willUseWorker) {
        S.bloom = beginBloom(sim, S.bloom);
      }
      S.introKicked = true;
      S.introStart = performance.now();
    }

    S.visNodes = visNodes;
    S.visEdges = links; // now resolved in place by forceLink
    S.drawOrder = [...visNodes].sort((a, b) => a.radius - b.radius);

    // Size the flow to the layout we just built (its own radius sets both the
    // drift speed and the wavelength) so the motion looks the same whether this
    // vault is 40 notes or 5000. Measured after the pre-settle, when positions
    // mean something.
    (sim.force("flow") as FlowForce).scale(layoutScale(visNodes));

    // Large global graphs: run the force layout in a Web Worker so the UI thread
    // never blocks. The worker owns its own copy and streams positions back into
    // these same node objects (loop() skips the main-thread tick while active).
    const worker = workerRef.current;
    const useWorker =
      !openNode && worker !== null && visNodes.length > WORKER_THRESHOLD;
    S.useWorker = useWorker;
    if (useWorker && worker) {
      S.indexById = new Map(visNodes.map((n, i) => [n.id, i]));
      // A later rebuild (a filter or data change) carries on from where the
      // notes are, with a gentle nudge. Re-seeding made every Min links or
      // Hide unlinked change throw the whole vault back into a spiral and lay
      // it out from scratch, which on a big vault took a minute.
      S.workerTarget = null;
      let warmFrom: Float32Array | undefined;
      if (!finished) {
        const cur = new Float32Array(visNodes.length * 2);
        let ok = true;
        visNodes.forEach((n, i) => {
          if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) ok = false;
          cur[i * 2] = n.x;
          cur[i * 2 + 1] = n.y;
        });
        if (ok) warmFrom = cur;
      }
      const nodeSpec = visNodes.map((n) => ({
        id: n.id,
        path: n.path,
        radius: n.radius,
        weight: n.weight,
      }));
      const linkSpec = links
        .map((l) => {
          const sid = typeof l.source === "string" ? l.source : l.source.id;
          const tid = typeof l.target === "string" ? l.target : l.target.id;
          return { source: S.indexById.get(sid)!, target: S.indexById.get(tid)! };
        })
        .filter((l) => l.source !== undefined && l.target !== undefined);
      S.workerGen = worker.init(
        nodeSpec,
        linkSpec,
        s,
        1200,
        800,
        first,
        finished ?? warmFrom,
        finished ? undefined : warmFrom ? (first || reseeded ? REHEAT_SEED : REHEAT_REFRESH) : undefined,
      );
      S.workerActive = !finished;
      // A pre-settle is impossible here — blocking the thread for an 8k+ node
      // layout is exactly the freeze the worker exists to avoid. So the reveal
      // waits instead: hold the graph hidden through the FIRST settle and fade
      // it in cool, rather than showing a huge field rearranging itself. Only
      // the first build; later refreshes are small warm nudges (REHEAT_REFRESH)
      // that must not blank a graph the user is already looking at.
      if (first && !finished) {
        S.introPending = true;
        setSettling(true);
      }
    } else if (worker) {
      // Switched to local or a small enough set: park the worker.
      worker.stop();
      S.workerActive = false;
    }

    const accent = S.colors.accent || FALLBACK_ACCENT;
    const { colorById, legend: lg } = assignColors(visNodes, s.colorMode, accent);
    S.colorById = colorById;
    S.hubLabels = syncHubLabels(hubLayerRef.current, visNodes, s.labelScale);
    // A new set of notes: the zoomed-in names are picked again.
    S.zoomExtra = [];
    S.zoomDirty = true;
    setLegend(lg);
    setCounts({ nodes: visNodes.length, edges: links.length, total: g.nodes.length });

    requestDrawRef.current();
  }, [S]);

  /** Frame the whole graph again, gliding there. */
  const refit = useCallback(() => {
    S.fitUntil = performance.now() + MORPH_MS + 150;
    S.cameraFitted = true;
    S.userCamera = false;
  }, [S]);

  // Merge a settings patch: persist, update both mirrors, and apply live with
  // the cheapest reaction the change requires.
  const applyPatch = useCallback(
    (patch: Partial<GraphSettings>) => {
      const next = { ...settingsRef.current, ...patch };
      settingsRef.current = next;
      saveSettings(next);
      setSettings(next);

      const sim = simRef.current;
      if (!sim) return;

      const keys = Object.keys(patch) as (keyof GraphSettings)[];
      const touchesFilter = keys.some(
        (k) =>
          k === "minDegree" ||
          k === "hideOrphans" ||
          k === "scope" ||
          k === "localDepth",
      );
      const touchesForces = keys.some(
        (k) =>
          k === "charge" ||
          k === "linkDistance" ||
          k === "linkStrength" ||
          k === "gravity",
      );

      if (touchesFilter) {
        // Fewer/more nodes: rebuild the sim data and let it re-settle. The shape
        // grows or shrinks with the count, so frame it again.
        refit();
        rebuild();
        return;
      }
      if (touchesForces) {
        // Physics changed: re-apply params without disturbing positions, then
        // gently reheat so the layout eases into its new equilibrium.
        if (S.useWorker) {
          // The off-thread sim owns the layout here — hand it the new params.
          workerRef.current?.setSettings(next);
          S.workerActive = true;
        } else {
          configureForces(sim, next);
          sim.alpha(Math.max(sim.alpha(), REARRANGE_ALPHA));
        }
        requestDrawRef.current();
        return;
      }
      // Visual-only (nodeSize / edgeThickness / labelScale / colorMode / search):
      // no reheat — just recolor if needed and repaint one frame.
      if (keys.includes("colorMode") || keys.includes("labelScale")) recolorRef.current();
      if (keys.includes("shape")) {
        S.globe.frame = null;
        refit();
      }
      requestDrawRef.current();
    },
    [rebuild, refit, S],
  );

  const onReset = useCallback(() => {
    const next = { ...DEFAULT_SETTINGS };
    settingsRef.current = next;
    saveSettings(next);
    setSettings(next);
    const sim = simRef.current;
    if (sim) {
      configureForces(sim, next);
      S.globe.frame = null;
      S.globe.zoom = 1;
      refit();
      rebuild(); // recolors + reheats with the reset filter/appearance
    }
  }, [rebuild, refit, S]);

  // Feed freshly-built graph data into the running simulation.
  useEffect(() => {
    graphRef.current = graph;
    if (graph) {
      webglNeedsFitRef.current = true; // re-fit the WebGL camera to new data
      S.userCamera = false;
      rebuild();
    }
  }, [graph, rebuild]);

  // Re-fit the WebGL camera each time Global scope is (re)entered.
  useEffect(() => {
    if (settings.scope === "global") webglNeedsFitRef.current = true;
  }, [settings.scope]);

  // Re-center the local graph when the open note changes (no-op in global scope,
  // where the view doesn't depend on which note is open).
  useEffect(() => {
    if (settingsRef.current.scope === "local" && graphRef.current) rebuild();
  }, [openNotePath, rebuild]);

  // Sample the imperative WebGL diagnostic into state a couple times a second
  // (diagnostic HUD only; avoids a per-frame setState). Dev builds or the
  // explicit debug flag only: a release build never shows the HUD.
  useEffect(() => {
    if (!WEBGL_ENABLED || !showDiag) return;
    const id = setInterval(() => setDiag(diagRef.current), 500);
    return () => clearInterval(id);
  }, [showDiag]);

  // Self-heal an empty graph: if the data came back with no nodes (the view can
  // mount before the vault's index is ready), retry a few times. A genuinely
  // empty vault just settles after the retries and shows the empty state.
  useEffect(() => {
    if (loading) return;
    if (graph && graph.nodes.length > 0) {
      emptyRetriesRef.current = 0;
      return;
    }
    if (graph && graph.nodes.length === 0 && emptyRetriesRef.current < 3) {
      emptyRetriesRef.current += 1;
      const id = setTimeout(refresh, 400);
      return () => clearTimeout(id);
    }
  }, [graph, loading, refresh]);

  // ---- Canvas setup: runs once; everything else flows through refs. ----
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const sim = simRef.current!;
    // Set by the cleanup: a frame or spring-back already asked for must not run
    // against the disposed renderer, or keep this closure alive for ever.
    let disposed = false;

    // GPU renderer for the global scope (best-effort; if WebGL2 is unavailable
    // we simply never switch to it). Its own canvas — a canvas can hold only one
    // context type.
    let webgl: WebGLGraphRenderer | null = null;
    const webglCanvas = webglCanvasRef.current;
    if (webglCanvas && WEBGL_ENABLED) {
      try {
        webgl = new WebGLGraphRenderer(webglCanvas);
      } catch (e) {
        webgl = null;
        setWebglError(e instanceof Error ? e.message : String(e));
        console.error("[graph] WebGL init failed:", e);
      }
    }
    webglOkRef.current = webgl !== null;

    // A tiny color-parse cache so the per-frame draw stays allocation-free.
    const rgbCache = new Map<string, [number, number, number]>();
    const getRgb = (c: string): [number, number, number] => {
      let v = rgbCache.get(c);
      if (!v) {
        v = parseColor(c);
        rgbCache.set(c, v);
      }
      return v;
    };

    let width = 0;
    let height = 0;
    let dpr = window.devicePixelRatio || 1;

    S.colors = readColors(wrap);
    S.fontFamily =
      getComputedStyle(wrap).getPropertyValue("--font-body").trim() ||
      DEFAULT_FONT_FAMILY;

    function resize() {
      const rect = wrap!.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      dpr = window.devicePixelRatio || 1;
      canvas!.width = Math.max(1, Math.floor(width * dpr));
      canvas!.height = Math.max(1, Math.floor(height * dpr));
      if (webgl) webgl.resize(width, height, dpr);
      if (!S.userCamera) {
        // Land on the new fit at once: a resize is already motion enough.
        S.fitUntil = performance.now() + 100;
        S.cameraFitted = false;
      }
      requestDraw();
    }
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();

    // Recompute per-node colors + legend. Registered so applyPatch/theme changes
    // can trigger it (degree/uniform palettes depend on the live accent color).
    function recolor() {
      const s = settingsRef.current;
      const accent = S.colors.accent || FALLBACK_ACCENT;
      const { colorById, legend: lg } = assignColors(
        S.visNodes,
        s.colorMode,
        accent,
      );
      S.colorById = colorById;
      S.hubLabels = syncHubLabels(hubLayerRef.current, S.visNodes, s.labelScale, S.zoomExtra, S.hubLabels);
      if (S.template) nameFolders(S.template);
      setLegend(lg);
    }
    /** Folder names for Orbit / Radial / Ring, in the legend's colours. */
    function nameFolders(t: TemplateLayout) {
      const byFolder = settingsRef.current.colorMode === "folder";
      const colors = new Map<string, string>();
      if (byFolder) {
        for (const n of S.visNodes) {
          const label = n.path.includes("/") ? n.path.split("/")[0] : "Root";
          if (!colors.has(label)) colors.set(label, S.colorById.get(n.id) ?? S.colors.nodeFallback);
        }
      }
      S.folderLabels = syncFolderLabels(hubLayerRef.current, t.sections, (label) => colors.get(label));
    }
    recolorRef.current = recolor;

    // Re-read colors when the light/dark toggle flips data-theme, then recolor
    // (accent-derived palettes must follow the theme).
    const themeObserver = new MutationObserver(() => {
      S.colors = readColors(wrap!);
      recolor();
      requestDraw();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    function screenToWorld(sx: number, sy: number) {
      return {
        x: (sx - width / 2 - S.camera.x) / S.camera.k,
        y: (sy - height / 2 - S.camera.y) / S.camera.k,
      };
    }

    function nodeAt(sx: number, sy: number): SimNode | null {
      const { x: wx, y: wy } = screenToWorld(sx, sy);
      const nodeScale = settingsRef.current.nodeSize;
      let best: SimNode | null = null;
      let bestDist = Infinity;
      const onGlobe = S.globe.on;
      for (const node of S.visNodes) {
        const p = node as Placed;
        // The far side of the globe is out of reach: spin to it instead.
        if (onGlobe && (p.gz ?? 1) < 0) continue;
        const dx = (p.gx ?? node.x) - wx;
        const dy = (p.gy ?? node.y) - wy;
        const d = Math.sqrt(dx * dx + dy * dy);
        // At least the dot as drawn (never under MIN_NODE_PX), plus a forgiving
        // margin: the dots are small, and a 4 px margin made hovering fiddly.
        const drawn = Math.max(p.gr ?? drawRadius(node) * nodeScale, MIN_NODE_PX / S.camera.k);
        const hitRadius = drawn + HOVER_SLOP_PX / S.camera.k;
        if (d <= hitRadius && d < bestDist) {
          best = node;
          bestDist = d;
        }
      }
      return best;
    }

    // ---- Globe ----
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    /** The shape to draw: the chosen one, or Flat where it cannot apply. */
    function viewWanted(): GraphShape {
      const s = settingsRef.current;
      if (s.scope !== "global" || webgl == null) return "flat";
      if (s.shape === "globe" && S.visNodes.length < GLOBE_MIN_NODES) return "flat";
      return s.shape ?? DEFAULT_SETTINGS.shape;
    }

    function morphing(): boolean {
      return S.morph != null && performance.now() - S.morph.t0 < MORPH_MS;
    }

    /** Orbit / Radial / Ring: fixed spots from folder and link count, computed once per set. */
    function placeTemplate(shape: TemplateShape) {
      const nodes = S.visNodes;
      let t = S.template;
      // The first time the graph opens on a shape like this, notes glide out to
      // their places instead of appearing there. A shape switch morphs instead.
      if (!t && S.morph == null && !reducedMotion) S.unfurlT0 = performance.now();
      if (!t || t.shape !== shape || t.nodes !== nodes) {
        const L = templateLayout(nodes, shape);
        let smallest = Infinity;
        for (const s of L.size) if (s < smallest) smallest = s;
        t = { shape, nodes, ...L, index: new Map(nodes.map((n, i) => [n, i])), smallest: Number.isFinite(smallest) ? smallest : 1 };
        S.template = t;
        S.templateOffsets.clear();
        S.templateSprings.clear();
        nameFolders(t);
      }
      // The layout gives every note room at the default node size.
      const scale = (settingsRef.current.nodeSize / DEFAULT_SETTINGS.nodeSize) * DOT_SCALE;
      const now = performance.now();
      if (shape === "orbit") {
        const dt = S.orbitLast ? Math.min(0.1, (now - S.orbitLast) / 1000) : 0;
        if (orbitTurning()) S.orbitClock += dt;
      }
      S.orbitLast = now;
      const unfurl = unfurling() ? now - S.unfurlT0 : -1;
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i] as Placed;
        let x = t.pos[i * 2];
        let y = t.pos[i * 2 + 1];
        // A hub is at most a little bigger than the smallest note: given all the
        // room a small vault leaves it, it filled that room as a big disc.
        let r = Math.min(t.size[i], t.smallest * HUB_MAX_RATIO) * scale;
        if (shape === "orbit") {
          [x, y] = turnOnOrbit(t, x, y, orbitAngle(t, t.orbitOf[i]));
        }
        if (unfurl >= 0) {
          // Inner notes first; each swings out along a short arc as it grows.
          const reach = Math.hypot(x, y / t.squash) / Math.max(1, t.outer);
          const k = clamp((unfurl - reach * UNFURL_STAGGER_MS) / UNFURL_MS, 0, 1);
          const e = 1 - Math.pow(1 - k, 3);
          [x, y] = turnOnOrbit(t, x * e, y * e, (1 - e) * -0.9);
          r *= e;
        }
        p.gr = r;
        p.gx = x;
        p.gy = y;
        p.gz = 1;
      }
    }

    /** Orbit turns while nobody is pointing at or dragging a note. */
    function orbitTurning(): boolean {
      return (
        viewWanted() === "orbit" &&
        !reducedMotion &&
        S.hoveredId == null &&
        !S.drag &&
        S.visNodes.length <= ORBIT_SPIN_MAX &&
        S.visEdges.length <= ORBIT_SPIN_LINKS_MAX &&
        // Nobody is looking: the window runs unthrottled behind other apps,
        // so a turning graph there kept the computer busy for nothing.
        !document.hidden &&
        document.hasFocus()
      );
    }

    /** A re-frame asked for (filter change, Reset) still gliding into place. */
    function refitOwed(): boolean {
      return performance.now() < S.fitUntil;
    }

    function unfurling(): boolean {
      return S.unfurlT0 > 0 && performance.now() - S.unfurlT0 < UNFURL_MS + UNFURL_STAGGER_MS;
    }

    /**
     * How far an orbit has turned. Inner orbits go round faster, as planets do;
     * the core turns as one body so its spiral of notes keeps its shape. Every
     * note on one orbit shares its angle, so notes never close up on each other.
     */
    function orbitAngle(t: NonNullable<typeof S.template>, ring: number): number {
      const R = t.rings.length ? t.rings[t.rings.length - 1] : t.r;
      const rate = ring > 0 ? Math.pow(R / ring, 1.3) : 2.2;
      return -((Math.PI * 2) / ORBIT_TURN_S) * Math.min(2.6, rate) * S.orbitClock;
    }

    /** Turn a point of a tilted shape round its middle, in the shape's own plane. */
    function turnOnOrbit(t: NonNullable<typeof S.template>, x: number, y: number, angle: number): [number, number] {
      if (angle === 0) return [x, y];
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      const uy = y / t.squash;
      return [x * c - uy * s, (x * s + uy * c) * t.squash];
    }

    /**
     * Radial, Ring and Globe: notes the user is dragging, or that are springing
     * back after a drag, sit this far off their place. A damped spring (a touch
     * of overshoot, then settled) carries a released note home.
     */
    function applyDragOffsets() {
      const now = performance.now();
      for (const [n, sp] of S.templateSprings) {
        const t = (now - sp.t0) / 1000;
        if (t >= TEMPLATE_SPRING_S) {
          S.templateSprings.delete(n);
          S.templateOffsets.delete(n);
          continue;
        }
        const k = Math.exp(-6 * t) * Math.cos(11 * t);
        S.templateOffsets.set(n, { dx: sp.dx * k, dy: sp.dy * k });
      }
      if (!S.templateOffsets.size) return;
      for (const [n, off] of S.templateOffsets) {
        const p = n as Placed;
        if (p.gx === undefined) continue;
        p.gx += off.dx;
        p.gy = p.gy! + off.dy;
      }
    }

    /** Flat and Globe: size from links, with room made for a crowded vault. */
    function sizeByLinks(onGlobe: boolean) {
      const nodeScale = settingsRef.current.nodeSize;
      const countScale = Math.min(1, 60 / Math.sqrt(Math.max(1, S.visNodes.length)));
      for (const n of S.visNodes) {
        const p = n as Placed;
        // Hubs skip the crowd shrink so the heavy centres stay heavy-looking.
        const crowd = n.hub ? 1 : countScale;
        p.gr = drawRadius(n) * nodeScale * DOT_SCALE * crowd * (onGlobe ? 0.5 + 0.65 * facing(p.gz!) : 1);
      }
    }

    /** Notes the title filter matches; null when there is no filter. */
    function foundNodes(): Set<SimNode> | null {
      const query = settingsRef.current.search.trim().toLowerCase();
      const f = S.found;
      if (f.query !== query || f.nodes !== S.visNodes) {
        f.query = query;
        f.nodes = S.visNodes;
        f.set = query ? new Set(S.visNodes.filter((n) => n.title.toLowerCase().includes(query))) : null;
      }
      return f.set;
    }

    function placeFlat() {
      for (const n of S.visNodes) {
        const p = n as Placed;
        p.gx = n.x;
        p.gy = n.y;
        p.gz = 1;
      }
    }

    /** Capture where every note is drawn now, as the start of a morph. */
    function startMorph() {
      const nodes = S.visNodes;
      const from = new Float32Array(nodes.length * 2);
      const fromR = new Float32Array(nodes.length);
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i] as Placed;
        from[i * 2] = p.gx ?? p.x;
        from[i * 2 + 1] = p.gy ?? p.y;
        fromR[i] = p.gr ?? 0;
      }
      S.morph = { t0: performance.now(), from, fromR, nodes };
    }

    /** Blend this frame's spots with where the morph started. */
    function applyMorph() {
      const m = S.morph;
      if (!m) return;
      if (m.nodes !== S.visNodes || !morphing()) {
        S.morph = null;
        return;
      }
      const t = (performance.now() - m.t0) / MORPH_MS;
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const nodes = S.visNodes;
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i] as Placed;
        p.gx = m.from[i * 2] + (p.gx! - m.from[i * 2]) * e;
        p.gy = m.from[i * 2 + 1] + (p.gy! - m.from[i * 2 + 1]) * e;
        p.gr = m.fromR[i] + (p.gr! - m.fromR[i]) * e;
      }
    }

    /** Where a note is drawn this frame: on the globe, or its flat spot. */
    function viewPos(n: SimNode): { x: number; y: number; z: number } {
      const p = n as Placed;
      if (p.gx !== undefined) return { x: p.gx, y: p.gy!, z: p.gz ?? 1 };
      return { x: n.x, y: n.y, z: 1 };
    }

    /** True while the globe still has motion to show: a turn or the idle spin. */
    function globeMoving(): boolean {
      if (!S.globe.on) return false;
      if (S.globe.target) return true;
      // Hovering a note holds it still, so its tags stay on the notes they name.
      return (
        !reducedMotion &&
        !S.drag &&
        S.hoveredId == null &&
        performance.now() - S.globe.lastTouch > GLOBE_SPIN_REST_MS
      );
    }

    /** True while the frame is still easing onto a layout that may have stopped. */
    function globeEasing(): boolean {
      return S.globe.on && !sphereCache.landed;
    }

    let frameXs = new Float32Array(0);
    let frameYs = new Float32Array(0);
    const unit: SpherePoint = { x: 0, y: 0, z: 0 };
    /** Advance the rotation and place every note on the sphere for this frame. */
    function placeOnGlobe() {
      const g = S.globe;
      const nodes = S.visNodes;
      const now = performance.now();
      const dt = g.lastT ? Math.min(0.1, (now - g.lastT) / 1000) : 0;
      g.lastT = now;
      if (g.target) {
        g.rot.yaw += (g.target.yaw - g.rot.yaw) * 0.14;
        g.rot.pitch += (g.target.pitch - g.rot.pitch) * 0.14;
        if (Math.abs(g.target.yaw - g.rot.yaw) + Math.abs(g.target.pitch - g.rot.pitch) < 0.002) {
          g.target = null;
        }
      } else if (globeMoving()) {
        g.rot.yaw += GLOBE_SPIN * dt;
      }
      // Unfolding onto the sphere is the costly part (several trig calls per
      // note) and depends only on positions and the frame, so it is cached and
      // a plain spin only re-rotates.
      const cache = sphereCache;
      const fresh =
        cache.landed && cache.nodes === nodes && cache.rev === S.layoutRev && cache.frame === g.frame;
      if (!fresh) unfoldOntoSphere(nodes);
      const fr = g.frame!;
      const R = fr.r * GLOBE_SCALE;
      const cyw = Math.cos(g.rot.yaw);
      const syw = Math.sin(g.rot.yaw);
      const cp = Math.cos(g.rot.pitch);
      const sp = Math.sin(g.rot.pitch);
      const ux = cache.x;
      const uy = cache.y;
      const uz = cache.z;
      for (let i = 0; i < nodes.length; i++) {
        const x = ux[i] * cyw + uz[i] * syw;
        const z1 = -ux[i] * syw + uz[i] * cyw;
        const p = nodes[i] as Placed;
        p.gx = fr.cx + x * R;
        p.gy = fr.cy + (uy[i] * cp - z1 * sp) * R;
        p.gz = uy[i] * sp + z1 * cp;
      }
    }

    const sphereCache = {
      nodes: null as SimNode[] | null,
      rev: -1,
      frame: null as GlobeFrame | null,
      // False until the smoothed frame reaches the latest layout. It has to keep
      // easing after the layout stops, or notes past a stale outline pile up.
      landed: false,
      x: new Float32Array(0),
      y: new Float32Array(0),
      z: new Float32Array(0),
    };
    /** Recompute the frame (smoothed) and every note's unrotated sphere point. */
    function unfoldOntoSphere(nodes: SimNode[]) {
      const g = S.globe;
      // The frame is the finished shape while it assembles, so the notes gather
      // from the front of the globe out over its whole surface. At rest it is
      // smoothed, so the gentle drift cannot make the globe breathe.
      let f: GlobeFrame;
      if (S.assemble) {
        const to = S.assemble.to;
        const xs = new Float32Array(to.length / 2);
        const ys = new Float32Array(to.length / 2);
        for (let i = 0; i < xs.length; i++) {
          xs[i] = to[i * 2];
          ys[i] = to[i * 2 + 1];
        }
        f = frameOf(xs, ys, xs.length);
      } else {
        if (frameXs.length < nodes.length) {
          frameXs = new Float32Array(nodes.length);
          frameYs = new Float32Array(nodes.length);
        }
        for (let i = 0; i < nodes.length; i++) {
          frameXs[i] = nodes[i].x;
          frameYs[i] = nodes[i].y;
        }
        f = frameOf(frameXs, frameYs, nodes.length);
      }
      if (!g.frame || S.assemble) g.frame = f;
      else g.frame = easeFrame(g.frame, f);
      const fr = g.frame;
      const c = sphereCache;
      if (c.x.length !== nodes.length) {
        c.x = new Float32Array(nodes.length);
        c.y = new Float32Array(nodes.length);
        c.z = new Float32Array(nodes.length);
      }
      for (let i = 0; i < nodes.length; i++) {
        toSphere(nodes[i].x, nodes[i].y, fr, unit);
        c.x[i] = unit.x;
        c.y[i] = unit.y;
        c.z[i] = unit.z;
      }
      c.nodes = nodes;
      c.rev = S.layoutRev;
      c.frame = fr;
      c.landed = fr === f;
    }

    /** Turn the globe so this note faces the viewer. */
    function turnToFace(n: SimNode) {
      const fr = S.globe.frame;
      if (!fr) return;
      const target = faceRotation(toSphere(n.x, n.y, fr, { x: 0, y: 0, z: 0 }));
      target.yaw = yawToward(S.globe.rot.yaw, target.yaw);
      S.globe.target = target;
      S.globe.lastTouch = performance.now();
      requestDraw();
    }

    // ---- Drawing ----
    function draw() {
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx!.clearRect(0, 0, width, height); // transparent → CSS backdrop shows through
      ctx!.save();
      ctx!.translate(width / 2 + S.camera.x, height / 2 + S.camera.y);
      ctx!.scale(S.camera.k, S.camera.k);

      const s = settingsRef.current;
      const colors = S.colors;
      const k = S.camera.k;

      const hovered = S.hoveredId
        ? S.nodesById.get(S.hoveredId) ?? null
        : null;
      const neighbors = new Set<string>();
      if (hovered) {
        neighbors.add(hovered.id);
        for (const e of S.visEdges) {
          const src = e.source as SimNode;
          const tgt = e.target as SimNode;
          if (src.id === hovered.id) neighbors.add(tgt.id);
          if (tgt.id === hovered.id) neighbors.add(src.id);
        }
      }

      const search = s.search.trim().toLowerCase();
      const matches = (n: SimNode) =>
        search === "" || n.title.toLowerCase().includes(search);

      // Label fade threshold scales inversely with labelScale — a higher
      // "Labels" setting reveals labels at lower zoom; 0 hides all but hover/open.
      const ls = s.labelScale;
      const start = LABEL_FADE_START / Math.max(ls, 0.0001);
      const end = LABEL_FADE_END / Math.max(ls, 0.0001);
      const zoomLabelAlpha =
        ls <= 0 ? 0 : clamp((k - start) / (end - start), 0, 1);

      // The light half of the heartbeat. The nodes brighten on the same two beats
      // the CSS scales on, so the brain looks like it pulses rather than like it
      // was merely animated in. The layout underneath does not move at all.
      const nowT = performance.now();
      const introT =
        S.introStart > 0 ? clamp((nowT - S.introStart) / INTRO_MS, 0, 1) : 1;
      const introEase = 1 - Math.pow(1 - introT, 3); // easeOutCubic

      const nodeScale = s.nodeSize * DOT_SCALE;
      const drawNodes = S.drawOrder;

      // ---- Edges: quiet connective threads (source-over, batched) ----
      ctx!.globalCompositeOperation = "source-over";
      const edgeWidth = s.edgeThickness / k;
      {
        const L = GRAPH_THEME.line!;
        ctx!.strokeStyle = `rgb(${Math.round(L[0] * 255)},${Math.round(L[1] * 255)},${Math.round(L[2] * 255)})`;
      }
      // Matched to the GPU path's edge alpha so the WebGL-unavailable fallback
      // doesn't look like a different, dimmer product.
      ctx!.globalAlpha =
        (hovered ? 0.3 : 1) * GRAPH_THEME.line![3] * edgeDensityScale(S.visEdges.length) * (0.5 + 0.5 * introEase);
      ctx!.lineWidth = edgeWidth;
      ctx!.beginPath();
      for (const e of S.visEdges) {
        const src = e.source as SimNode;
        const tgt = e.target as SimNode;
        if (hovered && (src.id === hovered.id || tgt.id === hovered.id)) continue;
        ctx!.moveTo(src.x, src.y);
        ctx!.lineTo(tgt.x, tgt.y);
      }
      ctx!.stroke();
      if (hovered) {
        // The hovered node's own links light up with the accent, drawn on top.
        ctx!.strokeStyle = colors.edgeHighlight;
        ctx!.globalAlpha = 0.85;
        ctx!.lineWidth = edgeWidth * 1.8;
        ctx!.beginPath();
        for (const e of S.visEdges) {
          const src = e.source as SimNode;
          const tgt = e.target as SimNode;
          if (src.id !== hovered.id && tgt.id !== hovered.id) continue;
          ctx!.moveTo(src.x, src.y);
          ctx!.lineTo(tgt.x, tgt.y);
        }
        ctx!.stroke();
      }

      // ---- Node bodies: one flat colour each, no shadow or glow ----
      ctx!.globalCompositeOperation = "source-over";
      for (const node of drawNodes) {
        const isOpen = node.path === openNotePathRef.current;
        const isHovered = hovered?.id === node.id;
        const dimByHover = hovered != null && !neighbors.has(node.id);
        const dimBySearch = !matches(node);
        const dimmed = dimByHover || dimBySearch;

        const base = drawRadius(node) * nodeScale;
        const r = isHovered ? base * 1.3 : base;
        const color = isOpen
          ? colors.accent
          : S.colorById.get(node.id) ?? colors.nodeFallback;

        // A colored bloom for the open note / hovered orb — a little extra life.

        // Flat base disc, then the baked shadow + light sprites stamp matte
        // volume onto it. globalAlpha carries into the sprites, so a dimmed orb
        // simply shades fainter — no separate dim path needed.
        ctx!.globalAlpha = dimmed ? 0.24 : 1;
        ctx!.fillStyle = color;
        ctx!.beginPath();
        ctx!.arc(node.x, node.y, r, 0, Math.PI * 2);
        ctx!.fill();
        // Redesign: flat matte discs (the baked gloss sprites are skipped).

        // The open note gets an accent ring so it's findable at a glance.
        if (isOpen) {
          ctx!.lineWidth = 2 / k;
          ctx!.strokeStyle = colors.accent;
          ctx!.globalAlpha = dimmed ? 0.4 : 1;
          ctx!.beginPath();
          ctx!.arc(node.x, node.y, r + 3 / k, 0, Math.PI * 2);
          ctx!.stroke();
        }

        // Labels: fade in with zoom, always shown on hover and for the open note.
        const isLinked = hovered != null && !isHovered && neighbors.has(node.id);
        const wantLabel = isHovered || isOpen || isLinked || zoomLabelAlpha > 0.01;
        if (wantLabel) {
          let alpha = isHovered || isOpen ? 1 : isLinked ? 0.9 : zoomLabelAlpha;
          if (dimBySearch && !isHovered) alpha *= 0.2;
          else if (dimByHover) alpha *= 0.25;
          if (alpha > 0.01) {
            ctx!.globalAlpha = alpha;
            ctx!.fillStyle = isOpen ? colors.labelActive : colors.label;
            ctx!.font = `${11 / k}px ${S.fontFamily}`;
            ctx!.textAlign = "center";
            ctx!.textBaseline = "top";
            ctx!.fillText(node.title, node.x, node.y + r + 3 / k);
          }
        }
      }
      ctx!.globalAlpha = 1;
      ctx!.globalCompositeOperation = "source-over";
      ctx!.restore();

      // The full-screen additive light flash that used to fire here is gone. It
      // was the visual cover for the layout rearranging itself underneath, and
      // with the layout now settled before the first frame there is nothing to
      // cover — it just read as a flashbulb. The entrance is the wrapper's fade
      // (`.graph-intro`) plus `glowBoost` above, and that is deliberately all.
    }

    // Global scope: draw every node on the GPU. The instance buffer is rebuilt
    // every frame (the layout is always drifting), so the RenderNode wrappers
    // are POOLED and mutated in place — allocating a few thousand objects plus
    // their color arrays 60 times a second would hand the GC a steady diet for
    // as long as the graph is open.
    // Screen positions for the hovered note and every note it links to, capped
    // so a hub with hundreds of links doesn't bury the canvas in text.
    const HOVER_TIP_CAP = 40;
    function hoverTipsFor(hit: SimNode) {
      const cam = S.camera;
      const w = canvas!.clientWidth;
      const h = canvas!.clientHeight;
      // Middle of a note's tag: outward on Ring, where a tag underneath would lie
      // across the links and its neighbours; below the note elsewhere.
      const tagAt = (n: SimNode, main: boolean) => {
        const at = viewPos(n);
        const { w: tw, h: th } = tipSize(n.title, main);
        const x = w / 2 + cam.x + at.x * cam.k;
        const y = h / 2 + cam.y + at.y * cam.k;
        const gap = ((n as Placed).gr ?? 0) * (main ? 1.3 : 1.1) * cam.k + 6;
        const d = Math.hypot(at.x, at.y) || 1;
        const mid = S.view === "ring"
          ? outward(x, y, at.x / d, at.y / d, gap, tw, th)
          : { x, y: y + gap + th / 2 };
        const box = { x0: mid.x - tw / 2 - 2, x1: mid.x + tw / 2 + 2, y0: mid.y - th / 2 - 1, y1: mid.y + th / 2 + 1 };
        return { box, tip: { id: n.id, title: n.title, main, x: mid.x, y: mid.y } };
      };
      const first = tagAt(hit, true);
      const tips = [first.tip];
      const taken = [first.box];
      const ids = graphRef.current ? neighborhoodIds(graphRef.current, hit.id, 1) : new Set<string>();
      // S.indexById is only filled for the worker path, so scan the visible nodes.
      // Busiest neighbours first, and a tag that would cover one already placed
      // is skipped: a hub with hundreds of links must not stack its names.
      const linked = S.visNodes
        .filter((n) => n.id !== hit.id && ids.has(n.id) && viewPos(n).z >= 0)
        .sort((a, b) => b.linkCount - a.linkCount);
      for (const n of linked) {
        if (tips.length > HOVER_TIP_CAP) break;
        const { box, tip } = tagAt(n, false);
        if (taken.some((t) => boxesOverlap(t, box))) continue;
        taken.push(box);
        tips.push(tip);
      }
      return tips;
    }

    // The tags sit at screen positions, so a pan or zoom would leave them
    // behind; drop them and let the next pointer move hover afresh.
    /** Light up `node` and its links as on hover, and name them. */
    function holdHover(node: SimNode) {
      if (S.hoveredId === node.id) return;
      S.hoveredId = node.id;
      canvas!.classList.add("is-hovering-node");
      setHoverTips(hoverTipsFor(node));
    }

    function clearHoverTips() {
      if (S.hoveredId == null) return;
      S.hoveredId = null;
      canvas!.classList.remove("is-hovering-node");
      setHoverTips([]);
    }

    /**
     * The sphere itself, painted by the GPU backdrop (setSphere): a lit body
     * with a darker limb and a hairline rim, so the notes read as lying on a
     * solid globe. (It used to be drawn on the 2D canvas underneath, where the
     * GPU canvas's opaque backdrop hid it completely.)
     */
    function drawSphere(fr: GlobeFrame, cam: Camera) {
      // Coming from Flat / Orbit / Radial / Ring the sphere fades and swells in with the
      // notes' glide, so the switch reads as one motion instead of a pop.
      const t = S.morph && morphing() ? clamp((performance.now() - S.morph.t0) / MORPH_MS, 0, 1) : 1;
      const appear = 1 - Math.pow(1 - t, 3);
      const R = fr.r * GLOBE_SCALE * cam.k * (0.88 + 0.12 * appear) * 1.02;
      const cx = width / 2 + cam.x + fr.cx * cam.k;
      const cy = height / 2 + cam.y + fr.cy * cam.k;
      webgl?.setSphere(cx * dpr, cy * dpr, R * dpr, appear);
    }


    const webglNodes: RenderNode[] = [];
    // The objects behind webglNodes, kept across frames: on the globe the drawn
    // count changes as it turns, and truncating the list would drop them.
    const nodePool: RenderNode[] = [];
    let depthOrder = new Uint32Array(0);
    /** Note indices from the far side of the globe to the near side. */
    // A counting sort into depth buckets: linear, allocation-free, and fine
    // enough that no two visibly overlapping notes paint in the wrong order.
    const DEPTH_BUCKETS = 512;
    const bucketCount = new Uint32Array(DEPTH_BUCKETS + 1);
    let bucketOf = new Uint16Array(0);
    function globeOrder(): Uint32Array {
      const nodes = S.visNodes as Placed[];
      const n = nodes.length;
      if (depthOrder.length !== n) {
        depthOrder = new Uint32Array(n);
        bucketOf = new Uint16Array(n);
      }
      bucketCount.fill(0);
      for (let i = 0; i < n; i++) {
        const b = Math.min(DEPTH_BUCKETS - 1, Math.max(0, ((nodes[i].gz! + 1) / 2) * DEPTH_BUCKETS) | 0);
        bucketOf[i] = b;
        bucketCount[b + 1]++;
      }
      for (let b = 0; b < DEPTH_BUCKETS; b++) bucketCount[b + 1] += bucketCount[b];
      for (let i = 0; i < n; i++) depthOrder[bucketCount[bucketOf[i]]++] = i;
      return depthOrder;
    }
    const hoverCache = {
      id: null as string | null,
      graph: null as Graph | null,
      set: null as Set<string> | null,
    };
    // What the uploaded links were built from; unchanged means skip the rebuild
    // and the upload (Radial and Ring never move, so they upload once).
    let edgeKey = "";
    let highlightKey = "";
    const curveScratch = new Float32Array(CURVE_SEGMENTS * 4);
    let edgePositions = new Float32Array(0);
    let edgeTints = new Uint8Array(0);
    function drawWebGL() {
      if (!webgl || !webglCanvas) return;
      // Wipe the 2D canvas the first time the GPU renderer paints. Both canvases
      // are stacked in the same box and the 2D one is never cleared once WebGL
      // owns the frame, so whatever it last drew just sits there underneath — and
      // any gap in the GPU layer (the entrance pulse briefly scaling under 1, a
      // dpr change, a lost context) reveals a stale graph behind the live one.
      // A canvas resize clears itself, so once is genuinely enough.
      if (!S.cleared2d && ctx) {
        ctx.clearRect(0, 0, canvas!.width, canvas!.height);
        S.cleared2d = true;
      }
      const fallback = S.colors.nodeFallback;
      // Hover: light up the hovered node + its direct neighbors, dim the rest,
      // so you can see a note's connections at a glance.
      const hoveredId = S.hoveredId;
      // A note's neighbours only change with the hover or the data, never per
      // frame, so the lookup is kept between frames.
      if (hoverCache.id !== hoveredId || hoverCache.graph !== graphRef.current) {
        hoverCache.id = hoveredId;
        hoverCache.graph = graphRef.current;
        hoverCache.set =
          hoveredId && graphRef.current ? neighborhoodIds(graphRef.current, hoveredId, 1) : null;
      }
      const hlSet = hoverCache.set;
      const found = foundNodes();
      const bg = GRAPH_THEME.mid ?? [1, 1, 1];
      const view = viewWanted();
      if (view !== S.view) {
        // Only a change between two drawn frames glides; the first frame just lands.
        if (S.visNodes.length > 0 && (S.visNodes[0] as Placed).gx !== undefined) startMorph();
        S.view = view;
        S.globe.frame = null;
        S.templateOffsets.clear();
        S.templateSprings.clear();
        // Leaving the globe: wipe its sphere off the 2D canvas underneath.
        S.cleared2d = false;
      }
      const onGlobe = view === "globe";
      S.globe.on = onGlobe;
      if (onGlobe) placeOnGlobe();
      else if (isTemplate(view)) placeTemplate(view);
      else placeFlat();
      if (view === "flat" || onGlobe) sizeByLinks(onGlobe);
      if (view !== "flat") applyDragOffsets();
      applyMorph();
      // On the globe the far side paints first, so the near side covers it.
      const order = onGlobe ? globeOrder() : null;
      // A solid globe: the far half is hidden behind the sphere, as on a real
      // one. Notes fade out as they turn round the rim (GLOBE_RIM_FADE) and are
      // not drawn past it. While the globe forms or unfolds, everything shows.
      const solidGlobe = onGlobe && !morphing();
      let j = 0;
      const shineNodes: RenderNode[] = [];
      const topNodes: RenderNode[] = [];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let k = 0; k < S.visNodes.length; k++) {
        const i = order ? order[k] : k;
        const n = S.visNodes[i] as Placed;
        const c = getRgb(S.colorById.get(n.id) ?? fallback);
        n.rgb = c;
        const rim = solidGlobe ? clamp((n.gz! - GLOBE_HIDE_Z) / GLOBE_RIM_FADE, 0, 1) : 1;
        if (rim <= 0) continue;
        // Facing the viewer: 1 at the front of the globe, 0 at the back.
        const face = onGlobe ? facing(n.gz!) : 1;
        const depthFade = onGlobe ? (0.12 + 0.88 * face * face) * rim : 1;
        const faded = hlSet ? !hlSet.has(n.id) : found != null && !found.has(n);
        const dim = (faded ? 0.16 : 1) * depthFade;
        const big =
          n.id === hoveredId ? 1.3 : hlSet && hlSet.has(n.id) ? 1.1 : 1;
        let rn = nodePool[j];
        if (!rn) {
          rn = { x: 0, y: 0, r: 0, color: [0, 0, 0] };
          nodePool[j] = rn;
        }
        webglNodes[j] = rn;
        if (n.hub && !faded) shineNodes.push(rn);
        if (hlSet && !faded) topNodes.push(rn);
        const px = n.gx!;
        const py = n.gy!;
        rn.x = px;
        rn.y = py;
        rn.r = n.gr! * big;
        // Dim toward the canvas, not toward black: on the cream light theme a
        // plain multiply turned every unrelated note into a black dot.
        const to = solidGlobe ? GLOBE_BODY : bg;
        rn.color[0] = (c[0] / 255) * dim + to[0] * (1 - dim);
        rn.color[1] = (c[1] / 255) * dim + to[1] * (1 - dim);
        rn.color[2] = (c[2] / 255) * dim + to[2] * (1 - dim);
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
        j++;
      }
      webglNodes.length = j;
      webgl.setNodes(webglNodes);
      webgl.setShineNodes(shineNodes, HUB_SHINE);
      webgl.setTopNodes(topNodes);
      // Edges: two world-space vertices per link (source → target), read from
      // the sim nodes forceLink resolved in place.
      const edges = S.visEdges;
      const curved = isTemplate(view) ? view : null;
      const per = curved ? CURVE_SEGMENTS * 4 : 4;
      const ringCount = view === "orbit" && S.template ? S.template.rings.length : 0;
      const room = edges.length * per + ringCount * RING_SEGMENTS * 4;
      if (edgePositions.length < room) {
        edgePositions = new Float32Array(room);
        edgeTints = new Uint8Array(room);
      }
      // On the globe only links with both ends on the front are drawn; the far
      // side is hidden behind the sphere, which is what reads as a solid globe.
      // Radial and Ring bend each link toward the middle (Ring bundles the
      // links between folders across it).
      const moving = morphing() || S.assemble != null || globeEasing() || unfurling() || (view === "orbit" && orbitTurning());
      const nextEdgeKey = onGlobe
        ? `g${S.layoutRev}:${S.globe.rot.yaw}:${S.globe.rot.pitch}:${moving ? performance.now() : 0}`
        : `${view}${S.layoutRev}:${edges.length}:${moving ? performance.now() : 0}:${curved ? S.template?.pos.length : 0}`;
      const edgesChanged = nextEdgeKey !== edgeKey || S.needsDraw;
      edgeKey = nextEdgeKey;
      let w = 0;
      const tpl = curved ? S.template : null;
      const pieces = per / 4;
      // Each piece of a link blends from one end's folder colour to the other's,
      // so a bundle of links says which folders it joins. One segment is four
      // floats and four tint bytes, so both arrays share an offset.
      const tint = (a: [number, number, number], b: [number, number, number], end: number) => {
        for (let q = 0; q < pieces; q++) {
          const t = (q + 0.5) / pieces;
          const o = end - (pieces - q) * 4;
          edgeTints[o] = a[0] + (b[0] - a[0]) * t;
          edgeTints[o + 1] = a[1] + (b[1] - a[1]) * t;
          edgeTints[o + 2] = a[2] + (b[2] - a[2]) * t;
          edgeTints[o + 3] = view === "orbit" ? EDGE_TINT_ORBIT : EDGE_TINT;
        }
      };
      for (let i = 0; edgesChanged && i < edges.length; i++) {
        const src = edges[i].source as Placed;
        const tgt = edges[i].target as Placed;
        if (solidGlobe ? src.gz! < GLOBE_HIDE_Z || tgt.gz! < GLOBE_HIDE_Z : onGlobe && src.gz! + tgt.gz! < 0.1) continue;
        if (curved && tpl) {
          const a = tpl.index.get(src);
          const b = tpl.index.get(tgt);
          const same = a !== undefined && b !== undefined && tpl.group[a] === tpl.group[b];
          w = writeCurve(src.gx!, src.gy!, tgt.gx!, tgt.gy!, curvePull(curved, same), edgePositions, w);
          tint(src.rgb!, tgt.rgb!, w);
          continue;
        }
        edgePositions[w++] = src.gx!;
        edgePositions[w++] = src.gy!;
        edgePositions[w++] = tgt.gx!;
        edgePositions[w++] = tgt.gy!;
        tint(src.rgb!, tgt.rgb!, w);
      }
      // Orbit's orbits, as faint ellipses under the notes. They grow in with the
      // entrance; a turning orbit is the same ellipse, so only that moves them.
      if (edgesChanged && ringCount && S.template) {
        const tpl0 = S.template;
        const line = GRAPH_THEME.line ?? [0.5, 0.6, 0.8, 0.3];
        // The links' blue, lifted toward white: a guide, quieter than any note.
        const rgb = [0, 1, 2].map((c) => Math.round((line[c] + (1 - line[c]) * 0.25) * 255));
        const grow = unfurling() ? clamp((performance.now() - S.unfurlT0) / (UNFURL_MS + UNFURL_STAGGER_MS), 0, 1) : 1;
        const g = 1 - Math.pow(1 - grow, 3);
        for (const ring of tpl0.rings) {
          for (let q = 0; q < RING_SEGMENTS; q++) {
            const a0 = (q / RING_SEGMENTS) * Math.PI * 2;
            const a1 = ((q + 1) / RING_SEGMENTS) * Math.PI * 2;
            edgePositions[w] = Math.cos(a0) * ring * g;
            edgePositions[w + 1] = Math.sin(a0) * ring * g * tpl0.squash;
            edgePositions[w + 2] = Math.cos(a1) * ring * g;
            edgePositions[w + 3] = Math.sin(a1) * ring * g * tpl0.squash;
            edgeTints[w] = rgb[0];
            edgeTints[w + 1] = rgb[1];
            edgeTints[w + 2] = rgb[2];
            edgeTints[w + 3] = 255;
            w += 4;
          }
        }
      }
      if (edgesChanged) webgl.setEdges(edgePositions.subarray(0, w), edgeTints.subarray(0, w));
      // Hover: bright rays from the hovered node to each of its neighbors, so
      // connections are traceable even in a huge cloud.
      const nextHighlightKey = `${hoveredId}|${edgeKey}`;
      if (nextHighlightKey === highlightKey && !edgesChanged) {
        // Same hover over the same positions: the uploaded rays still stand.
      } else if (hoveredId) {
        highlightKey = nextHighlightKey;
        const hl: number[] = [];
        for (let i = 0; i < edges.length; i++) {
          const s = edges[i].source as SimNode;
          const t = edges[i].target as SimNode;
          if (s.id === hoveredId || t.id === hoveredId) {
            const a = viewPos(s);
            const b = viewPos(t);
            if (a.z < 0 || b.z < 0) continue;
            if (curved) {
              // The same curve the link itself is drawn with.
              const ia = tpl?.index.get(s);
              const ib = tpl?.index.get(t);
              const same = ia !== undefined && ib !== undefined && tpl!.group[ia] === tpl!.group[ib];
              writeCurve(a.x, a.y, b.x, b.y, curvePull(curved, same), curveScratch, 0);
              for (const v of curveScratch) hl.push(v);
            } else {
              hl.push(a.x, a.y, b.x, b.y);
            }
          }
        }
        webgl.setHighlightEdges(new Float32Array(hl));
      } else {
        highlightKey = nextHighlightKey;
        webgl.setHighlightEdges(new Float32Array(0));
      }
      // One-shot: fit the shared camera to the graph. After that the user's
      // pan/zoom (which mutates S.camera via the 2D handlers) drives the view.
      const refitting = performance.now() < S.fitUntil;
      if ((webglNeedsFitRef.current || refitting || onGlobe) && webglNodes.length > 0) {
        // Keep the graph framed as the layout expands during settle; the flag is
        // cleared the moment the user pans/zooms (in the interaction handlers).
        // While it assembles, frame the finished shape so it grows into view.
        if (onGlobe && S.globe.frame) {
          // Frame the whole sphere, not the notes: while it forms the notes
          // cover only its front, and fitting to them made the globe shrink.
          const fr = S.globe.frame;
          const R = fr.r * GLOBE_SCALE;
          minX = fr.cx - R;
          maxX = fr.cx + R;
          minY = fr.cy - R;
          maxY = fr.cy + R;
        } else if (curved && S.template) {
          // The finished shape, so the camera does not chase the glide.
          const R = S.template.outer;
          minX = -R;
          maxX = R;
          minY = -R * S.template.squash;
          maxY = -minY;
        } else if (S.assemble) {
          const to = S.assemble.to;
          minX = minY = Infinity;
          maxX = maxY = -Infinity;
          for (let i = 0; i < to.length; i += 2) {
            if (to[i] < minX) minX = to[i];
            if (to[i] > maxX) maxX = to[i];
            if (to[i + 1] < minY) minY = to[i + 1];
            if (to[i + 1] > maxY) maxY = to[i + 1];
          }
          S.cameraFitted = false;
        }
        const bw = Math.max(1, maxX - minX);
        const bh = Math.max(1, maxY - minY);
        // Ease toward the fit rather than snapping: as the clusters bloom the
        // box grows every frame, and a snap turns that into a jittery zoom.
        // Radial and Ring leave room around them for note and folder names.
        // Orbit's names sit between its orbits, so it can run nearly edge to edge.
        const named = curved != null && curved !== "orbit";
        const padX = named ? Math.min(230, width * 0.2) : 40;
        const padY = named ? Math.min(70, height * 0.1) : 40;
        const fit = Math.min((width - padX * 2) / bw, (height - padY * 2) / bh);
        const k = onGlobe ? clamp(fit * S.globe.zoom, MIN_SCALE, MAX_SCALE) : fit;
        const x = -((minX + maxX) / 2) * k;
        const y = -((minY + maxY) / 2) * k;
        const ease = !S.cameraFitted ? 1 : refitting ? 0.12 : CAMERA_EASE;
        S.camera.k += (k - S.camera.k) * ease;
        S.camera.x += (x - S.camera.x) * ease;
        S.camera.y += (y - S.camera.y) * ease;
        S.cameraFitted = true;
      }
      // Same transform as the 2D path: screen_css = width/2 + cam.x + world·cam.k,
      // then scaled by dpr into the device-pixel drawing buffer.
      const cam = S.camera;
      if (onGlobe && S.globe.frame) drawSphere(S.globe.frame, cam);
      else webgl.setSphere(0, 0, 0, 0);
      // Folder names first, then notes, busiest first; one that would cover a
      // name already placed is hidden this frame rather than drawn on top of it.
      const placed: Box[] = [];
      // w and h are the size on screen; s scales the tag about its middle.
      const setTag = (el: HTMLDivElement, x: number, y: number, w: number, h: number, show: boolean, s = 1): boolean => {
        el.style.transform = `translate(${x - w / s / 2}px, ${y - h / s / 2}px)${s === 1 ? "" : ` scale(${s})`}`;
        const box = { x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2 };
        const visible = show && !placed.some((b) => boxesOverlap(b, box));
        if (visible) placed.push(box);
        el.style.opacity = visible ? "1" : "0";
        return visible;
      };
      const midX = width / 2 + cam.x;
      const midY = height / 2 + cam.y;
      const tplNow = S.template;
      for (const tag of S.folderLabels) {
        if (view === "orbit" && tplNow && tag.ring) {
          [tag.x, tag.y] = turnOnOrbit(tplNow, tag.x0, tag.y0, orbitAngle(tplNow, tag.ring));
        }
        const d = Math.hypot(tag.x, tag.y) || 1;
        const dx = tag.x / d;
        const dy = tag.y / d;
        const x = midX + tag.x * cam.k;
        const y = midY + tag.y * cam.k;
        // Ring: past the note names, which reach further at the sides than above.
        const gap = view === "ring" ? 20 + Math.abs(dx) * Math.min(110, width * 0.07) : 10;
        // On Orbit the layout gives the name's own place, between two orbits.
        const at = view === "orbit"
          ? { x, y }
          : outward(x, y, dx, dy, gap, tag.w, tag.h);
        setTag(tag.el, at.x, at.y, tag.w, tag.h, curved != null && hlSet == null && !morphing() && !unfurling());
      }
      // A name looks for a side where it covers no dot: none at all in a vault
      // of ordinary size, else at least not another named note's.
      const boxOf = (n: SimNode): Box => {
        const at = viewPos(n);
        const rad = ((n as Placed).gr ?? 0) * cam.k;
        const x = midX + at.x * cam.k;
        const y = midY + at.y * cam.k;
        return { x0: x - rad, x1: x + rad, y0: y - rad, y1: y + rad };
      };
      // Zoomed in, name the notes on screen as well, once the camera has
      // rested a moment (and about once a second while the notes move).
      {
        const now = performance.now();
        const key = `${Math.round(cam.k * 50)}:${Math.round(cam.x / 24)}:${Math.round(cam.y / 24)}:${width}:${height}`;
        if (key !== S.zoomKey) {
          S.zoomKey = key;
          S.zoomMovedAt = now;
          S.zoomDirty = true;
          // A resting graph draws no frames: ask for one once the camera has settled.
          window.clearTimeout(S.zoomTimer);
          S.zoomTimer = window.setTimeout(() => requestDrawRef.current?.(), 220);
        }
        const drifting = morphing() || unfurling() || onGlobe || (view === "orbit" && orbitTurning());
        if (now - S.zoomMovedAt > 180 && (S.zoomDirty || (drifting && now - S.zoomBuiltAt > 1000))) {
          S.zoomDirty = false;
          S.zoomBuiltAt = now;
          const seen: SimNode[] = [];
          // Round the back of the globe a note is out of view however far out
          // you are, so only the front counts: counted against every note, the
          // globe always read as zoomed in and named up to 150 more.
          let front = 0;
          for (const n of S.visNodes) {
            if (onGlobe && ((n as Placed).gz ?? 1) < 0.35) continue;
            front++;
            const at = viewPos(n);
            const x = midX + at.x * cam.k;
            const y = midY + at.y * cam.k;
            if (x < 0 || y < 0 || x > width || y > height) continue;
            seen.push(n);
          }
          const zoomed = seen.length < front * ZOOM_NAMES_SHARE;
          const extra = zoomed
            ? seen.sort((a, b) => b.linkCount - a.linkCount).slice(0, ZOOM_NAMES_MAX)
            : [];
          const same = extra.length === S.zoomExtra.length && extra.every((n, i) => n === S.zoomExtra[i]);
          if (!same) {
            S.zoomExtra = extra;
            S.hubLabels = syncHubLabels(hubLayerRef.current, S.visNodes, settingsRef.current.labelScale, extra, S.hubLabels);
          }
        }
      }
      const beside = view !== "ring" && S.hubLabels.length > 0;
      const named = beside ? S.hubLabels.map((tag) => boxOf(tag.node)) : [];
      const dots = beside && S.visNodes.length <= CLEAR_NAMES_MAX ? S.visNodes.map(boxOf) : named;
      // How big the graph is drawn decides how many names it gets and their size.
      // Zoomed in, the notes on screen are named as before.
      const drawnW = clamp((maxX - minX) * cam.k, 0, width);
      const drawnH = clamp((maxY - minY) * cam.k, 0, height);
      const nameScale = clamp(Math.sqrt(drawnW * drawnH) / 700, NAME_MIN_SCALE, 1);
      const nameBudget = S.zoomExtra.length > 0 ? Infinity : Math.max(6, Math.round((drawnW * drawnH) / NAME_AREA_PX));
      let namesShown = 0;
      for (const tag of S.hubLabels) {
        tag.w = tag.w0 * nameScale;
        tag.h = tag.h0 * nameScale;
        if (namesShown >= nameBudget) {
          tag.el.style.opacity = "0";
          continue;
        }
        const at = viewPos(tag.node);
        const x = midX + at.x * cam.k;
        const y = midY + at.y * cam.k;
        const gap = ((tag.node as Placed).gr ?? 0) * cam.k + 4;
        const d = Math.hypot(at.x, at.y) || 1;
        const mid = view === "ring"
          ? outward(x, y, at.x / d, at.y / d, gap, tag.w, tag.h)
          : freeSide(tag, x, y, gap, placed, dots, named);
        // While a note is hovered its own tags name it and its neighbours. Round
        // the side of the globe a tag would float over nothing.
        // Names wait for the entrance, so none floats over a note still on its way.
        const show = hlSet == null && !(found && !found.has(tag.node)) && !(onGlobe && at.z < 0.35) && !unfurling();
        if (mid && setTag(tag.el, mid.x, mid.y, tag.w, tag.h, show, nameScale)) namesShown++;
        else if (!mid) tag.el.style.opacity = "0";
      }
      const theme = themeForEdges(S.visEdges.length);
      const L = theme.line!;
      const quiet = (hlSet || found ? EDGE_DIM : 1) * (view === "orbit" ? ORBIT_LINK_FADE : 1);
      webgl.setTheme({ ...theme, line: [L[0], L[1], L[2], L[3] * quiet] });
      webgl.setRingAlpha(view === "orbit" ? ORBIT_RING_ALPHA * (hlSet || found ? 0.5 : 1) : 0);
      webgl.setLineWidth(settingsRef.current.edgeThickness * 0.4);
      webgl.draw(
        cam.k * dpr,
        (width / 2 + cam.x) * dpr,
        (height / 2 + cam.y) * dpr,
        // Floor on a node's on-screen radius. The shader applies it in
        // quadrature, not as a hard clamp, so this lifts the leaves to a
        // legible dot without flattening the hubs down onto them.
        MIN_NODE_PX * dpr,
        // No breathing: a resting graph draws no frames, so a moving phase would
        // jump each time something else asked for one.
        0,
        // Halos are additive, so they SUM: a glow that looks right on 200 nodes
        // turns a 50k-node cluster into one white blob. Dial it back as the
        // field fills up. Tuned against rendered frames at 800 / 3.4k nodes —
        // the ceiling is where a sparse graph reads as luminous without the
        // halos merging, the floor is where a huge one still shows some light.
        //
        // The entrance rides on top: the whole field brightens on each beat and
        // the swell fades out with the extra motion, so the light and the
        // movement are one heartbeat rather than two effects.
        (view === "orbit" ? GLOW_ORBIT : GLOW) * Math.min(1, 40 / Math.sqrt(Math.max(1, S.visNodes.length))),
        dpr,
      );
      // Twice a second at most: reading the GL error waits for the GPU to finish.
      if (showDiag && performance.now() - S.diagAt > 500 && (S.diagAt = performance.now())) diagRef.current =
        `webgl ✓ · nodes ${webglNodes.length} · shine ${shineNodes.length} · buf ${webglCanvas.width}×${webglCanvas.height} · ` +
        `k ${cam.k.toFixed(3)} · cam ${Math.round(cam.x)},${Math.round(cam.y)} · ` +
        `bounds ${Math.round(minX)},${Math.round(minY)}..${Math.round(maxX)},${Math.round(maxY)} · ` +
        `gl ${webgl.glError()}`;
    }

    // Single frame clock. The loop stays alive the whole time the graph is
    // mounted so the lighting keeps breathing and the scene feels alive at rest.
    // Ease each note from near the middle to its finished spot; true while running.
    function stepAssemble(): boolean {
      S.layoutRev++;
      const a = S.assemble!;
      const t = clamp((performance.now() - a.t0) / ASSEMBLE_MS, 0, 1);
      const e = 1 - Math.pow(1 - t, 4); // fast out, soft landing
      for (let i = 0; i < a.nodes.length; i++) {
        const n = a.nodes[i];
        const k = ASSEMBLE_FROM + (1 - ASSEMBLE_FROM) * e;
        n.x = a.to[i * 2] * k;
        n.y = a.to[i * 2 + 1] * k;
        n.vx = n.vy = 0;
      }
      if (t >= 1) S.assemble = null;
      return t < 1;
    }

    // Glide the notes toward the worker's latest positions: an exponential
    // ease (time constant ~0.11 s, about one worker batch), so motion reads as
    // continuous even when positions arrive a few times a second. A dragged
    // note follows the pointer directly and is left alone.
    const EASE_TAU_MS = 110;
    function easeToTarget(): boolean {
      const t = S.workerTarget;
      const vn = S.visNodes;
      if (!t || t.length !== vn.length * 2) {
        S.workerTarget = null;
        S.easeLast = 0;
        return false;
      }
      if (isTemplate(S.view)) {
        // Fixed spots: nothing on screen follows these positions, so take them
        // as they are without redrawing the links every frame.
        for (let i = 0; i < vn.length; i++) {
          vn[i].x = t[i * 2];
          vn[i].y = t[i * 2 + 1];
        }
        S.workerTarget = null;
        S.easeLast = 0;
        return false;
      }
      const now = performance.now();
      const dt = S.easeLast ? Math.min(100, now - S.easeLast) : 16;
      S.easeLast = now;
      const k = 1 - Math.exp(-dt / EASE_TAU_MS);
      const dragged = S.drag?.type === "node" ? S.drag.node : null;
      let maxD = 0;
      for (let i = 0; i < vn.length; i++) {
        const n = vn[i];
        if (n === dragged) continue;
        const dx = t[i * 2] - n.x;
        const dy = t[i * 2 + 1] - n.y;
        n.x += dx * k;
        n.y += dy * k;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        if (d > maxD) maxD = d;
      }
      S.layoutRev++;
      if (maxD < 0.05 && !S.workerActive) {
        for (let i = 0; i < vn.length; i++) {
          if (vn[i] === dragged) continue;
          vn[i].x = t[i * 2];
          vn[i].y = t[i * 2 + 1];
        }
        S.workerTarget = null;
        S.easeLast = 0;
        return false;
      }
      return true;
    }

    function loop() {
      S.rafId = null;
      if (disposed) return;
      const introActive =
        S.introStart > 0 && performance.now() - S.introStart < INTRO_MS;
      // When the Web Worker owns the layout (big global graph) we NEVER tick the
      // main-thread sim — that's the whole point, it would freeze the UI. The
      // worker streams positions in and flips S.workerActive; we just repaint.
      let active: boolean;
      if (S.useWorker) {
        const assembling = S.assemble != null && stepAssemble();
        const easing = S.workerTarget != null && easeToTarget();
        active = assembling || S.workerActive || easing || introActive;
      } else {
        // The inline sim is never idle. The flow force means there is always
        // new motion to integrate, so we tick (and therefore repaint) every
        // frame the view is open — that is what makes the graph live from the
        // moment it appears instead of a still image you have to poke first.
        // Only the worker path (8k+ nodes) still settles and stops: perpetually
        // re-uploading an instance buffer that large every frame is exactly the
        // cost the worker exists to avoid.
        // Redesign: let a settled graph rest. Once the layout has cooled to the
        // idle floor with nothing dragged and the intro over, stop ticking and
        // repainting; a drag, reheat or hover wakes it (see the idle check below).
        // Orbit, Radial and Ring draw from their own layout, so the physics has
        // nothing to show there: it waits, and picks up where it was on Flat or
        // Globe. (Ticking it anyway cost most of each frame in a big vault.)
        const fixed = isTemplate(viewWanted());
        if (!fixed && S.bloom && bloomStep(sim, S.bloom)) S.bloom = null;
        const assembling = S.assemble != null && stepAssemble();
        const forming = (!fixed && S.bloom != null) || assembling;
        const settled = fixed
          ? !assembling && !S.drag && !introActive && S.templateSprings.size === 0
          : !forming && !S.drag && !introActive && sim.alpha() <= REST_ALPHA;
        S.restFrames = settled ? (S.restFrames ?? 0) + 1 : 0;
        active = S.restFrames < 45;
        // Resting also ends the camera's auto-fit, or a later wake would re-fit
        // and nudge the whole view. The globe's frame keeps easing after that, so
        // its fit runs until the person moves the camera.
        if (!active && !S.globe.on) webglNeedsFitRef.current = false;
        if (active && !assembling && !fixed) {
          sim.tick();
          S.layoutRev++;
        }
        // Once the layout stops visibly moving into place, stop chasing it with
        // the camera — otherwise the drift breathes the bounding box and the
        // auto-fit turns that into a wobble of the whole view.
        if (!forming && !S.globe.on && webglNeedsFitRef.current && sim.alpha() <= FIT_LOCK_ALPHA) {
          webglNeedsFitRef.current = false;
        }
      }
      // The globe keeps turning after the layout rests. That costs drawing only:
      // the physics stays asleep, so an idle spin never re-runs the layout.
      const spinning = globeMoving() || globeEasing() || morphing() || unfurling() || orbitTurning() || refitOwed();
      // The idle spin alone is slow enough to draw at 30 fps; anything else
      // (settling, a turn, a morph, a hover) draws every frame.
      const idleSpinOnly =
        spinning && !active && !S.needsDraw && !morphing() && S.globe.target == null;
      const nowMs = performance.now();
      const skipFrame = idleSpinOnly && nowMs - S.lastSpinDraw < 30;
      if (!skipFrame && spinning) S.lastSpinDraw = nowMs;
      if (skipFrame) {
        // Nothing to draw this frame.
      } else if (settingsRef.current.scope === "global" && webgl) {
        // Only rebuild + re-upload + redraw while the layout is moving (or on an
        // explicit request). Once settled the last frame stands, so idle cost is
        // ~zero — this is what keeps the app responsive instead of re-uploading
        // every node every frame forever.
        if (active || spinning || S.needsDraw) drawWebGL();
      } else if (active || S.needsDraw) {
        draw();
      }
      S.needsDraw = false;
      // Hover tags sit at screen positions worked out when the hover began. While
      // the notes under them move (a note dragged, the layout settling after it,
      // the globe turning), place them again, ten times a second at most.
      if (S.hoveredId != null && (active || spinning) && nowMs - S.tipsAt > 100) {
        S.tipsAt = nowMs;
        const hovered = S.visNodes.find((n) => n.id === S.hoveredId);
        setHoverTips(hovered ? hoverTipsFor(hovered) : []);
      }
      if (!spinning) S.globe.lastT = 0;
      if (active || spinning) {
        S.rafId = requestAnimationFrame(loop);
      } else {
        // Resting: no frames at all. A cheap check four times a second notices
        // a reheat (data refresh, rearrange) that didn't come with a draw request.
        window.clearTimeout(S.idleTimer);
        S.idleTimer = window.setTimeout(() => {
          const waking = isTemplate(viewWanted()) ? S.templateSprings.size > 0 : sim.alpha() > REST_ALPHA;
          if (disposed) return;
          if (S.rafId == null && (waking || S.drag || globeMoving() || globeEasing() || morphing() || orbitTurning() || refitOwed())) {
            S.restFrames = 0;
            S.rafId = requestAnimationFrame(loop);
          } else if (S.rafId == null) {
            loop();
          }
        }, 250);
      }
    }

    function requestDraw() {
      if (disposed) return;
      S.needsDraw = true;
      if (S.rafId == null) S.rafId = requestAnimationFrame(loop);
    }
    requestDrawRef.current = requestDraw;

    // ---- Interaction ----
    function clientToLocal(e: PointerEvent) {
      const rect = canvas!.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    function handleWheel(e: WheelEvent) {
      e.preventDefault();
      webglNeedsFitRef.current = false; // user is driving the camera now
      S.userCamera = true;
      S.fitUntil = 0;
      clearHoverTips();
      if (S.globe.on) {
        S.globe.zoom = clamp(S.globe.zoom * Math.exp(-e.deltaY * 0.0015), GLOBE_ZOOM_MIN, GLOBE_ZOOM_MAX);
        S.cameraFitted = false; // lands on the new zoom at once, like the flat view
        requestDraw();
        return;
      }
      const rect = canvas!.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const before = screenToWorld(sx, sy);
      const zoomFactor = Math.exp(-e.deltaY * 0.0015);
      const newK = clamp(S.camera.k * zoomFactor, MIN_SCALE, MAX_SCALE);
      S.camera.k = newK;
      S.camera.x = sx - width / 2 - before.x * newK;
      S.camera.y = sy - height / 2 - before.y * newK;
      requestDraw();
    }

    function handlePointerDown(e: PointerEvent) {
      webglNeedsFitRef.current = false; // user is driving the camera now
      const { x: sx, y: sy } = clientToLocal(e);
      const hit = nodeAt(sx, sy);
      canvas!.setPointerCapture(e.pointerId);
      canvas!.classList.add("is-dragging");
      if (S.view !== "flat" && hit && (!S.globe.on || viewPos(hit).z >= GLOBE_FACE_TO_OPEN)) {
        // Orbit / Radial / Ring / the front of the globe: a press on a note moves that
        // note (it springs back on release); empty space pans or spins.
        S.globe.target = null;
        S.globe.lastTouch = performance.now();
        S.templateSprings.delete(hit);
        const off = S.templateOffsets.get(hit);
        S.drag = {
          type: "spot",
          node: hit,
          startX: e.clientX,
          startY: e.clientY,
          fromDx: off?.dx ?? 0,
          fromDy: off?.dy ?? 0,
          moved: false,
        };
        // The note in hand stays lit with its links, as on hover (a touch press
        // never hovered it first).
        holdHover(hit);
        return;
      }
      if (S.view !== "flat") {
        // A press on the globe spins it, and on Orbit / Radial / Ring empty space pans:
        // those shapes are fixed, so nothing is pinned or pulled.
        S.globe.target = null;
        S.globe.lastTouch = performance.now();
        S.drag = { type: "pan", lastX: e.clientX, lastY: e.clientY, moved: false, pick: hit };
        return;
      }
      if (hit) {
        // Pin the grabbed node and keep the sim warm so neighbors react live.
        hit.fx = hit.x;
        hit.fy = hit.y;
        if (S.useWorker) {
          const i = S.indexById.get(hit.id);
          if (i !== undefined) workerRef.current?.fix(i, hit.x, hit.y);
        } else {
          sim.alphaTarget(DRAG_ALPHA);
        }
        S.drag = {
          type: "node",
          node: hit,
          startX: e.clientX,
          startY: e.clientY,
          moved: false,
        };
        requestDraw();
      } else {
        S.drag = { type: "pan", lastX: e.clientX, lastY: e.clientY, moved: false };
      }
    }

    function handlePointerMove(e: PointerEvent) {
      const { x: sx, y: sy } = clientToLocal(e);
      const drag = S.drag;
      if (drag) {
        if (drag.type === "pan") {
          const dx = e.clientX - drag.lastX;
          const dy = e.clientY - drag.lastY;
          if (dx !== 0 || dy !== 0) {
            drag.moved =
              drag.moved || Math.hypot(dx, dy) > CLICK_DRAG_THRESHOLD;
            if (S.globe.on) {
              S.globe.rot.yaw += dx * GLOBE_DRAG_TURN;
              S.globe.rot.pitch = clampPitch(S.globe.rot.pitch - dy * GLOBE_DRAG_TURN);
              S.globe.lastTouch = performance.now();
            } else {
              S.camera.x += dx;
              S.camera.y += dy;
              S.userCamera = true;
              S.fitUntil = 0;
            }
            clearHoverTips();
            drag.lastX = e.clientX;
            drag.lastY = e.clientY;
            requestDraw();
          }
        } else if (drag.type === "spot") {
          const dx = e.clientX - drag.startX;
          const dy = e.clientY - drag.startY;
          if (!drag.moved && Math.hypot(dx, dy) > CLICK_DRAG_THRESHOLD) drag.moved = true;
          if (drag.moved) {
            S.templateOffsets.set(drag.node, {
              dx: drag.fromDx + dx / S.camera.k,
              dy: drag.fromDy + dy / S.camera.k,
            });
            // Its tags follow it: the frame loop places them again while it moves.
            holdHover(drag.node);
            requestDraw();
          }
        } else {
          const { x: wx, y: wy } = screenToWorld(sx, sy);
          drag.node.fx = wx;
          drag.node.fy = wy;
          if (S.useWorker) {
            // Move it locally for zero-latency feedback, and pin it in the worker
            // so the off-thread sim keeps the neighbors reacting around it.
            drag.node.x = wx;
            drag.node.y = wy;
            const i = S.indexById.get(drag.node.id);
            if (i !== undefined) workerRef.current?.fix(i, wx, wy);
          }
          if (!drag.moved) {
            const dist = Math.hypot(
              e.clientX - drag.startX,
              e.clientY - drag.startY,
            );
            if (dist > CLICK_DRAG_THRESHOLD) drag.moved = true;
          }
          // Loop is already running (alphaTarget 0.3); nudge in case it stalled.
          requestDraw();
        }
        return;
      }
      const hit = nodeAt(sx, sy);
      const hitId = hit?.id ?? null;
      if (hitId !== S.hoveredId) {
        S.hoveredId = hitId;
        canvas!.classList.toggle("is-hovering-node", hitId != null);
        // Name tooltip near the cursor (canvas-local coords). Only updated on
        // change of hovered node, so mousemove itself stays cheap.
        setHoverTips(hit ? hoverTipsFor(hit) : []);
        requestDraw();
      }
    }

    /** The pointer went onto the panel or out of the window: nothing is hovered. */
    function handlePointerLeave() {
      if (S.drag) return;
      clearHoverTips();
      requestDraw();
    }

    function endDrag(e: PointerEvent) {
      const drag = S.drag;
      canvas!.classList.remove("is-dragging");
      S.drag = null;
      if (drag?.type === "pan" && S.view !== "flat") {
        S.globe.lastTouch = performance.now();
        const pick = drag.pick;
        if (!drag.moved && pick) {
          // On the globe a note round the edge turns to face you first; one in
          // front (or any note on the other shapes) opens.
          if (S.globe.on && viewPos(pick).z < GLOBE_FACE_TO_OPEN) turnToFace(pick);
          else useStore.getState().openNoteByPath(pick.path).then(onClose);
        }
        requestDraw();
      }
      if (drag?.type === "spot") {
        // The hover held while it was in hand ends with the drag (a touch has
        // no pointer left to move it on).
        if (e.pointerType !== "mouse") clearHoverTips();
        if (!drag.moved) {
          useStore.getState().openNoteByPath(drag.node.path).then(onClose);
        } else {
          // Let go: the note springs back to its place in the shape.
          const off = S.templateOffsets.get(drag.node);
          if (off) {
            S.templateSprings.set(drag.node, { dx: off.dx, dy: off.dy, t0: performance.now() });
            const tick = () => {
              if (disposed || !S.templateSprings.size) return;
              requestDraw();
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }
        }
        requestDraw();
      }
      if (drag?.type === "node") {
        // Release the pin either way — a dropped node is handed back to the
        // forces so gravity pulls it toward the center and the whole graph
        // re-stabilizes. Nothing stays where you put it.
        drag.node.fx = null;
        drag.node.fy = null;
        const wi = S.useWorker ? S.indexById.get(drag.node.id) : undefined;
        if (S.useWorker) {
          if (wi !== undefined) workerRef.current?.release(wi);
        } else {
          // Stop feeding drag energy and let it cool — but only back down to the
          // idle floor, never to zero: a graph that cools to zero is a graph
          // that stops moving.
          sim.alphaTarget(IDLE_ALPHA);
        }
        if (!drag.moved) {
          // A click, not a drag: open the note.
          const path = drag.node.path;
          useStore.getState().openNoteByPath(path).then(onClose);
        } else {
          // A real drag: NO reheat. Dropping a node used to kick the layout back
          // up to alpha 0.25, and that reheat was the visible "boing" — the
          // whole neighbourhood re-solving at a step size big enough to
          // overshoot. Cooling straight to the idle floor instead lets the
          // displaced node be carried home by the ambient flow over several
          // seconds, which is the same journey without the buzz.
          requestDrawRef.current();
        }
      }
      try {
        canvas!.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
    }

    canvas.addEventListener("wheel", handleWheel, { passive: false });
    canvas.addEventListener("pointerdown", handlePointerDown);
    canvas.addEventListener("pointermove", handlePointerMove);
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("pointerleave", handlePointerLeave);

    requestDraw();

    return () => {
      disposed = true;
      ro.disconnect();
      themeObserver.disconnect();
      window.clearTimeout(S.idleTimer);
      window.clearTimeout(S.zoomTimer);
      if (S.rafId != null) {
        cancelAnimationFrame(S.rafId);
      }
      // CRUCIAL: reset so a stale id doesn't wedge requestDraw's `== null`
      // guard on a StrictMode remount.
      S.rafId = null;
      sim.stop();
      webgl?.dispose();
      requestDrawRef.current = () => {};
      recolorRef.current = () => {};
      canvas.removeEventListener("wheel", handleWheel);
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", endDrag);
      canvas.removeEventListener("pointercancel", endDrag);
      canvas.removeEventListener("pointerleave", handlePointerLeave);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Escape closes the graph view.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleRefresh = () => {
    setRefreshSpin(true);
    refresh();
    setTimeout(() => setRefreshSpin(false), 700);
  };

  // Only once the self-heal retries are spent: an empty first answer usually
  // means the index isn't ready yet, and flashing the card then is wrong.
  const showEmpty =
    !loading &&
    !error &&
    graph != null &&
    graph.nodes.length === 0 &&
    emptyRetriesRef.current >= 3;

  return (
    <div className="graph-view" data-theme="dark" ref={wrapRef}>
      {/* No title bar: the canvas runs to the top edge. A strip along it keeps
          the window draggable where the OS chrome would be (macOS traffic-light
          row, Windows caption row; zero height on Linux, whose native title bar
          sits above the webview). The three controls float top-right, clear of
          both, on their own translucent pill so they read on the dark canvas. */}
      <div className="graph-drag-strip" data-tauri-drag-region />
      <div className="graph-floating-controls" role="toolbar" aria-label="Graph controls">
        <button
          className={`graph-icon-btn${showControls ? " is-active" : ""}`}
          title="Graph settings"
          aria-label="Graph settings"
          aria-pressed={showControls}
          onClick={() => setShowControls((v) => !v)}
        >
          ⚙
        </button>
        <button
          className={`graph-icon-btn${refreshSpin ? " is-spinning" : ""}`}
          title="Refresh graph"
          aria-label="Refresh graph"
          onClick={handleRefresh}
        >
          ↻
        </button>
        <button
          className="graph-icon-btn"
          title="Close graph"
          aria-label="Close graph"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      {/* The "heartbeat": the settled layout eases up in opacity and by a
          hairline of scale, once, on open. Done on the wrapper rather than in
          either canvas so the 2D and WebGL paths get exactly the same entrance,
          and so it costs one compositor animation instead of per-frame work. */}
      <div
        className={`graph-canvas-wrap graph-intro${settling ? " is-settling" : ""}`}
      >
        <canvas className="graph-canvas" ref={canvasRef} />
        <canvas
          className="graph-canvas"
          ref={webglCanvasRef}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            // Events pass through to the 2D canvas below, which owns the shared
            // pan/zoom + hit-test handlers.
            pointerEvents: "none",
            display:
              WEBGL_ENABLED && settings.scope === "global" && !webglError
                ? "block"
                : "none",
          }}
        />
        {settings.scope === "global" && webglError && (
          <div
            style={{
              position: "absolute",
              top: 8,
              left: 8,
              maxWidth: "60%",
              padding: "6px 10px",
              borderRadius: 6,
              background: "rgba(180,40,40,0.85)",
              color: "#fff",
              font: "11px/1.4 ui-monospace, monospace",
              pointerEvents: "none",
              zIndex: 5,
            }}
          >
            WebGL unavailable. Showing capped 2D fallback. {webglError}
          </div>
        )}
        {showDiag && WEBGL_ENABLED && settings.scope === "global" && diag && (
          <div
            className="graph-diag"
            style={{
              position: "absolute",
              bottom: 8,
              left: 8,
              padding: "4px 8px",
              borderRadius: 6,
              background: "rgba(0,0,0,0.6)",
              color: "#9fef9f",
              font: "10px/1.4 ui-monospace, monospace",
              pointerEvents: "none",
              zIndex: 5,
            }}
          >
            {diag}
          </div>
        )}
        <div
          ref={hubLayerRef}
          className="graph-hub-layer"
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            overflow: "hidden",
            zIndex: 5,
            display: settings.scope === "global" ? "block" : "none",
          }}
        />
        {settings.scope === "global" &&
          hoverTips.map((t) => (
            <div
              key={t.id}
              style={{
                position: "absolute",
                left: t.x,
                top: t.y,
                transform: "translate(-50%, -50%)",
                maxWidth: 220,
                padding: t.main ? "3px 8px" : "2px 6px",
                borderRadius: 6,
                background: t.main ? "rgba(18,18,26,0.94)" : "rgba(18,18,26,0.72)",
                color: "#fff",
                font: `${t.main ? 12 : 11}px/1.3 var(--font-body, ui-sans-serif)`,
                border: "1px solid rgba(255,255,255,0.14)",
                pointerEvents: "none",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                zIndex: t.main ? 7 : 6,
              }}
            >
              {t.title}
            </div>
          ))}

        {showControls && (
          <GraphControls
            settings={settings}
            onChange={applyPatch}
            onReset={onReset}
            legend={legend}
            drawsFlat={webglError != null}
          />
        )}

        {loading && (
          <div className="graph-state">
            <div className="graph-state-card graph-loading">
              <Spinner size="sm" tone="accent" />
              Loading graph…
            </div>
          </div>
        )}
        {settling && !loading && (
          <div className="graph-state">
            {/* Big-vault path only. The worker is arranging the layout
                off-thread; saying so beats revealing thousands of nodes in
                motion, which is the thing this change exists to remove. */}
            <div className="graph-state-card graph-settling">
              <Spinner size="sm" tone="accent" />
              Arranging {counts.nodes.toLocaleString()} notes…
            </div>
          </div>
        )}
        {error && !loading && (
          <div className="graph-state">
            <div className="graph-state-card">
              <strong>Couldn't load the graph</strong>
              {error}
            </div>
          </div>
        )}
        {showEmpty && (
          <div className="graph-state">
            <div className="graph-state-card graph-empty">
              <div className="graph-empty-glyph" aria-hidden="true">
                <svg width="72" height="72" viewBox="0 0 72 72" fill="none">
                  <line x1="36" y1="36" x2="16" y2="18" className="ge-link" />
                  <line x1="36" y1="36" x2="58" y2="22" className="ge-link" />
                  <line x1="36" y1="36" x2="54" y2="56" className="ge-link" />
                  <circle cx="16" cy="18" r="4" className="ge-node ge-node-dim" />
                  <circle cx="58" cy="22" r="4" className="ge-node" />
                  <circle cx="54" cy="56" r="4" className="ge-node" />
                  <circle cx="36" cy="36" r="7" className="ge-node ge-node-hub" />
                </svg>
              </div>
              <strong>Your graph is empty</strong>
              <span>
                Write a note, then link notes with{" "}
                <code>[[wikilinks]]</code> to grow a living map of your ideas.
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
