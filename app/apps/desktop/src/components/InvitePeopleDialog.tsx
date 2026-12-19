import { createPortal } from "react-dom";
import { INVITED } from "../lib/gettingStarted";
import { useEffect, useState } from "react";
import type { AccessGroup, InviteManyResult, TeamAccessMode, TeamAccessPosture } from "../lib/api";
import { GROUP_OPTION, groupOptionId, isGroupOption } from "../lib/groups";
import { authManager } from "../lib/auth/authManager";
import { inviteWithVaultKeys, vaultKeysJoinCode } from "../lib/vaultKeys/runtime";
import { classifyLimitError, freeLimitOf, invitePrewarning, limitFromError, peopleLimitReason, type LimitKind } from "../lib/billing";
import { buildInviteLink } from "../lib/inviteLink";
import { isValidEmail, splitEmails } from "../lib/membersAccess";
import { useStore } from "../store";
import { AsyncButton } from "./AsyncButton";
import { LimitNudge } from "./LimitNudge";
import { PeopleLimitNotice, inviteLimitError, peopleLimitKind } from "./PeopleLimitNotice";
import { MenuSelect } from "./MenuSelect";
import { toast } from "../lib/toast";
import { serverFeatures } from "../lib/serverFeatures";
import { ConfirmDialog } from "./ConfirmDialog";

/** The server can replace the join code (`POST /api/orgs/:orgId/join-code/rotate`). */
const JOIN_CODE_ROTATE_FEATURE = "join-code-rotate";
import { UpgradeDialog } from "./UpgradeDialog";

/** `default` = no level of their own: only what is shared with them or their groups. */
type InviteAccess = Exclude<TeamAccessMode, "private"> | "default";

const SEES_NOTHING = "They'll see an empty vault until you share notes or add them to a group.";
/** The Access menu's values: a level, or a group to join (`group:<id>`, toggles). */
type AccessChoice = InviteAccess | `group:${string}` | "groups";

// Three levels (2026-11-27): No access is no level of their own, so what you
// share with them later and the groups they join still open things.
const ACCESS_LEVELS: ReadonlyArray<{ value: InviteAccess; label: string; hint?: string }> = [
  { value: "open", label: "Can edit everything" },
  { value: "readonly", label: "Can view everything" },
  { value: "default", label: "No access", hint: "Nothing until you share something with them or add them to a group" },
];

/**
 * What someone who joins with no level of their own gets in a vault still on
 * an older New members setting (`join_default` open/readonly, a vault the
 * access model conversion has not reached yet), or null where they start on
 * Only what's shared. The server still applies that setting there.
 */
export function legacyNewMembersLine(mode?: TeamAccessMode | null): string | null {
  return mode === "open" ? "New members start on Can edit everything"
    : mode === "readonly" ? "New members start on Can view everything"
      : null;
}

/**
 * The New members setting worth passing to the dialog: only while the vault
 * still has an older Default access (`posture` edit/view, not converted yet),
 * where the server still applies it. A converted vault (sealed, or never
 * shared) gives joiners what their groups open, whatever the old setting says.
 */
export function legacyNewMembersSetting(
  posture: TeamAccessPosture | null | undefined,
  mode: TeamAccessMode | null | undefined,
): TeamAccessMode | null {
  return (posture === "edit" || posture === "view") && (mode === "open" || mode === "readonly") ? mode : null;
}

/**
 * The Access menu's levels (2026-11-25): new members start on Only what's
 * shared, so that is the default and means "no level of their own". New
 * admins start on Can edit everything, so their menu has only that. In a vault
 * still on an older New members setting the default is that setting.
 */
export function inviteAccessOptions(
  role: "member" | "admin" = "member",
  newMembers: TeamAccessMode | null = null,
  /** The level the vault's members had team-wide before 2026-11-27 (`newMemberLevel`): it is the default. */
  startLevel: TeamAccessMode | null = null,
): Array<{ value: InviteAccess; label: string; hint?: string; tag?: string }> {
  if (role === "admin") return [{ value: "open", label: "Can edit everything", hint: "Admins start on Can edit everything" }];
  if (startLevel === "open" || startLevel === "readonly") {
    return ACCESS_LEVELS.map((o) => o.value === startLevel
      ? { ...o, hint: "Like the members already in the vault", tag: "Default" }
      : o);
  }
  const legacy = legacyNewMembersLine(newMembers);
  return ACCESS_LEVELS.map((o) =>
    o.value !== "default" ? o
      : legacy ? { value: "default" as const, label: "Vault default", hint: legacy, tag: "Default" }
        : o);
}

