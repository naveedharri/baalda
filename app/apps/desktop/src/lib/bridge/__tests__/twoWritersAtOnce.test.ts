// Two computers, each with a program appending to its own copy of one note many
// times a second, and the appended lines crossing over the server meanwhile.
// Every line must end up in both files exactly once, whatever order the reads,
// writes, watcher events and teammate updates land in.

import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NoteBridge } from "../noteBridge";
import { ORIGIN_REMOTE } from "../types";
import { makeHarness } from "./helpers";

const PATH = "note.md";

function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function run(seed: number, lines: number, bOnTop: boolean, reconnecting: boolean): Promise<string[]> {
  const rnd = seeded(seed);
  const wait = (min: number, max: number) =>
    new Promise<void>((r) => setTimeout(r, min + Math.floor(rnd() * (max - min))));
  const start = new Y.Doc();
  start.getText("content").insert(0, "start\n");
  const first = Y.encodeStateAsUpdate(start);

  const sides = await Promise.all(
    ["A", "B"].map(async (name) => {
      const h = makeHarness({ [PATH]: "start\n" });
      const { io, fs } = h;
      await h.persistence.appendUpdate("d", first);
      const read = io.readFile;
      const put = io.writeFileAtomic;
      io.readFile = async (path) => {
        await wait(0, 4);
        const text = await read(path);
        await wait(0, 4);
        return text;
      };
      const side = { name, fs, bridge: null as unknown as NoteBridge };
      const event = () => void wait(20, 160).then(() => side.bridge.ingest());
      io.writeFileAtomic = async (...args) => {
        await wait(0, 8);
        const out = await put(...args);
        if (out !== "stale") event();
        await wait(0, 4);
        return out;
      };
      side.bridge = await NoteBridge.open(io, { docId: "d", path: PATH });
      return { ...side, side, event };
    }),
  );
  const [a, b] = sides;
  const link = (from: NoteBridge, to: NoteBridge) => {
    let last = Promise.resolve();
    from.doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN_REMOTE) return;
      const landed = wait(2, 40);
      last = last.then(() => landed).then(() => to.applyRemote(u));
    });
  };
  link(a.bridge, b.bridge);
  link(b.bridge, a.bridge);
  await wait(500, 600);
  // What a push of an already loaded note does around its connect.
  let writing = true;
  const reconnects = sides.map(async (s) => {
    while (reconnecting && writing) {
      await wait(100, 900);
      s.bridge.beginPull();
      await wait(5, 250);
      await s.bridge.reconcileAfterPull();
    }
  });
  await Promise.all(
    sides.map(async (s) => {
      for (let i = 0; i < lines; i++) {
        const line = `${s.name}${i} ${"xyz"[i % 3]}\n`;
        const now = s.fs.get(PATH)!;
        s.fs.externalWrite(PATH, bOnTop && s.name === "B" ? line + now : now + line);
        s.event();
        await wait(20, 240);
      }
    }),
  );
  writing = false;
  await Promise.all(reconnects);
  await wait(5000, 5001);

  const bad: string[] = [];
  if (a.bridge.serialize() !== b.bridge.serialize()) bad.push("the two notes differ");
  for (const s of sides) {
    if (s.fs.get(PATH) !== s.bridge.serialize()) bad.push(`${s.name}'s file differs from its note`);
    const got = s.fs.get(PATH)!.split("\n");
    for (const w of ["A", "B"]) {
      for (let i = 0; i < lines; i++) {
        const n = got.filter((l) => l === `${w}${i} ${"xyz"[i % 3]}`).length;
        if (n !== 1) bad.push(`${s.name}: ${w}${i} is there ${n} times`);
      }
    }
    s.bridge.destroy();
  }
  return bad;
}

describe("two programs writing one note on two computers", () => {
  it.each([
    ["both at the end", false, false],
    ["one at the top, one at the end", true, false],
    ["while the note keeps reconnecting", false, true],
    ["one at the top, while reconnecting", true, true],
  ])("every line arrives once on both: %s", async (_name, bOnTop, reconnecting) => {
    vi.useFakeTimers();
    try {
      const failed: string[] = [];
      for (let seed = 1; seed <= Number(process.env.WRITERS_SEEDS ?? 40); seed++) {
        const done = run(seed, 40, bOnTop, reconnecting);
        let over = false;
        void done.finally(() => (over = true));
        while (!over) await vi.advanceTimersByTimeAsync(50);
        const bad = await done;
        if (bad.length) failed.push(`seed ${seed}: ${bad.slice(0, 6).join("; ")} (${bad.length})`);
      }
      expect(failed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);
});
