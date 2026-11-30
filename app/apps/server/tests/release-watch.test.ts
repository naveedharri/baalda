import { describe, expect, it, vi } from "vitest";
import {
  createReleaseWatch,
  DEFAULT_RELEASE_MANIFEST_URL,
  desktopReleaseStatus,
  setActiveReleaseWatch,
  manifestPlatforms,
  manifestVersion,
  RELEASE_PLATFORMS,
  releaseWatchConfig,
} from "../src/sync/release-watch.js";

/**
 * #269: the server learns the latest desktop version and hints connected apps
 * only when it CHANGES — never on its first look, never on a failed fetch.
 */

function manifestFetch(versions: Array<string | Error>) {
  let i = 0;
  return (async () => {
    const v = versions[Math.min(i++, versions.length - 1)];
    if (v instanceof Error) throw v;
    return new Response(JSON.stringify({ version: v, platforms: {} }), { status: 200 });
  }) as unknown as typeof fetch;
}

describe("release watch", () => {
  it("reads the version out of an updater manifest, strictly", () => {
    expect(manifestVersion({ version: "0.1.80" })).toBe("0.1.80");
    expect(manifestVersion({ version: "v0.1.80" })).toBe("0.1.80");
    expect(manifestVersion({ version: "0.1.80-staging.4" })).toBe("0.1.80-staging.4");
    expect(manifestVersion({ version: "<script>" })).toBeNull();
    expect(manifestVersion({})).toBeNull();
    expect(manifestVersion(null)).toBeNull();
  });

  it("records the first version silently and announces only a change", async () => {
    const onNewVersion = vi.fn();
    const watch = createReleaseWatch({
      manifestUrl: "http://example.invalid/latest.json",
      intervalMs: 0, // driven by hand
      onNewVersion,
      fetchImpl: manifestFetch(["0.1.79", "0.1.79", "0.1.80", "0.1.80"]),
    });
    await watch.poll();
    expect(watch.latest()).toBe("0.1.79");
    await watch.poll();
    expect(onNewVersion).not.toHaveBeenCalled();
    await watch.poll();
    expect(onNewVersion).toHaveBeenCalledWith("0.1.80", []);
    await watch.poll();
    expect(onNewVersion).toHaveBeenCalledTimes(1);
    watch.stop();
  });

  it("survives an unreachable manifest (air-gapped host) without announcing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onNewVersion = vi.fn();
    const watch = createReleaseWatch({
      manifestUrl: "http://example.invalid/latest.json",
      intervalMs: 0,
      onNewVersion,
      fetchImpl: manifestFetch([new Error("offline"), new Error("offline")]),
    });
    await watch.poll();
    await watch.poll();
    expect(watch.latest()).toBeNull();
    expect(onNewVersion).not.toHaveBeenCalled();
    // Logged once per outage, not once per poll.
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("reads the platforms out of a manifest, folding bundle keys into their platform", () => {
    const entry = { url: "https://x.test/b", signature: "s" };
    expect(
      manifestPlatforms({
        platforms: {
          "darwin-aarch64": entry,
          "darwin-aarch64-app": entry,
          "linux-x86_64-appimage": entry,
          "windows-x86_64": { signature: "no url" },
          "<bad>": entry,
        },
      }),
    ).toEqual(["darwin-aarch64", "linux-x86_64"]);
    expect(manifestPlatforms({})).toEqual([]);
  });

  /** A manifest naming `platforms` for `version`, the way each release job rewrites it. */
  function stagedFetch(steps: Array<[string, string[]]>) {
    let i = 0;
    return (async () => {
      const [version, names] = steps[Math.min(i++, steps.length - 1)];
      const platforms = Object.fromEntries(names.map((p) => [p, { url: `https://x.test/${p}`, signature: "s" }]));
      return new Response(JSON.stringify({ version, platforms }), { status: 200 });
    }) as unknown as typeof fetch;
  }

  it("hints again each time another platform's build of the release lands", async () => {
    const all = [...RELEASE_PLATFORMS];
    const onNewVersion = vi.fn();
    const watch = createReleaseWatch({
      manifestUrl: "http://example.invalid/latest.json",
      intervalMs: 0,
      onNewVersion,
      fetchImpl: stagedFetch([
        ["0.1.79", all],
        ["0.1.80", ["darwin-aarch64"]],
        ["0.1.80", ["darwin-aarch64"]],
        ["0.1.80", ["darwin-aarch64", "darwin-x86_64"]],
        ["0.1.80", all],
        ["0.1.80", all],
      ]),
    });
    for (let i = 0; i < 6; i++) await watch.poll();
    expect(onNewVersion.mock.calls).toEqual([
      ["0.1.80", ["darwin-aarch64"]],
      ["0.1.80", ["darwin-aarch64", "darwin-x86_64"]],
      ["0.1.80", all.slice().sort()],
    ]);
    watch.stop();
  });

  it("says a version's builds are all out only once every platform has one at or above it", async () => {
    const all = [...RELEASE_PLATFORMS];
    const noWindows = all.filter((p) => p !== "windows-x86_64");
    const watch = createReleaseWatch({
      manifestUrl: "http://example.invalid/latest.json",
      intervalMs: 0,
      onNewVersion: () => {},
      fetchImpl: stagedFetch([
        ["0.1.114", all],
        ["0.1.115", noWindows], // Windows build failed
        ["0.1.116", all],
      ]),
    });
    expect(watch.buildsAvailableAtLeast([0, 1, 114])).toBeNull(); // nothing read yet
    await watch.poll();
    expect(watch.buildsAvailableAtLeast([0, 1, 114])).toBe(true);
    await watch.poll();
    // Windows still has 0.1.114: a 0.1.114 floor holds, a 0.1.115 floor waits.
    expect(watch.buildsAvailableAtLeast([0, 1, 114])).toBe(true);
    expect(watch.buildsAvailableAtLeast([0, 1, 115])).toBe(false);
    await watch.poll();
    expect(watch.buildsAvailableAtLeast([0, 1, 115])).toBe(true);
    expect(watch.buildsAvailableAtLeast([0, 1, 117])).toBe(false);
  });

  it("counts a platform it has never seen listed as not out (a server booted mid-release)", async () => {
    const watch = createReleaseWatch({
      manifestUrl: "http://example.invalid/latest.json",
      intervalMs: 0,
      onNewVersion: () => {},
      fetchImpl: stagedFetch([["0.1.116", ["darwin-aarch64"]]]),
    });
    await watch.poll();
    expect(watch.buildsAvailableAtLeast([0, 1, 49])).toBe(false);
  });

  it("reports the newest release and whether it is out everywhere, for /health", async () => {
    const all = [...RELEASE_PLATFORMS];
    const watch = createReleaseWatch({
      manifestUrl: "http://example.invalid/latest.json",
      intervalMs: 0,
      onNewVersion: () => {},
      fetchImpl: stagedFetch([
        ["0.1.116", all.filter((p) => p !== "windows-x86_64")],
        ["0.1.116", all],
      ]),
    });
    setActiveReleaseWatch(null);
    expect(desktopReleaseStatus()).toBeNull();
    setActiveReleaseWatch(watch);
    expect(desktopReleaseStatus()).toBeNull(); // nothing read yet
    await watch.poll();
    expect(desktopReleaseStatus()).toEqual({ version: "0.1.116", complete: false });
    await watch.poll();
    expect(desktopReleaseStatus()).toEqual({ version: "0.1.116", complete: true });
    setActiveReleaseWatch(null);
  });

  it("is configurable and can be turned off", () => {
    expect(releaseWatchConfig({})).toEqual({
      manifestUrl: DEFAULT_RELEASE_MANIFEST_URL,
      intervalMs: 5 * 60_000,
    });
    expect(releaseWatchConfig({ RELEASE_MANIFEST_URL: "off" })).toBeNull();
    expect(releaseWatchConfig({ RELEASE_POLL_MINUTES: "0" })).toBeNull();
    expect(
      releaseWatchConfig({ RELEASE_MANIFEST_URL: "https://x.test/m.json", RELEASE_POLL_MINUTES: "2" }),
    ).toEqual({ manifestUrl: "https://x.test/m.json", intervalMs: 120_000 });
  });
});
