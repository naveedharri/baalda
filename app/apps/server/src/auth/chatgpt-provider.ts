// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { cleanName } from "./names.js";

/**
 * "Continue with ChatGPT": OpenAI's OpenID Connect sign-in, identity only (no
 * access to the person's conversations or plan).
 *
 * Better Auth has no built-in provider for it, and its generic OAuth plugin
 * comes back on another path (`/oauth2/callback/*`) that our browser check
 * (oauth-state-binding.ts) does not cover. So the provider is added to the
 * same list Google and Microsoft are on: same start, same
 * `/api/auth/callback/chatgpt`, same checks, same error hand-back.
 *
 * The ID token is verified here (signature, issuer, our client id, expiry and
 * the nonce of this very sign-in) before anything in it is read. An address
 * OpenAI has not verified is treated as no address: the sign-in is refused, so
 * nobody can hold or join an account under someone else's.
 */
export const CHATGPT_PROVIDER_ID = "chatgpt";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const TIMEOUT_MS = 15_000;

export interface ChatgptClient {
  clientId: string;
  /** Unset for a client OpenAI registered as public. */
  clientSecret?: string | undefined;
}

/** The nonce of one sign-in, made from its PKCE verifier: that is random, used
 *  once and never leaves the server, so nothing more has to be stored. */
export function nonceFor(codeVerifier: string): string {
  return createHash("sha256").update(`chatgpt-nonce\0${codeVerifier}`).digest("base64url");
}

const challengeFor = (codeVerifier: string) => createHash("sha256").update(codeVerifier).digest("base64url");

/** RFC 6749 §2.3.1: both halves are form-encoded before the base64. */
const formEncode = (v: string) => new URLSearchParams({ v }).toString().slice(2);

export function authorizeUrl(client: ChatgptClient, p: { state: string; codeVerifier: string; redirectURI: string }): URL {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: p.redirectURI,
    response_type: "code",
    scope: "openid profile email",
    state: p.state,
    code_challenge: challengeFor(p.codeVerifier),
    code_challenge_method: "S256",
    nonce: nonceFor(p.codeVerifier),
  }).toString();
  return url;
}

/** What a verified token may tell Better Auth about the person. No picture: it
 *  lives on a host the app does not load photos from (profile-image.ts). */
export function chatgptUserFields(claims: JWTPayload) {
  const email = typeof claims.email === "string" ? claims.email.trim() : "";
  // Exactly `true`: "true", 1 or a missing claim is not a yes.
  const verified = email !== "" && claims.email_verified === true;
  return {
    id: String(claims.sub),
    name: cleanName(claims.name),
    email: verified ? email : null,
    emailVerified: verified,
  };
}

export function chatgptSignIn(client: ChatgptClient) {
  // Keys are fetched on first use, cached, and read again for an unknown one.
  const keys = createRemoteJWKSet(new URL(JWKS_URL), { timeoutDuration: TIMEOUT_MS });

  const provider = {
    id: CHATGPT_PROVIDER_ID,
    name: "ChatGPT",
    async createAuthorizationURL(p: { state: string; codeVerifier: string; redirectURI: string }) {
      return authorizeUrl(client, p);
    },
    async validateAuthorizationCode(p: { code: string; codeVerifier?: string; redirectURI: string }) {
      if (!p.codeVerifier) throw new Error("ChatGPT sign-in: no code verifier");
      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      };
      if (client.clientSecret) {
        const pair = `${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`;
        headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
      }
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: p.code,
          redirect_uri: p.redirectURI,
          client_id: client.clientId,
          code_verifier: p.codeVerifier,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // The status only: the body can name the person or the code.
      if (!res.ok) throw new Error(`ChatGPT sign-in: the code was not accepted (${res.status})`);
      const { id_token: idToken } = (await res.json()) as { id_token?: unknown };
      if (typeof idToken !== "string") throw new Error("ChatGPT sign-in: no ID token");
      const { payload } = await jwtVerify(idToken, keys, {
        issuer: ISSUER,
        audience: client.clientId,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "exp", "iat"],
        clockTolerance: 5,
      });
      if (payload.nonce !== nonceFor(p.codeVerifier)) throw new Error("ChatGPT sign-in: the token is for another sign-in");
      if (typeof payload.sub !== "string" || payload.sub.trim() === "") throw new Error("ChatGPT sign-in: no subject");
      // Only the checked claims go on. `raw` is never written to the account
      // row, so no OpenAI token is kept.
      return { raw: payload as Record<string, unknown> };
    },
    async getUserInfo(tokens: { raw?: Record<string, unknown> }) {
      const claims = tokens.raw as JWTPayload | undefined;
      if (!claims?.sub) return null;
      return { user: chatgptUserFields(claims), data: claims };
    },
  };

  return {
    id: "chatgpt-sign-in",
    init: (ctx) => ({
      // No `verifyIdToken`: a token posted straight to /sign-in/social is refused.
      context: { socialProviders: [...ctx.socialProviders, provider as unknown as (typeof ctx.socialProviders)[number]] },
    }),
  } satisfies BetterAuthPlugin;
}
