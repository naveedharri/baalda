// SPDX-License-Identifier: Apache-2.0
// Getting started ticks its steps from what the app sees. The invite and AI
// steps are told by the places that actually do those things; when one of them
// stops telling, the step never ticks (an invite from the People page and a new
// MCP token both went unseen).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A Windows checkout has CRLF line ends.
const src = (p: string) => readFileSync(join(__dirname, "..", p), "utf8").replace(/\r\n/g, "\n");

describe("Getting started hears its steps", () => {
  it("the invite dialog says an invite went out", () => {
    const s = src("InvitePeopleDialog.tsx");
    expect(s).toMatch(/import \{ announceInvited \} from "..\/lib\/gettingStarted"/);
    expect(s).toMatch(/if \(out\.some\(\(r\) => !r\.error\)\) announceInvited\(orgId\)/);
  });

  it("making an MCP token says an AI can connect", () => {
    const s = src("McpTab.tsx");
    expect(s).toMatch(/import \{ AI_CONNECT \} from "..\/lib\/gettingStarted"/);
    expect(s).toMatch(/onCreated\(row\);\s*\n(\s*\/\/.*\n)*\s*window\.dispatchEvent\(new Event\(AI_CONNECT\)\)/);
  });

  it("an invite already waiting counts too", () => {
    expect(src("onboarding/GettingStarted.tsx")).toMatch(/memberCount > 1 \|\| pendingInvites > 0/);
  });
});
