import { listAccessAudit } from "../audit/access.js";
import { getSkillTool, listSkillsTool, readSkillFileTool } from "./skills.js";
import { listGroupsTool, manageGroupTool } from "./groups.js";
import {
  McpToolError,
  appendNote,
  createFolder,
  createNote,
  deleteFolder,
  deleteNote,
  deleteFileTool,
  moveFileTool,
  editNote,
  EDIT_NOTE_MAX_EDITS,
  getAccessDefaultTool,
  listAttachments,
  listFolders,
  listResourceAccessTool,
  listNotes,
  LIST_NOTES_DEFAULT_PAGE,
  LIST_NOTES_MAX_PAGE,
  listVaults,
  whoami,
  moveFolderTool,
  moveNoteTool,
  manageAccessTool,
  readAttachmentText,
  readNote,
  searchNotes,
  setAccessDefaultTool,
  updateNote,
  type McpContext,
  type NoteEdit,
} from "./service.js";
import type {
  AccessAudience,
  AccessMode,
  AccessResource,
} from "../permissions/access-management.js";

/**
 * The MCP tool catalog. Each entry carries a JSON-Schema `inputSchema` (sent to
 * clients via tools/list) and a handler that validates its args and calls the
 * gated service. Keep names snake_case and descriptions action-first — that's
 * what the calling model reads to pick a tool.
 *
 * NO `attach_file`, deliberately. Uploading through here would mean base64 over
 * JSON-RPC — the whole file in the request, in the response envelope's memory,
 * and through a transport with no resume — while the HTTP side spent PR 2b
 * building the opposite (intent → presigned PUT → complete, bytes never
 * touching this process). There is also no idempotency story for it: `create_note`
 * can adopt a path, but a retried upload of 40 MB has no key to recognise
 * itself by. Files come in through the desktop; the AI reads them.
 */

type Args = Record<string, unknown>;

/** MCP spec ToolAnnotations (all five fields, always set explicitly). */
export interface McpToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

type Hints = Omit<McpToolAnnotations, "title">;

// Every tool acts only on this server's vault data, so none is open-world.
/** Reads only. */
const READ: Hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Adds content without removing any; a repeat adds again (append_note's
 *  idempotencyKey is optional, so the tool as a whole is not idempotent). */
const CREATE: Hints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Can replace or remove text; the same edits twice are not a no-op. */
const EDIT: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
/** Replaces the whole body (can drop existing text); the same body twice is a no-op. */
const REPLACE: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
/** Replaces the old name or place, and a new folder can change who sees the
 *  item, so an AI app may ask first; the same move twice lands in the same place. */
const MOVE: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
/** Removes content for good: there is no trash. */
const DELETE: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
/** Can narrow or remove people's access; re-applying the same mode is a no-op. */
const ACCESS: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * MCP ToolAnnotations. Required on every tool: directory checks and clients
   * treat a tool without readOnlyHint/destructiveHint as unclassified.
   */
  annotations: McpToolAnnotations;
  /** Still answers a client that knows it, but no longer listed. */
  unlisted?: true;
  handler: (ctx: McpContext, args: Args) => Promise<unknown>;
}

// ── tiny arg validators (McpToolError → surfaced as an isError tool result) ──

function reqStr(args: Args, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new McpToolError(`Missing required string argument: ${key}`, "invalid_argument");
  }
  return v;
}

/**
 * A move that names nothing to change. Answered with the item unchanged, it
 * read as success: an assistant that wrote `newPath` (or any key the tool does
 * not take) believed the note had moved (2026-11-28). Unknown keys are named,
 * so the caller can see which word it got wrong.
 */
function requireOneChange(
  args: Args,
  tool: string,
  changes: string[],
  others: string[],
  /** The one key whose `null` means something ("to the vault root"); any
   *  other key's `null` is dropped by `optStr` and changes nothing. */
  nullable: string,
): void {
  if (changes.some((k) => args[k] !== undefined && (args[k] !== null || k === nullable))) return;
  const known = new Set([...changes, ...others, "vaultId"]);
  const unknown = Object.keys(args).filter((k) => !known.has(k));
  throw new McpToolError(
    `${tool} changes nothing without one of: ${changes.join(", ")}` +
      (unknown.length > 0 ? ` (not recognised: ${unknown.join(", ")})` : ""),
    "invalid_argument",
  );
}

