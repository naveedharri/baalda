// Auth orchestration (spec 04 §7). Ties the typed HTTP client (`api.ts`) to the
// OS keychain (`ipc.ts`) and the persisted server URL. Owns the single shared
// ApiClient instance so the sync layer reuses the same base URL + bearer token.
//
// Session tokens are captured from Better Auth's `set-auth-token` header and
// stored ONLY in the OS keychain — never localStorage/plaintext.

import {
  ApiClient,
  DEFAULT_SERVER_URL,
  resolveServerUrl,
  type AuthUser,
  type SessionInfo,
  type SocialProvider,
} from "../api";
import * as ipc from "../ipc";
import { rememberServer } from "./recentServers";
import { DESKTOP_AUTH_BEGIN, serverFeatures } from "../serverFeatures";
import type { SessionVerdict } from "../sync/sessionGuard";

/**
 * Keychain key namespace. Bumped from `session:` when macOS builds started being
 * signed with a Developer ID certificate (v0.1.10).
 *
 * A macOS keychain item's ACL is bound to the code identity of the app that
 * CREATED it. Every build up to and including v0.1.8 was ad-hoc signed
 * (`Signature=adhoc`, no team), so the items those builds wrote are owned by an
 * identity the signed app cannot match. Reading one back does not fail quietly —
 * macOS puts up "Baalda wants to use your confidential information", asking for
 * the user's *login keychain password*. That is indistinguishable from malware
 * to most people, and denying it is worse than it looks: writing the session
 * back needs the same ACL, so a denied user is asked to sign in on every launch,
 * forever.
 *
 * Changing the prefix means the signed app looks up a key that does not exist —
 * no item, no ACL check, no prompt. It signs in once and creates an item it
 * genuinely owns, and is never prompted again. The orphaned `session:` items are
 * left alone deliberately: deleting them needs the very permission we are
 * avoiding asking for.
 */
const KEY_PREFIX = "session-v2:";

/** Who is signed in, for showing them while the server can't be asked. Never a login. */
export type SavedAccount = Pick<AuthUser, "id" | "email" | "name" | "image">;
const SAVED_ACCOUNT_PREFIX = "context.savedAccount:";

export class AuthManager {
  /** The single shared client; the sync layer imports this too. */
  readonly api: ApiClient;
  private serverUrl: string;

  constructor(api?: ApiClient) {
    this.api = api ?? new ApiClient();
    this.serverUrl = this.api.getBaseUrl();
  }

  getServerUrl(): string {
    return this.serverUrl;
  }

  /** Keychain namespace is per-server so multiple servers don't collide. */
  private keychainKey(url = this.serverUrl): string {
    return KEY_PREFIX + url;
  }

  /**
   * Load the configured server URL + restore a persisted session on launch.
   * Returns the live session, or null if signed out / token invalid / offline.
   */
  async init(): Promise<SessionInfo | null> {
    this.waiting = false;
    this.checking = false;
    try {
      // `resolveServerUrl` — not the raw persisted value — so a dev build that
      // was once pointed at the managed instance doesn't silently keep talking
      // to production on every later launch.
      const url = resolveServerUrl(await ipc.getServerUrl());
      this.serverUrl = stripSlash(url);
      this.api.setBaseUrl(this.serverUrl);
    } catch {
      /* config unavailable — fall back to the default URL */
    }

    rememberServer(this.serverUrl);
    let token: string | null = null;
    try {
      token = await ipc.keychainGet(this.keychainKey());
    } catch {
      token = null;
    }
    if (!token) return null;

    this.api.setToken(token);
    this.checking = true;
    try {
      const session = await this.api.getSession();
      if (!session) {
        // Token invalid/revoked — drop it.
        await this.clearToken();
        return null;
      }
      this.saveAccount(session.user);
      return session;
    } catch {
      // Network error (server down): keep the token for a later retry, but we
      // are effectively signed out for now (the app stays usable offline).
      // `waitingForServer` tells the store to retry rather than ask the
      // person to sign in: a launch before the network is up used to read as
      // "Signed out" for good, with a perfectly valid token in the keychain.
      this.waiting = true;
      return null;
    } finally {
      this.checking = false;
    }
  }

  private waiting = false;
  private checking = false;

  /** True while `init()` has a saved login and the server hasn't answered yet. */
  get checkingSavedLogin(): boolean {
    return this.checking;
  }

  /**
   * The account last seen signed in on this server, to show while it can't be
   * reached. Display only: nothing may treat it as a session.
   */
  savedAccount(): SavedAccount | null {
    try {
      const saved = JSON.parse(localStorage.getItem(this.savedAccountKey()) ?? "null") as SavedAccount | null;
      return saved && typeof saved.id === "string" && typeof saved.email === "string" ? saved : null;
    } catch {
      return null;
    }
  }

  private savedAccountKey(): string {
    return `${SAVED_ACCOUNT_PREFIX}${this.serverUrl}`;
  }

  private saveAccount({ id, email, name, image }: AuthUser): void {
    try {
      localStorage.setItem(this.savedAccountKey(), JSON.stringify({ id, email, name, image }));
    } catch {
      /* no storage, or full: the account just isn't shown offline */
    }
  }

  /**
   * True after `init()` found a saved token but could not reach the server to
   * check it. Cleared by the next `init()`, a sign-in or a sign-out.
   */
  get waitingForServer(): boolean {
    return this.waiting;
  }

  /** Change + persist the server URL. Restores that server's token if present. */
  async setServerUrl(url: string): Promise<SessionInfo | null> {
    const clean = stripSlash(url) || DEFAULT_SERVER_URL;
    // Persist first: a failed config write must leave the current client intact.
    await ipc.setServerUrl(clean);
    this.cancelProviderSignIn();
    // Never expose the old server's bearer token under the new base URL.
    this.api.setToken(null);
    this.serverUrl = clean;
    this.api.setBaseUrl(clean);
    return this.init();
  }

