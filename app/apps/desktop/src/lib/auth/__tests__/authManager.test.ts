import { beforeEach, describe, expect, it, vi } from "vitest";

// Replace the whole ipc module so importing authManager doesn't drag in
// `@tauri-apps/api` (unavailable in the Node test env). These fakes stand in for
// the Rust loopback + keychain + browser-opener.
vi.mock("../../ipc", () => ({
  googleOauthListen: vi.fn(async () => ({ port: 5123, state: "test-nonce" })),
  googleOauthAwait: vi.fn(async () => "code-xyz"),
  googleOauthReturnToApp: vi.fn(async () => {}),
  openExternal: vi.fn(async () => {}),
  keychainSet: vi.fn(async () => {}),
  keychainGet: vi.fn(async () => null),
  keychainDelete: vi.fn(async () => {}),
  getServerUrl: vi.fn(async () => null),
  setServerUrl: vi.fn(async () => {}),
}));

import { ApiClient } from "../../api";
import * as ipc from "../../ipc";
import { AuthManager } from "../authManager";

function fakeApi(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    getBaseUrl: () => "http://localhost:3010",
    socialSignInUrl: vi.fn(async () => "https://accounts.google.com/authorize?x=1"),
    exchangeDesktopCode: vi.fn(async () => ({
      user: { id: "u1", email: "a@b.co", name: "" },
      token: "sess-1",
    })),
    ...overrides,
  } as unknown as ApiClient;
}

describe("AuthManager.signInWithProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("drives loopback → authorize → browser → exchange → keychain", async () => {
    const api = fakeApi();
    const mgr = new AuthManager(api);

    const user = await mgr.signInWithProvider("google");

    expect(user.id).toBe("u1");
    // Listener started before anything else.
    expect(ipc.googleOauthListen).toHaveBeenCalled();
    // The callback URL embeds the loopback port from the listener, URL-encoded.
    expect(api.socialSignInUrl).toHaveBeenCalledWith(
      "google",
      expect.stringContaining("127.0.0.1%3A5123%2Fcb"),
      expect.any(String),
    );
    // …and carries the listener's CSRF state nonce (URL-encoded in the nested
    // redirect), so a foreign callback is rejected by the Rust listener.
    expect(api.socialSignInUrl).toHaveBeenCalledWith(
      "google",
      expect.stringContaining("state%3Dtest-nonce"),
      expect.any(String),
    );
    // A refused sign-in comes back through the same handoff, so the app hears
    // the reason instead of waiting out the loopback timeout.
    const [, callbackURL, errorCallbackURL] = vi.mocked(api.socialSignInUrl).mock.calls[0];
    expect(errorCallbackURL).toBe(callbackURL);
    // The authorize URL is opened in the system browser.
    expect(ipc.openExternal).toHaveBeenCalledWith("https://accounts.google.com/authorize?x=1");
    // The one-time code from the loopback is exchanged.
    expect(api.exchangeDesktopCode).toHaveBeenCalledWith("code-xyz");
    // The resulting session token is persisted to the OS keychain, under the
    // per-server namespace. Asserted exactly rather than by substring: the
    // prefix is versioned, and the ONLY thing that must never happen is
    // reverting to the bare `session:` keys that pre-Developer-ID (ad-hoc
    // signed) builds wrote — reading one of those makes macOS demand the user's
    // login keychain password. See the KEY_PREFIX comment in authManager.ts.
    const calls = vi.mocked(ipc.keychainSet).mock.calls;
    const [key, value] = calls[calls.length - 1];
    expect(value).toBe("sess-1");
    expect(key).toBe("session-v2:http://localhost:3010");
    expect(key.startsWith("session:")).toBe(false);
    expect(ipc.googleOauthReturnToApp).toHaveBeenCalledOnce();
    const keychainOrder = vi.mocked(ipc.keychainSet).mock.invocationCallOrder;
    expect(vi.mocked(ipc.googleOauthReturnToApp).mock.invocationCallOrder[0]).toBeGreaterThan(
      keychainOrder[keychainOrder.length - 1],
    );
  });

  it("runs the same flow for Microsoft", async () => {
    const api = fakeApi();
    const mgr = new AuthManager(api);
    await expect(mgr.signInWithProvider("microsoft")).resolves.toMatchObject({ id: "u1" });
    expect(api.socialSignInUrl).toHaveBeenCalledWith(
      "microsoft",
      expect.stringContaining("/api/desktop-auth/finish?redirect="),
      expect.stringContaining("/api/desktop-auth/finish?redirect="),
    );
  });

  it("propagates a failure from the loopback wait (no token stored)", async () => {
    vi.mocked(ipc.googleOauthAwait).mockRejectedValueOnce(new Error("timed out"));
    vi.mocked(ipc.keychainSet).mockClear();
    const mgr = new AuthManager(fakeApi());

    await expect(mgr.signInWithProvider("google")).rejects.toThrow("timed out");
    expect(ipc.keychainSet).not.toHaveBeenCalled();
    expect(ipc.googleOauthReturnToApp).not.toHaveBeenCalled();
  });

  it("does not focus the app when session persistence fails", async () => {
    vi.mocked(ipc.keychainSet).mockRejectedValueOnce(new Error("keychain locked"));
    const mgr = new AuthManager(fakeApi());

    await expect(mgr.signInWithProvider("google")).rejects.toThrow("keychain locked");
    expect(ipc.googleOauthReturnToApp).not.toHaveBeenCalled();
  });

  it("keeps a completed sign-in successful when the window manager refuses focus", async () => {
    vi.mocked(ipc.googleOauthReturnToApp).mockRejectedValueOnce(new Error("focus denied"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mgr = new AuthManager(fakeApi());

    await expect(mgr.signInWithProvider("google")).resolves.toMatchObject({ id: "u1" });
    expect(ipc.keychainSet).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "[oauth] sign-in completed but the app could not be focused",
      expect.any(Error),
    );
    warn.mockRestore();
  });
});