function optStr(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new McpToolError(`Argument ${key} must be a string`, "invalid_argument");
  return v;
}

// Numbers and booleans are accepted in their string spelling too ("10",
// "true"): clients serialise them that way often enough, and there is no doubt
// about what was meant, so refusing bought nothing but a failed call.
function optNum(args: Args, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  throw new McpToolError(`Argument ${key} must be a number`, "invalid_argument");
}

function optBool(args: Args, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "false") return v === "true";
  throw new McpToolError(`Argument ${key} must be a boolean`, "invalid_argument");
}

/**
 * Like `optStr`, but keeps `null` distinct from absent.
 *
 * `optStr` collapses both to `undefined`, which the move tools read as "leave it
 * where it is" — so with `optStr` alone there is no way to express "move this to
 * the vault root", and that operation would be unreachable over MCP.
 */
function optStrOrNull(args: Args, key: string): string | null | undefined {
  if (!(key in args)) return undefined;
  const v = args[key];
  if (v === null) return null;
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new McpToolError(`Argument ${key} must be a string or null`, "invalid_argument");
  return v;
}

const S = (description: string) => ({ type: "string", description });
/** For tools about a whole vault: which one, when the connection reaches several. */
const WHICH = { vaultId: S("Vault id from list_vaults; needed only when this connection reaches several vaults") };

function accessMode(args: Args): AccessMode {
  const mode = reqStr(args, "mode");
  if (mode !== "private" && mode !== "readonly" && mode !== "open") {
    throw new McpToolError("mode must be private, readonly, or open", "invalid_argument");
  }
  return mode;
}

function accessResources(raw: unknown): AccessResource[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new McpToolError("resources must be a non-empty array", "invalid_argument");
  }
  return raw.map((value, index) => {
    if (!value || typeof value !== "object") {
      throw new McpToolError(`resources[${index}] must be an object`, "invalid_argument");
    }
    const row = value as Args;
    const resourceType = reqStr(row, "resourceType");
    if (resourceType !== "folder" && resourceType !== "file" && resourceType !== "vault") {
      throw new McpToolError(`resources[${index}].resourceType is invalid`, "invalid_argument");
    }
    return { resourceType, resourceId: reqStr(row, "resourceId") };
  });
}

function accessAudience(raw: unknown): AccessAudience {
  if (!raw || typeof raw !== "object") throw new McpToolError("audience is required", "invalid_argument");
  const row = raw as Args;
  const type = reqStr(row, "type");
  if (type === "org") return { type };
  if (type === "group") return { type, groupId: reqStr(row, "groupId") };
  if (type !== "users" || !Array.isArray(row.userIds)) {
    throw new McpToolError("audience must be org or users with userIds", "invalid_argument");
  }
  if (row.userIds.some((id) => typeof id !== "string" || !id)) {
    throw new McpToolError("audience.userIds must contain non-empty strings", "invalid_argument");
  }
  return { type, userIds: row.userIds as string[] };
}

/**
 * Validate `edit_note`'s `edits` argument into typed edits (McpToolError on a bad
 * shape). The schema names the anchor `find` for replace/delete and `anchor` for
 * the inserts, and the new text `replace` vs `text`; agents mix those up often
 * enough that each is accepted under either name — there is no ambiguity in
 * what was meant, so refusing bought nothing but an error. The same goes for
 * `edits` sent as a JSON string or as one bare edit object, and for an edit
 * with no `type` that carries both a find and a replacement (a replace).
 */