  async signUp(input: { email: string; password: string; name: string }): Promise<AuthUser> {
    this.cancelProviderSignIn();
    const key = this.keychainKey();
    const { user, token } = await this.api.signUp(input);
    if (token) await ipc.keychainSet(key, token);
    return user;
  }

  async signIn(input: { email: string; password: string }): Promise<AuthUser> {
    this.cancelProviderSignIn();
    const key = this.keychainKey();
    const { user, token } = await this.api.signIn(input);
    this.waiting = false;
    if (token) await ipc.keychainSet(key, token);
    return user;
  }

  /**
   * Google or Microsoft sign-in via the system browser + a loopback handoff (spec 04 §7).
   * The Rust core owns the 127.0.0.1 listener; we bridge it to the server's
   * social flow and the one-time-code exchange, then persist the token exactly
   * like an email/password sign-in.
   */
  async signInWithProvider(provider: SocialProvider): Promise<AuthUser> {
    // The browser part can take minutes. Cancelling it, another sign-in, signing
    // out or another server ends it: its late code is then never used.
    const flow = ++this.providerFlow;
    const server = this.serverUrl;
    const key = this.keychainKey();
    const stillWanted = () => {
      if (flow !== this.providerFlow || server !== this.serverUrl) throw new Error("Sign-in cancelled");
    };
    const { port, state } = await ipc.googleOauthListen();
    // Embed the loopback listener's single-use nonce in the callback URL. The
    // server's `finish` only sets `code`/`error`, so this `state` survives the
    // round-trip and the Rust listener rejects any callback that doesn't echo
    // it — blocking a local process from injecting its own auth code.
    const redirect = `http://127.0.0.1:${port}/cb?state=${encodeURIComponent(state)}`;
    const callbackURL = `${server}/api/desktop-auth/finish?redirect=${encodeURIComponent(
      redirect,
    )}`;
    // A refused sign-in (no account link, sign-up off, no email…) comes back
    // through the same handoff with `?error=<code>`, which the loopback turns
    // into a rejected await below instead of a silent wait until the timeout.
    // A server that offers it starts the sign-in in the browser itself, which
    // ties the handoff to that browser (no extra click); an older one keeps
    // the call made from here.
    const features = await serverFeatures(server, () => this.api.getHealth(server));
    stillWanted();
    const authorizeUrl = features.has(DESKTOP_AUTH_BEGIN)
      ? `${server}/api/desktop-auth/begin?provider=${encodeURIComponent(provider)}&redirect=${encodeURIComponent(redirect)}`
      : await this.api.socialSignInUrl(provider, callbackURL, callbackURL);
    stillWanted();
    await ipc.openExternal(authorizeUrl);
    const code = await ipc.googleOauthAwait();
    stillWanted();
    const { user, token } = await this.api.exchangeDesktopCode(code);
    this.waiting = false;
    if (token) await ipc.keychainSet(key, token);
    // Return only after the exchange and keychain write have succeeded. This
    // invokes the running native process directly, so dev/staging/production
    // installs cannot steal the handoff through a shared URL scheme. Focus is
    // a courtesy: an OS refusal must not turn a valid session into an error.
    try {
      await ipc.googleOauthReturnToApp();
    } catch (e) {
      console.warn("[oauth] sign-in completed but the app could not be focused", e);
    }
    return user;
  }

  private providerFlow = 0;

  /** Stop waiting for a browser sign-in; whatever it still brings is ignored. */
  cancelProviderSignIn(): void {
    this.providerFlow++;
  }

  async signOut(): Promise<void> {
    this.cancelProviderSignIn();
    try {
      await this.api.signOut();
    } finally {
      await this.clearToken();
    }
  }

  async currentSession(): Promise<SessionInfo | null> {
    const server = this.serverUrl;
    const session = await this.api.getSession();
    if (session && server === this.serverUrl) this.saveAccount(session.user);
    return session;
  }

  /**
   * Re-check the stored session against the server, and drop it if it is gone.
   *
   * The same question `init()` asks on launch, asked MID-RUN: the sync layer
   * calls this when a token mint comes back 401, because that is the only signal
   * a session that expired or was revoked while the app was open ever produces
   * (see `sync/sessionGuard.ts`). It is deliberately the whole decision — the
   * caller acts on the verdict and never on the 401 alone.
   *
   * `getSession()` already draws the only line that matters: `null` means the
   * server ANSWERED that there is no session (401/403, or Better Auth's literal
   * null body), while anything it cannot make sense of throws and keeps the
   * token. So `gone` clears the keychain exactly like `init()`'s invalid-token
   * branch, and an unreachable server changes nothing at all.
   */
  async revalidateSession(): Promise<SessionVerdict> {
    let session: SessionInfo | null;
    try {
      session = await this.api.getSession();
    } catch {
      return "unreachable"; // server down / offline — decide nothing
    }
    if (session) return "valid";
    await this.clearToken();
    return "gone";
  }

  private async clearToken(): Promise<void> {
    this.waiting = false;
    this.api.setToken(null);
    try {
      localStorage.removeItem(this.savedAccountKey());
    } catch {
      /* no storage */
    }
    try {
      await ipc.keychainDelete(this.keychainKey());
    } catch {
      /* best-effort */
    }
  }
}

function stripSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/** Process-wide singleton; the shared ApiClient lives on `authManager.api`. */
export const authManager = new AuthManager();
export const api = authManager.api;
