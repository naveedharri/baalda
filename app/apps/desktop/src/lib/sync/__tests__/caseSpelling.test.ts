import { describe, expect, it } from "vitest";
import { planSpellings } from "../caseSpelling";

const run = (
  folders: Array<[string, string, string]>,
  notes: Array<[string, string, string]>,
  agreed: Record<string, string> = {},
  refused: string[] = [],
) =>
  planSpellings({
    folders: folders.map(([id, disk, server]) => ({ id, disk, server })),
    notes: notes.map(([id, disk, server]) => ({ id, disk, server })),
    agreed: new Map(Object.entries(agreed)),
    refused: new Set(refused),
  });

describe("capitals-only renames: what must do NOTHING", () => {
  it("a folder two devices created as CaseF and casef never agreed: left alone, twice", () => {
    const first = run([["f1", "CaseF", "casef"]], [["d1", "CaseF/b.md", "casef/b.md"]]);
    expect(first.actions).toEqual([]);
    // the note's own name agrees, its parent does not: the note is recorded, the folder is not
    expect(first.agreed.get("f1")).toBeUndefined();
    const second = run([["f1", "CaseF", "casef"]], [["d1", "CaseF/b.md", "casef/b.md"]], Object.fromEntries(first.agreed));
    expect(second.actions).toEqual([]);
  });
  it("an old vault full of mismatches (the #98 / migration 023 shape) with no records: nothing", () => {
    const folders: Array<[string, string, string]> = [];
    const notes: Array<[string, string, string]> = [];
    for (let i = 0; i < 500; i++) {
      folders.push([`f${i}`, `Projects ${i}`, `projects ${i}`]);
      notes.push([`n${i}`, `Projects ${i}/Note.md`, `projects ${i}/note.md`]);
    }
    expect(run(folders, notes).actions).toEqual([]);
  });
  it("Unicode form only (NFD on disk, NFC on the server) is the same name: recorded, no action", () => {
    const nfd = "Cafe\u0301.md";
    const nfc = "Caf\u00e9.md";
    const r = run([], [["d1", nfd, nfc]], { d1: "Caf\u00e9.md" });
    expect(r.actions).toEqual([]);
    expect(r.agreed.get("d1")).toBe(nfc);
  });
  it("a real rename or a move is not a spelling change", () => {
    expect(run([], [["d1", "a/x.md", "a/y.md"]], { d1: "x.md" }).actions).toEqual([]);
    expect(run([], [["d1", "a/x.md", "b/X.md"]], { d1: "x.md" }).actions).toEqual([]);
  });
  it("both sides changed the capitals differently: left alone", () => {
    expect(run([], [["d1", "NOTE.md", "Note.md"]], { d1: "note.md" }).actions).toEqual([]);
  });
  it("a disk rename that failed this session is not tried on every pull", () => {
    expect(run([], [["d1", "note.md", "Note.md"]], { d1: "note.md" }, ["d1\u0000Note.md"]).actions).toEqual([]);
  });
  it("a push the server refused this session is not sent again", () => {
    expect(run([], [["d1", "Note.md", "note.md"]], { d1: "note.md" }, ["d1\u0000Note.md"]).actions).toEqual([]);
  });
});

describe("capitals-only renames: what travels", () => {
  it("renamed here: the note's new capitals go to the server, under the server's folder spelling", () => {
    const r = run([], [["d1", "CaseF/Note.md", "casef/note.md"]], { d1: "note.md" });
    expect(r.actions).toEqual([{ kind: "note", dir: "toServer", id: "d1", from: "casef/note.md", to: "casef/Note.md" }]);
  });
  it("renamed by a teammate: the disk follows, keeping this disk's folder spelling", () => {
    const r = run([], [["d1", "CaseF/note.md", "casef/Note.md"]], { d1: "note.md" });
    expect(r.actions).toEqual([{ kind: "note", dir: "toDisk", id: "d1", from: "CaseF/note.md", to: "CaseF/Note.md" }]);
  });
  it("folders go first, one depth per pass, and the notes wait for the next pass", () => {
    const r = run(
      [["f1", "Proj", "PROJ"], ["f2", "Proj/sub", "PROJ/SUB"]],
      [["d1", "Proj/sub/n.md", "PROJ/SUB/N.md"]],
      { f1: "Proj", f2: "sub", d1: "n.md" },
    );
    expect(r.actions).toEqual([{ kind: "folder", dir: "toDisk", id: "f1", from: "Proj", to: "PROJ" }]);
    expect(r.more).toBe(true);
    const r2 = run(
      [["f1", "PROJ", "PROJ"], ["f2", "PROJ/sub", "PROJ/SUB"]],
      [["d1", "PROJ/sub/n.md", "PROJ/SUB/N.md"]],
      Object.fromEntries(r.agreed),
    );
    expect(r2.actions).toEqual([{ kind: "folder", dir: "toDisk", id: "f2", from: "PROJ/sub", to: "PROJ/SUB" }]);
    const r3 = run([["f1", "PROJ", "PROJ"], ["f2", "PROJ/SUB", "PROJ/SUB"]], [["d1", "PROJ/SUB/n.md", "PROJ/SUB/N.md"]], Object.fromEntries(r2.agreed));
    expect(r3.actions).toEqual([{ kind: "note", dir: "toDisk", id: "d1", from: "PROJ/SUB/n.md", to: "PROJ/SUB/N.md" }]);
    expect(r3.more).toBe(false);
  });
  it("no record: neither direction, whatever the spellings", () => {
    expect(run([], [["d1", "F/note.md", "F/Note.md"]]).actions).toEqual([]);
    expect(run([], [["d1", "F/Note.md", "F/note.md"]]).actions).toEqual([]);
  });
  it("settles: after the action both sides agree and the next pass does nothing", () => {
    const r = run([], [["d1", "Note.md", "Note.md"]], { d1: "note.md" });
    expect(r.actions).toEqual([]);
    expect(r.agreed.get("d1")).toBe("Note.md");
  });
});
