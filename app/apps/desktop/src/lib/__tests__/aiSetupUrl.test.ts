import { describe, expect, it } from "vitest";
import { parseHealth, trustedGuideUrl } from "../serverFeatures";
import { setupPrompt } from "../vault/templates";

describe("the setup guide's address", () => {
  it("is read from the health answer when it is an http(s) address", () => {
    expect(parseHealth({ ok: true, aiSetupUrl: "https://example.com/guide.md" })?.aiSetupUrl).toBe("https://example.com/guide.md");
    expect(parseHealth({ ok: true, aiSetupUrl: "http://localhost:3000/setup.md" })?.aiSetupUrl).toBe("http://localhost:3000/setup.md");
  });
  it("is ignored when it is anything else", () => {
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "", "https://a b", 7, null]) {
      expect(parseHealth({ ok: true, aiSetupUrl: bad })?.aiSetupUrl).toBeUndefined();
    }
  });
  it("is used only on Baalda's site or the server's own address", () => {
    const use = (server: string, guide?: string) => trustedGuideUrl(server, guide, "D");
    expect(use("https://api.baalda.com", "https://baalda.com/skills/setup.md")).toBe("https://baalda.com/skills/setup.md");
    expect(use("https://notes.team.com", "https://notes.team.com/g.md")).toBe("https://notes.team.com/g.md");
    expect(use("http://localhost:3010", "http://localhost:3000/g.md")).toBe("http://localhost:3000/g.md");
    for (const bad of [undefined, "https://evil.example/g.md", "http://notes.team.com/g.md", "https://baalda.com.evil.example/g", "https://baalda.com@evil.example/g", "https://evilbaalda.com/g"]) {
      expect(use("https://notes.team.com", bad)).toBe("D");
    }
  });
  it("goes into the prompt, with the default when none is given", () => {
    expect(setupPrompt("/v/Notes", "https://example.com/g.md")).toBe('Read https://example.com/g.md and set up my Baalda vault in "/v/Notes".');
    expect(setupPrompt("/v/Notes")).toContain("https://baalda.com/skills/setup.md");
  });
});
