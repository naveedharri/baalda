import { useEffect, useRef, useState } from "react";
import { AI_CONNECT } from "../lib/gettingStarted";
import { syncManager } from "../lib/sync/docSession";
import { createPortal } from "react-dom";
import type { McpToolInfo, McpTokenRow } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import * as ipc from "../lib/ipc";
import { isManagedServer, serverFeatures, TOKEN_END_DATE } from "../lib/serverFeatures";
import { APP_CHANNEL } from "../lib/deepLinkScheme";
import { AGENT_ACCOUNTS_FEATURE } from "../lib/agents";
import { toast } from "../lib/toast";
import { copySensitiveText, SENSITIVE_COPIED_MESSAGE } from "../lib/clipboard";
import { useStore } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";
import { AsyncButton } from "./AsyncButton";
import { BusyButton } from "./skills/parts";
import { ToolLogo } from "./skills/ToolLogos";
import "./skills/skills.css";
import "./McpTab.css";

/**
 * MCP: expose this vault to AI clients over the Model Context Protocol.
 * The MCP endpoint is part of the same server; a client authenticates with a
 * token minted here and then gets the SAME CRUD access to notes/folders that
 * the signed-in user has (owners/admins see everything; members see what's
 * shared with them). This is where you grab the URL + a token.
 *
 * Nothing on the page moves when you act: a new token is minted and shown in
 * a dialog, and every Copy flips to a tick in place.
 */
/** `onAddAgent`: given to owners and admins, who can add agent accounts; the
 *  tip under the tokens opens People and access → Add agent. */
