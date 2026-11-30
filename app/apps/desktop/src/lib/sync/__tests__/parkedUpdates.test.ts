// Updates for a doc the registry cannot place yet are PARKED, not dropped.
//
// A note created on the server (MCP `create_note`, a teammate) is persisted,
// then announced with `registry-changed`; the vault channel answers with a full
// backfill for the newly readable doc within milliseconds, while the registry
// pull that maps its doc_id is a debounced HTTP round trip. The backfill used to
// land first and `coldApply` threw it away ("next reconnect retries"), so the
// pull materialized a 0-byte placeholder with no local CRDT to fill it from, and
// every later delta (an `append_note`) stayed pending on the lost base: new
// server notes came down EMPTY while edits to existing notes synced fine.

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PARKED_DOC_CAP, PARKED_TTL_MS, VaultDocStore } from "../vaultDocStore";
import { makeHarness } from "../../bridge/__tests__/helpers";

/** A server-side doc we can keep editing, handing out full state or deltas. */
function serverDoc(text: string) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  return {
    full: () => Y.encodeStateAsUpdate(doc),
    /** Append `more` and return ONLY the delta, which depends on the prior state. */
    append(more: string): Uint8Array {
      const before = Y.encodeStateVector(doc);
      const t = doc.getText("content");
      t.insert(t.length, more);
      return Y.encodeStateAsUpdate(doc, before);
    },
  };
}

/** A registry whose mapping the test flips, like a pull landing. */
function registry() {
  const paths = new Map<string, string>();
  return {
    resolvePath: (id: string) => paths.get(id) ?? null,
    map: (id: string, path: string) => paths.set(id, path),
    unmap: (id: string) => paths.delete(id),
  };
}

describe("VaultDocStore — updates held while a rename or delete is judged", () => {
  it("never recreates the old path of a note renamed on disk, and lands at the new one", async () => {
    // The person renamed old.md in Finder; inside the 2.5 s grace window a
    // teammate's edit arrives. Writing it at old.md brought the old name back,
    // so the drain paired nothing and the renamed file was left unsynced.
    const server = serverDoc("hello");
    const { io, fs } = makeHarness({ "new.md": "hello" });
    const reg = registry();
    reg.map("docR", "old.md");
    let held = true;
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, holdUpdates: () => held });

    await store.applyUpdate("docR", server.full());
    await store.applyUpdate("docR", server.append(" world"));
    expect(fs.get("old.md")).toBeUndefined();
    expect(store.parkedDocs()).toEqual(["docR"]);

    // A pull that completes mid-hold neither applies nor drops it.
    await store.settleParked(store.parkMark());
    expect(store.parkedDocs()).toEqual(["docR"]);

    // The drain pairs the rename: the mapping moves, the hold ends.
    reg.map("docR", "new.md");
    held = false;
    await store.settleParked(0);
    expect(fs.get("old.md")).toBeUndefined();
    expect(fs.get("new.md")).toBe("hello world");
    expect(store.parkedDocs()).toEqual([]);
  });
});

