import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../api";

describe("known-computer token on password sign-in", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the token a sign-in hands back and sends it with the next one, per server and address", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    const sent: Array<string | null> = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get("x-baalda-known-signin"));
      return new Response(JSON.stringify({ user: { id: "u1", email: "a@b.test" }, token: "s" }), {
        status: 200,
        headers: { "content-type": "application/json", "x-baalda-known-signin": "tok-1.sig" },
      });
    };
    const api = new ApiClient({ baseUrl: "http://server.test", fetchImpl: fetchImpl as never });
    await api.signIn({ email: "A@b.test", password: "pw" });
    await api.signIn({ email: "a@b.test", password: "pw" });
    expect(sent).toEqual([null, "tok-1.sig"]);
    // Another server never gets this server's token.
    const other = new ApiClient({ baseUrl: "http://other.test", fetchImpl: fetchImpl as never });
    await other.signIn({ email: "a@b.test", password: "pw" });
    expect(sent[2]).toBeNull();
  });
});
