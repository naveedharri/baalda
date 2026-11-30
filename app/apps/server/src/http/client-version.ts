import type { MiddlewareHandler } from "hono";

/**
 * Minimum supported desktop version for CONTENT WRITES (issue #251).
 *
 * An install that was closed for weeks starts its normal startup sync before
 * its auto-updater has replaced it. Builds before 0.1.49 have no empty-file
 * ingest guard, so a 0-byte file on disk becomes one delete covering a
 * populated note's whole text — pushed to the server, which accepted it
 * because nothing on the wire said how old the client was.
 *
 * The desktop now reports its version on those requests as the
 * {@link CLIENT_VERSION_PARAM} query parameter (the {@link CLIENT_VERSION_HEADER}
 * header is accepted too, for non-browser clients). A query parameter and not a
 * header because the webview is cross-origin to the API: a new header must be
 * listed in the CORS preflight, so a new desktop talking to a server that
 * predates this change would have EVERY request refused, while an unknown
 * query parameter is ignored. This gate refuses the routes a client needs
 * in order to push CRDT state — the per-doc sync token (the only key to a
 * Hocuspocus socket), the vault-channel token, and the batch push — with
 * `426 client_outdated`, before any of them does work.
 *
 * Why the token mint and not the Hocuspocus update itself: a CRDT client that
 * has applied an op keeps it, so a server that drops the update leaves the two
 * sides permanently unequal and the client re-pushes on every connect (see
 * `versions/shrink-guard.ts`). Refusing the KEY instead means an outdated
 * client never opens a writable socket at all; it sits at "can't sync" until
 * its updater (which talks to the release feed, not to this server) installs
 * the current build, and that build pushes through the guards it carries.
 * Every read route — the registry listing, sign-in, the session — stays open.
 *
 * A browser WebSocket cannot carry custom headers, which is the other reason
 * the mint is the layer: a token is only issued to a request that passed here.
 *
 * Policy, both read LIVE from the environment (like `billingEnabled`) so a test
 * can flip it and a self-host sees exactly what it configured:
 *  - `MIN_CLIENT_VERSION` — `x.y.z`; default {@link DEFAULT_MIN_CLIENT_VERSION}.
 *    `0` or `off` disables the version floor.
 *  - The RELEASE comes first: while the release watch (`sync/release-watch.ts`)
 *    knows the release feed, a raised floor applies only once every desktop
 *    platform has published a build at or above it. Platforms publish one at a
 *    time over about an hour, and a platform's build can fail and come later
 *    (0.1.115 on Windows), so a floor raised early would wall people in with
 *    nothing to update to. Below the hard safety floor never waits.
 *  - `MIN_CLIENT_VERSION_GRACE_MINUTES` — default 60; `0` disables. Used only
 *    while the release feed is unknown (watch off, unreachable, not read yet). For this
 *    long after the process boots, a RAISED floor only refuses clients below
 *    the hard safety floor {@link DEFAULT_MIN_CLIENT_VERSION}. The server
 *    deploys in minutes but the desktop release (four serial platform builds)
 *    takes far longer, so a floor raised in the same deploy as the release it
 *    needs would lock every running app out with nothing to update to. The
 *    rule is still: raise the floor at least one release AFTER the build it
 *    needs; the grace only keeps a mistake from stranding the fleet.
 *  - `UNVERSIONED_CLIENTS` — what a request with NO version header gets:
 *    `allow` (default) or `refuse`. A header that is present but unparsable is
 *    treated as missing.
 *
 * Why `allow` is the default even though the builds this exists to stop send
 * no header: so does every build released before the header, including the
 * current ones (0.1.49 and later) that are perfectly safe. Refusing them on
 * deploy would stop every installed app from syncing until it updated — their
 * edits would stay safe on disk, but "existing clients keep working" is the
 * rollout rule. So the version floor applies at once to every build that
 * reports itself, and an operator turns on `UNVERSIONED_CLIENTS=refuse` once
 * the header-sending release has rolled out (auto-update makes that days, not
 * months). Self-hosts with custom or older tooling simply leave it on `allow`.
 */

/** Query parameter the desktop sends on the gated routes; mirrored in the
 *  desktop's `src/lib/clientVersion.ts`. Keep the two in lockstep. */
export const CLIENT_VERSION_PARAM = "clientVersion";

/** Header alternative for non-browser clients (listed in the CORS allow-list
 *  so a future desktop may switch to it once servers have rolled out). */
export const CLIENT_VERSION_HEADER = "x-baalda-version";

/** The first release that ships the empty-file ingest guard. */
export const DEFAULT_MIN_CLIENT_VERSION = "0.1.49";

/** Machine-readable refusal code; the desktop surfaces it as "Update required". */
export const CLIENT_OUTDATED_CODE = "client_outdated";

