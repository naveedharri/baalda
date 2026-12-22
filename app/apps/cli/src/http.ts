// Plain requests the commands make themselves (the sync engine has its own).

import { CliError, EXIT, NetworkError } from "./config";

declare const __CLI_VERSION__: string;
/** The npm package name: the one place it is written (not chosen for good yet). */
export const PACKAGE_NAME = "@baalda/cli";
export const VERSION: string = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "dev";

/** Names the system the way the server's sign-in notice reads it. */
export function userAgent(): string {
  const os =
    process.platform === "darwin"
      ? "Macintosh; Mac OS X"
      : process.platform === "win32"
        ? "Windows"
        : process.platform === "linux"
          ? "Linux"
          : process.platform;
  return `Baalda-CLI/${VERSION} (${os}; ${process.arch})`;
}

export function platformName(): "macos" | "windows" | "linux" | "other" {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return "other";
}

export interface CallOpts {
  token?: string;
  body?: unknown;
  /** Answer non-2xx instead of throwing. */
  raw?: boolean;
}

/** Why a request got no answer, in words (Node says "fetch failed" for most). */
export function whyUnreachable(e: unknown): string {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (err?.name === "TimeoutError") return "no answer within a minute";
  const code = err?.cause?.code ?? "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "no server by that name; check the address and the network";
  if (code === "ECONNREFUSED") return "nothing answered at that address; is the server running?";
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return "the connection was cut";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return "no answer";
  if (/CERT|SSL|TLS/i.test(code)) return `its security certificate was not accepted: ${code}`;
  return err?.cause?.message ?? err?.message ?? String(e);
}

export async function call<T = unknown>(
  server: string,
  method: string,
  path: string,
  opts: CallOpts = {},
): Promise<{ status: number; body: T }> {
  const url = new URL(path, server + "/");
  if (url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/auth/")) {
    url.searchParams.set("clientVersion", VERSION);
  }
  // Node's fetch marks requests the way browsers do, and the sign-in server
  // then wants an Origin: this program speaks for the server's own pages.
  const headers: Record<string, string> = {
    "user-agent": userAgent(),
    accept: "application/json",
    origin: new URL(server).origin,
  };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    throw new NetworkError(`Could not reach ${server} (${whyUnreachable(e)}).`, EXIT.error);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (res.status === 426) {
    throw new CliError(
      `This version of the Baalda command line is too old for this server. Update it: npm install -g ${PACKAGE_NAME}`,
      EXIT.updateNeeded,
    );
  }
  // A passing answer (any 5xx: a proxy in front of a restarting server, a busy
  // one, a server error; a timeout; a rate limit) is treated like no answer, as
  // the sync engine does: a run that keeps going asks again, no sooner than the
  // server's Retry-After, and a saved sign-in is never judged by it. Each keeps
  // the server's own words when it gave some.
  if (res.status >= 500 || res.status === 408 || res.status === 429) {
    const after = Number(res.headers.get("retry-after"));
    const said = typeof body === "object" && body ? ((body as { message?: string }).message ?? "") : "";
    throw new NetworkError(
      res.status === 429
        ? explain(429, body)
        : [502, 503, 504, 408].includes(res.status)
          ? `${server} is busy or restarting (${res.status}).`
          : `${server} had a problem (${res.status}${said ? `: ${said}` : ""}).`,
      EXIT.error,
      Number.isFinite(after) && after > 0 ? Math.min(after, 3600) * 1000 : undefined,
    );
  }
  if (!opts.raw && (res.status < 200 || res.status >= 300)) {
    const code = (body as { error?: string } | null)?.error;
    throw new CliError(
      explain(res.status, body),
      res.status === 401 || code === "token_sync_off" ? EXIT.signedOut : EXIT.error,
    );
  }
  return { status: res.status, body: body as T };
}

export function explain(status: number, body: unknown): string {
  const b = (body ?? {}) as { error?: string; message?: string; code?: string };
  const code = b.code ?? b.error;
  if (status === 401) return "You are signed out. Run: baalda login";
  if (code === "token_not_allowed")
    return "A token can only sync its own vault. Sign in as a person (baalda login) for this.";
  if (code === "token_wrong_vault") return "This token is for another vault.";
  if (code === "token_sync_off")
    return "This server doesn't take tokens for syncing right now. Ask whoever runs it, or sign in as a person: baalda login";
  if (code === "rate_limited" || status === 429) return "Too many tries. Wait a few minutes and try again.";
  const what = b.message && b.message !== code ? b.message : code;
  return `The server said no (${status}${what ? `: ${what}` : ""}).`;
}