// The mid-run session check behind the #145 banner. `getSession` already draws
// the only line that matters — `null` is the server ANSWERING "no session"
// (401/403, or Better Auth's literal null body), anything it cannot make sense
// of throws and keeps the token — so this is about what the AuthManager does
// with each answer, because the sync layer signs the app out on `gone`.
describe("AuthManager.revalidateSession", () => {
  it("answers 'valid' and keeps the token when the session is real", async () => {
    vi.mocked(ipc.keychainDelete).mockClear();
    const mgr = new AuthManager(
      fakeApi({
        getSession: vi.fn(async () => ({
          user: { id: "u1", email: "a@b.co", name: "" },
          activeOrganizationId: "o1",
        })),
      } as Partial<ApiClient>),
    );

    await expect(mgr.revalidateSession()).resolves.toBe("valid");
    expect(ipc.keychainDelete).not.toHaveBeenCalled();
  });

  it("answers 'gone' and drops the stored token", async () => {
    vi.mocked(ipc.keychainDelete).mockClear();
    const setToken = vi.fn();
    const mgr = new AuthManager(
      fakeApi({ getSession: vi.fn(async () => null), setToken } as Partial<ApiClient>),
    );

    await expect(mgr.revalidateSession()).resolves.toBe("gone");
    // Same clean-up as `init()`'s invalid-token branch: a token the server has
    // already rejected must not survive to the next launch.
    expect(setToken).toHaveBeenCalledWith(null);
    expect(ipc.keychainDelete).toHaveBeenCalledWith("session-v2:http://localhost:3010");
  });

  it("answers 'unreachable' and keeps the token when the server does not answer", async () => {
    // The load-bearing one: a thrown request is offline/server-down, and signing
    // a local-first app out over it would be the worst possible reading of it.
    vi.mocked(ipc.keychainDelete).mockClear();
    const mgr = new AuthManager(
      fakeApi({
        getSession: vi.fn(async () => {
          throw new Error("fetch failed");
        }),
      } as Partial<ApiClient>),
    );

    await expect(mgr.revalidateSession()).resolves.toBe("unreachable");
    expect(ipc.keychainDelete).not.toHaveBeenCalled();
  });
});

describe("AuthManager server switching", () => {
  it("clears the previous bearer before exposing a new server and restores each server's own session", async () => {
    const events: string[] = [];
    let persisted = "https://one.example";
    let base = persisted;
    let token: string | null = "one-token";
    vi.mocked(ipc.setServerUrl).mockImplementation(async (url) => {
      expect(base).toBe(persisted);
      persisted = url!;
    });
    vi.mocked(ipc.getServerUrl).mockImplementation(async () => persisted);
    vi.mocked(ipc.keychainGet).mockImplementation(async (key) => key.includes("two.example") ? "two-token" : "one-token");
    const mgr = new AuthManager(fakeApi({
      getBaseUrl: () => base,
      setBaseUrl: (url) => { events.push(`${url}:${token}`); base = url; },
      setToken: (value) => { token = value; },
      getSession: vi.fn(async () => ({ user: { id: token!, email: "demo@example.com", name: "Demo" }, activeOrganizationId: null })),
    }));
    expect((await mgr.setServerUrl("https://two.example"))?.user.id).toBe("two-token");
    expect(events[0]).toBe("https://two.example:null");
    expect((await mgr.setServerUrl("https://one.example"))?.user.id).toBe("one-token");
    expect(events[2]).toBe("https://one.example:null");
  });

  it("keeps the old client intact if persisting the destination fails", async () => {
    vi.mocked(ipc.setServerUrl).mockRejectedValueOnce(new Error("disk full"));
    const api = fakeApi({ setBaseUrl: vi.fn(), setToken: vi.fn() });
    const mgr = new AuthManager(api);
    await expect(mgr.setServerUrl("https://two.example")).rejects.toThrow("disk full");
    expect(api.setBaseUrl).not.toHaveBeenCalled();
    expect(api.setToken).not.toHaveBeenCalled();
    expect(mgr.getServerUrl()).toBe("http://localhost:3010");
  });
});

