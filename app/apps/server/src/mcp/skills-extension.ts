// SPDX-License-Identifier: Apache-2.0
import { parseDocument, visit, isScalar, type Document } from "yaml";
import { skillFileOfPerson, skillsOfPerson, versionFileLists, versionSkillMds, type ReceivedSkill } from "../skills/store.js";
import { SKILL_MD, isValidSkillName } from "../skills/validate.js";
import type { SkillFileMeta, SkillLoadProblem } from "../skills/types.js";

/**
 * Team skills as real skills in any AI app that loads them over MCP: the official
 * Skills extension (docs/SKILLS.md §3.5). Nothing here is for one app; where
 * apps differ, a skill Claude loads is offered, and its page says when another
 * app may refuse it (`header_values`). Apps
 * without it use the `list_skills`, `get_skill` and `read_skill_file` tools. A person gets exactly the skills that install on their
 * computer, Required and Optional, in the same version; drafts never.
 *
 * Apps check every file against the checksum in the list, and the top part
 * (frontmatter) of SKILL.md field by field, and takes nothing that differs. A
 * skill it can't take is left out here rather than offered and refused.
 */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** What an app takes from one connection, and in one skill: Claude's limits, the strictest. */
export const LOAD_LIMITS = {
  skills: 100,
  /** The list as sent; a little under 512 KiB leaves room for what is around it. */
  listBytes: 510 * 1024,
  files: 512,
  skillBytes: 16 * 1024 * 1024,
  skillMdBytes: 1_000_000,
  frontmatterBytes: 32 * 1024,
} as const;
/** Claude keeps this name for itself; one skill using it can hide all the others. */
const RESERVED_NAME = "anthropic-skills";

export interface SkillEntry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: Array<{ uri: string; digest: string; size: number }>;
}

// ---- addresses ----

/** One step of an address, encoded the way the official MCP toolkit does. */
function encodeStep(step: string): string {
  return step.replace(/[^\w!$&'()*+,.:;=@[\]|~-]/gu, (ch) => encodeURIComponent(ch));
}

export function skillUri(name: string, path: string): string {
  return `skill://${name}/${path.split("/").map(encodeStep).join("/")}`;
}

/** The skill an address names; null when it is not one of ours. */
function nameInUri(uri: string): string | null {
  if (!uri.startsWith("skill://")) return null;
  const end = uri.indexOf("/", 8);
  const name = end < 0 ? "" : uri.slice(8, end);
  return isValidSkillName(name) ? name : null;
}

// ---- the top part of SKILL.md ----

/** Exact text, a byte order mark included; null when the bytes are not UTF-8. */
export function exactText(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** YAML between the first line `---` and the next; null when a reader could end it elsewhere. */
function headerYaml(text: string): string | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---") return null;
  const end = lines.indexOf("---", 1);
  if (end < 0) return null;
  const yaml = lines.slice(1, end).join("\n");
  // "---" in a value, and characters only some readers take for a new line.
  return /---|[\r\u0085\u2028\u2029]/.test(yaml) ? null : yaml;
}

/** Only plain keys and values: no anchors, aliases, tags or keys that are not text. */
function isPlain(doc: Document.Parsed): boolean {
  let plain = doc.errors.length === 0 && doc.warnings.length === 0;
  visit(doc, {
    Alias: () => {
      plain = false;
      return visit.BREAK;
    },
    Node: (_key, node) => {
      if (!node.anchor && !node.tag) return undefined;
      plain = false;
      return visit.BREAK;
    },
    Pair: (_key, pair) => {
      if (isScalar(pair.key) && typeof pair.key.value === "string") return undefined;
      plain = false;
      return visit.BREAK;
    },
  });
  return plain;
}

/** Can JSON carry this value without changing it? */
function isJsonValue(v: unknown): boolean {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v));
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && Object.values(v).every(isJsonValue);
}

/** "&" starts an anchor for a simple reader, unless a space follows or it is inside a word. */
const LOOSE_AMPERSAND = /&(?=\S)(?<![\p{L}\p{N}_]&(?=[\p{L}\p{N}_]))/u;

/**
 * The fields at the top of a SKILL.md, or null when two correct readers could
 * disagree about them: YAML 1.1 and 1.2 read `yes`, `0755` or `12:30`
 * differently, and Claude compares what it reads with what we send.
 */
