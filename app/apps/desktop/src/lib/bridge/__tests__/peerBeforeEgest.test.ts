// A teammate's edit reaches the doc; before the 300 ms egest writes it out, an
// external writer (an AI, a script, another editor) saves the file it read a
// moment earlier, plus its own line. If the ingest wins that race and diffs the
// file against the LIVE doc, the teammate's line reads as a local deletion and
// is sent to everyone. The file's base is what this bridge last saw on disk.

import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NoteBridge } from "../noteBridge";
import { makeHarness } from "./helpers";

const PATH = "note.md";
const SEED = "# shared\n";

/** A peer's update appending `line` to the bridge's current text. */
function peerAppend(bridge: NoteBridge, line: string): Uint8Array {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(bridge.doc));
  const before = Y.encodeStateVector(peer);
  const t = peer.getText("content");
  t.insert(t.length, line);
  const u = Y.encodeStateAsUpdate(peer, before);
  peer.destroy();
  return u;
}

describe("a write whose doc moved while it hashed", () => {
  it("keeps the base it wrote, so a later refused write merges three-way", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      const bridge = await NoteBridge.open(io, { docId: "doc-h1", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      // A second teammate update lands while the first write hashes its bytes.
      const sha = io.sha256.bind(io);
      let armed = true;
      io.sha256 = async (text: string) => {
        if (armed && text.includes("t1") && !text.includes("t2")) {
          armed = false;
          bridge.applyRemote(peerAppend(bridge, "t2\n"));
        }
        return sha(text);
      };
      bridge.applyRemote(peerAppend(bridge, "t1\n"));
      await vi.advanceTimersByTimeAsync(300); // writes SEED + t1
      expect(fs.get(PATH)).toBe(SEED + "t1\n");
      // An AI edits that file before the t2 write.
      fs.externalWrite(PATH, SEED + "t1\nexternal\n");
      await vi.advanceTimersByTimeAsync(300); // refused: merged instead
      await vi.advanceTimersByTimeAsync(1000);
      const lines = bridge.serialize().split("\n").filter(Boolean).sort();
      expect(lines).toEqual(["# shared", "external", "t1", "t2"]);
      expect(fs.get(PATH)).toBe(bridge.serialize());
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a write held for a folder swap check", () => {
  it("waits for the hold, then writes", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held = false;
      io.writeHold = () => (held ? gate : null);
      const bridge = await NoteBridge.open(io, { docId: "doc-w1", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      held = true;
      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(fs.get(PATH)).toBe(SEED);
      held = false;
      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(fs.get(PATH)).toBe(SEED + "teammate\n");
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a bridge let go during the hold writes nothing, and merges nothing in", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held = false;
      io.writeHold = () => (held ? gate : null);
      const bridge = await NoteBridge.open(io, { docId: "doc-w2", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      held = true;
      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      await vi.advanceTimersByTimeAsync(400);
      // The swap put the other folder's same-named note here.
      fs.externalWrite(PATH, "the OTHER note\n");
      bridge.cancelEgest();
      bridge.destroy();
      release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fs.get(PATH)).toBe("the OTHER note\n");
      expect(bridge.serialize()).toBe(SEED + "teammate\n");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a bridge let go right after a refused write", () => {
  it("settle merges the newer file and writes the result before it goes", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      const bridge = await NoteBridge.open(io, { docId: "doc-s1", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      // Someone writes the file; no watcher event has reached the bridge yet.
      fs.externalWrite(PATH, SEED + "external\n");
      await bridge.settle();
      bridge.destroy();
      const lines = fs.get(PATH)!.split("\n").filter(Boolean).sort();
      expect(lines).toEqual(["# shared", "external", "teammate"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a teammate's edit that has not reached the file yet", () => {
  it("survives an external write based on the older file", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      const bridge = await NoteBridge.open(io, { docId: "doc-1", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      expect(bridge.serialize()).toBe(SEED);

      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      // The external writer read SEED before the egest; it writes now.
      fs.externalWrite(PATH, SEED + "external\n");
      bridge.ingest();
      await vi.advanceTimersByTimeAsync(150); // the ingest fires first
      await vi.advanceTimersByTimeAsync(1000);

      const text = bridge.serialize();
      expect(text).toContain("teammate\n");
      expect(text).toContain("external\n");
      expect(fs.get(PATH)).toBe(text);
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an editor edit not yet written out survives it too", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      const bridge = await NoteBridge.open(io, { docId: "doc-2", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      bridge.edit((t) => t.insert(0, "typed "));
      fs.externalWrite(PATH, SEED + "external\n");
      bridge.ingest();
      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(1000);
      const text = bridge.serialize();
      expect(text).toBe("typed # shared\nexternal\n");
      expect(fs.get(PATH)).toBe(text);
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a line the external writer really deleted stays deleted", async () => {
    vi.useFakeTimers();
    try {
      const base = "a\nb\n";
      const { io, fs } = makeHarness({ [PATH]: base });
      const bridge = await NoteBridge.open(io, { docId: "doc-4", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      fs.externalWrite(PATH, "a\n");
      bridge.ingest();
      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(1000);
      expect(bridge.serialize()).toBe("a\nteammate\n");
      expect(fs.get(PATH)).toBe("a\nteammate\n");
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a whole-file rewrite keeps the teammate's line and its recovery snapshot", async () => {
    vi.useFakeTimers();
    try {
      const base = "one\ntwo\nthree\nfour\n";
      const { io, fs } = makeHarness({ [PATH]: base });
      const bridge = await NoteBridge.open(io, { docId: "doc-5", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      const snaps = vi.spyOn(io.persistence, "saveSnapshot");
      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      fs.externalWrite(PATH, "completely rewritten by an AI\n");
      bridge.ingest();
      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(1000);
      expect(snaps).toHaveBeenCalled();
      expect(bridge.serialize()).toBe("completely rewritten by an AI\nteammate\n");
      expect(fs.get(PATH)).toBe(bridge.serialize());
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a file that already holds the teammate's line is not merged twice", async () => {
    vi.useFakeTimers();
    try {
      const { io, fs } = makeHarness({ [PATH]: SEED });
      const bridge = await NoteBridge.open(io, { docId: "doc-3", path: PATH });
      await vi.advanceTimersByTimeAsync(400);
      bridge.applyRemote(peerAppend(bridge, "teammate\n"));
      // Another writer put the teammate's text on disk, plus a line of its own.
      fs.externalWrite(PATH, SEED + "teammate\nexternal\n");
      bridge.ingest();
      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(1000);
      // Once each; two inserts at the same spot are ordered by the CRDT.
      const lines = bridge.serialize().split("\n").filter(Boolean).sort();
      expect(lines).toEqual(["# shared", "external", "teammate"]);
      expect(fs.get(PATH)).toBe(bridge.serialize());
      bridge.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
