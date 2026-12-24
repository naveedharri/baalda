// The admin's GitHub token for marketplace import (private repos, and a higher
// request limit than GitHub's 60 an hour without one). It lives only in the OS
// keychain under this key, per server, vault and account, and never reaches Baalda.

/** Keychain key for one person's GitHub token for one vault on one server. */
export function githubTokenKey(serverUrl: string, orgId: string, userId: string): string {
  return `${sharedGithubTokenKey(serverUrl, orgId)}|${userId}`;
}

/** The older key, which named no account. Whose token it holds can't be told, so it is only ever removed. */
export function sharedGithubTokenKey(serverUrl: string, orgId: string): string {
  return `baalda.skills.github:${serverUrl.trim().replace(/\/+$/, "")}|${orgId}`;
}
