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
/** Names offered when the name box is left empty (2026-12-03). */
export const AGENT_NAME_IDEAS = [
  "Agent Brown", "Agent Juniper", "Agent Atlas", "Agent Maple", "Agent Comet", "Agent Indigo",
  "Agent Fox", "Agent Sage", "Agent Willow", "Agent Echo", "Agent Nova", "Agent Pepper",
  "Agent Clover", "Agent Ember", "Agent Harbor", "Agent Kiwi", "Agent Orbit", "Agent Pixel",
  "Agent Rook", "Agent Saffron", "Agent Tango", "Agent Violet", "Agent Basil", "Agent Marlow",
] as const;

/** One name idea nobody in the vault has yet (names compared ignoring case). */
export function pickAgentName(taken: readonly string[] = [], random: () => number = Math.random): string {
  const used = new Set(taken.map((n) => n.trim().toLowerCase()));
  const free = AGENT_NAME_IDEAS.filter((n) => !used.has(n.toLowerCase()));
  if (free.length > 0) return free[Math.floor(random() * free.length)]!;
  const base = AGENT_NAME_IDEAS[Math.floor(random() * AGENT_NAME_IDEAS.length)]!;
  for (let i = 2; ; i++) if (!used.has((base + " " + i).toLowerCase())) return base + " " + i;
}

/** Empty is fine: the suggested name is used. */
export function agentNameProblem(name: string): string | null {
  const t = name.trim();
  if (t.length > AGENT_NAME_MAX) return `Use at most ${AGENT_NAME_MAX} characters.`;
  return null;
}

function codeOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { code?: unknown; error?: unknown };
  return typeof b.code === "string" ? b.code : typeof b.error === "string" ? b.error : null;
}

/** The Upgrade window's reason line when the plan's agents are all used (Free
 *  or Plus: the refusal is the same, so the words name neither). */
export const AGENT_LIMIT_REASON = "Your plan's agents are all in use. Team has no limit.";

/** Was adding an agent refused because the Free plan's agent is already used? */
export function isAgentLimitError(e: unknown): boolean {
  return e instanceof ApiError && codeOf(e.body) === "agent_limit_reached";
}

/** What to tell the person when adding an agent fails. */
export function agentErrorMessage(e: unknown, canManageBilling: boolean): string {
  if (e instanceof ApiError) {
    const code = codeOf(e.body);
    if (code === "agent_limit_reached") {
      return canManageBilling
        ? "Your plan's agents are all in use. Upgrade to Team to add more."
        : "This vault's plan has no more agents. Ask the vault owner to upgrade to Team to add more.";
    }
    if (code === "seat_limit_reached") {
      return canManageBilling
        ? "Every seat is in use. Add a seat in Billing first."
        : "Every seat is in use. Ask the vault owner to add one.";
    }
    if (code === "account_read_only") return "This vault is read-only until the subscription is renewed.";
    if (code === "too_many_agents") return "You can't add more agents. Remove one to add another.";
    if (code === "too_many_drafts") return "Too many agents are being added right now. Finish or close the others, then try again.";
    if (code === "agent_not_finished") return "Finish adding this agent first.";
    if (code === "agent_manager_required") return "Only the vault owner or an admin can add agents.";
    if (code === "key_required") return "Open this vault on this computer first, then try again.";
    if (e.status === 404) return "That agent is no longer in this vault.";
  }
  return e instanceof Error ? e.message : String(e);
}