describe("VaultDocStore — a known note whose file left the disk", () => {
  it("is not recreated at its old path by a background apply (folder renamed under it)", async () => {
    const server = serverDoc("base");
    const { io, fs } = makeHarness({ "A/n.md": "" });
    const reg = registry();
    reg.map("docF", "A/n.md");
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, fileMissing: async (p) => fs.get(p) === undefined });
    await store.applyUpdate("docF", server.full());
    expect(fs.get("A/n.md")).toBe("base");

    // Finder renames A → B; the watcher has not reported it yet.
    fs.externalWrite("B/n.md", fs.get("A/n.md")!);
    fs.externalRemove("A/n.md");
    await store.applyUpdate("docF", server.append(" + teammate"));
    expect(fs.get("A/n.md")).toBeUndefined();
    expect(store.parkedDocs()).toEqual(["docF"]);

    // The drain pairs the folder move; the pull places the doc at B.
    reg.map("docF", "B/n.md");
    await store.settleParked(0);
    expect(fs.get("A/n.md")).toBeUndefined();
    expect(fs.get("B/n.md")).toBe("base + teammate");
  });

  it("holds a missing file's updates across pulls without dropping, growing or forcing a reconnect", async () => {
    const server = serverDoc("base");
    const { io, fs } = makeHarness({ "n.md": "" });
    const reg = registry();
    reg.map("docM", "n.md");
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, fileMissing: async (p) => fs.get(p) === undefined });
    await store.applyUpdate("docM", server.full());
    fs.externalRemove("n.md"); // deleted on disk; the drain will put it back
    await store.applyUpdate("docM", server.append(" one"));
    for (let i = 0; i < 4; i++) {
      await store.applyUpdate("docM", server.append(` u${i}`));
      await store.settleParked(store.parkMark()); // a pull that cannot place the file
      expect(store.parkedDocs()).toEqual(["docM"]);
      expect(fs.get("n.md")).toBeUndefined();
    }
    expect(store.takeOverflowed()).toEqual([]);
    // The put-back recreates the file; the next settle lands every held edit.
    fs.externalWrite("n.md", "base");
    await store.settleParked(store.parkMark());
    expect(store.parkedDocs()).toEqual([]);
    expect(fs.get("n.md")).toBe("base one u0 u1 u2 u3");
  });

  it("still creates a brand-new arrival's file (no file yet is normal there)", async () => {
    const server = serverDoc("fresh");
    const { io, fs } = makeHarness({});
    const reg = registry();
    reg.map("docN", "new.md");
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, fileMissing: async (p) => fs.get(p) === undefined });
    await store.applyUpdate("docN", server.full());
    expect(store.parkedDocs()).toEqual([]);
    expect(fs.get("new.md")).toBe("fresh");
  });

  it("never writes back a note removed for lost access when a late update for it arrives", async () => {
    const server = serverDoc("team text");
    const { io, fs } = makeHarness({ "r.md": "" });
    const reg = registry();
    reg.map("docR", "r.md");
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, fileMissing: async (p) => fs.get(p) === undefined });
    await store.applyUpdate("docR", server.full());
    expect(fs.get("r.md")).toBe("team text");

    // Access removed: the pass deletes the file and drops the doc; the registry
    // still maps it until the pass ends.
    fs.externalRemove("r.md");
    store.drop("docR");
    // An update the server sent before the change arrives now.
    await store.applyUpdate("docR", server.append(" + late"));
    expect(fs.get("r.md")).toBeUndefined();

    // The pass ends and unmaps it: the held update is discarded, still no file.
    reg.unmap("docR");
    await store.settleParked(store.parkMark());
    expect(fs.get("r.md")).toBeUndefined();
    expect(store.parkedDocs()).toEqual([]);

    // Access given back: the pull maps it and writes its placeholder; content lands.
    reg.map("docR", "r.md");
    fs.externalWrite("r.md", "");
    await store.applyUpdate("docR", server.full());
    expect(fs.get("r.md")).toBe("team text + late");
  });
});

