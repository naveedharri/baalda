import { describe, expect, it, vi } from "vitest";
import { nextVaultList, notifyVaultListChanged, onVaultListChanged } from "../vaultListLive";
import { CLIENT_CAPS, parseServerControl } from "../sync/vaultProtocol";

const org = (id: string, name = id, logo: string | null = null) => ({ id, name, slug: id, logo });

describe("the vault list while the app is open", () => {
  it("shows a vault made elsewhere, a new name and a new icon", () => {
    const shown = [org("a"), org("b")];
    expect(nextVaultList(shown, [org("a"), org("b"), org("c")], "a").map((o) => o.id)).toEqual(["a", "b", "c"]);
    expect(nextVaultList(shown, [org("a", "New"), org("b")], "a")[0].name).toBe("New");
    expect(nextVaultList(shown, [org("a"), org("b", "b", "x")], "a")[1].logo).toBe("x");
  });

  it("drops one that is gone, but never the open vault's row", () => {
    const shown = [org("a"), org("b"), org("c")];
    expect(nextVaultList(shown, [org("a"), org("c")], "a").map((o) => o.id)).toEqual(["a", "c"]);
    expect(nextVaultList(shown, [org("a"), org("c")], "b").map((o) => o.id)).toEqual(["a", "b", "c"]);
    expect(nextVaultList(shown, [], "b").map((o) => o.id)).toEqual(["b"]);
  });

  it("gives back the same list when nothing changed, so nothing redraws", () => {
    const shown = [org("a"), org("b")];
    expect(nextVaultList(shown, [org("a"), org("b")], null)).toBe(shown);
  });

  it("asks for the server's hint, reads it and passes it on", () => {
    expect(CLIENT_CAPS).toContain("vault-list");
    expect(parseServerControl(JSON.stringify({ t: "vaults-changed" }))).toEqual({ t: "vaults-changed" });
    const fn = vi.fn();
    const off = onVaultListChanged(fn);
    notifyVaultListChanged();
    off();
    notifyVaultListChanged();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
