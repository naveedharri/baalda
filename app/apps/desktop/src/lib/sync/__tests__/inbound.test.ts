import { describe, expect, it } from "vitest";
import { isSafeFolderPath, isSafeNotePath, planInbound } from "../inbound";

/**
 * `planInbound` decides whether to move or delete files on someone's disk, so it
 * is written as a pure function and tested as a table. Every rule gets a case,
 * and the ones that matter most get their own names:
 *   - a note the server RENAMED must move, not duplicate;
 *   - a note that left the listing (access revoked) must be removed, because a
 *     revocation that leaves a readable copy behind is cosmetic;
 *   - …unless the server didn't answer about deletions, where absence proves
 *     nothing and the file must be left alone.
 */

const empty = {
  server: new Map<string, string>(),
  // Nullable on purpose: `null` means "the server didn't answer", which several
  // cases below rely on being distinguishable from an empty set.
  tombstones: new Set<string>() as Set<string> | null,
  baseline: new Map<string, string>(),
  local: new Map<string, string>(),
  serverFolders: new Set<string>(),
  localFolders: new Set<string>(),
  folderTombstones: new Set<string>() as Set<string> | null,
  localFolderIds: new Map<string, string>(),
  serverFolderIds: new Map<string, string>(),
  // Default OFF: every case below that removes anything has to say so
  // explicitly, so the conservative path stays the one under test by default.
  authoritative: false,
  // The docs the server NAMED on `ready.revoked`, when it named any. Undefined
  // by default, which is the live `reauth` path: authority with no list.
  authoritativeRevoked: undefined as ReadonlySet<string> | undefined,
  // Tree binaries: doc_id → path, the registry's `files` map inverted. Empty by
  // default — a vault of pure notes plans exactly as it always did.
  localFiles: new Map<string, string>(),
  // Legacy authorship metadata. Empty by default; compatibility cases opt in.
  authoredByMe: new Set<string>() as ReadonlySet<string>,
};

function plan(over: Partial<typeof empty>) {
  return planInbound({ ...empty, ...over });
}

