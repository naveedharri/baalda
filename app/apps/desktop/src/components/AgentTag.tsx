import { useKnownAgent } from "../lib/avatarIdentity";
import "./AgentAccounts.css";

/**
 * The "Agent" tag beside an agent account's name (#435), everywhere a member
 * is named. `agent` when the row says so; otherwise what the app has learned
 * about this user id (the members list teaches it).
 */
export function AgentTag({ userId, agent }: { userId?: string | null; agent?: boolean }) {
  const known = useKnownAgent(userId);
  if (!(agent ?? known)) return null;
  return <span className="member-agent-tag">Agent</span>;
}