type Version = readonly [number, number, number];

/**
 * The numeric `major.minor.patch` core of a version string, or null.
 *
 * A pre-release suffix (`0.1.73-staging.12`) is IGNORED rather than ranked
 * below its base the way semver would: a Staging build is cut from the same
 * code as the base it names, so `0.1.49-staging.3` carries the 0.1.49 guards
 * and must not be refused by a `0.1.49` floor.
 */
export function parseClientVersion(raw: string | null | undefined): Version | null {
  if (!raw) return null;
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+].*)?$/.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function below(a: Version, b: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

export interface ClientVersionPolicy {
  /** null = no floor. */
  min: Version | null;
  minRaw: string | null;
  allowUnversioned: boolean;
  /** Until this epoch ms, only the hard floor is enforced (see the grace note). */
  graceUntil: number;
  /**
   * Hold a raised floor back until every platform's build at or above it is
   * published ({@link setReleaseAvailability}). False where a caller wants the
   * floor exactly as configured (the vault-keys conversion gate).
   */
  releaseAware: boolean;
}

/**
 * Has every desktop platform published a build at or above this version?
 * null = unknown (no release feed read yet, or the watch is off).
 */
export type ReleaseAvailability = (min: Version) => boolean | null;

let releaseAvailability: ReleaseAvailability = () => null;

/** Wired from `index.ts` to the release watch; tests set it by hand. */
export function setReleaseAvailability(fn: ReleaseAvailability | null): void {
  releaseAvailability = fn ?? (() => null);
}

/** When this process started; the floor grace counts from here. */
const BOOTED_AT = Date.now();

const DEFAULT_GRACE_MINUTES = 60;

export function clientVersionPolicy(
  env: NodeJS.ProcessEnv = process.env,
  bootedAt: number = BOOTED_AT,
): ClientVersionPolicy {
  const rawMin = (env.MIN_CLIENT_VERSION ?? "").trim();
  let min: Version | null;
  let minRaw: string | null;
  if (rawMin === "") {
    min = parseClientVersion(DEFAULT_MIN_CLIENT_VERSION);
    minRaw = DEFAULT_MIN_CLIENT_VERSION;
  } else if (rawMin === "0" || rawMin.toLowerCase() === "off") {
    min = null;
    minRaw = null;
  } else {
    min = parseClientVersion(rawMin);
    if (!min) throw new Error(`MIN_CLIENT_VERSION must look like 0.1.49 (got "${rawMin}")`);
    minRaw = rawMin;
  }
  const unversioned = (env.UNVERSIONED_CLIENTS ?? "").trim().toLowerCase();
  if (unversioned !== "" && unversioned !== "allow" && unversioned !== "refuse") {
    throw new Error(`UNVERSIONED_CLIENTS must be "allow" or "refuse" (got "${unversioned}")`);
  }
  const rawGrace = (env.MIN_CLIENT_VERSION_GRACE_MINUTES ?? "").trim();
  const graceMinutes = rawGrace === "" ? DEFAULT_GRACE_MINUTES : Number(rawGrace);
  if (!Number.isFinite(graceMinutes) || graceMinutes < 0) {
    throw new Error(`MIN_CLIENT_VERSION_GRACE_MINUTES must be a number of minutes (got "${rawGrace}")`);
  }
  return {
    min,
    minRaw,
    allowUnversioned: unversioned !== "refuse",
    graceUntil: bootedAt + graceMinutes * 60_000,
    releaseAware: true,
  };
}

const HARD_FLOOR = parseClientVersion(DEFAULT_MIN_CLIENT_VERSION) as Version;

export type ClientVersionVerdict =
  | { ok: true }
  | { ok: false; reason: "missing" | "below_minimum"; minVersion: string | null };

/** Is a client that sent `header` allowed to write content? Pure. */
export function judgeClientVersion(
  header: string | null | undefined,
  policy: ClientVersionPolicy = clientVersionPolicy(),
  now: number = Date.now(),
): ClientVersionVerdict {
  const v = parseClientVersion(header);
  if (!v) {
    if (policy.allowUnversioned) return { ok: true };
    return { ok: false, reason: "missing", minVersion: policy.minRaw };
  }
  if (policy.min && below(v, policy.min)) {
    // A raised floor waits for its release to publish on every platform; the
    // hard safety floor never waits. Known release: it decides. Unknown: the
    // post-deploy grace window stands in for it.
    if (!below(v, HARD_FLOOR)) {
      const out = policy.releaseAware ? releaseAvailability(policy.min) : null;
      if (out === false) return { ok: true };
      if (out === null && now < policy.graceUntil) return { ok: true };
    }
    return { ok: false, reason: "below_minimum", minVersion: policy.minRaw };
  }
  return { ok: true };
}

/**
 * Hono middleware for a content-write route. Lets GET/HEAD/OPTIONS through
 * (reads and CORS preflights are never gated) and answers anything else from
 * an outdated client with `426 client_outdated`.
 */
/**
 * Rollout counters: how many gated requests arrived WITHOUT a version, with
 * one, and below the floor, since the last report. Logged as one line at most
 * every {@link STATS_INTERVAL_MS}, so an operator can watch `unversioned` fall
 * towards zero before setting `UNVERSIONED_CLIENTS=refuse`. Per process; no
 * ids, no paths.
 */
export interface ClientVersionStats {
  unversioned: number;
  versioned: number;
  belowMinimum: number;
  refused: number;
}

const STATS_INTERVAL_MS = 60 * 60_000;
let stats: ClientVersionStats = { unversioned: 0, versioned: 0, belowMinimum: 0, refused: 0 };
let statsSince = Date.now();

/** Read (and optionally reset) the counters. Exposed for tests. */
export function clientVersionStats(reset = false): ClientVersionStats {
  const out = { ...stats };
  if (reset) {
    stats = { unversioned: 0, versioned: 0, belowMinimum: 0, refused: 0 };
    statsSince = Date.now();
  }
  return out;
}

function count(raw: string | undefined, verdict: ClientVersionVerdict): void {
  if (parseClientVersion(raw)) stats.versioned++;
  else stats.unversioned++;
  if (!verdict.ok) {
    stats.refused++;
    if (verdict.reason === "below_minimum") stats.belowMinimum++;
  }
  const now = Date.now();
  if (now - statsSince < STATS_INTERVAL_MS) return;
  const minutes = Math.round((now - statsSince) / 60_000);
  const s = clientVersionStats(true);
  console.info(
    `[client-version] last ${minutes} min of content-write requests: ` +
      `unversioned=${s.unversioned} versioned=${s.versioned} below_minimum=${s.belowMinimum} refused=${s.refused}`,
  );
}

export function requireSupportedClient(): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
    const raw = c.req.header(CLIENT_VERSION_HEADER) ?? c.req.query(CLIENT_VERSION_PARAM);
    const verdict = judgeClientVersion(raw);
    count(raw, verdict);
    if (verdict.ok) return next();
    return c.json(
      {
        error: "This version of Baalda is too old to sync. Update the app to continue.",
        code: CLIENT_OUTDATED_CODE,
        reason: verdict.reason,
        minVersion: verdict.minVersion,
      },
      426,
    );
  };
}

