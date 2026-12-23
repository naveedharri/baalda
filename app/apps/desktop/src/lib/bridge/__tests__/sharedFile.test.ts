// One file, two copies of Baalda: two apps open on the same folder, or a folder
// that OneDrive, iCloud or Dropbox also copies between two computers. Each edit
// then reaches the second copy twice, once in the file and once from the server.
// It must end up in the note once.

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

const START = "# Offer\n\nThree sizes, one price each.\n\n| Size | People |\n|---|---|\n| Small | Up to 9 |\n";

type Who = "a program" | "someone typing in the first copy";

async function run(seed: number, edits: number, who: Who, sameFolder: boolean): Promise<string[]> {
  const rnd = seeded(seed);
  const wait = (min: number, max: number) =>
    new Promise<void>((r) => setTimeout(r, min + Math.floor(rnd() * (max - min))));
  const start = new Y.Doc();
  start.getText("content").insert(0, START);
  const first = Y.encodeStateAsUpdate(start);
  const disks = sameFolder ? [makeHarness({ [PATH]: START })] : [makeHarness({ [PATH]: START }), makeHarness({ [PATH]: START })];
  const bridges: NoteBridge[] = [];
  const event = (disk: number) => {
    bridges.forEach((b, i) => {
      if ((sameFolder ? 0 : i) === disk) void wait(20, 160).then(() => b.ingest());
    });
    // The folder copier (OneDrive): the newer file replaces the other one.
    if (!sameFolder) {
      const text = disks[disk].fs.get(PATH)!;
      const was = disks[1 - disk].fs.get(PATH);
      if (was === text) return;
      void wait(200, 3000).then(() => {
        const other = disks[1 - disk].fs;
        // A file that changed there meanwhile is kept (it makes a conflict copy).
        if (other.get(PATH) !== was || disks[disk].fs.get(PATH) !== text) return;
        other.externalWrite(PATH, text);
        bridges[1 - disk] && void wait(20, 160).then(() => bridges[1 - disk].ingest());
      });
    }
  };
  for (let i = 0; i < 2; i++) {
    const disk = sameFolder ? 0 : i;
    const own = makeHarness();
    await own.persistence.appendUpdate("d", first);
    const put = disks[disk].io.writeFileAtomic;
    bridges[i] = await NoteBridge.open(
      {
        ...disks[disk].io,
        // One folder has one index, so both apps read and write one disk base.
        persistence: sameFolder
          ? Object.assign(own.persistence, {
              loadDiskBase: (d: string) => disks[0].persistence.loadDiskBase(d),
              saveDiskBase: (d: string, h: string) => disks[0].persistence.saveDiskBase(d, h),
            })
          : own.persistence,
        writeFileAtomic: async (...args) => {
          await wait(0, 8);
          const out = await put(...args);
          if (out !== "stale") event(disk);
          return out;
        },
      },
      { docId: "d", path: PATH },
    );
  }
  const [a, b] = bridges;
  const link = (from: NoteBridge, to: NoteBridge) => {
    let last = Promise.resolve();
    from.doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN_REMOTE) return;
      const landed = wait(30, 1500);
      last = last.then(() => landed).then(() => to.applyRemote(u));
    });
  };
  link(a, b);
  link(b, a);
  await wait(500, 600);
  const added: string[] = [];
  for (let i = 0; i < edits; i++) {
    const line = `edit ${i} made ${["here", "there", "later the same day"][i % 3]}.`;
    added.push(line);
    if (who === "a program") {
      disks[0].fs.externalWrite(PATH, disks[0].fs.get(PATH)! + line + "\n");
      event(0);
    } else {
      a.doc.transact(() => a.text.insert(a.text.length, line + "\n"), "editor");
    }
    await wait(3000, 9000);
  }
  await wait(20000, 20001);
  const bad: string[] = [];
  if (a.serialize() !== b.serialize()) bad.push("the two notes differ");
  for (const [i, d] of disks.entries()) if (d.fs.get(PATH) !== bridges[i].serialize()) bad.push(`file ${i} differs from its note`);
  const text = a.serialize();
  for (const l of added) {
    const n = text.split(l).length - 1;
    if (n !== 1) bad.push(`"${l}" is there ${n} times`);
  }
  if (text.length !== START.length + added.join("\n").length + 1) bad.push(`length ${text.length}, not ${START.length + added.join("\n").length + 1}`);
  bridges.forEach((x) => x.destroy());
  return bad;
}

describe("an edit that reaches a second copy of Baalda through the file and through the server", () => {
  it.each([
    ["two apps on one folder, a program edits", "a program", true],
    ["two apps on one folder, someone types", "someone typing in the first copy", true],
    ["a copied folder on two computers, a program edits", "a program", false],
    ["a copied folder on two computers, someone types", "someone typing in the first copy", false],
  ] as [string, Who, boolean][])("lands once: %s", async (_n, who, sameFolder) => {
    vi.useFakeTimers();
    try {
      const failed: string[] = [];
      for (let seed = 1; seed <= 12; seed++) {
        const done = run(seed, 8, who, sameFolder);
        await vi.advanceTimersByTimeAsync(200_000);
        const bad = await done;
        if (bad.length) failed.push(`seed ${seed}: ${bad.slice(0, 5).join("; ")}`);
      }
      expect(failed).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
