// How the editor draws a comment's face (#391; who gets which face:
// `lib/editor/commentFaces.ts`). Lives beside `Avatar.tsx` because it draws
// the same characters, so only the lazy editor chunk imports it.

import claudeLogo from "../assets/agents/claude-color.svg";
import codexLogo from "../assets/agents/codex.svg";
import cursorLogo from "../assets/agents/cursor.svg";
import geminiLogo from "../assets/agents/gemini-color.svg";
import grokLogo from "../assets/agents/grok.svg";
import { agentSvg, characterSvg } from "./Avatar";
import { resolveAvatar, subscribeAvatarDirectory } from "../lib/avatarIdentity";
import { commentFaceFor, commentFaceKey, type CommentFaceContext, type CommentTool } from "../lib/editor/commentFaces";
import type { CommentFaces } from "../lib/editor/comments";
import { scopeSvgIds } from "../lib/svgIds";
import { useStore } from "../store";

const LOGO: Record<CommentTool, string> = { claude: claudeLogo, codex: codexLogo, cursor: cursorLogo, gemini: geminiLogo, grok: grokLogo };
/** Marks drawn in black: inverted in dark mode (`editor.css`). */
const MONO: ReadonlySet<CommentTool> = new Set(["codex", "cursor", "grok"]);

let drawn = 0;

function context(): CommentFaceContext {
  const s = useStore.getState();
  return {
    // Only a synced vault has members; a vault on this computer only matches the signed-in person alone.
    orgId: s.syncEnabled ? s.session?.activeOrganizationId ?? null : null,
    self: s.session ? { id: s.session.user.id, name: s.session.user.name } : null,
  };
}

function render(name: string): HTMLElement {
  const face = commentFaceFor(name, context());
  const el = document.createElement("span");
  if (face.kind === "tool") {
    el.className = MONO.has(face.tool) ? "is-tool is-mono" : "is-tool";
    const img = document.createElement("img");
    img.src = LOGO[face.tool];
    img.alt = "";
    img.draggable = false;
    el.append(img);
    return el;
  }
  const { photo, seed } = face.agent
    ? { photo: null, seed: face.userId ?? face.name }
    : resolveAvatar({ userId: face.userId, name: face.name, image: face.image });
  const svg = () => scopeSvgIds(face.agent ? agentSvg(seed) : characterSvg(seed), `comment-face-${++drawn}`);
  if (photo) {
    const img = document.createElement("img");
    // Google's picture host can refuse a request that names where it came from.
    img.referrerPolicy = "no-referrer";
    img.alt = "";
    img.draggable = false;
    img.onerror = () => {
      el.innerHTML = svg();
    };
    img.src = photo;
    el.append(img);
  } else {
    el.innerHTML = svg();
  }
  return el;
}

export const appCommentFaces: CommentFaces = {
  key: (name) => commentFaceKey(commentFaceFor(name, context())),
  render,
  subscribe(changed) {
    const offDirectory = subscribeAvatarDirectory(changed);
    const offStore = useStore.subscribe((s, p) => {
      if (
        s.syncEnabled !== p.syncEnabled ||
        s.session?.activeOrganizationId !== p.session?.activeOrganizationId ||
        s.session?.user.id !== p.session?.user.id ||
        s.session?.user.name !== p.session?.user.name
      ) {
        changed();
      }
    });
    return () => {
      offDirectory();
      offStore();
    };
  },
};