describe("planInbound — folders", () => {
  it("creates a folder that exists only on the server", () => {
    // The reported bug: `create_folder` over MCP always makes an EMPTY folder, and
    // nothing in the client ever created a local folder except the user's own
    // right-click — so an AI-created folder was invisible on every device forever.
    const p = plan({ serverFolders: new Set(["Ideas"]) });
    expect(p.createFolders).toEqual(["Ideas"]);
  });

  it("creates parents before children", () => {
    const p = plan({ serverFolders: new Set(["A/B/C", "A", "A/B"]) });
    expect(p.createFolders).toEqual(["A", "A/B", "A/B/C"]);
  });

  it("is a no-op for folders that already exist locally", () => {
    const p = plan({
      serverFolders: new Set(["Ideas"]),
      localFolders: new Set(["Ideas"]),
    });
    expect(p.createFolders).toEqual([]);
  });

  it("never deletes a local folder the server merely no longer lists", () => {
    // The folder listing is permission-filtered, so "absent" alone is
    // irreducibly ambiguous for a folder we never recorded a server id for: it
    // could be a brand-new local folder. Only an id WE recorded (see the
    // revocation cases below) or a tombstone lets the plan act.
    const p = plan({ localFolders: new Set(["Gone"]) });
    expect(p).toMatchObject({ createFolders: [], removeFolders: [], trash: [], renames: [] });
  });

  it("removes a recorded folder that left the listing without a tombstone — access revoked", () => {
    // THE leftover-folder bug: an admin made "Getting Started" private. Its
    // notes left as `revoked`, but the folder was neither tombstoned nor moved,
    // so the emptied directory stayed in the teammate's sidebar forever.
    const p = plan({
      localFolders: new Set(["Getting Started", "Getting Started/Deep", "Concepts"]),
      localFolderIds: new Map([
        ["Getting Started", "f-gs"],
        ["Getting Started/Deep", "f-deep"],
        ["Concepts", "f-c"],
      ]),
      serverFolders: new Set(["Concepts"]),
      serverFolderIds: new Map([["f-c", "Concepts"]]),
    });
    // Children first, so the subtree unwinds bottom-up.
    expect(p.removeFolders).toEqual(["Getting Started/Deep", "Getting Started"]);
    expect(p.rejected).toEqual([]);
  });

  it("leaves a revoked folder alone when the server did not answer about folder deletions", () => {
    // `null` tombstones = "I don't know" — a truncated listing looks exactly
    // like a mass revoke, and the safe reading of absence is then nothing.
    const p = plan({
      localFolders: new Set(["Getting Started"]),
      localFolderIds: new Map([["Getting Started", "f-gs"]]),
      folderTombstones: null,
    });
    expect(p.removeFolders).toEqual([]);
  });

  it("does not read a revoked folder as revoked once the server re-created its path", () => {
    // Someone made a NEW "Getting Started" (fresh id) after ours went private:
    // the directory on disk is now that folder's, and the outbound half adopts it.
    const p = plan({
      localFolders: new Set(["Getting Started"]),
      localFolderIds: new Map([["Getting Started", "f-old"]]),
      serverFolders: new Set(["Getting Started"]),
      serverFolderIds: new Map([["f-new", "Getting Started"]]),
    });
    expect(p.removeFolders).toEqual([]);
  });

  it("refuses a mass folder revocation past the safety limit, and reports every one", () => {
    const localFolders = new Set<string>();
    const localFolderIds = new Map<string, string>();
    for (let i = 0; i < 21; i++) {
      localFolders.add(`F${i}`);
      localFolderIds.set(`F${i}`, `f${i}`);
    }
    const p = plan({ localFolders, localFolderIds });
    expect(p.removeFolders).toEqual([]);
    expect(p.rejected).toHaveLength(21);
    expect(p.rejected[0]).toMatchObject({ kind: "folder", path: "F0" });
    expect(p.rejected[0].reason).toMatch(/exceeds the 20 safety limit/);
  });

  it("removes a local folder whose recorded id is tombstoned, children first", () => {
    // THE reappearing-folder bug: a device still holding the folder locally used
    // to re-register it on its next pull, resurrecting it for the whole team.
    const p = plan({
      localFolders: new Set(["A", "A/B", "Keep"]),
      localFolderIds: new Map([
        ["A", "fa"],
        ["A/B", "fb"],
        ["Keep", "fk"],
      ]),
      // `Keep` is still listed; a recorded id that is NEITHER listed nor
      // tombstoned would be a revocation (its own cases above).
      serverFolders: new Set(["Keep"]),
      serverFolderIds: new Map([["fk", "Keep"]]),
      folderTombstones: new Set(["fa", "fb"]),
    });
    expect(p.removeFolders).toEqual(["A/B", "A"]);
  });

  it("does not remove on a tombstone when the server did not answer (null)", () => {
    const p = plan({
      localFolders: new Set(["A"]),
      localFolderIds: new Map([["A", "fa"]]),
      folderTombstones: null,
    });
    expect(p.removeFolders).toEqual([]);
  });

  it("leaves a folder re-created at the same path alone", () => {
    // The successor has a fresh server id; the old id's tombstone must not take
    // the new folder down with it.
    const p = plan({
      localFolders: new Set(["A"]),
      serverFolders: new Set(["A"]),
      localFolderIds: new Map([["A", "fa-old"]]),
      folderTombstones: new Set(["fa-old"]),
    });
    expect(p.removeFolders).toEqual([]);
  });

  it("skips a tombstoned folder that is already gone locally", () => {
    const p = plan({
      localFolderIds: new Map([["A", "fa"]]),
      folderTombstones: new Set(["fa"]),
    });
    expect(p.removeFolders).toEqual([]);
  });

  it("removes the emptied old directory of a folder the server MOVED", () => {
    // We recorded id f1 at "Projects/vid"; the server now has f1 at "Archive/vid".
    const p = plan({
      localFolders: new Set(["Projects", "Projects/vid"]),
      localFolderIds: new Map([["Projects", "fp"], ["Projects/vid", "f1"]]),
      serverFolders: new Set(["Projects", "Archive", "Archive/vid"]),
      serverFolderIds: new Map([["fp", "Projects"], ["fa", "Archive"], ["f1", "Archive/vid"]]),
    });
    expect(p.removeFolders).toEqual(["Projects/vid"]);
    expect(p.createFolders).toEqual(["Archive", "Archive/vid"]);
  });

  it("leaves a moved folder's old path alone once the server has re-created it there", () => {
    const p = plan({
      localFolders: new Set(["Projects/vid"]),
      localFolderIds: new Map([["Projects/vid", "f1"]]),
      serverFolders: new Set(["Projects/vid", "Archive/vid"]),
      serverFolderIds: new Map([["f1", "Archive/vid"], ["f2", "Projects/vid"]]),
    });
    expect(p.removeFolders).toEqual([]);
  });

  // The #98 heartbeat. Disk says `Projects/community`, the server says
  // `Projects/Community` (a rename-by-case on one device, or migration 023
  // merging case-duplicated rows), and the server holds an EMPTY folder under
  // it. On a case-insensitive filesystem those are one directory, so neither
  // half of the plan may act on the spelling alone — creating it and removing it
  // alternated on every pull, forever, each pass re-triggering the next through
  // the watcher.
  it("treats a folder that differs from the server only by case as already present", () => {
    const p = plan({
      serverFolders: new Set(["Projects/Community", "Projects/Community/Content/pipeline"]),
      localFolders: new Set(["Projects/community", "Projects/community/Content/pipeline"]),
    });
    expect(p.createFolders).toEqual([]);
    expect(p.removeFolders).toEqual([]);
  });

  it("does not read a spelling disagreement as a remote MOVE of the folder", () => {
    // The id recorded under the local spelling now "lives" at the server's
    // spelling of the same directory. That is not a move: nothing to remove.
    const p = plan({
      localFolderIds: new Map([["Projects/community/Content/pipeline", "f-pipe"]]),
      serverFolderIds: new Map([["f-pipe", "Projects/Community/Content/pipeline"]]),
      localFolders: new Set(["Projects/community", "Projects/community/Content/pipeline"]),
      serverFolders: new Set(["Projects/Community", "Projects/Community/Content/pipeline"]),
    });
    expect(p.removeFolders).toEqual([]);
    expect(p.createFolders).toEqual([]);
  });

  it("still removes the old directory when the server moved the folder for real", () => {
    // Guard against over-correcting: a genuine move (different name, not just
    // different case) must keep working exactly as before.
    const p = plan({
      localFolderIds: new Map([["Projects/vid", "f1"]]),
      serverFolderIds: new Map([["f1", "Archive/vid"]]),
      localFolders: new Set(["Projects", "Projects/vid"]),
      serverFolders: new Set(["Projects", "Archive", "Archive/vid"]),
    });
    expect(p.removeFolders).toEqual(["Projects/vid"]);
  });

  it("matches a tombstoned folder's local spelling against the server's re-creation case-insensitively", () => {
    // Deleted under one spelling, re-created under another: same directory on
    // disk, so the tombstone must not remove it.
    const p = plan({
      localFolderIds: new Map([["Archive", "old-id"]]),
      folderTombstones: new Set(["old-id"]),
      localFolders: new Set(["Archive"]),
      serverFolders: new Set(["archive"]),
    });
    expect(p.removeFolders).toEqual([]);
  });

  it("refuses an unsafe folder path", () => {
    const p = plan({ serverFolders: new Set([".context/evil", "../up", "ok"]) });
    expect(p.createFolders).toEqual(["ok"]);
    expect(p.rejected).toHaveLength(2);
  });
});

