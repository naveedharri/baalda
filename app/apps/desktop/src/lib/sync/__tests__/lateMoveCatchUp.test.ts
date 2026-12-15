// A teammate (or an AI over MCP) moves a note and edits it straight away. On
// Windows the move can wait: another program holding the file open refuses it,
// and the edit that came meanwhile could not be written either. Once the move
// lands, the note is written out at its new path, but only into a file that is
// merely behind it (nobody edited it meanwhile).

import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { VaultDocStore } from "../vaultDocStore";
import { makeHarness, sha256Hex } from "../../bridge/__tests__/helpers";

const stateOf = (d: Y.Doc) => Y.encodeStateAsUpdate(d);

async function setup() {
  const { io, fs, persistence } = makeHarness({ "ejidos/nota.md": "Texto inicial\n" });
  // This computer wrote the note earlier: its disk base is those bytes.
  persistence.diskBases.set("n", sha256Hex("Texto inicial\n"));
  let locked = false;
  const write = io.writeFileAtomic.bind(io);
  io.writeFileAtomic = (async (...args: Parameters<typeof io.writeFileAtomic>) => {
    if (locked) throw new Error("The process cannot access the file because it is being used by another process. (os error 32)");
    return write(...args);
  }) as typeof io.writeFileAtomic;
  const paths = new Map([["n", "ejidos/nota.md"]]);
  const store = new VaultDocStore({ io, resolvePath: (id) => paths.get(id) ?? null });
  const server = new Y.Doc();
  server.getText("content").insert(0, "Texto inicial\n");
  await store.applyUpdate("n", stateOf(server));
  expect(fs.get("ejidos/nota.md")).toBe("Texto inicial\n");
  // The AI moves the note into Destino and edits it at once; the file is held
  // open here, so neither the move nor the edit's write can land.
  locked = true;
  server.getText("content").insert(0, "# Movida\n");
  await store.applyUpdate("n", stateOf(server));
  await new Promise((r) => setTimeout(r, 50));
  expect(fs.get("ejidos/nota.md")).toBe("Texto inicial\n");
  // The registry lets go of the doc before each move it tries (`releaseDoc`).
  await store.release("n");
  // The other program lets go and the move lands on the next pass.
  locked = false;
  const moved = fs.get("ejidos/nota.md")!;
  fs.externalRemove("ejidos/nota.md");
  fs.externalWrite("Destino/ejidos/nota.md", moved);
  paths.set("n", "Destino/ejidos/nota.md");
  return { fs, store };
}

describe("a note whose move landed late", () => {
  it("is written out at its new path with the edit that came meanwhile", async () => {
    const { fs, store } = await setup();
    await store.catchUp("n");
    expect(fs.get("Destino/ejidos/nota.md")).toBe("# Movida\nTexto inicial\n");
    expect(fs.get("ejidos/nota.md")).toBeUndefined();
    await store.destroyAll();
  });

  it("a file someone edited meanwhile is left alone (never merged backwards)", async () => {
    const { fs, store } = await setup();
    fs.externalWrite("Destino/ejidos/nota.md", "Texto inicial\nescrito a mano\n");
    await store.catchUp("n");
    expect(fs.get("Destino/ejidos/nota.md")).toBe("Texto inicial\nescrito a mano\n");
    await store.destroyAll();
  });
});
