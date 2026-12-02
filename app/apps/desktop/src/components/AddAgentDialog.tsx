import { useEffect, useRef, useState } from "react";
import type { AccessGroup, AgentAccount, MemberOverview } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { syncManager } from "../lib/sync/docSession";
import { groupAccessSummary } from "../lib/groups";
import { AGENT_NAME_MAX, agentErrorMessage, agentNameProblem } from "../lib/agents";
import { toast } from "../lib/toast";
import { AsyncButton } from "./AsyncButton";
import { CheckIcon } from "./CheckIcon";
import { Modal } from "./GroupsPanel";
import { MemberAccessBoard } from "./MemberAccessBoard";
import "./AgentAccounts.css";

/**
 * Add an agent (#435) in two steps, like a new access group, in the same large
 * dialog: 1. its name and (optionally) access groups; 2. what it can open, on
 * its own access board. Next makes the agent with no access of its own and no
 * tokens, so nothing can use it yet; the board's moves change only its access.
 * Add agent finishes; Cancel, Escape or the close button at step 2 removes it
 * again. Its tokens are made next, on its page.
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
  const [step, setStep] = useState<"name" | "access">("name");
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The agent being set up (no tokens until it is finished and has a page).
  const [draft, setDraft] = useState<AgentAccount | null>(null);
  // The groups the draft is in now (step 1 can change them on the way back).
  const joined = useRef<ReadonlySet<string>>(new Set());
  const [boardKey, setBoardKey] = useState(0);
  // Closed some other way (Settings shut) before Add agent: remove it too.
  const pending = useRef<string | null>(null);
  useEffect(() => () => {
    if (pending.current) void authManager.api.removeAgent(orgId, pending.current).catch(() => {});
  }, [orgId]);

  const trimmed = name.trim();
  const problem = agentNameProblem(name);
  const vaultId = syncManager.registry.vaultId;

  const next = async () => {
    setTouched(true);
    if (problem) return;
    setError(null);
    try {
      let agent = draft;
      if (!agent) {
        agent = await authManager.api.createAgent(orgId, {
          name: trimmed,
          ...(picked.size ? { groupIds: [...picked] } : { access: "none" as const }),
        });
        pending.current = agent.userId;
        joined.current = new Set(picked);
        setDraft(agent);
      } else {
        if (agent.name !== trimmed) {
          await authManager.api.renameAgent(orgId, agent.userId, trimmed);
          agent = { ...agent, name: trimmed };
          setDraft(agent);
        }
        for (const g of picked) if (!joined.current.has(g)) await authManager.api.addGroupMembers(orgId, g, [agent.userId]);
        for (const g of joined.current) if (!picked.has(g)) await authManager.api.removeGroupMember(orgId, g, agent.userId);
        joined.current = new Set(picked);
        setBoardKey((k) => k + 1);
      }
      setStep("access");
    } catch (e) {
      setError(agentErrorMessage(e, canManageBilling));
    }
  };

  // Leaving before Add agent: the agent was never added for anyone.
  const cancel = () => {
    if (pending.current) void authManager.api.removeAgent(orgId, pending.current).catch(() => {});
    pending.current = null;
    onClose();
  };

  const finish = async () => {
    if (!draft) return;
    pending.current = null;
    toast(`Added ${draft.name}. Make it a token to connect an AI tool.`);
    onAdded(draft);
  };

  const member: MemberOverview | null = draft
    ? {
        userId: draft.userId, memberId: "", role: "member", name: draft.name, email: "", image: null,
        joinedAt: draft.createdAt, lastActiveAt: null, agent: true,
      } as MemberOverview
    : null;
  const STEPS = { name: "Name", access: "Access" } as const;
  const stepNo = step === "name" ? 1 : 2;
  const close = step === "name" && !draft ? onClose : cancel;

  return (
    <Modal label="Add an agent" onClose={close} className="is-wizard" closeOnBackdrop={step === "name" && !draft}>
      <div className="invite-head">
        <span className="group-wizard-title">
          <h2 className="confirm-title">Add an agent</h2>
          <ol className="wizard-steps" aria-label={`Step ${stepNo}`}>
            {(["name", "access"] as const).map((s, i) => {
              const n = i + 1;
              const state = n < stepNo ? "done" : n === stepNo ? "current" : "todo";
              return (
                <li key={s} className={`wizard-step is-${state}`} aria-current={state === "current" ? "step" : undefined}>
                  <span className="wizard-step-dot">{state === "done" ? <CheckIcon size={11} /> : n}</span>
                  <span className="wizard-step-label">{STEPS[s]}</span>
                </li>
              );
            })}
          </ol>
        </span>
        <button type="button" className="invite-close" aria-label="Close" onClick={close}>×</button>
      </div>
      <div className="group-wizard-body">
        {step === "name" ? (
          <>
            <p className="field-hint group-wizard-note">
              An agent lets an AI tool work in this vault on its own, even when nobody is at their computer. It has no
              email or password. Next you choose what it can open, and you can remove it any time.
            </p>
            <label className="group-dialog-field">
              <span className="invite-field-label">Name</span>
              <input
                type="text"
                autoFocus
                className="group-name-input"
                value={name}
                maxLength={AGENT_NAME_MAX}
                placeholder="e.g. Research agent"
                aria-label="Agent name"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void next(); } }}
              />
            </label>
            {touched && problem && <div className="auth-error">{problem}</div>}
            {groups.length > 0 && (
              <div className="group-picker agent-wizard-groups">
                <div className="group-picker-head">
                  <span className="invite-field-label">Access groups</span>
                  <span className="group-picker-count muted">Optional. It gets what each group can open.</span>
                </div>
                <ul className="group-picker-list is-grid">
                  {groups.map((g) => {
                    const on = picked.has(g.id);
                    const summary = groupAccessSummary(g.grants);
                    return (
                      <li key={g.id}>
                        <label className={`group-picker-row${on ? " is-picked" : ""}`}>
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(g.id)) n.delete(g.id); else n.add(g.id); return n; })}
                          />
                          <span className="members-table-names">
                            <span className="members-table-name">{g.name}</span>
                            {summary && <span className="muted">{summary}</span>}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </>
        ) : draft && member && vaultId ? (
          <>
            <p className="field-hint group-wizard-note">
              Choose what {draft.name} can open. <span className="access-board-intro-drag">Drag</span> things between the
              columns. It can't use anything until you make it a token, on the next page.
            </p>
            <MemberAccessBoard
              key={boardKey}
              orgId={orgId}
              vaultId={vaultId}
              member={member}
              isSelf={false}
              canSetAccess
              everyoneMode={null}
              personVaultMode={null}
              onItemWritten={() => {}}
              onChanged={async () => {}}
              hideIntro
              accessSource={null}
              hasPersonal={false}
              inGroups={joined.current.size > 0}
            />
          </>
        ) : (
          <p className="muted">Open this vault to choose what {draft?.name ?? "the agent"} can open.</p>
        )}
      </div>
      {error && <div className="auth-error">{error}</div>}
      <div className="invite-foot">
        {step === "access" ? (
          <div className="confirm-actions">
            <button type="button" className="ghost-pill" onClick={() => { setError(null); setStep("name"); }}>← Back</button>
          </div>
        ) : <span />}
        <div className="confirm-actions">
          {step === "name" ? (
            <AsyncButton className="primary" spinnerTone="on-accent" onClick={next}>Next</AsyncButton>
          ) : (
            <AsyncButton className="primary" spinnerTone="on-accent" disabled={!draft} onClick={finish}>Add agent</AsyncButton>
          )}
        </div>
      </div>
    </Modal>
  );
}
