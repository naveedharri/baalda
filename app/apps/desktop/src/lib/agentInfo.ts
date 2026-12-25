// `.context/whoami.md` (#423): who is signed in to this vault and what they
// may change, for AI tools working in the folder (Claude Code, Codex, …).
//
// Written for the OPEN, SYNCED vault while someone is signed in; removed when
// nobody is (signed out, a local-only vault). `.context/` never syncs, so every
// computer holds its own person's file. Rewritten when the person, their role
// or their view-only places change; the server stays the judge of every edit.
// MCP tools get the same answer from the `whoami` tool.
import type { Share } from "./api";
import * as ipc from "./ipc";
import { hasVaultLock, lockBlocksCaller, lockScopesByPath } from "./locks";
import { syncManager } from "./sync/docSession";
import { useStore } from "../store";

export interface AgentInfoInput {
  name: string;
  email: string;
  vaultName: string;
  role: string | null;
  /** The whole vault is view-only for them (except `editable`). */
  vaultViewOnly: boolean;
  /** Top-most view-only places (folders end in "/"), when not vault-wide. */
  viewOnly: string[];
  /** Places they may edit inside a view-only vault. */
  editable: string[];
  updatedAt: string;
}

const LIST_MAX = 200;

/**
 * Names and paths are typed by people: on one line and without characters that
 * hide or reorder text, so none can read as a line of this file's own.
 */
function oneLine(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, " ")
    .trim();
}

/** A person's or vault's name in running text. */
function plainName(text: string): string {
  return oneLine(text).replace(/[`#*<>\[\]]/g, "").replace(/\s+/g, " ").slice(0, 120).trim();
}

/** A path as code, whatever backticks it holds. */
function asCode(path: string): string {
  const p = oneLine(path);
  const longest = Math.max(0, ...(p.match(/`+/g) ?? []).map((m) => m.length));
  if (!longest) return `\`${p}\``;
  const fence = "`".repeat(longest + 1);
  return `${fence} ${p} ${fence}`;
}

function list(paths: readonly string[]): string {
  const shown = paths.slice(0, LIST_MAX).map((p) => `- ${asCode(p)}`);
  if (paths.length > LIST_MAX) shown.push(`- …and ${paths.length - LIST_MAX} more`);
  return shown.join("\n");
}

/** The file's text (pure). Uses the person's name, never a pronoun. */
export function buildAgentInfo(i: AgentInfoInput): string {
  const name = plainName(i.name);
  const email = oneLine(i.email);
  const who = name || email;
  const manages = i.role === "owner" || i.role === "admin";
  const lines: string[] = [
    "# Who you are working for",
    "",
    "Baalda writes this file for AI tools working in this folder and rewrites it when access changes. Don't edit it.",
    "",
    `- Person: ${who}${name ? ` (${email})` : ""}`,
    `- Vault: ${plainName(i.vaultName)}`,
    `- Role in this vault: ${i.role ?? "member"}`,
    `- Updated: ${i.updatedAt}`,
    "",
    `## What ${who} can change`,
    "",
  ];
  if (i.vaultViewOnly) {
    lines.push(`${who} can only view this vault. Changes made here don't reach the team, and Baalda may put the team's version back.`);
    if (i.editable.length) {
      lines.push("", `Except these, which ${who} can edit (a folder: everything inside it):`, "", list(i.editable));
    }
  } else if (i.viewOnly.length) {
    lines.push(
      `${who} can edit everything here except these, which are view only (a folder: everything inside it). Changes to them don't reach the team, and Baalda puts the team's version back.`,
      "",
      list(i.viewOnly),
    );
  } else {
    lines.push(`${who} can edit everything in this folder.`);
  }
  lines.push(
    "",
    "## Deleting, renaming and moving",
    "",
    manages
      ? `${who} can delete, rename and move anything ${who} can edit.`
      : `${who} can delete, rename or move only what ${who} created. Deleting or renaming anything else is undone.`,
    "",
    "## Comments",
    "",
    "People leave comments in notes as `%%Name: text%%`. To answer one, add your own right after it,",
    "signed with your name: `%%Claude: your reply%%`. Don't change or remove anyone else's comment.",
    "Comments stay inside the team: public pages leave them out.",
    "",
    "## Good to know",
    "",
    `- Notes and files ${who} can't see are not in this folder.`,
    "- Baalda's server decides. A change it refuses is put back, and the person is told.",
    "",
  );
  return lines.join("\n");
}

/**
 * Shortest listing of the paths where `pred` holds: a folder stands for
 * itself and everything under it only when `pred` holds for ALL of it,
 * otherwise its matching items are listed one by one.
 */