describe("planInbound — renames", () => {
  it("moves a note the server renamed (the duplicate-file bug)", () => {
    const p = plan({
      baseline: new Map([["d1", "old.md"]]),
      local: new Map([["d1", "old.md"]]),
      server: new Map([["d1", "new.md"]]),
    });
    expect(p.renames).toEqual([{ docId: "d1", from: "old.md", to: "new.md" }]);
    expect(p.trash).toEqual([]);
  });

  it("a chain (mv B C && mv A B) moves the note leaving a path before the one taking it", () => {
    const p = plan({
      baseline: new Map([["oa", "A/overview.md"], ["ob", "B/overview.md"]]),
      local: new Map([["oa", "A/overview.md"], ["ob", "B/overview.md"]]),
      server: new Map([["oa", "B/overview.md"], ["ob", "C/overview.md"]]),
    });
    expect(p.renames).toEqual([
      { docId: "ob", from: "B/overview.md", to: "C/overview.md" },
      { docId: "oa", from: "A/overview.md", to: "B/overview.md" },
    ]);
    expect(p.rejected).toEqual([]);
  });

  it("two notes swapping places (a teammate swapped their folders): one steps aside through a temporary name", () => {
    const p = plan({
      baseline: new Map([["x", "A/n.md"], ["y", "B/n.md"]]),
      local: new Map([["x", "A/n.md"], ["y", "B/n.md"]]),
      server: new Map([["x", "B/n.md"], ["y", "A/n.md"]]),
    });
    expect(p.rejected).toEqual([]);
    const steps = p.renames.map((r) => [r.docId, r.from, r.to]);
    expect(steps).toHaveLength(3);
    // Replayed on a disk that refuses a taken name, every note lands.
    const disk = new Map([["A/n.md", "x"], ["B/n.md", "y"]]);
    for (const [, from, to] of steps) {
      expect(disk.has(to)).toBe(false);
      disk.set(to, disk.get(from)!);
      disk.delete(from);
    }
    expect(Object.fromEntries(disk)).toEqual({ "A/n.md": "y", "B/n.md": "x" });
  });

  it("a destination another note keeps is refused as before", () => {
    const p = plan({
      baseline: new Map([["x", "A/n.md"], ["y", "B/n.md"]]),
      local: new Map([["x", "A/n.md"], ["y", "B/n.md"]]),
      server: new Map([["x", "B/n.md"], ["y", "B/n.md"]]),
    });
    expect(p.renames).toEqual([]);
    expect(p.rejected.map((r) => r.docId)).toEqual(["x"]);
  });

  it("leaves a note WE moved for the outbound half to push", () => {
    const p = plan({
      baseline: new Map([["d1", "old.md"]]),
      local: new Map([["d1", "moved.md"]]),
      server: new Map([["d1", "old.md"]]),
    });
    expect(p.renames).toEqual([]);
  });

  it("lets the server win when both sides moved (the feed is downstream-only)", () => {
    const p = plan({
      baseline: new Map([["d1", "old.md"]]),
      local: new Map([["d1", "mine.md"]]),
      server: new Map([["d1", "theirs.md"]]),
    });
    expect(p.renames).toEqual([{ docId: "d1", from: "mine.md", to: "theirs.md" }]);
  });

  it("does nothing when everyone already agrees", () => {
    const p = plan({
      baseline: new Map([["d1", "a.md"]]),
      local: new Map([["d1", "a.md"]]),
      server: new Map([["d1", "a.md"]]),
    });
    expect(p.renames).toEqual([]);
  });

  it("does nothing when both sides moved to the SAME new path", () => {
    const p = plan({
      baseline: new Map([["d1", "a.md"]]),
      local: new Map([["d1", "b.md"]]),
      server: new Map([["d1", "b.md"]]),
    });
    expect(p.renames).toEqual([]);
  });

  it("will not guess without a baseline", () => {
    // On disk at one path, on the server at another, and no record of a prior
    // agreement. "The server moved it" and "we have never reconciled this" look
    // identical here, so renaming would be acting on a hunch.
    const p = plan({
      local: new Map([["d1", "here.md"]]),
      server: new Map([["d1", "there.md"]]),
    });
    expect(p.renames).toEqual([]);
  });

  it("leaves a server-only note to the existing materialize step", () => {
    const p = plan({ server: new Map([["d1", "new.md"]]) });
    expect(p).toMatchObject({ renames: [], trash: [] });
  });
});

