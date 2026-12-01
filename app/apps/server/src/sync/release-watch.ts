/**
 * Release watcher: learn the latest desktop version and tell connected apps
 * (issue #269).
 *
 * A running app otherwise meets a new release only on its next updater poll
 * (every 15 minutes). The server already holds a live vault-channel socket to
 * every signed-in app, so it polls the release manifest itself — ONE request
 * per server instance, rather than a faster poll from every install — and, when
 * the version changes, sends each connection a `version-available` frame.
 *
 * The frame is a HINT and nothing more. The desktop answers it by running its
 * ordinary background update check, which fetches the manifest itself and
 * verifies the bundle's minisign signature, so a server can never deliver or
 * force an update — only make a check happen sooner. Clients that predate the
 * frame ignore an unknown `t`.
 *
 * Config (env):
 *  - `RELEASE_MANIFEST_URL` — the updater manifest to watch; defaults to the
 *    public release's `latest.json`. `off` disables the watcher entirely, as
 *    does an air-gapped host simply failing to fetch (logged once, retried).
 *  - `RELEASE_POLL_MINUTES` — default 5; `0` disables.
 *
 * The first successful fetch only RECORDS the version: announcing at startup
 * would make every app check at once after each server deploy for a release
 * they have most likely already installed. Only a change after that is sent.
 *
 * A release publishes ONE PLATFORM AT A TIME: each platform job rewrites
 * `latest.json` with its own entry added, about 15 minutes apart. So the hint
 * goes out again whenever the manifest names a platform it did not name before
 * for the same version: a Windows app hinted when the first Mac build landed
 * found nothing for itself and is waiting, and this tells it its build is out
 * now. The client's own check decides whether the build is for it.
 *
 * The watch also remembers the newest version it has seen for each platform
 * (`buildsAvailableAtLeast`), so the version floor (`http/client-version.ts`)
 * never refuses a build whose platform has nothing newer to update to yet.
 */

export const DEFAULT_RELEASE_MANIFEST_URL =
  "https://github.com/naveedharri/baalda/releases/latest/download/latest.json";

const FETCH_TIMEOUT_MS = 15_000;

/**
 * The desktop platforms every release publishes, as updater manifest keys
 * (`<os>-<arch>`; a bundle-specific key such as `darwin-aarch64-app` counts for
 * its platform). Keep in step with the release matrix in
 * `.github/workflows/release.yml`.
 */
export const RELEASE_PLATFORMS = ["darwin-aarch64", "darwin-x86_64", "linux-x86_64", "windows-x86_64"] as const;

export interface ReleaseWatchOptions {
  manifestUrl: string;
  intervalMs: number;
  /**
   * Called once per newly observed version (never for the first one seen), and
   * again for that version each time the manifest names a platform it did not
   * name before, with the platforms it names now.
   */
  onNewVersion: (version: string, platforms: string[]) => void;
  fetchImpl?: typeof fetch;
}

export interface ReleaseWatch {
  /** The latest version seen, or null before the first successful fetch. */
  latest(): string | null;
  /**
   * Has every platform in {@link RELEASE_PLATFORMS} published a build at or
   * above `min` (`x.y.z`)? null before the first successful fetch: nothing is
   * known yet. A platform this watch has never seen listed counts as not out.
   */
  buildsAvailableAtLeast(min: readonly [number, number, number]): boolean | null;
  /** One poll now (exposed for tests); never throws. */
  poll(): Promise<void>;
  stop(): void;
}

/** `version` out of an updater manifest body, or null when it has none. */
export function manifestVersion(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const v = (body as { version?: unknown }).version;
  if (typeof v !== "string") return null;
  const trimmed = v.trim().replace(/^v/, "");
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}([-+][0-9A-Za-z.-]{1,64})?$/.test(trimmed) ? trimmed : null;
}

/**
 * The platforms an updater manifest names, as `<os>-<arch>` (bundle suffixes
 * such as `-app` or `-nsis` folded into their platform), sorted. Entries without
 * a download url are not builds and are skipped.
 */
export function manifestPlatforms(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const platforms = (body as { platforms?: unknown }).platforms;
  if (!platforms || typeof platforms !== "object") return [];
  const out = new Set<string>();
  for (const [key, entry] of Object.entries(platforms as Record<string, unknown>)) {
    const m = /^([a-z0-9]{1,16})-([a-z0-9_]{1,16})(?:-[a-z0-9]{1,16})?$/.exec(key);
    if (!m) continue;
    const url = entry && typeof entry === "object" ? (entry as { url?: unknown }).url : undefined;
    if (typeof url !== "string" || url === "") continue;
    out.add(`${m[1]}-${m[2]}`);
  }
  return [...out].sort();
}

