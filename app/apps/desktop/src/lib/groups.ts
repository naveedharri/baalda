import type { AccessGroup, GroupGrant, HeldPerson, MemberOverview } from "./api";

/** `/health` feature: access groups (server migration 097). */
/** A group that gives nothing anywhere: one of the three levels, No access (2026-11-27). */
export const NOTHING_SHARED_YET = "No access";
export const ACCESS_GROUPS_FEATURE = "access-groups";

/** The colours the server accepts (`groups/service.ts GROUP_COLORS`). */
export const GROUP_COLORS = ["violet", "green", "orange", "blue", "pink", "yellow", "teal", "red"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

/**
 * A group's own shade (2026-11-29): a hue worked out from its id, anywhere from
 * blue to the brand purple (no pinks), so every group gets its own and two
 * groups rarely match. Stable: the same group always gets the same shade.
 */
export const GROUP_HUE_FROM = 205;
export const GROUP_HUE_SPAN = 85;
export function groupHue(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return GROUP_HUE_FROM + (h % (GROUP_HUE_SPAN * 10)) / 10;
}

/** A group's colour, or a stable pick from its id when it has none. */
export function groupColor(group: Pick<AccessGroup, "id" | "color">): GroupColor {
  if (group.color && (GROUP_COLORS as readonly string[]).includes(group.color)) return group.color as GroupColor;
  let h = 0;
  for (const ch of group.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length];
}

/**
 * Starting points on the empty Access groups page (2026-11-29). Each opens New
 * access group filled in: the name, who is ticked and whether new members
 * join. Nothing is created until the person goes through the dialog, and what
 * the group opens is still chosen there. The icon follows the name
 * (`groupIcon.ts`), as for any group.
 */
export interface GroupTemplate {
  id: string;
  name: string;
  color: GroupColor;
  /** One line under the name: who it is for. */
  blurb: string;
  /** Ticked at the start: everyone, the owners and admins, or nobody. */
  people: "all" | "admins" | "none";
  autoJoin: boolean;
}

export const GROUP_TEMPLATES: readonly GroupTemplate[] = [
  { id: "everyone", name: "Everyone", color: "violet", blurb: "Every member, and everyone who joins later.", people: "all", autoJoin: true },
  { id: "onboarding", name: "Onboarding", color: "green", blurb: "New members join on their own. Open what they need on day one.", people: "none", autoJoin: true },
  { id: "leadership", name: "Leadership", color: "orange", blurb: "Owners and admins, for plans, hiring and finance.", people: "admins", autoJoin: false },
  { id: "contractors", name: "Contractors", color: "blue", blurb: "Outside help. Open only the folders they work on.", people: "none", autoJoin: false },
  { id: "clients", name: "Clients", color: "teal", blurb: "People outside the team who see only their own folder.", people: "none", autoJoin: false },
  { id: "sales", name: "Sales", color: "yellow", blurb: "Deals, pitches and customer notes.", people: "none", autoJoin: false },
  { id: "marketing", name: "Marketing", color: "pink", blurb: "Campaigns, brand and content.", people: "none", autoJoin: false },
  { id: "engineering", name: "Engineering", color: "red", blurb: "Specs, docs and runbooks.", people: "none", autoJoin: false },
];

/** A template's name, or "<name> 2", "<name> 3"… when a group already has it. */
export function templateGroupName(name: string, groups: readonly Pick<AccessGroup, "name">[]): string {
  const taken = new Set(groups.map((g) => g.name.trim().toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  let n = 2;
  while (taken.has(`${name} ${n}`.toLowerCase())) n++;
  return `${name} ${n}`;
}

/** The next colour for a new group: the least used one, in palette order. */
export function nextGroupColor(groups: ReadonlyArray<Pick<AccessGroup, "id" | "color">>): GroupColor {
  const used = new Map<GroupColor, number>(GROUP_COLORS.map((c) => [c, 0]));
  for (const g of groups) {
    const c = groupColor(g);
    used.set(c, (used.get(c) ?? 0) + 1);
  }
  let best: GroupColor = GROUP_COLORS[0];
  for (const c of GROUP_COLORS) if ((used.get(c) ?? 0) < (used.get(best) ?? 0)) best = c;
  return best;
}

const lastPart = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

/**
 * One line saying what a group gives, for the groups list:
 * "Can edit everything", "Can edit Specs and 2 more", "Can view Specs · Can edit Design",
 * "No access". `null` grants (plain members) say nothing.
 */
export function groupAccessSummary(grants: readonly GroupGrant[] | null): string | null {
  if (grants === null) return null;
  // A No access row (migration 100) gives nothing: it only stops this group
  // below a folder it otherwise reaches, so it reads as an exception.
  const hidden = grants.filter((g) => g.permission === "denied");
  grants = grants.filter((g) => g.permission !== "denied");
  if (grants.length === 0) return NOTHING_SHARED_YET;
  const vault = grants.find((g) => g.resourceType === "vault");
  const items = grants.filter((g) => g.resourceType !== "vault");
  const except = hidden.length === 0 ? ""
    : ` except ${hidden[0].path ? lastPart(hidden[0].path) : "an item"}${hidden.length > 1 ? ` and ${hidden.length - 1} more` : ""}`;
  const part = (perm: "edit" | "view") => {
    const list = items.filter((g) => g.permission === perm);
    if (list.length === 0) return null;
    const first = list[0].path ? lastPart(list[0].path) : "an item";
    const verb = perm === "edit" ? "Can edit" : "Can view";
    return list.length === 1 ? `${verb} ${first}` : `${verb} ${first} and ${list.length - 1} more`;
  };
  if (vault) {
    const head = (vault.permission === "edit" ? "Can edit everything" : "Can view everything") + except;
    // Under a vault edit nothing more can add; under a vault view only edits do.
    const extra = vault.permission === "view" ? part("edit") : null;
    return extra ? `${head} · ${extra}` : head;
  }
  return [part("edit"), part("view")].filter(Boolean).join(" · ");
}

/** "3 members" / "1 member, 1 invited". */
export function groupCountLine(group: Pick<AccessGroup, "memberIds" | "invited">): string {
  const base = plural(group.memberIds.length, "member");
  return group.invited.length ? `${base}, ${group.invited.length} invited` : base;
}

/** Groups matching a search, by name or by a member's name or email. */
export function filterGroups(
  query: string,
  groups: readonly AccessGroup[],
  members: readonly Pick<MemberOverview, "userId" | "name" | "email">[],
): AccessGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...groups];
  const byId = new Map(members.map((m) => [m.userId, m]));
  return groups.filter((g) =>
    g.name.toLowerCase().includes(q) ||
    g.memberIds.some((id) => {
      const m = byId.get(id);
      return !!m && ((m.name ?? "").toLowerCase().includes(q) || (m.email ?? "").toLowerCase().includes(q));
    }),
  );
}

/** The groups a person is in, in list order. */
export function groupsOf(userId: string, groups: readonly AccessGroup[]): AccessGroup[] {
  return groups.filter((g) => g.memberIds.includes(userId));
}

/** A group name the server will take: trimmed, 1–60 characters, not taken (case-insensitive). */
export function groupNameProblem(name: string, groups: readonly Pick<AccessGroup, "id" | "name">[], selfId?: string): string | null {
  const n = name.trim();
  if (!n) return "Give the group a name.";
  if (n.length > 60) return "Keep the name under 60 characters.";
  if (groups.some((g) => g.id !== selfId && g.name.trim().toLowerCase() === n.toLowerCase())) return "A group already has this name.";
  return null;
}

/** The name a new group gets when none is typed: "Group 1", "Group 2"…, the
 *  first one no group in the vault has (any case). */
export function defaultGroupName(groups: readonly Pick<AccessGroup, "name">[]): string {
  const taken = new Set(groups.map((g) => g.name.trim().toLowerCase()));
  let n = 1;
  while (taken.has(`group ${n}`)) n++;
  return `Group ${n}`;
}

/** Option value prefix for groups inside access menus. */
export const GROUP_OPTION = "group:";
export const isGroupOption = (v: string) => v.startsWith(GROUP_OPTION);
export const groupOptionId = (v: string) => v.slice(GROUP_OPTION.length);

/** True when the group opens the whole vault (a vault-level grant). A group
 *  made "for everyone" is like this, and for people with nothing of their own
 *  it is the only way in: the vault itself is Only what's shared. */
export function groupOpensWholeVault(grants: readonly GroupGrant[] | null): boolean {
  return !!grants?.some((g) => g.resourceType === "vault" && (g.permission === "edit" || g.permission === "view"));
}

/** The confirm text for taking one person out of a group. It names the loss
 *  plainly: what the group gave leaves their computer, notes they wrote
 *  included, because an Only what's shared vault gives authors nothing of
 *  their own. Nothing is deleted for the team. */
export function groupRemoveNote(groupName: string, grants: readonly GroupGrant[] | null, who: { self: boolean; name: string }): string {
  const they = who.self ? "you" : who.name;
  const computer = who.self ? "this computer" : "their computer";
  if (groupOpensWholeVault(grants)) {
    return `${groupName} is how ${they} ${who.self ? "get" : "gets"} into this vault. Without it, most of the vault leaves ${computer}, even notes ${who.self ? "you" : "they"} wrote. Nothing is deleted, and adding ${who.self ? "yourself" : "them"} back brings it back.`;
  }
  return `${who.self ? "You lose" : `${who.name} loses`} what ${groupName} gave, even notes ${who.self ? "you" : "they"} wrote there. ${who.self ? "Your" : "Their"} own access and other groups stay. Nothing is deleted.`;
}

/** The confirm text for deleting a group. */
export function groupDeleteNote(groupName: string, grants: readonly GroupGrant[] | null, memberCount: number): string {
  const members = memberCount === 1 ? "Its member keeps" : `Its ${memberCount} members keep`;
  if (groupOpensWholeVault(grants)) {
    return `${groupName} is how its members get into this vault. ${members} only their own access and other groups, so most of the vault leaves their computers, even notes they wrote. Nothing is deleted, but you can't undo this.`;
  }
  const lose = memberCount === 1 ? "Its member loses" : `Its ${memberCount} members lose`;
  return `${lose} what ${groupName} gave, even notes they wrote there. Their own access and other groups stay. Nothing is deleted, but you can't undo this.`;
}

/**
 * The note beside a person on a group's member list (2026-11-30): said only
 * when their own access differs from following their groups. Nothing when
 * they simply follow the group.
 */
export function groupMemberNote(access: Pick<NonNullable<MemberOverview["access"]>, "own" | "personal"> | undefined): string {
  if (!access) return "";
  if (access.own) return "Has their own access to everything, so this group changes nothing for them.";
  if (access.personal) return "Has their own access in some places, so this group may not apply there.";
  return "";
}

const HELD_LEVEL: Record<HeldPerson["current"], string> = { edit: "Can edit", view: "Can view", none: "No access" };
const HELD_RANK: Record<HeldPerson["current"], number> = { none: 0, view: 1, edit: 2 };

/** One line of the held-back dialog: what the person has, why, and what the
 *  group would give. `place`/`ownPlace` are names ("Specs", "the whole vault"). */
export function heldPersonLine(h: HeldPerson, groupName: string, place: string | null, ownPlace: string | null): string {
  // Their own whole-vault level, above what the group gives (2026-11-28).
  if (h.resourceType === "vault" && h.ownAt === "here" && (h.current === "edit" || h.current === "view") && HELD_RANK[h.groupGives] < HELD_RANK[h.current]) {
    return `Has ${h.current === "edit" ? "Can edit everything" : "Can view everything"} of their own. Using the group's takes that away, so they get only what their groups give.`;
  }
  const where = place ?? (h.resourceType === "vault" ? "the whole vault" : "here");
  const has = `${HELD_LEVEL[h.current]} on ${where}`;
  const why = h.ownAt === "here"
    ? "set just for them"
    : h.ownPlace.resourceType === "vault"
      ? "from their own access to everything"
      : `from what was set for them on ${ownPlace ?? "a folder above"}`;
  return `${has}, ${why}. ${groupName} gives ${HELD_LEVEL[h.groupGives]}.`;
}

