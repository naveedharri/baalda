/**
 * Agent accounts (#435): a vault member that is not a person. Owners and
 * admins add one, give it access like anyone, and make tokens for it so an AI
 * agent (on a server, say) can reach the vault through MCP as itself.
 * Pure helpers; the screens are AddAgentDialog and AgentTokens.
 */
import { ApiError } from "./api";

/** `GET /health` lists this when the server has agent accounts. */
export const AGENT_ACCOUNTS_FEATURE = "agent-accounts";

/** The access an agent starts with: its own level, or nothing. */
export type AgentStartAccess = "none" | "view" | "edit";

// Like an invite: it starts with nothing unless you choose more.
export const AGENT_ACCESS_OPTIONS: ReadonlyArray<{ value: AgentStartAccess; label: string; hint?: string }> = [
  { value: "edit", label: "Can edit everything" },
  { value: "view", label: "Can view everything" },
  { value: "none", label: "No access", hint: "Nothing until you share something with it or add it to a group" },
];

export const AGENT_NAME_MAX = 60;

/** A name the server will take, or why not (plain words). */
export function agentNameProblem(name: string): string | null {
  const t = name.trim();
  if (!t) return "Give the agent a name.";
  if (t.length > AGENT_NAME_MAX) return `Use at most ${AGENT_NAME_MAX} characters.`;
  return null;
}

function codeOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { code?: unknown; error?: unknown };
  return typeof b.code === "string" ? b.code : typeof b.error === "string" ? b.error : null;
}

/** What to tell the person when adding an agent fails. */
export function agentErrorMessage(e: unknown, canManageBilling: boolean): string {
  if (e instanceof ApiError) {
    const code = codeOf(e.body);
    if (code === "agent_limit_reached") {
      return canManageBilling
        ? "Free includes one agent. Upgrade to Team to add more."
        : "Free includes one agent. Ask the vault owner to upgrade to Team to add more.";
    }
    if (code === "seat_limit_reached") {
      return canManageBilling
        ? "Every seat is in use. Each agent takes a seat: add a seat in Billing first."
        : "Every seat is in use. Each agent takes a seat: ask the vault owner to add one.";
    }
    if (code === "account_read_only") return "This vault is read-only until the subscription is renewed.";
    if (code === "too_many_agents") return "This vault has as many agents as it can hold.";
    if (code === "agent_manager_required") return "Only the vault owner or an admin can add agents.";
    if (code === "key_required") return "Open this vault on this computer first, then try again.";
    if (e.status === 404) return "That agent is no longer in this vault.";
  }
  return e instanceof Error ? e.message : String(e);
}