describe("planInbound — deletes", () => {
  it("removes a note the server tombstoned", () => {
    const p = plan({
      baseline: new Map([["d1", "bye.md"]]),
      local: new Map([["d1", "bye.md"]]),
      tombstones: new Set(["d1"]),
    });
    expect(p.trash).toEqual([{ docId: "d1", path: "bye.md", reason: "deleted" }]);
    // Suppressed as well, so even if the removal is skipped the note is not
    // re-registered as an unsyncable ghost.
    expect([...p.suppress]).toEqual(["bye.md"]);
  });

  it("names the old path of a tombstoned note whose file has since moved (#410)", () => {
    // The executor keeps such a file when THIS device made the delete: it is a
    // move the disk-delete drain misread, not a deletion.
    const p = plan({
      baseline: new Map([["d1", "Inbox/a.md"]]),
      local: new Map([["d1", "Inbox/done/a.md"]]),
      tombstones: new Set(["d1"]),
    });
    expect(p.trash).toEqual([
      { docId: "d1", path: "Inbox/done/a.md", reason: "deleted", deletedFrom: "Inbox/a.md" },
    ]);
  });

  it("removes a tree file the server named as deleted, without an access check (#411)", () => {
    const p = plan({
      tombstones: new Set(["f1"]),
      localFiles: new Map([["f1", "Images/thumb.png"]]),
      authoritative: true,
      authoritativeRevoked: new Set(["f1"]),
    });
    expect(p.trash).toEqual([
      { docId: "f1", path: "Images/thumb.png", reason: "deleted", binary: true },
    ]);
    expect(p.needsAccessCheck).toEqual([]);
  });

  it("removes the file when a note left the listing (access revoked)", () => {
    // `GET /api/notes` is ACL-filtered, so losing access looks like a delete —
    // hence the tombstone set, which says which of the two it was. Both end in
    // a final local removal, but they are tagged differently because they carry
    // different risk and get different safety caps.
    const p = plan({
      baseline: new Map([["d1", "shared.md"]]),
      local: new Map([["d1", "shared.md"]]),
      tombstones: new Set(),
    });
    // A trash copy would hand the ex-reader back the readable `.md` the
    // revocation exists to take away.
    expect(p.trash).toEqual([{ docId: "d1", path: "shared.md", reason: "revoked" }]);
    // Suppressed too, so the outbound half can't re-register it on the way out.
    expect([...p.suppress]).toEqual(["shared.md"]);
  });

  it("does NOT remove a revoked file when the server didn't answer about deletions", () => {
    // `null` tombstones means "I don't know". Absence proves nothing then — it
    // could equally be a truncated response — and removing files on the strength
    // of a maybe is the one thing this module must never do.
    const p = plan({
      baseline: new Map([["d1", "shared.md"]]),
      local: new Map([["d1", "shared.md"]]),
      tombstones: null,
    });
    expect(p.trash).toEqual([]);
    // Suppressed, so we stop claiming it, but nothing leaves the disk.
    expect([...p.suppress]).toEqual(["shared.md"]);
  });

  it("refuses to delete anything when the server did not report tombstones", () => {
    // `null` = "this server can't answer", which must never be read as
    // "nothing is deleted" OR as "everything is deleted".
    const p = plan({
      baseline: new Map([["d1", "bye.md"]]),
      local: new Map([["d1", "bye.md"]]),
      tombstones: null,
    });
    expect(p.trash).toEqual([]);
    expect([...p.suppress]).toEqual(["bye.md"]);
  });

  it("accepts an explicit tombstone matching a local id before its first baseline", () => {
    const p = plan({
      local: new Map([["d1", "mine.md"]]),
      tombstones: new Set(["d1"]),
    });
    expect(p.trash).toEqual([{ docId: "d1", path: "mine.md", reason: "deleted" }]);
    expect(p.stubs).toEqual([]);
    expect([...p.suppress]).toEqual(["mine.md"]);
    expect(p.rejected).toEqual([]);
  });

  it("leaves a NEW note that took a deleted note's path alone, releasing only the dead claim", () => {
    // Delete "Untitled.md" (d-old), then ⌘N makes a new "Untitled.md" (d-new,
    // empty, registered). The baseline still says d-old → Untitled.md. This used
    // to stub the path: the new note was deleted as a zero-byte stub, re-created
    // by materialize, and reported as a delete that "didn't reach the server".
    const p = plan({
      baseline: new Map([
        ["d-old", "Untitled.md"],
        ["d-new", "Untitled.md"],
      ]),
      server: new Map([["d-new", "Untitled.md"]]),
      local: new Map([["d-new", "Untitled.md"]]),
      tombstones: new Set(["d-old"]),
    });
    expect(p.stubs).toEqual([]);
    expect(p.trash).toEqual([]);
    expect([...p.suppress]).toEqual([]);
    expect(p.releaseClaims).toEqual(["d-old"]);
  });

  it("still stubs a dead note's path held under an identity the server does not list", () => {
    // The legacy placeholder case the stub branch exists for: same path, a fresh
    // local index id, nothing live on the server owning it.
    const p = plan({
      baseline: new Map([["d-old", "Untitled.md"]]),
      local: new Map([["idx-1", "Untitled.md"]]),
      tombstones: new Set(["d-old"]),
    });
    expect(p.stubs).toEqual(["Untitled.md"]);
    expect([...p.suppress]).toEqual(["Untitled.md"]);
    expect(p.releaseClaims).toEqual([]);
  });

  it("suppresses nothing for an un-baselined local note whose id is NOT tombstoned", () => {
    const p = plan({
      local: new Map([["d2", "new.md"]]),
      tombstones: new Set(["d1"]),
    });
    expect([...p.suppress]).toEqual([]);
    expect(p.rejected).toEqual([]);
  });

  it("is a no-op for a tombstoned note already gone from disk", () => {
    const p = plan({
      baseline: new Map([["d1", "bye.md"]]),
      tombstones: new Set(["d1"]),
    });
    expect(p.trash).toEqual([]);
  });

  it("suppresses a tombstoned note whose file is still on disk under another id", () => {
    // The undeletable-note bug. A note MATERIALIZED from the server has a local
    // index id Rust minted for the new file, which is not the server's docId; if
    // the registry mapping that joined the two has since been pruned, the doc
    // reads as "gone locally" here while the file is very much still there. The
    // outbound half then re-registered it under a brand-new docId, so a deleted
    // note came back — and deleting it again just repeated the cycle.
    const p = plan({
      baseline: new Map([["server-id", "naveed-test.md"]]),
      local: new Map([["local-index-id", "naveed-test.md"]]),
      tombstones: new Set(["server-id"]),
    });
    expect([...p.suppress]).toEqual(["naveed-test.md"]);
    // Suppress only. Without a docId match we cannot prove the file at that path
    // is still this note, and a wrong guess here deletes someone's work.
    expect(p.trash).toEqual([]);
  });

  it("trashes deepest paths first", () => {
    const p = plan({
      baseline: new Map([
        ["d1", "a.md"],
        ["d2", "A/B/deep.md"],
        ["d3", "A/mid.md"],
      ]),
      local: new Map([
        ["d1", "a.md"],
        ["d2", "A/B/deep.md"],
        ["d3", "A/mid.md"],
      ]),
      tombstones: new Set(["d1", "d2", "d3"]),
    });
    expect(p.trash.map((t) => t.path)).toEqual(["A/B/deep.md", "A/mid.md", "a.md"]);
  });
});

