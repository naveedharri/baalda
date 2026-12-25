import { useEffect, useState } from "react";
import type { McpToolInfo, McpTokenRow } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { syncManager } from "../lib/sync/docSession";
import { agentErrorMessage } from "../lib/agents";
import { toast } from "../lib/toast";
import { useStore } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyField, McpToolGroups, NewMcpTokenDialog, TokenCopy, clientLabel, endLabel, isConnected, relTime, withoutManagerTools } from "./McpTab";
import "./McpTab.css";

/**
 * An agent's tokens (#435), on its page: each one connects one AI tool to the
 * vault as the agent, with the agent's access. Owners and admins make and
 * revoke them, and can copy one again from its opened row.
 */
export function AgentTokens({ orgId, agentId, agentName }: { orgId: string; agentId: string; agentName: string }) {
  const serverUrl = useStore((s) => s.serverUrl);
  const mcpUrl = `${serverUrl.replace(/\/+$/, "")}/api/mcp`;
  const [tokens, setTokens] = useState<McpTokenRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<McpTokenRow | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // The tools every token has (the vault's catalog), less the owner/admin
  // ones: an agent is always a member, so those would only be refused.
  const [tools, setTools] = useState<McpToolInfo[]>([]);

  useEffect(() => {
    let live = true;
    // A failure (or an api without the call) just leaves the rows closed.
    Promise.resolve()
      .then(() => authManager.api.listMcpConnections())
      .then((r) => { if (live) setTools(withoutManagerTools(r.tools)); })
      .catch(() => {});
    return () => { live = false; };
  }, [orgId]);

  useEffect(() => {
    let live = true;
    const load = () =>
      authManager.api
        .listAgentKeys(orgId, agentId)
        .then((t) => { if (live) { setTokens(t); setFailed(false); } })
        .catch(() => { if (live) setFailed(true); });
    void load();
    const poll = window.setInterval(() => void load(), 20_000);
    return () => { live = false; window.clearInterval(poll); };
  }, [orgId, agentId]);

  const revoke = async (t: McpTokenRow) => {
    try {
      await authManager.api.revokeAgentKey(orgId, agentId, t.id);
      setTokens((prev) => (prev ?? []).filter((x) => x.id !== t.id));
      setRevoking(null);
    } catch (e) {
      toast(`Couldn't revoke the token: ${agentErrorMessage(e, false)}`, "error");
    }
  };

  return (
    <>
      <div className="profile-rows mcp-rows">
        <div className="profile-row">
          <div className="profile-row-label">
            <span className="profile-row-title">Server address</span>
            <span className="profile-row-hint">Paste it into the AI app.</span>
          </div>
          <div className="profile-row-control"><CopyField value={mcpUrl} label="server address" /></div>
        </div>
      </div>

      <section className="mcp-tokens" aria-label="Tokens">
        <div className="mcp-tokens-head">
          <h3 className="mcp-section-title">Tokens</h3>
          <button type="button" className="primary members-invite-btn" onClick={() => setCreating(true)}>
            New token
          </button>
        </div>
        {tokens === null ? (
          <div className="mcp-empty">{failed ? "Couldn't load the tokens." : "Loading…"}</div>
        ) : tokens.length === 0 ? (
          <div className="mcp-empty">No tokens yet.</div>
        ) : (
          <ul className={`mcp-conn-list${tools.length || tokens.some((x) => x.copyable !== undefined) ? "" : " is-static"}`}>
            {tokens.map((t) => {
              const on = isConnected(t.lastUsedAt);
              const canOpen = tools.length > 0 || t.copyable !== undefined;
              const isOpen = canOpen && open === t.id;
              const toggle = () => setOpen((o) => (o === t.id ? null : t.id));
              return (
                <li key={t.id} className={`mcp-conn${isOpen ? " open" : ""}`}>
                  <div
                    className="mcp-conn-head"
                    {...(canOpen
                      ? {
                          role: "button",
                          tabIndex: 0,
                          "aria-expanded": isOpen,
                          title: isOpen ? "Hide details" : "Show details",
                          onClick: toggle,
                          onKeyDown: (ev: React.KeyboardEvent<HTMLDivElement>) => {
                            if (ev.target !== ev.currentTarget) return;
                            if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
                          },
                        }
                      : {})}
                  >
                    <span className={`mcp-dot ${on ? "on" : "off"}`} aria-hidden="true" />
                    <div className="mcp-conn-main">
                      <div className="mcp-conn-title">
                        <span className="mcp-conn-name">{t.name}</span>
                        <span className={`mcp-status ${on ? "on" : "off"}`}>{on ? "Connected" : "Not connected"}</span>
                      </div>
                      <div className="mcp-conn-sub">
                        {[
                          t.lastClient ? clientLabel(t.lastClient) : null,
                          t.tokenPrefix,
                          `${t.useCount} ${t.useCount === 1 ? "call" : "calls"}`,
                          t.lastUsedAt ? `last active ${relTime(t.lastUsedAt)}` : `created ${relTime(t.createdAt)}, never used`,
                          endLabel(t.expiresAt),
                        ].filter(Boolean).join(" · ")}
                      </div>
                    </div>
                    <div className="mcp-conn-actions">
                      <button
                        type="button"
                        className="mcp-ghost-btn mcp-revoke"
                        onClick={(ev) => { ev.stopPropagation(); setRevoking(t); }}
                      >
                        Revoke
                      </button>
                      {canOpen && (
                        <svg className="mcp-conn-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="m6 9 6 6 6-6" />
                        </svg>
                      )}
                    </div>
                  </div>
                  {isOpen && (
                    <>
                      <TokenCopy row={t} fetchToken={() => authManager.api.getAgentKeySecret(orgId, agentId, t.id)} />
                      {tools.length > 0 && (
                        <McpToolGroups tools={tools} note={`It only reaches the notes ${agentName} can open (see Access).`} />
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {creating && (
        <NewMcpTokenDialog
          mcpUrl={mcpUrl}
          mint={(name, ...days) => authManager.api.createAgentKey(orgId, agentId, name, syncManager.registry.vaultId, ...days)}
          text={{
            title: `New token for ${agentName}`,
            done: `${agentName}'s new token`,
            intro: "Name it after where it will be used, so you can tell the tokens apart later.",
            placeholder: "e.g. Claude Code",
            create: "Create token",
            fallbackName: "Agent token",
          }}
          onCreated={(row) => setTokens((prev) => [row, ...(prev ?? [])])}
          onClose={() => setCreating(false)}
        />
      )}
      {revoking && (
        <ConfirmDialog
          title={`Revoke “${revoking.name}”?`}
          confirmLabel="Revoke token"
          onConfirm={() => revoke(revoking)}
          onCancel={() => setRevoking(null)}
        >
          Any AI tool using this token stops reaching the vault right away. You can make a new one any time.
        </ConfirmDialog>
      )}
    </>
  );
}
