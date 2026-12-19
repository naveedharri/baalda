// Shared contract for the Graph View's tunable settings. Every graph module
// imports the types + defaults from here so the simulation, renderer, color
// assignment, and controls panel all agree on one shape.
//
// Settings persist to localStorage under SETTINGS_STORAGE_KEY so a user's tuned
// physics/visual preferences survive app restarts.

/**
 * How the whole graph is shaped: folders on orbits around the best-linked notes,
 * wrapped on a sphere, laid flat, folders as slices of a disc, or every note on
 * one ring.
 */
export type GraphShape = "orbit" | "globe" | "flat" | "radial" | "ring";

/** How node fill colors are derived. */
export type ColorMode = "folder" | "degree" | "uniform";

/**
 * What the graph draws. **Pinned to `global`** — the graph is the whole vault.
 *
 * The `local` mode (the open note's neighborhood, N hops out) is gone from the
 * UI: two scopes meant the view could show two different things under the same
 * name, and the one people actually wanted was always the whole vault. The union
 * type survives so the renderer's non-WebGL fallback branch (which is written
 * against `scope`) keeps type-checking; nothing sets it to `"local"` any more.
 */
export type GraphScope = "local" | "global";

export interface GraphSettings {
  // ---- Scope ----
  /** Draw the open note's local neighborhood, or the whole vault. */
  scope: GraphScope;
  /** Vestigial: local scope has no UI. Retained so persisted blobs still parse. */
  localDepth: number;

  // ---- Forces (physics) ----
  /** Many-body repulsion. More negative = stronger push-apart. */
  charge: number;
  /** Rest length of link springs, in world units. */
  linkDistance: number;
  /** Link spring stiffness, 0..1. */
  linkStrength: number;
  /** Pull toward the center of gravity, 0..0.5. Higher = tighter circle. */
  gravity: number;

  // ---- Visual ----
  /** Multiplier on every node's base radius. */
  nodeSize: number;
  /** Multiplier on edge line width. */
  edgeThickness: number;
  /** Multiplier on the zoom level at which labels fade in (higher = labels sooner). */
  labelScale: number;
  /** Node fill color strategy. */
  colorMode: ColorMode;
  /** Orbit is the default; a globe of a small vault draws flat. */
  shape: GraphShape;

  // ---- Filter ----
  /** Case-insensitive title substring; non-matches are dimmed (empty = no filter). */
  search: string;
  /** Hide nodes whose degree (linkCount) is below this. */
  minDegree: number;
  /** Hide nodes with zero links. */
  hideOrphans: boolean;
}

// The forces sit mid-range, so every slider has an effect both ways.
export const DEFAULT_SETTINGS: GraphSettings = {
  scope: "global",
  localDepth: 1, // vestigial; `scope` is pinned to global
  charge: -60,
  linkDistance: 60,
  linkStrength: 0.4,
  gravity: 0.2,
  nodeSize: 0.4,
  edgeThickness: 2.7,
  labelScale: 0.4,
  colorMode: "folder",
  shape: "orbit",
  search: "",
  minDegree: 0,
  hideOrphans: true,
};

/** Inclusive slider ranges + step for the numeric controls, keyed by setting. */
export const SETTING_RANGES = {
  charge: { min: -300, max: 0, step: 5 },
  linkDistance: { min: 10, max: 250, step: 5 },
  linkStrength: { min: 0, max: 1, step: 0.02 },
  gravity: { min: 0, max: 1, step: 0.01 },
  nodeSize: { min: 0.1, max: 1.2, step: 0.05 },
  edgeThickness: { min: 0.1, max: 4, step: 0.05 },
  labelScale: { min: 0, max: 2, step: 0.05 },
  minDegree: { min: 0, max: 20, step: 1 },
} as const;

// v10: Orbit is the default shape again. A v9 blob's Globe may be one nobody
// picked (it was v9's default), so only Globe takes Orbit once; any other v9
// shape was picked and stays, like everything else in the blob; a v8 blob (Orbit
// was already the default then) keeps its shape too, since that one was picked
// or was Orbit anyway.
// v9: Globe became the default shape. A saved blob holds a shape even when its
// owner never picked one (every change saves the whole blob), so a v8 blob takes
// the new default once and keeps everything else; from then on the shape they
// pick is the one the graph opens on.
// v8: Orbit became the default shape and the forces were rescaled. A v6/v7 blob
// keeps how the graph looks (sizes, labels, colours, filters) but takes the new
// shape once, and the new forces, since its numbers mean something else now.
/** The shapes the picker offers. "flat" stays only as the view a globe of a
 *  small vault, or a graph without WebGL, falls back to. */
export const PICKABLE_SHAPES: readonly GraphShape[] = ["orbit", "globe", "radial", "ring"];

export const SETTINGS_STORAGE_KEY = "context.graph.settings.v10";
/** Older keys, newest first, and what each must not carry over. */
const PREVIOUS_STORAGE_KEYS: {
  key: string;
  drop: readonly (keyof GraphSettings)[];
  /** The shape that version gave everyone: only a saved shape equal to it is dropped. */
  givenShape?: GraphShape;
}[] = [
  { key: "context.graph.settings.v9", drop: [], givenShape: "globe" },
  { key: "context.graph.settings.v8", drop: [] },
  { key: "context.graph.settings.v7", drop: ["charge", "linkDistance", "linkStrength", "gravity", "shape"] },
  { key: "context.graph.settings.v6", drop: ["charge", "linkDistance", "linkStrength", "gravity", "shape"] },
];

/** Load persisted settings, merged over defaults (tolerant of missing/old keys). */
export function loadSettings(): GraphSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    const old = raw
      ? null
      : PREVIOUS_STORAGE_KEYS.map((o) => ({ ...o, blob: localStorage.getItem(o.key) })).find((o) => o.blob);
    const saved = JSON.parse(raw ?? old?.blob ?? "{}") as Partial<GraphSettings>;
    for (const key of old?.drop ?? []) delete saved[key];
    if (old?.givenShape && saved.shape === old.givenShape) delete saved.shape;
    // `scope` is forced regardless of what was stored: local mode no longer has
    // a control, so a saved `"local"` would strand someone in a scope they can't
    // see the toggle for and can't get out of. A title filter is for now, not
    // for next time: reopening to a half-dimmed graph looks broken.
    const merged: GraphSettings = { ...DEFAULT_SETTINGS, ...saved, scope: "global", search: "" };
    // Flat is no longer offered: someone who had picked it gets the default.
    if (!PICKABLE_SHAPES.includes(merged.shape)) merged.shape = DEFAULT_SETTINGS.shape;
    for (const key of Object.keys(SETTING_RANGES) as (keyof typeof SETTING_RANGES)[]) {
      const { min, max } = SETTING_RANGES[key];
      const value = merged[key];
      merged[key] = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : DEFAULT_SETTINGS[key];
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Persist settings (best-effort; ignores quota/serialization errors). */
export function saveSettings(settings: GraphSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
}
