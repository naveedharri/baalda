import { useEffect, useRef, useState } from "react";
import type { AccessGroup, AgentAccount, MemberOverview } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { syncManager } from "../lib/sync/docSession";
import { groupAccessSummary } from "../lib/groups";
import { AGENT_LIMIT_REASON, AGENT_NAME_MAX, agentErrorMessage, agentNameProblem, isAgentLimitError, pickAgentName } from "../lib/agents";
import { toast } from "../lib/toast";
import { useStore } from "../store";
import { AsyncButton } from "./AsyncButton";
import { CheckIcon } from "./CheckIcon";
import { Modal } from "./GroupsPanel";
import { NewMcpTokenDialog } from "./McpTab";
import { MemberAccessBoard } from "./MemberAccessBoard";
import { useWizardMorph } from "./wizardMorph";
import "./AgentAccounts.css";

/**
 * Add an agent (#435) in two steps, like a new access group, in the same large
 * dialog: 1. its name and (optionally) access groups; 2. what it can open, on
 * its own access board. Next makes it UNFINISHED on the server (a draft:
 * nobody else sees it, it can't get tokens), since the board writes access for
 * a real member; Add agent finishes it. Cancel, Escape or the close button
 * removes it without a trace. Left empty, the name is a suggested one
 * ("Agent Brown"). Add agent also makes its first token ("<name> token") and
 * shows it to copy; more are made on its page.
 */
export function AddAgentDialog({
  orgId,
  groups = [],
  takenNames = [],
  canManageBilling,
  onClose,
  onAdded,
}: {
  orgId: string;
  groups?: readonly AccessGroup[];
  /** Names already in the vault, so the suggested name is a new one. */
  takenNames?: readonly string[];
  canManageBilling: boolean;
  onClose: () => void;
  onAdded: (agent: AgentAccount) => void;
}) {
  const [step, setStep] = useState<"name" | "access">("name");
  const [name, setName] = useState("");
  const [suggested] = useState(() => pickAgentName(takenNames));
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The refusal was the Free plan's one agent, and this person can upgrade.
  const [offerUpgrade, setOfferUpgrade] = useState(false);
  // The agent being set up (no tokens until it is finished and has a page).
  const [draft, setDraft] = useState<AgentAccount | null>(null);
  // The groups the draft is in now (step 1 can change them on the way back).
  const joined = useRef<ReadonlySet<string>>(new Set());
  const [boardKey, setBoardKey] = useState(0);
  // Added, with its first token on screen to copy.
  const [ready, setReady] = useState<{ agent: AgentAccount; name: string; token: string; copyable?: boolean } | null>(null);
  const serverUrl = useStore((s) => s.serverUrl);
  // Closed some other way (Settings shut) before Add agent: remove it too.
  const pending = useRef<string | null>(null);
  useEffect(() => () => {
    if (pending.current) void authManager.api.removeAgent(orgId, pending.current).catch(() => {});
  }, [orgId]);

  // Between the steps the dialog grows (or shrinks) smoothly from its old size
  // while the new step fades in.
  const { headRef, beforeStep } = useWizardMorph(step);
  const goTo = (s: "name" | "access") => { beforeStep(); setStep(s); };

  const trimmed = name.trim() || suggested;
  const problem = agentNameProblem(name);
  const vaultId = syncManager.registry.vaultId;

  // Enter and a click can both fire Next: one creation only.
  const inFlight = useRef(false);
  const next = async () => {
    setTouched(true);
    if (problem || inFlight.current) return;
    inFlight.current = true;
    setError(null);
    try {
      let agent = draft;
      if (!agent) {
        agent = await authManager.api.createAgent(orgId, {
          name: trimmed,
          draft: true,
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
      goTo("access");
    } catch (e) {
      setError(agentErrorMessage(e, canManageBilling));
      setOfferUpgrade(canManageBilling && isAgentLimitError(e));
    } finally {
      inFlight.current = false;
    }
  };

  // Leaving before Add agent: the agent was never added for anyone.
  const cancel = () => {
    if (pending.current) void authManager.api.removeAgent(orgId, pending.current).catch(() => {});
    pending.current = null;
    onClose();
  };

  const finishing = useRef(false);
  const finish = async () => {
    if (!draft || finishing.current) return;
    finishing.current = true;
    setError(null);
    let done: AgentAccount;
    try {
      done = await authManager.api.finishAgent(orgId, draft.userId);
      pending.current = null;
    } catch (e) {
      finishing.current = false;
      setError(agentErrorMessage(e, canManageBilling));
      setOfferUpgrade(canManageBilling && isAgentLimitError(e));
      return;
    }
    // Added for good from here: its first token, to copy straight away.
    try {
      const name = `${done.name} token`;
      const minted = await authManager.api.createAgentKey(orgId, done.userId, name, syncManager.registry.vaultId);
      setReady({ agent: done, name: minted.name, token: minted.token, copyable: minted.copyable });
    } catch (e) {
      toast(`Added ${done.name}, but its token couldn't be made: ${agentErrorMessage(e, false)}. Make one on its Tokens tab.`, "error");
      onAdded(done);
    }
  };

  if (ready) {
    return (
      <NewMcpTokenDialog
        mcpUrl={`${serverUrl.replace(/\/+$/, "")}/api/mcp`}
        preMinted={{ name: ready.name, token: ready.token, copyable: ready.copyable }}
        text={{
          title: `New token for ${ready.agent.name}`,
          done: `${ready.agent.name} is ready`,
          intro: "",
          placeholder: "",
          create: "Create token",
          fallbackName: "Agent token",
        }}
        onCreated={() => {}}
        onClose={() => onAdded(ready.agent)}
      />
    );
  }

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
    <Modal label="Add an agent" onClose={close} className={`is-wizard agent-wizard${step === "name" ? " is-compact" : ""}`} closeOnBackdrop={step === "name" && !draft}>
      <div className="invite-head" ref={headRef}>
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
      <div className={`group-wizard-body${step === "access" ? " is-board" : ""}`}>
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
                placeholder={suggested}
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
              columns. Then add it: you get its token to paste into the AI tool.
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
              hideSetEverything
              inGroups={joined.current.size > 0}
            />
          </>
        ) : (
          <p className="muted">Open this vault to choose what {draft?.name ?? "the agent"} can open.</p>
        )}
      </div>
      {error && offerUpgrade ? (
        <div className="limit-nudge">
          <span>{error}</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              cancel();
              useStore.getState().requestUpgradeDialog({ reason: AGENT_LIMIT_REASON });
            }}
          >
            Upgrade to Team
          </button>
        </div>
      ) : (
        error && <div className="auth-error">{error}</div>
      )}
      <div className="invite-foot">
        {step === "access" ? (
          <div className="confirm-actions">
            <button type="button" className="ghost-pill" onClick={() => { setError(null); goTo("name"); }}>← Back</button>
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
