// On Windows a note's file can be held open by another program (a virus scan,
// a cloud drive, an editor). A teammate's change that arrives then cannot be
// written into it. The bridge that tried retries only while it lives, and a
// background or just-closed note's bridge goes away at once: the file stayed
// behind the note until its next change. Now the store asks again, a bounded
// number of times, and clears the save warning once the write lands.

import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BridgeManager, reportSaveFailure, reportSaveRecovered } from "../../bridge/adapter";
import { clearToasts, getToasts } from "../../toast";
import { NoteBridge } from "../../bridge/noteBridge";
import { makeHarness, sha256Hex } from "../../bridge/__tests__/helpers";
import { LAG_RETRY_BASE_MS, LAG_RETRY_MAX_MS, LAG_RETRY_TRIES, VaultDocStore } from "../vaultDocStore";

const LOCKED = "The process cannot access the file because it is being used by another process. (os error 32)";
const stateOf = (d: Y.Doc) => Y.encodeStateAsUpdate(d);
const settle = () => new Promise((r) => setTimeout(r, 50));

type Timer = { fn: () => void; ms: number; live: boolean };
const RETRY_DELAYS = new Set(
  Array.from({ length: LAG_RETRY_TRIES }, (_, i) => Math.min(LAG_RETRY_MAX_MS, LAG_RETRY_BASE_MS * 2 ** i)),
);

