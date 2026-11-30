// A teammate's update reaches a note nobody has open: a transient bridge
// applies it and writes the file. An AI (or a script) saved that file a moment
// earlier, so the compare-and-swap refuses the write and a merge starts. The
// cold apply used to destroy the bridge right then: the merge was dropped, the
// local doc kept the teammate's line, the file never got it, and the next read
// of that file sent the line out as a deletion.

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { VaultDocStore } from "../vaultDocStore";
import { makeHarness } from "../../bridge/__tests__/helpers";

describe("an update arriving while a resident bridge opens", () => {
  it("goes to that bridge, never to a second one on the same file", async () => {
    const { io, fs } = makeHarness({ "n.md": "# shared\n" });
    const store = new VaultDocStore({ io, resolvePath: () => "n.md" });
    const server = new Y.Doc();
    server.getText("content").insert(0, "# shared\n");
    await store.applyUpdate("d1", Y.encodeStateAsUpdate(server));
    let opens = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const load = io.persistence.loadState.bind(io.persistence);
    io.persistence.loadState = async (id: string) => {
      opens++;
      if (opens === 1) await gate; // the promote's hydrate is slow
      return load(id);
    };
    const promoting = store.promote("d1", "n.md", { markRecent: false });
    const before = Y.encodeStateVector(server);
    server.getText("content").insert(server.getText("content").length, "teammate\n");
    const applying = store.applyUpdate("d1", Y.encodeStateAsUpdate(server, before));
    await new Promise((r) => setTimeout(r, 20));
    release();
    const bridge = await promoting;
    await applying;
    expect(opens).toBe(1);
    expect(bridge.serialize()).toBe("# shared\nteammate\n");
    await store.release("d1");
    expect(fs.get("n.md")).toBe("# shared\nteammate\n");
    await store.destroyAll();
  });
});

describe("a cold apply meeting a file someone just wrote", () => {
  it("keeps both the teammate's line and the file's own", async () => {
    const { io, fs } = makeHarness({ "n.md": "# shared\n" });
    const merges: string[] = [];
    const store = new VaultDocStore({ io, resolvePath: () => "n.md", onExternalMerge: (id) => merges.push(id) });
    const server = new Y.Doc();
    server.getText("content").insert(0, "# shared\n");
    await store.applyUpdate("d1", Y.encodeStateAsUpdate(server));
    expect(fs.get("n.md")).toBe("# shared\n");

    // The next cold bridge reads the file, then (before its write) the AI saves.
    const read = io.readFile.bind(io);
    let injected = false;
    io.readFile = async (p: string) => {
      const text = await read(p);
      if (!injected) {
        injected = true;
        fs.externalWrite("n.md", "# shared\nexternal\n");
      }
      return text;
    };
    const before = Y.encodeStateVector(server);
    server.getText("content").insert(server.getText("content").length, "teammate\n");
    await store.applyUpdate("d1", Y.encodeStateAsUpdate(server, before));

    const lines = fs.get("n.md")!.split("\n").filter(Boolean).sort();
    expect(lines).toEqual(["# shared", "external", "teammate"]);
    // The file's line is local-only until pushed: the session must hear of it.
    expect(merges).toEqual(["d1"]);
    await store.destroyAll();
  });
});
