import { describe, expect, it } from "vitest";
import { ApiClient, FOLDER_PAGE_LIMIT } from "../api";

/**
 * The registry pull's folder listing is read in pages, like the notes one: the
 * biggest vaults hold hundreds of thousands of folders. The deleted-folder ids
 * come from the last page only, and a server that answers everything at once
 * (no `nextAfter`) is one page.
 */

type Page = { folders: Array<{ id: string; path: string }>; tombstones?: string[]; nextAfter?: string | null };

function server(pages: Page[] | ((after: string | null, limit: string | null) => Page)) {
  const asked: Array<{ after: string | null; limit: string | null }> = [];
  const impl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const after = url.searchParams.get("after");
    const limit = url.searchParams.get("limit");
    asked.push({ after, limit });
    const body = typeof pages === "function" ? pages(after, limit) : pages[asked.length - 1]!;
    const text = JSON.stringify(body);
    return { ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => text, json: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, asked };
}

const folder = (p: string) => ({ id: `id-${p}`, path: p });

describe("paged folder listing", () => {
  it("follows the cursor to the end and takes tombstones from the last page", async () => {
    const s = server([
      { folders: [folder("a"), folder("b")], nextAfter: "b" },
      { folders: [folder("c"), folder("d")], nextAfter: "d" },
      { folders: [folder("e")], tombstones: ["gone"], nextAfter: null },
    ]);
    const api = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: s.impl });
    const got = await api.listFolderRegistry("v1", { limit: 2 });
    expect(got.folders.map((f) => f.path)).toEqual(["a", "b", "c", "d", "e"]);
    expect(got.tombstones).toEqual(["gone"]);
    expect(s.asked).toEqual([
      { after: null, limit: "2" },
      { after: "b", limit: "2" },
      { after: "d", limit: "2" },
    ]);
  });

  it("asks in pages of the default size", async () => {
    const s = server([{ folders: [folder("a")], tombstones: [] }]);
    const api = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: s.impl });
    await api.listFolderRegistry("v1");
    expect(s.asked[0]!.limit).toBe(String(FOLDER_PAGE_LIMIT));
  });

  it("a server that answers everything at once is one page, and no tombstones means unknown", async () => {
    const s = server([{ folders: [folder("a"), folder("b")] }]);
    const api = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: s.impl });
    const got = await api.listFolderRegistry("v1");
    expect(got.folders.length).toBe(2);
    expect(got.tombstones).toBeNull();
    expect(s.asked.length).toBe(1);
  });

  it("stops when a cursor does not move instead of asking forever", async () => {
    const s = server(() => ({ folders: [folder("a")], nextAfter: "a" }));
    const api = new ApiClient({ baseUrl: "http://localhost:3010", fetchImpl: s.impl });
    const got = await api.listFolderRegistry("v1", { limit: 1 });
    expect(s.asked.length).toBe(2);
    // A tombstone list is only trusted from a page that ended the listing.
    expect(got.tombstones).toBeNull();
  });
});
