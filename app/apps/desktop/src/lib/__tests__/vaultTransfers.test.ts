import { describe, expect, it, vi } from "vitest";
vi.mock("../auth/authManager", () => ({ authManager: { api: {} } }));
vi.mock("../../store", () => ({ useStore: { getState: () => ({}), subscribe: () => () => undefined } }));
import { pickOffer, acceptRefusalMessage } from "../vaultTransfers";
import { parseServerControl } from "../sync/vaultProtocol";

const offer = (orgId: string) => ({ orgId, orgName: "V " + orgId, fromName: "Ana", fromEmail: "a@x.test", expiresAt: "" });

describe("vault transfers (#452)", () => {
  it("shows the oldest offer not put off", () => {
    const list = [offer("a"), offer("b")];
    expect(pickOffer(list, new Set())?.orgId).toBe("a");
    expect(pickOffer(list, new Set(["a"]))?.orgId).toBe("b");
    expect(pickOffer(list, new Set(["a", "b"]))).toBeNull();
  });

  it("uses the server's words for a refused accept", () => {
    expect(acceptRefusalMessage({ body: { message: "Your plan has room for 1 synced vault." } })).toBe("Your plan has room for 1 synced vault.");
    expect(acceptRefusalMessage(new Error("x"))).toMatch(/couldn't be moved/);
  });

  it("reads the live frames", () => {
    expect(parseServerControl(JSON.stringify({ t: "vault-transfer", orgId: "o", orgName: "V", fromName: "Ana" }))).toEqual({ t: "vault-transfer", orgId: "o", orgName: "V", fromName: "Ana" });
    expect(parseServerControl(JSON.stringify({ t: "vault-transfer-gone", orgId: "o" }))).toEqual({ t: "vault-transfer-gone", orgId: "o" });
    expect(parseServerControl(JSON.stringify({ t: "vault-transfer", orgId: "" }))).toBeNull();
  });
});
