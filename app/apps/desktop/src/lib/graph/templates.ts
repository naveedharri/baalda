// Fixed graph shapes (redesign): Orbit, Radial and Ring. Unlike the globe these are
// not drawn from the physics layout at all; every note's place follows from its
// folder and how many links it has, so the same vault always draws the same
// picture. The physics keeps running underneath for the Flat and Globe shapes.

export type TemplateShape = "orbit" | "radial" | "ring";

export function isTemplate(shape: string): shape is TemplateShape {
  return shape === "orbit" || shape === "radial" || shape === "ring";
}

export interface TemplateNode {
  id: string;
  path: string;
  linkCount: number;
}

export interface TemplateLayout {
  /** x, y per note, in the order the notes were given. */
  pos: Float32Array;
  /** Drawn radius per note, in world units: sized so that no two notes overlap. */
  size: Float32Array;
  /** Folder index per note, for telling a folder's own links from the rest. */
  group: Int32Array;
  /** One per top-level folder: its name, and where the name goes (Orbit), or the
   *  point on the rim it sits outward of (Radial and Ring). */
  sections: { label: string; count: number; x: number; y: number; ring?: number }[];
  /** Radius of the shape, in world units. */
  r: number;
  /** Distance from the middle to the outer edge of the furthest note. */
  outer: number;
  /** Height over width: Orbit is seen at a tilt, the others face on. */
  squash: number;
  /** Orbit: the radius of each orbit, before the tilt; empty for the others. */
  rings: number[];
  /** Orbit: the radius of the orbit each note travels on, 0 for the core. */
  orbitOf: Float32Array;
}

/** World units of radius per √(notes): keeps density alike across vault sizes. */
const RADIUS_PER_ROOT = 14;
/** Radians left empty between two folders on the ring. */
const RING_GAP = 0.012;
/** Extra radians between two top-level folders, so each one reads as a block. */
const SECTION_GAP = 0.05;
/** How much bigger than an unlinked note the busiest one is drawn. */
const SIZE_SPAN = 2.4;
/** Share of its place a note fills; the rest is the gap to its neighbours. */
const FILL = 0.8;
/** Largest drawn radius, as a share of the shape's: keeps tiny vaults calm. */
const MAX_SIZE = 0.06;
/** Up to this many notes the ring is one note deep; bigger vaults stack rows. */
const NOTES_PER_ROW = 240;
/** Share of the notes, the best linked, that gather in Orbit's core. */
const CORE_SHARE = 0.1;
const CORE_MAX = 400;
/** Orbit's core and first orbit, as shares of the radius. */
const CORE_RADIUS = 0.25;
const FIRST_ORBIT = 0.42;
/** Orbit is tilted: its height over its width. */
const ORBIT_TILT = 0.72;
/** Orbit's notes are small lights with room around them, not a packed row. */
const ORBIT_FILL = 0.38;
/** Room an orbit leaves between two subfolders, in unlinked notes' widths. */
const SUBFOLDER_GAP = 1.5;
/** What the core's name says, since it is not a folder. */
export const CORE_LABEL = "Most linked";
/** Where Radial's slices start, as a share of the radius. */
const RADIAL_INNER = 0.2;
/** Most straight pieces a link's curve is drawn with. Eight showed their
 *  corners on long links; this many read as one smooth curve. */
export const CURVE_SEGMENTS = 24;

/** Pieces per curve for a graph with this many links: very large graphs use
 *  fewer, since the links are short on screen there and every piece is
 *  rewritten each frame while Orbit turns. */
export function curveSegmentsFor(links: number): number {
  if (links > 20000) return 10;
  if (links > 6000) return 16;
  return CURVE_SEGMENTS;
}

/** Top-level folder of a note; the same name the colour legend uses. */
function sectionOf(folder: string): string {
  return folder ? folder.split("/")[0] : "Root";
}

function folderOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : "";
}

/** A steady 0..1 number for a note, so nothing in a layout is random. */
function hash01(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10007) / 10007;
}

