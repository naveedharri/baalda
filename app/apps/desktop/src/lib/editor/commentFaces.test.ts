import { afterEach, describe, expect, it } from "vitest";
import { rememberAgent, rememberAvatarImage, rememberMemberNames, resetAvatarImages } from "../avatarIdentity";
import { aiToolOf, commentFaceFor, commentFaceKey } from "./commentFaces";

afterEach(() => resetAvatarImages());

describe("aiToolOf", () => {
  it("knows the AI tools by their first word, any case", () => {
    expect(aiToolOf("Claude")).toBe("claude");
    expect(aiToolOf("claude code")).toBe("claude");
    expect(aiToolOf("Codex")).toBe("codex");
    expect(aiToolOf("ChatGPT")).toBe("codex");
    expect(aiToolOf("OpenAI")).toBe("codex");
    expect(aiToolOf("Cursor")).toBe("cursor");
    expect(aiToolOf("Gemini")).toBe("gemini");
    expect(aiToolOf("Grok")).toBe("grok");
  });
  it("leaves people alone, even when a tool's name is inside theirs", () => {
    expect(aiToolOf("Mia Chen")).toBeNull();
    expect(aiToolOf("Claudette")).toBeNull();
    expect(aiToolOf("McClaude")).toBeNull();
    expect(aiToolOf("Grokker")).toBeNull();
  });
});

describe("commentFaceFor", () => {
  it("a member of the open vault is that person, picture and all", () => {
    rememberMemberNames("org1", [{ userId: "u1", name: "Mia Chen" }]);
    rememberAvatarImage("u1", "https://example.test/mia.png");
    expect(commentFaceFor("mia chen", { orgId: "org1" })).toEqual({
      kind: "person", userId: "u1", name: "mia chen", image: "https://example.test/mia.png", agent: false,
    });
  });
  it("a teammate called Claude is a person, never the tool", () => {
    rememberMemberNames("org1", [{ userId: "u2", name: "Claude" }]);
    expect(commentFaceFor("Claude", { orgId: "org1" }).kind).toBe("person");
    expect(commentFaceFor("Claude", { orgId: "org2" })).toEqual({ kind: "tool", tool: "claude" });
  });
  it("an agent account gets its robot", () => {
    rememberMemberNames("org1", [{ userId: "a1", name: "Report Bot" }]);
    rememberAgent("a1", true);
    const f = commentFaceFor("Report Bot", { orgId: "org1" });
    expect(f).toMatchObject({ kind: "person", userId: "a1", agent: true, image: null });
  });
  it("a name two members share matches nobody", () => {
    rememberMemberNames("org1", [{ userId: "u1", name: "Sam" }, { userId: "u2", name: "sam" }]);
    expect(commentFaceFor("Sam", { orgId: "org1" })).toMatchObject({ kind: "person", userId: null });
  });
  it("the signed-in person, in a vault on this computer only", () => {
    expect(commentFaceFor("Olivia Owner", { self: { id: "me", name: "Olivia Owner" } })).toMatchObject({ kind: "person", userId: "me" });
  });
  it("a name nobody has gets the face seeded by the name", () => {
    expect(commentFaceFor("Someone New")).toMatchObject({ kind: "person", userId: null, name: "Someone New" });
  });
  it("names are matched the way they are written into a comment", () => {
    rememberMemberNames("org1", [{ userId: "u1", name: "Ana: Ops" }]);
    expect(commentFaceFor("Ana  Ops", { orgId: "org1" })).toMatchObject({ userId: "u1" });
  });
});

describe("commentFaceKey", () => {
  it("is equal for two names that draw the same face and differs when the picture changes", () => {
    rememberMemberNames("org1", [{ userId: "u1", name: "Mia Chen" }]);
    const a = commentFaceKey(commentFaceFor("Mia Chen", { orgId: "org1" }));
    expect(commentFaceKey(commentFaceFor("MIA CHEN", { orgId: "org1" }))).toBe(a);
    rememberAvatarImage("u1", "https://example.test/new.png");
    expect(commentFaceKey(commentFaceFor("Mia Chen", { orgId: "org1" }))).not.toBe(a);
    expect(commentFaceKey(commentFaceFor("Claude"))).toBe("tool:claude");
    expect(commentFaceKey(commentFaceFor("Ann"))).not.toBe(commentFaceKey(commentFaceFor("Bob")));
  });
});
