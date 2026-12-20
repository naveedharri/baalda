// SPDX-License-Identifier: Apache-2.0
// Profile saves (#462): a picture alone carries the current name, so a server
// from before the fix (which refused any save without a name) still takes it;
// a refusal is said in words, never as the server's code.
import { describe, expect, it } from "vitest";
import { profileSaveError, profileUpdateBody, vaultIconSaveError } from "../profileAvatar";

describe("profileUpdateBody", () => {
  it("a picture alone goes with the current name", () => {
    expect(profileUpdateBody({ image: "character:baalda-3" }, "Ada")).toEqual({ name: "Ada", image: "character:baalda-3" });
    expect(profileUpdateBody({ image: null }, "Ada")).toEqual({ name: "Ada", image: null });
  });
  it("a name is sent as typed, and nothing is added when no name is known", () => {
    expect(profileUpdateBody({ name: "Ada L" }, "Ada")).toEqual({ name: "Ada L" });
    expect(profileUpdateBody({ name: "Ada L", image: "character:baalda-1" }, "Ada")).toEqual({ name: "Ada L", image: "character:baalda-1" });
    expect(profileUpdateBody({ image: "character:baalda-1" }, null)).toEqual({ image: "character:baalda-1" });
    expect(profileUpdateBody({ image: "character:baalda-1" }, "")).toEqual({ image: "character:baalda-1" });
  });
});

describe("profileSaveError", () => {
  it("says a refused name or picture in words", () => {
    expect(profileSaveError(new Error("invalid_name"))).not.toMatch(/invalid_/);
    expect(profileSaveError(new Error("invalid_profile_image"))).not.toMatch(/invalid_/);
    expect(profileSaveError(new Error("Network down"))).toBe("Network down");
    expect(vaultIconSaveError(new Error("invalid_vault_icon"))).not.toMatch(/invalid_/);
    expect(vaultIconSaveError(new Error("Network down"))).toBe("Couldn't change the vault icon: Network down");
  });
});
