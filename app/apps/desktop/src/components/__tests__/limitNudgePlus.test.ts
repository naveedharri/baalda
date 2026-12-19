// SPDX-License-Identifier: Apache-2.0
// The synced-vault nudge names Plus when it is offered (Plus syncs more vaults
// than Free), like the Upgrade window it opens; its button then says Upgrade.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(join(__dirname, "..", "LimitNudge.tsx"), "utf8");

describe("vault limit nudge", () => {
  it("passes the Plus offer to its words and to the window's reason", () => {
    expect(src).toMatch(/teamVaultLimitCopy\(n, plus\)/);
    expect(src).toMatch(/reason: vaultLimitReason\(n, plus\)/);
    expect(src).toMatch(/vaultUpgradeTarget\(n, plus\) === "Team" \? "Upgrade to Team" : "Upgrade"/);
  });
});
