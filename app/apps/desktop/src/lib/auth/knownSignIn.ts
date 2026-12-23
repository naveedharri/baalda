// SPDX-License-Identifier: Apache-2.0
/**
 * The known-computer token a server hands back after a password sign-in
 * (server `auth/known-signin.ts`), kept per server and address. Sent with the
 * next password sign-in, it keeps this computer out of the lock that strangers'
 * wrong guesses put on the address. It only picks which failure count applies:
 * it opens nothing, so it lives beside other per-computer preferences.
 */
export const KNOWN_SIGNIN_HEADER = "X-Baalda-Known-Signin";

const keyOf = (server: string, email: string) => `baalda.knownSignin:${server}|${email.trim().toLowerCase()}`;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function knownSignIn(server: string, email: string): string | null {
  return storage()?.getItem(keyOf(server, email)) ?? null;
}

export function rememberKnownSignIn(server: string, email: string, token: string | null): void {
  if (!token || token.length > 200) return;
  try {
    storage()?.setItem(keyOf(server, email), token);
  } catch {
    /* storage full or off: the next sign-in just counts as a new computer */
  }
}
