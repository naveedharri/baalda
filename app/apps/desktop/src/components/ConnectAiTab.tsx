// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { requestTurnOnSyncAfterAuth, useStore } from "../store";
import { openInFileManager } from "../lib/ipc";
import { AI_CONNECT } from "../lib/gettingStarted";
import { AGENTS_PATH, setupPrompt } from "../lib/vault/templates";
import { isManagedServer } from "../lib/serverFeatures";
import { ConnectAiHelp, HelpLink, LineIcon, type HelpStep } from "./ConnectAiHelp";
import { CLAUDE_DIRECTORY_URL, CopyButton, CopyField, McpTab } from "./McpTab";
import "./McpTab.css";

/**
 * Connect AI (Vault settings). Two ways in:
 *  1. An AI app on this computer (Claude Code, Codex, Cursor, Claude Desktop
 *     with folder access) works straight in the vault's folder. Any vault.
 *  2. MCP, for Claude on the web, ChatGPT and other apps anywhere. Needs sync,
 *     since it goes through the server (McpTab).
 */
export function ConnectAiTab({
  isSynced,
  manager,
  onAddAgent,
  onRequestSignIn,
}: {
  isSynced: boolean;
  manager: boolean;
  onAddAgent?: () => void;
  onRequestSignIn?: () => void;
}) {
  const path = useStore((s) => s.vault?.path ?? "");
  const titles = useStore((s) => s.titles);
  const hasAgents = titles.some((t) => t.path === AGENTS_PATH);
  // A vault with next to nothing in it gets the set-up prompt from onboarding;
  // one with notes gets a prompt to start working in it.
  const empty = titles.filter((t) => t.path !== AGENTS_PATH && t.path !== "Welcome.md").length === 0;
  const prompt = empty
    ? setupPrompt(path)
    : `Use my Baalda vault in "${path}" for my notes. ${
        hasAgents ? `Read its ${AGENTS_PATH} first and follow it.` : "Look at its folders first, and keep to how they are organised."
      }`;
  // MCP's New token button sits in the second card's header.
  const [actionsEl, setActionsEl] = useState<HTMLElement | null>(null);
  const copied = () => window.dispatchEvent(new Event(AI_CONNECT));

  const icon = (d: React.ReactNode) => <LineIcon>{d}</LineIcon>;
  const folderIcon = icon(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />);
  const chatIcon = icon(<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />);
  const promptName = empty ? "Set-up prompt" : "First prompt";

  const serverUrl = useStore((s) => s.serverUrl);
  const managed = isManagedServer(serverUrl);
  const mcpUrl = `${serverUrl.replace(/\/+$/, "")}/api/mcp`;

  const localSteps: HelpStep[] = [
    {
      icon: folderIcon,
      title: "Copy the folder",
      text: "This is where your notes live on this computer.",
      action: <span onClick={copied}><CopyButton value={path} label="folder" /></span>,
    },
    {
      icon: icon(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M13 15h4" /></>),
      title: "Open it in your AI app",
      text: "In Claude Code or Codex, start in this folder. In Cursor, use Open Folder.",
    },
    {
      icon: chatIcon,
      title: `Paste the ${promptName.toLowerCase()}`,
      text: empty ? "Your AI asks about your work, then sets up the vault." : "It tells your AI to use this vault for your notes.",
      action: <span onClick={copied}><CopyButton value={prompt} label="prompt" /></span>,
    },
  ];

  // Claude and ChatGPT steps checked against their docs, 2026-12-18.
  const mcpSteps: HelpStep[] = [
    ...(isSynced
      ? []
      : [{
          icon: icon(<path d="M20 11a8 8 0 0 0-14.5-3.5L4 9M4 4v5h5M4 13a8 8 0 0 0 14.5 3.5L20 15M20 20v-5h-5" />),
          title: "Turn on sync",
          text: "Your AI reaches the vault online, so it has to be synced first.",
        }]),
    {
      icon: icon(<><path d="M10 14a4 4 0 0 0 6 .5l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2" /><path d="M14 10a4 4 0 0 0-6-.5l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2" /></>),
      title: "Copy the server address",
      text: "This is the link your AI uses to find Baalda.",
      action: isSynced ? <CopyButton value={mcpUrl} label="server address" /> : undefined,
    },
    {
      icon: icon(<path d="M12 5v14M5 12h14" />),
      title: "Add it to your AI",
      text: managed
        ? "Claude: connect it from the Baalda listing. ChatGPT: in Plugins, press +, then Add custom MCP server, and paste the address."
        : "Claude: in Connectors, choose Add custom connector. ChatGPT: in Plugins, press +, then Add custom MCP server. Paste the address.",
      action: isSynced && (
        <>
          <HelpLink url={managed ? CLAUDE_DIRECTORY_URL : "https://claude.ai/customize/connectors"}>Open Claude</HelpLink>
          <HelpLink url="https://chatgpt.com/plugins">Open ChatGPT</HelpLink>
        </>
      ),
    },
    {
      icon: icon(<path d="m5 12.5 4.5 4.5L19 7.5" />),
      title: "Sign in and allow",
      text: "A Baalda page opens. Pick this vault and click Allow access.",
    },
  ];

  return (
    <div className="ai-tab">
      <h2 className="settings-section-title">Connect AI</h2>
      <p className="mcp-lede">Let your AI read and write the notes in this vault. Use one way, or both.</p>

      <section className="ai-card" aria-label="On this computer">
        <header className="ai-card-head">
          <span className="ai-tile tone-green">
            {icon(<><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M2 20h20" /></>)}
          </span>
          <span className="ai-card-words">
            <span className="ai-card-title">
              <b>On this computer</b>
              <ConnectAiHelp
                title="Connect an AI on this computer"
                steps={localSteps}
                foot="Your AI can now read your notes and write new ones. They show up in Baalda."
              />
            </span>
            <span>For AI apps installed here, like Claude Code, Codex or Cursor. No sync needed.</span>
          </span>
        </header>
        <div className="ai-rows">
          <div className="ai-row">
            <span className="ai-row-icon">{folderIcon}</span>
            <span className="ai-row-label">Folder</span>
            <span className="ai-row-value" onClickCapture={(e) => { if ((e.target as Element).closest("button")) copied(); }}>
              <CopyField value={path} label="folder" />
            </span>
            <button type="button" className="secondary sm" onClick={() => void openInFileManager(path)}>
              Open
            </button>
          </div>
          <div className="ai-row">
            <span className="ai-row-icon">{chatIcon}</span>
            <span className="ai-row-label" title={empty ? "Your AI asks about your work, then builds the vault." : "Paste it into a new chat."}>
              {promptName}
            </span>
            <span className="ai-row-value" onClickCapture={(e) => { if ((e.target as Element).closest("button")) copied(); }}>
              <CopyField value={prompt} label="prompt" />
            </span>
          </div>
          {hasAgents && (
            <div className="ai-row">
              <span className="ai-row-icon">{icon(<><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /><path d="M9 13h6M9 17h4" /></>)}</span>
              <span className="ai-row-label" title="Every AI reads it first.">AI rules</span>
              <span className="ai-row-value ai-row-note">{AGENTS_PATH}</span>
              <button
                type="button"
                className="secondary sm"
                onClick={() => {
                  useStore.getState().closeSettingsDialog("vault");
                  void useStore.getState().openNoteByPath(AGENTS_PATH);
                }}
              >
                Open
              </button>
            </div>
          )}
        </div>
      </section>

      <section className="ai-card" aria-label="From anywhere, with MCP">
        <header className="ai-card-head">
          <span className="ai-tile tone-violet">
            {icon(<><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>)}
          </span>
          <span className="ai-card-words">
            <span className="ai-card-title">
              <b>From anywhere</b>
              <ConnectAiHelp
                title="Connect an AI from anywhere"
                steps={mcpSteps}
                foot={isSynced && "Using Claude Code or Codex? Click New token instead."}
              />
            </span>
            <span>For AI you use online, like Claude or ChatGPT in the browser.</span>
          </span>
          <span ref={setActionsEl} className="ai-card-actions" />
        </header>
        <div className="ai-card-body">
          {isSynced ? <McpTab manager={manager} onAddAgent={onAddAgent} embedded actionsEl={actionsEl} /> : <McpSyncCard onRequestSignIn={onRequestSignIn} />}
        </div>
      </section>
    </div>
  );
}

/** MCP goes through the server, so a local vault turns on sync first. */
function McpSyncCard({ onRequestSignIn }: { onRequestSignIn?: () => void }) {
  const authStatus = useStore((s) => s.authStatus);
  const turningOnSync = useStore((s) => s.turningOnSync);
  const turnOn = () => {
    if (authStatus === "signed-in") void useStore.getState().turnOnSyncNow();
    else if (onRequestSignIn) {
      requestTurnOnSyncAfterAuth(true, useStore.getState().vault?.path);
      onRequestSignIn();
    }
  };
  return (
    <div className="ai-sync-card">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
      </svg>
      <span className="ai-sync-text">
        <b>Needs sync</b>
        <span>Turn on sync for this vault, then connect any MCP app here.</span>
      </span>
      <button type="button" className="primary sm" disabled={turningOnSync || authStatus === "unknown"} onClick={turnOn}>
        {turningOnSync ? "Turning on…" : authStatus === "signed-in" ? "Turn on sync" : "Sign in to sync"}
      </button>
    </div>
  );
}