describe("planInbound — circuit breakers", () => {
  /**
   * `dead: true` builds a vault whose docs are all ABSENT from the server
   * listing (the delete/revoke shape); `false` builds one where every doc moved
   * (the rename shape). `keep` lists docIds to leave in the listing untouched,
   * so a case can isolate a few deletions without the remaining 97 reading as
   * mass revocations.
   */
  function manyDocs(n: number, dead: boolean, keep: string[] = []) {
    const baseline = new Map<string, string>();
    const local = new Map<string, string>();
    const server = new Map<string, string>();
    const kept = new Set(keep);
    for (let i = 0; i < n; i++) {
      baseline.set(`d${i}`, `n${i}.md`);
      local.set(`d${i}`, `n${i}.md`);
      if (!dead) server.set(`d${i}`, `moved-${i}.md`);
      else if (kept.has(`d${i}`)) server.set(`d${i}`, `n${i}.md`);
    }
    return { baseline, local, server };
  }

  it("follows a teammate's delete of the whole vault: deletions have no limit", () => {
    // Every one is an explicit tombstone matched by id, so a truncated listing
    // cannot produce it. Refused, the notes stayed on this disk for good,
    // unsyncable (the old 20% cap refused them again on every pass).
    const { baseline, local } = manyDocs(100, true);
    const p = plan({
      baseline,
      local,
      tombstones: new Set([...baseline.keys()]),
    });
    expect(p.trash).toHaveLength(100);
    expect(p.trash.every((t) => t.reason === "deleted")).toBe(true);
    expect(p.rejected).toEqual([]);
  });

  it("allows a small delete under the limit", () => {
    const survivors = Array.from({ length: 97 }, (_, i) => `d${i + 3}`);
    const { baseline, local, server } = manyDocs(100, true, survivors);
    const p = plan({
      baseline,
      local,
      server,
      tombstones: new Set(["d0", "d1", "d2"]),
    });
    expect(p.trash).toHaveLength(3);
    expect(p.rejected).toEqual([]);
  });

  it("caps deletions and revocations against separate budgets", () => {
    // Revocation gets the looser cap: losing a whole shared folder is an
    // ordinary admin action, while a mass DELETE is far more likely to be a bug.
    // They must not consume each other's allowance either — a mass revoke can't
    // be allowed to refuse one legitimate delete riding along with it.
    const { baseline, local, server } = manyDocs(100, true, ["d99"]);
    const p = plan({ baseline, local, server, tombstones: new Set(["d0"]) });

    // 99 revocations against a cap of 50 → the whole revoked group is refused…
    expect(p.trash).toEqual([
      { docId: "d0", path: "n0.md", reason: "deleted" },
    ]);
    expect(p.rejected).toHaveLength(98);
    expect(p.rejected[0].reason).toContain("access removals");

    // …while 40 of them (under the cap) go through, alongside the delete.
    const keep = Array.from({ length: 59 }, (_, i) => `d${i + 41}`);
    const partial = manyDocs(100, true, keep);
    const q = plan({
      baseline: partial.baseline,
      local: partial.local,
      server: partial.server,
      tombstones: new Set(["d0"]),
    });
    expect(q.trash.filter((t) => t.reason === "revoked")).toHaveLength(40);
    expect(q.trash.filter((t) => t.reason === "deleted")).toHaveLength(1);
    expect(q.rejected).toEqual([]);
  });

  it("allows up to five deletes even in a tiny vault", () => {
    // 20% of a 3-note vault is 1, which would make ordinary tidying up impossible.
    const { baseline, local } = manyDocs(3, true);
    const p = plan({ baseline, local, tombstones: new Set(["d0", "d1", "d2"]) });
    expect(p.trash).toHaveLength(3);
  });

  it("follows any number of renames: the server names each note by id", () => {
    const { baseline, local, server } = manyDocs(100, false);
    const p = plan({ baseline, local, server });
    expect(p.renames).toHaveLength(100);
    expect(p.rejected).toEqual([]);
  });

  /**
   * Vault Settings → Access → Entire vault → Private.
   *
   * It takes EVERY doc away at once, which is 100% of the mapped set — a shape
   * the revocation cap can never admit, since its ceiling is 50%. So the setting
   * that promises "removed from their devices, including the local copies on
   * disk" removed nothing at all, while the same setting on ONE folder worked,
   * purely because a folder is a small enough slice to fit under the cap.
   */
  describe("a whole-vault revocation", () => {
    it("goes through on an authoritative pass", () => {
      const { baseline, local } = manyDocs(100, true);
      const p = plan({ baseline, local, authoritative: true });
      expect(p.trash).toHaveLength(100);
      expect(p.trash.every((t) => t.reason === "revoked")).toBe(true);
      expect(p.rejected).toEqual([]);
    });

    it("is refused without that authority", () => {
      // The session is not live yet (a launch still catching up), so a listing
      // that names nothing is "not there yet", not "taken away".
      const { baseline, local } = manyDocs(100, true);
      const p = plan({ baseline, local });
      expect(p.trash).toEqual([]);
      expect(p.rejected).toHaveLength(100);
      expect(p.rejected[0].reason).toContain("access removals");
    });

    it("deletes tombstoned notes on an authoritative pass without an access check", () => {
      // Deletions have no cap to lift; only revocations owe a second opinion.
      const { baseline, local } = manyDocs(100, true);
      const p = plan({
        baseline,
        local,
        tombstones: new Set([...baseline.keys()]),
        authoritative: true,
      });
      expect(p.trash).toHaveLength(100);
      expect(p.rejected).toEqual([]);
      expect(p.needsAccessCheck ?? []).toEqual([]);
    });

    it("takes the folders with it", () => {
      // The notes leaving is only half of it: a vault whose folders all stayed
      // behind is still the vault, in the sidebar, empty.
      const localFolderIds = new Map<string, string>();
      const localFolders = new Set<string>();
      for (let i = 0; i < 100; i++) {
        localFolderIds.set(`F${i}`, `f${i}`);
        localFolders.add(`F${i}`);
      }
      const p = plan({ localFolderIds, localFolders, authoritative: true });
      expect(p.removeFolders).toHaveLength(100);
      expect(p.rejected).toEqual([]);

      const q = plan({ localFolderIds, localFolders });
      expect(q.removeFolders).toEqual([]);
      expect(q.rejected).toHaveLength(100);
    });

    it("cleans up large folder sets with named revocations, while retaining the unannounced cap", () => {
      const localFolders = new Set(Array.from({ length: 1743 }, (_, i) => `F${i}`));
      const localFolderIds = new Map([...localFolders].map((path, i) => [path, `f${i}`]));
      const authoritativeRevoked = new Set(["d1"]);
      const p = plan({ localFolders, localFolderIds, authoritativeRevoked, authoritative: true });
      expect(p.removeFolders).toHaveLength(1743);
      expect(p.rejected).toEqual([]);
      const q = plan({ localFolders, localFolderIds, authoritativeRevoked });
      expect(q.removeFolders).toEqual([]);
      expect(q.rejected).toHaveLength(1743);
    });

    it("removes only the docs the server NAMED, when it named any", () => {
      // `ready.revoked` names the docs the vault channel says this client holds
      // and may no longer read. Same resolver as the listing, read at a
      // different moment over a different transport — so agreeing catches a
      // transient short answer, not a bug inside the resolver. The answer that
      // could really disagree is `effectivePermission`, which the EXECUTOR asks
      // about `plan.needsAccessCheck` before deleting anything.
      const { baseline, local } = manyDocs(100, true);
      const named = new Set(Array.from({ length: 60 }, (_, i) => `d${i}`));
      const p = plan({ baseline, local, authoritative: true, authoritativeRevoked: named });
      // Everything goes: the 60 named ones are exempt from the cap, and the 40
      // left over are under it (revokeCap(100) = 50), which is the shape a real
      // revocation has — a small residue of docs this device holds no CRDT for.
      expect(p.trash).toHaveLength(100);
      expect(p.rejected).toEqual([]);
    });

    it("flags the lifted removals for the executor's second opinion", () => {
      // Nothing the lift saves is final. The ids ride out on the plan so the
      // executor can resolve them against `effectivePermission` — a different
      // query — before a single file is deleted.
      const { baseline, local } = manyDocs(100, true);
      const p = plan({ baseline, local, authoritative: true });
      expect(p.needsAccessCheck.sort()).toEqual(p.trash.map((t) => t.docId).sort());

      // A revocation small enough to fit under the cap needs no lift, so it
      // needs no round trip either.
      const small = manyDocs(10, true);
      const q = plan({ baseline: small.baseline, local: small.local, authoritative: true });
      expect(q.trash).toHaveLength(10);
      expect(q.needsAccessCheck).toEqual([]);
    });

    it("still demands a second opinion when the unnamed half is refused", () => {
      // The hole R2 found. 45 named of 100 mapped, 55 unnamed: the unnamed group
      // blows its own cap and is struck, and the 45 survivors then LOOK small
      // enough to need no corroboration — even though the lift is the only
      // reason they are still in the plan. Measuring the group as it stood
      // BEFORE the refusal is what closes it.
      const { baseline, local } = manyDocs(100, true);
      const named = new Set(Array.from({ length: 45 }, (_, i) => `d${i}`));
      const p = plan({ baseline, local, authoritative: true, authoritativeRevoked: named });
      expect(p.trash).toHaveLength(45);
      expect(p.rejected).toHaveLength(55);
      expect(p.needsAccessCheck.sort()).toEqual([...named].sort());
    });

    it("keeps the cap over docs the server did NOT name", () => {
      // The listing says all 100 are gone; the channel corroborated only 10. The
      // other 90 are one server's word alone, and 90 > revokeCap(100) = 50.
      const { baseline, local } = manyDocs(100, true);
      const named = new Set(Array.from({ length: 10 }, (_, i) => `d${i}`));
      const p = plan({ baseline, local, authoritative: true, authoritativeRevoked: named });
      expect(p.trash.map((t) => t.docId).sort()).toEqual([...named].sort());
      expect(p.rejected).toHaveLength(90);
      expect(p.rejected[0].reason).toContain("access removals");
      // The named ones are taken out BEFORE the rest are measured, so they can
      // never push the residue over its own limit.
      expect(p.rejected.every((r) => !named.has(r.docId ?? ""))).toBe(true);
    });

    it("lifts the cap wholesale when the authority named nothing", () => {
      // The live `acl-changed` -> `reauth` path carries no list. Unchanged
      // behaviour: authority alone is enough.
      const { baseline, local } = manyDocs(100, true);
      const p = plan({ baseline, local, authoritative: true, authoritativeRevoked: undefined });
      expect(p.trash).toHaveLength(100);
      expect(p.rejected).toEqual([]);
    });

    it("ignores a named set on a pass with no authority at all", () => {
      // A list without the live+announced gate behind it is not a licence.
      const { baseline, local } = manyDocs(100, true);
      const named = new Set(Array.from({ length: 100 }, (_, i) => `d${i}`));
      const p = plan({ baseline, local, authoritativeRevoked: named });
      expect(p.trash).toEqual([]);
      expect(p.rejected).toHaveLength(100);
    });

    it("a tombstone outranks a named revocation: the note is deleted, not revoked", () => {
      // Same ids, but the server TOMBSTONED them: a deletion, which needs no
      // access check and has no cap.
      const { baseline, local } = manyDocs(100, true);
      const named = new Set(Array.from({ length: 100 }, (_, i) => `d${i}`));
      const p = plan({
        baseline,
        local,
        tombstones: new Set([...baseline.keys()]),
        authoritative: true,
        authoritativeRevoked: named,
      });
      expect(p.trash).toHaveLength(100);
      expect(p.trash.every((t) => t.reason === "deleted")).toBe(true);
      expect(p.rejected).toEqual([]);
    });

    it("still refuses when the server did not answer about deletions", () => {
      // `authoritative` says the session is live and the listings are complete.
      // It says nothing about a server that cannot report tombstones at all, and
      // absence from a listing is uninformative until one of them does.
      const { baseline, local } = manyDocs(100, true);
      const p = plan({ baseline, local, tombstones: null, authoritative: true });
      expect(p.trash).toEqual([]);
      expect(p.suppress.size).toBe(100);
      expect(p.rejected).toEqual([]);
    });
  });
});

