import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { STREAM_IDLE_MS, STREAM_WINDOW_MS, VaultDocStore } from "../vaultDocStore";
import { NoteBridge } from "../../bridge/noteBridge";
import { makeHarness } from "../../bridge/__tests__/helpers";

// A teammate typing in a note this computer has closed sends a server update
// every few hundred ms. Each used to be a whole cold cycle: open a bridge (CRDT
// store + file read), apply, write, persist, destroy. Now a doc whose updates
// keep coming stays resident until they stop for STREAM_IDLE_MS.

function harness(seedText = "") {
  const h = makeHarness({ "n.md": seedText });
  let clock = 1_000_000;
  const timers: Array<{ fn: () => void; at: number; live: boolean }> = [];
  const store = new VaultDocStore({
    io: h.io,
    resolvePath: () => "n.md",
    now: () => clock,
    setTimeoutImpl: (fn, ms) => {
      const t = { fn, at: clock + ms, live: true };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutImpl: (t) => {
      (t as unknown as { live: boolean }).live = false;
    },
  });
  const advance = async (ms: number) => {
    clock += ms;
    for (const t of timers) {
      if (t.live && t.at <= clock) {
        t.live = false;
        t.fn();
      }
    }
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return { ...h, store, advance };
}

/** A teammate's doc, typing: each call returns the delta since the last. */
function teammate() {
  const src = new Y.Doc();
  const text = src.getText("content");
  let sv = Y.encodeStateVector(src);
  return {
    type(at: number, s: string): Uint8Array {
      text.insert(Math.min(at, text.length), s);
      const u = Y.encodeStateAsUpdate(src, sv);
      sv = Y.encodeStateVector(src);
      return u;
    },
    del(at: number, n: number): Uint8Array {
      if (text.length) text.delete(Math.min(at, text.length - 1), Math.min(n, text.length - Math.min(at, text.length - 1)));
      const u = Y.encodeStateAsUpdate(src, sv);
      sv = Y.encodeStateVector(src);
      return u;
    },
    text: () => text.toString(),
  };
}

/** What the local CRDT store holds for the doc (a fresh bridge's view). */
async function persistedText(io: ReturnType<typeof makeHarness>["io"]): Promise<string> {
  const b = await NoteBridge.open(io, { docId: "d", path: "n.md", seedFromFile: false });
  const s = b.serialize();
  b.destroy();
  return s;
}

afterEach(() => vi.restoreAllMocks());

describe("a teammate typing in a closed note", () => {
  it("opens the note twice, not once per frame, and lets it go once typing stops", async () => {
    const { store, advance, fs, io } = harness();
    const t = teammate();
    const opens = vi.spyOn(NoteBridge, "open");
    for (let i = 0; i < 12; i++) {
      await store.applyUpdate("d", t.type(999, `word${i} `));
      await advance(300);
    }
    expect(opens).toHaveBeenCalledTimes(2);
    expect(store.hotBridge("d")).not.toBeNull();
    await store.hotBridge("d")!.flushEgest();
    expect(fs.get("n.md")).toBe(t.text());
    await advance(STREAM_IDLE_MS + 1);
    await store.release("d"); // waits out the demote's write and persist
    expect(store.hotBridge("d")).toBeNull();
    expect(fs.get("n.md")).toBe(t.text());
    opens.mockRestore();
    expect(await persistedText(io)).toBe(t.text());
  });

  it("frames further apart than the window stay cold, as before", async () => {
    const { store, advance, fs } = harness();
    const t = teammate();
    const opens = vi.spyOn(NoteBridge, "open");
    for (let i = 0; i < 4; i++) {
      await store.applyUpdate("d", t.type(999, `x${i}`));
      await advance(STREAM_WINDOW_MS + 500);
      expect(store.hotBridge("d")).toBeNull();
    }
    expect(opens).toHaveBeenCalledTimes(4);
    expect(fs.get("n.md")).toBe(t.text());
  });

  it("is let go at once when the note is opened here", async () => {
    const { store, advance, fs } = harness();
    const t = teammate();
    for (let i = 0; i < 3; i++) {
      await store.applyUpdate("d", t.type(999, `y${i}`));
      await advance(200);
    }
    expect(store.hotBridge("d")).not.toBeNull();
    store.setSuppressedDoc("d");
    await store.release("d");
    expect(store.hotBridge("d")).toBeNull();
    expect(fs.get("n.md")).toBe(t.text());
    // The open note's own provider takes its updates now; nothing reopens it.
    await store.applyUpdate("d", t.type(0, "z"));
    expect(store.hotBridge("d")).toBeNull();
  });

  it("is never kept while its updates are held (a folder swap check)", async () => {
    const h = makeHarness({ "n.md": "" });
    let clock = 0;
    let hold = false;
    const store = new VaultDocStore({ io: h.io, resolvePath: () => "n.md", now: () => clock, holdUpdates: () => hold });
    const t = teammate();
    await store.applyUpdate("d", t.type(0, "a"));
    clock += 100;
    hold = false;
    const second = store.applyUpdate("d", t.type(1, "b"));
    hold = true; // the hold starts while that apply runs
    await second;
    expect(store.hotBridge("d")).toBeNull();
    await store.destroyAll();
  });

  it("a promote takes the kept note over: the idle timer never closes it under its new owner", async () => {
    const { store, advance } = harness();
    const t = teammate();
    for (let i = 0; i < 3; i++) {
      await store.applyUpdate("d", t.type(999, `p${i}`));
      await advance(200);
    }
    const kept = store.hotBridge("d");
    expect(kept).not.toBeNull();
    // A local edit / an upload opens it as a resident of its own.
    const owned = await store.promote("d", "n.md");
    expect(owned).toBe(kept);
    await advance(STREAM_IDLE_MS + 1);
    await store.applyUpdate("d", t.type(999, "q"));
    await advance(STREAM_IDLE_MS + 1);
    expect(store.hotBridge("d")).toBe(owned);
    await store.destroyAll();
  });

  it("writes the file at least once a second while a teammate keeps typing", async () => {
    const { store, advance, fs } = harness();
    const t = teammate();
    for (let i = 0; i < 3; i++) {
      await store.applyUpdate("d", t.type(999, `w${i} `));
      await advance(200);
    }
    expect(store.hotBridge("d")).not.toBeNull();
    // Frames every 200 ms: the egest debounce (real timers here, 300 ms) would
    // never get its pause.
    for (let i = 0; i < 12; i++) {
      await store.applyUpdate("d", t.type(999, `more${i} `));
      await advance(200);
      await new Promise((r) => setTimeout(r, 0));
    }
    await new Promise((r) => setTimeout(r, 20));
    const onDisk = fs.get("n.md") ?? "";
    // Within one second's worth of frames (5 of them) of the teammate's text.
    expect(onDisk.length).toBeGreaterThan(0);
    expect(t.text().startsWith(onDisk)).toBe(true);
    expect(t.text().length - onDisk.length).toBeLessThanOrEqual("more11 ".length * 5);
    await store.destroyAll();
  });

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`random typing, pauses and idle let-gos end with the teammate's text on disk and in the store (seed ${seed})`, async () => {
      let s = seed;
      const rnd = (n: number) => {
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
      };
      const { store, advance, fs, io } = harness();
      const t = teammate();
      for (let i = 0; i < 80; i++) {
        const r = rnd(10);
        const u = r < 7 ? t.type(rnd(200), String.fromCharCode(97 + rnd(26)).repeat(1 + rnd(4))) : r < 9 ? t.del(rnd(200), 1 + rnd(3)) : t.type(0, "\n");
        if (rnd(4) === 0) void store.applyUpdate("d", u); // frames can overlap
        else await store.applyUpdate("d", u);
        await advance([50, 300, 900, 2_500, 6_000][rnd(5)]);
        if (rnd(15) === 0) await store.release("d"); // the note opened and closed here
      }
      await store.release("d");
      await advance(STREAM_IDLE_MS + 1);
      await store.release("d");
      expect(fs.get("n.md")).toBe(t.text());
      expect(await persistedText(io)).toBe(t.text());
      await store.destroyAll();
    });
  }
});
