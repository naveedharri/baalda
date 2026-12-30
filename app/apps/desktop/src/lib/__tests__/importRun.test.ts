import { describe, expect, it } from "vitest";
import { importProgressText, importResult } from "../importRun";

const s = { imported: [], files: 3, skipped: 0, failed: [], total: 3, missingBytes: null, stopped: null };
const GB = 1024 ** 3;

describe("what an import says", () => {
  it("while it copies", () => {
    const p = { files: 11, total: 1000, bytes: 34 * GB, totalBytes: 1000 * GB, waiting: null };
    expect(importProgressText(p)).toBe("Copying 12 of 1,000 files. 34 GB of 1000 GB.");
    expect(importProgressText({ ...p, waiting: "drive" })).toContain("Connect the drive again");
    expect(importProgressText({ ...p, waiting: "space" })).toContain("This computer is full");
  });

  it("at the end", () => {
    expect(importResult(s)).toEqual({ text: "Imported 3 files", tone: "success" });
    expect(importResult({ ...s, skipped: 2 })?.text).toBe("Imported 3 files · 2 skipped");
    expect(importResult({ ...s, stopped: "paused" })).toBeNull();
    expect(importResult({ ...s, stopped: "cancelled", total: 10 })?.text).toBe("Stopped. 3 of 10 files were copied.");
    expect(importResult({ ...s, files: 0, missingBytes: 640 * GB })?.text).toBe(
      "Not enough space on this computer. 640 GB more is needed. Nothing was copied.",
    );
  });

  it("names the files that only this computer will have", () => {
    const unsynced = ["Srv/a.service", "Srv/a.timer", "Srv/b.skill", "Srv/LICENSE"];
    const said = importResult({ ...s, files: 40, unsynced })!;
    expect(said.text).toBe(
      "Imported 40 files. 4 are of a type Baalda doesn't show or share: a.service, a.timer, b.skill and 1 more. They stay in the folder on this computer only.",
    );
    expect(said.list!.split("\n")).toEqual(unsynced);
    expect(importResult({ ...s, unsynced: ["LICENSE"] })!.text).toContain("1 is of a type");
  });

  it("names what was not copied, and offers the whole list when it is long", () => {
    const failed = ["a", "b", "c", "d"].map((n) => ({ name: `${n}.mp4`, reason: "it is no longer there" }));
    const few = importResult({ ...s, skipped: 1, failed: failed.slice(0, 1) })!;
    expect(few.text).toBe("Imported 3 files. Not copied: a.mp4 (it is no longer there).");
    expect(few.list).toBeUndefined();
    const many = importResult({ ...s, skipped: 4, failed })!;
    expect(many.text).toContain(" and 1 more.");
    expect(many.list!.split("\n")).toHaveLength(4);
  });
});
