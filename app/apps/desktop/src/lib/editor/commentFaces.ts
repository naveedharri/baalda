// Whose face a comment in a note shows (#391). A comment is `%%Name: text%%`,
// so all it carries is a name. In order:
//
// 1. A member of the open vault with that name: their picture, or their
//    character (an agent account's robot). A real teammate called Claude is a
//    person, never the tool.
// 2. The signed-in person, by their own name (a vault on this computer only
//    has no member list).
// 3. An AI tool by the first word of the name (Claude, Codex, Cursor, Gemini,
//    Grok; ChatGPT and OpenAI show Codex's mark): its logo on a round coin.
// 4. Anyone else: the character seeded by the name, as for an invitation.
//
// Pure, with no avatar drawing in it, so the editor's eager modules may import it.

import { isKnownAgent, knownAvatarImage, memberIdForName, commentNameKey } from "../avatarIdentity";

export type CommentTool = "claude" | "codex" | "cursor" | "gemini" | "grok";

export type CommentFace =
  | { kind: "tool"; tool: CommentTool }
  | { kind: "person"; userId: string | null; name: string; image: string | null; agent: boolean };

const TOOLS: readonly [RegExp, CommentTool][] = [
  [/^claude\b/i, "claude"],
  [/^(codex|chatgpt|openai|gpt)\b/i, "codex"],
  [/^cursor\b/i, "cursor"],
  [/^gemini\b/i, "gemini"],
  [/^grok\b/i, "grok"],
];

/** The AI tool a comment's name is, by its first word; null for anyone else. */
export function aiToolOf(name: string): CommentTool | null {
  const n = name.trim();
  for (const [re, tool] of TOOLS) if (re.test(n)) return tool;
  return null;
}

export interface CommentFaceContext {
  /** The open vault's organization id (none: a vault on this computer only). */
  orgId?: string | null;
  /** The signed-in person. */
  self?: { id: string | null; name: string | null } | null;
}

function person(userId: string | null, name: string): CommentFace {
  const agent = isKnownAgent(userId);
  const image = userId && !agent ? knownAvatarImage(userId) ?? null : null;
  return { kind: "person", userId, name, image, agent };
}

export function commentFaceFor(name: string, ctx: CommentFaceContext = {}): CommentFace {
  const member = memberIdForName(ctx.orgId, name);
  if (member) return person(member, name);
  // Two members share the name: nobody in particular, so the name's own face.
  if (member === null) return person(null, name);
  const self = ctx.self;
  if (self?.id && commentNameKey(self.name) && commentNameKey(self.name) === commentNameKey(name)) return person(self.id, name);
  const tool = aiToolOf(name);
  if (tool) return { kind: "tool", tool };
  return person(null, name);
}

/** Equal for two faces that draw the same: the editor keeps the drawn one. */
export function commentFaceKey(face: CommentFace): string {
  if (face.kind === "tool") return `tool:${face.tool}`;
  if (face.agent) return `agent:${face.userId}`;
  return `person:${face.userId ?? ""}|${face.userId ? "" : commentNameKey(face.name)}|${face.image ?? ""}`;
}