describe("path safety", () => {
  it("rejects paths that would escape or hide the note", () => {
    // `rel_path` is not validated anywhere on the way in — MCP inserts whatever
    // string it's given — and Rust's `resolve_in_vault` deliberately PERMITS
    // `.context/`, since that's how the vault config is read. So the guard has to
    // be here, on the side that turns a server string into a destination.
    for (const bad of [
      ".context/config.json",
      "../escape.md",
      "/absolute.md",
      "a\\b.md",
      "a/./b.md",
      "a//b.md",
      ".hidden.md",
      "node_modules/x.md",
      "no-extension",
      "script.exe",
      "",
      "control\u0000char.md",
    ]) {
      expect(isSafeNotePath(bad), bad).toBe(false);
    }
  });

  it("accepts ordinary note paths", () => {
    for (const ok of ["a.md", "A/B/c.md", "Notes/My Note.md", "page.html", "board.canvas"]) {
      expect(isSafeNotePath(ok), ok).toBe(true);
    }
  });

  it("accepts folder paths without requiring an extension", () => {
    expect(isSafeFolderPath("Archive/2026")).toBe(true);
    expect(isSafeFolderPath(".git")).toBe(false);
  });

  it("never renames a note ONTO an unsafe path", () => {
    const p = plan({
      baseline: new Map([["d1", "ok.md"]]),
      local: new Map([["d1", "ok.md"]]),
      server: new Map([["d1", ".context/config.json"]]),
    });
    expect(p.renames).toEqual([]);
    expect(p.rejected[0]).toMatchObject({ kind: "rename", docId: "d1" });
  });
});