/** Add typed or pasted text to the chip list, de-duplicated case-insensitively. */
export function addChips(chips: readonly string[], text: string): string[] {
  const seen = new Set(chips.map((c) => c.toLowerCase()));
  const out = [...chips];
  for (const email of splitEmails(text)) {
    if (seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    out.push(email);
  }
  return out;
}

/**
 * Invite several people at once, each with a role and an access level. One
 * request; each address reports its own outcome, using the same three
 * messages the old Members tab showed (emailed / no email server / email
 * failed, with the link to share).
 */
export function InvitePeopleDialog({ orgId, vaultName = "this vault", newMembersAccess = null, startLevel = null, defaultKnown = true, canSetCodeGroups: canManageCode = false, canManageBilling = false, seatAccount = null, ownerName = null, groups = [], onClose, onInvited }: {
  orgId: string;
  /** For the join-code sentence. */
  vaultName?: string;
  /** The vault's New members setting (`GET access-default`); only an older open/readonly one changes what is said. */
  newMembersAccess?: TeamAccessMode | null;
  /** The level new invites start on (the vault's old team-wide level, `overview.newMemberLevel`). */
  startLevel?: TeamAccessMode | null;
  /** False until the vault's Default access is known; an unknown default never warns that someone sees nothing. */
  defaultKnown?: boolean;
  /** Owners/admins: choose the access groups the join code adds people to. */
  canSetCodeGroups?: boolean;
  /** The owner can add seats from the notice. */
  canManageBilling?: boolean;
  /** The account's seats, for the warning shown before anyone types (Team model only). */
  seatAccount?: Parameters<typeof invitePrewarning>[0] | null;
  /** The vault owner's name, so an admin knows whom to ask. */
  ownerName?: string | null;
  /** Access groups the invitees can join instead of getting a level (empty: none offered). */
  groups?: readonly AccessGroup[];
  onClose: () => void;
  /** Called with the per-address results so the roster can add rows at once. */
  onInvited: (results: InviteManyResult[], sent: { role: string; access: TeamAccessMode | null; groupIds?: string[] }) => void;
}) {
  const serverUrl = useStore((s) => s.serverUrl);
  const [chips, setChips] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [pickedAccess, setAccess] = useState<InviteAccess>("default");
  // Owners and admins start with Can edit everything (their own level, which
  // can still be lowered later); members start on the vault default. Switching
  // the role moves the Access choice along until it is picked by hand.
  const [accessPicked, setAccessPicked] = useState(false);
  // An admin can edit everything, whatever the menu held; back to Member,
  // a level picked by hand comes back.
  const chooseRole = (next: "member" | "admin") => setRole(next);
  const startsOn: InviteAccess = startLevel === "open" || startLevel === "readonly" ? startLevel : "default";
  const access: InviteAccess = role === "admin" ? "open" : accessPicked ? pickedAccess : startsOn;
  // Groups to join on acceptance. Picking any means no personal level: a
  // personal vault-wide level would make the groups do nothing (the server
  // refuses both together).
  const [joinGroups, setJoinGroups] = useState<string[]>([]);
  const groupIds = role === "admin" ? [] : joinGroups.filter((id) => groups.some((g) => g.id === id));
  const accessValue: AccessChoice = groupIds.length ? "groups" : access;
  const accessOptions: ReadonlyArray<{ value: AccessChoice; label: string; hint?: string; section?: string; checked?: boolean }> = [
    ...inviteAccessOptions(role, newMembersAccess, startLevel),
    ...groups.map((g, i) => ({
      value: `${GROUP_OPTION}${g.id}` as const,
      label: g.name,
      hint: i === 0 ? "Joins the group and gets what it can open" : undefined,
      section: i === 0 ? "Or add to access groups" : undefined,
      checked: groupIds.includes(g.id),
    })),
  ];
  const chooseAccess = (v: AccessChoice) => {
    if (v === "groups") return;
    if (isGroupOption(v)) {
      const id = groupOptionId(v);
      setJoinGroups((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
      return;
    }
    setAccess(v as InviteAccess);
    setAccessPicked(true);
    setJoinGroups([]);
  };
  const groupsLabel = groupIds.length
    ? (() => {
        const first = groups.find((g) => g.id === groupIds[0])?.name ?? "Group";
        return groupIds.length === 1 ? first : `${first} + ${groupIds.length - 1}`;
      })()
    : null;
  const [code, setCode] = useState<string | null>(null);
  const shortCode = code ? code.split("-")[0]! : "";
  const [results, setResults] = useState<InviteManyResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState<{ kind: LimitKind; limit: number | null } | null>(null);
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [peopleErr, setPeopleErr] = useState<unknown>(null);
  // Redesign: email and join code each get a tab of their own.
  const [tab, setTab] = useState<"email" | "code">("email");
  const [copied, setCopied] = useState(false);
  // "Make a new code" (owners/admins, on a server that can): the old code stops.
  const [canRenewCode, setCanRenewCode] = useState(false);
  const [renewing, setRenewing] = useState(false);
  useEffect(() => {
    if (!canManageCode) return;
    let live = true;
    void serverFeatures(serverUrl, () => authManager.api.getHealth(serverUrl)).then((f) => {
      if (live) setCanRenewCode(f.has(JOIN_CODE_ROTATE_FEATURE));
    });
    return () => { live = false; };
  }, [serverUrl, canManageCode]);
  const renewCode = async () => {
    try {
      const fresh = await authManager.api.rotateJoinCode(orgId);
      setCode(await vaultKeysJoinCode(orgId, fresh));
      setRenewing(false);
      toast("New join code made. The old one no longer works.");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Couldn't make a new join code.", "error");
    }
  };

  // The access groups the join code adds people to; null until known, and on
  // a server that cannot set them (no groups section then).
  const [codeGroups, setCodeGroups] = useState<string[] | null>(null);
  // The level people who join by the code start on (2026-11-27); undefined on
  // a server that can't set one.
  const [codeLevel, setCodeLevel] = useState<"edit" | "view" | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    authManager.api
      .getJoinCodeInfo()
      .then((info) => {
        if (live) { setCodeGroups(info.groupIds); setCodeLevel(info.level); }
        return vaultKeysJoinCode(orgId, info.code);
      })
      .then((c) => { if (live) setCode(c); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  const codeGroupIds = (codeGroups ?? []).filter((id) => groups.some((g) => g.id === id));
  const toggleCodeGroup = (id: string) => {
    if (codeGroups === null) return;
    replaceCodeGroups(codeGroups.includes(id) ? codeGroups.filter((x) => x !== id) : [...codeGroups, id]);
  };
  const replaceCodeGroups = (next: string[]) => {
    if (codeGroups === null) return;
    const prev = codeGroups;
    setCodeGroups(next);
    // Groups or a level, never both: the server clears the level.
    if (next.length && codeLevel) setCodeLevel(null);
    authManager.api
      .setJoinCodeGroups(orgId, next)
      .then((saved) => setCodeGroups(saved))
      .catch((e) => {
        setCodeGroups(prev);
        toast(e instanceof Error ? e.message : "Couldn't change the join code's groups.", "error");
      });
  };
  const chooseCodeLevel = (next: "edit" | "view" | null) => {
    const prev = { level: codeLevel, groups: codeGroups };
    setCodeLevel(next);
    if (next) setCodeGroups((g) => (g === null ? g : []));
    authManager.api
      .setJoinCodeLevel(orgId, next)
      .then((saved) => setCodeLevel(saved))
      .catch((e) => {
        setCodeLevel(prev.level);
        setCodeGroups(prev.groups);
        toast(e instanceof Error ? e.message : "Couldn't change the join code's access.", "error");
      });
  };
  const legacyNewMembers = legacyNewMembersLine(newMembersAccess);
  // One menu, like the email tab's Access: a level of their own, or groups
  // to join (never both; the server clears the other).
  type CodeChoice = "edit" | "view" | "shared" | `group:${string}` | "groups";
  const codeLevelsKnown = codeLevel !== undefined;
  const codeGroupsShown = codeGroups !== null && groups.length > 0;
  const codeOptions: ReadonlyArray<{ value: CodeChoice; label: string; hint?: string; section?: string; checked?: boolean }> = [
    ...(codeLevelsKnown
      ? [
          { value: "edit" as const, label: "Can edit everything" },
          { value: "view" as const, label: "Can view everything" },
          legacyNewMembers
            ? { value: "shared" as const, label: "Vault default", hint: legacyNewMembers }
            : { value: "shared" as const, label: "No access", hint: "Nothing until you share something with them or add them to a group" },
        ]
      : []),
    ...(codeGroupsShown
      ? groups.map((g, i) => ({
          value: `${GROUP_OPTION}${g.id}` as const,
          label: g.name,
          hint: g.autoJoin ? "Takes new members automatically" : i === 0 ? "Joins the group and gets what it can open" : undefined,
          section: i === 0 && codeLevelsKnown ? "Or add to access groups" : undefined,
          // A code level takes joiners out of the groups that take everyone.
          checked: (g.autoJoin && !codeLevel) || codeGroupIds.includes(g.id),
        }))
      : []),
  ];
  const codeValue: CodeChoice = codeGroupIds.length ? "groups" : codeLevel ?? "shared";
  const chooseCode = (v: CodeChoice) => {
    if (v === "groups") return;
    if (isGroupOption(v)) {
      const id = groupOptionId(v);
      if (groups.find((g) => g.id === id)?.autoJoin) return;
      toggleCodeGroup(id);
      return;
    }
    if (v === "shared") {
      if (codeGroupIds.length) replaceCodeGroups([]);
      if (codeLevel) chooseCodeLevel(null);
      return;
    }
    chooseCodeLevel(v as "edit" | "view");
  };
  // Groups that take every new member are joined anyway; the code adds its own.
  const autoJoinNames = groups.filter((g) => g.autoJoin).map((g) => g.name);
  const joinedByCode = [...new Set([...autoJoinNames, ...codeGroupIds.map((id) => groups.find((g) => g.id === id)?.name ?? "Group")])];
  const codeGroupsLabel = joinedByCode.length
    ? joinedByCode.length === 1 ? joinedByCode[0]! : `${joinedByCode[0]} + ${joinedByCode.length - 1}`
    : "No group";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !upgradeOpen && !renewing) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, upgradeOpen, renewing]);

  const commitDraft = () => {
    if (!draft.trim()) return;
    setChips((c) => addChips(c, draft));
    setDraft("");
  };

  const all = draft.trim() ? addChips(chips, draft) : chips;
  const invalid = all.filter((e) => !isValidEmail(e));

  const send = async () => {
    setError(null);
    setLimit(null);
    setPeopleErr(null);
    if (all.length === 0 || invalid.length > 0) return;
    setChips(all);
    setDraft("");
    try {
      const sentAccess: TeamAccessMode | null = groupIds.length || access === "default" ? null : access;
      const out = await inviteWithVaultKeys(orgId, {
        emails: all,
        role,
        access: sentAccess,
        ...(groupIds.length ? { groupIds } : {}),
        ...(role === "member" && !groupIds.length && sentAccess === null ? { onlyShared: true } : {}),
      });
      setResults(out);
      setChips(out.filter((r) => r.error).map((r) => r.email));
      onInvited(out, { role, access: sentAccess, ...(groupIds.length ? { groupIds } : {}) });
      // Getting started ticks "Invite a teammate" once one invite went out.
      if (out.some((r) => !r.error)) window.dispatchEvent(new Event(INVITED));
      void useStore.getState().refreshVault();
    } catch (e) {
      const kind = classifyLimitError(e);
      if (peopleLimitKind(e)) setPeopleErr(e);
      else if (kind) setLimit({ kind, limit: limitFromError(e) });
      else setError(e instanceof Error ? e.message : String(e));
    }
  };

  // Nothing to open yet: they'd land on an empty sidebar (unless a group
  // takes every new member).
  const emailWarning = role === "member" && !groupIds.length && access === "default" && autoJoinNames.length === 0 && !legacyNewMembers && defaultKnown
    ? SEES_NOTHING
    : null;

  const prewarning = seatAccount ? invitePrewarning(seatAccount, ownerName, canManageBilling) : null;

  // A people limit is ONE notice, whether the whole call was refused or some
  // addresses were: the per-address rows below drop the raw code for it.
  const peopleNotice =
    peopleErr ?? results?.map((r) => (r.error ? inviteLimitError(r.error) : null)).find((x) => x != null) ?? null;

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable */ }
  };
  const copyCode = async () => {
    if (!code) return;
    await copy(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return createPortal(
    <div className="modal-backdrop" onClick={(e) => { e.stopPropagation(); onClose(); }}>
      <div className="modal invite-people" role="dialog" aria-modal="true" aria-label="Invite people" onClick={(e) => e.stopPropagation()}>
        <div className="invite-head">
          <h2 className="confirm-title">Invite people</h2>
          <button type="button" className="invite-close" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <div className="invite-tabs" role="tablist" aria-label="How to invite">
          <button type="button" role="tab" aria-selected={tab === "email"} className={tab === "email" ? "on" : ""} onClick={() => setTab("email")}>By email</button>
          <button type="button" role="tab" aria-selected={tab === "code"} className={tab === "code" ? "on" : ""} onClick={() => setTab("code")}>Join code</button>
        </div>
        {tab === "code" ? (
          <>
            <div className="invite-code-card">
              <p className="invite-code-lead">Anyone with this code can join {vaultName}</p>
              {code ? (
                <>
                  {/* Tiles show the vault's 8-character code; a device that holds the
                      vault key appends `-<key>` (26 chars), which only travels by Copy. */}
                  <div className="invite-code-tiles" aria-label={`Join code ${code}`}>
                    {shortCode.split("").map((ch, i) => (
                      <span key={i} className={i === Math.floor(shortCode.length / 2) ? "gap" : undefined}>{ch}</span>
                    ))}
                  </div>
                  {shortCode !== code && (
                    <p className="invite-code-note">Copy it to share: the copied code includes a key, so they get in right away.</p>
                  )}
                </>
              ) : (
                <p className="invite-code-lead">Loading the code…</p>
              )}
              <div className="invite-code-actions">
                <button type="button" className={`primary invite-copy${copied ? " is-copied" : ""}`} disabled={!code} onClick={() => void copyCode()}>
                  {copied ? "Copied" : "Copy code"}
                </button>
                {canRenewCode && code && (
                  <button type="button" className="ghost-pill invite-renew" onClick={() => setRenewing(true)}>
                    Make a new code
                  </button>
                )}
              </div>
            </div>
            {(codeLevelsKnown || codeGroupsShown) && (
              <div className="invite-people-fields is-single">
                <label className="invite-field">
                  <span className="invite-field-label">People who join get</span>
                  <MenuSelect<CodeChoice>
                    value={codeValue}
                    options={codeOptions}
                    onSelect={chooseCode}
                    ariaLabel="People who join get"
                    triggerClassName="invite-field-trigger"
                    menuClassName="access-menu"
                    anchorClosest=".invite-field"
                    disabled={!canManageCode}
                    triggerContent={codeGroupIds.length || !codeLevelsKnown ? <span className="role-trigger-label">{codeGroupsLabel}</span> : undefined}
                  />
                </label>
              </div>
            )}
            {(() => {
              if (!(codeLevelsKnown || codeGroupsShown)) return null;
              // With a level of their own they leave the groups that take
              // everyone (as with an invite's level), so only on No access.
              const onLevel = codeLevelsKnown && !codeGroupIds.length && !codeLevel;
              const line = onLevel && autoJoinNames.length
                ? `They also join ${autoJoinNames.join(", ")}, which ${autoJoinNames.length === 1 ? "takes" : "take"} every new member.`
                : !codeGroupIds.length && !codeLevel && !autoJoinNames.length && !legacyNewMembers && canManageCode
                  ? SEES_NOTHING
                  : null;
              return line ? (
                <p className="invite-access-note" role="note">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M8 7.2v3.6M8 5.1v.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                  <span>{line}</span>
                </p>
              ) : null;
            })()}
          </>
        ) : (<>
        <div className="invite-chips" onClick={(e) => (e.currentTarget.querySelector("input") as HTMLInputElement | null)?.focus()}>
          {chips.map((c) => (
            <span key={c} className={`invite-chip${isValidEmail(c) ? "" : " is-invalid"}`}>
              {c}
              <button type="button" aria-label={`Remove ${c}`} onClick={() => setChips((cs) => cs.filter((x) => x !== c))}>×</button>
            </span>
          ))}
          <input
            type="text"
            autoFocus
            value={draft}
            placeholder={chips.length ? "" : "Emails, separated by commas"}
            aria-label="Email addresses"
            onChange={(e) => {
              const v = e.target.value;
              if (/[\s,;]$/.test(v)) { setChips((c) => addChips(c, v)); setDraft(""); }
              else setDraft(v);
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text");
              if (!/[\s,;]/.test(text)) return;
              e.preventDefault();
              setChips((c) => addChips(c, draft + text));
              setDraft("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); commitDraft(); }
              else if (e.key === "Backspace" && !draft && chips.length) setChips((c) => c.slice(0, -1));
            }}
            onBlur={commitDraft}
          />
        </div>
        {invalid.length > 0 && (
          <div className="auth-error">{invalid.length === 1 ? `“${invalid[0]}” isn't an email address.` : `${invalid.length} entries aren't email addresses.`}</div>
        )}
        <div className="invite-people-fields">
          <label className="invite-field">
            <span className="invite-field-label">Role</span>
            <MenuSelect
              value={role}
              options={[{ value: "member", label: "Member" }, { value: "admin", label: "Admin", hint: "Can manage people and access" }]}
              onSelect={chooseRole}
              ariaLabel="Role"
              triggerClassName="invite-field-trigger"
              menuClassName="access-menu"
              anchorClosest=".invite-field"
            />
          </label>
          <label className="invite-field">
            <span className="invite-field-label">Access</span>
            <MenuSelect<AccessChoice>
              value={accessValue}
              options={accessOptions}
              onSelect={chooseAccess}
              ariaLabel="Access"
              triggerClassName="invite-field-trigger"
              menuClassName="access-menu"
              anchorClosest=".invite-field"
              disabled={role === "admin"}
              triggerContent={groupsLabel ? <span className="role-trigger-label">{groupsLabel}</span> : undefined}
            />
          </label>
        </div>
        {emailWarning && !results && (
          <p className="invite-access-note" role="note">
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path d="M8 7.2v3.6M8 5.1v.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            <span>{emailWarning}</span>
          </p>
        )}
        {error && <div className="auth-error">{error}</div>}
        {prewarning && !results && peopleNotice == null && (
          <div className="invite-seats" role="status">
            <div className="invite-seats-copy">
              <strong>{prewarning.title}</strong>
              <span>{prewarning.text}</span>
            </div>
            {prewarning.action === "add-seats" && (
              <button type="button" className="invite-seats-btn" onClick={() => useStore.getState().requestAccountSettings("plan")}>
                Add seats
              </button>
            )}
            {prewarning.action === "upgrade" && (
              <button
                type="button"
                className="invite-seats-btn"
                onClick={() => useStore.getState().requestUpgradeDialog({ reason: peopleLimitReason(seatAccount ? freeLimitOf(seatAccount) : null, seatAccount?.plan === "plus" ? "plus" : "free") })}
              >
                Upgrade
              </button>
            )}
          </div>
        )}
        {peopleNotice != null && <PeopleLimitNotice error={peopleNotice} canManageBilling={canManageBilling} ownerName={ownerName} freeLimit={seatAccount ? freeLimitOf(seatAccount) : null} plan={seatAccount?.plan === "plus" ? "plus" : null} />}
        {limit && <LimitNudge kind={limit.kind} limit={limit.limit} onUpgrade={() => setUpgradeOpen(true)} />}
        {results?.map((r) => {
          const link = r.invitationId ? buildInviteLink(serverUrl, r.invitationId) : null;
          return (
            <div key={r.email} className={`invite-notice${r.error ? " is-warning" : ""}`}>
              {r.emailed ? (
                <span>Invitation emailed to {r.email}.</span>
              ) : !r.invitationId ? (
                <span>Couldn't invite {r.email}{r.error && !inviteLimitError(r.error) ? ` (${r.error})` : ""}.</span>
              ) : (
                <>
                  <span>
                    {r.error
                      ? `Invitation created, but the email to ${r.email} couldn't be sent (${r.error}). Share this link instead:`
                      : `Invitation created. This server doesn't send email, so share this link with ${r.email}:`}
                  </span>
                  {link && (
                    <div className="invite-notice-link">
                      <code>{link}</code>
                      <button className="link-btn" onClick={() => void copy(link)}>Copy</button>
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
        <div className="invite-foot">
          <span className="invite-foot-hint">They get an email with a link.</span>
          <div className="confirm-actions invite-people-actions">
            <button type="button" className="ghost-pill" onClick={onClose}>{results ? "Done" : "Cancel"}</button>
            <AsyncButton
              className="primary"
              spinnerTone="on-accent"
              disabled={all.length === 0 || invalid.length > 0}
              onClick={send}
            >
              {all.length >= 2 ? `Send ${all.length} invites` : "Send invite"}
            </AsyncButton>
          </div>
        </div>
        </>)}
        {upgradeOpen && <UpgradeDialog onClose={() => setUpgradeOpen(false)} />}
        {renewing && (
          <ConfirmDialog
            title="Make a new join code?"
            subtitle={vaultName}
            confirmLabel="Make a new code"
            onConfirm={renewCode}
            onCancel={() => setRenewing(false)}
          >
            <p>The code you have now will stop working right away. People who already joined keep their access.</p>
            <p>Anyone you gave the old code to will need the new one. This can't be undone.</p>
          </ConfirmDialog>
        )}
      </div>
    </div>,
    document.body,
  );
}
