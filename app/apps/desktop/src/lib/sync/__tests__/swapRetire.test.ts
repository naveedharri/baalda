// Two folders that traded names on disk (`mv A t; mv B A; mv t B`), each with
// a readme.md. Until the swap check re-points the registry, A's note still
// names A/readme.md, which now holds B's readme. A teammate's edit to A's note
// landing in that second used to be written THERE (and the bridge's
// compare-and-swap then merged B's text into A's note): both notes ended up
// with the wrong text. The session now retires those bridges without a write,
// holds the update, and writes each note out where it lives once the check ran.

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { VaultDocStore } from "../vaultDocStore";
import { makeHarness } from "../../bridge/__tests__/helpers";

const stateOf = (d: Y.Doc) => Y.encodeStateAsUpdate(d);
function serverDoc(text: string): Y.Doc {
  const d = new Y.Doc();
  d.getText("content").insert(0, text);
  return d;
}

async function setup() {
  const { io, fs } = makeHarness({ "A/readme.md": "A text\n", "B/readme.md": "B text\n" });
  const paths = new Map([["ra", "A/readme.md"], ["rb", "B/readme.md"]]);
  let hold = false;
  const store = new VaultDocStore({ io, resolvePath: (id) => paths.get(id) ?? null, holdUpdates: () => hold });
  const sa = serverDoc("A text\n");
  const sb = serverDoc("B text\n");
  await store.applyUpdate("ra", stateOf(sa));
  await store.applyUpdate("rb", stateOf(sb));
  await store.promote("ra", "A/readme.md");
  // The folders trade names on disk.
  fs.externalWrite("A/readme.md", "B text\n");
  fs.externalWrite("B/readme.md", "A text\n");
  return { fs, paths, store, sa, setHold: (v: boolean) => (hold = v) };
}

describe("a folder swap: notes whose files moved away from under their bridges", () => {
  it("a retired bridge writes nothing; the held edit lands on its own note at the new path", async () => {
    const { fs, paths, store, sa, setHold } = await setup();
    // The hint: retire A's resident bridge without a write, and hold updates.
    expect(store.residentIds()).toEqual(["ra"]);
    expect(await store.releaseWithoutWrite("ra")).toBe(true);
    expect(store.residentIds()).toEqual([]);
    setHold(true);

    // A teammate edits A's note in that second.
    sa.getText("content").insert("A text\n".length, "teammate\n");
    await store.applyUpdate("ra", stateOf(sa));
    expect(fs.get("A/readme.md")).toBe("B text\n");
    expect(fs.get("B/readme.md")).toBe("A text\n");
    expect(store.parkedDocs()).toEqual(["ra"]);

    // The swap check ran: the registry now has each note where its file went.
    paths.set("ra", "B/readme.md");
    paths.set("rb", "A/readme.md");
    setHold(false);
    await store.settleParked(0);
    await store.writeOut("ra");

    expect(fs.get("B/readme.md")).toBe("A text\nteammate\n");
    expect(fs.get("A/readme.md")).toBe("B text\n");
    await store.destroyAll();
  });

  it("writeOut brings a file that is merely behind up to its note, and leaves an equal one alone", async () => {
    const { fs, paths, store, sa } = await setup();
    await store.releaseWithoutWrite("ra");
    paths.set("ra", "B/readme.md");
    paths.set("rb", "A/readme.md");
    // An edit the retired bridge never wrote out (its egest was cancelled).
    sa.getText("content").insert(0, "# ");
    await store.applyUpdate("ra", stateOf(sa));
    expect(fs.get("B/readme.md")).toBe("# A text\n");
    const writes = fs.writeCount;
    await store.writeOut("ra");
    await store.writeOut("rb");
    expect(fs.writeCount).toBe(writes);
    expect(fs.get("A/readme.md")).toBe("B text\n");
    await store.destroyAll();
  });

  it("an egest the retire cancelled is written out at the new path", async () => {
    const { fs, paths, store, sa } = await setup();
    // A teammate's edit reaches the RESIDENT bridge: its egest is pending.
    sa.getText("content").insert("A text\n".length, "teammate\n");
    await store.applyUpdate("ra", stateOf(sa));
    expect(store.residentIds()).toEqual(["ra"]);
    // The swap hint retires it before the 300 ms egest: nothing is written.
    expect(await store.releaseWithoutWrite("ra")).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(fs.get("A/readme.md")).toBe("B text\n");
    expect(fs.get("B/readme.md")).toBe("A text\n");
    // The check settles: the note's file (behind its text) is brought up.
    paths.set("ra", "B/readme.md");
    paths.set("rb", "A/readme.md");
    await store.writeOut("ra");
    expect(fs.get("B/readme.md")).toBe("A text\nteammate\n");
    expect(fs.get("A/readme.md")).toBe("B text\n");
    await store.destroyAll();
  });

  it("a file someone edited meanwhile is left alone (never merged backwards)", async () => {
    const { fs, paths, store, sa } = await setup();
    sa.getText("content").insert("A text\n".length, "teammate\n");
    await store.applyUpdate("ra", stateOf(sa));
    await store.releaseWithoutWrite("ra");
    fs.externalWrite("B/readme.md", "A text\nan AI edit\n");
    paths.set("ra", "B/readme.md");
    paths.set("rb", "A/readme.md");
    await store.writeOut("ra");
    expect(fs.get("B/readme.md")).toBe("A text\nan AI edit\n");
    await store.destroyAll();
  });

  it("a pending edit and a held one both land, in order, on the note's own file", async () => {
    const { fs, paths, store, sa, setHold } = await setup();
    sa.getText("content").insert("A text\n".length, "first\n");
    await store.applyUpdate("ra", stateOf(sa));
    await store.releaseWithoutWrite("ra");
    setHold(true);
    sa.getText("content").insert("A text\nfirst\n".length, "second\n");
    await store.applyUpdate("ra", stateOf(sa));
    paths.set("ra", "B/readme.md");
    paths.set("rb", "A/readme.md");
    setHold(false);
    // The session's order: write-outs first, then the parked updates.
    const out = store.writeOut("ra");
    await store.settleParked(0);
    await out;
    expect(fs.get("B/readme.md")).toBe("A text\nfirst\nsecond\n");
    expect(fs.get("A/readme.md")).toBe("B text\n");
    await store.destroyAll();
  });

  it("a pinned bridge (an upload in flight) is not pulled from under it", async () => {
    const { store } = await setup();
    await store.promote("rb", "B/readme.md", { pin: true });
    expect(await store.releaseWithoutWrite("rb")).toBe(false);
    expect(store.residentIds()).toContain("rb");
    await store.destroyAll();
  });
});
