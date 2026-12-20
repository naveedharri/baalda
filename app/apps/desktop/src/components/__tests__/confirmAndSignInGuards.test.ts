// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const tree = read("../FileTree.tsx");
const auth = read("../AuthDialog.tsx");
const css = read("../../App.css");

describe("folder delete", () => {
  it("asks before a folder goes, and says it can't be undone", () => {
    expect(tree).toMatch(/menu\.node!\.data\.isDir \? setFolderToDelete\(menu\.node!\) : void handleDelete\(menu\.node!\)/);
    expect(tree).toContain('confirmLabel="Delete folder"');
    expect(tree).toContain("This can't be undone.");
  });
});

describe("Turn on sync sign-in card", () => {
  it("keeps its look while the account is being made", () => {
    // Read once at open: signing in clears the request before the card closes.
    expect(auth).toContain("const [syncAtOpen] = useState(isTurnOnSyncAfterAuthRequested);");
    expect(auth).not.toMatch(/contextProp \?\? \(isTurnOnSyncAfterAuthRequested\(\)/);
  });
});

describe("sidebar resize handle", () => {
  it("lets an open menu have the pointer", () => {
    expect(css).toMatch(/body:has\(\.context-menu\) \.sidebar-resizer \{\s*pointer-events: none;/);
  });
});