export function templateLayout(nodes: readonly TemplateNode[], shape: TemplateShape): TemplateLayout {
  const n = nodes.length;
  const r = Math.max(120, RADIUS_PER_ROOT * Math.sqrt(n));
  const pos = new Float32Array(n * 2);
  const size = new Float32Array(n);
  const group = new Int32Array(n);

  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const maxDeg = nodes.reduce((m, d) => Math.max(m, d.linkCount), 1);
  // Relative size: 1 for an unlinked note, 1 + SIZE_SPAN for the busiest.
  const rel = nodes.map((d) => 1 + SIZE_SPAN * Math.sqrt(d.linkCount / maxDeg));
  if (shape === "orbit") return orbitLayout(nodes, r, rel, cmp);
  if (shape === "radial") return radialLayout(nodes, r, rel, cmp);

  const byPath = new Map<string, number[]>();
  nodes.forEach((d, i) => {
    const folder = folderOf(d.path);
    const list = byPath.get(folder);
    if (list) list.push(i);
    else byPath.set(folder, [i]);
  });
  // By top-level folder first, so all of a folder's subfolders sit together.
  const folders = [...byPath.keys()].sort((a, b) => cmp(sectionOf(a), sectionOf(b)) || cmp(a, b));
  const byFolder = folders.map((f) => byPath.get(f)!);
  byFolder.forEach((list, g) => {
    for (const i of list) group[i] = g;
    list.sort((a, b) => nodes[b].linkCount - nodes[a].linkCount || cmp(nodes[a].id, nodes[b].id));
  });

  const opensSection = folders.map((f, g) => g === 0 || sectionOf(f) !== sectionOf(folders[g - 1]));
  const sectionCount = opensSection.filter(Boolean).length;
  const gaps = folders.length * RING_GAP + sectionCount * SECTION_GAP;
  // A vault of very many small folders would be all gaps: squeeze them instead.
  const squeeze = Math.min(1, (Math.PI * 0.8) / Math.max(1e-6, gaps));
  const usable = Math.PI * 2 - gaps * squeeze;
  const gapBefore = (g: number) => (RING_GAP + (opensSection[g] ? SECTION_GAP : 0)) * squeeze;

  const arcs: { from: number; to: number }[] = [];
  let outer = r;
  const put = (i: number, angle: number, rad: number, drawn: number) => {
    pos[i * 2] = Math.cos(angle) * rad;
    pos[i * 2 + 1] = Math.sin(angle) * rad;
    size[i] = drawn;
    outer = Math.max(outer, rad + drawn);
  };

  // One ring, folder after folder, each note given arc in proportion to its
  // size. Within a folder the busiest sit in the middle and the rest fall
  // away to both sides, so a hub's links fan out evenly. A big vault stacks
  // its notes in rows, or every one of them would be a hairline.
  const rows = Math.max(1, Math.min(8, Math.round(Math.sqrt(n / NOTES_PER_ROW))));
  const columns = byFolder.map((list) => {
    const cols: number[][] = [];
    for (let k = 0; k < list.length; k += rows) cols.push(list.slice(k, k + rows));
    const left = cols.filter((_, k) => k % 2 === 1).reverse();
    return [...left, ...cols.filter((_, k) => k % 2 === 0)];
  });
  // Columns are sorted busiest first, so the first note is the widest.
  const total = columns.reduce((sum, cols) => sum + cols.reduce((s, c) => s + rel[c[0]], 0), 0);
  const unit = Math.min((r * MAX_SIZE) / (1 + SIZE_SPAN), (usable * r) / (2 * Math.max(1, total)));
  // Where the size cap leaves arc over, the notes spread out to fill it.
  const anglePer = usable / Math.max(1, total);
  let a = 0;
  columns.forEach((cols, g) => {
    a += gapBefore(g);
    const from = a;
    for (const col of cols) {
      const own = rel[col[0]] * anglePer;
      let rad = r;
      for (const i of col) {
        const half = rel[i] * unit;
        put(i, a + own / 2, rad + half, half * FILL);
        rad += half * 2;
      }
      a += own;
    }
    arcs.push({ from, to: a });
  });

  const sections: TemplateLayout["sections"] = [];
  folders.forEach((folder, g) => {
    if (opensSection[g]) sections.push({ label: sectionOf(folder), count: 0, x: 0, y: 0 });
    const section = sections[sections.length - 1];
    section.count += byFolder[g].length;
    let first = g;
    while (!opensSection[first]) first--;
    const angle = (arcs[first].from + arcs[g].to) / 2;
    section.x = Math.cos(angle) * outer;
    section.y = Math.sin(angle) * outer;
  });
  return { pos, size, group, sections, r, outer, squash: 1, rings: [], orbitOf: new Float32Array(nodes.length) };
}

/**
 * Radial: every top-level folder is one slice, sized by the room its notes need
 * and filled in rows from the middle out, busiest first. Along a row the notes
 * of one subfolder sit together. (A slice per subfolder left slivers so narrow
 * that a single note only fitted far outside everything else.)
 */
