// What a server's `/health` says about vault keys.

/**
 * - `none`: the server doesn't use vault keys (the default on one you run
 *   yourself): nothing to wait for, as in the app.
 * - `server`: it holds them; ask it to hold this vault's before the first pass.
 * - `tooOld`: it still expects the app to hold them, which the command line can't.
 */
export function keysOn(features: readonly string[]): "none" | "server" | "tooOld" {
  if (features.includes("server-keys")) return "server";
  return features.includes("vault-keys") ? "tooOld" : "none";
}
