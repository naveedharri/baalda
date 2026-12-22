import { describe, expect, it } from "vitest";
import { deviceKind, deviceMeta, deviceName, sortComputers } from "../computers";
import type { SignInRow } from "../api";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const row = (p: Partial<SignInRow>): SignInRow => ({
  id: "s",
  name: "a Mac",
  platform: "macos",
  signedInAt: "2026-12-01T09:00:00Z",
  lastUsedAt: "2026-12-13T11:59:00Z",
  thisComputer: false,
  needsAnswer: false,
  ...p,
});

describe("Your computers", () => {
  it("names each kind of computer plainly, and keeps a name the person gave", () => {
    expect(deviceName(row({ name: "a Mac", platform: "macos" }))).toBe("Mac");
    expect(deviceName(row({ name: "a Windows computer", platform: "windows" }))).toBe("Windows computer");
    expect(deviceName(row({ name: "a Linux computer", platform: "linux" }))).toBe("Linux computer");
    expect(deviceName(row({ name: "a computer or app", platform: null }))).toBe("Browser or app");
    expect(deviceName(row({ name: "a computer or app", platform: "mobile" }))).toBe("Phone or tablet");
    expect(deviceName(row({ name: "a computer or app", platform: "other" }))).toBe("Browser or app");
    expect(deviceName(row({ name: "Naveed's MacBook", platform: "macos" }))).toBe("Naveed's MacBook");
    expect(deviceName(row({ name: "the Baalda command line on a Mac", platform: "macos" }))).toBe("The Baalda command line on a Mac");
  });

  it("picks the icon from the platform", () => {
    expect(["macos", "windows", "linux", "mobile", "other", null, "beos"].map(deviceKind)).toEqual([
      "mac", "windows", "linux", "mobile", "other", "other", "other",
    ]);
  });

  it("says active now for this computer or a recent one, else when it was last seen", () => {
    expect(deviceMeta(row({ thisComputer: true, lastUsedAt: "2026-12-10T00:00:00Z" }), NOW)).toMatch(/^Active now · Signed in /);
    expect(deviceMeta(row({ lastUsedAt: "2026-12-13T11:57:00Z" }), NOW)).toMatch(/^Active now/);
    expect(deviceMeta(row({ lastUsedAt: "2026-12-13T09:00:00Z" }), NOW)).toMatch(/^Last seen 3 hours ago · Signed in /);
  });

  it("lists this computer first, then the most recently used", () => {
    const out = sortComputers([
      row({ id: "old", lastUsedAt: "2026-12-01T00:00:00Z" }),
      row({ id: "me", thisComputer: true, lastUsedAt: "2026-11-01T00:00:00Z" }),
      row({ id: "new", lastUsedAt: "2026-12-13T11:00:00Z" }),
    ]);
    expect(out.map((r) => r.id)).toEqual(["me", "new", "old"]);
  });
});