/**
 * The BenAI OS vault, 2026-09-04, after migration 023 merged its 71
 * case-duplicated folders and 164 notes.
 *
 * The merge keeps ONE server row per case-insensitive path, and the one it kept
 * spells the folder `Projects/Community`. The directory on disk is
 * `Projects/community`. Compared exactly, every one of those notes is "on disk
 * under one path, on the server under another" — 164 renames a pass, each a
 * no-op or a refusal on a filesystem that has only one such directory — while
 * `reconcile` separately re-registered all 235. The header read
 * "Syncing 225/235", finished nothing, and started again.
 */
describe("planInbound — a case-variant spelling is the same file", () => {
  const server = new Map([["doc-1", "Projects/Community/a.md"]]);
  const local = new Map([["doc-1", "Projects/community/a.md"]]);

  it("plans no rename when only the case differs", () => {
    const p = plan({ server, local, baseline: new Map(local) });
    expect(p.renames).toEqual([]);
    expect(p.trash).toEqual([]);
    expect(p.suppress.size).toBe(0);
  });

  it("still moves a note the server genuinely renamed", () => {
    const p = plan({
      server: new Map([["doc-1", "Projects/Community/renamed.md"]]),
      local,
      baseline: new Map(local),
    });
    expect(p.renames).toEqual([
      { docId: "doc-1", from: "Projects/community/a.md", to: "Projects/Community/renamed.md" },
    ]);
  });

  it("leaves an outbound case-only rename to the outbound side", () => {
    // We moved it, the server has not caught up: `srv === prev` up to case.
    const p = plan({
      server: new Map([["doc-1", "Projects/Community/a.md"]]),
      local: new Map([["doc-1", "Projects/community/moved.md"]]),
      baseline: new Map([["doc-1", "Projects/community/a.md"]]),
    });
    expect(p.renames).toEqual([]);
  });
});

