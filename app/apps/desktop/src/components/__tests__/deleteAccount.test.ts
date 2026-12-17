import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/auth/authManager", () => ({ authManager: { api: {} } }));
vi.mock("../../store", () => ({ useStore: Object.assign(() => "", { getState: () => ({}) }) }));
import { deleteRefusalMessage } from "../DeleteAccount";

describe("delete account wording (#453)", () => {
  it("shows the server's own words when it gives them", () => {
    expect(deleteRefusalMessage({ body: { message: "That password isn't right." } })).toBe("That password isn't right.");
  });
  it("says what to do when sign-in attempts are locked", () => {
    expect(deleteRefusalMessage({ body: { code: "TOO_MANY_ATTEMPTS" } })).toMatch(/Wait a few minutes/);
  });
  it("never leaves the person guessing", () => {
    expect(deleteRefusalMessage(new Error("boom"))).toMatch(/Nothing was changed/);
  });
});
