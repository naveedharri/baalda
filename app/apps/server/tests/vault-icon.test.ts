import { describe, expect, it } from "vitest";
import { isValidVaultIcon, VAULT_ICON_MAX_CHARS } from "../src/auth/vault-icon.js";

describe("isValidVaultIcon", () => {
  it("accepts clearing, presets and small images", () => {
    expect(isValidVaultIcon(null)).toBe(true);
    expect(isValidVaultIcon(undefined)).toBe(true);
    expect(isValidVaultIcon("preset:book:violet")).toBe(true);
    expect(isValidVaultIcon("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAAA=")).toBe(true);
    expect(isValidVaultIcon("data:image/jpeg;base64,/9j/4AAEAAD/wAALCACAAIABAREA")).toBe(true);
  });

  it("refuses anything else", () => {
    expect(isValidVaultIcon("https://example.com/logo.png")).toBe(false);
    expect(isValidVaultIcon("javascript:alert(1)")).toBe(false);
    expect(isValidVaultIcon("data:image/svg+xml;base64,PHN2Zz4=")).toBe(false);
    expect(isValidVaultIcon("preset:book")).toBe(false);
    expect(isValidVaultIcon(42)).toBe(false);
    const huge = "data:image/png;base64," + "A".repeat(VAULT_ICON_MAX_CHARS);
    expect(isValidVaultIcon(huge)).toBe(false);
  });

  it("refuses a small file that claims a huge picture, or isn't one", () => {
    expect(isValidVaultIcon("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAdTAAAHUwCAYAAAA=")).toBe(false);
    expect(isValidVaultIcon("data:image/jpeg;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAAA=")).toBe(false);
    expect(isValidVaultIcon("data:image/png;base64,aGVsbG8=")).toBe(false);
  });
});
