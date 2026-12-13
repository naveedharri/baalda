// The new sign-in notice and "Your computers" (server: http/routes/computers.ts).
//
// The server notes every sign-in itself; this app only names its own (the
// platform) and shows a notice about a sign-in made after this computer's,
// never about its own. Looked up at sign-in, when the server's messages hint
// arrives (it sends one for a new sign-in) and every 10 minutes. A notice that
// fades unanswered comes back the next time this window gets focus (the person
// is often at the other computer when it first shows), until they answer it;
// it never answers for them. Nothing here can block anyone.
import { authManager } from "./auth/authManager";
import type { SignInRow } from "./api";
import { onMessagesChanged } from "./messages/live";
import { platformClass } from "./platform";
import { useStore } from "../store";

const POLL_MS = 10 * 60_000;

let notice: SignInRow | null = null;
const listeners = new Set<() => void>();
const notNow = new Set<string>();
let reportedFor: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

function set(next: SignInRow | null): void {
  if (notice?.id === next?.id) return;
  notice = next;
  for (const fn of [...listeners]) fn();
}

export function currentSignInNotice(): SignInRow | null {
  return notice;
}
export function subscribeSignInNotice(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Pick the notice to show from the list (pure, for tests). */
export function pickNotice(rows: SignInRow[], hidden: ReadonlySet<string>): SignInRow | null {
  return rows.find((r) => r.needsAnswer && !r.thisComputer && !hidden.has(r.id)) ?? null;
}

async function check(): Promise<void> {
  const s = useStore.getState();
  if (s.authStatus !== "signed-in" || !s.session) {
    set(null);
    return;
  }
  const scope = `${authManager.api.getBaseUrl()}|${s.session.user.id}`;
  if (reportedFor !== scope) {
    reportedFor = scope;
    void authManager.api.reportComputer(platformClass()).catch(() => {
      reportedFor = null; // asked again next time
    });
  }
  const rows = await authManager.api.listComputers().catch(() => null);
  if (!rows) return;
  set(pickNotice(rows, notNow));
}

function schedule(ms: number): void {
  if (!running) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void check();
  }, ms);
}

/** Start once (App mount). Returns the stop function. */
export function startSignInWatch(): () => void {
  running = true;
  let lastKey: string | null = null;
  const unsubStore = useStore.subscribe((st) => {
    const key = st.authStatus === "signed-in" && st.session ? `${authManager.api.getBaseUrl()}|${st.session.user.id}` : null;
    if (key === lastKey) return;
    lastKey = key;
    if (!key) set(null);
    else schedule(1_500);
  });
  schedule(1_500);
  const unsubLive = onMessagesChanged(() => schedule(500));
  const poll = setInterval(() => schedule(0), POLL_MS);
  const onFocus = () => {
    if (notNow.size === 0) return;
    notNow.clear();
    schedule(300);
  };
  window.addEventListener("focus", onFocus);
  return () => {
    running = false;
    window.removeEventListener("focus", onFocus);
    unsubStore();
    unsubLive();
    clearInterval(poll);
    if (timer) clearTimeout(timer);
  };
}

/** The person answered. "No" signs that sign-in out. */
export async function answerSignIn(id: string, mine: boolean): Promise<void> {
  await authManager.api.answerComputer(id, mine);
  if (notice?.id === id) set(null);
  schedule(300);
}

/** Hide this one until the window next gets focus (it is never answered for them). */
export function notNowSignIn(id: string): void {
  notNow.add(id);
  if (notice?.id === id) set(null);
}

/** "Your computers": sign one out, then the list is read again by the caller. */
export async function signOutSignIn(id: string): Promise<void> {
  await authManager.api.signOutComputer(id);
  if (notice?.id === id) set(null);
}