export function readSkillHeader(text: string): Record<string, unknown> | null {
  const yaml = headerYaml(text);
  if (yaml === null || LOOSE_AMPERSAND.test(yaml)) return null;
  const read = (version: "1.1" | "1.2"): string | null => {
    const doc = parseDocument(yaml, { version, prettyErrors: false });
    if (!isPlain(doc)) return null;
    const value: unknown = doc.toJS();
    if (!value || typeof value !== "object" || Array.isArray(value) || !isJsonValue(value)) return null;
    return JSON.stringify(value);
  };
  try {
    const old = read("1.1");
    if (old === null || old !== read("1.2")) return null;
    return JSON.parse(old) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ---- what a version looks like to Claude ----

const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;
const REFUSED_TYPES =
  /(\.(zip|tar|t?gz|tgz|bz2|tbz2?|t?xz|zst|7z|rar|jar|war|ear|whl|egg|dmg|pkg|deb|rpm|iso|exe|msi|dll|so|dylib|a|lib|o|obj|class|py[cod]|wasm|node)|\.min\.(js|mjs|cjs|css)|(^|\/)(thumbs\.db|desktop\.ini))$/i;

type Version =
  | { problem: SkillLoadProblem }
  | { problem: null; mayRefuse: SkillLoadProblem | null; frontmatter: Record<string, unknown>; bytes: number };

function buildEntry(name: string, frontmatter: Record<string, unknown>, files: readonly SkillFileMeta[]): SkillEntry {
  return {
    uri: skillUri(name, SKILL_MD),
    frontmatter,
    resources: files
      .map((f) => ({ uri: skillUri(name, f.path), digest: `sha256:${f.sha256}`, size: f.size }))
      .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0)),
  };
}

/** What the file list alone rules out, before SKILL.md is read. */
function sizeProblem(name: string, files: readonly SkillFileMeta[]): SkillLoadProblem | null {
  if (name === RESERVED_NAME) return "reserved_name";
  if (files.length > LOAD_LIMITS.files) return "too_many_files";
  if (files.reduce((n, f) => n + f.size, 0) > LOAD_LIMITS.skillBytes) return "too_large";
  const md = files.find((f) => f.path === SKILL_MD);
  if (!md) return "unclear_header";
  return md.size > LOAD_LIMITS.skillMdBytes ? "skill_md_too_large" : null;
}

/** The official toolkit wants `metadata` to be text by text and `compatibility` short text; Claude doesn't mind. */
function plainDetails(h: Record<string, unknown>): boolean {
  const { metadata, compatibility } = h;
  const metadataOk =
    metadata === undefined ||
    (metadata !== null &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      Object.values(metadata).every((v) => typeof v === "string"));
  const length = typeof compatibility === "string" ? [...compatibility].length : 0;
  return metadataOk && (compatibility === undefined || (length > 0 && length <= 500));
}

function describe(name: string, files: readonly SkillFileMeta[], skillMd: Buffer | undefined): Version {
  const text = skillMd ? exactText(skillMd) : null;
  const frontmatter = text === null ? null : readSkillHeader(text);
  if (
    !frontmatter ||
    frontmatter.name !== name ||
    typeof frontmatter.description !== "string" ||
    Buffer.byteLength(JSON.stringify(frontmatter)) > LOAD_LIMITS.frontmatterBytes
  ) {
    return { problem: "unclear_header" };
  }
  // Ten levels with the skill's own folder.
  const oddName = files.some((f) => !PLAIN_PATH.test(f.path) || f.path.split("/").length > 9);
  const mayRefuse = oddName
    ? "file_names"
    : files.some((f) => REFUSED_TYPES.test(f.path))
      ? "file_types"
      : plainDetails(frontmatter)
        ? null
        : "header_values";
  const bytes = Buffer.byteLength(JSON.stringify(buildEntry(name, frontmatter, files))) + 1;
  return { problem: null, mayRefuse, frontmatter, bytes };
}

/**
 * Read once per version and kept: a version never changes, and its skill keeps
 * its name. The longest unused goes first once the kept text passes the bound.
 */
const KEPT_BYTES = 16 * 1024 * 1024;
const kept = new Map<string, Version>();
let keptBytes = 0;
const weight = (v: Version) => 200 + (v.problem === null ? Buffer.byteLength(JSON.stringify(v.frontmatter)) : 0);

function keep(id: string, v: Version): void {
  if (kept.has(id)) return;
  kept.set(id, v);
  keptBytes += weight(v);
  for (const [old, was] of kept) {
    if (keptBytes <= KEPT_BYTES) break;
    kept.delete(old);
    keptBytes -= weight(was);
  }
}

/** Test seam. */
export function forgetSkillVersions(): void {
  kept.clear();
  keptBytes = 0;
}

type Described = { skill: ReceivedSkill; files: readonly SkillFileMeta[]; version: Version };

/** SKILL.md text read into memory at once, at most. */
const READ_AT_ONCE = 8 * 1024 * 1024;