function radialLayout(
  nodes: readonly TemplateNode[],
  r: number,
  rel: number[],
  cmp: (a: string, b: string) => number,
): TemplateLayout {
  const n = nodes.length;
  const pos = new Float32Array(n * 2);
  const size = new Float32Array(n);
  const group = new Int32Array(n);
  const folder = nodes.map((d) => folderOf(d.path));
  const rank = new Map([...new Set(folder)].sort(cmp).map((f, g) => [f, g]));
  const bySection = new Map<string, number[]>();
  folder.forEach((f, i) => {
    group[i] = rank.get(f)!;
    const list = bySection.get(sectionOf(f));
    if (list) list.push(i);
    else bySection.set(sectionOf(f), [i]);
  });
  const slices = [...bySection]
    .sort((a, b) => cmp(a[0], b[0]))
    .map(([label, list]) => {
      list.sort((a, b) => rel[b] - rel[a] || cmp(nodes[a].id, nodes[b].id));
      return { label, list, area: list.reduce((sum, i) => sum + rel[i] ** 2, 0) };
    });
  const total = slices.reduce((sum, s) => sum + s.area, 0) || 1;
  // A folder of one or two notes still gets a slice it can be seen in.
  const least = Math.min(0.03, 0.5 / Math.max(1, slices.length));
  const shares = slices.map((s) => Math.max(least, s.area / total));
  const shareSum = shares.reduce((sum, s) => sum + s, 0) || 1;
  const gap = slices.length > 1 ? Math.min(SECTION_GAP * 1.6, (Math.PI * 0.6) / slices.length) : 0;
  const usable = Math.PI * 2 - gap * slices.length;

  const inner = r * RADIAL_INNER;
  type Row = { notes: number[]; rad: number; half: number; width: number };
  const fill = (list: number[], span: number, unit: number, full = 1): Row[] => {
    const rows: Row[] = [];
    let edge = inner;
    for (let k = 0; k < list.length; ) {
      const half = rel[list[k]] * unit; // the widest of this row: sorted
      // Far enough out that the slice is as wide as this note.
      const rad = Math.max(edge + half, (half * 2) / span);
      const notes: number[] = [];
      let width = 0;
      while (k < list.length && (notes.length === 0 || width + rel[list[k]] * unit * 2 <= span * rad * full)) {
        width += rel[list[k]] * unit * 2;
        notes.push(list[k++]);
      }
      rows.push({ notes, rad, half, width });
      edge = rad + half;
    }
    return rows;
  };
  const spans = shares.map((s) => (s / shareSum) * usable);
  const reach = (rows: Row[]) => (rows.length ? rows[rows.length - 1].rad + rows[rows.length - 1].half : inner);
  // The biggest notes whose slices all end inside the disc.
  let unit = (r * MAX_SIZE) / (1 + SIZE_SPAN);
  let filled = slices.map((s, k) => fill(s.list, spans[k], unit));
  for (let tries = 0; tries < 80 && filled.some((rows) => reach(rows) > r); tries++) {
    unit *= 0.95;
    filled = slices.map((s, k) => fill(s.list, spans[k], unit));
  }

  // Whatever is left over would hang off the rim as a stray note or two: leave
  // every row a little looser instead, until the last one is as full as the rest.
  filled = filled.map((rows, k) => {
    let best = rows;
    for (let full = 0.98; full > 0.4; full -= 0.02) {
      const looser = fill(slices[k].list, spans[k], unit, full);
      if (looser.length > rows.length || reach(looser) > r) break;
      best = looser;
    }
    return best;
  });

  let a = -Math.PI / 2;
  let outer = inner;
  const sections: TemplateLayout["sections"] = [];
  slices.forEach(({ label, list }, k) => {
    a += gap / 2;
    const rows = filled[k];
    // Every slice ends at the rim: one that packed shorter spaces its rows out.
    const stretch = Math.max(1, (r - inner) / Math.max(1e-6, reach(rows) - inner));
    for (const row of rows) {
      const rad = inner + (row.rad - inner) * stretch;
      const spare = Math.max(0, spans[k] - row.width / rad) / row.notes.length;
      let along = a;
      for (const i of row.notes.sort((x, y) => group[x] - group[y])) {
        const own = (rel[i] * unit * 2) / rad + spare;
        pos[i * 2] = Math.cos(along + own / 2) * rad;
        pos[i * 2 + 1] = Math.sin(along + own / 2) * rad;
        size[i] = rel[i] * unit * FILL;
        outer = Math.max(outer, rad + size[i]);
        along += own;
      }
    }
    const mid = a + spans[k] / 2;
    sections.push({ label, count: list.length, x: Math.cos(mid), y: Math.sin(mid) });
    a += spans[k] + gap / 2;
  });
  for (const s of sections) {
    s.x *= outer;
    s.y *= outer;
  }
  return { pos, size, group, sections, r, outer, squash: 1, rings: [], orbitOf: new Float32Array(nodes.length) };
}

