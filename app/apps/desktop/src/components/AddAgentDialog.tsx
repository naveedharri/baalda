import { createPortal } from "react-dom";
import { useEffect, useState } from "react";
import type { AccessGroup, AgentAccount } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { GROUP_OPTION, groupOptionId, isGroupOption } from "../lib/groups";
import { AGENT_ACCESS_OPTIONS, AGENT_NAME_MAX, agentErrorMessage, agentNameProblem, type AgentStartAccess } from "../lib/agents";
import { MenuSelect } from "./MenuSelect";
import { BusyButton } from "./skills/parts";

type Choice = AgentStartAccess | `group:${string}` | "groups";

/**
 * Add an agent (#435): a name and what it can open, the same choices as an
 * invite (its own level, or groups). Owners and admins only. Its tokens are
 * made next, on its page.
 */
export function AddAgentDialog({
  orgId,
  groups = [],
  canManageBilling,
  onClose,
  onAdded,
}: {
  orgId: string;
  groups?: readonly AccessGroup[];
  canManageBilling: boolean;
  onClose: () => void;
  onAdded: (agent: AgentAccount) => void;
}) {
  const [name, setName] = useState("");
  const [access, setAccess] = useState<AgentStartAccess>("none");
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const picked = groupIds.filter((id) => groups.some((g) => g.id === id));
  const value: Choice = picked.length ? "groups" : access;
  const options: ReadonlyArray<{ value: Choice; label: string; hint?: string; section?: string; checked?: boolean }> = [
    ...AGENT_ACCESS_OPTIONS,
    ...groups.map((g, i) => ({
      value: `${GROUP_OPTION}${g.id}` as const,
      label: g.name,
      hint: i === 0 ? "Joins the group and gets what it can open" : undefined,
      section: i === 0 ? "Or add to access groups" : undefined,
      checked: picked.includes(g.id),
    })),
  ];
  const choose = (v: Choice) => {
    if (v === "groups") return;
    if (isGroupOption(v)) {
      const id = groupOptionId(v);
      setGroupIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
      return;
    }
    setAccess(v as AgentStartAccess);
    setGroupIds([]);
  };
  const groupsLabel = picked.length
    ? (() => {
        const first = groups.find((g) => g.id === picked[0])?.name ?? "Group";
        return picked.length === 1 ? first : `${first} + ${picked.length - 1}`;
      })()
    : null;

  const add = async () => {
    const problem = agentNameProblem(name);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    try {
      const agent = await authManager.api.createAgent(orgId, {
        name: name.trim(),
        ...(picked.length ? { groupIds: picked } : { access }),
      });
      onAdded(agent);
    } catch (e) {
      setError(agentErrorMessage(e, canManageBilling));
    }
  };

  return createPortal(
    <div className="modal-backdrop" onClick={(e) => { e.stopPropagation(); onClose(); }}>
      <div className="modal invite-people" role="dialog" aria-modal="true" aria-label="Add an agent" onClick={(e) => e.stopPropagation()}>
        <div className="invite-head">
          <h2 className="confirm-title">Add an agent</h2>
          <button type="button" className="invite-close" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <p className="skills-form-intro">
          An agent lets an AI tool work in this vault on its own, even when nobody is at their computer. It has no email or
          password. You choose what it can open, and you can remove it any time.
        </p>
        <div className="invite-people-fields">
          <label className="invite-field">
            <span className="invite-field-label">Name</span>
            <input
              autoFocus
              className="agent-name-input"
              value={name}
              maxLength={AGENT_NAME_MAX}
              placeholder="e.g. Research agent"
              aria-label="Agent name"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void add(); }}
            />
          </label>
          <label className="invite-field">
            <span className="invite-field-label">Access</span>
            <MenuSelect<Choice>
              value={value}
              options={options}
              onSelect={choose}
              ariaLabel="Access"
              triggerClassName="invite-field-trigger"
              menuClassName="access-menu"
              anchorClosest=".invite-field"
              triggerContent={groupsLabel ? <span className="role-trigger-label">{groupsLabel}</span> : undefined}
            />
          </label>
        </div>
        {!picked.length && access === "none" && (
          <p className="invite-access-note" role="note">
            <span>It will see an empty vault until you share notes with it or add it to a group.</span>
          </p>
        )}
        {error && <div className="auth-error">{error}</div>}
        <div className="confirm-actions">
          <button type="button" className="ghost-pill" onClick={onClose}>Cancel</button>
          <BusyButton className="primary" busyLabel="Adding…" onClick={add}>Add agent</BusyButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}
