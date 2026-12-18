// SPDX-License-Identifier: Apache-2.0
// The two questions asked once, right after someone creates an account:
// how they heard about Baalda, and who it is for.
//
// The answer goes to the server (one row per account, removed with it, read
// only as totals); this device also remembers it per server and account so
// the questions never show twice. The ids are one list with the server's
// `routes/signup-answers.ts`.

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

/** The questions are hidden for now: nothing asks them until this is true again. */
export const SIGNUP_QUESTIONS_ON = false;

/** Longest "Other" answer kept (the server cuts it there too). */
export const HEARD_OTHER_MAX = 200;

export interface SignupAnswers {
  heard: HeardFrom | null;
  /** Their own words when they picked "Other". */
  heardOther?: string | null;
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
  answers: Pick<SignupAnswers, "heard" | "heardOther" | "forWhom" | "skipped">,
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