import type pg from "pg";
import { breather } from "../util/breathe.js";
import {
  buildAccessContextFromIndex,
  type AccessContext,
  type AccessIndex,
  type ResolverCache,
  resolveAccessForUser,
} from "./resolver.js";

/**
 * "What access do these people have to this selection?" for the Access panel.
 *
 * A folder or vault root expands to every folder and document under it, and
 * each one is resolved for every selected person by the real resolver
 * ({@link resolveAccessForUser}). The rows it reads come from one
 * {@link AccessIndex} loaded per request, so a 7,000-note vault is a handful of
 * queries rather than ~5 per note per person, and one request can answer every
 * visible row of the panel at once.
 */

type Queryable = Pick<pg.Pool, "query">;

export type SummaryResource = { resourceType: "folder" | "file" | "vault"; resourceId: string };
export type SummaryTarget = { resourceType: "folder" | "file"; resourceId: string };
export type SummaryMode = "open" | "readonly" | "private" | "mixed";

/** Where a root belongs according to the index: `true` when it is this
 *  organization's, `false` when the index does not hold it. */
export function indexHoldsResource(index: AccessIndex, resource: SummaryResource): boolean {
  if (resource.resourceType === "vault") return resource.resourceId === index.organizationId;
  if (resource.resourceType === "folder") return index.folders.has(resource.resourceId);
  return index.notes.has(resource.resourceId) || index.files.has(resource.resourceId);
}

/**
 * Expand compact roots exactly as the old recursive query did: a vault root is
 * every folder, live note and file; a folder root is itself, its descendant
 * folders and the live notes and files in them; a file root is itself.
 */
export function summaryTargetsFromIndex(
  index: AccessIndex,
  resources: readonly SummaryResource[],
  children: ReadonlyMap<string, readonly string[]> = folderChildren(index),
  items: ReadonlyMap<string, readonly string[]> = folderItems(index),
): SummaryTarget[] {
  const out = new Map<string, SummaryTarget>();
  const add = (resourceType: "folder" | "file", resourceId: string) =>
    out.set(`${resourceType}\u0000${resourceId}`, { resourceType, resourceId });

  if (resources.some((resource) => resource.resourceType === "vault")) {
    for (const id of index.folders.keys()) add("folder", id);
    for (const id of index.notes.keys()) add("file", id);
    for (const id of index.files.keys()) add("file", id);
    return [...out.values()];
  }

  const subtree = new Set<string>();
  const stack = resources
    .filter((resource) => resource.resourceType === "folder" && index.folders.has(resource.resourceId))
    .map((resource) => resource.resourceId);
  while (stack.length) {
    const id = stack.pop()!;
    if (subtree.has(id)) continue;
    subtree.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  for (const id of subtree) add("folder", id);
  for (const folder of subtree) for (const id of items.get(folder) ?? []) add("file", id);
  for (const resource of resources) {
    if (resource.resourceType !== "file") continue;
    if (index.notes.has(resource.resourceId) || index.files.has(resource.resourceId)) add("file", resource.resourceId);
  }
  return [...out.values()];
}

/** Folder id → child folder ids, over every folder the index holds. Built once
 *  per request and shared by every group (it used to be rebuilt per group). */
export function folderChildren(index: AccessIndex): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const [id, folder] of index.folders) {
    if (folder.parentId === null) continue;
    const list = children.get(folder.parentId);
    if (list) list.push(id);
    else children.set(folder.parentId, [id]);
  }
  return children;
}

/** The permission → summary mode mapping both summary paths use. */
export function permissionMode(permission: "edit" | "view" | "none"): Exclude<SummaryMode, "mixed"> {
  return permission === "edit" ? "open" : permission === "view" ? "readonly" : "private";
}

/** The authoritative answer for an empty scope: the posture and personal vault
 *  grants applied to a synthetic root with no creator/folder/item overlay,
 *  exactly the facts available for content that does not exist yet. */
export function syntheticRootContext(index: AccessIndex): AccessContext {
  return {
    organizationId: index.organizationId,
    docId: null,
    folderIds: [],
    createdBy: null,
    createdAt: new Date(),
  };
}

/** Folder id → the live notes and files directly in it. */
function folderItems(index: AccessIndex): Map<string, string[]> {
  const items = new Map<string, string[]>();
  for (const rows of [index.notes, index.files]) {
    for (const [id, row] of rows) {
      if (!row.folderId) continue;
      const list = items.get(row.folderId);
      if (list) list.push(id);
      else items.set(row.folderId, [id]);
    }
  }
  return items;
}

/** One summary per group of roots, each stopping at its first disagreement.
 *  A place is resolved once for the request, however many groups reach it, and
 *  the same group asked twice is answered once. */
export async function summarizeAccess(input: {
  db: Queryable;
  index: AccessIndex;
  cache: ResolverCache;
  groups: readonly (readonly SummaryResource[])[];
  userIds: readonly string[];
  roles: ReadonlyMap<string, string>;
}): Promise<SummaryMode[]> {
  const { db, index, cache, userIds, roles } = input;
  const modes: SummaryMode[] = [];
  const children = folderChildren(index);
  const items = folderItems(index);
  const breathe = breather();
  const answered = new Map<string, SummaryMode>();
  const ofTarget = new Map<string, SummaryMode | null>();
  /** The one mode these people share on a place, "mixed", or null when it is gone. */
  const resolveAll = async (ctx: AccessContext): Promise<SummaryMode> => {
    let agreed: SummaryMode | null = null;
    for (const userId of userIds) {
      const mode = permissionMode((await resolveAccessForUser(ctx, userId, roles.get(userId) ?? null, db, cache, index)).permission);
      await breathe();
      if (agreed === null) agreed = mode;
      else if (agreed !== mode) return "mixed";
    }
    return agreed ?? "private";
  };
  const targetMode = async (target: SummaryTarget): Promise<SummaryMode | null> => {
    const key = `${target.resourceType}\u0000${target.resourceId}`;
    const known = ofTarget.get(key);
    if (known !== undefined) return known;
    const ctx = await buildAccessContextFromIndex(index, target.resourceType, target.resourceId, db, cache);
    const mode = ctx ? await resolveAll(ctx) : null; // null: deleted between expansion and resolution
    ofTarget.set(key, mode);
    return mode;
  };
  for (const group of input.groups) {
    const groupKey = group.some((r) => r.resourceType === "vault")
      ? "vault"
      : [...new Set(group.map((r) => `${r.resourceType}\u0000${r.resourceId}`))].sort().join("\u0001");
    const before = answered.get(groupKey);
    if (before) {
      modes.push(before);
      continue;
    }
    let mode: SummaryMode | null = null;
    for (const target of summaryTargetsFromIndex(index, group, children, items)) {
      await breathe();
      const one = await targetMode(target);
      if (one === null) continue;
      if (mode === null) mode = one;
      else if (mode !== one) mode = "mixed";
      if (mode === "mixed") break;
    }
    // An empty scope still has an authoritative posture and personal vault
    // grants. A synthetic root has no creator/folder/item overlay, exactly the
    // facts available for content that does not exist yet.
    mode ??= await resolveAll(syntheticRootContext(index));
    answered.set(groupKey, mode);
    modes.push(mode);
  }
  return modes;
}
