import { describe, expect, it } from "vitest";
import { parseServerControl } from "../vaultProtocol";

// #262 / #260: the two frames the server added so the desktop stops pulling
// the whole registry per stamped note and stops polling the Activity feed.
describe("parseServerControl — meta registry + activity frames", () => {
  it("keeps the meta flag on a stamp-only registry frame", () => {
    expect(parseServerControl(JSON.stringify({ t: "registry", meta: true }))).toEqual({
      t: "registry",
      meta: true,
    });
  });

  it("takes the stamps a meta frame carries, all or none", () => {
    const at = "2026-08-11T10:00:00.000Z";
    const frame = (edits: unknown) => parseServerControl(JSON.stringify({ t: "registry", meta: true, edits }));
    expect(frame([{ docId: "a", by: "u1", name: "Ada", at }, { docId: "b", by: null, name: null, at }])).toEqual({
      t: "registry",
      meta: true,
      edits: [
        { docId: "a", userId: "u1", name: "Ada", at },
        { docId: "b", userId: null, name: null, at },
      ],
    });
    // Anything unreadable: the bare frame, which asks for the listing.
    for (const bad of [[], "x", [{ docId: "a", by: "u1", name: "Ada" }], [{ docId: "a", by: 3, name: null, at }], [{ docId: "a", by: null, name: null, at: "soon" }], [null]]) {
      expect(frame(bad)).toEqual({ t: "registry", meta: true });
    }
  });

  it("a plain registry frame (and any non-true meta) stays structural", () => {
    expect(parseServerControl(JSON.stringify({ t: "registry" }))).toEqual({ t: "registry" });
    expect(parseServerControl(JSON.stringify({ t: "registry", meta: "yes" }))).toEqual({ t: "registry" });
  });

  it("keeps reauth's readableChanged flag only when it is true", () => {
    expect(parseServerControl(JSON.stringify({ t: "reauth", readableChanged: true }))).toEqual({ t: "reauth", readableChanged: true });
    expect(parseServerControl(JSON.stringify({ t: "reauth", readableChanged: 1 }))).toEqual({ t: "reauth" });
    expect(parseServerControl(JSON.stringify({ t: "reauth" }))).toEqual({ t: "reauth" });
  });

  it("parses the activity frame", () => {
    expect(parseServerControl(JSON.stringify({ t: "activity" }))).toEqual({ t: "activity" });
  });

  // #306: a vault rename / icon change from another member.
  it("parses the org frame, keeping only well-typed fields", () => {
    expect(parseServerControl(JSON.stringify({ t: "org", name: "Team", logo: null }))).toEqual({
      t: "org",
      name: "Team",
      logo: null,
    });
    expect(parseServerControl(JSON.stringify({ t: "org", name: 3, logo: 4 }))).toEqual({ t: "org" });
  });
});