async function setup() {
  const { io, fs, persistence } = makeHarness({ "a.md": "uno\n" });
  persistence.diskBases.set("n", sha256Hex("uno\n"));
  let locked = false;
  const write = io.writeFileAtomic.bind(io);
  io.writeFileAtomic = (async (...args: Parameters<typeof io.writeFileAtomic>) => {
    if (locked) throw new Error(LOCKED);
    return write(...args);
  }) as typeof io.writeFileAtomic;
  const failed = vi.fn();
  const recovered = vi.fn();
  io.onWriteFailed = failed;
  io.onWriteRecovered = recovered;
  const timers: Timer[] = [];
  let clock = 1_000_000;
  let held = false;
  const store = new VaultDocStore({
    io,
    resolvePath: (id) => (id === "n" ? "a.md" : null),
    holdUpdates: () => held,
    now: () => clock,
    setTimeoutImpl: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutImpl: (h) => {
      (h as unknown as Timer).live = false;
    },
  });
  const server = new Y.Doc();
  server.getText("content").insert(0, "uno\n");
  await store.applyUpdate("n", stateOf(server));
  await settle();
  expect(fs.get("a.md")).toBe("uno\n");
  // The next change comes a minute later: a cold apply of its own, no stream.
  clock += 60_000;
  const change = async (text: string) => {
    server.getText("content").insert(0, text);
    await store.applyUpdate("n", stateOf(server));
    await settle();
  };
  /** The store's live write retries (its other timers use other delays). */
  const retries = () => timers.filter((t) => t.live && RETRY_DELAYS.has(t.ms));
  const fire = async (t: Timer) => {
    t.live = false;
    t.fn();
    await settle();
  };
  return {
    io,
    fs,
    store,
    change,
    hold: (v: boolean) => {
      held = v;
    },
    retries,
    fire,
    failed,
    recovered,
    lock: (v: boolean) => {
      locked = v;
    },
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe("a teammate's change the OS refused to write into the note's file", () => {
  it("is written once the file is free, and the save warning clears", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    expect(h.fs.get("a.md")).toBe("uno\n");
    expect(h.failed).toHaveBeenCalled();
    let r = h.retries();
    expect(r.map((t) => t.ms)).toEqual([LAG_RETRY_BASE_MS]);

    // Still held at the first retry: asked again, a little later.
    await h.fire(r[0]!);
    r = h.retries();
    expect(r.map((t) => t.ms)).toEqual([LAG_RETRY_BASE_MS * 2]);
    expect(h.fs.get("a.md")).toBe("uno\n");

    h.lock(false);
    await h.fire(r[0]!);
    expect(h.fs.get("a.md")).toBe("dos\nuno\n");
    expect(h.recovered).toHaveBeenCalledWith("a.md");
    expect(h.retries()).toEqual([]);
    await h.store.destroyAll();
  });

  it("is asked a bounded number of times, the wait doubling up to its cap", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    const delays: number[] = [];
    for (;;) {
      const r = h.retries();
      if (r.length === 0) break;
      expect(r).toHaveLength(1);
      delays.push(r[0]!.ms);
      await h.fire(r[0]!);
    }
    expect(delays).toHaveLength(LAG_RETRY_TRIES);
    expect(delays[0]).toBe(LAG_RETRY_BASE_MS);
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBe(Math.min(LAG_RETRY_MAX_MS, delays[i - 1]! * 2));
    expect(delays[delays.length - 1]).toBe(LAG_RETRY_MAX_MS);
    expect(h.recovered).not.toHaveBeenCalled();
    await h.store.destroyAll();
  }, 20_000);

  it("is not asked again once the note is taken away", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    expect(h.retries()).toHaveLength(1);
    h.store.drop("n");
    expect(h.retries()).toEqual([]);
    await h.store.destroyAll();
  });

  it("nor after the store is torn down", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    expect(h.retries()).toHaveLength(1);
    await h.store.destroyAll();
    expect(h.retries()).toEqual([]);
  });

  it("a note kept in memory by a run of changes, let go while its file is held, is written once free", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    h.tick(500);
    // The next change within the stream window: the note stays resident, and
    // that bridge retries its own writes, so the store's retry stands down.
    await h.change("tres\n");
    expect(h.retries()).toEqual([]);
    // Let go (the stream went quiet, or the registry released it) still held.
    await h.store.release("n");
    await settle();
    const r = h.retries();
    expect(r.map((t) => t.ms)).toEqual([LAG_RETRY_BASE_MS]);
    h.lock(false);
    await h.fire(r[0]!);
    expect(h.fs.get("a.md")).toBe("tres\ndos\nuno\n");
    expect(h.recovered).toHaveBeenCalledWith("a.md");
    await h.store.destroyAll();
  });

  it("a file someone edited meanwhile is left to the watcher, never written over", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    h.lock(false);
    h.fs.externalWrite("a.md", "uno\nescrito a mano\n");
    await h.fire(h.retries()[0]!);
    expect(h.fs.get("a.md")).toBe("uno\nescrito a mano\n");
    expect(h.retries()).toEqual([]);
    await h.store.destroyAll();
  });
});

describe("what the person sees", () => {
  it("the 'Couldn't save' notice shows while the file is held and gives way to 'Saved' once it lands", async () => {
    clearToasts();
    const h = await setup();
    h.io.onWriteFailed = reportSaveFailure;
    h.io.onWriteRecovered = reportSaveRecovered;
    h.lock(true);
    await h.change("dos\n");
    const failing = getToasts().filter((t) => t.text.startsWith("Couldn't save \"a.md\""));
    expect(failing).toHaveLength(1);
    expect(failing[0]!.tone).toBe("error");
    // Asked again while still held: no second notice.
    await h.fire(h.retries()[0]!);
    expect(getToasts().filter((t) => t.text.startsWith("Couldn't save"))).toHaveLength(1);
    h.lock(false);
    await h.fire(h.retries()[0]!);
    expect(getToasts().some((t) => t.text.startsWith("Couldn't save"))).toBe(false);
    expect(getToasts().map((t) => t.text)).toContain('Saved "a.md"');
    // A later refusal on the same note warns again (the old one no longer stands in its way).
    h.tick(60_000);
    h.lock(true);
    await h.change("tres\n");
    expect(getToasts().filter((t) => t.text.startsWith("Couldn't save \"a.md\""))).toHaveLength(1);
    await h.store.destroyAll();
    clearToasts();
  });
});

