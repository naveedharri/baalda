import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import {
  seedBlob,
  seedBlobText,
  seedFile,
  seedFolder,
  seedMember,
  seedOrg,
  seedShare,
  seedUser,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";
import { createMcpToken } from "../src/mcp/tokens.js";

/**
 * The file half of the MCP surface: `list_attachments`, `read_attachment_text`
 * and `search_notes`' `kind`. Every one of them goes through the same ACL as
 * the HTTP routes — the assistant sees a teammate's spreadsheet exactly when
 * that teammate shared the folder it sits in, and stops seeing it when they
 * stop.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await res.json()) as {
    result?: { structuredContent?: unknown; isError?: boolean; content?: Array<{ text: string }> };
  };
  return {
    isError: body.result?.isError ?? false,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

describe("MCP file tools", () => {
  let org: string;
  let owner: string;
  let member: string;
  let vault: string;
  let teamFolder: string;
  let fileDoc: string;
  let fileBlob: string;
  let memberToken: string;
  let ownerToken: string;

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    org = await seedOrg("MCP Files", `mcpf-${randomUUID().slice(0, 8)}`);
    owner = await seedUser(`owner+${randomUUID()}@mcpfiles.test`);
    await seedMember(org, owner, "owner");
    member = await seedUser(`member+${randomUUID()}@mcpfiles.test`);
    await seedMember(org, member, "member");
    vault = await seedVault(org);
    teamFolder = await seedFolder(vault, null, "Team", "Team", owner);

    fileDoc = await seedFile(vault, teamFolder, "Team/q3.xlsx");
    fileBlob = await seedBlob(vault, org, "Team/q3.xlsx", {
      docId: fileDoc,
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: 4096,
    });
    await seedBlobText(fileBlob, vault, fileDoc, "quarterly pipeline forecast by region");

    memberToken = (await createMcpToken({ userId: member, organizationId: org }, "t")).token;
    ownerToken = (await createMcpToken({ userId: owner, organizationId: org }, "t")).token;
  });
  afterAll(async () => {
    await pool.end();
  });

  it("tools/list advertises the file tools and no attach_file", async () => {
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const names = ((await res.json()) as any).result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_attachments", "read_attachment_text"]));
    expect(names).not.toContain("attach_file");
  });

  it("a call that leaves vaultId out means the token's only vault, and still names a missing query", async () => {
    await seedVaultGrant(org, "edit");
    const hit = await call(ownerToken, "search_notes", { query: "forecast" });
    expect(hit.isError).toBe(false);
    expect(hit.data.results.map((r: { relPath: string }) => r.relPath)).toEqual(["Team/q3.xlsx"]);
    expect((await call(ownerToken, "search_notes", {})).text).toContain("query");
    // Two collections: which one is meant can't be told, so it is asked for.
    await seedVault(org);
    expect((await call(ownerToken, "search_notes", { query: "forecast" })).text).toContain("vaultId");
  });

  it("list_attachments follows the folder share", async () => {
    await seedVaultGrant(org, "edit");
    const asOwner = await call(ownerToken, "list_attachments", { vaultId: vault });
    expect(asOwner.data.results).toHaveLength(1);
    expect(asOwner.data.results[0]).toMatchObject({
      docId: fileDoc,
      blobId: fileBlob,
      relPath: "Team/q3.xlsx",
      filename: "q3.xlsx",
      size: 4096,
      hasText: true,
    });

    // Private vault: the member sees nothing until the folder is shared.
    await pool.query("DELETE FROM shares WHERE resource_type = 'vault'");
    expect((await call(memberToken, "list_attachments", { vaultId: vault })).data.results).toEqual(
      [],
    );
    await seedShare(org, "folder", teamFolder, member, "view");
    expect(
      (await call(memberToken, "list_attachments", { vaultId: vault })).data.results,
    ).toHaveLength(1);
  });

  it("list_attachments filters by folder", async () => {
    await seedVaultGrant(org, "edit");
    const other = await seedFolder(vault, null, "Misc", "Misc", owner);
    const otherDoc = await seedFile(vault, other, "Misc/notes.csv");
    await seedBlob(vault, org, "Misc/notes.csv", { docId: otherDoc });

    const scoped = await call(ownerToken, "list_attachments", { vaultId: vault, folder: "Team" });
    expect(scoped.data.results.map((r: { relPath: string }) => r.relPath)).toEqual([
      "Team/q3.xlsx",
    ]);
  });

  it("read_attachment_text gives the text, by path or blob id, and truncates", async () => {
    await seedShare(org, "folder", teamFolder, member, "view");
    const byPath = await call(memberToken, "read_attachment_text", {
      vaultId: vault,
      relPath: "Team/q3.xlsx",
    });
    expect(byPath.data).toMatchObject({
      text: "quarterly pipeline forecast by region",
      truncated: false,
      blobId: fileBlob,
    });
    expect(byPath.data.sha256).toHaveLength(64);

    const byId = await call(memberToken, "read_attachment_text", {
      vaultId: vault,
      blobId: fileBlob,
      maxChars: 9,
    });
    expect(byId.data.text).toBe("quarterly");
    expect(byId.data.truncated).toBe(true);
  });

  it("read_attachment_text refuses a file the caller was not shared, and again after revoke", async () => {
    const denied = await call(memberToken, "read_attachment_text", {
      vaultId: vault,
      relPath: "Team/q3.xlsx",
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("No such file"); // like one that isn't there

    const share = await seedShare(org, "folder", teamFolder, member, "view");
    expect(
      (await call(memberToken, "read_attachment_text", { vaultId: vault, relPath: "Team/q3.xlsx" }))
        .data.text,
    ).toBe("quarterly pipeline forecast by region");

    await pool.query("DELETE FROM shares WHERE id = $1", [share]);
    expect(
      (await call(memberToken, "read_attachment_text", { vaultId: vault, relPath: "Team/q3.xlsx" }))
        .isError,
    ).toBe(true);
  });

  it("read_attachment_text answers empty for a file nobody has extracted yet", async () => {
    await seedVaultGrant(org, "edit");
    const bare = await seedFile(vault, teamFolder, "Team/raw.zip");
    await seedBlob(vault, org, "Team/raw.zip", { docId: bare });
    const res = await call(ownerToken, "read_attachment_text", {
      vaultId: vault,
      relPath: "Team/raw.zip",
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ text: "", chars: 0, truncated: false });
  });

  it("search_notes tags file hits and honours includeFiles", async () => {
    await seedShare(org, "folder", teamFolder, member, "view");
    const hits = await call(memberToken, "search_notes", {
      vaultId: vault,
      query: "quarterly pipeline forecast",
    });
    expect(hits.data.results).toHaveLength(1);
    expect(hits.data.results[0]).toMatchObject({
      kind: "file",
      docId: fileDoc,
      blobId: fileBlob,
      ext: "xlsx",
    });

    const notesOnly = await call(memberToken, "search_notes", {
      vaultId: vault,
      query: "quarterly pipeline forecast",
      includeFiles: false,
    });
    expect(notesOnly.data.results).toEqual([]);
  });

  describe("delete_file / move_file (#215)", () => {
    it("owner deletes a file: row gone, tombstoned, registry-changed broadcast", async () => {
      rec.registryBroadcasts.length = 0;
      const r = await call(ownerToken, "delete_file", { fileId: fileDoc });
      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ deleted: fileDoc, path: "Team/q3.xlsx" });
      const { rows } = await pool.query("SELECT 1 FROM files WHERE id = $1", [fileDoc]);
      expect(rows).toHaveLength(0);
      const { rows: tomb } = await pool.query("SELECT 1 FROM file_tombstones WHERE id = $1", [fileDoc]);
      expect(tomb).toHaveLength(1);
      expect(rec.registryBroadcasts).toEqual([{ vaultId: vault, originId: null }]);
    });

    it("a member without edit access cannot delete (same gate as HTTP)", async () => {
      await seedVaultGrant(org, "view");
      const r = await call(memberToken, "delete_file", { fileId: fileDoc });
      expect(r.isError).toBe(true);
      const { rows } = await pool.query("SELECT 1 FROM files WHERE id = $1", [fileDoc]);
      expect(rows).toHaveLength(1);
    });

    it("an unknown file id is an error", async () => {
      const r = await call(ownerToken, "delete_file", { fileId: randomUUID() });
      expect(r.isError).toBe(true);
    });

    it("move_file renames in place keeping the id, and broadcasts", async () => {
      await seedVaultGrant(org, "edit");
      rec.registryBroadcasts.length = 0;
      const r = await call(ownerToken, "move_file", { fileId: fileDoc, path: "Team/q3-final.xlsx" });

      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ fileId: fileDoc, path: "Team/q3-final.xlsx", folderId: teamFolder });
      const { rows } = await pool.query<{ path: string }>("SELECT path FROM files WHERE id = $1", [fileDoc]);
      expect(rows[0].path).toBe("Team/q3-final.xlsx");
      expect(rec.registryBroadcasts).toEqual([{ vaultId: vault, originId: null }]);
    });

    it("move_file refuses a read-only member", async () => {
      await seedVaultGrant(org, "view");
      const r = await call(memberToken, "move_file", { fileId: fileDoc, path: "Team/x.xlsx" });
      expect(r.isError).toBe(true);
      const { rows } = await pool.query<{ path: string }>("SELECT path FROM files WHERE id = $1", [fileDoc]);
      expect(rows[0].path).toBe("Team/q3.xlsx");
    });

    it("after a move, list / read / search name the file where it is now", async () => {
      await seedVaultGrant(org, "edit");
      const archive = await seedFolder(vault, null, "Archive", "Archive", owner);
      const moved = await call(ownerToken, "move_file", { fileId: fileDoc, path: "Archive/q3-final.xlsx" });
      expect(moved.isError).toBe(false);
      expect(moved.data).toMatchObject({ folderId: archive });

      const all = await call(memberToken, "list_attachments", { vaultId: vault });
      expect(all.data.results).toHaveLength(1);
      expect(all.data.results[0]).toMatchObject({ blobId: fileBlob, relPath: "Archive/q3-final.xlsx", filename: "q3-final.xlsx" });
      const inArchive = await call(memberToken, "list_attachments", { vaultId: vault, folder: "Archive" });
      expect(inArchive.data.results.map((r: { relPath: string }) => r.relPath)).toEqual(["Archive/q3-final.xlsx"]);
      expect((await call(memberToken, "list_attachments", { vaultId: vault, folder: "Team" })).data.results).toEqual([]);

      const byNewPath = await call(memberToken, "read_attachment_text", { vaultId: vault, relPath: "Archive/q3-final.xlsx" });
      expect(byNewPath.isError).toBe(false);
      expect(JSON.stringify(byNewPath.data)).toContain("quarterly pipeline forecast");
      expect((await call(memberToken, "read_attachment_text", { vaultId: vault, relPath: "Team/q3.xlsx" })).isError).toBe(true);

      const hits = await call(memberToken, "search_notes", { vaultId: vault, query: "quarterly pipeline forecast" });
      expect(hits.data.results).toHaveLength(1);
      expect(hits.data.results[0]).toMatchObject({ kind: "file", blobId: fileBlob, relPath: "Archive/q3-final.xlsx", title: "q3-final.xlsx" });
    });
  });
});