async function describeAll(skills: ReceivedSkill[]): Promise<Described[]> {
  const lists = await versionFileLists(skills.map((s) => s.versionId));
  const found = new Map<string, Version>();
  const toRead: Array<{ skill: ReceivedSkill; size: number }> = [];
  for (const skill of skills) {
    const known = kept.get(skill.versionId);
    if (known) {
      kept.delete(skill.versionId);
      kept.set(skill.versionId, known);
      found.set(skill.versionId, known);
      continue;
    }
    const files = lists.get(skill.versionId) ?? [];
    const problem = sizeProblem(skill.name, files);
    if (problem) found.set(skill.versionId, { problem });
    else toRead.push({ skill, size: files.find((f) => f.path === SKILL_MD)?.size ?? 0 });
  }
  while (toRead.length > 0) {
    const batch: ReceivedSkill[] = [];
    let size = 0;
    while (toRead.length > 0 && (batch.length === 0 || size + toRead[0].size <= READ_AT_ONCE)) {
      const next = toRead.shift()!;
      size += next.size;
      batch.push(next.skill);
    }
    const texts = await versionSkillMds(batch.map((s) => s.versionId));
    for (const skill of batch) {
      const text = texts.get(skill.versionId);
      const version = describe(skill.name, lists.get(skill.versionId) ?? [], text);
      found.set(skill.versionId, version);
      // Not there: the skill was deleted a moment ago, which says nothing to keep.
      if (text) keep(skill.versionId, version);
    }
  }
  return skills.map((skill) => ({
    skill,
    files: lists.get(skill.versionId) ?? [],
    version: found.get(skill.versionId)!,
  }));
}

// ---- the extension's methods ----

/** Required first, then by name: what stays when a list is too long for Claude. */
function inOrder(a: ReceivedSkill, b: ReceivedSkill): number {
  if (a.level !== b.level) return a.level === "required" ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * An address holds only the skill's name, so when several of a connection's
 * vaults have one of that name, the first vault's that loads is offered
 * (`skillAt` finds the same one). The skill tools reach the others.
 */
async function offered(orgIds: readonly string[], userId: string) {
  const found: Described[] = [];
  const taken = new Set<string>();
  for (const orgId of orgIds) {
    for (const d of await describeAll(await skillsOfPerson(orgId, userId))) {
      if (taken.has(d.skill.name)) continue;
      if (d.version.problem === null) taken.add(d.skill.name);
      found.push(d);
    }
  }
  const all = found.sort((a, b) => inOrder(a.skill, b.skill));
  const entries: SkillEntry[] = [];
  const leftOut = new Map<string, SkillLoadProblem>();
  let bytes = 0;
  for (const { skill, files, version } of all) {
    if (version.problem !== null) {
      leftOut.set(skill.id, version.problem);
    } else if (entries.length >= LOAD_LIMITS.skills || bytes + version.bytes > LOAD_LIMITS.listBytes) {
      leftOut.set(skill.id, "list_full");
    } else {
      bytes += version.bytes;
      entries.push(buildEntry(skill.name, version.frontmatter, files));
    }
  }
  return { entries, leftOut };
}

/** `skills/list`: one page, since the whole list is bounded. */
export async function listSkillEntries(orgIds: readonly string[], userId: string): Promise<SkillEntry[]> {
  return (await offered(orgIds, userId)).entries;
}

/** The skill an address names, when this person gets it and Claude can take it. */
async function skillAt(orgIds: readonly string[], userId: string, uri: string) {
  const name = nameInUri(uri);
  if (name === null) return null;
  for (const orgId of orgIds) {
    const [found] = await describeAll(await skillsOfPerson(orgId, userId, name));
    if (found && found.version.problem === null) return { ...found, orgId, frontmatter: found.version.frontmatter };
  }
  return null;
}

/** `skills/get`: the entry as it is now, or null. */
export async function getSkillEntry(orgIds: readonly string[], userId: string, uri: string): Promise<SkillEntry | null> {
  const found = await skillAt(orgIds, userId, uri);
  if (!found || uri !== skillUri(found.skill.name, SKILL_MD)) return null;
  return buildEntry(found.skill.name, found.frontmatter, found.files);
}

export type ResourceContents = { uri: string; mimeType: string } & ({ text: string } | { blob: string });

/**
 * `resources/read`: one file, or null. The address is compared with the ones we
 * hand out, never decoded, so no spelling of it reaches anything else.
 */
export async function readSkillResource(orgIds: readonly string[], userId: string, uri: string): Promise<ResourceContents | null> {
  const found = await skillAt(orgIds, userId, uri);
  const file = found?.files.find((f) => skillUri(found.skill.name, f.path) === uri);
  if (!found || !file) return null;
  const bytes = await skillFileOfPerson(found.orgId, userId, found.skill.versionId, file.path);
  if (!bytes) return null;
  const text = exactText(bytes);
  if (text === null) return { uri, mimeType: "application/octet-stream", blob: bytes.toString("base64") };
  return { uri, mimeType: /\.(md|markdown)$/i.test(file.path) ? "text/markdown" : "text/plain", text };
}

/**
 * What stops or may stop Claude from loading the version of this skill the team
 * is on, for its page in the app; null when nothing does.
 */
export async function skillLoadProblem(
  orgId: string,
  userId: string,
  skill: { id: string; name: string; versionId: string },
): Promise<SkillLoadProblem | null> {
  const [{ version }] = await describeAll([{ ...skill, level: "optional" }]);
  if (version.problem !== null) return version.problem;
  return (await offered([orgId], userId)).leftOut.get(skill.id) ?? version.mayRefuse;
}
