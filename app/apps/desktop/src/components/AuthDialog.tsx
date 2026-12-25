import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { SmoothHeight } from "./onboarding/SmoothHeight";
import { DEFAULT_SERVER_URL, PRODUCTION_SERVER_URL, type SocialProvider } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { dropInviteForOtherServer } from "../lib/inviteFlow";
import {
  type AuthStep,
  decideAuthStep,
  impliedServerChoice,
  normalizeServerUrl,
  serverHost,
} from "../lib/auth/serverChoice";
import {
  isInvalidCredentials,
  signInErrorCopy,
  signUpDomainsHint,
  signUpErrorMessage,
  socialSignInErrorMessage,
  type SocialLabel,
} from "../lib/auth/signInErrorCopy";
import { readServerChoice, writeServerChoice } from "../lib/prefs";
import {
  initialEmail,
  readRememberedEmail,
  rememberEmailAddress,
  writeRememberEmail,
} from "../lib/rememberedEmail";
import { readRememberPassword, saveRememberedPassword, writeRememberPassword } from "../lib/rememberedPassword";
import { useRememberedPassword } from "../lib/useRememberedPassword";
import { passwordResetFailureMessage } from "../lib/resetFlow";
import { signInRetryAfter, throttleMessage } from "../lib/signinThrottle";
import { isTurnOnSyncAfterAuthRequested, useStore } from "../store";
import { VaultTile } from "./VaultSwitcher";
import appIcon from "../assets/brand/app-icon.png";
import { AsyncButton } from "./AsyncButton";
import { serverFailureMessage } from "./serverFailureMessage";
import { Spinner } from "./Spinner";
import { ChatGptGlyph, GoogleGlyph, MicrosoftGlyph } from "./SignInGlyphs";

/** The "Continue with …" buttons, in the order the card shows them. */
const SOCIAL_SIGN_INS: { id: SocialProvider; label: SocialLabel; Glyph: typeof GoogleGlyph }[] = [
  { id: "google", label: "Google", Glyph: GoogleGlyph },
  { id: "microsoft", label: "Microsoft", Glyph: MicrosoftGlyph },
  { id: "chatgpt", label: "ChatGPT", Glyph: ChatGptGlyph },
];