export function McpTab({ onAddAgent, manager = true }: { onAddAgent?: () => void; manager?: boolean }) {
  const session = useStore((s) => s.session);
  const serverUrl = useStore((s) => s.serverUrl);
  // Agent accounts (#435): offered only on a server that has them.
  const canAddAgent = !!onAddAgent;
  const [agentsOn, setAgentsOn] = useState(false);
  useEffect(() => {
    if (!canAddAgent) return;
    let live = true;
    void serverFeatures(serverUrl, () => authManager.api.getHealth(serverUrl)).then((f) => {
      if (live) setAgentsOn(f.has(AGENT_ACCOUNTS_FEATURE));
    });
    return () => { live = false; };
  }, [serverUrl, canAddAgent]);

  const mcpUrl = `${serverUrl.replace(/\/+$/, "")}/api/mcp`;
  const hasVault = !!session?.activeOrganizationId;

  const [tokens, setTokens] = useState<McpTokenRow[]>([]);
  const [tools, setTools] = useState<McpToolInfo[]>([]);
  // A plain member never sees the owner/admin tools: they would be refused.
  const shownTools = manager ? tools : withoutManagerTools(tools);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<McpTokenRow | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Bumps every 20s so "connected" dots + relative times stay live while open.
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!hasVault) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const load = () =>
      authManager.api
        .listMcpConnections()
        .then(({ tokens, tools }) => {
          if (cancelled) return;
          setTokens(tokens);
          setTools(tools);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    void load();
    // Poll so a connection that goes active/idle while the panel is open shows it.
    const poll = window.setInterval(() => void load(), 20_000);
    const tickle = window.setInterval(() => setTick((n) => n + 1), 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(tickle);
    };
  }, [hasVault]);

  const revoke = async (id: string) => {
    try {
      await authManager.api.revokeMcpToken(id);
      setTokens((prev) => prev.filter((t) => t.id !== id));
      setRevoking(null);
    } catch (e) {
      toast(`Couldn't revoke the token: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  const header = (
    <div className="members-access-header">
      <h2 className="settings-section-title">MCP</h2>
      {hasVault && (
        <span className="members-access-header-actions">
          <button type="button" className="primary members-invite-btn" onClick={() => setCreating(true)}>
            New token
          </button>
        </span>
      )}
    </div>
  );

  if (!hasVault) {
    return (
      <>
        {header}
        <div className="muted perm-empty">
          MCP needs an active vault. Create or switch to one first.
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      <p className="mcp-lede">Connect an AI app to this vault. It can do everything you can.</p>

      <div className="profile-rows mcp-rows">
        {(isManagedServer(serverUrl) || APP_CHANNEL === "staging") && (
          <div className="profile-row mcp-claude-row">
            <div className="profile-row-label">
              <span className="profile-row-title mcp-row-title">
                <ToolLogo tool="claude" size={20} title="" />
                Claude
                <span className="mcp-official">Official connector</span>
              </span>
              <span className="profile-row-hint">Add Baalda from Claude&apos;s connector directory in one click.</span>
            </div>
            <div className="profile-row-control mcp-row-end">
              <ClaudeDirectoryButton />
            </div>
          </div>
        )}

        <div className="profile-row">
          <div className="profile-row-label">
            <span className="profile-row-title">Server address</span>
            <span className="profile-row-hint">Paste it into any MCP client.</span>
          </div>
          <div className="profile-row-control">
            <CopyField value={mcpUrl} label="server address" />
          </div>
        </div>

        {onAddAgent && agentsOn && (
          <div className="profile-row mcp-agent-row">
            <div className="profile-row-label">
              <span className="profile-row-title">Agent accounts</span>
              <span className="profile-row-hint">
                Let an AI reach only some notes.
              </span>
            </div>
            <div className="profile-row-control mcp-row-end">
              <button type="button" className="secondary" onClick={onAddAgent}>
                Add agent
              </button>
            </div>
          </div>
        )}
      </div>

      {/* No tokens yet: no section at all. "New token" at the top makes the first one. */}
      {!loading && tokens.length > 0 && (
      <section className="mcp-tokens" aria-label="Access tokens">
        <h3 className="mcp-section-title">Access tokens</h3>
        {(
          <ul className="mcp-conn-list">
            {tokens.map((t) => {
              const live = isConnected(t.lastUsedAt);
              const open = expanded === t.id;
              return (
                <li key={t.id} className={`mcp-conn${open ? " open" : ""}`}>
                  <div
                    className="mcp-conn-head"
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    title={open ? "Hide tools" : "Show tools"}
                    onClick={() => setExpanded((e) => (e === t.id ? null : t.id))}
                    onKeyDown={(ev) => {
                      if (ev.target !== ev.currentTarget) return;
                      if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        setExpanded((e) => (e === t.id ? null : t.id));
                      }
                    }}
                  >
                    <span
                      className={`mcp-dot ${live ? "on" : "off"}`}
                      title={live ? "Connected" : "Not connected"}
                      aria-hidden="true"
                    />
                    <div className="mcp-conn-main">
                      <div className="mcp-conn-title">
                        <span className="mcp-conn-name">{t.name}</span>
                        <span className={`mcp-status ${live ? "on" : "off"}`}>
                          {live ? "Connected" : "Not connected"}
                        </span>
                      </div>
                      <div className="mcp-conn-sub">
                        {[
                          t.lastClient ? clientLabel(t.lastClient) : null,
                          t.tokenPrefix,
                          `${t.useCount} ${t.useCount === 1 ? "call" : "calls"}`,
                          t.lastUsedAt
                            ? `last active ${relTime(t.lastUsedAt)}`
                            : `created ${relTime(t.createdAt)}, never used`,
                          endLabel(t.expiresAt),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <div className="mcp-conn-actions">
                      <button
                        type="button"
                        className="mcp-ghost-btn mcp-revoke"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setRevoking(t);
                        }}
                      >
                        Revoke
                      </button>
                      <svg className="mcp-conn-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </div>
                  </div>
                  {open && (
                    <>
                      <TokenCopy row={t} fetchToken={() => authManager.api.getMcpTokenSecret(t.id)} />
                      <McpToolGroups tools={shownTools} />
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
      )}

      {creating && (
        <NewMcpTokenDialog
          mcpUrl={mcpUrl}
          onCreated={(row) => setTokens((prev) => [row, ...prev])}
          onClose={() => setCreating(false)}
        />
      )}

      {revoking && (
        <ConfirmDialog
          title={`Revoke “${revoking.name}”?`}
          confirmLabel="Revoke token"
          onConfirm={() => revoke(revoking.id)}
          onCancel={() => setRevoking(null)}
        >
          Any AI client using this token loses access to the vault right away.
          You can create a new token at any time.
        </ConfirmDialog>
      )}
    </>
  );
}

/** The directory listing points at the managed server, so self-hosters never see it.
 *  The Staging app shows it too, so the row can be seen and tried there. */
const CLAUDE_DIRECTORY_URL = "https://claude.ai/directory/baalda";

function ClaudeDirectoryButton() {
  return (
    <>
      <button
        type="button"
        className="secondary mcp-directory-btn"
        onClick={() =>
          void ipc.openExternal(CLAUDE_DIRECTORY_URL).catch((e) =>
            toast(`Couldn't open the listing: ${e instanceof Error ? e.message : String(e)}`, "error"),
          )
        }
      >
        View listing
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M5.5 10.5l5-5M6.5 5.5h4v4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </>
  );
}

