// SPDX-License-Identifier: Apache-2.0
// The guide "Set up with your AI" sends the AI to. The server names it in
// `GET /health` (its AI_SETUP_URL setting), so it can move without a new app;
// until the server answers, or when it can't be reached, the default is used.

import { useEffect, useState } from "react";
import { authManager } from "./auth/authManager";
import { trustedGuideUrl } from "./serverFeatures";
import { useStore } from "../store";

export const DEFAULT_AI_SETUP_URL = "https://baalda.com/skills/setup.md";

const known = new Map<string, string>();
const asking = new Map<string, Promise<string>>();

function ask(serverUrl: string): Promise<string> {
  const hit = asking.get(serverUrl);
  if (hit) return hit;
  const p = authManager.api
    .getHealth(serverUrl)
    .then((h) => {
      const url = trustedGuideUrl(serverUrl, h?.aiSetupUrl, DEFAULT_AI_SETUP_URL);
      known.set(serverUrl, url);
      return url;
    })
    .catch(() => DEFAULT_AI_SETUP_URL)
    .finally(() => asking.delete(serverUrl));
  asking.set(serverUrl, p);
  return p;
}

/** The setup guide's address for the server this app talks to. */
export function useAiSetupUrl(): string {
  const serverUrl = useStore((s) => s.serverUrl);
  const [url, setUrl] = useState(() => (serverUrl && known.get(serverUrl)) || DEFAULT_AI_SETUP_URL);
  useEffect(() => {
    if (!serverUrl) return;
    let live = true;
    const cached = known.get(serverUrl);
    if (cached) setUrl(cached);
    else void ask(serverUrl).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [serverUrl]);
  return url;
}
