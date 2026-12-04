// Shared contract for the Graph View's tunable settings. Every graph module
// imports the types + defaults from here so the simulation, renderer, color
// assignment, and controls panel all agree on one shape.
//
// Settings persist to localStorage under SETTINGS_STORAGE_KEY so a user's tuned
// physics/visual preferences survive app restarts.

/**
 * How the whole graph is shaped: wrapped on a sphere, laid flat, folders as
 * slices of a disc, or every note on one ring.
 */
export type GraphShape = "globe" | "flat" | "radial" | "ring";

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
  /** Ring is the default (2026-12-01); a globe of a small vault draws flat. */
  shape: GraphShape;

  // ---- Filter ----
  /** Case-insensitive title substring; non-matches are dimmed (empty = no filter). */
  search: string;
  /** Hide nodes whose degree (linkCount) is below this. */
  minDegree: number;
  /** Hide nodes with zero links. */
  hideOrphans: boolean;
}

// The values the redesign's starburst layout is designed to look right at
// (tuned by eye on a 5k-note vault, 2026-10-30). Repulsion is at its strongest,
// but simulation.ts scales its ceiling with vault size, so small vaults stay
// calm; gravity 0 leaves centring to the small built-in floor.
export const DEFAULT_SETTINGS: GraphSettings = {
  scope: "global",
  localDepth: 1, // vestigial; `scope` is pinned to global
  charge: -1500,
  linkDistance: 400,
  linkStrength: 0.44,
  gravity: 0,
  nodeSize: 0.4,
  edgeThickness: 2.7,
  labelScale: 0.4,
  colorMode: "folder",
  shape: "ring",
  search: "",
  minDegree: 0,
  hideOrphans: true,
};

/** Inclusive slider ranges + step for the numeric controls, keyed by setting. */
export const SETTING_RANGES = {
  charge: { min: -1500, max: -1, step: 0.2 },
  linkDistance: { min: 1, max: 400, step: 0.5 },
  linkStrength: { min: 0, max: 1, step: 0.02 },
  gravity: { min: 0, max: 1, step: 0.01 },
  nodeSize: { min: 0.05, max: 4, step: 0.05 },
  edgeThickness: { min: 0.1, max: 4, step: 0.05 },
  labelScale: { min: 0, max: 2, step: 0.05 },
  minDegree: { min: 0, max: 20, step: 1 },
} as const;

// Bumped to v6 (was v5) so the new physics/appearance defaults take effect over any saved
// values — a persisted v4 blob would otherwise pin every existing install to the
// old look, which is precisely what re-tuning the defaults is meant to fix.
// v7 (2026-12-01) makes Ring the default shape: a saved v6 blob keeps every
// tuned value but moves to Ring once, since saving wrote the old default
// `globe` even for people who never picked a shape.
export const SETTINGS_STORAGE_KEY = "context.graph.settings.v7";
const PREVIOUS_STORAGE_KEY = "context.graph.settings.v6";

/** Load persisted settings, merged over defaults (tolerant of missing/old keys). */
export function loadSettings(): GraphSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    const previous = raw ? null : localStorage.getItem(PREVIOUS_STORAGE_KEY);
    if (!raw && !previous) return { ...DEFAULT_SETTINGS };
    const parsed = raw
      ? (JSON.parse(raw) as Partial<GraphSettings>)
      : { ...(JSON.parse(previous!) as Partial<GraphSettings>), shape: DEFAULT_SETTINGS.shape };
    // `scope` is forced regardless of what was stored: local mode no longer has
    // a control, so a saved `"local"` would strand someone in a scope they can't
    // see the toggle for and can't get out of.
    return { ...DEFAULT_SETTINGS, ...parsed, scope: "global" };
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