/** `x.y.z` core of a manifest version (a suffix is ignored, as the floor does). */
function versionCore(v: string): [number, number, number] | null {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareCore(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function createReleaseWatch(opts: ReleaseWatchOptions): ReleaseWatch {
  const doFetch = opts.fetchImpl ?? fetch;
  let latest: string | null = null;
  /** Platforms the manifest named for `latest`. */
  let latestPlatforms = new Set<string>();
  /** Newest version seen per platform since this process started. */
  const perPlatform = new Map<string, [number, number, number]>();
  let failing = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const poll = async (): Promise<void> => {
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await doFetch(opts.manifestUrl, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body: unknown = await res.json();
      const version = manifestVersion(body);
      if (!version) throw new Error("manifest has no version");
      if (failing) console.info("[release-watch] release manifest reachable again");
      failing = false;
      const platforms = manifestPlatforms(body);
      const core = versionCore(version);
      if (core) {
        for (const p of platforms) {
          const seen = perPlatform.get(p);
          if (!seen || compareCore(core, seen) > 0) perPlatform.set(p, core);
        }
      }
      const previous = latest;
      const previousPlatforms = latestPlatforms;
      latest = version;
      latestPlatforms = new Set(platforms);
      let announce: string | null = null;
      if (previous !== null && previous !== version) {
        announce = `new desktop release ${version}`;
      } else if (previous === version && platforms.some((p) => !previousPlatforms.has(p))) {
        announce = `desktop release ${version} now out for ${platforms.filter((p) => !previousPlatforms.has(p)).join(", ")}`;
      }
      if (announce) {
        console.info(`[release-watch] ${announce}; hinting connected apps`);
        try {
          opts.onNewVersion(version, platforms);
        } catch (err) {
          console.error("[release-watch] broadcast failed:", err);
        }
      }
    } catch (err) {
      // Once per outage: an air-gapped self-host would otherwise log this
      // every few minutes forever.
      if (!failing) {
        console.warn(
          `[release-watch] could not read the release manifest (${(err as Error)?.message ?? err}); will keep trying quietly`,
        );
      }
      failing = true;
    } finally {
      clearTimeout(abort);
    }
  };

  if (opts.intervalMs > 0) {
    void poll();
    timer = setInterval(() => void poll(), opts.intervalMs);
    timer.unref?.();
  }

  return {
    latest: () => latest,
    buildsAvailableAtLeast: (min) => {
      if (latest === null) return null;
      return RELEASE_PLATFORMS.every((p) => {
        const seen = perPlatform.get(p);
        return seen !== undefined && compareCore(seen, min) >= 0;
      });
    },
    poll,
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

let active: ReleaseWatch | null = null;

/** The server's running watch (set from `index.ts`), read by `GET /health`. */
export function setActiveReleaseWatch(watch: ReleaseWatch | null): void {
  active = watch;
}

/**
 * The newest desktop release and whether its build is out on EVERY platform,
 * for `GET /health` `desktopRelease`. A desktop raises the "Update required"
 * screen after failed installs only once this says `complete`: before that the
 * release is still publishing and a failure is expected to clear. null while
 * unknown (watch off, unreachable, not read yet).
 */
export function desktopReleaseStatus(): { version: string; complete: boolean } | null {
  const version = active?.latest() ?? null;
  if (!active || !version) return null;
  const core = versionCore(version);
  return { version, complete: core ? active.buildsAvailableAtLeast(core) === true : false };
}

/** The watcher's settings from the environment, or null when it is disabled. */
export function releaseWatchConfig(
  env: NodeJS.ProcessEnv = process.env,
): { manifestUrl: string; intervalMs: number } | null {
  const url = (env.RELEASE_MANIFEST_URL ?? "").trim();
  if (url.toLowerCase() === "off") return null;
  const raw = (env.RELEASE_POLL_MINUTES ?? "").trim();
  const minutes = raw === "" ? 5 : Number.parseInt(raw, 10);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return { manifestUrl: url || DEFAULT_RELEASE_MANIFEST_URL, intervalMs: minutes * 60_000 };
}