describe("planInbound — tree binaries", () => {
  const authoritative = { authoritative: true };
  const files = () => new Map([["file-1", "Team/report.pdf"]]);

  it("plans a revoked binary the server NAMED", () => {
    const p = plan({
      ...authoritative,
      localFiles: files(),
      authoritativeRevoked: new Set(["file-1"]),
    });
    expect(p.trash).toEqual([
      { docId: "file-1", path: "Team/report.pdf", reason: "revoked", binary: true },
    ]);
  });

  it("plans nothing for a binary the server did not name", () => {
    // A binary has no listing to be absent from — `fileByPath` is this device's
    // own map, and the blob listing legitimately omits a `files` row whose bytes
    // never uploaded. Absence proves nothing, so only a name acts.
    expect(plan({ ...authoritative, localFiles: files() }).trash).toEqual([]);
    expect(
      plan({ ...authoritative, localFiles: files(), authoritativeRevoked: new Set(["other"]) }).trash,
    ).toEqual([]);
  });

  it("plans nothing without revocation authority", () => {
    expect(
      plan({ localFiles: files(), authoritativeRevoked: new Set(["file-1"]) }).trash,
    ).toEqual([]);
  });

  it("does not retain the uploader's revoked binary", () => {
    const p = plan({
      ...authoritative,
      localFiles: files(),
      authoritativeRevoked: new Set(["file-1"]),
      authoredByMe: new Set(["file-1"]),
    });
    expect(p.trash[0]).toEqual({
      docId: "file-1",
      path: "Team/report.pdf",
      reason: "revoked",
      binary: true,
    });
  });

  it("refuses an unsafe binary path, and a note that reached the files map", () => {
    const p = plan({
      ...authoritative,
      localFiles: new Map([
        ["file-1", ".context/config.json"],
        ["file-2", "../escape.pdf"],
        // A `.md` here would be removed by the half of the pipeline that skips
        // releasing its doc — so the binary guard refuses a note extension too.
        ["file-3", "Team/notes.md"],
      ]),
      authoritativeRevoked: new Set(["file-1", "file-2", "file-3"]),
    });
    expect(p.trash).toEqual([]);
    expect(p.rejected.map((r) => r.docId).sort()).toEqual(["file-1", "file-2", "file-3"]);
  });

  it("never enters the capped group, and always owes the access check", () => {
    // `mapped` stays the NOTE baseline: counting binaries into it would only
    // loosen the note cap, which is the one thing that budget exists to hold. A
    // binary rides no cap at all — it is named or it is not planned — so the
    // round trip is what stands in for one. A lone note revocation still costs
    // no round trip at all.
    const localFiles = new Map<string, string>();
    const named = new Set<string>();
    for (let i = 0; i < 50; i++) {
      localFiles.set(`file-${i}`, `Team/f${i}.pdf`);
      named.add(`file-${i}`);
    }
    const p = plan({ ...authoritative, localFiles, authoritativeRevoked: named });
    expect(p.trash).toHaveLength(50);
    expect(p.rejected).toEqual([]);
    expect(p.needsAccessCheck.sort()).toEqual([...named].sort());
  });

  it("leaves a small note revocation free of the round trip beside it", () => {
    const p = plan({
      ...authoritative,
      baseline: new Map([["d1", "a.md"]]),
      local: new Map([["d1", "a.md"]]),
      authoritativeRevoked: new Set(["d1", "file-1"]),
      localFiles: files(),
    });
    expect(p.needsAccessCheck).toEqual(["file-1"]);
  });
});
