import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../api";
import { RequestBatcher, type BatchAnswer } from "../requestBatcher";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("RequestBatcher", () => {
  it("sends a lone question at once, and what comes meanwhile together", async () => {
    const sent: number[][] = [];
    const open: Array<() => void> = [];
    const b = new RequestBatcher<number>({
      max: 3,
      inFlight: 1,
      send: (q) => {
        sent.push(q);
        return new Promise((r) => open.push(() => r(q.map((n) => ({ status: 200, body: n * 10 })))));
      },
    });
    const first = b.ask(1);
    await tick();
    expect(sent).toEqual([[1]]);
    const rest = [2, 3, 4, 5].map((n) => b.ask(n));
    await tick();
    expect(sent).toHaveLength(1);
    open[0]();
    expect((await first)!.body).toBe(10);
    await tick();
    expect(sent[1]).toEqual([2, 3, 4]);
    open[1]();
    await tick();
    open[2]();
    expect((await Promise.all(rest)).map((a) => a!.body)).toEqual([20, 30, 40, 50]);
  });

  it("a failed request fails only the questions in it, and the next still go", async () => {
    let n = 0;
    const b = new RequestBatcher<number>({
      max: 2,
      inFlight: 1,
      send: async (q) => {
        if (n++ === 0) throw new Error("offline");
        return q.map(() => ({ status: 200, body: null }));
      },
    });
    const all = await Promise.allSettled([b.ask(1), b.ask(2), b.ask(3)]);
    expect(all.map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
  });

  it("a short answer never leaves anyone waiting", async () => {
    const b = new RequestBatcher<number>({ max: 5, inFlight: 1, send: async () => [{ status: 200, body: 1 }] });
    const all = await Promise.allSettled([b.ask(1), b.ask(2)]);
    expect(all.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  });
});

describe("file steps through a batch", () => {
  type Item = { op: string; id?: string };
  const server = (answer: (i: Item) => BatchAnswer, route = 200) => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith("/blobs/batch")) {
        if (route !== 200) return new Response(JSON.stringify({ error: "no" }), { status: route });
        const { requests } = JSON.parse(String(init!.body)) as { requests: Item[] };
        return new Response(JSON.stringify({ results: requests.map(answer) }));
      }
      return new Response(JSON.stringify({ url: "https://x.test/one", expiresAt: null, direct: true }));
    });
    const api = new ApiClient({ baseUrl: "https://s.test", token: "t", fetchImpl: fetchImpl as never });
    return { api, calls };
  };

  it("asks many addresses in one request once the server offers it, each with its own answer", async () => {
    const { api, calls } = server((i) =>
      i.id === "gone"
        ? { status: 404, body: { error: "Blob not found" } }
        : { status: 200, body: { url: "https://x.test/" + i.id, expiresAt: null, direct: true } },
    );
    await api.blobDownloadUrl("a", "v");
    expect(calls).toEqual(["/api/blobs/a/url"]);
    api.useBlobBatches(true);
    const all = await Promise.allSettled(["a", "gone", "b"].map((id) => api.blobDownloadUrl(id, "v")));
    expect(calls).toHaveLength(2);
    expect(all.map((r) => (r.status === "fulfilled" ? r.value.url : (r.reason as { status: number }).status))).toEqual([
      "https://x.test/a",
      404,
      "https://x.test/b",
    ]);
  });

  it("goes back to single requests on a server without the route", async () => {
    const { api, calls } = server(() => ({ status: 200, body: {} }), 404);
    api.useBlobBatches(true);
    expect((await api.blobDownloadUrl("a", "v")).url).toBe("https://x.test/one");
    await api.blobDownloadUrl("b", "v");
    expect(calls).toEqual(["/api/vaults/v/blobs/batch", "/api/blobs/a/url", "/api/blobs/b/url"]);
  });

  it("a server too busy for the batch says so to each", async () => {
    const { api } = server(() => ({ status: 200, body: {} }), 503);
    api.useBlobBatches(true);
    const all = await Promise.allSettled([api.blobDownloadUrl("a", "v"), api.blobDownloadUrl("b", "v")]);
    expect(all.map((r) => (r as PromiseRejectedResult).reason.status)).toEqual([503, 503]);
  });

  it("never carries a question over to another server", async () => {
    const { api, calls } = server((i) => ({ status: 200, body: { url: i.id, direct: true } }));
    api.useBlobBatches(true);
    const asked = api.blobDownloadUrl("a", "v").catch((e: Error) => e.message);
    api.setBaseUrl("https://other.test");
    expect(await asked).toBe("the server was changed");
    expect(calls).toEqual([]);
  });
});