export function parseEdits(raw: unknown): NoteEdit[] {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new McpToolError("`edits` must be an array of edit objects, not text", "bad_edit");
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) raw = [raw];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new McpToolError("edit_note requires a non-empty `edits` array", "bad_edit");
  }
  if (raw.length > EDIT_NOTE_MAX_EDITS) {
    throw new McpToolError(`edit_note takes at most ${EDIT_NOTE_MAX_EDITS} edits per call`, "bad_edit");
  }
  return raw.map((e, i): NoteEdit => {
    if (!e || typeof e !== "object") throw new McpToolError(`edits[${i}] must be an object`, "bad_edit");
    const o = e as Args;
    const str = (key: string, alias?: string): string => {
      const v = o[key] ?? (alias ? o[alias] : undefined);
      if (typeof v !== "string") {
        throw new McpToolError(`edits[${i}].${key} must be a string`, "bad_edit");
      }
      return v;
    };
    const all = optBool(o, "all");
    const has = (a: string, b: string) => typeof (o[a] ?? o[b]) === "string";
    const type = o.type ?? (has("find", "anchor") && has("replace", "text") ? "replace" : undefined);
    switch (type) {
      case "replace":
        return {
          type: "replace",
          find: str("find", "anchor"),
          replace: str("replace", "text"),
          ...(all !== undefined ? { all } : {}),
        };
      case "delete":
        return { type: "delete", find: str("find", "anchor"), ...(all !== undefined ? { all } : {}) };
      case "insert_before":
        return { type: "insert_before", anchor: str("anchor", "find"), text: str("text", "replace") };
      case "insert_after":
        return { type: "insert_after", anchor: str("anchor", "find"), text: str("text", "replace") };
      default:
        throw new McpToolError(
          `edits[${i}].type must be one of replace, insert_before, insert_after, delete (e.g. {"type":"replace","find":"old text","replace":"new text"})`,
          "bad_edit",
        );
    }
  });
}

