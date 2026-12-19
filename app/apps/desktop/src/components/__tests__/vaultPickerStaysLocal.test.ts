// SPDX-License-Identifier: Apache-2.0
// A new vault, a new account's first one included, stays on this computer until
// the person turns on sync themselves (owner decision 2026-11-20, restated
// 2026-12-18). The welcome screen used to turn sync on right after sign-up.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

describe("new vaults start local", () => {
  it.each(["../VaultPicker.tsx", "../VaultSwitcher.tsx", "../onboarding/StartScreen.tsx", "../onboarding/EmptyVaultStart.tsx"])(
    "%s never turns sync on by itself",
    (file) => {
      const code = src(file).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(code).not.toMatch(/turnOnSyncNow\s*\(|enableSyncForVault\s*\(|requestTurnOnSyncAfterAuth\(\s*true/);
    },
  );
});
