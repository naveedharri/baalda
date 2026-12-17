// SPDX-License-Identifier: Apache-2.0
// The two questions asked once, right after someone creates an account:
// how they heard about Baalda, and who it is for.
//
// Answers stay on this device for now, per server and account: the server has
// nowhere to keep them yet. Once it does, `readSignupAnswers` is what to send.

export const HEARD_FROM = [
  { id: "youtube", label: "YouTube" },
  { id: "google", label: "Google" },
  { id: "ai", label: "ChatGPT or another AI" },
  { id: "x", label: "X" },
  { id: "github", label: "GitHub" },
  { id: "friend", label: "A friend or teammate" },
  { id: "other", label: "Other" },
] as const;

export const FOR_WHOM = [
  { id: "me", label: "Just me" },
  { id: "team", label: "My team" },
  { id: "clients", label: "My clients" },
] as const;

export type HeardFrom = (typeof HEARD_FROM)[number]["id"];
export type ForWhom = (typeof FOR_WHOM)[number]["id"];

export interface SignupAnswers {
  heard: HeardFrom | null;
  forWhom: ForWhom | null;
  /** Asked and answered, or asked and skipped: never asked again either way. */
  skipped: boolean;
  at: string;
}

const key = (serverUrl: string, userId: string) => `baalda.signupQuestions:${serverUrl}:${userId}`;

export function readSignupAnswers(serverUrl: string, userId: string): SignupAnswers | null {
  try {
    const raw = localStorage.getItem(key(serverUrl, userId));
    return raw ? (JSON.parse(raw) as SignupAnswers) : null;
  } catch {
    return null;
  }
}

export function saveSignupAnswers(
  serverUrl: string,
  userId: string,
  answers: Pick<SignupAnswers, "heard" | "forWhom" | "skipped">,
): void {
  try {
    localStorage.setItem(key(serverUrl, userId), JSON.stringify({ ...answers, at: new Date().toISOString() }));
  } catch {
    /* storage blocked: they may be asked again, nothing worse */
  }
}

const NEW_ACCOUNT_MS = 5 * 60_000;

/** Google and Microsoft use one button for sign in and sign up, so a new
 *  account is told by its age. No date (an older server) means "not new". */
export function isNewAccount(createdAt: string | null | undefined, now = Date.now()): boolean {
  if (!createdAt) return false;
  const t = new Date(createdAt).getTime();
  return Number.isFinite(t) && Math.abs(now - t) < NEW_ACCOUNT_MS;
}