/**
 * Orbit: the best-linked notes glow in a core, and every top-level folder
 * circles it on orbits of its own, small folders nearest. Small folders can
 * share an orbit, an arc each; a big one takes as many orbits as it needs.
 */
function orbitLayout(
  nodes: readonly TemplateNode[],
  r: number,
  rel: number[],
  cmp: (a: string, b: string) => number,
): TemplateLayout {
  const n = nodes.length;
  const pos = new Float32Array(n * 2);
  const size = new Float32Array(n);
  const group = new Int32Array(n);
  const sections: TemplateLayout["sections"] = [];
  const rings: number[] = [];
  const orbitOf = new Float32Array(n);
  let outer = r * CORE_RADIUS;
  const put = (i: number, angle: number, rad: number, drawn: number) => {
    pos[i * 2] = Math.cos(angle) * rad;
    pos[i * 2 + 1] = Math.sin(angle) * rad * ORBIT_TILT;
    size[i] = drawn;
    outer = Math.max(outer, rad + drawn);
  };

  const folder = nodes.map((d) => folderOf(d.path));
  const folderIds = new Map<string, number>();
  folder.forEach((f, i) => {
    if (!folderIds.has(f)) folderIds.set(f, folderIds.size);
    group[i] = folderIds.get(f)!;
  });

  const core = nodes
    .map((_, i) => i)
    .filter((i) => nodes[i].linkCount > 0)
    .sort((a, b) => nodes[b].linkCount - nodes[a].linkCount || cmp(nodes[a].id, nodes[b].id))
    .slice(0, Math.min(CORE_MAX, Math.ceil(n * CORE_SHARE)));
  // A sunflower: evenly filled, the busiest in the middle.
  const step = (r * CORE_RADIUS) / Math.sqrt(Math.max(1, core.length));
  const most = core.length ? rel[core[0]] : 1;
  core.forEach((i, k) => {
    const drawn = Math.min(r * MAX_SIZE, step * 0.36 * (rel[i] / most));
    put(i, k * 2.399963, step * Math.sqrt(k + (core.length === 1 ? 0 : 0.5)), drawn);
  });
  if (core.length) {
    sections.push({ label: CORE_LABEL, count: core.length, x: 0, y: r * (CORE_RADIUS + 0.02) * ORBIT_TILT });
  }

  const inCore = new Set(core);
  const bySection = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    if (inCore.has(i)) continue;
    const name = sectionOf(folder[i]);
    const list = bySection.get(name);
    if (list) list.push(i);
    else bySection.set(name, [i]);
  }
  const bodies = [...bySection].map(([label, list]) => {
    // Subfolder by subfolder; within one, a steady shuffle so the sizes mix.
    list.sort((a, b) => cmp(folder[a], folder[b]) || hash01(nodes[a].id) - hash01(nodes[b].id));
    const width = list.map((i, k) => rel[i] + (k > 0 && folder[i] !== folder[list[k - 1]] ? SUBFOLDER_GAP : 0));
    return { label, list, width, total: width.reduce((sum, v) => sum + v, SUBFOLDER_GAP) };
  });
  bodies.sort((a, b) => a.total - b.total || cmp(a.label, b.label));

  const tracks = Math.max(3, Math.min(10, Math.round(Math.sqrt(n) / 3)));
  const trackGap = (r * (1 - FIRST_ORBIT)) / (tracks - 1);
  type Run = { body: (typeof bodies)[number]; from: number; to: number };
  /** Share the folders out over orbits at this note size; one list per orbit. */
  const pack = (unit: number): Run[][] => {
    const room = (t: number) => (Math.PI * (r * FIRST_ORBIT + t * trackGap)) / unit;
    const orbits: Run[][] = [];
    let left = 0;
    for (const body of bodies) {
      if (body.total <= left) {
        orbits[orbits.length - 1].push({ body, from: 0, to: body.list.length });
        left -= body.total;
        continue;
      }
      const start = orbits.length;
      let need = 1;
      let have = room(start);
      while (have < body.total && need < 64) have += room(start + need++);
      // Split evenly, so each of a big folder's orbits is as full as the others.
      let k = 0;
      let used = 0;
      let capacity = 0;
      for (let t = 0; t < need; t++) {
        capacity += room(start + t);
        const until = t === need - 1 ? Infinity : body.total * (capacity / have);
        const from = k;
        while (k < body.list.length && used < until) used += body.width[k++];
        orbits.push([{ body, from, to: k }]);
      }
      left = need === 1 ? have - body.total : 0;
    }
    return orbits;
  };
  // The biggest notes whose orbits still fit.
  let unit = Math.min(trackGap * 0.3, r * MAX_SIZE) / (1 + SIZE_SPAN);
  if (pack(unit).length > tracks) {
    let lo = 0;
    let hi = unit;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (pack(mid).length > tracks) hi = mid;
      else lo = mid;
    }
    unit = lo;
  }
  const orbits = pack(unit);
  // Fewer orbits than there is room for: spread them out, but keep them close
  // enough to read as one system (two orbits of a small vault sat far apart).
  const spread = orbits.length > 1 ? Math.min((r * (1 - FIRST_ORBIT)) / (orbits.length - 1), trackGap * 1.3) : trackGap;
  const named = new Map<string, TemplateLayout["sections"][number]>();
  orbits.forEach((runs, t) => {
    const rad = orbits.length > 1 ? r * FIRST_ORBIT + t * spread : r * 0.7;
    rings.push(rad);
    const full = runs.reduce(
      (sum, run) => run.body.width.slice(run.from, run.to).reduce((s, v) => s + v, sum + SUBFOLDER_GAP),
      0,
    );
    const turn = (Math.PI * 2) / Math.max(1e-6, full);
    // Each orbit starts somewhere else, or the gaps would line up in a seam.
    let a = -Math.PI / 2 + t * 2.399963;
    for (const run of runs) {
      const begin = a;
      a += (SUBFOLDER_GAP / 2) * turn;
      for (let k = run.from; k < run.to; k++) {
        const i = run.body.list[k];
        const half = (rel[i] * turn) / 2;
        a += (run.body.width[k] - rel[i]) * turn + half;
        // A little off the line, so an orbit reads as a belt of notes.
        const drift = (hash01(nodes[i].id + "o") - 0.5) * trackGap * 0.2;
        put(i, a, rad + drift, rel[i] * unit * ORBIT_FILL);
        orbitOf[i] = rad;
        a += half;
      }
      a += (SUBFOLDER_GAP / 2) * turn;
      // Named just inside its outermost orbit, in the empty band before the next
      // one in. The names fan out around the middle instead of all landing on
      // one side.
      let at = -Math.PI / 2 + t * 1.25;
      if (runs.length > 1) {
        // Sharing an orbit: within its own arc, as near the top or bottom as it
        // gets, where a name lies along the orbit rather than across it.
        at = (begin + a) / 2;
        for (let s = 0.2; s <= 0.8; s += 0.05) {
          const spot = begin + (a - begin) * s;
          if (Math.abs(Math.sin(spot)) > Math.abs(Math.sin(at)) + 1e-6) at = spot;
        }
      }
      const edge = rad - Math.min(spread, r * (FIRST_ORBIT - CORE_RADIUS)) * 0.45;
      named.set(run.body.label, {
        label: run.body.label,
        count: run.body.list.length,
        x: Math.cos(at) * edge,
        y: Math.sin(at) * edge * ORBIT_TILT,
        ring: rad,
      });
    }
  });
  sections.push(...named.values());
  return { pos, size, group, sections, r, outer, squash: ORBIT_TILT, rings, orbitOf };
}

/**
 * How far a link bends toward the middle: Radial bends every link a little;
 * Ring keeps a folder's own links close to the ring and sends links between
 * folders across the middle, which is what bundles them.
 */
export function curvePull(shape: TemplateShape, sameFolder: boolean): number {
  if (shape === "orbit") return sameFolder ? 0.96 : 0.85;
  if (shape === "radial") return 0.6;
  return sameFolder ? 0.82 : 0.15;
}

/** Write one link as `segments` straight pieces bent toward the origin. */
export function writeCurve(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  pull: number,
  out: Float32Array,
  at: number,
  segments = CURVE_SEGMENTS,
): number {
  const qx = ((ax + bx) / 2) * pull;
  const qy = ((ay + by) / 2) * pull;
  let px = ax;
  let py = ay;
  for (let s = 1; s <= segments; s++) {
    const t = s / segments;
    const u = 1 - t;
    const x = u * u * ax + 2 * u * t * qx + t * t * bx;
    const y = u * u * ay + 2 * u * t * qy + t * t * by;
    out[at++] = px;
    out[at++] = py;
    out[at++] = x;
    out[at++] = y;
    px = x;
    py = y;
  }
  return at;
}
