import { describe, expect, it, vi } from "vitest";
import { pathKey } from "../../pathIdentity";
import { findFolderRings, findFolderSwaps } from "../folderSwap";

const A = { id: "fa", path: "A" };
const Bf = { id: "fb", path: "B" };
const fileShas = (files: Record<string, string>) => new Map(Object.entries(files).map(([p, sha]) => [pathKey(p), sha]));
const run = (notes: Array<[string, string]>, now: Record<string, string>, folders = [A, Bf]) =>
  findFolderSwaps({ folders, notes: notes.map(([docId, relPath]) => ({ docId, relPath })), indexPathOf: (id) => now[id] });

describe("findFolderSwaps", () => {
  it("two folders that traded names, same-named notes included, are one swap", () => {
    const pairs = run(
      [["a1", "A/readme.md"], ["a2", "A/x/deep.md"], ["b1", "B/readme.md"]],
      { a1: "B/readme.md", a2: "B/x/deep.md", b1: "A/readme.md" },
    );
    expect(pairs).toEqual([{ a: A, b: Bf }]);
  });
  it("notes that stayed home are no swap", () => {
    expect(run([["a1", "A/n.md"], ["b1", "B/m.md"]], { a1: "A/n.md", b1: "B/m.md" })).toEqual([]);
  });
  it("one folder's notes moved into the other, but not back: not a swap", () => {
    expect(run([["a1", "A/n.md"], ["b1", "B/m.md"]], { a1: "B/n.md", b1: "B/m.md" })).toEqual([]);
  });
  it("too little evidence (one of three moved) is not a swap", () => {
    expect(run(
      [["a1", "A/1.md"], ["a2", "A/2.md"], ["a3", "A/3.md"], ["b1", "B/m.md"]],
      { a1: "B/1.md", a2: "A/2.md", a3: "A/3.md", b1: "A/m.md" },
    )).toEqual([]);
  });
  it("no index answer (identity unsupported) is never a swap", () => {
    expect(run([["a1", "A/n.md"], ["b1", "B/m.md"]], {})).toEqual([]);
  });
  it("reads only a bounded number of paths per note when many folders share a template", () => {
    const folders = Array.from({ length: 128 }, (_, i) => ({ path: `F${i}`, id: `f${i}` }));
    let pathReads = 0;
    const notes = folders.map(({ path, id }) => ({
      docId: id,
      get relPath() {
        pathReads++;
        return path + "/template.md";
      },
    }));
    const hashes = new Map(folders.map(({ path }) => [pathKey(path + "/template.md"), "same"]));
    const lookups = vi.spyOn(hashes, "get");
    expect(findFolderRings({ folders, notes, indexPathOf: () => undefined, baseOf: () => "same", fileShas: hashes })).toEqual([]);
    // Count work, not milliseconds. The previous whole-vault scans grew
    // with folders × notes even when every template was still at home.
    expect(pathReads).toBeLessThan(notes.length * 8);
    expect(lookups.mock.calls.length).toBeLessThan(notes.length * 8);
  });
  it("breaks tied content votes in folder order even when the evidence rows arrive in reverse", () => {
    const C = { id: "fc", path: "C" };
    const hashes = fileShas({ "C/deep/n.md": "a", "b/Deep/N.md": "a", "A/deep/n.md": "b" });
    const rings = findFolderRings({
      folders: [A, Bf, C],
      notes: [{ docId: "a", relPath: "A/deep/n.md" }, { docId: "b", relPath: "B/deep/n.md" }],
      indexPathOf: () => undefined,
      baseOf: (id) => id,
      fileShas: hashes,
    });
    expect(rings).toEqual([[A, Bf]]);
  });
  it("a swapped parent's sub-folders are not swapped again", () => {
    const folders = [A, Bf, { id: "fas", path: "A/Sub" }, { id: "fbs", path: "B/Sub" }];
    const pairs = run(
      [["a1", "A/Sub/n.md"], ["b1", "B/Sub/m.md"]],
      { a1: "B/Sub/n.md", b1: "A/Sub/m.md" },
      folders,
    );
    expect(pairs).toEqual([{ a: A, b: Bf }]);
  });
  it("notes named alike in both folders are told apart by their bytes", () => {
    const sha: Record<string, string> = { "A/readme.md": "beta", "B/readme.md": "alpha", "A/onlyb.md": "b2", "B/onlya.md": "a2" };
    const base: Record<string, string> = { ra: "alpha", rb: "beta", oa: "a2", ob: "b2" };
    const index: Record<string, string> = { ra: "A/readme.md", rb: "B/readme.md", oa: "B/onlya.md", ob: "A/onlyb.md" };
    const pairs = findFolderSwaps({
      folders: [{ id: "fa", path: "A" }, { id: "fb", path: "B" }],
      notes: [
        { relPath: "A/readme.md", docId: "ra" },
        { relPath: "A/onlya.md", docId: "oa" },
        { relPath: "B/readme.md", docId: "rb" },
        { relPath: "B/onlyb.md", docId: "ob" },
      ],
      indexPathOf: (id) => index[id],
      baseOf: (id) => base[id],
      fileShas: fileShas(sha),
    });
    expect(pairs.map((p) => [p.a.id, p.b.id].sort())).toEqual([["fa", "fb"]]);
  });
  it("twins with equal bytes, or a note edited in place, are no swap", () => {
    const sha: Record<string, string> = { "A/readme.md": "same", "B/readme.md": "same", "A/x.md": "edited", "B/y.md": "y" };
    const pairs = findFolderSwaps({
      folders: [{ id: "fa", path: "A" }, { id: "fb", path: "B" }],
      notes: [
        { relPath: "A/readme.md", docId: "ra" },
        { relPath: "B/readme.md", docId: "rb" },
        { relPath: "A/x.md", docId: "x" },
        { relPath: "B/y.md", docId: "y" },
      ],
      indexPathOf: (id) => ({ ra: "A/readme.md", rb: "B/readme.md", x: "A/x.md", y: "B/y.md" } as Record<string, string>)[id],
      baseOf: (id) => ({ ra: "same", rb: "same", x: "orig", y: "y" } as Record<string, string>)[id],
      fileShas: fileShas(sha),
    });
    expect(pairs).toEqual([]);
  });
  it("equal bytes in a third folder (a template) don't hide the swap", () => {
    const sha: Record<string, string> = { "A/readme.md": "beta", "B/readme.md": "alpha", "C/readme.md": "alpha", "A/onlyb.md": "b2", "B/onlya.md": "a2" };
    const pairs = findFolderSwaps({
      folders: [{ id: "fa", path: "A" }, { id: "fb", path: "B" }, { id: "fc", path: "C" }],
      notes: [
        { relPath: "A/readme.md", docId: "ra" },
        { relPath: "A/onlya.md", docId: "oa" },
        { relPath: "B/readme.md", docId: "rb" },
        { relPath: "B/onlyb.md", docId: "ob" },
        { relPath: "C/readme.md", docId: "rc" },
      ],
      indexPathOf: (id) => ({ ra: "A/readme.md", rb: "B/readme.md", rc: "C/readme.md", oa: "B/onlya.md", ob: "A/onlyb.md" } as Record<string, string>)[id],
      baseOf: (id) => ({ ra: "alpha", rb: "beta", rc: "alpha", oa: "a2", ob: "b2" } as Record<string, string>)[id],
      fileShas: fileShas(sha),
    });
    expect(pairs.map((p) => [p.a.id, p.b.id].sort())).toEqual([["fa", "fb"]]);
  });
  it("three folders rotated (A→B, B→C, C→A) are one ring, same-named notes included", () => {
    // After the rotation: A's notes sit under B, B's under C, C's under A.
    const sha: Record<string, string> = { "A/readme.md": "c", "B/readme.md": "a", "C/readme.md": "b" };
    const rings = findFolderRings({
      folders: [{ id: "fa", path: "A" }, { id: "fb", path: "B" }, { id: "fc", path: "C" }],
      notes: [
        { relPath: "A/readme.md", docId: "ra" },
        { relPath: "A/na.md", docId: "na" },
        { relPath: "B/readme.md", docId: "rb" },
        { relPath: "B/nb.md", docId: "nb" },
        { relPath: "C/readme.md", docId: "rc" },
        { relPath: "C/nc.md", docId: "nc" },
      ],
      indexPathOf: (id) => ({ ra: "A/readme.md", rb: "B/readme.md", rc: "C/readme.md", na: "B/na.md", nb: "C/nb.md", nc: "A/nc.md" } as Record<string, string>)[id],
      baseOf: (id) => ({ ra: "a", rb: "b", rc: "c" } as Record<string, string>)[id],
      fileShas: fileShas(sha),
    });
    expect(rings.map((r) => r.map((f) => f.id))).toEqual([["fa", "fb", "fc"]]);
  });
});
