// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type { PubSub } from "./pubsub.js";

/**
 * Closing note sockets when access goes (a share removed, a member removed, a
 * doc evicted) has to reach every server instance, like a sign-out: each one
 * closes its own. Done only locally, a socket open on another instance kept
 * its access until it disconnected by itself.
 */
export const KICK_TOPIC = "sync-kick";

interface Kick {
  from: string;
  k: "doc" | "evict" | "user" | "vault";
  vaultId: string;
  docId?: string;
  userId?: string;
}

export interface LocalKicks {
  doc(vaultId: string, docId: string): void;
  evict(vaultId: string, docId: string): Promise<void>;
  user(vaultId: string, userId: string): void;
  /** Every note socket of the vault. */
  vault(vaultId: string): void;
}

/** Kicks that run here at once, then on every other instance. */
export async function createKickFanout(
  pubsub: PubSub,
  local: LocalKicks,
  onError: (err: unknown) => void = (err) => console.error("[sync] closing connections failed:", err),
): Promise<LocalKicks> {
  const instanceId = randomUUID();
  await pubsub.subscribe(KICK_TOPIC, (payload) => {
    try {
      const kick = JSON.parse(new TextDecoder().decode(payload)) as Kick;
      if (kick.from === instanceId || typeof kick.vaultId !== "string") return; // ours: already done
      if (kick.k === "doc" && kick.docId) local.doc(kick.vaultId, kick.docId);
      else if (kick.k === "evict" && kick.docId) void local.evict(kick.vaultId, kick.docId).catch(onError);
      else if (kick.k === "user" && kick.userId) local.user(kick.vaultId, kick.userId);
      else if (kick.k === "vault") local.vault(kick.vaultId);
    } catch (err) {
      onError(err);
    }
  });
  const send = (kick: Omit<Kick, "from">) => {
    void pubsub.publish(KICK_TOPIC, new TextEncoder().encode(JSON.stringify({ ...kick, from: instanceId }))).catch(onError);
  };
  return {
    doc(vaultId, docId) {
      local.doc(vaultId, docId);
      send({ k: "doc", vaultId, docId });
    },
    async evict(vaultId, docId) {
      await local.evict(vaultId, docId);
      send({ k: "evict", vaultId, docId });
    },
    user(vaultId, userId) {
      local.user(vaultId, userId);
      send({ k: "user", vaultId, userId });
    },
    vault(vaultId) {
      local.vault(vaultId);
      send({ k: "vault", vaultId });
    },
  };
}