const G = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};
/** Book mark for the header tile (the vault). */
function VaultGlyph() {
  return (
    <svg {...G} width="20" height="20" strokeWidth="1.7">
      <path d="M5 4.5h11.5A2.5 2.5 0 0 1 19 7v12.5H7.5A2.5 2.5 0 0 1 5 17z" />
      <path d="M5 17a2.5 2.5 0 0 1 2.5-2.5H19" />
      <path d="M9 8.5h6" />
    </svg>
  );
}
/** Rack-server mark for the self-hosted step. */
function ServerGlyph({ size = 20 }: { size?: number }) {
  return (
    <svg {...G} width={size} height={size} strokeWidth="1.75">
      <rect x="3" y="4" width="18" height="7" rx="2" />
      <rect x="3" y="13" width="18" height="7" rx="2" />
      <path d="M7 7.5h.01M7 16.5h.01" />
    </svg>
  );
}
function SyncBadge() {
  return (
    <svg {...G} width="12" height="12" strokeWidth="2.4">
      <path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3" />
      <path d="M18 3v4h-4M6 21v-4h4" />
    </svg>
  );
}
/** Joining a vault with a code: a key, with a small "enter" badge. */
function JoinCodeGlyph() {
  return (
    <svg {...G} width="20" height="20" strokeWidth="1.7">
      <circle cx="8" cy="15" r="4" />
      <path d="m10.85 12.15 7.65-7.65M15.5 7.5l2.5 2.5M18 5l2 2" />
    </svg>
  );
}
function EnterBadge() {
  return (
    <svg {...G} width="12" height="12" strokeWidth="2.4">
      <path d="M5 12h12M12 6l6 6-6 6" />
    </svg>
  );
}
function LockGlyph() {
  return (
    <svg {...G} width="14" height="14" strokeWidth="2">
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}
function GlobeGlyph() {
  return (
    <svg {...G} width="14" height="14" strokeWidth="1.9">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.4 3.5 5.2 3.5 8.5s-1.1 6.1-3.5 8.5c-2.4-2.4-3.5-5.2-3.5-8.5s1.1-6.1 3.5-8.5Z" />
    </svg>
  );
}
function CloseGlyph() {
  return (
    <svg {...G} width="14" height="14" strokeWidth="1.8">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}
function BackGlyph() {
  return (
    <svg {...G} width="16" height="16" strokeWidth="2">
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </svg>
  );
}
function EyeGlyph({ off }: { off: boolean }) {
  return off ? (
    <svg {...G} width="16" height="16" strokeWidth="1.8">
      <path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c7 0 10 8 10 8a13.2 13.2 0 0 1-1.67 2.68M6.61 6.61A13.5 13.5 0 0 0 2 12s3 8 10 8a9.7 9.7 0 0 0 5.39-1.61" />
      <path d="M2 2l20 20M9.88 9.88a3 3 0 1 0 4.24 4.24" />
    </svg>
  ) : (
    <svg {...G} width="16" height="16" strokeWidth="1.8">
      <path d="M2 12s3-8 10-8 10 8 10 8-3 8-10 8-10-8-10-8Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}
function CheckGlyph() {
  return (
    <svg {...G} width="12" height="12" strokeWidth="2.6">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}
function AlertGlyph() {
  return (
    <svg {...G} width="14" height="14" strokeWidth="2">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5M12 16h.01" />
    </svg>
  );
}

/** Why the card is up, so it can say so in its title. */
export type AuthContext =
  | { kind: "sync"; vaultName?: string }
  | { kind: "join" };

/**
 * Focused sign-in / sign-up modal; closes itself once a session lands. When a
 * caller needs to act on a *successful* sign-in (vs. a cancel), it passes
 * `onSignedIn` — fired instead of `onClose` when the session arrives, so the
 * two outcomes stay distinguishable.
 *
 * `initialMode` picks which tab opens first. It defaults to sign-in, but the
 * welcome screen's "Join a team" route opens on sign-up: someone holding a
 * teammate's join code is usually here for the first time.
 *
 * THREE STEPS, not one. Before this dialog will take a password it wants to
 * know which server the account belongs to, because the alternative — one
 * server, with a collapsed "Server settings" disclosure under the form — meant
 * self-hosting teams' members reliably signed up on the managed instance and
 * nobody noticed until the admin couldn't find them (#91):
 *
 *   choose-server → form            (first run on this device)
 *   confirm-link  → form            (an invite link is offering a server)
 *   form                            (the question is already answered)
 *
 * The form step then names its server in a caption, with a way back, so the
 * answer is visible at the moment it matters rather than buried in Settings.
 */
export function AuthDialog({
  onClose,
  onSignedIn,
  initialMode = "sign-in",
  context: contextProp,
}: {
  onClose: () => void;
  onSignedIn?: () => void;
  initialMode?: "sign-in" | "sign-up";
  context?: AuthContext;
}) {
  const authStatus = useStore((s) => s.authStatus);
  const authError = useStore((s) => s.authError);
  const serverUrl = useStore((s) => s.serverUrl);
  const pendingServerLink = useStore((s) => s.pendingServerLink);
  // A team invitation brought this card up. It changes what the card SAYS
  // rather than what it does: an invitee arriving from a link has no idea why a
  // password prompt appeared unless it names the vault and who invited them.
  const invitePrompt = useStore((s) => s.invitePrompt);

  // "reset" is a third mode, not a separate dialog: it needs the same server
  // context, the same error slot and the same close behaviour, and someone who
  // remembers their password mid-way has to be able to step back to sign-in.
  const [mode, setMode] = useState<"sign-in" | "sign-up" | "reset">(
    // An invitee usually has no account yet, so the invite card opens on
    // sign-up whatever the caller asked for.
    invitePrompt ? "sign-up" : initialMode,
  );
  const emailInput = useRef<HTMLInputElement | null>(null);
  const focusEmailNext = useRef(false);
  useEffect(() => {
    if (!focusEmailNext.current || mode !== "sign-in") return;
    focusEmailNext.current = false;
    emailInput.current?.focus();
  }, [mode]);
  const [name, setName] = useState("");
  // Invitation, then whatever this device was asked to remember, then the
  // dev-only test account; production builds with nothing remembered ship an
  // empty field (`initialEmail` holds that order of authority).
  const [email, setEmail] = useState(() =>
    initialEmail({
      invitedEmail: invitePrompt?.email,
      remembered: readRememberedEmail(),
      devFallback: import.meta.env.DEV ? "test@context.local" : "",
    }),
  );
  const [rememberPassword, setRememberPassword] = useState(readRememberPassword);
  const [rememberError, setRememberError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Password reset: its own busy/error/sent state, because the outcome is not a
  // session — the form is replaced by a confirmation and the person leaves for
  // their inbox.
  const [resetSent, setResetSent] = useState<string | null>(null);
  const [resetError, setResetError] = useState<string | null>(null);
  // Google/Microsoft sign-in runs in the system browser and the app just waits
  // for the loopback handoff (up to a 3-min timeout). Which one is running lets
  // us show "waiting for your browser" on that button instead of a silently
  // disabled card.
  const [socialBusy, setSocialBusy] = useState<SocialProvider | null>(null);
  // Each is offered only when the server is configured for it; ask on open
  // (and whenever the server changes) so a self-host without creds hides it.
  const [socialOffered, setSocialOffered] = useState<SocialProvider[]>([]);
  // DISABLE_PASSWORD_SIGNUP on the server: no sign-up form, new people use the
  // buttons. Assumed on until the server says otherwise (older servers never do).
  const [passwordSignUp, setPasswordSignUp] = useState(true);
  const [signUpDomains, setSignUpDomains] = useState<string[] | null>(null);
  const socialButtons = SOCIAL_SIGN_INS.filter((s) => socialOffered.includes(s.id));
  const socialLabels = socialButtons.map((s) => s.label);
  // Same probe, same fail-closed rule: a server that cannot send email must not
  // offer "Forgot password?", or the link is a promise nothing keeps.
  const [resetAvailable, setResetAvailable] = useState(false);

  // ---- server step ---------------------------------------------------------

  const [step, setStep] = useState<AuthStep>(() =>
    decideAuthStep({
      choice: readServerChoice(),
      serverUrl,
      pendingServerLink,
    }),
  );
  const [password, setPassword] = useRememberedPassword(serverUrl, email, mode, step, rememberPassword);
  // Sign-in lockout (#237): when the server answers 429 we hold the button
  // until Retry-After passes, with a live countdown under the password field.
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (lockedUntil == null) return;
    const id = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= lockedUntil) setLockedUntil(null);
    }, 1000);
    return () => window.clearInterval(id);
  }, [lockedUntil]);
  const lockSeconds = lockedUntil != null ? Math.max(0, Math.ceil((lockedUntil - now) / 1000)) : 0;
  const signInLocked = mode === "sign-in" && lockSeconds > 0;
  // Consecutive "Invalid email or password" answers per email, which is the
  // only signal for when the Google hint can be the real cause.
  const [failedSignIns, setFailedSignIns] = useState<Record<string, number>>({});
  const [urlDraft, setUrlDraft] = useState("");
  // The address is being checked (GET /health), named on the button.
  const [checking, setChecking] = useState<string | null>(null);
  // The first time back on the form after connecting, a green chip.
  const [connectedHost, setConnectedHost] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const reduceMotion = useReducedMotion();
  // "Turn on sync" raised this card: say so in the title, with the vault name.
  const vaultName = useStore((s) => s.vault?.name ?? null);
  // The open vault's own icon, as the sidebar and vault switcher draw it:
  // `org:<id>` when it syncs, `local:<path>` when it is a local folder.
  const openVaultIdentity = useStore((s) =>
    s.vault
      ? s.syncEnabled && s.session?.activeOrganizationId
        ? `org:${s.session.activeOrganizationId}`
        : `local:${s.vault.path}`
      : null,
  );
  // An invitation is about the vault it invites to, not the one that is open.
  const tile = invitePrompt
    ? { identity: `org:${invitePrompt.organizationId}`, name: invitePrompt.organizationName }
    : openVaultIdentity
      ? { identity: openVaultIdentity, name: vaultName ?? "" }
      : null;
  // Read once, when the card opens: signing in uses the request up (it is
  // cleared before the card closes), and reading it on every redraw switched
  // the card to the plain sign-up look while the account was still being made.
  const [syncAtOpen] = useState(isTurnOnSyncAfterAuthRequested);
  const context: AuthContext | undefined =
    contextProp ?? (syncAtOpen ? { kind: "sync", vaultName: vaultName ?? undefined } : undefined);
  // Inline, never a toast: `<Toasts />` is only mounted in the vault-open
  // branch of App, so anything raised from the welcome screen's sign-in would
  // never render at all.
  const [serverError, setServerError] = useState<string | null>(null);

  /** Where to go once the server question is settled. */
  const stepAfterServer = (): AuthStep =>
    decideAuthStep({
      choice: readServerChoice(),
      serverUrl: useStore.getState().serverUrl,
      pendingServerLink: null,
    });

  // Devices that pointed at their own server through the OLD disclosure have no
  // persisted answer, but they plainly gave one. Record it so they are never
  // asked (and so a dismissed card can't default them to managed).
  useEffect(() => {
    if (readServerChoice()) return;
    const implied = impliedServerChoice(serverUrl);
    if (implied) writeServerChoice(implied);
    // Mount only, and deliberately not keyed on `serverUrl`: this is a one-time
    // repair of a pre-#91 device, not a reaction to the user changing servers
    // from inside this dialog (which writes the choice itself).
  }, []);

  // A link can arrive while this dialog is already open. It outranks whatever
  // step we were on, because it needs an explicit yes before it may be used.
  useEffect(() => {
    if (pendingServerLink) setStep("confirm-link");
  }, [pendingServerLink]);

  // An invitation can likewise land on an already-open card (the person was
  // mid-sign-in when they clicked the link). Adopt its address and open on
  // sign-up, same as if it had raised the card itself.
  useEffect(() => {
    if (!invitePrompt) return;
    setMode("sign-up");
    setEmail(invitePrompt.email);
  }, [invitePrompt?.id]);

  // A server that takes no new password accounts has no sign-up form to show,
  // whatever opened the card on it (an invitation, the welcome screen's Join).
  useEffect(() => {
    if (!passwordSignUp && mode === "sign-up") setMode("sign-in");
  }, [passwordSignUp, mode]);

  /** Bumped by every new server check and by anything that leaves one (Back,
   *  the managed server, closing the card): a check that finishes after that
   *  must not switch the app's server or show its chip. */
  const checkGen = useRef(0);
  useEffect(() => () => {
    checkGen.current++;
  }, []);
  /** The address field selects its text once per visit to the server step, not on every redraw. */
  const urlSelected = useRef(false);
  // Reset when the step is left, not when the ref lets go of the field: an inline
  // ref callback is handed null and the field again on every redraw.
  useEffect(() => {
    if (step !== "choose-server") urlSelected.current = false;
  }, [step]);

  const chooseManaged = async () => {
    checkGen.current++;
    setChecking(null);
    setServerError(null);
    setConnectedHost(null);
    writeServerChoice("managed");
    // DEFAULT_SERVER_URL, never the production constant: a dev build refuses a
    // persisted production URL (`resolveServerUrl`), so hard-coding it here
    // would "save" and then snap back to localhost with no explanation.
    if (serverUrl !== DEFAULT_SERVER_URL) {
      await useStore.getState().setServerUrl(DEFAULT_SERVER_URL);
    }
    setStep("form");
  };

  /**
   * Adopt a server address, but only after it answers. Checking first is the
   * difference between "wrong URL" being one inline sentence here and being a
   * `TypeError: Load failed` on the sign-in button three screens later.
   */
  // The address a connect link offers, as the confirm step shows it.
  const linkUrl = pendingServerLink ? normalizeServerUrl(pendingServerLink) : null;
  const linkIsOurs =
    linkUrl != null &&
    (linkUrl === normalizeServerUrl(PRODUCTION_SERVER_URL) || linkUrl === normalizeServerUrl(DEFAULT_SERVER_URL));
  const linkAddress = {
    secure: (linkUrl ?? "").startsWith("https://"),
    text: (linkUrl ?? pendingServerLink ?? "").replace(/^https:\/\//, ""),
  };

  const connectTo = async (raw: string) => {
    const url = normalizeServerUrl(raw);
    if (!url) {
      setServerError("That doesn't look like a server address. Try https://notes.example.com");
      return;
    }
    setServerError(null);
    setChecking(serverHost(url));
    const gen = ++checkGen.current;
    try {
      await authManager.api.health(url);
    } catch (e) {
      if (gen !== checkGen.current) return;
      setServerError(serverFailureMessage(e, url));
      setChecking(null);
      return;
    }
    if (gen !== checkGen.current) return;
    setChecking(null);
    writeServerChoice("custom");
    await useStore.getState().setServerUrl(url);
    useStore.getState().clearServerLink();
    setConnectedHost(serverHost(url));
    setStep("form");
  };

  useEffect(() => {
    // A live session means this dialog is done — EXCEPT while a connect offer is
    // still awaiting an answer. Someone already signed in to one server can be
    // handed a link to another (that is the normal case for a teammate who
    // signed up on the managed instance by mistake), and closing the card out
    // from under them would apply nothing and explain nothing.
    if (step === "confirm-link" || busy || rememberError) return;
    if (authStatus === "signed-in") {
      if (onSignedIn) onSignedIn();
      else onClose();
    }
  }, [authStatus, step, busy, rememberError, onClose, onSignedIn]);

  useEffect(() => {
    let cancelled = false;
    authManager.api
      .getAuthMethods()
      .then((m) => {
        if (cancelled) return;
        setSocialOffered([
          ...(m.google ? (["google"] as const) : []),
          ...(m.microsoft ? (["microsoft"] as const) : []),
          ...(m.chatgpt ? (["chatgpt"] as const) : []),
        ]);
        setPasswordSignUp(m.passwordSignUp !== false);
        setSignUpDomains(m.signUpDomains);
        setResetAvailable(m.passwordReset);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [serverUrl]);

  // Escape takes one step back, like the back arrow, and closes the card only
  // from its first screen: on the server step or the reset form it used to
  // throw away the whole sign-in.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (step === "choose-server") {
        checkGen.current++;
        setServerError(null);
        setChecking(null);
        setStep(stepAfterServer());
      } else if (step === "form" && mode === "reset") {
        backToSignIn();
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const toggleRememberPassword = async (next: boolean) => {
    setRememberError(null);
    setRememberPassword(next);
    writeRememberEmail(next);
    try {
      await writeRememberPassword(next);
    } catch {
      // Keep the switch available to retry forgetting if the keychain is locked.
      setRememberPassword(!next);
      setRememberError(next
        ? "Couldn't enable Remember password on this device."
        : "Couldn't remove the saved password from the OS keychain. Unlock it and try again.");
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === "sign-in") {
        try {
          await useStore.getState().signIn(email.trim(), password);
          setLockedUntil(null);
        } catch (err) {
          const wait = signInRetryAfter(err);
          if (wait != null) {
            setNow(Date.now());
            setLockedUntil(Date.now() + wait * 1000);
            throw err;
          }
          // Dev convenience: the prefilled test account self-provisions on a
          // fresh database instead of dead-ending on "User not found".
          if (import.meta.env.DEV && email.trim() === "test@context.local") {
            await useStore.getState().signUp("Test User", email.trim(), password);
          } else {
            throw err;
          }
        }
      } else {
        await useStore.getState().signUp(name.trim(), email.trim(), password);
      }
      // Only on the way out of a SUCCESSFUL attempt — a typo someone abandoned
      // is not an address worth handing back. A no-op while the switch is off.
      rememberEmailAddress(email.trim());
      try {
        await saveRememberedPassword(serverUrl, email.trim(), password);
      } catch {
        setRememberError("You're signed in, but the password couldn't be saved in the OS keychain.");
      }
      setPassword("");
    } catch {
      /* error surfaced via authError */
      const failed = useStore.getState().authError;
      if (mode === "sign-in" && failed && isInvalidCredentials(failed)) {
        const key = email.trim().toLowerCase();
        setFailedSignIns((m) => ({ ...m, [key]: (m[key] ?? 0) + 1 }));
      }
    } finally {
      setBusy(false);
    }
  };

  /**
   * Ask for a reset email and say what happened. The server resolves only when
   * the provider accepted the message; "no account on this server" and "the
   * provider refused it" come back as distinct errors, because both were being
   * hidden behind a neutral "check your inbox" that nothing ever arrived for.
   */
  const requestReset = async () => {
    const addr = email.trim();
    if (!addr) return;
    setResetError(null);
    try {
      await authManager.api.requestPasswordReset(addr);
      setResetSent(addr);
    } catch (e) {
      setResetError(passwordResetFailureMessage(e, { email: addr, serverHost: serverHost(serverUrl) }));
    }
  };

  /** Back to sign-in from the reset form or its confirmation. */
  const backToSignIn = () => {
    setResetSent(null);
    setResetError(null);
    setMode("sign-in");
  };

  // Each Google/Microsoft attempt gets a generation number. Cancelling (or
  // starting a new attempt) bumps it, so when an abandoned flow finally rejects
  // — the loopback listener waits out its ~3-min timeout — we can drop that
  // stale result instead of flashing a "timed out" error at someone who already
  // moved on.
  const socialFlow = useRef(0);

  const socialSignIn = async (provider: SocialProvider, label: SocialLabel) => {
    const flow = ++socialFlow.current;
    useStore.setState({ authError: null });
    setSocialBusy(provider);
    try {
      await useStore.getState().signInWithProvider(provider);
    } catch (e) {
      if (flow === socialFlow.current) {
        const raw = e instanceof Error ? e.message : String(e);
        useStore.setState({ authError: socialSignInErrorMessage(raw, label, signUpDomains) });
      }
      // else: cancelled or superseded — the user isn't waiting on this anymore.
    } finally {
      if (flow === socialFlow.current) setSocialBusy(null);
    }
  };

  // Stop waiting on the browser and return to the form so the user can retry or
  // sign in with email instead. The abandoned loopback listener harmlessly times
  // out on its own; its late result is never used (cancelProviderSignIn).
  const cancelSocialSignIn = () => {
    socialFlow.current++;
    authManager.cancelProviderSignIn();
    setSocialBusy(null);
    useStore.setState({ authError: null });
  };

  const onManaged = normalizeServerUrl(serverUrl) === normalizeServerUrl(DEFAULT_SERVER_URL);
  const host = serverHost(serverUrl);
  const openServerStep = () => {
    // Empty on the managed server; on a team server, the current address,
    // selected.
    setUrlDraft(onManaged ? "" : host);
    setServerError(null);
    setChecking(null);
    setStep("choose-server");
  };

  // Header copy for the form, by why the card is up.
  let heading: string;
  let lede: string | null;
  let headIcon: "vault" | "brand" | "join" = "brand";
  if (mode === "reset") {
    heading = "Reset your password";
    lede = "We’ll email you a link to set a new one.";
  } else if (invitePrompt) {
    heading = `Join ${invitePrompt.organizationName}`;
    lede = null;
    headIcon = "vault";
  } else if (context?.kind === "sync") {
    // Sign in and sign up are the same step here, so they read the same:
    // one title, one icon, only the first words of the line change.
    heading = context.vaultName ? `Turn on sync for ${context.vaultName}` : "Turn on sync";
    lede = "Notes stay here, backed up to your account.";
    headIcon = "vault";
  } else if (context?.kind === "join") {
    heading = "Join a vault";
    headIcon = "join";
    lede = "Next, you’ll enter your join code.";
  } else if (mode === "sign-in") {
    heading = "Sign in to Baalda";
    lede = connectedHost ? null : "Your vaults on every device, with your team.";
  } else {
    heading = "Create your Baalda account";
    lede = "Your vaults on every device, with your team.";
  }

  const serverLine = (
    <div className="ad-foot">
      <p>
        {mode === "sign-up" ? "New account on " : mode === "reset" ? "Resetting on " : "Signing in to "}
        <span className="ad-host">{host}</span>
        {/* Join with a code keeps the link too: the code is typed after
            sign-in and checked by whichever server this is, so someone on a
            team's own server must be able to get there first (#91). */}
        <span aria-hidden="true" className="ad-dot">·</span>
        <button type="button" className="ad-link" onClick={openServerStep}>
          {onManaged ? "Use a self-hosted server" : "Change"}
        </button>
      </p>
    </div>
  );

  return createPortal(
    <div className="modal-backdrop ad-backdrop" onClick={onClose}>
      <motion.section
        className="ad-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ad-title"
        onClick={(e) => e.stopPropagation()}
        initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1, transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] } }}
      >
        {/* The card's height glides to fit (SmoothHeight). Switching between
            the form and the server step crossfades both in one grid cell;
            switching sign in ⇄ sign up keeps the form and only the height and
            the changed lines move, so nothing flashes. */}
        <SmoothHeight>
        <div className="ob-swap">
        <AnimatePresence initial={false}>
        <motion.div
          key={step}
          className="ad-content"
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1, transition: { duration: 0.2, delay: 0.06 } }}
          exit={reduceMotion ? undefined : { opacity: 0, transition: { duration: 0.12 } }}
        >
        {step === "choose-server" ? (
          // ---- Use your team's server ----
          <form
            className="ad-server"
            onSubmit={(e) => {
              e.preventDefault();
              if (!checking && urlDraft.trim()) void connectTo(urlDraft);
            }}
          >
            <button
              type="button"
              className="ad-back"
              aria-label="Back to sign in"
              onClick={() => {
                checkGen.current++;
                setServerError(null);
                setChecking(null);
                setStep(stepAfterServer());
              }}
            >
              <BackGlyph />
            </button>
            <button type="button" className="ad-close" onClick={onClose} aria-label="Close">
              <CloseGlyph />
            </button>
            <div className="ad-head">
              <span className="ad-tile" aria-hidden="true">
                <ServerGlyph />
              </span>
              <h2 id="ad-title">{onManaged ? "Use your team's server" : "Change server"}</h2>
              <p>
                {onManaged
                  ? "Use the address your admin gave you."
                  : `You’re on ${host}. Accounts don’t carry over.`}
              </p>
            </div>
            <div className={`ad-field ad-field-lg${serverError ? " is-error" : ""}`}>
              <ServerGlyph size={16} />
              {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
              <input
                autoFocus
                ref={(el) => {
                  if (el && !urlSelected.current && !onManaged && urlDraft === host) {
                    urlSelected.current = true;
                    el.select();
                  }
                }}
                aria-label="Server address"
                aria-invalid={serverError ? true : undefined}
                value={urlDraft}
                disabled={checking !== null}
                onChange={(e) => {
                  setUrlDraft(e.target.value);
                  if (serverError) setServerError(null);
                }}
                placeholder="notes.yourcompany.com"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
              />
            </div>
            {checking ? (
              <p className="ad-note">Checking it’s a Baalda server…</p>
            ) : serverError ? (
              <div className="ad-field-error" role="alert">
                <AlertGlyph />
                <span>{serverError}</span>
              </div>
            ) : (
              <p className="ad-note">
                {onManaged
                  ? "Like notes.yourcompany.com"
                  : "Your admin can give you the new one."}
              </p>
            )}
            <button
              type="submit"
              className="ad-primary"
              disabled={checking !== null || urlDraft.trim() === ""}
              aria-busy={checking !== null || undefined}
            >
              {checking ? (
                <>
                  <Spinner size="xs" tone="on-accent" />
                  Checking {checking}
                </>
              ) : serverError ? (
                "Try again"
              ) : (
                "Continue"
              )}
            </button>
            <div className="ad-foot">
              <p>
                {onManaged ? "No server of your own?" : "Leaving your team’s server?"}
                <span aria-hidden="true" className="ad-dot">·</span>
                <button type="button" className="ad-link" onClick={() => void chooseManaged()}>
                  Use {serverHost(DEFAULT_SERVER_URL)}
                </button>
              </p>
            </div>
          </form>
        ) : step === "confirm-link" ? (
          <>
            <button type="button" className="ad-close" onClick={onClose} aria-label="Close">
              <CloseGlyph />
            </button>
            {/* One icon, the address once, two equal buttons (2026-12-20): Baalda's
                own icon for our server, a server tile for anyone else's. */}
            <div className="ad-head">
              {linkIsOurs ? (
                <span className="ad-brand" aria-hidden="true">
                  <img src={appIcon} alt="" draggable={false} />
                </span>
              ) : (
                <span className="ad-tile is-lg" aria-hidden="true">
                  <ServerGlyph size={22} />
                </span>
              )}
              <h2 id="ad-title">Connect to {linkIsOurs ? "Baalda" : serverHost(pendingServerLink ?? serverUrl)}?</h2>
              <p>Your account and notes will be kept there.</p>
            </div>
            {(linkIsOurs || linkAddress.text !== serverHost(pendingServerLink ?? "")) && (
              <div className="ad-addr" title={pendingServerLink ?? ""}>
                {linkAddress.secure ? <LockGlyph /> : <GlobeGlyph />}
                <span>{linkAddress.text}</span>
              </div>
            )}
            {serverError && (
              <div className="ad-field-error" role="alert">
                <AlertGlyph />
                <span>{serverError}</span>
              </div>
            )}
            <div className="ad-row is-confirm">
              <button
                type="button"
                className="ad-secondary"
                onClick={() => {
                  useStore.getState().clearServerLink();
                  dropInviteForOtherServer(serverUrl);
                  setServerError(null);
                  setStep(stepAfterServer());
                }}
              >
                Not now
              </button>
              <AsyncButton type="button" className="ad-primary" onClick={() => connectTo(pendingServerLink ?? "")}>
                Connect
              </AsyncButton>
            </div>
          </>
        ) : (
          <>
            <button type="button" className="ad-close" onClick={onClose} aria-label="Close">
              <CloseGlyph />
            </button>
            <div className="ad-head">
              {headIcon === "brand" ? (
                // Plain sign in / sign up: the Baalda app icon.
                <span className="ad-brand" aria-hidden="true">
                  <img src={appIcon} alt="" draggable={false} />
                </span>
              ) : (
                <span className={`ad-tile${tile && headIcon === "vault" ? " is-vault" : ""}`} aria-hidden="true">
                  {headIcon === "join" ? (
                    <JoinCodeGlyph />
                  ) : tile ? (
                    <VaultTile identity={tile.identity} name={tile.name} />
                  ) : (
                    <VaultGlyph />
                  )}
                  {((context?.kind === "sync" && !invitePrompt) || headIcon === "join") && (
                    <span className="ad-tile-badge">{headIcon === "join" ? <EnterBadge /> : <SyncBadge />}</span>
                  )}
                </span>
              )}
              <h2 id="ad-title">{heading}</h2>
              {lede && <p>{lede}</p>}
              {invitePrompt && mode !== "reset" && (
                <p>
                  <strong>{invitePrompt.inviterName ?? "A teammate"}</strong> invited you to join{" "}
                  <strong>{invitePrompt.organizationName}</strong>. {passwordSignUp ? "Sign in or create an account" : "Sign in"} with{" "}
                  <strong>{invitePrompt.email}</strong> to accept.
                </p>
              )}
              {connectedHost && mode !== "reset" && (
                <span className="ad-chip">
                  <CheckGlyph />
                  Connected to {connectedHost}
                </span>
              )}
            </div>

            {mode !== "reset" && socialButtons.length > 0 && (
              <>
                <div className="ad-socials">
                  {socialButtons.map(({ id, label, Glyph }) => (
                    <button
                      key={id}
                      type="button"
                      className="ad-google"
                      onClick={() => void socialSignIn(id, label)}
                      disabled={busy || socialBusy != null}
                      aria-busy={socialBusy === id}
                      // OpenAI asks every Sign in with ChatGPT button to carry this.
                      data-oai-siwc-button={id === "chatgpt" ? "" : undefined}
                    >
                      <Glyph />
                      <span>{socialBusy === id ? "Waiting for your browser…" : `Continue with ${label}`}</span>
                      {socialBusy === id && <Spinner size="xs" tone="neutral" />}
                    </button>
                  ))}
                </div>
                {socialBusy != null && (
                  <p className="ad-center-note">
                    <button type="button" className="ad-link" onClick={cancelSocialSignIn}>
                      Cancel
                    </button>
                  </p>
                )}
                {!passwordSignUp && socialBusy == null && (
                  <p className="ad-center-note">
                    New here? Use{" "}
                    {socialButtons.length === 1 ? `Continue with ${socialButtons[0].label}` : "one of the buttons above"}.
                  </p>
                )}
                <div className="ad-divider">
                  <span />
                  or
                  <span />
                </div>
              </>
            )}

            {mode === "reset" ? (
              resetSent ? (
                <div className="ad-reset-done">
                  <p>
                    Reset link sent to <strong>{resetSent}</strong>. Check your inbox (and spam). The link is valid
                    for one hour. Setting a new password there brings you back here to sign in.
                  </p>
                  <button type="button" className="ad-link" onClick={backToSignIn}>
                    Back to sign in
                  </button>
                </div>
              ) : (
                <form
                  className="ad-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void requestReset();
                  }}
                >
                  <div className="ad-field">
                    <input
                      type="email"
                      placeholder="Email"
                      aria-label="Email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      autoFocus
                      required
                    />
                  </div>
                  <AsyncButton
                    type="button"
                    className="ad-primary"
                    disabled={email.trim() === ""}
                    onClick={requestReset}
                  >
                    Email me a reset link
                  </AsyncButton>
                  <p className="ad-center-note">
                    <button type="button" className="ad-link" onClick={backToSignIn}>
                      Back to sign in
                    </button>
                  </p>
                </form>
              )
            ) : (
              <form onSubmit={submit} className="ad-form">
                <div className="ad-fields">
                  {mode === "sign-up" && (
                    <div className="ad-field">
                      <input
                        placeholder="Name"
                        aria-label="Name"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoComplete="name"
                        autoFocus
                        required
                      />
                    </div>
                  )}
                  <div className="ad-field">
                    <input
                      type="email"
                      placeholder="Email"
                      aria-label="Email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      autoFocus={mode === "sign-in"}
                      ref={emailInput}
                      required
                    />
                  </div>
                  {mode === "sign-up" && signUpDomainsHint(signUpDomains) && (
                    <p className="ad-hint">{signUpDomainsHint(signUpDomains)}</p>
                  )}
                  <div className="ad-field">
                    <input
                      type={showPassword ? "text" : "password"}
                      placeholder="Password"
                      aria-label="Password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
                      minLength={mode === "sign-up" ? 8 : undefined}
                      required
                    />
                    <button
                      type="button"
                      className="ad-eye"
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      <EyeGlyph off={showPassword} />
                    </button>
                  </div>
                </div>
                {mode === "sign-up" && <p className="ad-hint">Password: at least 8 characters</p>}
                {signInLocked && (
                  <div className="ad-error" role="alert">
                    {throttleMessage(lockSeconds)}
                  </div>
                )}
                <div className="ad-options">
                  <label className="ad-check">
                    <input
                      type="checkbox"
                      checked={rememberPassword}
                      onChange={(e) => void toggleRememberPassword(e.target.checked)}
                    />
                    <span className="ad-box" aria-hidden="true">
                      {rememberPassword && <CheckGlyph />}
                    </span>
                    Remember password
                  </label>
                  {mode === "sign-in" && resetAvailable && (
                    <button
                      type="button"
                      className="ad-link"
                      onClick={() => {
                        setResetError(null);
                        setResetSent(null);
                        setMode("reset");
                      }}
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <button
                  className="ad-primary"
                  type="submit"
                  disabled={busy || socialBusy != null || signInLocked}
                  aria-busy={busy || undefined}
                >
                  {busy && <Spinner size="xs" tone="on-accent" />}
                  {mode === "sign-in" ? "Sign in" : "Create account"}
                </button>
              </form>
            )}
            {resetError && <div className="ad-error">{resetError}</div>}
            {invitePrompt &&
              mode !== "reset" &&
              email.trim() !== "" &&
              email.trim().toLowerCase() !== invitePrompt.email.toLowerCase() && (
                <p className="ad-center-note">
                  This invitation was sent to {invitePrompt.email}. Use that address, or it can't be accepted.
                </p>
              )}
            {rememberError && (
              <div className="ad-error" role="alert">
                {rememberError}
                {authStatus === "signed-in" && (
                  <button type="button" className="ad-link" onClick={() => setRememberError(null)}>
                    Continue
                  </button>
                )}
              </div>
            )}
            {mode !== "reset" && authError && !signInLocked && (() => {
              const copy = mode === "sign-in"
                ? signInErrorCopy(authError, {
                    socialLabels,
                    attempts: failedSignIns[email.trim().toLowerCase()] ?? 0,
                  })
                : { message: signUpErrorMessage(authError, signUpDomains), hint: null };
              return (
                <div className="ad-error" role="alert">
                  {copy.message}
                  {copy.hint && <span className="ad-error-hint">{copy.hint}</span>}
                </div>
              );
            })()}
            {authError != null && mode === "sign-up" && /already exists/i.test(authError) && (
              <p className="ad-center-note">
                An account with this email already exists.{" "}
                <button
                  type="button"
                  className="ad-link"
                  onClick={() => {
                    useStore.setState({ authError: null });
                    setMode("sign-in");
                  }}
                >
                  Sign in instead
                </button>
                {resetAvailable && (
                  <>
                    {" "}or{" "}
                    <button
                      type="button"
                      className="ad-link"
                      onClick={() => {
                        useStore.setState({ authError: null });
                        setResetError(null);
                        setResetSent(null);
                        setMode("reset");
                      }}
                    >
                      reset your password
                    </button>
                  </>
                )}
                .
              </p>
            )}
            {mode !== "reset" && passwordSignUp && (
              <p className="ad-switch">
                {mode === "sign-in"
                  ? connectedHost || !onManaged
                    ? "New to this server? "
                    : "New to Baalda? "
                  : "Already have an account? "}
                <button
                  type="button"
                  className="ad-link ad-strong"
                  onClick={() => {
                    useStore.setState({ authError: null });
                    // The email box is already there when it flips to sign in,
                    // so its autoFocus doesn't run again: focus stayed on this link.
                    if (mode === "sign-up") focusEmailNext.current = true;
                    setMode(mode === "sign-in" ? "sign-up" : "sign-in");
                  }}
                >
                  {mode === "sign-in" ? "Create account" : "Sign in"}
                </button>
              </p>
            )}
            {serverLine}
          </>
        )}
        </motion.div>
        </AnimatePresence>
        </div>
        </SmoothHeight>
      </motion.section>
    </div>,
    document.body,
  );
}
