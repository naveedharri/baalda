// SPDX-License-Identifier: Apache-2.0
/**
 * Account Settings → Profile → "Sign-in": the ways an account can sign in, in
 * plain words. From Better Auth's linked accounts (`list-accounts`), so it
 * lists every way that works, not just the one used this time.
 */
const LABELS: ReadonlyArray<readonly [id: string, label: string]> = [
  ["credential", "Password"],
  ["google", "Google"],
  ["microsoft", "Microsoft"],
  ["chatgpt", "ChatGPT"],
];

export interface SignInMethod {
  id: string;
  label: string;
}

/** Fixed order, each once; a provider this app doesn't know is left out
 *  rather than shown as a raw id. */
export function signInMethods(providerIds: readonly string[]): SignInMethod[] {
  const have = new Set(providerIds);
  return LABELS.filter(([id]) => have.has(id)).map(([id, label]) => ({ id, label }));
}

export function signInMethodLabels(providerIds: readonly string[]): string[] {
  return signInMethods(providerIds).map((m) => m.label);
}
