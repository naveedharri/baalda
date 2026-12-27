// SPDX-License-Identifier: Apache-2.0
// A synced vault's folder never reads "Local only" while its sync starts
// again (a failed start turns syncEnabled off until its retry).
import { describe, expect, it } from "vitest";
import { isSyncedFolder } from "./syncedFolder";

const s = (syncEnabled: boolean, org: string | null, path: string | null) => ({
  syncEnabled,
  session: org === null ? null : { activeOrganizationId: org },
  vault: path === null ? null : { path },
});

describe("isSyncedFolder", () => {
  it("sync on is a synced folder", () => {
    expect(isSyncedFolder(s(true, null, "/v"), {})).toBe(true);
  });
  it("sync off between retries, the vault still opens with this folder: synced", () => {
    expect(isSyncedFolder(s(false, "o1", "/v"), { o1: "/v" })).toBe(true);
  });
  it("a folder no vault opens with is local", () => {
    expect(isSyncedFolder(s(false, "o1", "/other"), { o1: "/v" })).toBe(false);
    expect(isSyncedFolder(s(false, "o2", "/v"), { o1: "/v" })).toBe(false);
  });
  it("signed out or no folder: not claimed", () => {
    expect(isSyncedFolder(s(false, null, "/v"), { o1: "/v" })).toBe(false);
    expect(isSyncedFolder(s(false, "o1", null), { o1: "/v" })).toBe(false);
  });
  it("opened while the server can't be reached: the folder's own stamp answers", () => {
    const launch = { ...s(false, null, "/v"), authOffline: true };
    expect(isSyncedFolder({ ...launch, openFolderIsSynced: true }, {})).toBe(true);
    expect(isSyncedFolder({ ...launch, openFolderIsSynced: false }, {})).toBe(false);
    expect(isSyncedFolder({ ...launch, openFolderIsSynced: null }, {})).toBe(false);
    // Really signed out: nothing is about to sync.
    expect(isSyncedFolder({ ...launch, authOffline: false, openFolderIsSynced: true }, {})).toBe(false);
  });
});
