import { useEffect, useState } from "react";
import type { OAuthConsentRequest } from "../lib/api";
import { authManager } from "../lib/auth/authManager";
import { consentKeyHeader, linkMatchesServer } from "../lib/oauthConsentLink";
import { toast } from "../lib/toast";
import { orgOfVault } from "../lib/vaultKeys/forget";
import { isServerHeldVault } from "../lib/vaultKeys/runtime";
import { useStore } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";

/**
 * Finishes a claude.ai / ChatGPT connection to a keyed vault (W3, security
 * rule 2), raised by a `baalda://oauth-consent` link from the server's consent
 * page. Reads the request from the signed-in server, asks the person, and only
 * on their click presents the vault key. The browser page then continues on
 * its own.
 */
export function OAuthConsentHost() {
  const link = useStore((s) => s.oauthConsentLink);
  const serverUrl = useStore((s) => s.serverUrl);
  const signedIn = useStore((s) => s.authStatus === "signed-in");
  const [request, setRequest] = useState<OAuthConsentRequest | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRequest(null);
    setError(null);
    if (!link) return;
    if (!signedIn) {
      setError("Sign in to Baalda, then start the connection again.");
      return;
    }
    if (!linkMatchesServer(link, serverUrl)) {
      setError("This connection request is for another Baalda server than the one this app is using.");
      return;
    }
    let live = true;
    authManager.api
      .getOAuthConsent(link.id)
      .then((r) => live && setRequest(r))
      .catch(() => live && setError("This connection request expired or belongs to another account. Start it again."));
    return () => {
      live = false;
    };
  }, [link, serverUrl, signedIn]);

  if (!link) return null;
  const close = () => useStore.getState().clearOAuthConsent();

  if (error) {
    return (
      <ConfirmDialog title="Can't finish connecting" confirmLabel="OK" tone="accent" onConfirm={close} onCancel={close}>
        <p>{error}</p>
      </ConfirmDialog>
    );
  }
  if (!request) return null;

  const allow = async () => {
    const userId = useStore.getState().session?.user.id ?? "";
    const base = authManager.api.getBaseUrl();
    const header = await consentKeyHeader(
      request.vaultIds,
      authManager.api,
      (id) => {
        const org = orgOfVault(base, userId, id);
        return org !== null && org !== request.organizationId;
      },
      isServerHeldVault,
    );
    if (header === null) {
      toast(`This computer doesn't have the key for ${request.vaultName || "this vault"} yet.`, "error");
      return;
    }
    await authManager.api.completeOAuthConsent(request.id, header);
    toast(`${request.app} is connected to ${request.vaultName || "your vault"}.`, "success");
    close();
  };

  return (
    <ConfirmDialog
      title={`Connect ${request.app}?`}
      confirmLabel="Allow access"
      tone="accent"
      onConfirm={allow}
      onCancel={close}
    >
      <ConsentPromptBody request={request} />
    </ConfirmDialog>
  );
}

/**
 * What the person is agreeing to. The app name is whatever the connector's
 * registrant typed (anyone can register a client called "Claude"), so the
 * place it sends people back to is shown beside it.
 */
export function ConsentPromptBody({ request }: { request: OAuthConsentRequest }) {
  const hosts = (Array.isArray(request.redirectHosts) ? request.redirectHosts : [])
    .filter((h): h is string => typeof h === "string" && h.length > 0)
    .slice(0, 5);
  return (
    <>
      <p>
        {request.app} wants to read and edit notes in <b>{request.vaultName || "your vault"}</b>, within your
        existing permissions. It keeps working when this computer is off.
      </p>
      {hosts.length > 0 ? (
        <p>
          It returns you to <b>{hosts.join(", ")}</b>. Allow only if you started this connection there yourself.
        </p>
      ) : (
        <p>Allow only if you started this connection yourself, just now.</p>
      )}
    </>
  );
}