export function compressPlaces(
  paths: readonly string[],
  folders: ReadonlySet<string>,
  pred: (path: string) => boolean,
): string[] {
  const ancestors = (p: string) => {
    const out: string[] = [];
    const segs = p.split("/");
    for (let i = 1; i < segs.length; i++) {
      const a = segs.slice(0, i).join("/");
      if (folders.has(a)) out.push(a);
    }
    return out; // outermost first
  };
  const broken = new Set<string>(); // folders with something under them (or themselves) outside pred
  for (const p of paths) {
    if (pred(p)) continue;
    if (folders.has(p)) broken.add(p);
    for (const a of ancestors(p)) broken.add(a);
  }
  const full = (f: string) => pred(f) && !broken.has(f);
  const out = new Set<string>();
  for (const p of paths) {
    if (!pred(p)) continue;
    const top = [...ancestors(p), ...(folders.has(p) ? [p] : [])].find(full);
    if (top !== undefined) out.add(`${top}/`);
    // A folder only partly so says nothing about notes: its items speak.
    else if (!folders.has(p)) out.add(p);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

/**
 * View-only and editable places for the caller, by the editor's own rule
 * (`lockBlocksCaller` over the lock overlay); no second permission rule.
 * `index` is the registry's id → path map, `folders` its folder paths.
 */
export function viewOnlyPlaces(
  locks: Share[],
  lifts: Share[],
  userId: string,
  index: ReadonlyMap<string, string>,
  folders: ReadonlySet<string>,
) {
  const map = lockScopesByPath(null, locks, userId, lifts, index);
  const paths = [...new Set(index.values())];
  const blocked = (p: string) => lockBlocksCaller(map, p);
  if (hasVaultLock(locks)) {
    return { vaultViewOnly: true, viewOnly: [], editable: compressPlaces(paths, folders, (p) => !blocked(p)) };
  }
  return { vaultViewOnly: false, viewOnly: compressPlaces(paths, folders, blocked), editable: [] };
}

type Plan = { epoch: ipc.VaultEpoch; text: string | null } | "wait";

/** What the file should hold now: text, null (remove), or "wait" (not known yet: leave it). */
function plan(): Plan {
  const s = useStore.getState();
  if (!s.vault) return "wait";
  const epoch = s.vault.epoch;
  if (s.authStatus !== "signed-in" || !s.session || s.openFolderIsSynced === false || !s.syncEnabled) {
    return s.authStatus === "unknown" ? "wait" : { epoch, text: null };
  }
  const reg = syncManager.registry;
  const uid = s.session.user.id;
  const me = s.members.find((m) => m.userId === uid);
  if (!reg.vaultId || !syncManager.isLive() || s.locksVaultId !== reg.vaultId || !me) return "wait";
  const index = reg.idToPathIndex();
  const folders = new Set<string>();
  for (const p of index.values()) if (reg.getFolderId(p)) folders.add(p);
  const places = viewOnlyPlaces(s.locks, s.lifts, uid, index, folders);
  const org = s.session.activeOrganizationId;
  return {
    epoch,
    text: buildAgentInfo({
      name: s.session.user.name ?? "",
      email: s.session.user.email,
      vaultName: s.organizations.find((o) => o.id === org)?.name ?? s.vault.name,
      role: me.role,
      ...places,
      updatedAt: "",
    }),
  };
}

/** Start once (App mount). Returns the stop function. */
export function startAgentInfoWatch(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last: string | null = null; // "epoch|text" last written
  let writtenEpoch: ipc.VaultEpoch | null = null; // the vault holding our file
  const apply = (epoch: ipc.VaultEpoch, text: string | null) => {
    const key = `${epoch}|${text ?? ""}`;
    if (key === last) return;
    const stamped = text === null ? null : text.replace("- Updated: ", `- Updated: ${new Date().toISOString()}`);
    last = key;
    writtenEpoch = text === null ? null : epoch;
    void ipc.setAgentInfo(stamped, epoch).catch((e: unknown) => {
      if (last === key) last = null;
      console.warn("[agent-info] write failed", e);
    });
  };
  const flush = () => {
    timer = null;
    const p = plan();
    if (p !== "wait") apply(p.epoch, p.text);
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 1500);
  };
  const unsub = useStore.subscribe((st, prev) => {
    // Signed out: no vault on this computer keeps naming them, including the
    // ones left earlier in the session (not open, so not covered below), and
    // at a launch that finds the session already gone. Offline is not signed
    // out (`authOffline`: the server just didn't answer), so that waits.
    const signedOut = (s: typeof st) => s.authStatus === "signed-out" && !s.authOffline;
    if (signedOut(st) && !signedOut(prev)) {
      void ipc.clearAgentInfoEverywhere().catch((e: unknown) => console.warn("[agent-info] clear failed", e));
    }
    // Signed out, sync off or another vault: take our file away NOW, while
    // the vault it sits in is still the one Rust holds (a sign-out closes it
    // in the same step, before any debounce would run).
    if (
      writtenEpoch !== null &&
      (st.authStatus !== "signed-in" || !st.syncEnabled || st.openFolderIsSynced === false || st.vault?.epoch !== writtenEpoch)
    ) {
      apply(writtenEpoch, null);
    }
    if (
      st.vault !== prev.vault || st.session !== prev.session || st.authStatus !== prev.authStatus ||
      st.syncEnabled !== prev.syncEnabled || st.openFolderIsSynced !== prev.openFolderIsSynced ||
      st.locksVaultId !== prev.locksVaultId || st.locks !== prev.locks || st.lifts !== prev.lifts ||
      st.members !== prev.members || st.organizations !== prev.organizations || st.tree !== prev.tree
    ) schedule();
  });
  // Going live and folder changes don't always touch the store: look again
  // now and then (written only when the text changed).
  const tick = setInterval(schedule, 30_000);
  schedule();
  return () => {
    unsub();
    clearInterval(tick);
    if (timer) clearTimeout(timer);
  };
}