type Client = "claude" | "codex" | "other";
const CLIENTS: { id: Client; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "other", label: "Other app" },
];

/**
 * New token, in one dialog: name it, then copy it and a setup snippet. The
 * second step replaces the first in place, so nothing on the page behind it
 * moves; the token list updates underneath.
 */
/** One value of a pasted terminal command: quoted when it holds anything a
 *  terminal could read as more than text. */
export function shellArg(value: string): string {
  return /^[A-Za-z0-9._:/@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function NewMcpTokenDialog({
  mcpUrl,
  onCreated,
  onClose,
  mint,
  text,
  preMinted,
}: {
  mcpUrl: string;
  onCreated: (row: McpTokenRow) => void;
  onClose: () => void;
  /** Make the key; default: one of the caller's own tokens. An agent's key
   *  page (#435) passes its own. */
  mint?: (name: string, ...expiresInDays: number[]) => Promise<McpTokenRow & { token: string }>;
  /** Wording for an agent's key; default: the caller's own token. */
  text?: { title: string; done: string; intro: string; placeholder: string; create: string; fallbackName: string };
  /** A token already made (an agent's first one, made as it is added): open
   *  straight on the copy step. */
  preMinted?: { name: string; token: string; copyable?: boolean };
}) {
  const words = text ?? {
    title: "New access token",
    done: "Your new token",
    intro: "Name it after the app that will use it, so you can tell your tokens apart later.",
    placeholder: "e.g. Claude Desktop",
    create: "Create token",
    fallbackName: "MCP token",
  };
  const [name, setName] = useState("");
  const [ends, setEnds] = useState<EndChoice>("never");
  const [canEnd, setCanEnd] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; token: string; copyable?: boolean } | null>(preMinted ?? null);
  const [client, setClient] = useState<Client>("claude");
  const createRef = useRef<HTMLButtonElement | null>(null);

  // An older server takes no end date, and would make a token without one.
  useEffect(() => {
    let live = true;
    void serverFeatures(authManager.getServerUrl(), () => authManager.api.getHealth()).then((f) => {
      if (live) setCanEnd(f.has(TOKEN_END_DATE));
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  // Esc closes while naming. Once the token is on screen it would be lost for
  // good, so only Done or ✕ close it then; Esc still stays ours either way.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (!created) onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [created, onClose]);

  const create = async () => {
    setError(null);
    try {
      const days = canEnd && ends !== "never" ? [Number(ends)] : [];
      const minted = mint
        ? await mint(name.trim() || words.fallbackName, ...days)
        : await authManager.api.createMcpToken(name.trim() || words.fallbackName, syncManager.registry.vaultId, ...days);
      const { token, ...row } = minted;
      // It goes into commands people paste into a terminal.
      if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("the server sent a token this app can't use");
      setCreated({ name: minted.name, token, copyable: minted.copyable });
      onCreated(row);
      // Getting started ticks "Connect your AI": a token is what an AI app uses.
      window.dispatchEvent(new Event(AI_CONNECT));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      // Otherwise the button just returns to idle and the user clicks again,
      // minting duplicate tokens on a server that is actually failing (#85).
      toast(`Couldn't create the MCP token: ${message}`, "error");
    }
  };

  const token = created?.token ?? "";
  const mcpArg = shellArg(mcpUrl);
  const claudeSnippet = `claude mcp add --transport http context ${mcpArg} \\\n  --header "Authorization: Bearer ${token}"`;
  // Codex's own `mcp add` (like Claude's), which writes ~/.codex/config.toml.
  // It reads a bearer token only from an environment variable, so the second
  // line saves the token for new terminals (zsh, the macOS default shell).
  const codexSnippet = `codex mcp add context --url ${mcpArg} --bearer-token-env-var CONTEXT_MCP_TOKEN\necho 'export CONTEXT_MCP_TOKEN="${token}"' >> ~/.zshrc`;

  return createPortal(
    <div
      className="modal-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        if (!created) onClose();
      }}
    >
      <div
        className="modal skills-form-dialog mcp-token-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={created ? words.done : words.title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="skills-form-head">
          <h2 className="confirm-title">{created ? words.done : words.title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M5 5l14 14M19 5 5 19" />
            </svg>
          </button>
        </div>

        {!created ? (
          <>
            <p className="skills-form-intro">
              {words.intro}
            </p>
            <label className="mcp-new-label" htmlFor="mcp-new-name">Name</label>
            <input
              id="mcp-new-name"
              autoFocus
              value={name}
              placeholder={words.placeholder}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") createRef.current?.click();
              }}
            />
            {canEnd && (
              <>
                <span className="mcp-new-label" id="mcp-new-ends">Stops working</span>
                <EndPicker value={ends} onPick={setEnds} labelledBy="mcp-new-ends" />
                <p className="mcp-new-hint" aria-live="polite">{endSentence(ends)}</p>
              </>
            )}
            {error && <div className="auth-error">{error}</div>}
            <div className="confirm-actions skills-form-actions">
              <button type="button" className="ghost-pill" onClick={onClose}>
                Cancel
              </button>
              <BusyButton
                ref={createRef}
                className="primary"
                busyLabel="Creating…"
                onClick={create}
              >
                {words.create}
              </BusyButton>
            </div>
          </>
        ) : (
          <>
            <p className="skills-form-intro">
              {created.copyable ? "Copy your token. You can copy it again later from the token list." : "Copy your token now. It won't be shown again."}
            </p>
            <CopyField value={created.token} label="token" wrap />

            <div className="mcp-setup-head">
              <span className="mcp-setup-title">Set it up in</span>
              <div className="member-access-view mcp-client-tabs" role="tablist">
                {CLIENTS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    role="tab"
                    aria-selected={client === c.id}
                    className={`member-access-view-btn mcp-client-tab${client === c.id ? " is-active" : ""}`}
                    onClick={() => setClient(c.id)}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mcp-setup-body" role="tabpanel">
              {client === "claude" ? (
                <>
                  <CopyBlock value={claudeSnippet} label="Claude Code command" />
                  <div className="mcp-setup-hint">Run it in a terminal.</div>
                </>
              ) : client === "codex" ? (
                <>
                  <CopyBlock value={codexSnippet} label="Codex commands" />
                  <div className="mcp-setup-hint">Then open a new terminal.</div>
                </>
              ) : (
                <>
                  <div className="mcp-setup-label">Server address</div>
                  <CopyField value={mcpUrl} label="server address" />
                  <div className="mcp-setup-label">Header</div>
                  <CopyField value={`Authorization: Bearer ${created.token}`} label="header" wrap sensitive />
                </>
              )}
            </div>

            <div className="confirm-actions skills-form-actions">
              <button type="button" className="primary" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** Copies on click; the glyph flips to a tick for 1.5 s in the same 28px box. */
function CopyButton({ value, label, sensitive = false }: { value: string; label: string; sensitive?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const copy = async () => {
    try {
      if (sensitive) {
        // A secret: native write, then wiped after 60 s if still on the clipboard.
        if (!(await copySensitiveText(value))) return;
        toast(SENSITIVE_COPIED_MESSAGE);
      } else {
        await navigator.clipboard.writeText(value);
      }
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable */
    }
  };
  return (
    <button
      type="button"
      className={`icon-btn mcp-copy-btn${copied ? " is-copied" : ""}`}
      aria-label={copied ? "Copied" : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
      onClick={() => void copy()}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M10.5 3.5v-.4A1.6 1.6 0 0 0 8.9 1.5H4.1A1.6 1.6 0 0 0 2.5 3.1v4.8a1.6 1.6 0 0 0 1.6 1.6h.4" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      )}
    </button>
  );
}

/** A monospace value with its copy button inside the field; one line unless `wrap`.
 *  `sensitive`: a secret, cleared from the clipboard 60 s after copying. */
/**
 * Inside an opened token row: copy the token again. Hidden until copied; the
 * token is fetched only when the button is pressed. A token made before
 * tokens were kept says so instead.
 */
export function TokenCopy({ row, fetchToken }: { row: McpTokenRow; fetchToken: () => Promise<string> }) {
  const [copied, setCopied] = useState(false);
  if (row.copyable === undefined) return null;
  if (!row.copyable) {
    return (
      <div className="mcp-token-copy is-off">
        This token can't be shown again. If you need it, revoke it and make a new one.
      </div>
    );
  }
  const copy = async () => {
    try {
      const token = await fetchToken();
      if (!(await copySensitiveText(token))) return;
      toast(SENSITIVE_COPIED_MESSAGE);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      toast(`Couldn't copy the token: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };
  return (
    <div className="mcp-token-copy">
      <span className="mcp-token-copy-label">Token</span>
      <code className="mcp-token-copy-value">{row.tokenPrefix.replace(/…$/, "")}••••••••••••</code>
      <AsyncButton className="ghost-pill mcp-token-copy-btn" onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </AsyncButton>
    </div>
  );
}

export function CopyField({
  value,
  label,
  wrap = false,
  sensitive = false,
}: {
  value: string;
  label: string;
  wrap?: boolean;
  sensitive?: boolean;
}) {
  return (
    <div className="mcp-field">
      <code className={`mcp-field-value${wrap ? " is-wrapped" : ""}`} title={value}>
        {value}
      </code>
      <CopyButton value={value} label={label} sensitive={sensitive} />
    </div>
  );
}

/**
 * A multi-line command block: a small header (label + copy) over the commands,
 * each starting with a `$` prompt; indented lines are continuations of the one
 * above and get no prompt. The copied text is exactly `value`.
 */
function CopyBlock({ value, label }: { value: string; label: string }) {
  const lines = value.split("\n");
  return (
    <div className="mcp-field mcp-block">
      <div className="mcp-block-head">
        <span className="mcp-block-label">Terminal</span>
        {/* The commands carry the token. */}
        <CopyButton value={value} label={label} sensitive />
      </div>
      <code className="mcp-block-value">
        {lines.map((line, i) => (
          <span key={i} className={`mcp-block-line${/^\s/.test(line) ? " is-cont" : ""}`}>
            {line.trimStart()}
          </span>
        ))}
      </code>
    </div>
  );
}

/** A connection is "active" when it made a request in the last few minutes
 *  (MCP here is stateless HTTP — there's no socket to watch, so recency is it). */
const CONNECTED_WINDOW_MS = 3 * 60 * 1000;
const TOOL_GROUPS: { access: McpToolInfo["access"]; label: string }[] = [
  { access: "read", label: "Can read" },
  { access: "write", label: "Can change" },
  { access: "destructive", label: "Can delete" },
];

/** A token's tools in three plain groups (read, change, delete), A to Z
 *  inside each; an empty group is left out. */
export function groupTools(tools: readonly McpToolInfo[]): { access: McpToolInfo["access"]; label: string; tools: McpToolInfo[] }[] {
  return TOOL_GROUPS.map((g) => ({
    ...g,
    tools: tools.filter((t) => t.access === g.access).sort((a, b) => a.name.localeCompare(b.name)),
  })).filter((g) => g.tools.length > 0);
}

/** Leaves out the tools only owners and admins can use (a member's or an
 *  agent's list). An older server marks none, so nothing is left out. */
export function withoutManagerTools(tools: readonly McpToolInfo[]): McpToolInfo[] {
  return tools.filter((t) => !t.managersOnly);
}

/** A token's tools, opened from its row: three plain groups. */
export function McpToolGroups({ tools, note }: { tools: readonly McpToolInfo[]; note?: string }) {
  return (
    <div className="mcp-tool-groups">
      {groupTools(tools).map((g) => (
        <div key={g.access} className={`mcp-tool-group is-${g.access}`}>
          <div className="mcp-tool-group-head">
            <span className="mcp-tool-group-dot" aria-hidden="true" />
            {g.label}
            <span className="mcp-tool-group-count">{g.tools.length}</span>
          </div>
          <ul className="mcp-tool-chips">
            {g.tools.map((tool) => (
              <li key={tool.name} title={tool.description}>
                {tool.name}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {note && <p className="mcp-tool-note">{note}</p>}
    </div>
  );
}

type EndChoice = "never" | "30" | "90" | "365";
const END_CHOICES: ReadonlyArray<{ value: EndChoice; label: string }> = [
  { value: "never", label: "Never" },
  { value: "30", label: "In 30 days" },
  { value: "90", label: "In 90 days" },
  { value: "365", label: "In 1 year" },
];

/** What a choice means, in one sentence under the row. */
function endSentence(choice: EndChoice, now = Date.now()): string {
  if (choice === "never") return "It works until you remove it.";
  const day = new Date(now + Number(choice) * 86_400_000).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
  return `It stops working on ${day}.`;
}

/** Every choice in one row: a click picks, and so do the arrow keys. */
function EndPicker({ value, onPick, labelledBy }: { value: EndChoice; onPick: (v: EndChoice) => void; labelledBy: string }) {
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = (END_CHOICES.findIndex((c) => c.value === value) + step + END_CHOICES.length) % END_CHOICES.length;
    onPick(END_CHOICES[next].value);
    (e.currentTarget.children[next] as HTMLElement).focus();
  };
  return (
    <div className="mcp-ends" role="radiogroup" aria-labelledby={labelledBy} onKeyDown={onKeyDown}>
      {END_CHOICES.map((c) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          aria-checked={value === c.value}
          tabIndex={value === c.value ? 0 : -1}
          className={`mcp-ends-btn${value === c.value ? " is-active" : ""}`}
          onClick={() => onPick(c.value)}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

/** "works until 3 Feb 2027" / "stopped on …"; null without an end date. */
export function endLabel(expiresAt: string | null | undefined, now = Date.now()): string | null {
  if (!expiresAt) return null;
  const at = new Date(expiresAt);
  const day = at.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return at.getTime() > now ? `works until ${day}` : `stopped on ${day}`;
}

export function isConnected(lastUsedAt: string | null): boolean {
  if (!lastUsedAt) return false;
  return Date.now() - new Date(lastUsedAt).getTime() < CONNECTED_WINDOW_MS;
}

/** Compact relative time: "just now", "5m ago", "3h ago", "2d ago", else a date. */
export function relTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return "just now";
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(iso).toLocaleDateString();
}

/** Best-effort human name for a client from its User-Agent. */
export function clientLabel(ua: string | null): string {
  if (!ua) return "Unknown client";
  const s = ua.toLowerCase();
  if (s.includes("claude-code") || s.includes("claude code")) return "Claude Code";
  if (s.includes("claude")) return "Claude";
  if (s.includes("cursor")) return "Cursor";
  if (s.includes("node")) return "Node client";
  // Fall back to the leading token of the UA (e.g. "MyApp/1.2" → "MyApp").
  return ua.split(/[\s/]/)[0].slice(0, 40) || "Unknown client";
}