export const TOOLS: McpTool[] = [
  {
    name: "list_vaults",
    annotations: { title: "List vaults", ...READ },
    description:
      "List the vaults this connection reaches, each with a vaultId. Start here to get a vaultId for the other tools. When there are several, each call works in one of them.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: (ctx) => listVaults(ctx),
  },
  {
    name: "whoami",
    annotations: { title: "Who am I", ...READ },
    description:
      "Who this connection acts for: the person (or agent account), the vault, their role (owner, admin or member) and the rules the server applies to them. Use it to see what you may change.",
    inputSchema: { type: "object", properties: { ...WHICH }, additionalProperties: false },
    handler: (ctx) => whoami(ctx),
  },
  {
    name: "get_access_default",
    annotations: { title: "Get access default for new members", ...READ },
    description:
      "Get what new members see when they join this vault. This is always private: they see only what is shared with them or with their access groups. Owner/admin only.",
    inputSchema: { type: "object", properties: { ...WHICH }, additionalProperties: false },
    handler: (ctx) => getAccessDefaultTool(ctx),
  },
  {
    name: "set_access_default",
    unlisted: true,
    annotations: { title: "Set access default for new members", ...ACCESS },
    description:
      "Kept for older clients: new members always start on Only what's shared, so only private is accepted (anything else is refused with join_default_fixed). To give new members access, use an access group that takes new members automatically. Owner/admin only.",
    inputSchema: {
      type: "object",
      properties: {
        ...WHICH,
        mode: { type: "string", enum: ["private", "readonly", "open"] },
      },
      required: ["mode"],
      additionalProperties: false,
    },
    handler: (ctx, args) => setAccessDefaultTool(ctx, accessMode(args)),
  },
  {
    name: "list_resource_access",
    annotations: { title: "List access on folders and files", ...READ },
    description:
      "List every vault member's effective access to one folder or file, after each person's own vault level (which wins for them either way), Everyone access and locks. Owner/admin only.",
    inputSchema: {
      type: "object",
      properties: {
        resourceType: { type: "string", enum: ["folder", "file"] },
        resourceId: S("Folder id or file/note docId"),
      },
      required: ["resourceType", "resourceId"],
      additionalProperties: false,
    },
    handler: (ctx, args) => {
      const resourceType = reqStr(args, "resourceType");
      if (resourceType !== "folder" && resourceType !== "file") {
        throw new McpToolError("resourceType must be folder or file", "invalid_argument");
      }
      return listResourceAccessTool(ctx, resourceType, reqStr(args, "resourceId"));
    },
  },
  {
    name: "manage_access",
    annotations: { title: "Change access", ...ACCESS },
    description:
      "Replace access on one or more selected folders/files, or the whole vault. Modes: open (Can edit) / readonly (Can view) / private (No access) / inherit (org audience, folders and files only: takes away what was set for everyone on exactly those items, so they follow the vault again; nobody's own or their group's access changes). Except for inherit, everyone clears all custom member overrides in selected subtrees; selected users changes only those users; a group changes only that group's grants (open/readonly grant Can edit/Can view to its members; private takes away what the group gives there, also inside a folder or vault the group can reach, because a group's deepest row decides; a group never takes away anyone's own access or another group's). A users-audience mode on the vault resource is that person's absolute vault level (Can edit everything / Can view everything / No access): it replaces Everyone access, the owner/admin shortcut and authorship for them, and only their own folder/file grants lift a No access. Owner/admin only.",
    inputSchema: {
      type: "object",
      properties: {
        resources: {
          type: "array",
          minItems: 1,
          maxItems: 1000,
          items: {
            type: "object",
            properties: {
              resourceType: { type: "string", enum: ["folder", "file", "vault"] },
              resourceId: S("Resource id; for vault use the organization id"),
            },
            required: ["resourceType", "resourceId"],
            additionalProperties: false,
          },
        },
        audience: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["org", "users", "group"] },
            userIds: { type: "array", items: { type: "string" } },
            groupId: S("Group id (audience type group), from list_groups"),
          },
          required: ["type"],
          additionalProperties: false,
        },
        mode: { type: "string", enum: ["private", "readonly", "open", "inherit"] },
      },
      required: ["resources", "audience", "mode"],
      additionalProperties: false,
    },
    handler: (ctx, args) =>
      manageAccessTool(
        ctx,
        accessResources(args.resources),
        accessAudience(args.audience),
        args.mode === "inherit" ? "inherit" : accessMode(args),
      ),
  },
  {
    name: "list_groups",
    annotations: { title: "List access groups", ...READ },
    description:
      "List the vault's access groups with their members (user ids) and, for owners/admins, each group's grants: the folders/files it can view or edit, and 'denied' rows where it gives No access below a folder (or the whole vault) it otherwise reaches. A member gets the higher of their own access and any group's; a group's denied row only limits that group.",
    inputSchema: { type: "object", properties: { ...WHICH }, additionalProperties: false },
    handler: (ctx) => listGroupsTool(ctx),
  },
  {
    name: "manage_group",
    annotations: { title: "Manage an access group", ...ACCESS },
    description:
      "Create, rename or delete an access group, or add/remove members. action: create {name, userIds?} | rename {groupId, name} | delete {groupId} | add_members {groupId, userIds} | remove_member {groupId, userId}. Set a group's access with manage_access (audience type group). Owner/admin only; an admin cannot change the owner's groups.",
    inputSchema: {
      type: "object",
      properties: {
        ...WHICH,
        action: { type: "string", enum: ["create", "rename", "delete", "add_members", "remove_member"] },
        groupId: S("Group id, from list_groups"),
        name: S("Group name (1-60 characters)"),
        userIds: { type: "array", items: { type: "string" } },
        userId: S("One member's user id"),
      },
      required: ["action"],
      additionalProperties: false,
    },
    handler: (ctx, args) => manageGroupTool(ctx, args),
  },
  {
    name: "list_folders",
    annotations: { title: "List folders", ...READ },
    description: "List folders you can access in a vault, with their paths and parents.",
    inputSchema: {
      type: "object",
      properties: { vaultId: S("Vault id from list_vaults") },
      required: ["vaultId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => listFolders(ctx, reqStr(a, "vaultId")),
  },
  {
    name: "list_notes",
    annotations: { title: "List notes", ...READ },
    description:
      "List notes you can access in a vault (optionally within one folder or under a path prefix). Returns each note's docId, title, path and your permission. Prefer `limit` (e.g. 200) and then each `nextCursor` until it is null: a paged call is cheap, while listing the whole vault at once (no `limit`/`cursor`) is slow on large vaults and counts 20x against this connection's rate limit.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        folderId: S("Optional folder id to list only that folder's notes"),
        pathPrefix: S(
          "Optional: only notes whose relPath starts with this (case-sensitive), e.g. 'Projects/'",
        ),
        limit: {
          type: "integer",
          minimum: 1,
          maximum: LIST_NOTES_MAX_PAGE,
          description: `Optional page size (max ${LIST_NOTES_MAX_PAGE}). When set, the result is { results, nextCursor } instead of a bare list`,
        },
        cursor: S(
          `Optional nextCursor from a previous list_notes call, to fetch the next page (page size defaults to ${LIST_NOTES_DEFAULT_PAGE})`,
        ),
      },
      required: ["vaultId"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      listNotes(ctx, reqStr(a, "vaultId"), optStr(a, "folderId"), {
        limit: optNum(a, "limit"),
        cursor: optStr(a, "cursor"),
        pathPrefix: optStr(a, "pathPrefix"),
      }),
  },
  {
    name: "read_note",
    annotations: { title: "Read note", ...READ },
    description:
      "Read a note's full text content (Markdown, HTML dashboard, or linked .url/.webloc note) by its docId. Also returns its `revision` — pass it as expectedRevision to update_note / append_note / edit_note so a write is refused if the note changed in between.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId from list_notes or search_notes") },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => readNote(ctx, reqStr(a, "docId")),
  },
  {
    name: "search_notes",
    annotations: { title: "Search notes and files", ...READ },
    description:
      "Word search over everything you can access in a vault (items holding more of your words rank higher; a word also matches inside longer words): notes, and the text extracted from files (docx, xlsx, pdf, csv, code…). Each hit carries kind: 'note' or 'file' — read a note with read_note and a file's text with read_attachment_text.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        query: S("What to search for"),
        k: { type: "number", description: "Max results (default 10, max 50)" },
        limit: {
          type: "number",
          description: "Optional page size (max 50), instead of k. When set, the result is { results, nextCursor } instead of a bare list",
        },
        cursor: S(
          "Optional nextCursor from a previous search_notes call, to get the results after it. Keep query, folder and includeFiles the same; nextCursor is null when there is no more",
        ),
        includeFiles: {
          type: "boolean",
          description: "Also search the text of files, not just notes. Default true.",
        },
        folder: S(
          "Optional vault-relative folder to search within, subfolders included, e.g. 'Team/Reports'. Files embedded in notes are stored outside the folders, so they are left out",
        ),
      },
      required: ["vaultId", "query"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      searchNotes(
        ctx,
        reqStr(a, "vaultId"),
        reqStr(a, "query"),
        optNum(a, "k"),
        optBool(a, "includeFiles"),
        optStr(a, "folder"),
        { limit: optNum(a, "limit"), cursor: optStr(a, "cursor") },
      ),
  },
  {
    name: "list_attachments",
    annotations: { title: "List attachments", ...READ },
    description:
      "List the files (not notes) stored in a vault that you can access — spreadsheets, documents, PDFs, images, attachments. hasText tells you whether read_attachment_text has anything for one.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        folder: S("Optional vault-relative folder to list within, e.g. 'Team/Reports'"),
        limit: { type: "number", description: "Max files to return (default 50, max 200)" },
      },
      required: ["vaultId"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      listAttachments(ctx, reqStr(a, "vaultId"), {
        folder: optStr(a, "folder"),
        limit: optNum(a, "limit"),
      }),
  },
  {
    name: "read_attachment_text",
    annotations: { title: "Read attachment text", ...READ },
    description:
      "Read the extracted plain text of a file — NOT the file itself. Identify it by relPath or blobId (both from list_attachments or a search_notes hit with kind 'file'). Returns an empty text if the file has not been indexed yet.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        relPath: S("Vault-relative path of the file, e.g. 'Team/q3.xlsx'"),
        blobId: S("Blob id from list_attachments or a file search hit (instead of relPath)"),
        maxChars: {
          type: "number",
          description: "Max characters to return (default 20000, max 200000). `truncated` says whether there was more.",
        },
      },
      required: ["vaultId"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      readAttachmentText(
        ctx,
        reqStr(a, "vaultId"),
        { relPath: optStr(a, "relPath"), blobId: optStr(a, "blobId") },
        optNum(a, "maxChars"),
      ),
  },
  {
    name: "create_note",
    annotations: { title: "Create note", ...CREATE },
    description:
      "Create a text note (.md, .markdown, .mdx, .txt, .html, .htm, .canvas, .url, or text .webloc). relPath is vault-relative; every folder must already exist (list_folders / create_folder). folderId must match its directory. HTML dashboards are ordinary notes: Baalda renders, it never generates. Write the entire page using readable notes; no JSON export. Optional SDK /__baalda/sdk.js provides baalda.vault.info/stats, notes.search/list/read/meta/backlinks, graph.edges, tags.list, properties.keys/values, state.get/set and app.open/openExternal. The opaque sandbox blocks fetch, nested frames and localStorage. Inline JS or cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com scripts are allowed. Seed content with a comment explaining the API. A .url uses [InternetShortcut] and URL=https://… on separate lines.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        relPath: S("Vault-relative note path, e.g. 'Ideas/draft.md' or 'Home.html'"),
        title: S("Optional display title (defaults to the filename)"),
        folderId: S("Optional folder id; must match relPath's directory. Usually omit it — the folder is resolved from relPath."),
        content: S("Optional initial text content (Markdown, HTML, or shortcut)"),
      },
      required: ["vaultId", "relPath"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      createNote(ctx, {
        vaultId: reqStr(a, "vaultId"),
        relPath: reqStr(a, "relPath"),
        title: optStr(a, "title"),
        folderId: optStr(a, "folderId"),
        content: optStr(a, "content"),
      }),
  },
  {
    name: "update_note",
    annotations: { title: "Replace note content", ...REPLACE },
    description:
      "Replace a note's entire text content (including an HTML dashboard). Prefer edit_note for a change to part of a note. Pass expectedRevision (from read_note) so the write is refused if the note changed since you read it.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        content: S("The new full text content"),
        expectedRevision: S(
          "The `revision` read_note returned. If the note no longer matches, the write is refused with a conflict — read again and retry.",
        ),
      },
      required: ["docId", "content"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      updateNote(ctx, reqStr(a, "docId"), reqStr(a, "content"), optStr(a, "expectedRevision")),
  },
  {
    name: "append_note",
    annotations: { title: "Append to note", ...CREATE },
    description:
      "Append text to the end of a note's text content. Pass an idempotencyKey when you may retry the call, so a retry cannot append the text twice.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        text: S("Text to append to the end of the note"),
        expectedRevision: S("Optional `revision` from read_note; refuses the append if the note changed."),
        idempotencyKey: S(
          "Optional caller-chosen key (e.g. a UUID). A repeat with the same key returns the first result instead of appending again.",
        ),
      },
      required: ["docId", "text"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      appendNote(ctx, reqStr(a, "docId"), reqStr(a, "text"), {
        expectedRevision: optStr(a, "expectedRevision"),
        idempotencyKey: optStr(a, "idempotencyKey"),
      }),
  },
  {
    name: "edit_note",
    annotations: { title: "Edit note", ...EDIT },
    description:
      "Make targeted edits to a note without resending the whole body: replace exact text, insert before/after an anchor, or delete exact text. Each anchor must match exactly once (or set all: true for replace/delete); a missing or ambiguous anchor refuses the whole call with nothing written. Edits apply in order. Pass expectedRevision from read_note to also refuse the call if the note changed since you read it.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId"),
        expectedRevision: S("Optional `revision` from read_note; refuses the edit if the note changed."),
        edits: {
          type: "array",
          minItems: 1,
          maxItems: EDIT_NOTE_MAX_EDITS,
          description:
            'Edits to apply in order, each matched against the text as left by the previous one. A JSON array of objects, e.g. [{"type":"replace","find":"old text","replace":"new text"},{"type":"insert_after","anchor":"## Notes","text":"\\n- new item"}].',
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["replace", "insert_before", "insert_after", "delete"],
                description: "What to do at the anchor.",
              },
              find: S("Exact text to replace or delete (replace / delete). Matched exactly first; if absent, matched ignoring differences in whitespace, quotes, dashes and Unicode form."),
              replace: S("Replacement text (replace)"),
              anchor: S("Exact text to insert next to (insert_before / insert_after)"),
              text: S("Text to insert (insert_before / insert_after)"),
              all: {
                type: "boolean",
                description: "replace / delete only: apply to every occurrence instead of requiring exactly one.",
              },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
      },
      required: ["docId", "edits"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      editNote(ctx, reqStr(a, "docId"), parseEdits(a.edits), optStr(a, "expectedRevision")),
  },
  {
    name: "delete_note",
    annotations: { title: "Delete note", ...DELETE },
    description: "Delete a note for everyone in the vault. There is no trash, so this can't be undone from here; an owner or admin can only bring it back with a saved version of the whole vault. Ask the person first.",
    inputSchema: {
      type: "object",
      properties: { docId: S("Note docId") },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => deleteNote(ctx, reqStr(a, "docId")),
  },
  {
    name: "delete_file",
    annotations: { title: "Delete file", ...DELETE },
    description:
      "Delete a non-note file (pdf, image, office document, csv...) by its id from list_attachments. Removes it for everyone in the vault, teammates' copies included. There is no trash, so this can't be undone from here. Ask the person first.",
    inputSchema: {
      type: "object",
      properties: { fileId: S("File id (the docId list_attachments reports)") },
      required: ["fileId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => deleteFileTool(ctx, reqStr(a, "fileId")),
  },
  {
    name: "move_file",
    annotations: { title: "Move or rename file", ...MOVE },
    description:
      "Rename or move a non-note file, keeping its id. path is the new vault-relative path; its directory must be an existing folder.",
    inputSchema: {
      type: "object",
      properties: {
        fileId: S("File id (the docId list_attachments reports)"),
        path: S("New vault-relative path, e.g. 'Archive/report.pdf'"),
      },
      required: ["fileId", "path"],
      additionalProperties: false,
    },
    handler: (ctx, a) => moveFileTool(ctx, reqStr(a, "fileId"), reqStr(a, "path")),
  },
  {
    name: "list_access_audit",
    annotations: { title: "List access history", ...READ },
    description: "List access and membership changes in this vault, newest first, with actor, time and before/after values. Owners/admins only. History starts when the server installs audit logging; a null actor means unknown/system. Pass nextCursor as before for the next page.",
    inputSchema: {
      type: "object",
      properties: {
        ...WHICH,
        before: S("Cursor from nextCursor"),
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    handler: async (ctx, a) => {
      try {
        return await listAccessAudit(ctx.auth.organizationId, ctx.auth.userId, {
          before: optStr(a, "before"),
          limit: optNum(a, "limit"),
        });
      } catch (error) {
        if (["access_manager_required", "invalid_cursor", "invalid_limit"].includes((error as Error).message)) {
          throw new McpToolError((error as Error).message, (error as Error).message);
        }
        throw error;
      }
    },
  },
  {
    name: "create_folder",
    annotations: { title: "Create folder", ...CREATE },
    description: "Create a folder in a vault. path is the vault-relative folder path.",
    inputSchema: {
      type: "object",
      properties: {
        vaultId: S("Vault id from list_vaults"),
        name: S("Folder name"),
        path: S("Vault-relative folder path, e.g. 'Ideas/Drafts'"),
        parentId: S("Optional parent folder id"),
      },
      required: ["vaultId", "name", "path"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      createFolder(ctx, {
        vaultId: reqStr(a, "vaultId"),
        name: reqStr(a, "name"),
        path: reqStr(a, "path"),
        parentId: optStr(a, "parentId"),
      }),
  },
  {
    name: "delete_folder",
    annotations: { title: "Delete folder", ...DELETE },
    description:
      "Delete a folder. By default only an empty one; pass recursive to delete its contents with it, for everyone in the vault and with no trash. Ask the person first.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: S("Folder id from list_folders"),
        recursive: {
          type: "boolean",
          description:
            "Also delete the folder's contents: its notes are deleted for everyone, with no trash to bring them back from, and its subfolders removed. Default false, which refuses a non-empty folder.",
        },
      },
      required: ["folderId"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      deleteFolder(ctx, reqStr(a, "folderId"), { recursive: optBool(a, "recursive") }),
  },
  {
    name: "move_note",
    annotations: { title: "Move or rename note", ...MOVE },
    description:
      "Rename, move, or retitle a note. relPath moves the file (its directory must be an existing folder, which becomes the note's folder); folderId alone re-parents it keeping its filename (null for the vault root); title changes the display title. The note keeps its docId and its full history, so links and edits survive.",
    inputSchema: {
      type: "object",
      properties: {
        docId: S("Note docId from list_notes or search_notes"),
        relPath: S("New vault-relative note path, e.g. 'Archive/old.md' or 'Dashboards/Home.html'"),
        title: S("New display title"),
        folderId: {
          // Written inline rather than via S(): this one is nullable, and `null`
          // is the only way to say "move it to the vault root".
          type: ["string", "null"],
          description:
            "New parent folder id, or null for the vault root. Omit to leave it where it is.",
        },
      },
      required: ["docId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => {
      requireOneChange(a, "move_note", ["relPath", "folderId", "title"], ["docId"], "folderId");
      return moveNoteTool(ctx, {
        docId: reqStr(a, "docId"),
        relPath: optStr(a, "relPath"),
        title: optStr(a, "title"),
        folderId: optStrOrNull(a, "folderId"),
      });
    },
  },
  {
    name: "move_folder",
    annotations: { title: "Move or rename folder", ...MOVE },
    description:
      "Rename or move a folder. Its notes and subfolders move with it: every descendant path is rewritten in place and every docId preserved, so backlinks and edit history survive.",
    inputSchema: {
      type: "object",
      properties: {
        folderId: S("Folder id from list_folders"),
        path: S("New vault-relative folder path, e.g. 'Archive/Ideas'"),
        name: S("New folder name (defaults to the last segment of path)"),
        parentId: {
          type: ["string", "null"],
          description:
            "New parent folder id, or null for the vault root. Omit to leave it where it is.",
        },
      },
      required: ["folderId"],
      additionalProperties: false,
    },
    handler: (ctx, a) => {
      requireOneChange(a, "move_folder", ["path", "name", "parentId"], ["folderId"], "parentId");
      return moveFolderTool(ctx, {
        folderId: reqStr(a, "folderId"),
        path: optStr(a, "path"),
        name: optStr(a, "name"),
        parentId: optStrOrNull(a, "parentId"),
      });
    },
  },
  {
    name: "list_skills",
    annotations: { title: "List team skills", ...READ },
    description:
      "List this vault's published team AI skills (name, description, the version members get, whether it is required for everyone, the latest version, and whether an admin pinned an older one).",
    inputSchema: { type: "object", properties: { ...WHICH }, additionalProperties: false },
    handler: (ctx) => listSkillsTool(ctx),
  },
  {
    name: "get_skill",
    annotations: { title: "Get team skill", ...READ },
    description:
      "Get one published team skill by name: its SKILL.md text, release notes and file list (with whether each file is text). Defaults to the version members get; pass version for an older one.",
    inputSchema: {
      type: "object",
      properties: {
        ...WHICH,
        name: S("Skill name from list_skills, e.g. 'release-notes'"),
        version: { type: "number", description: "Published version number (default: the version members get)" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    handler: (ctx, a) => getSkillTool(ctx, reqStr(a, "name"), optNum(a, "version")),
  },
  {
    name: "read_skill_file",
    annotations: { title: "Read team skill file", ...READ },
    description:
      "Read one file of a published team skill as text. Binary files return binary: true and text: null.",
    inputSchema: {
      type: "object",
      properties: {
        ...WHICH,
        name: S("Skill name from list_skills"),
        path: S("File path inside the skill, from get_skill, e.g. 'scripts/build.sh'"),
        version: { type: "number", description: "Published version number (default: the version members get)" },
        maxChars: {
          type: "number",
          description: "Max characters to return (default 50000, max 200000). `truncated` says whether there was more.",
        },
      },
      required: ["name", "path"],
      additionalProperties: false,
    },
    handler: (ctx, a) =>
      readSkillFileTool(ctx, reqStr(a, "name"), reqStr(a, "path"), optNum(a, "version"), optNum(a, "maxChars")),
  },
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/**
 * Tools only owners and admins can use (everyone else is refused). The
 * desktop leaves them out of a member's or an agent's tool list: an agent is
 * always a member, so they would only ever be refused.
 */
export const MANAGER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "get_access_default",
  "set_access_default",
  "list_resource_access",
  "manage_access",
  "manage_group",
  "list_access_audit",
]);