describe("a refused write asked again", () => {
  it("writes nothing while the note's updates are held (a folder swap being checked), then lands", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    h.lock(false);
    // A swap check started: the path may stop being this note's.
    h.hold(true);
    await h.fire(h.retries()[0]!);
    expect(h.fs.get("a.md")).toBe("uno\n");
    const r = h.retries();
    expect(r).toHaveLength(1);
    h.hold(false);
    await h.fire(r[0]!);
    expect(h.fs.get("a.md")).toBe("dos\nuno\n");
    await h.store.destroyAll();
  });

  it("never opens a second bridge beside a resident still being opened", async () => {
    const h = await setup();
    h.lock(true);
    await h.change("dos\n");
    h.lock(false);
    const open = vi.spyOn(NoteBridge, "open");
    try {
      const promoting = h.store.promote("n", "a.md");
      const catching = h.store.catchUp("n");
      await Promise.all([promoting, catching]);
      expect(open).toHaveBeenCalledTimes(1);
      expect(h.retries()).toEqual([]);
    } finally {
      open.mockRestore();
    }
    await h.store.destroyAll();
  });

  it("the open note's refused last write, handed to the store, lands once the file is free", async () => {
    const h = await setup();
    // The editor's own bridge on the note (not the store's).
    const editor = await NoteBridge.open(h.io, { docId: "n", path: "a.md" });
    h.lock(true);
    editor.text.insert(0, "tecleado\n");
    await editor.flushEgest();
    expect(editor.pendingWriteFailures).toBeGreaterThan(0);
    await editor.whenPersisted();
    editor.destroy();
    expect(h.fs.get("a.md")).toBe("uno\n");
    h.store.writeRefused("n", "a.md");
    const r = h.retries();
    expect(r.map((t) => t.ms)).toEqual([LAG_RETRY_BASE_MS]);
    h.lock(false);
    await h.fire(r[0]!);
    expect(h.fs.get("a.md")).toBe("tecleado\nuno\n");
    expect(h.recovered).toHaveBeenCalledWith("a.md");
    await h.store.destroyAll();
  });
});

describe("the open note closed while its file is held", () => {
  async function open() {
    const h = makeHarness({ "a.md": "uno\n" });
    let locked = false;
    const write = h.io.writeFileAtomic.bind(h.io);
    h.io.writeFileAtomic = (async (...args: Parameters<typeof h.io.writeFileAtomic>) => {
      if (locked) throw new Error(LOCKED);
      return write(...args);
    }) as typeof h.io.writeFileAtomic;
    const manager = new BridgeManager(h.io);
    const left = vi.fn();
    manager.onFileLeftBehind = left;
    const bridge = await manager.openNote("a.md", "n", { seedFromFile: true });
    return { manager, bridge, left, lock: (v: boolean) => (locked = v) };
  }

  it("is handed on, so the background store writes it once it can", async () => {
    const o = await open();
    o.lock(true);
    o.bridge.text.insert(0, "tecleado\n");
    await o.manager.closeCurrent();
    expect(o.left).toHaveBeenCalledTimes(1);
    expect(o.left).toHaveBeenCalledWith({ docId: "n", path: "a.md" });
  });

  it("a close whose write landed hands nothing on", async () => {
    const o = await open();
    o.bridge.text.insert(0, "tecleado\n");
    await o.manager.closeCurrent();
    expect(o.left).not.toHaveBeenCalled();
  });

  it("switching to another note hands it on too", async () => {
    const o = await open();
    o.lock(true);
    o.bridge.text.insert(0, "tecleado\n");
    o.lock(true);
    await o.manager.openNote("b.md", "m", { seedFromFile: true }).catch(() => null);
    expect(o.left).toHaveBeenCalledWith({ docId: "n", path: "a.md" });
  });
});