/**
 * The first desktop release that understands vault keys (`crypto/`,
 * `docs/VAULT_KEYS.md`). A KEYED vault answers anything older with the same
 * `426 client_outdated` the version floor uses, because that is the one
 * refusal every older build already handles safely: it stops syncing, keeps
 * its local files and CRDT exactly as they are, and asks its updater for the
 * current build. The responses only a vault-key build understands
 * (`409 key_required`, vault-channel close 4409, a per-doc `key_required`
 * denial) never reach an old build through a gated route.
 *
 * Deliberately NOT {@link judgeClientVersion}: here a missing version always
 * means old (no `UNVERSIONED_CLIENTS=allow`) and there is no post-deploy grace
 * (the grace is exactly when old builds meet newly keyed vaults). No env var
 * lowers it. Unkeyed vaults never consult it. A request that presents a
 * VERIFIED vault key is capable whatever it reports (an old build cannot
 * forge one), see `crypto/transport.ts refuseKeyIncapableClient`.
 */
export const VAULT_KEYS_MIN_DESKTOP = "0.1.98";

const VAULT_KEYS_MIN = parseClientVersion(VAULT_KEYS_MIN_DESKTOP) as Version;

/** Does this reported version (query param or header) understand vault keys? Pure. */
export function isVaultKeyCapableVersion(raw: string | null | undefined): boolean {
  const v = parseClientVersion(raw);
  return v !== null && !below(v, VAULT_KEYS_MIN);
}

/** The version a request reports: the header first, then the query parameter. */
export function reportedClientVersion(c: {
  req: { header(name: string): string | undefined; query(name: string): string | undefined };
}): string | undefined {
  return c.req.header(CLIENT_VERSION_HEADER) ?? c.req.query(CLIENT_VERSION_PARAM);
}

/** The 426 body a keyed vault gives a build without vault keys. */
export function vaultKeysOutdatedBody(): {
  error: string;
  code: string;
  reason: "vault_keys";
  minVersion: string;
} {
  return {
    error: "This vault needs a newer version of Baalda. Update the app to continue.",
    code: CLIENT_OUTDATED_CODE,
    reason: "vault_keys",
    minVersion: VAULT_KEYS_MIN_DESKTOP,
  };
}
