import { useEffect, useState } from "react";
import type { McpTokenRow } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { syncManager } from "../lib/sync/docSession";
import { agentErrorMessage } from "../lib/agents";
import { toast } from "../lib/toast";
import { useStore } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyField, NewMcpTokenDialog, clientLabel, isConnected, relTime } from "./McpTab";
import "./McpTab.css";

/**
 * An agent's tokens (#435), on its page: each one connects one AI tool to the
 * vault as the agent, with the agent's access. Owners and admins make and
 * revoke them; the token itself is shown once.
 */
export function AgentTokens({ orgId, agentId, agentName }: { orgId: string; agentId: string; agentName: string }) {
  const serverUrl = useStore((s) => s.serverUrl);
  const mcpUrl = `${serverUrl.replace(/\/+$/, "")}/api/mcp`;
  const [tokens, setTokens] = useState<McpTokenRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<McpTokenRow | null>(null);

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
    <div className="profile-rows mcp-rows">
      <div className="profile-row">
        <div className="profile-row-label">
          <span className="profile-row-title">Server address</span>
          <span className="profile-row-hint">Paste it into the AI tool, with a token below.</span>
        </div>
        <div className="profile-row-control"><CopyField value={mcpUrl} label="server address" /></div>
      </div>
      <div className="profile-row profile-row-top">
        <div className="profile-row-label">
          <span className="profile-row-title">Tokens</span>
          <span className="profile-row-hint">
            Each token connects one AI tool as {agentName}. It can open only what {agentName} can. Revoke any time.
          </span>
          <button type="button" className="mcp-new-token" onClick={() => setCreating(true)}>New token</button>
        </div>
        <div className="profile-row-control">
          {tokens === null ? (
            <div className="mcp-empty">{failed ? "Couldn't load the tokens." : "Loading…"}</div>
          ) : tokens.length === 0 ? (
            <div className="mcp-empty">No tokens yet. Create one to connect an AI tool.</div>
          ) : (
            <ul className="mcp-conn-list">
              {tokens.map((t) => {
                const on = isConnected(t.lastUsedAt);
                return (
                  <li key={t.id} className="mcp-conn">
                    <div className="mcp-conn-head">
                      <span className={`mcp-dot ${on ? "on" : "off"}`} aria-hidden="true" />
                      <div className="mcp-conn-main">
                        <div className="mcp-conn-title">
                          <span className="mcp-conn-name">{t.name}</span>
                          <span className={`mcp-status ${on ? "on" : "off"}`}>{on ? "Connected" : "Disconnected"}</span>
                        </div>
                        <div className="mcp-conn-sub">
                          {[
                            t.lastClient ? clientLabel(t.lastClient) : null,
                            t.tokenPrefix,
                            `${t.useCount} ${t.useCount === 1 ? "call" : "calls"}`,
                            t.lastUsedAt ? `last active ${relTime(t.lastUsedAt)}` : `created ${relTime(t.createdAt)}, never used`,
                          ].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                      <div className="mcp-conn-actions">
                        <button type="button" className="link-btn danger" onClick={() => setRevoking(t)}>Revoke</button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {creating && (
        <NewMcpTokenDialog
          mcpUrl={mcpUrl}
          mint={(name) => authManager.api.createAgentKey(orgId, agentId, name, syncManager.registry.vaultId)}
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
    </div>
  );
}
