// A note the bulk download stored is a note this device holds. The download
// writes straight to SQLite, so the running store has to be told; otherwise the
// connection right after it says "I hold nothing" and gets everything again.

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { VaultDocStore } from "../vaultDocStore";
import { makeHarness } from "../../bridge/__tests__/helpers";

function server(text: string) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  return { doc, sv: Y.encodeStateVector(doc), update: Y.encodeStateAsUpdate(doc) };
}

describe("VaultDocStore.noteStored", () => {
  it("names the note, with the state it was stored with, in the next hello", async () => {
    const { io } = makeHarness({ "a.md": "" });
    const store = new VaultDocStore({ io, resolvePath: () => "a.md" });
    const s = server("text");
    expect(store.knownDocs()).toEqual([]);
    store.noteStored("a", s.sv);
    expect(store.knownDocs()).toEqual(["a"]);
    expect(await store.stateVector("a")).toEqual(s.sv);
  });

  it("never replaces newer state a live update already brought", async () => {
    const { io } = makeHarness({ "a.md": "" });
    const store = new VaultDocStore({ io, resolvePath: () => "a.md" });
    const s = server("text");
    s.doc.getText("content").insert(4, " and more");
    await store.applyUpdate("a", Y.encodeStateAsUpdate(s.doc));
    store.noteStored("a", s.sv);
    expect(await store.stateVector("a")).toEqual(Y.encodeStateVector(s.doc));
  });

  it("never claims a note whose access was just taken away", () => {
    const { io } = makeHarness({ "a.md": "" });
    const store = new VaultDocStore({ io, resolvePath: () => "a.md" });
    store.drop("a");
    store.noteStored("a", server("text").sv);
    expect(store.knownDocs()).toEqual([]);
  });
});