describe("VaultDocStore — parked updates for unmapped docs", () => {
  it("parks a backfill that beats the registry pull, then writes it once the doc maps", async () => {
    const { io, fs } = makeHarness({ "n.md": "" }); // the pull's 0-byte placeholder
    const reg = registry();
    const converged: string[] = [];
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, onConverged: (id) => converged.push(id) });
    const server = serverDoc("created over MCP");

    const mark = store.parkMark();
    await store.applyUpdate("docX", server.full()); // registry does not know docX yet
    expect(fs.get("n.md")).toBe("");
    expect(store.parkedDocs()).toEqual(["docX"]);
    expect(await store.stateVector("docX")).toBeNull(); // nothing claimed in the manifest

    reg.map("docX", "n.md"); // the pull lands
    await store.settleParked(mark);

    expect(fs.get("n.md")).toBe("created over MCP");
    expect(store.parkedDocs()).toEqual([]);
    expect(converged).toEqual(["docX"]); // same cold-apply path a known doc takes
    expect(await store.stateVector("docX")).not.toBeNull();
  });

  it("lands a later live delta that depends on the parked base", async () => {
    const { io, fs } = makeHarness({ "n.md": "" });
    const reg = registry();
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath });
    const server = serverDoc("base");

    const mark = store.parkMark();
    await store.applyUpdate("docX", server.full());
    await store.applyUpdate("docX", server.append("\nfirst append")); // also before the map
    reg.map("docX", "n.md");
    await store.settleParked(mark);
    expect(fs.get("n.md")).toBe("base\nfirst append");

    // An `append_note` after the doc is mapped arrives as a plain live delta.
    await store.applyUpdate("docX", server.append("\nsecond append"));
    expect(fs.get("n.md")).toBe("base\nfirst append\nsecond append");
  });

  it("discards a parked doc the completed pull never maps, and never writes it", async () => {
    const { io, fs } = makeHarness({ "n.md": "" });
    const reg = registry();
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath });

    const mark = store.parkMark();
    await store.applyUpdate("ghost", serverDoc("not readable here").full());
    await store.settleParked(mark + 1); // a pull that started AFTER the park completed without it
    expect(store.parkedDocs()).toEqual([]);

    // Even if the id later resolves, the discarded bytes are gone — no write.
    reg.map("ghost", "n.md");
    await store.settleParked();
    expect(fs.get("n.md")).toBe("");
  });

  it("keeps a doc parked AFTER the pull started for the next pull, then expires it by TTL", async () => {
    const { io, fs } = makeHarness({ "n.md": "" });
    const reg = registry();
    let now = 1_000;
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath, now: () => now });

    const mark = store.parkMark(); // pull starts; its listing predates the create
    await store.applyUpdate("late", serverDoc("newer than the listing").full());
    await store.settleParked(mark);
    expect(store.parkedDocs()).toEqual(["late"]); // too new for that pull to judge

    now += PARKED_TTL_MS + 1;
    await store.settleParked(store.parkMark());
    expect(store.parkedDocs()).toEqual([]);
    expect(fs.get("n.md")).toBe("");
  });

  it("evicts the oldest parked doc past the cap and reports it for a re-request", async () => {
    const { io } = makeHarness({});
    const reg = registry();
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath });

    for (let i = 0; i <= PARKED_DOC_CAP + 1; i++) {
      await store.applyUpdate(`d${i}`, serverDoc(`note ${i}`).full());
    }

    const parked = store.parkedDocs();
    expect(parked).toHaveLength(PARKED_DOC_CAP);
    expect(parked).not.toContain("d0");
    expect(parked).not.toContain("d1");
    expect(parked).toContain(`d${PARKED_DOC_CAP + 1}`);
    // Only an evicted doc the pull placed is worth a reconnect: re-requesting
    // one that still does not map would just overflow again, every pull.
    reg.map("d0", "d0.md");
    expect(store.takeOverflowed()).toEqual(["d0"]);
    expect(store.takeOverflowed()).toEqual([]); // cleared on read
  });

  it("discards a doc parked before the pull's mark that the pull did not map", async () => {
    // The customer path end to end: one note the pull maps, one it never lists.
    const { io, fs } = makeHarness({ "new.md": "" });
    const reg = registry();
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath });
    const created = serverDoc("# Agenda");

    await store.applyUpdate("created", created.full());
    await store.applyUpdate("unlisted", serverDoc("never listed").full());
    const mark = store.parkMark(); // the pull starts AFTER both parked
    reg.map("created", "new.md");
    await store.settleParked(mark);

    expect(fs.get("new.md")).toBe("# Agenda");
    expect(store.parkedDocs()).toEqual([]);
    await store.applyUpdate("created", created.append("\n- item"));
    expect(fs.get("new.md")).toBe("# Agenda\n- item");
  });

  it("forgets parked updates for a dropped doc", async () => {
    const { io, fs } = makeHarness({ "n.md": "" });
    const reg = registry();
    const store = new VaultDocStore({ io, resolvePath: reg.resolvePath });

    await store.applyUpdate("docX", serverDoc("revoked before it mapped").full());
    store.drop("docX");
    reg.map("docX", "n.md");
    await store.settleParked();

    expect(store.parkedDocs()).toEqual([]);
    expect(fs.get("n.md")).toBe("");
  });
});