describe("AuthManager and a server changed mid sign-in", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a cancelled browser sign-in never uses its late code", async () => {
    let arrive!: (code: string) => void;
    vi.mocked(ipc.googleOauthAwait).mockReturnValueOnce(new Promise((r) => (arrive = r)));
    const api = fakeApi();
    const mgr = new AuthManager(api);
    const done = expect(mgr.signInWithProvider("google")).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(ipc.googleOauthAwait).toHaveBeenCalled());
    mgr.cancelProviderSignIn();
    arrive("late-code");
    await done;
    expect(api.exchangeDesktopCode).not.toHaveBeenCalled();
    expect(ipc.keychainSet).not.toHaveBeenCalled();
  });

  it("a password sign-in answered after the server changed gives no token to the new one", async () => {
    let answer!: (r: Response) => void;
    const calls: string[] = [];
    const api = new ApiClient({
      baseUrl: "https://one.example",
      fetchImpl: ((url: string) => {
        calls.push(url);
        return new Promise<Response>((r) => (answer = r));
      }) as never,
    });
    const mgr = new AuthManager(api);
    const done = expect(mgr.signIn({ email: "a@b.co", password: "pw" })).rejects.toThrow("server was changed");
    api.setBaseUrl("https://two.example");
    answer(new Response(JSON.stringify({ user: { id: "u1" }, token: "one-token" }), { status: 200, headers: { "set-auth-token": "one-token" } }));
    await done;
    expect(api.getToken()).toBeNull();
    expect(ipc.keychainSet).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

describe("AuthManager.init when the server cannot be reached", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the saved token and says it is waiting for the server, not signed out", async () => {
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    const api = fakeApi({
      setBaseUrl: vi.fn(),
      setToken: vi.fn(),
      getSession: vi.fn(async () => {
        throw new TypeError("Load failed");
      }),
    } as Partial<ApiClient>);
    const mgr = new AuthManager(api);
    expect(await mgr.init()).toBeNull();
    expect(mgr.waitingForServer).toBe(true);
    expect(ipc.keychainDelete).not.toHaveBeenCalled();
    // The retry: the server is back and the same token is good.
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    const session = { user: { id: "u1", email: "a@b.co", name: "" } };
    (api.getSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce(session);
    expect(await mgr.init()).toBe(session);
    expect(mgr.waitingForServer).toBe(false);
  });

  it("is not waiting when there is no saved token or the server refused it", async () => {
    const api = fakeApi({ setBaseUrl: vi.fn(), setToken: vi.fn(), getSession: vi.fn(async () => null) } as Partial<ApiClient>);
    const mgr = new AuthManager(api);
    expect(await mgr.init()).toBeNull();
    expect(mgr.waitingForServer).toBe(false);
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    expect(await mgr.init()).toBeNull();
    expect(mgr.waitingForServer).toBe(false);
    expect(ipc.keychainDelete).toHaveBeenCalled();
  });
});

describe("the account shown while the server can't be reached", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    vi.clearAllMocks();
    stored.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
    });
    return () => vi.unstubAllGlobals();
  });
  const user = { id: "u1", email: "a@b.co", name: "Ann", image: null };
  const manager = (getSession: () => Promise<unknown>) =>
    new AuthManager(fakeApi({ setBaseUrl: vi.fn(), setToken: vi.fn(), getSession: vi.fn(getSession) } as never));

  it("is remembered from the last good check, without the login", async () => {
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    await manager(async () => ({ user, activeOrganizationId: "o1" })).init();
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    const offline = manager(async () => { throw new TypeError("Load failed"); });
    expect(await offline.init()).toBeNull();
    expect(offline.savedAccount()).toEqual(user);
    expect([...stored.values()].join()).not.toContain("sess-1");
  });

  it("is forgotten once the server refuses the login", async () => {
    await manager(async () => ({ user, activeOrganizationId: null })).currentSession();
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    const refused = manager(async () => null);
    expect(refused.savedAccount()).toEqual(user);
    await refused.init();
    expect(refused.savedAccount()).toBeNull();
  });

  it("says a saved login is being checked only while the answer is out", async () => {
    let answer!: (v: unknown) => void;
    vi.mocked(ipc.keychainGet).mockResolvedValueOnce("sess-1");
    const mgr = manager(() => new Promise((r) => (answer = r)));
    const init = mgr.init();
    await vi.waitFor(() => expect(mgr.checkingSavedLogin).toBe(true));
    answer({ user, activeOrganizationId: null });
    await init;
    expect(mgr.checkingSavedLogin).toBe(false);
  });
});
