// The local vault's page (Account Settings → Vaults → a local card): details,
// Turn on sync first, the card's actions after, destructive ones last.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LocalVaultPage } from "../AccountVaultPage";
import { localVaultPageDetails } from "../../lib/accountVaultPage";

const page = (over: Partial<Parameters<typeof LocalVaultPage>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(LocalVaultPage, {
      name: "Recipes",
      letter: "R",
      path: "/Users/me/Documents/Baalda Vaults/Recipes",
      shortPath: "Baalda Vaults › Recipes",
      isCurrent: false,
      busy: false,
      signedIn: true,
      turningOnSync: false,
      details: localVaultPageDetails({ path: "/Users/me/Documents/Baalda Vaults/Recipes", openedAt: 0, formatDate: (s) => s }),
      actions: [
        { key: "delete", label: "Delete vault", danger: true, title: "Moves its folder to the Trash", onSelect: vi.fn() },
        { key: "remove", label: "Remove from list", title: "Files stay on disk.", onSelect: vi.fn() },
      ],
      folderMissing: null,
      openFolderLabel: "Open vault in Finder",
      onSwitch: vi.fn(),
      onTurnOnSync: vi.fn(),
      onOpenFolder: vi.fn(),
      onBack: vi.fn(),
      ...over,
    }),
  );

describe("the local vault page", () => {
  it("leads with Turn on sync, then opening the folder, with Delete last", () => {
    const html = page();
    expect(html).toContain("Recipes");
    expect(html).toContain("Only on this computer");
    const order = ["Turn on sync", "Open vault in Finder", "Remove from list", "Delete vault"].map((s) => html.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it("offers Switch here for another vault and says Current for the open one", () => {
    expect(page()).toContain("Switch here");
    const open = page({ isCurrent: true });
    expect(open).toContain("Current");
    expect(open).not.toContain("Switch here");
  });
  it("asks to sign in first when signed out", () => {
    expect(page({ signedIn: false })).toContain(">Sign in<");
  });
  it("never repeats a row's title on its button", () => {
    const html = page();
    expect(html).toContain(">Turn on<");
    expect(html).toContain(">Remove<");
    expect(html).toContain(">Delete<");
    expect(html.split("Delete vault").length - 1).toBe(1);
    expect(html.split("Remove from list").length - 1).toBe(1);
  });
  it("says it is turning on while that runs", () => {
    expect(page({ turningOnSync: true })).toContain("Turning on…");
  });
});

describe("localVaultPageDetails", () => {
  it("names where it lives and, when known, when it was last opened", () => {
    const fmt = (iso: string) => "on " + iso.slice(0, 10);
    expect(localVaultPageDetails({ path: "/v/A", openedAt: Date.UTC(2026, 11, 1), formatDate: fmt })).toEqual([
      { key: "kept", label: "Kept", value: "Only on this computer" },
      { key: "folder", label: "Folder on this computer", value: "/v/A" },
      { key: "opened", label: "Last opened", value: "on 2026-12-01" },
    ]);
    for (const openedAt of [0, null, undefined, Number.NaN]) {
      expect(localVaultPageDetails({ path: "/v/A", openedAt, formatDate: fmt }).map((r) => r.key)).toEqual(["kept", "folder"]);
    }
  });
});
