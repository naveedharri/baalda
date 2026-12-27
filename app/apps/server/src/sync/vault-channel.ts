import { accountName } from "./account-name.js";
import { upgradePath } from "./http-upgrade.js";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { config } from "../config.js";
import { type PubSub, vaultTopic } from "./pubsub.js";
import { decodeUserEvent, MESSAGES_CAP, TRANSFERS_CAP, VAULT_LIST_CAP, USER_EVENTS_CAP, userTopic } from "./user-events.js";
import { verifyVaultToken } from "../tokens/vault-token.js";
import { mintedByLiveCredential } from "../tokens/credential-live.js";
import { addressGroup, clientAddressFrom } from "../http/client-address.js";
import { listDeletedReadableDocsInVault, listReadableDocsInVault, type SharedVaultReads } from "../permissions/vault-docs.js";
import { bumpVaultSetGeneration, bumpVaultSetGenerationHere } from "../permissions/set-builds.js";
import { Admission, type Release } from "../http/admission.js";
import { HELLO_PEEK_BYTES, HelloPeek, tokenInHead } from "./hello-peek.js";
import { anyEditedSinceCreated, freshStateVectors, listEmptyDocs, loadDocDiff, rankEmptyIds, relationToCached } from "../yjs/persistence.js";
import { deletedNotesAmong } from "../trash/access.js";
import { EDIT_STAMPS_MAX, loadEditStamps } from "./edit-stamps.js";
import { appearanceFor } from "../appearance/visible.js";
import { orgRole } from "../permissions/lookup.js";
import { pool } from "../db/pool.js";
import { vaultKeysEnabled } from "../crypto/config.js";
import { kickVaultBackfill } from "../crypto/backfill.js";
import { vaultKeyCache } from "../crypto/key-cache.js";
import { CLOSE_KEY_REQUIRED, KEY_REQUIRED_CODE, decodeVk, loadVkCheck } from "../crypto/transport.js";
import { verifyVk } from "../crypto/vk-check.js";
import { keyVaultSoon, serverVaultKey } from "../crypto/server-keys.js";
import type { DocCrypto } from "../crypto/doc-crypto.js";
import { observeCount } from "../metrics/sync-metrics.js";
import {
  parseHello,
  parsePresence,
  encodeWsUpdate,
  encodePubsubUpdate,
  encodePubsubAclChanged,
  encodePubsubRegistryChanged,
  encodePubsubMetaChanged,
  encodePubsubActivityChanged,
  encodePubsubMemberJoined,
  encodePubsubOrgChanged,
  encodePubsubAppearanceChanged,
  encodePubsubSkillsChanged,
  encodePubsubSyncRulesChanged,
  encodePubsubMessagesChanged,
  MESSAGES_TOPIC,
  PS_MESSAGES_CHANGED,
  type AppearanceChange,
  type OrgChange,
  encodePubsubRejected,
  encodePubsubBrake,
  encodePubsubPresence,
  encodePubsubPresenceQuery,
  encodePubsubVoice,
  encodeVoiceFrame,
  decodePubsub,
  encodePubsubMemberRemoved,
  type MemberRemovedReason,
  decodeVoiceFrame,
  VOICE_FRAME,
  VOICE_RATE_BYTES_PER_SEC,
  type ServerControl,
  type PresenceFrame,
} from "./vault-protocol.js";
import { vaultChannelMaxPayload } from "./ws-limits.js";

/**
 * Vault replication channel (spec 05 §3.1) — a **stateless relay**. It never
 * instantiates a Y.Doc: backfill reads Postgres (`loadDocDiff`) and live fanout
 * forwards opaque bytes. Server memory stays bounded by docs being *edited*
 * (Hocuspocus), not docs that exist.
 *
 * One WebSocket per client per vault. On connect the client sends a `hello`
 * with its per-doc state-vector manifest; the server streams only the missing
 * ops for docs the user may read (prioritised, bounded concurrency), then
 * `ready`. After that it's push: every `onChange` publishes to the vault's
 * PubSub topic and the relay forwards it to subscribers whose ACL set contains
 * the doc. Injectable deps keep it unit-testable without a socket.
 *
 * **Outbound backpressure.** A client whose `hello` carries an empty manifest
 * (the desktop's `svCache` is in-memory, so that's every app launch) asks for
 * the FULL state of every readable doc — far more than any link drains while we
 * frame it. The server therefore frames only what the socket has room for:
 * `VaultConnection` keeps NO userland queue, so `ws.bufferedAmount` is the whole
 * per-connection footprint, and every producer (backfill, ACL top-up, resync)
 * parks on that number *before* it reads a doc out of Postgres. Nothing is ever
 * deferred outside the socket, so `ws`'s single per-socket FIFO gives global
 * ordering for free — a control frame can never overtake a data frame queued
 * before it, and `ready` can never overtake the backfill it terminates.
 *
 * **Liveness.** One shared ping/pong sweep per channel (see `startHeartbeat`)
 * reaps peers that vanished without FIN/RST; a blocked connection additionally
 * watches bytes actually leaving its socket and terminates only a peer that
 * moves none at all for `vaultSendStallMs`.
 */
export interface VaultChannelDeps {
  pubsub: PubSub;
  /** How many hellos are answered at once (default {@link HELLO_SLOTS}). */
  helloGate?: Admission;
  listReadableDocs?: typeof listReadableDocsInVault;
  loadDiff?: typeof loadDocDiff;
  /** Batched cached-vector lookup for the connect backfill (default: none when `loadDiff` is injected). */
  freshVectors?: typeof freshStateVectors | null;
  /** Which readable docs hold no server content — reported on `ready`. */
  listEmpty?: typeof listEmptyDocs;
  /** Whether any of a client's own new docs was edited since it was created. */
  anyEdited?: typeof anyEditedSinceCreated;
  /** Which of the client's held ids are soft-deleted — `ready.tombstones`. */
  listDeletedAmong?: typeof deletedNotesAmong;
  /** The deleted docs this member could read — the only ones named as deleted on `ready`. */
  listDeletedReadable?: typeof listDeletedReadableDocsInVault;
  verifyToken?: typeof verifyVaultToken;
  /** The "last edited by" lines a meta frame carries (default: none when
   *  `listReadableDocs` is injected; the frame then goes without them). */
  loadEditStamps?: typeof loadEditStamps | null;
  /** Who signed the token at the start of a hello, before the rest is read
   *  (default: its signature; none when `verifyToken` is injected). */
  identifyToken?: ((token: string) => Promise<{ userId: string }>) | null;
  backfillConcurrency?: number;
  /** Per-connection outbound cap in bytes (default `config.vaultSendCapBytes`). */
  sendCapBytes?: number;
  /** Zero-drain window before a blocked connection is terminated (ms). */
  sendStallMs?: number;
  /** Sampling period for a blocked connection (ms). */
  sendPollMs?: number;
  /** Heartbeat period for {@link VaultChannel.startHeartbeat} (ms). */
  heartbeatMs?: number;
  /** Coalescing window for `registry` broadcasts (ms; 0 disables). */
  registryCoalesceMs?: number;
  /**
   * Is this user's content in this vault held by the shrink burst brake right
   * now (on THIS process)? Asked once per connection after `ready`, so a client
   * that (re)connects during a hold is told why its writes are not landing.
   * Unbound: never held.
   */
  brakeState?: (userId: string, vaultId: string) => { until: number; count: number } | null;
  /**
   * Record that this member was active in this vault (Members page "last
   * active"). Called once per authenticated hello, fire-and-forget; the
   * implementation throttles and never throws. Unbound: nothing is recorded.
   */
  noteLastSeen?: (userId: string, vaultId: string) => void;
}

/** Default coalescing window for structural-change broadcasts (ms). A reconcile
 *  creates one row per folder/note, each firing `onRegistryChanged`; folding them
 *  into one frame per window is the difference between ~1,100 broadcasts (and
 *  ~1,100 per-subscriber ACL recomputes) and a handful. */
/**
 * Close codes this channel sends, in the 4000-4999 application range.
 *
 * `UNAUTHORIZED` is fatal — the client must stop retrying, the way it already
 * stops on an HTTP 403 from the token mint. `PROTOCOL` covers a client that did
 * not speak `hello` correctly or whose ACL could not be resolved; those are also
 * not worth an immediate retry, but they are not a credential problem.
 * Mirrored in `desktop/src/lib/sync/vaultSyncEngine.ts` as `WS_CLOSE_*`.
 */
export const WS_CLOSE_UNAUTHORIZED = 4401;

/**
 * The vault token, and that its holder is STILL a member of the vault. A token
 * lives up to 10 minutes and removal closes only the sockets open at that
 * moment, so without this a removed member could open a fresh channel with a
 * token minted just before, and keep it (voice, roster and settings frames).
 */
export async function verifyVaultMember(
  token: string,
): Promise<{ userId: string; vaultId: string; recheck: () => Promise<boolean> }> {
  const claims = await verifyVaultToken(token);
  if (!(await isVaultMember(claims))) throw new Error("not a member of this vault");
  // Nor with a token kept from before its sign-in was ended ("Sign it out").
  if (!(await mintedByLiveCredential(claims, pool))) throw new Error("this sign-in has ended");
  return {
    userId: claims.userId,
    vaultId: claims.vaultId,
    recheck: async () => (await isVaultMember(claims)) && (await mintedByLiveCredential(claims, pool)),
  };
}

async function isVaultMember(claims: { userId: string; vaultId: string }): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM vaults v
       JOIN member m ON m."organizationId" = v.organization_id AND m."userId" = $2
      WHERE v.id = $1`,
    [claims.vaultId, claims.userId],
  );
  return rows.length > 0;
}
export { isPrivateAddress } from "../http/client-address.js";

/** Live updates held per connection while its first ACL read is in flight. */
export const PRE_ACL_UPDATES_MAX = 256;
/** Waits before asking again for a readable set that could not be read. */
export const ACL_RETRY_MS = [250, 1_000, 3_000, 8_000];
export const WS_CLOSE_PROTOCOL = 4400;

export const REGISTRY_COALESCE_MS = 120;

/** Most stamped note ids one meta frame names; a window past it goes to everyone. */
export const META_IDS_MAX = 500;

/** Most docs one `ready.behind` names — the same bound `ready.empty` uses. */
export const BEHIND_CAP = 2000;

/**
 * Most docs one `ready.revoked` names.
 *
 * The list is already bounded by what the CLIENT says it holds — the manifest's
 * notes plus `hello.files`' tree binaries — so this cap is about frame size, not
 * about the size of the vault. A member of a private-by-default vault with
 * 10,000 docs they never had is named zero of them.
 *
 * Notes and files share the one budget deliberately: they are one namespace to
 * `effectivePermission` and one list to the client, and giving binaries their
 * own allowance would let a vault of PDFs push its notes out of the frame.
 */
export const REVOKED_CAP = 2000;

/** Most ids one `ready.tombstones` names; `tombstonesTruncated` says more exist. */
export const TOMBSTONES_CAP = 2000;

/** Most ids one `ready.covered` names; `coveredTruncated` says more exist. */
export const COVERED_CAP = 2000;

/** Presence frames one connection may send at once, and per second after that.
 *  The app sends one when the open note or line changes. */
export const PRESENCE_BURST = 30;
const PRESENCE_PER_SEC = 10;

export class VaultChannel {
  private readonly pubsub: PubSub;
  private readonly listReadableDocs: typeof listReadableDocsInVault;
  private readonly loadDiff: typeof loadDocDiff;
  private readonly freshVectors: typeof freshStateVectors | null;
  private readonly listEmpty: typeof listEmptyDocs;
  private readonly anyEdited: typeof anyEditedSinceCreated;
  private readonly listDeletedAmong: typeof deletedNotesAmong;
  private readonly loadEditStamps: typeof loadEditStamps | null;
  private readonly listDeletedReadable: typeof listDeletedReadableDocsInVault;
  private readonly verifyToken: typeof verifyVaultToken;
  private readonly accountName: typeof accountName | null;
  private readonly identifyToken: ((token: string) => Promise<{ userId: string }>) | null;
  /** Bytes of large hellos held right now, all connections ({@link HELLO_BYTES_MAX}). */
  private readonly helloBytes = { held: 0 };
  private readonly concurrency: number;
  /** Hellos answered at once, per instance ({@link HELLO_SLOTS}). */
  private readonly helloGate: Admission;
  private readonly sendCapBytes: number;
  private readonly sendStallMs: number;
  private readonly sendPollMs: number;
  private readonly heartbeatMs: number;
  private readonly brakeState: VaultChannelDeps["brakeState"];
  private readonly noteLastSeen: VaultChannelDeps["noteLastSeen"];
  /** Live connections, so the shared heartbeat has something to sweep. Entries
   *  remove themselves from `cleanup()`, i.e. on close/terminate/failure. */
  private readonly connections = new Set<VaultConnection>();
  /** Connections per address that have not sent their hello yet. */
  private readonly preHello = new Map<string, number>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly registryCoalesceMs: number;
  /** Pending structural-change broadcasts, per vault: the timer that will fire
   *  and the set of client origins whose writes are folded into it. */
  private readonly pendingRegistry = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; origins: Set<string>; anonymous: boolean }
  >();
  /** Pending last-edited-stamp and Activity broadcasts, per vault. Same
   *  coalescing window as the registry: a returning device pushing 40 notes
   *  stamps 40 rows inside a second, and that is one announcement. */
  private readonly pendingMeta = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; docIds: Set<string>; anonymous: boolean }
  >();
  private readonly pendingActivity = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * One memo per delivered pubsub message. Both pubsub implementations hand the
   * SAME payload object to every local handler of a topic, synchronously, so
   * every socket refreshing its readable set for one `acl-changed` /
   * `registry-changed` finds the memo the first one made. Every read in it
   * started after that message arrived, i.e. after the change it announces was
   * committed, so no socket can be served a set older than its own trigger. A
   * new message is a new object and a new memo: nothing outlives the event.
   */
  private readonly readsByMessage = new WeakMap<object, SharedVaultReads>();

  constructor(deps: VaultChannelDeps) {
    this.pubsub = deps.pubsub;
    this.listReadableDocs = deps.listReadableDocs ?? listReadableDocsInVault;
    this.loadDiff = deps.loadDiff ?? loadDocDiff;
    // An injected `loadDiff` is the whole truth for its test: no batched read beside it.
    this.freshVectors = deps.freshVectors ?? (deps.loadDiff ? null : freshStateVectors);
    this.listEmpty = deps.listEmpty ?? listEmptyDocs;
    this.anyEdited = deps.anyEdited ?? anyEditedSinceCreated;
    this.listDeletedAmong = deps.listDeletedAmong ?? deletedNotesAmong;
    this.listDeletedReadable = deps.listDeletedReadable ?? listDeletedReadableDocsInVault;
    this.loadEditStamps = deps.loadEditStamps ?? (deps.listReadableDocs ? null : loadEditStamps);
    this.verifyToken = deps.verifyToken ?? verifyVaultMember;
    this.accountName = deps.verifyToken ? null : accountName;
    this.identifyToken = deps.identifyToken ?? (deps.verifyToken ? null : verifyVaultToken);
    this.concurrency = deps.backfillConcurrency ?? config.backfillConcurrency;
    this.helloGate = deps.helloGate ?? new Admission(HELLO_SLOTS, HELLO_QUEUE_MAX, HELLO_WAIT_MS, HELLO_PER_USER);
    this.sendCapBytes = deps.sendCapBytes ?? config.vaultSendCapBytes;
    this.sendStallMs = deps.sendStallMs ?? config.vaultSendStallMs;
    this.sendPollMs = deps.sendPollMs ?? config.vaultSendPollMs;
    this.heartbeatMs = deps.heartbeatMs ?? config.vaultHeartbeatMs;
    this.registryCoalesceMs = deps.registryCoalesceMs ?? REGISTRY_COALESCE_MS;
    this.brakeState = deps.brakeState;
    this.noteLastSeen = deps.noteLastSeen;
  }

  /** Fan an incremental doc update out to the vault's subscribers (any instance). */
  async publishDocUpdate(vaultId: string, docId: string, update: Uint8Array): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubUpdate(docId, update));
  }

  /** Signal that shares changed in a vault; subscribers re-evaluate their ACL set. */
  async publishAclChanged(vaultId: string, users: readonly string[] = []): Promise<void> {
    // Before anyone hears it (`permissions/set-builds.ts`).
    bumpVaultSetGeneration(vaultId);
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubAclChanged(users));
  }

  /**
   * Signal that the folder/note structure changed in a vault (create/rename/
   * move/delete); subscribers re-pull the registry to update their local tree.
   *
   * Coalesced per vault over `registryCoalesceMs`: a reconcile fires this once
   * per created row, and every broadcast makes every subscriber recompute its
   * readable-doc set. `originId` (the writing client's `x-baalda-origin`) rides
   * along so the author of the change isn't told to re-pull its own writes; a
   * window that mixes several origins — or any change of unknown origin — is
   * broadcast to everyone.
   */
  async publishRegistryChanged(vaultId: string, originId?: string | null): Promise<void> {
    // At the change, not when the coalesced broadcast goes out.
    bumpVaultSetGeneration(vaultId);
    if (this.registryCoalesceMs <= 0) {
      await this.pubsub.publish(
        vaultTopic(vaultId),
        encodePubsubRegistryChanged(originId ? [originId] : []),
      );
      return;
    }
    const pending = this.pendingRegistry.get(vaultId);
    if (pending) {
      // Fold into the window already open — no extra timer, no extra broadcast.
      if (originId) pending.origins.add(originId);
      else pending.anonymous = true;
      return;
    }
    const entry = {
      timer: setTimeout(() => this.flushRegistry(vaultId), this.registryCoalesceMs),
      origins: new Set<string>(originId ? [originId] : []),
      anonymous: !originId,
    };
    entry.timer.unref?.();
    this.pendingRegistry.set(vaultId, entry);
  }

  private flushRegistry(vaultId: string): void {
    const entry = this.pendingRegistry.get(vaultId);
    if (!entry) return;
    this.pendingRegistry.delete(vaultId);
    // Any anonymous contributor means we can't attribute the whole window, so
    // send an empty origin list and let every subscriber re-pull.
    const origins = entry.anonymous ? [] : [...entry.origins];
    void this.pubsub
      .publish(vaultTopic(vaultId), encodePubsubRegistryChanged(origins))
      .catch((err) => console.error("Vault channel registry publish failed:", err));
  }

  /**
   * Signal that only "last edited by" stamps changed in a vault (#262).
   *
   * This used to ride `publishRegistryChanged` with a null origin, which made
   * every subscriber — the editor's own app included — recompute its readable
   * set AND re-pull the whole registry for a change that moves no row and grants
   * nothing. A returning device pushing its notes one connection at a time
   * stamped each one, so every doc connect was followed by a full
   * `/api/folders` + `/api/notes` pull on every open app in the vault. Now the
   * readable set is left alone and the client is told it may fold the stamp into
   * a throttled pull.
   */
  async publishMetaChanged(vaultId: string, docIds?: string[]): Promise<void> {
    // The stamped notes ride along so a connection that reads none of them is
    // not sent a frame (it answered with a whole notes listing that could not
    // change). A window that folds in any announcement without ids, or more ids
    // than one frame should carry, goes to everyone, as before.
    const named = docIds && docIds.length > 0 ? docIds : null;
    if (this.registryCoalesceMs <= 0) {
      this.sendMeta(vaultId, named ?? []);
      return;
    }
    const pending = this.pendingMeta.get(vaultId);
    if (pending) {
      if (!named) pending.anonymous = true;
      else if (!pending.anonymous) {
        for (const id of named) pending.docIds.add(id);
        if (pending.docIds.size > META_IDS_MAX) pending.anonymous = true;
      }
      return;
    }
    const entry = {
      timer: setTimeout(() => this.flushMeta(vaultId), this.registryCoalesceMs),
      docIds: new Set<string>(named ?? []),
      anonymous: !named || named.length > META_IDS_MAX,
    };
    entry.timer.unref?.();
    this.pendingMeta.set(vaultId, entry);
  }

  private flushMeta(vaultId: string): void {
    const entry = this.pendingMeta.get(vaultId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pendingMeta.delete(vaultId);
    this.sendMeta(vaultId, entry.anonymous ? [] : [...entry.docIds]);
  }

  private sendMeta(vaultId: string, docIds: string[]): void {
    void this.pubsub
      .publish(vaultTopic(vaultId), encodePubsubMetaChanged(docIds))
      .catch((err) => console.error("Vault channel publish failed:", err));
  }

  /**
   * Signal that the vault's trash or shrink-event listings changed (#260): a
   * soft delete, restore or purge, or a `pre-shrink` version. Subscribers
   * refetch the Activity feed on this instead of polling it every minute.
   */
  async publishActivityChanged(vaultId: string): Promise<void> {
    this.publishCoalesced(this.pendingActivity, vaultId, encodePubsubActivityChanged);
  }

  private publishCoalesced(
    pending: Map<string, ReturnType<typeof setTimeout>>,
    vaultId: string,
    encode: () => Uint8Array,
  ): void {
    const send = () =>
      void this.pubsub
        .publish(vaultTopic(vaultId), encode())
        .catch((err) => console.error("Vault channel publish failed:", err));
    if (this.registryCoalesceMs <= 0) {
      send();
      return;
    }
    if (pending.has(vaultId)) return; // folds into the window already open
    const timer = setTimeout(() => {
      pending.delete(vaultId);
      send();
    }, this.registryCoalesceMs);
    timer.unref?.();
    pending.set(vaultId, timer);
  }

  /**
   * Publish every still-open coalescing window immediately instead of waiting out
   * its timer. Called when this instance's WebSocketServer closes: the publish
   * goes to the shared pubsub, so subscribers on OTHER instances still learn about
   * a change this one had coalesced when it went down — a rolling deploy would
   * otherwise silently lose it.
   */
  flushPendingRegistry(): void {
    for (const vaultId of [...this.pendingRegistry.keys()]) {
      const entry = this.pendingRegistry.get(vaultId);
      if (entry) clearTimeout(entry.timer);
      this.flushRegistry(vaultId);
    }
    for (const vaultId of [...this.pendingMeta.keys()]) this.flushMeta(vaultId);
    for (const [vaultId, timer] of [...this.pendingActivity]) {
      clearTimeout(timer);
      this.pendingActivity.delete(vaultId);
      void this.pubsub
        .publish(vaultTopic(vaultId), encodePubsubActivityChanged())
        .catch((err) => console.error("Vault channel publish failed:", err));
    }
  }

  /** Announce that a new member joined the vault (organization) this note
   *  collection belongs to; subscribers refresh their roster and show a join
   *  celebration. (`vaultId` here is the note-collection id.) */
  async publishMemberJoined(vaultId: string, name: string): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubMemberJoined(name));
  }

  /** The vault (organization) this collection belongs to was renamed or got a
   *  new icon (#306); subscribers patch their vault list without a re-list. */
  async publishOrgChanged(vaultId: string, change: OrgChange): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubOrgChanged(change));
  }

  /** The vault's shared appearance changed; every subscriber applies the
   *  settings carried inline (same org-wide fan-out as {@link publishOrgChanged}). */
  async publishAppearanceChanged(vaultId: string, change: AppearanceChange): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubAppearanceChanged(change));
  }

  /** The vault's team skills changed; every subscriber refetches its skills
   *  manifest (same org-wide fan-out as {@link publishOrgChanged}). */
  async publishSkillsChanged(vaultId: string, orgId: string): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubSkillsChanged(orgId));
  }

  /** The vault's sync rules changed (#401); every subscriber refetches them. */
  async publishSyncRulesChanged(vaultId: string, orgId: string, revision: number): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubSyncRulesChanged(orgId, revision));
  }

  /** In-app messages changed for everyone. Rides {@link MESSAGES_TOPIC}, which
   *  every instance subscribes to once ({@link listenForMessages}), so the hint
   *  reaches connections on every instance, not only this one. */
  async publishMessagesChanged(): Promise<void> {
    await this.pubsub.publish(MESSAGES_TOPIC, encodePubsubMessagesChanged());
  }

  /** Subscribe this process to the fleet-wide messages topic. Call once from
   *  the entrypoint; returns the unsubscribe. */
  async listenForMessages(): Promise<() => void> {
    return this.pubsub.subscribe(MESSAGES_TOPIC, (p) => {
      if (p[0] === PS_MESSAGES_CHANGED) this.broadcastMessagesChanged();
    });
  }

  /** A read-only connection's edit was dropped (`ready`-independent; see the
   *  `rejected` frame). Every instance forwards it to that user's sockets. */
  async publishRejected(vaultId: string, userId: string, docId: string): Promise<void> {
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubRejected(userId, docId, "read_only"));
  }

  /** The shrink burst brake engaged (`held`) or lifted for `userId` in this
   *  vault. Every instance forwards it to that user's sockets only. */
  async publishBrake(
    vaultId: string,
    userId: string,
    state: { held: true; until: number; count: number } | { held: false },
  ): Promise<void> {
    await this.pubsub.publish(
      vaultTopic(vaultId),
      state.held
        ? encodePubsubBrake(userId, true, state.until, state.count)
        : encodePubsubBrake(userId, false),
    );
  }

  /** Close every connection of `userId` on THIS instance (a computer of theirs was signed out). */
  reconnectUser(userId: string): number {
    let n = 0;
    for (const conn of [...this.connections]) if (conn.reconnectIfUser(userId)) n++;
    return n;
  }

  /** `userId` is no longer a member of `orgId`, whose note collection is
   *  `vaultId`. Every instance tells that user's connections (cap-gated) and
   *  closes them with `WS_CLOSE_UNAUTHORIZED`; nobody else hears it. */
  async publishMemberRemoved(
    vaultId: string,
    orgId: string,
    userId: string,
    reason: MemberRemovedReason,
  ): Promise<void> {
    bumpVaultSetGeneration(vaultId);
    await this.pubsub.publish(vaultTopic(vaultId), encodePubsubMemberRemoved(orgId, userId, reason));
  }

  /** Wire the channel onto the HTTP server's upgrade at `config.vaultSyncPath`. */
  attachUpgrade(httpServer: HttpServer): WebSocketServer {
    const wss = new WebSocketServer({ noServer: true, maxPayload: vaultChannelMaxPayload() });
    httpServer.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
      const pathname = upgradePath(req);
      if (pathname !== config.vaultSyncPath && pathname !== `${config.vaultSyncPath}/`) {
        return; // not ours — leave it for other upgrade handlers (e.g. /sync)
      }
      // Who is connecting: straight from the socket when it comes from the open
      // internet (nothing in front of us to vouch for a forwarded header, so a
      // client could name any address there); from the proxy's headers when the
      // socket is a private or local address, i.e. a proxy in front.
      const headers = new Headers();
      for (const name of ["x-real-ip", "x-forwarded-for"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const address = clientAddressFrom(headers, req.socket.remoteAddress);
      wss.handleUpgrade(req, socket, head, (ws) => this.handleConnection(ws, address, socket));
    });
    // One interval for the whole channel; cleared when the server shuts the
    // WebSocketServer down (index.ts `vaultWss.close()`), and unref'd so it can
    // never be the reason the process stays alive.
    const stopHeartbeat = this.startHeartbeat();
    wss.on("close", () => {
      stopHeartbeat();
      // Flush (not drop) the still-open coalescing windows, so a change this
      // instance had folded into one isn't lost when it goes away.
      this.flushPendingRegistry();
    });
    return wss;
  }

  /**
   * Start the shared liveness sweep: each tick pings every connection and
   * terminates any that has neither answered the previous ping nor sent us
   * anything since. A peer that vanished without FIN/RST is therefore reaped
   * after one to two ticks instead of holding its `VaultConnection`, its PubSub
   * subscription — and, because `cleanup()` is what publishes the "gone"
   * presence event, its presence dot in every teammate's sidebar — forever.
   *
   * Idempotent; returns a stop function. `attachUpgrade` calls this for you.
   */
  startHeartbeat(intervalMs: number = this.heartbeatMs): () => void {
    if (!this.heartbeat) {
      const timer = setInterval(() => {
        // Snapshot: a tick may terminate connections, mutating the set.
        for (const conn of [...this.connections]) conn.heartbeatTick();
      }, intervalMs);
      timer.unref?.();
      this.heartbeat = timer;
    }
    return () => this.stopHeartbeat();
  }

  stopHeartbeat(): void {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /**
   * Tell every authenticated connection on THIS instance that a new desktop
   * release exists (#269). Per instance on purpose: each instance runs its own
   * release watcher, so no pub/sub fan-out is needed. Returns how many
   * connections were told.
   */
  broadcastVersionAvailable(version: string): number {
    let told = 0;
    for (const conn of [...this.connections]) if (conn.hintVersionAvailable(version)) told++;
    return told;
  }

  /** Tell every authenticated connection on THIS instance that advertises the
   *  `messages` cap to refetch its messages. Returns how many were told. */
  broadcastMessagesChanged(): number {
    let told = 0;
    for (const conn of [...this.connections]) if (conn.hintMessagesChanged()) told++;
    return told;
  }

  /** Live connection count — the number that grew without bound while ghosts
   *  accumulated (one `VaultConnection` + subscription each). */
  connectionCount(): number {
    return this.connections.size;
  }

  /**
   * Drive one connection through hello -> backfill -> live fanout. `raw` is the
   * network socket under `ws`: with it, a message is judged while it arrives.
   */
  handleConnection(ws: WebSocket, from?: string | null, raw?: Duplex): void {
    const address = from ? addressGroup(from) : null;
    if (address && (this.preHello.get(address) ?? 0) >= PRE_HELLO_PER_ADDRESS) {
      try {
        ws.send(JSON.stringify({ t: "err", message: "server busy" }));
        ws.close(WS_CLOSE_PROTOCOL, "server busy");
      } catch {
        /* already gone */
      }
      return;
    }
    const enterPreHello = address
      ? () => {
          this.preHello.set(address, (this.preHello.get(address) ?? 0) + 1);
          let left = false;
          return () => {
            if (left) return;
            left = true;
            const n = (this.preHello.get(address) ?? 1) - 1;
            if (n <= 0) this.preHello.delete(address);
            else this.preHello.set(address, n);
          };
        }
      : undefined;
    const conn = new VaultConnection(ws, this.pubsub, {
      enterPreHello,
      raw,
      helloBytes: this.helloBytes,
      identifyToken: this.identifyToken,
      listReadableDocs: this.listReadableDocs,
      loadDiff: this.loadDiff,
      freshVectors: this.freshVectors,
      listEmpty: this.listEmpty,
      anyEdited: this.anyEdited,
      listDeletedAmong: this.listDeletedAmong,
      listDeletedReadable: this.listDeletedReadable,
      verifyToken: this.verifyToken,
      accountName: this.accountName,
      concurrency: this.concurrency,
      sendCapBytes: this.sendCapBytes,
      sendStallMs: this.sendStallMs,
      sendPollMs: this.sendPollMs,
      brakeState: this.brakeState,
      noteLastSeen: this.noteLastSeen,
      loadEditStamps: this.loadEditStamps,
      helloGate: this.helloGate,
      onGone: (c) => this.connections.delete(c),
      sharedReadsFor: (trigger) => {
        let reads = this.readsByMessage.get(trigger);
        if (!reads) {
          reads = new Map();
          this.readsByMessage.set(trigger, reads);
        }
        return reads;
      },
    });
    this.connections.add(conn);
  }
}

interface ConnDeps {
  /** Bounds how many hellos are answered at once; absent = no bound (tests). */
  helloGate?: Admission;
  /** The network socket under `ws`; absent in tests with a stand-in socket. */
  raw?: Duplex;
  helloBytes: { held: number };
  identifyToken: ((token: string) => Promise<{ userId: string }>) | null;
  /** Counts this connection against its address until it says who it is. */
  enterPreHello?: () => () => void;
  listReadableDocs: typeof listReadableDocsInVault;
  loadDiff: typeof loadDocDiff;
  /** Batched cached-vector lookup; null = ask `loadDiff` per doc (tests that inject one). */
  freshVectors: typeof freshStateVectors | null;
  listEmpty: typeof listEmptyDocs;
  anyEdited: typeof anyEditedSinceCreated;
  listDeletedAmong: typeof deletedNotesAmong;
  listDeletedReadable: typeof listDeletedReadableDocsInVault;
  verifyToken: typeof verifyVaultToken;
  /** Null in a test that brings its own people: the name in the frame is used. */
  accountName: typeof accountName | null;
  concurrency: number;
  sendCapBytes: number;
  sendStallMs: number;
  sendPollMs: number;
  brakeState?: VaultChannelDeps["brakeState"];
  noteLastSeen?: VaultChannelDeps["noteLastSeen"];
  loadEditStamps?: typeof loadEditStamps | null;
  onGone: (conn: VaultConnection) => void;
  /** The per-message memo ({@link VaultChannel} `readsByMessage`). */
  sharedReadsFor?: (trigger: object) => SharedVaultReads;
}

/**
 * How long an upgraded socket may stay silent before its `hello`.
 *
 * The window is not just the wire: a desktop client mints its vault token over
 * HTTP against this same server, and builds up to 0.1.67 also load their whole
 * durable state-vector manifest AFTER the upgrade. On a large vault's first
 * launch that could run past the old 10 s, and the socket was dropped and the
 * whole connect paid again. 60 s still reaps sockets that never authenticate — the
 * idle-protection point — while leaving slack for a slow mint under load.
 */
export const HELLO_TIMEOUT_MS = 60_000;
/** Hellos answered at once; the rest wait their turn with their socket paused. */
export const HELLO_SLOTS = 16;
export const HELLO_QUEUE_MAX = 5_000;
/**
 * A connection that waits longer than this is closed and reconnects later.
 * Long on purpose: a waiting socket is paused and costs next to nothing, the
 * desktop has no deadline of its own for `ready`, and a close only sends it
 * to the back of the queue.
 */
export const HELLO_WAIT_MS = 600_000;
/**
 * A turn is given only to a connection that has named a valid sign-in. One whose
 * hello is still arriving after this long gives the turn back and waits at the
 * back of the line again (paused), so a slow sender can't sit on it.
 */
export const HELLO_TURN_IDLE_MS = 5_000;
/** Turns one hello may take to arrive before the connection is closed. */
export const HELLO_TURN_LAPSES_MAX = 24;
/**
 * Longest an answered hello keeps its turn. Past it the backfill goes on (at the
 * pace the client reads), but the next in line starts; it still counts against
 * its own person until it is done.
 */
export const HELLO_TURN_MAX_MS = 60_000;
/** Hellos of one person answered at once; more of theirs wait their turn. */
export const HELLO_PER_USER = 4;
/** A hello up to this size is not counted against {@link HELLO_BYTES_MAX}. */
const HELLO_SMALL_BYTES = 1024 * 1024;
/** Most memory large hellos may take at once, together: two of the largest allowed. */
const helloBytesMax = (): number => vaultChannelMaxPayload() * 2;
/** How long a refused caller has to read the reason before its socket is cut. */
const REFUSED_LINGER_MS = 1_000;
/** After its hello a client sends only presence and voice, both far below this. */
export const CLIENT_FRAME_MAX = 256 * 1024;
/** A presence frame is a few short fields; a longer text frame is not read. */
export const PRESENCE_FRAME_MAX = 16 * 1024;
/**
 * Connections from one address that may wait for their hello at once. Generous,
 * so an office behind one address reconnecting after a restart still gets in;
 * past it a new one is told the server is busy and tries again later.
 */
export const PRE_HELLO_PER_ADDRESS = 200;

/** Docs per batched cached-vector read in the connect backfill. */
const SETTLE_CHUNK = 1000;

class VaultConnection {
  private userId: string | null = null;
  private appearanceSends: Promise<void> = Promise.resolve();
  private vaultId: string | null = null;
  /** This client's self-declared instance id (hello `origin`), used to skip
   *  telling it to re-pull structural changes it made itself. Null ⇒ no
   *  self-exclusion, so it hears about everything (older clients). */
  private clientId: string | null = null;
  /** Feature flags from `hello.caps`. Gates new binary frame types, which older
   *  clients would misparse as doc updates (see {@link HelloFrame.caps}). */
  private caps = new Set<string>();
  private readable = new Set<string>();
  /**
   * ACL refreshes run concurrently (registry-changed, acl-changed, reauth each
   * start one) and resolve out of order. Only a result at least as new as the
   * last one applied may replace `readable`: an older read finishing last would
   * otherwise re-admit a doc a newer refresh just dropped, and backfill it.
   */
  private aclRefreshStarted = 0;
  private aclRefreshApplied = 0;
  /**
   * The first refresh that can see the last access change (0 = none waiting for
   * its `reauth`), and the same for a change that named this member. A number and
   * not a flag: a refresh for a teammate's note, begun before the change, can
   * finish after it, and would use the news up without having seen it.
   */
  private aclMovedAt = 0;
  private aclForMeAt = 0;
  /**
   * The connect-time readable set is read AFTER subscribing to the vault topic,
   * so an ACL change committed while the hello was in flight is never missed.
   * A refresh that lands before that first read finishes only marks the set
   * dirty; it is read once more right after.
   */
  private aclLoaded = false;
  private aclDirty = false;
  /** Live updates heard before that first read lands; replayed through the ACL gate (bounded). */
  /** The refresh that could not read the readable set, while it asks again. */
  private aclUnknownSince: number | null = null;
  private updatesWaiting: Array<{ docId: string; update: Uint8Array }> = [];
  private preAclUpdates: Array<{ docId: string; update: Uint8Array }> | null = [];
  private unsubscribe: (() => void) | null = null;
  /** The user-addressed topic (`invitations` cap only, sync/user-events.ts). */
  private unsubscribeUser: (() => void) | null = null;
  /** W3: releases this connection's hold on the vault key cache entry. */
  private releaseKey: (() => void) | null = null;
  /** W3: the key this connection verified at hello; zeroed on cleanup. */
  private docCrypto: DocCrypto | null = null;
  private helloSeen = false;
  // Set once by cleanup(). `close` fires exactly once, so anything that outlives
  // it (an in-flight hello await) must consult this instead of relying on
  // cleanup() running again — see the subscribe site in onText().
  private closed = false;
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set once the hello has named its sign-in; resolves true once this
   *  connection may be answered (`ConnDeps.helloGate`). */
  private helloTurn: Promise<boolean> | null = null;
  private turnMaxTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly peek = new HelloPeek();
  private firstFrameWhole = false;
  /** Bytes received since the last whole message. */
  private arriving = 0;
  /** This connection's share of `ConnDeps.helloBytes`. */
  private helloBytesHeld = 0;
  /** Gives the turn back while the hello is still arriving ({@link HELLO_TURN_IDLE_MS}). */
  private turnIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private turnLapses = 0;
  /** Called once: when it has said who it is, or when the connection goes. */
  private leavePreHello: (() => void) | null = null;
  private releaseHelloTurn: Release | null = null;
  /** Paused, waiting for a hello turn (no liveness verdict meanwhile). */
  private waitingTurn = false;
  // This connection's last-announced presence (which note the user is viewing),
  // kept so we can re-broadcast it when a newcomer asks, and clear it on close.
  private myPresence: {
    docId: string | null;
    name: string;
    color: string;
    status: string;
    moment?: string;
  } | null =
    null;
  /** A presence frame that arrived before auth finished; replayed right after
   *  the pub/sub subscribe so the announce (and the roster query it triggers)
   *  doesn't wait for the backfill. */
  private pendingPresence: PresenceFrame | null = null;
  private announced = false;
  // ---- inbound voice budget ----
  // Nothing else on this channel is client-*originated* bulk traffic, so voice
  // is the first thing here that needs a rate limit rather than just
  // backpressure: a peer that ignores the intended cadence would otherwise
  // amplify straight into every other member's socket. A plain leaky bucket —
  // credit refills at VOICE_RATE_BYTES_PER_SEC, chunks over budget are dropped.
  private voiceCredit = VOICE_RATE_BYTES_PER_SEC;
  private voiceCreditAt = 0;
  private voiceDropped = 0;

  // ---- outbound accounting (F2) ----
  /** Cumulative bytes handed to `ws.send()`. Monotonic. */
  private sentBytes = 0;
  /** `sentBytes - ws.bufferedAmount` at the last sample: bytes that have
   *  actually LEFT this connection. Monotonic; the only progress signal the
   *  stall check trusts. */
  private drained = 0;
  private lastProgressAt = 0;
  /** Producers parked on capacity, woken in FIFO order by the sampler. */
  private capacityWaiters: Array<() => void> = [];
  /** Runs only while producers are parked — a healthy connection has no timer. */
  private sampler: ReturnType<typeof setInterval> | null = null;
  /** Docs whose live update we withheld and now owe as a full state resend. */
  private readonly pendingResync = new Set<string>();
  /** Docs whose resend is being read from Postgres right now. */
  private readonly resyncing = new Set<string>();
  private resyncDraining = false;
  /** Liveness for the channel's shared heartbeat: any pong or inbound frame
   *  proves the peer is there; each tick clears it before pinging again. */
  private alive = true;
  /** Why this connection was force-closed, for tests and post-mortem logging. */
  lastAbortReason: string | null = null;

  constructor(
    private readonly ws: WebSocket,
    private readonly pubsub: PubSub,
    private readonly deps: ConnDeps,
  ) {
    // Drop connections that never authenticate (spec 05 §4 idle protection).
    this.helloTimer = setTimeout(() => {
      if (!this.helloSeen && !this.helloTurn) this.fail("hello timeout");
    }, HELLO_TIMEOUT_MS);
    // A hello carries the client's whole manifest, and answering it holds that
    // and the readable set until `ready`. So its first bytes must name a valid
    // sign-in, and then only so many are read and answered at once; the rest
    // wait with their socket paused, so an unread hello stays in the network
    // buffers, not on our heap.
    this.leavePreHello = deps.enterPreHello?.() ?? null;
    deps.raw?.prependListener("data", this.onArriving);

    ws.on("message", (data, isBinary) => {
      this.arriving = 0;
      this.alive = true; // traffic from the peer is proof of life, like a pong
      if (isBinary) {
        // The only binary a client sends is a push-to-talk voice chunk; anything
        // else on this path is stray and ignored.
        this.onBinary(toBytes(data));
        return;
      }
      void this.onText(toBuffer(data));
    });
    ws.on("pong", () => {
      this.alive = true;
    });
    ws.on("close", () => this.cleanup());
    ws.on("error", (err) => {
      console.error("Vault channel socket error:", err);
      this.cleanup();
    });
  }

  /** Bytes just came in on the network socket; `ws` reads them right after. */
  private readonly onArriving = (chunk: Uint8Array): void => {
    if (this.closed) return;
    this.arriving += chunk.length;
    if (this.helloSeen) {
      if (this.arriving > CLIENT_FRAME_MAX + chunk.length) this.abort("message too large");
      return;
    }
    if (!this.helloTurn && !this.firstFrameWhole) {
      const seen = this.peek.push(chunk);
      if (seen.kind === "refused") return this.fail("expected hello");
      if (seen.kind === "whole") this.firstFrameWhole = true;
      if (seen.kind === "token") this.identify(seen.token);
    }
    this.holdHelloBytes();
  };

  private holdHelloBytes(): void {
    if (this.arriving <= HELLO_SMALL_BYTES) return;
    const more = this.arriving - this.helloBytesHeld;
    if (this.deps.helloBytes.held + more > helloBytesMax()) return this.fail("server busy");
    this.deps.helloBytes.held += more;
    this.helloBytesHeld += more;
  }

  private freeHelloBytes(): void {
    this.deps.helloBytes.held -= this.helloBytesHeld;
    this.helloBytesHeld = 0;
  }

  /** The hello named its sign-in: check it, then wait for a turn to read the rest. */
  private identify(token: string): void {
    clearTimeout(this.helloTimer);
    this.ws.pause?.();
    this.helloTurn = (async () => {
      let userId: string | undefined;
      if (this.deps.identifyToken) {
        try {
          userId = (await this.deps.identifyToken(token)).userId;
        } catch {
          if (!this.closed) this.fail("invalid or expired vault token", WS_CLOSE_UNAUTHORIZED);
          return false;
        }
      }
      if (this.closed) return false;
      this.leavePreHello?.();
      this.leavePreHello = null;
      if (this.deps.helloGate) return this.waitForTurn(this.deps.helloGate, userId);
      this.ws.resume?.();
      return true;
    })();
  }

  /**
   * Wait, paused, for a hello turn. A turn whose hello still has not all arrived
   * after {@link HELLO_TURN_IDLE_MS} is given back and the wait starts again at
   * the back of the line; after {@link HELLO_TURN_LAPSES_MAX} such turns the
   * connection is closed.
   */
  private waitForTurn(gate: Admission, userId: string | undefined): Promise<boolean> {
    this.ws.pause?.();
    this.waitingTurn = true;
    return gate.acquire({ key: userId }).then((release) => {
      this.waitingTurn = false;
      this.alive = true; // the clock starts now, not while it was paused
      if (!release) {
        this.fail("server busy");
        return false;
      }
      if (this.closed) {
        release();
        return false;
      }
      this.releaseHelloTurn = release;
      this.ws.resume?.();
      if (!this.helloSeen) {
        this.turnIdleTimer = setTimeout(() => {
          if (this.helloSeen || this.closed) return;
          this.giveBackHelloTurn();
          if (++this.turnLapses >= HELLO_TURN_LAPSES_MAX) {
            this.fail("hello timeout");
            return;
          }
          this.helloTurn = this.waitForTurn(gate, userId);
        }, HELLO_TURN_IDLE_MS);
      }
      return true;
    });
  }

  /** One tick of the channel's shared liveness sweep ({@link VaultChannel.startHeartbeat}). */
  heartbeatTick(): void {
    if (this.closed) return;
    // Waiting for its hello turn, the socket is paused: a pong cannot be read
    // yet, so silence proves nothing. The wait has its own bound (HELLO_WAIT_MS).
    if (this.waitingTurn) return;
    if (!this.alive) {
      // Nothing came back since the previous ping: the peer is gone (or wedged
      // beyond any hope of reading). `close()` would only queue a close frame
      // behind whatever is already stuck, so terminate the socket outright.
      this.abort("liveness timeout");
      return;
    }
    this.alive = false;
    try {
      this.ws.ping?.();
    } catch {
      /* socket died between the readyState check and the ping */
    }
  }

  private async onText(data: Buffer): Promise<void> {
    if (this.closed) return; // socket already gone; don't start any I/O for it
    if (this.helloSeen) {
      if (data.length > PRESENCE_FRAME_MAX) return;
      const text = data.toString();
      // Post-hello, the only client message we accept is a presence update.
      const presence = parsePresence(text);
      if (presence) this.handlePresence(presence);
      return;
    }
    // The first frame IS the hello: marked at once, so a presence frame right
    // behind it is parked as before rather than read as a second hello. The
    // hello may already be buffered when the socket was paused: wait for this
    // connection's turn either way, and give the turn back at `ready` (or
    // wherever answering the hello stops).
    this.helloSeen = true;
    clearTimeout(this.turnIdleTimer);
    if (!this.helloTurn) {
      const token = tokenInHead(data.subarray(0, HELLO_PEEK_BYTES).toString("latin1"));
      if (!token) return this.fail("expected hello");
      this.identify(token);
    }
    if (!(await this.helloTurn)) return;
    this.turnMaxTimer = setTimeout(() => this.releaseHelloTurn?.passOn(), HELLO_TURN_MAX_MS);
    this.turnMaxTimer.unref?.();
    try {
      return await this.onHello(data.toString());
    } finally {
      this.giveBackHelloTurn();
      this.freeHelloBytes();
    }
  }

  private giveBackHelloTurn(): void {
    clearTimeout(this.turnMaxTimer);
    const release = this.releaseHelloTurn;
    this.releaseHelloTurn = null;
    release?.();
  }

  private async onHello(text: string): Promise<void> {
    const hello = parseHello(text);
    if (!hello) return this.fail("expected hello");
    this.helloSeen = true;
    this.clientId = hello.origin ?? null;
    this.caps = new Set(hello.caps ?? []);
    clearTimeout(this.helloTimer);

    let claims;
    try {
      claims = await this.deps.verifyToken(hello.token);
    } catch {
      // Fatal: retrying with the same token only burns the ladder.
      return this.fail("invalid or expired vault token", WS_CLOSE_UNAUTHORIZED);
    }
    // Read before the person is set, so a presence frame right behind the hello
    // waits for it and goes out under the account's name.
    if (this.deps.accountName) this.myName = await this.deps.accountName(claims.userId);
    this.userId = claims.userId;
    this.vaultId = claims.vaultId;
    try {
      this.deps.noteLastSeen?.(this.userId, this.vaultId);
    } catch {
      // never let a "last active" stamp affect the handshake
    }
    if (this.closed) return; // closed while verifying — don't run the ACL query

    // W3: a hello may carry the vault key. Verified against `vk_check`, it is
    // held in the process cache for this connection (background work only);
    // released in cleanup(). Without one, the server's own copy is held
    // instead (server-keys.ts). Only a keyed vault the server has no copy of
    // is refused: close 4409, err frame message `key_required`.
    if (vaultKeysEnabled()) {
      let state;
      try {
        state = await loadVkCheck(this.vaultId, pool);
      } catch (err) {
        console.error("Vault channel key check failed:", (err as Error)?.message ?? err);
        return this.fail("key check failed");
      }
      if (this.closed) return;
      if (!state) keyVaultSoon(this.vaultId);
      if (state) {
        let vk = decodeVk(hello.vk);
        try {
          if (!vk || !verifyVk(vk, this.vaultId, state.vkCheck)) {
            // No key, or not this vault's: the server's own copy, if it has one.
            vk?.fill(0);
            vk = (await serverVaultKey(this.vaultId, pool, { state, hold: false }))?.key ?? null;
            if (this.closed) return;
            if (!vk) return this.fail(KEY_REQUIRED_CODE, CLOSE_KEY_REQUIRED);
          }
          this.releaseKey = vaultKeyCache.acquire(this.vaultId, vk, state.generation);
          // Index notes skipped while no key was held, and seal old rows.
          void kickVaultBackfill(this.vaultId);
          // This connection's own copy for its backfill reads (never the cache).
          this.docCrypto = { vaultId: this.vaultId, key: Buffer.from(vk), generation: state.generation };
        } finally {
          vk?.fill(0);
        }
      }
    }

    // Subscribe BEFORE backfill so no live update is missed during the drain;
    // Yjs updates are idempotent/commutative, so overlap with the snapshot is
    // harmless (both apply, the client converges).
    //
    // Capture into a local, then re-check liveness: the awaits above (token
    // verify + ACL resolve) are real I/O, so the socket may have closed while we
    // were in them. `close` fires exactly once, so cleanup() has already run and
    // seen `unsubscribe === null` — if we stored the handler now nothing would
    // ever remove it from the PubSub topic, leaking this whole connection (and
    // its readable set) plus an ACL query per future vault event.
    const off = await this.pubsub.subscribe(vaultTopic(this.vaultId), (p) => this.onPubsub(p));
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      off();
      return;
    }
    this.unsubscribe = off;

    // Removed, or signed out, while this was being let in: the frame that would
    // have closed the socket went out before it was listening.
    const recheck = (claims as { recheck?: () => Promise<boolean> }).recheck;
    try {
      if (recheck && !(await recheck())) return this.fail("not a member of this vault", WS_CLOSE_UNAUTHORIZED);
    } catch (err) {
      console.error("Vault channel member check failed:", (err as Error)?.message ?? err);
      return this.fail("member check failed");
    }
    if (this.closed) return;

    // The readable set is read only now, AFTER subscribing: an access change
    // that commits during the auth I/O above is either seen by this read or
    // arrives as a pubsub message (which marks the set dirty until the read
    // lands, and forces one more). Read first, it could be missed for good and
    // the backfill would hand over a doc access was just removed from.
    try {
      for (;;) {
        this.aclDirty = false;
        const seq = ++this.aclRefreshStarted;
        const read = await this.deps.listReadableDocs(this.userId, this.vaultId);
        if (seq >= this.aclRefreshApplied) {
          this.aclRefreshApplied = seq;
          this.readable = read;
        }
        if (!this.aclDirty) break;
      }
      this.aclLoaded = true;
    } catch (err) {
      this.preAclUpdates = null;
      console.error("Vault channel ACL resolve failed:", err);
      return this.fail("acl resolve failed");
    }
    const held = this.preAclUpdates;
    this.preAclUpdates = null;
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    for (const u of held ?? []) if (this.readable.has(u.docId)) this.forwardLive(u.docId, u.update);

    // Events addressed to this USER (an invitation to another vault, a change
    // to their messages) ride whichever vault channel they have open. Opt-in by
    // cap, per frame: an old client would not know the frame.
    if (this.caps.has(USER_EVENTS_CAP) || this.caps.has(MESSAGES_CAP) || this.caps.has(TRANSFERS_CAP) || this.caps.has(VAULT_LIST_CAP)) {
      const offUser = await this.pubsub.subscribe(userTopic(this.userId), (p) => {
        const event = decodeUserEvent(p);
        if (!event || this.closed) return;
        const cap =
          event.t === "messages-changed"
            ? MESSAGES_CAP
            : event.t === "vault-transfer" || event.t === "vault-transfer-gone"
              ? TRANSFERS_CAP
              : event.t === "vaults-changed"
                ? VAULT_LIST_CAP
                : USER_EVENTS_CAP;
        if (this.caps.has(cap)) this.send(event);
      });
      if (this.closed || this.ws.readyState !== this.ws.OPEN) {
        offUser();
        return;
      }
      this.unsubscribeUser = offUser;
    }

    // Replay the announce that raced the auth I/O — BEFORE the backfill, so the
    // rest of the vault sees this user (and this user gets the re-announce
    // round) seconds before their own download finishes.
    if (this.pendingPresence) {
      const parked = this.pendingPresence;
      this.pendingPresence = null;
      this.handlePresence(parked);
    }

    // `mode: "live-only"` — the client is pulling its cold state over the
    // bootstrap HTTP routes, so the socket is for live updates only. `ready`
    // still ships below: its `empty` and `revoked` lists are what the client
    // ACTS on (seed these from disk; remove these from disk), and they cost one
    // query and no query respectively. `behind` is the only casualty, and it is
    // a by-product of the diff this mode is skipping.
    if (hello.mode !== "live-only") await this.backfill(hello.manifest, hello.priority ?? []);

    // Backfill sends nothing for a doc with no server state, so the client would
    // otherwise sit on a blank note it can't tell apart from one still in flight
    // (the 2026-08 bulk-register incident left 613 such notes in prod). Naming
    // them on `ready` is the client's cue to seed them from disk. One query for
    // the whole readable set, and a failure only costs the hint — `ready` still
    // ships, because withholding it would leave the client stuck "connecting".
    // Gone mid-backfill (a reconnect storm makes this common, and it is exactly
    // the load this probe must not add to): `send` would no-op anyway, so skip
    // the query rather than pay for an answer nobody receives.
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;

    let empty: string[] = [];
    let emptyTruncated = false;
    try {
      if (hello.mode !== "live-only") {
        // The backfill just read every doc it could not settle from a current
        // cached vector (those hold content), and its read answers "no state"
        // exactly when the probe would call the doc empty: no second pass over
        // the readable set. Only docs whose read failed are asked.
        // The probe still confirms the few it names: a live note (not a file
        // whose lookup failed, not a note deleted during the backfill).
        const ask = [...this.emptySeen, ...this.emptyUnknown].filter((d) => this.readable.has(d));
        const probe = await this.deps.listEmpty(ask);
        const ranked = rankEmptyIds(probe.empty);
        empty = ranked.empty;
        emptyTruncated = ranked.truncated || probe.truncated;
      } else {
        const probe = await this.deps.listEmpty([...this.readable]);
        empty = probe.empty;
        emptyTruncated = probe.truncated;
      }
    } catch (err) {
      console.error("Vault channel empty-doc probe failed:", err);
    }
    // Docs the backfill found this client AHEAD on — it holds ops the server has
    // never received. Named so the client pushes them; the feed itself cannot.
    const behind = this.behind;
    const behindTruncated = this.behindTruncated;
    // §8 proof metric: these two numbers per connect show whether the gap
    // between "registered" and "has content" is closing for new clients.
    // Bucketed counters only; the per-connect line is logged when non-zero so
    // a healthy reconnect storm adds no log volume. Ids only, never paths.
    observeCount("ready.empty.count", empty.length);
    if (hello.mode !== "live-only") observeCount("ready.behind.count", behind.length);
    if (empty.length > 0 || behind.length > 0) {
      console.info(
        `[ready] vault=${this.vaultId} user=${this.userId} empty=${empty.length}` +
          `${emptyTruncated ? "+" : ""} behind=${behind.length}${behindTruncated ? "+" : ""} ` +
          `mode=${hello.mode ?? "full"}`,
      );
    }
    // …and the mirror image: docs this client says it HOLDS that it may no
    // longer read. Pure set arithmetic over two things already in hand (the
    // hello manifest and `this.readable`), so it costs no query.
    const batchedRevocations = this.caps.has("revocation-batches");
    const heldIds = [...(hello.files ?? []), ...(hello.held ?? [])];
    // Soft-deleted docs among what the client holds are TOMBSTONES, not
    // revocations: named separately so the client resolves them as deletes (and
    // can push unseen edits into Trash first), and never in both lists. One
    // bounded query over the client's own non-readable ids; a failure degrades
    // to the old frame (everything non-readable stays in `revoked`).
    let deleted = new Set<string>();
    try {
      const candidates = [...new Set([...Object.keys(hello.manifest), ...heldIds])].filter(
        (id) => !this.readable.has(id),
      );
      deleted = await this.deps.listDeletedAmong(this.vaultId!, candidates);
      // The ids are the client's own, so it could name any id of the vault.
      // Only a deleted doc this member could read is named as deleted; any
      // other stays in `revoked`, answered exactly like a live doc they can't
      // read, so asking says nothing about notes hidden from them. Only a
      // connect that holds deleted ids pays for this set.
      // Notes only: the set holds no tree files, and a deleted file named
      // `revoked` would be removed as an access loss, so file tombstones keep
      // their answer (an id the server picks from `notes`, never the client's
      // list it came in).
      if (deleted.size > 0) {
        const { rows: noteRows } = await pool.query<{ id: string }>(
          "SELECT id FROM notes WHERE vault_id = $1 AND id = ANY($2::text[])",
          [this.vaultId, [...deleted]],
        );
        if (noteRows.length > 0) {
          const mayKnow = await this.deps.listDeletedReadable(this.userId, this.vaultId!);
          const notes = new Set(noteRows.map((r) => r.id));
          deleted = new Set([...deleted].filter((id) => !notes.has(id) || mayKnow.has(id)));
        }
      }
    } catch (err) {
      console.error("Vault channel tombstone probe failed:", err);
      deleted = new Set();
    }
    const tombstones = [...deleted].slice(0, TOMBSTONES_CAP);
    const tombstonesTruncated = deleted.size > TOMBSTONES_CAP;
    const { revoked, revokedTruncated } = this.revokedFromManifest(hello.manifest, heldIds, deleted);
    // Backfill only walks readable docs, so `covered` cannot overlap `revoked`
    // or `tombstones`; filtered anyway so the frame's contract never rests on
    // that. Live-only mode skipped the backfill: the field is omitted.
    const excluded = new Set([...revoked, ...deleted]);
    const covered =
      hello.mode === "live-only" ? [] : this.covered.filter((d) => !excluded.has(d));
    const coveredTruncated = hello.mode !== "live-only" && this.coveredTruncated;
    if (batchedRevocations) {
      for (let i = 0; i < revoked.length; i += REVOKED_CAP) {
        this.send({ t: "revoked", docIds: revoked.slice(i, i + REVOKED_CAP) });
      }
    }
    this.send({
      t: "ready",
      // Omitted when nothing is empty, so the common frame is byte-identical to
      // what every shipped client already parses.
      ...(empty.length > 0 ? { empty } : {}),
      ...(empty.length > 0 && emptyTruncated ? { emptyTruncated: true as const } : {}),
      ...(behind.length > 0 ? { behind } : {}),
      ...(behind.length > 0 && behindTruncated ? { behindTruncated: true as const } : {}),
      ...(!batchedRevocations && revoked.length > 0 ? { revoked } : {}),
      ...(revoked.length > 0 && revokedTruncated ? { revokedTruncated: true as const } : {}),
      ...(tombstones.length > 0 ? { tombstones } : {}),
      ...(tombstonesTruncated ? { tombstonesTruncated: true as const } : {}),
      ...(covered.length > 0 ? { covered } : {}),
      ...(coveredTruncated ? { coveredTruncated: true as const } : {}),
    });
    // After `ready`, so it never delays the frame that turns the client live.
    // A hold this process does not know about (another instance's, or one a
    // restart forgot) is simply not announced — the batch push's `shrink_held`
    // still tells the client on its next attempt.
    this.announceBrake();
  }

  private announceBrake(): void {
    if (!this.deps.brakeState || !this.userId || !this.vaultId) return;
    let hold: { until: number; count: number } | null = null;
    try {
      hold = this.deps.brakeState(this.userId, this.vaultId);
    } catch (err) {
      console.error("Vault channel brake lookup failed:", err);
      return;
    }
    if (hold) this.send({ t: "brake", held: true, until: hold.until, count: hold.count });
  }

  /**
   * The docs this client's `hello` manifest claims which are NOT in its readable
   * set: it is holding local copies of notes it may no longer read.
   *
   * This is the server STATING a revocation. Everything else on this path leaves
   * the client to infer one from a registry listing that came back short, and a
   * client cannot safely tell that apart from a server fault — so the desktop
   * only removes files wholesale when an access change was ANNOUNCED. The live
   * announcement (`acl-changed` -> `refreshAcl` -> `reauth`) reaches only a
   * client that was connected when the rules changed; set a vault to Private
   * while a member's app is closed and their next launch had no announcement
   * behind it at all. This one rides every `ready`, so a cold launch is covered.
   *
   * Deliberately manifest-scoped rather than vault-scoped. Naming "every doc in
   * the vault you cannot read" would be unbounded on a private-by-default vault
   * and would also leak the existence of notes this user has never been shown.
   * What the client already holds is both bounded and, by definition, already
   * known to it.
   *
   * Both kinds of doc: the manifest's notes AND the `files` ids `hello.files`
   * carries. A binary has no state vector to put in the manifest, but it is the
   * same doc id to the resolver and the same removal to the client.
   *
   * A doc the owner DELETED also leaves the readable set and so is named here.
   * The frame's contract is "these are gone for you", not "an admin revoked
   * these". Usually the client then resolves it as a tombstone on the pull that
   * follows, where the deletion cap — which this frame never lifts — applies.
   * That depends on the tombstone actually being answerable for this caller, so
   * `listDeletedReadableDocsInVault` has to resolve a share whose FOLDER was
   * hard-deleted (see `permissions/vault-docs.ts`, the `folder_tombstones`
   * branch); before it did, a share-only member's deleted notes fell through to
   * the revocation path and were removed with no recoverable copy.
   */
  private revokedFromManifest(
    manifest: Record<string, string>,
    files?: string[],
    /** Soft-deleted ids, reported as `ready.tombstones` instead. */
    tombstoned: Set<string> = new Set(),
  ): {
    revoked: string[];
    revokedTruncated: boolean;
  } {
    const revoked: string[] = [];
    const seen = new Set<string>();
    let revokedTruncated = false;
    // Notes first, then the tree binaries the client listed separately. Both are
    // ordinary doc ids to `listReadableDocsInVault` (its `files` UNION is the
    // whole reason a `.pdf` set to Private leaves the readable set at all), so
    // this stays pure set arithmetic over two things already in hand.
    for (const docId of [...Object.keys(manifest), ...(files ?? [])]) {
      if (this.readable.has(docId)) continue;
      if (tombstoned.has(docId)) continue;
      if (seen.has(docId)) continue;
      if (!this.caps.has("revocation-batches") && revoked.length >= REVOKED_CAP) {
        revokedTruncated = true;
        break;
      }
      seen.add(docId);
      revoked.push(docId);
    }
    return { revoked, revokedTruncated };
  }

  /** Binary from the client. Only voice frames are defined; the leading type
   *  byte leaves room for more without another compat break. */
  private onBinary(bytes: Uint8Array): void {
    if (this.closed || bytes.length === 0) return;
    if (bytes[0] === VOICE_FRAME) this.handleVoice(bytes);
  }

  /** A client announced which note it's now viewing. Stamp the authenticated
   *  userId (never trust the client's), fan it out to the vault, and — on the
   *  first announce — ask everyone else to re-announce so this newcomer learns
   *  the current roster (the channel holds no shared presence state). */
  private handlePresence(frame: PresenceFrame): void {
    if (!this.userId || !this.vaultId) {
      // Clients announce right behind `hello` so teammates' sidebars light up
      // during backfill, not after it — which lands the frame here while the
      // token verify / ACL resolve is still in flight. Park it (last one wins)
      // and onText replays it the moment auth completes; dropping it instead
      // is what made presence wait out the whole backfill.
      this.pendingPresence = frame;
      return;
    }
    // Every frame goes to the whole team. Past a burst no person makes, only
    // the latest is kept and sent when there is room again: what someone is
    // viewing NOW is all that counts.
    if (!this.admitPresence()) {
      this.pendingPresence = frame;
      this.presenceTimer ??= setTimeout(() => {
        this.presenceTimer = null;
        const latest = this.pendingPresence;
        this.pendingPresence = null;
        if (latest && !this.closed) this.handlePresence(latest);
      }, 1000 / PRESENCE_PER_SEC);
      return;
    }
    this.pendingPresence = null;
    this.myPresence = {
      docId: frame.docId,
      name: this.myName ?? frame.name,
      color: frame.color,
      status: frame.status,
      ...(frame.moment ? { moment: frame.moment } : {}),
    };
    void this.pubsub.publish(
      vaultTopic(this.vaultId),
      encodePubsubPresence({ userId: this.userId, ...this.myPresence }),
    );
    // Another name than the account had: it may just have been changed there.
    if (this.myName && this.myName !== frame.name && this.deps.accountName) {
      const { userId, vaultId } = this;
      void this.deps.accountName(userId).then((name) => {
        if (!name || name === this.myName || this.closed || !this.myPresence) return;
        this.myName = name;
        this.myPresence = { ...this.myPresence, name };
        void this.pubsub.publish(vaultTopic(vaultId), encodePubsubPresence({ userId, ...this.myPresence }));
      });
    }
    if (!this.announced) {
      this.announced = true;
      void this.pubsub.publish(vaultTopic(this.vaultId), encodePubsubPresenceQuery());
    }
  }

  /** The account's own name; what the app sends is used only when it is unknown. */
  private myName: string | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceCredit = PRESENCE_BURST;
  private presenceCreditAt = Date.now();
  private admitPresence(): boolean {
    const now = Date.now();
    this.presenceCredit = Math.min(PRESENCE_BURST, this.presenceCredit + ((now - this.presenceCreditAt) / 1000) * PRESENCE_PER_SEC);
    this.presenceCreditAt = now;
    if (this.presenceCredit < 1) return false;
    this.presenceCredit -= 1;
    return true;
  }

  /**
   * A push-to-talk chunk from this client. Re-frame it with the speaker stamped
   * from the authenticated token — never from the payload, so a client cannot
   * put words in a teammate's mouth — and fan it out to the vault.
   *
   * Deliberately NOT gated on the per-doc ACL that filters presence: a voice
   * broadcast is addressed to the team, not to a note, so it follows
   * `member-joined` and reaches every member of the vault. Membership is
   * already proven by the vault token, which is the right granularity here.
   *
   * Audio is never written anywhere. If nobody is connected, it evaporates.
   */
  private handleVoice(bytes: Uint8Array): void {
    if (!this.helloSeen || !this.userId || !this.vaultId) return;
    const parsed = decodeVoiceFrame(bytes);
    if (!parsed) return; // malformed or over the per-chunk cap
    // The whole frame is metered, header included: it is all relayed to everyone.
    if (!this.admitVoice(bytes.length)) return;
    const { header, audio } = parsed;
    const speaker = this.myPresence;
    const out = encodeVoiceFrame(
      {
        s: header.s,
        n: header.n,
        ...(header.f === 1 ? { f: 1 as const } : {}),
        ...(header.fmt ? { fmt: header.fmt } : {}),
        ...(header.sr ? { sr: header.sr } : {}),
        u: this.userId,
        // Name/colour ride the opening chunk only — the receiver caches them for
        // the rest of the transmission, so the other ~10 chunks a second stay lean.
        ...(header.n === 0 && speaker?.name ? { m: speaker.name } : {}),
        ...(header.n === 0 && speaker?.color ? { c: speaker.color } : {}),
      },
      audio,
    );
    void this.pubsub
      .publish(vaultTopic(this.vaultId), encodePubsubVoice(out))
      .catch((err) => console.error("Vault channel voice publish failed:", err));
  }

  /** Leaky-bucket admission for inbound audio. Returns false when this speaker
   *  is over budget, in which case the chunk is dropped rather than queued —
   *  delayed audio is worthless, so shedding beats buffering. */
  private admitVoice(bytes: number): boolean {
    const now = Date.now();
    if (this.voiceCreditAt === 0) {
      this.voiceCreditAt = now;
    } else {
      const elapsed = (now - this.voiceCreditAt) / 1000;
      this.voiceCreditAt = now;
      this.voiceCredit = Math.min(
        VOICE_RATE_BYTES_PER_SEC,
        this.voiceCredit + elapsed * VOICE_RATE_BYTES_PER_SEC,
      );
    }
    if (this.voiceCredit < bytes) {
      // Log once per run of drops, not once per chunk — a spamming client would
      // otherwise turn our own logs into the amplification.
      if (this.voiceDropped === 0) {
        console.warn(
          `Vault channel dropping voice over budget (user=${this.userId ?? "?"} ` +
            `vault=${this.vaultId ?? "?"})`,
        );
      }
      this.voiceDropped++;
      return false;
    }
    this.voiceCredit -= bytes;
    this.voiceDropped = 0;
    return true;
  }

  /**
   * Docs whose backfill found the CLIENT ahead of the server (see
   * `DocDiff.clientAhead`), collected during {@link backfill} and named on the
   * `ready` that terminates it. Capped like `ready.empty`: one frame must stay
   * bounded however large the vault.
   */
  private behind: string[] = [];
  /** Docs this backfill read and found with no server state at all (`loadDiff` null). */
  private emptySeen: string[] = [];
  /** Docs whose read failed: the empty probe answers for these. */
  private emptyUnknown: string[] = [];
  private behindTruncated = false;
  /**
   * Manifest docs whose hello state vector the server's stored state fully
   * covers (equal, or server ahead: the backfill diff carries everything the
   * client lacks and the client holds nothing the server lacks). A by-product
   * of the same `loadDiff` the backfill already runs; named on `ready.covered`
   * so the client can record a server-acknowledged base. Never collected in
   * live-only mode, where the backfill is skipped.
   */
  private covered: string[] = [];
  private coveredTruncated = false;

  /** Stream missing ops for every readable doc, priority docs first. */
  private async backfill(manifest: Record<string, string>, priority: string[]): Promise<void> {
    this.emptySeen = [];
    this.emptyUnknown = [];
    this.behind = [];
    this.behindTruncated = false;
    this.covered = [];
    this.coveredTruncated = false;
    // Each doc once, however often the client names it.
    const prioritized = [...new Set(priority)].filter((d) => this.readable.has(d));
    const prioritySet = new Set(prioritized);
    const rest = [...this.readable].filter((d) => !prioritySet.has(d));
    let ordered = [...prioritized, ...rest];
    // The readable set also names binary tree files (`files` ids), which never
    // carry Yjs state: `loadDiff` would spend 1-3 queries each to answer null.
    // Drop ids that are a `files` row and NOT a `notes` row. Best-effort: on a
    // failed lookup nothing is skipped.
    try {
      // Read by vault, not by passing every readable id: a note and a file
      // never share an id (migration 107), so this vault's `files` ids are
      // exactly the ones to drop. The old form sent up to 700k ids per hello.
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM files WHERE vault_id = $1", [this.vaultId]);
      if (rows.length > 0) {
        const fileIds = new Set(rows.map((r) => r.id));
        ordered = ordered.filter((d) => !fileIds.has(d));
      }
    } catch {
      // fall through with the full list
    }
    // Docs the client already has settle from ONE batched read of the cached
    // state vectors (the same answer `loadDiff`'s fast path gives, per doc);
    // only the rest are read one by one. Safe against a write landing after the
    // read: the live subscription started before this backfill forwards it.
    const settled = await this.settleFromCachedVectors(ordered, manifest);
    if (settled.size > 0) ordered = ordered.filter((d) => !settled.has(d));
    await runPool(ordered, this.deps.concurrency, (docId) =>
      this.sendDocBackfill(docId, manifest[docId]),
    );
  }

  /** Classify (behind / covered) every manifest doc a current cached vector covers. */
  private async settleFromCachedVectors(ordered: string[], manifest: Record<string, string>): Promise<Set<string>> {
    const settled = new Set<string>();
    const lookup = this.deps.freshVectors;
    if (!lookup) return settled;
    const withSv = ordered.filter((d) => typeof manifest[d] === "string" && manifest[d] !== "");
    for (let i = 0; i < withSv.length; i += SETTLE_CHUNK) {
      if (this.closed || this.ws.readyState !== this.ws.OPEN) return settled;
      const chunk = withSv.slice(i, i + SETTLE_CHUNK);
      let cached: Map<string, Uint8Array>;
      try {
        cached = await lookup(chunk);
      } catch {
        return settled; // the per-doc path answers the rest
      }
      for (const docId of chunk) {
        const sv = cached.get(docId);
        if (!sv) continue;
        const rel = relationToCached(new Uint8Array(Buffer.from(manifest[docId]!, "base64")), sv);
        if (!rel.serverCovered) continue;
        settled.add(docId);
        if (rel.clientAhead) {
          if (this.behind.length < BEHIND_CAP) this.behind.push(docId);
          else this.behindTruncated = true;
        } else if (this.covered.length < COVERED_CAP) this.covered.push(docId);
        else this.coveredTruncated = true;
      }
    }
    return settled;
  }

  private async sendDocBackfill(docId: string, clientSvB64: string | undefined): Promise<void> {
    if (this.ws.readyState !== this.ws.OPEN) return;
    // Producer-side backpressure. `loadDiff` rebuilds the whole Y.Doc and encodes
    // its state into memory, so parking BEFORE it is what actually bounds the
    // heap: we never materialize a doc we have nowhere to put. Parking here (not
    // after the read) also means no frame is ever held outside the socket, which
    // is what keeps `ws.bufferedAmount` an honest total.
    if (!(await this.awaitSendCapacity())) return;
    // The ACL can be revoked while we're parked — re-check before reading.
    if (!this.readable.has(docId)) return;
    const clientSv = clientSvB64 ? new Uint8Array(Buffer.from(clientSvB64, "base64")) : null;
    // The channel zeroes its key on close, possibly while this read is parked
    // or running: read with a private copy, and stop once the socket is gone.
    if (this.closed) return;
    const held = this.docCrypto;
    const crypto = held ? { ...held, key: Buffer.from(held.key) } : undefined;
    let diff;
    try {
      diff = await this.deps.loadDiff(docId, clientSv, undefined, crypto);
    } catch (err) {
      if (this.closed) return; // the socket went away mid-read; the next connect re-sends
      console.error(`Vault channel backfill failed for ${docId}:`, err);
      this.emptyUnknown.push(docId);
      return;
    } finally {
      crypto?.key.fill(0);
    }
    if (!diff) this.emptySeen.push(docId);
    if (diff?.clientAhead) {
      if (this.behind.length < BEHIND_CAP) this.behind.push(docId);
      else this.behindTruncated = true;
    } else if (diff && clientSv) {
      if (this.covered.length < COVERED_CAP) this.covered.push(docId);
      else this.coveredTruncated = true;
    }
    if (!diff || diff.upToDate) return; // nothing new for this client
    // ...and again AFTER the read: access can be removed while `loadDiff` runs
    // (a large doc takes a while), and a frame sent after the `drop` would hand
    // a now-restricted doc's content to a member who lost it.
    if (this.closed || !this.readable.has(docId)) return;
    this.sendBinary(encodeWsUpdate(docId, diff.update));
  }

  /**
   * This user's readable set, shared with their other sockets on this instance
   * that answer the SAME message (and the user-independent reads shared with
   * everyone else's). Without a trigger it is computed alone, as before.
   * `this.readable` is only ever replaced, never edited, so one Set instance
   * may back several connections.
   */
  /**
   * A meta frame with the stamps it announces, so the client has nothing to
   * list: one edit made every member's app fetch the whole notes listing to
   * refresh one "edited by" line. One read per message, shared by every socket
   * on this instance; each is sent only the notes it reads. A read that fails
   * sends the bare frame, and the client lists as before.
   */
  private async sendEditStamps(trigger: object, named: string[], mine: string[]): Promise<void> {
    const load = this.deps.loadEditStamps!;
    const vaultId = this.vaultId!;
    const reads = this.deps.sharedReadsFor?.(trigger);
    let p = reads?.get("edit-stamps") as ReturnType<typeof load> | undefined;
    if (!p) {
      p = load(vaultId, named);
      reads?.set("edit-stamps", p);
    }
    const stamps = await p.catch(() => null);
    if (!stamps) return this.send({ t: "registry", meta: true });
    // Access may have moved while the stamps were read.
    const edits = mine.filter((id) => this.readable.has(id)).flatMap((id) => stamps.get(id) ?? []);
    if (edits.length > 0) this.send({ t: "registry", meta: true, edits });
  }

  private readableFor(trigger: object | undefined): Promise<Set<string>> {
    const userId = this.userId!;
    const vaultId = this.vaultId!;
    const reads = trigger && this.deps.sharedReadsFor ? this.deps.sharedReadsFor(trigger) : undefined;
    if (!reads) return this.deps.listReadableDocs(userId, vaultId);
    const key = `readable\u0000${vaultId}\u0000${userId}`;
    let p = reads.get(key) as Promise<Set<string>> | undefined;
    if (!p) {
      const fresh = this.deps.listReadableDocs(userId, vaultId, undefined, reads);
      p = fresh;
      reads.set(key, fresh);
      fresh.catch(() => {
        if (reads.get(key) === fresh) reads.delete(key);
      });
    }
    return p;
  }

  private onPubsub(payload: Uint8Array): void {
    const msg = decodePubsub(payload);
    if (!msg) return;
    // A change announced by another instance: readable sets built before it
    // are no longer joined or reused here (`permissions/set-builds.ts`).
    if (
      this.vaultId &&
      (msg.type === "acl-changed" || msg.type === "registry-changed" || msg.type === "member-removed")
    ) {
      // Here only: whoever announced it has told every instance already.
      bumpVaultSetGenerationHere(this.vaultId);
    }
    if (msg.type === "update") {
      if (!this.aclLoaded) {
        // Subscribed, but the readable set is not read yet: hold it (a
        // live-only client has no backfill to cover it) and judge it after.
        if (this.preAclUpdates && this.preAclUpdates.length < PRE_ACL_UPDATES_MAX) {
          this.preAclUpdates.push({ docId: msg.docId, update: msg.update });
        } else {
          this.preAclUpdates = null; // overflow: the backfill / next connect re-sends
        }
        return;
      }
      if (!this.readable.has(msg.docId)) return;
      if (this.aclUnknownSince === null) return this.forwardLive(msg.docId, msg.update);
      if (this.updatesWaiting.length >= PRE_ACL_UPDATES_MAX) return this.fail("acl refresh failed");
      this.updatesWaiting.push({ docId: msg.docId, update: msg.update });
      return;
    }
    if (msg.type === "registry-changed") {
      // The set of folders/notes changed. The ACL set may also have shifted (a
      // new note the user can read, or one revoked), so re-evaluate that too —
      // this drops/back-fills docs.
      //
      // Deliberately NOT self-excluded: a note this client created itself must
      // still enter its readable set, or the background feed would silently drop
      // every teammate edit to that note until the next reconnect. Coalescing
      // (see `publishRegistryChanged`) is what makes this cheap — a 500-note
      // reconcile costs a handful of recomputes, not ~1,100.
      //
      // `if-changed` is what keeps a structural change from being announced as an
      // ACL change. A create/rename/move/delete can add or remove docs, and those
      // cases DO need `reauth`; what it never does is flip a permission on a doc
      // the client can already see. Sending `reauth` unconditionally made every
      // structural write cost every subscriber — the author included, since this
      // branch has no origin skip — a token re-mint (which tears the open note's
      // provider down and back up) plus a full registry pull, whose own writes
      // then published the next `registry-changed`. On a vault with work left to
      // do that never settled: the badge blinked Syncing/Synced indefinitely (#93).
      // Skipped only when EVERY origin folded into this window is ours; a window
      // that also carried someone else's change — or an unattributed one — lands.
      const selfOnly =
        this.clientId !== null &&
        msg.origins.length > 0 &&
        msg.origins.every((o) => o === this.clientId);
      // The readable set is recomputed either way — it must never go stale — but a
      // client is not told that its OWN writes changed what it can read. It made
      // those rows and already holds them, so the announcement bought nothing and
      // cost a great deal: registering notes grew this client's own readable set,
      // `if-changed` fired `reauth` straight back at it, the open note's provider
      // was torn down and rebuilt (badge: synced→offline→connecting→synced), and
      // the registry pull that followed published the next `registry-changed`. An
      // idle client reauthed itself nine times in half an hour that way.
      void this.refreshAcl({ reauth: selfOnly ? "never" : "if-changed", trigger: payload });
      // Self-exclusion applies to the re-pull too. This client already holds the
      // ids the API returned it, so asking it to re-pull its own writes is a
      // wasted round trip (listFolders + listNotes + a full client syncStructure).
      if (selfOnly) return;
      this.send({ t: "registry" });
      return;
    }
    if (msg.type === "meta-changed") {
      // A stamp moves no row and grants nothing, so the readable set is NOT
      // recomputed — that recompute, times every subscriber, times every
      // stamped doc, was the bulk of what one returning device cost the vault.
      // A current client folds it into a throttled pull (#262). The stamp has
      // no origin to skip; a frame that names its notes skips a connection
      // that can read none of them (its listing cannot change). Without ids
      // (an older instance, a mixed or oversized window), before the first
      // ACL read, or while a refresh is still landing (a note just created or
      // shared may not be in `readable` yet), everyone hears it as before.
      if (
        msg.docIds &&
        msg.docIds.length > 0 &&
        this.aclLoaded &&
        this.aclRefreshApplied >= this.aclRefreshStarted
      ) {
        const mine = msg.docIds.filter((id) => this.readable.has(id));
        if (mine.length === 0) return;
        if (msg.docIds.length <= EDIT_STAMPS_MAX && this.deps.loadEditStamps) {
          void this.sendEditStamps(payload, msg.docIds, mine);
          return;
        }
      }
      this.send({ t: "registry", meta: true });
      return;
    }
    if (msg.type === "activity-changed") {
      // Trash / shrink listings are filtered per reader on fetch, so this frame
      // names nothing and needs no ACL gate.
      this.send({ t: "activity" });
      return;
    }
    if (msg.type === "brake") {
      // Only the held user's own sockets; nobody else's app changes behaviour.
      if (msg.userId === this.userId) {
        this.send(
          msg.held
            ? {
                t: "brake",
                held: true,
                ...(msg.until !== undefined ? { until: msg.until } : {}),
                ...(msg.count !== undefined ? { count: msg.count } : {}),
              }
            : { t: "brake", held: false },
        );
      }
      return;
    }
    if (msg.type === "rejected") {
      // Only the user whose edit was dropped; the doc id is one they sent.
      if (msg.userId === this.userId) {
        this.send({ t: "rejected", docId: msg.docId, reason: msg.reason });
      }
      return;
    }
    if (msg.type === "member-removed") {
      // Only the departed user's own sockets. Tell a client that understands
      // the frame, then close regardless of cap: the membership is gone, so the
      // reconnect fails at the token mint (403) and stops there.
      if (msg.userId !== this.userId) return;
      if (this.caps.has("member-removed")) {
        this.send({ t: "member-removed", orgId: msg.orgId, userId: msg.userId, reason: msg.reason });
      }
      console.warn(
        `[vault-channel] closing user=${this.userId} vault=${this.vaultId ?? "?"}: membership ended (${msg.reason})`,
      );
      this.ws.close(WS_CLOSE_UNAUTHORIZED, "membership_ended");
      this.cleanup();
      return;
    }
    if (msg.type === "member-joined") {
      // Org-wide news, not doc-scoped — forward to every subscriber of this
      // vault so their roster refreshes and the join celebration fires live.
      this.send({ t: "member", name: msg.name });
      return;
    }
    if (msg.type === "org-changed") {
      // Org-wide like a join: every subscriber patches the vault's name/icon.
      this.send({ t: "org", ...msg.change });
      return;
    }
    if (msg.type === "appearance-changed") {
      // Org-wide like `org`: every member applies the vault's appearance.
      // Without the pinned folders this person can't see; one after the other,
      // so the newest is the last to arrive.
      const { change } = msg;
      const userId = this.userId;
      this.appearanceSends = this.appearanceSends.then(async () => {
        if (this.closed || !userId) return;
        const role = await orgRole(change.orgId, userId);
        const settings = await appearanceFor(userId, change.orgId, role, change.settings);
        if (role && !this.closed) this.send({ t: "appearance-changed", ...change, settings });
      }).catch((err: unknown) => console.warn("[vault-channel] appearance not sent:", (err as Error).message));
      return;
    }
    if (msg.type === "skills-changed") {
      // Org-wide like `appearance-changed`: skills are not doc-scoped, no ACL filter.
      this.send({ t: "skills-changed", orgId: msg.orgId });
      return;
    }
    if (msg.type === "sync-rules-changed") {
      // Org-wide: the rules are the vault's, every member applies the same ones.
      this.send({ t: "sync-rules-changed", orgId: msg.orgId, revision: msg.revision });
      return;
    }
    if (msg.type === "presence") {
      // Forward a teammate's viewing state — but only for docs this client may
      // read (ACL-safe). A null docId ("not viewing"/gone) always passes so the
      // client can clear that user from wherever it last showed them.
      const { presence } = msg;
      if (presence.docId === null || this.readable.has(presence.docId)) {
        this.send({ t: "presence", ...presence });
      }
      return;
    }
    if (msg.type === "voice") {
      // Vault-wide, like member-joined: audio is addressed to the team, and
      // vault membership is already proven by the token behind every connection.
      //
      // Membership ending publishes `member-removed`, which closes the departed
      // user's vault-channel sockets on every instance, so vault-wide frames
      // like this one stop reaching them at once rather than at token expiry.
      //
      // Two gates. Never echo to the speaker — they are hearing themselves live
      // and a loopback would be an echo, not a feature. And only send to clients
      // that advertised `voice`: this is a new BINARY frame, which an older
      // client would push through `decodeUpdateFrame` and apply as a corrupt doc
      // update.
      if (msg.speakerId === this.userId) return;
      if (!this.caps.has("voice")) return;
      // Shed rather than queue when the socket is already at its bound. Late
      // audio is worse than missing audio, and unlike a doc update there is
      // nothing to resync — the chunk is simply gone, which is what "ephemeral"
      // means here.
      if (this.bufferedBytes() >= this.deps.sendCapBytes) return;
      this.sendBinary(msg.frame);
      return;
    }
    if (msg.type === "presence-query") {
      // A newcomer joined — re-announce our current presence so they see us.
      if (this.myPresence && this.userId && this.vaultId) {
        void this.pubsub.publish(
          vaultTopic(this.vaultId),
          encodePubsubPresence({ userId: this.userId, ...this.myPresence }),
        );
      }
      return;
    }
    // acl-changed: re-evaluate; drop revoked docs, backfill newly-granted ones.
    this.aclMovedAt = this.aclRefreshStarted + 1;
    if (msg.type === "acl-changed" && this.userId && msg.users.includes(this.userId)) this.aclForMeAt = this.aclMovedAt;
    void this.refreshAcl({ trigger: payload });
  }

  private async refreshAcl(
    opts: { reauth?: "always" | "if-changed" | "never"; trigger?: object } = {},
  ): Promise<void> {
    if (!this.userId || !this.vaultId) return;
    if (!this.aclLoaded) {
      this.aclDirty = true;
      return;
    }
    const seq = ++this.aclRefreshStarted;
    let next: Set<string>;
    for (let attempt = 0; ; attempt++) {
      try {
        next = await this.readableFor(attempt === 0 ? opts.trigger : undefined);
        break;
      } catch (err) {
        console.error("Vault channel ACL refresh failed:", err);
        // Until the new set is known, what the old one allows may be gone:
        // updates wait. Never answered, the app reconnects and starts afresh.
        if (this.closed || seq < this.aclRefreshApplied) return;
        this.aclUnknownSince ??= seq;
        const wait = ACL_RETRY_MS[attempt];
        if (wait === undefined) return this.fail("acl refresh failed");
        await new Promise((r) => setTimeout(r, wait).unref?.());
        if (this.closed || seq < this.aclRefreshApplied) return;
      }
    }
    // A newer refresh already applied a fresher read: this one is stale.
    if (seq < this.aclRefreshApplied || this.closed) return;
    this.aclRefreshApplied = seq;
    const prev = this.readable;
    this.readable = next;
    if (this.aclUnknownSince !== null && seq >= this.aclUnknownSince) {
      this.aclUnknownSince = null;
      const waited = this.updatesWaiting;
      this.updatesWaiting = [];
      for (const u of waited) if (next.has(u.docId)) this.forwardLive(u.docId, u.update);
    }
    // A doc that fell out because it was DELETED is not a revocation: the
    // `registry` broadcast that accompanies a delete makes the client re-pull,
    // and the pull's tombstone list handles it as a delete (Trash-aware).
    // Only genuinely revoked ids go out as `revoked` / `drop`. A probe failure
    // keeps the old behaviour (everything that fell out is announced).
    const fellOut = [...prev].filter((d) => !next.has(d));
    let deletedNow = new Set<string>();
    if (fellOut.length > 0) {
      try {
        deletedNow = await this.deps.listDeletedAmong(this.vaultId, fellOut);
      } catch (err) {
        console.error("Vault channel tombstone probe (live) failed:", err);
      }
    }
    let lost = 0;
    let revoked = 0;
    let revokedBatch: string[] = [];
    for (const docId of prev) {
      if (!next.has(docId)) {
        if (deletedNow.has(docId)) {
          lost++;
          continue;
        }
        if (this.caps.has("revocation-batches")) {
          revokedBatch.push(docId);
          if (revokedBatch.length === REVOKED_CAP) {
            this.send({ t: "revoked", docIds: revokedBatch });
            revokedBatch = [];
          }
        } else {
          this.send({ t: "drop", docId });
        }
        revoked++;
        lost++;
      }
    }
    if (revokedBatch.length > 0) this.send({ t: "revoked", docIds: revokedBatch });
    const added = [...next].filter((d) => !prev.has(d));
    // The set of readable docs only shifts on add/remove — but a view↔edit change
    // (or a lock) leaves the set intact while flipping the OPEN note's editability.
    // The open note syncs over its own Hocuspocus socket, not this feed, so tell
    // the client to re-mint that doc's sync token; it reconnects read-only/edit to
    // match. Sent on every genuine ACL change (this channel is always-on) so
    // downgrades and unlocks both reach open editors in realtime without a reopen
    // (spec 04 §4) — `always` is therefore the default, and only the structural
    // caller opts out with `if-changed`, which still re-mints whenever the set
    // actually moved. A re-mint the client does not need is not free: it drops and
    // reopens the open note's socket.
    // `never` is for a change this very client authored: the drops above still go
    // out (losing access is news however it happened), but there is nothing to
    // re-mint for writes it made itself.
    const mode = opts.reauth ?? "always";
    if (mode !== "never" && (mode === "always" || added.length > 0 || lost > 0)) {
      // Said when this member's own readable set moved: a client whose earlier
      // re-pulls found nothing (other people's access changes) otherwise held
      // this one back up to 30 s, and a folder just shared took that long.
      // Also when the change was FOR this member and moved no doc (an empty
      // folder shared with them): the folder still has to reach their tree.
      // A teammate adding or deleting a note moves the set too, but nobody's
      // access: said for those, every member's app sent its refused notes again
      // each time anyone added a note. The `registry` frame covers them.
      // Consumed only by a refresh that saw the change and sends its `reauth`.
      const forMe = this.aclForMeAt > 0 && seq >= this.aclForMeAt;
      const aclMoved = this.aclMovedAt > 0 && seq >= this.aclMovedAt;
      if (forMe) this.aclForMeAt = 0;
      if (aclMoved) this.aclMovedAt = 0;
      const access = aclMoved || revoked > 0;
      this.send((access && (added.length > 0 || lost > 0)) || forMe ? { t: "reauth", readableChanged: true } : { t: "reauth" });
    }
    if (added.length > 0 && this.vaultId) {
      // We can now see docs we couldn't before — ask the vault to re-announce
      // presence so viewers of the newly-readable docs light up for us.
      void this.pubsub.publish(vaultTopic(this.vaultId), encodePubsubPresenceQuery());
    }
    // Large grants use the client's bounded HTTP bootstrap, with real download
    // progress. Flooding the live feed here bypasses its backfill counters.
    if (added.length >= 25 && this.caps.has("bulk-regrant")) {
      // Notes this very client just added land here too. Named (only while
      // nobody has edited them since), so it can see it sent every one itself
      // instead of downloading its own notes again. `readable` is already the
      // new set: an edit after this check arrives live.
      let own: string[] | null = mode === "never" && added.length <= REVOKED_CAP ? added : null;
      if (own) {
        try {
          if (await this.deps.anyEdited(own)) own = null;
        } catch {
          own = null; // unknown: the full download is always right
        }
        if (this.closed) return;
      }
      this.send(own ? { t: "bootstrap", docIds: own } : { t: "bootstrap" });
      return;
    }
    // Newly-readable docs: full backfill (client holds no state vector for them).
    await runPool(added, this.deps.concurrency, (docId) => this.sendDocBackfill(docId, undefined));
  }

  // ---- live fanout under backpressure (F2) --------------------------------

  /**
   * Forward one live update, or fold it into a full-state resend when this
   * connection is at its outbound bound.
   *
   * Withholding the raw op and re-sending the doc's FULL state later is not the
   * same as dropping it: a full state is self-contained, so it subsumes every
   * withheld op for that doc no matter what order things arrived in, and it
   * reaches the client as an ordinary binary update frame — the only inbound
   * shape the desktop implements (`VaultSyncEngine.onMessage` -> `applyUpdate`).
   * Forwarding the raw op instead, once we've withheld an earlier one, would be
   * the unsafe choice: `VaultDocStore.coldApply` applies a cold-tier update in a
   * transient Y.Doc it then destroys, so an op whose causal predecessor is
   * missing is silently discarded rather than parked.
   */
  private forwardLive(docId: string, update: Uint8Array): void {
    if (this.pendingResync.has(docId) || this.resyncing.has(docId)) {
      // A resend for this doc is already owed. Re-mark (a resend now in flight
      // may have read Postgres before this op landed) and forward nothing.
      this.pendingResync.add(docId);
      this.kickResync();
      return;
    }
    if (this.bufferedBytes() >= this.deps.sendCapBytes) {
      this.pendingResync.add(docId);
      this.kickResync();
      return;
    }
    this.sendBinary(encodeWsUpdate(docId, update));
  }

  /** Ensure exactly one resend drain loop is running. */
  private kickResync(): void {
    if (this.resyncDraining || this.closed) return;
    this.resyncDraining = true;
    void this.drainResync().finally(() => {
      this.resyncDraining = false;
      // A doc re-marked between the loop's last check and here would otherwise
      // sit owed forever, so re-arm rather than wait for the next live update.
      if (!this.closed && this.pendingResync.size > 0) this.kickResync();
    });
  }

  private async drainResync(): Promise<void> {
    while (!this.closed && this.pendingResync.size > 0) {
      const docId = this.pendingResync.values().next().value;
      if (docId === undefined) return;
      // Move to `resyncing` (no await between the two, so nothing can observe
      // the doc as unowed) — live updates arriving during the read re-mark it.
      this.pendingResync.delete(docId);
      this.resyncing.add(docId);
      try {
        // No client state vector -> full state. `sendDocBackfill` parks on the
        // cap before it reads Postgres, exactly like the initial backfill.
        await this.sendDocBackfill(docId, undefined);
      } finally {
        this.resyncing.delete(docId);
      }
    }
  }

  // ---- outbound capacity + stall detection (F2) ---------------------------

  /** Bytes this connection is retaining. Every frame we produce is handed
   *  straight to `ws.send()` and nothing waits anywhere else, so the socket
   *  queue IS the whole footprint. Fakes without `bufferedAmount` read as 0. */
  private bufferedBytes(): number {
    const n = this.ws.bufferedAmount;
    return typeof n === "number" && Number.isFinite(n) ? n : 0;
  }

  /**
   * Park until the socket is back under the cap. Resolves `true` if the caller
   * may proceed, `false` if the connection died while parked. Waiters are woken
   * in FIFO order by a single per-connection sampler, so admissions can't
   * reorder relative to each other; the frames they produce are for distinct
   * docs anyway (the pool visits each doc once, and `resyncing` serialises a
   * doc's resends), so per-doc order is preserved regardless.
   */
  private async awaitSendCapacity(): Promise<boolean> {
    while (!this.closed && this.ws.readyState === this.ws.OPEN) {
      if (this.bufferedBytes() < this.deps.sendCapBytes) return true;
      await new Promise<void>((resolve) => {
        this.capacityWaiters.push(resolve);
        this.startSampler();
      });
    }
    return false;
  }

  private startSampler(): void {
    if (this.sampler) return;
    this.drained = this.sentBytes - this.bufferedBytes();
    this.lastProgressAt = Date.now();
    const timer = setInterval(() => this.sample(), this.deps.sendPollMs);
    timer.unref?.();
    this.sampler = timer;
  }

  private stopSampler(): void {
    if (!this.sampler) return;
    clearInterval(this.sampler);
    this.sampler = null;
  }

  private sample(): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      this.stopSampler();
      this.releaseWaiters();
      return;
    }
    const drained = this.sentBytes - this.bufferedBytes();
    if (drained > this.drained) {
      this.drained = drained;
      this.lastProgressAt = Date.now();
    }
    if (this.bufferedBytes() < this.deps.sendCapBytes) {
      this.releaseWaiters();
      // Woken producers re-check and re-park (restarting the sampler) if they
      // refill the queue; nothing to watch until then.
      if (this.capacityWaiters.length === 0) this.stopSampler();
      return;
    }
    // Still at the bound. The ONLY close criterion is that no byte at all has
    // left the socket for the whole window — a peer draining even a trickle
    // keeps moving `drained` and is paced for as long as it takes.
    if (Date.now() - this.lastProgressAt >= this.deps.sendStallMs) {
      console.warn(
        `Vault channel terminating a non-draining connection (user=${this.userId ?? "?"} ` +
          `vault=${this.vaultId ?? "?"}): ${this.bufferedBytes()} bytes queued, ` +
          `0 bytes drained in ${this.deps.sendStallMs}ms`,
      );
      this.abort("send stall");
    }
  }

  private releaseWaiters(): void {
    if (this.capacityWaiters.length === 0) return;
    const waiters = this.capacityWaiters;
    this.capacityWaiters = [];
    for (const wake of waiters) wake();
  }

  /**
   * Hard teardown for a socket we can no longer talk to. `terminate()` destroys
   * it immediately (a graceful `close()` only queues a close frame behind
   * whatever is already stuck), then we run the normal close path — which is
   * what clears this user's presence and releases the PubSub subscription.
   * `terminate()` emits `close`, so `cleanup()` is reached either way; calling it
   * directly keeps fakes without `terminate` working too.
   */
  private abort(reason: string): void {
    if (this.closed) return;
    this.lastAbortReason = reason;
    // Force-closes are rare and always worth a line: a client stuck in a
    // reconnect loop is otherwise invisible from the server side.
    console.warn(
      `[vault-channel] aborting user=${this.userId ?? "?"} vault=${this.vaultId ?? "?"}: ${reason}`,
    );
    try {
      if (typeof this.ws.terminate === "function") this.ws.terminate();
      else this.ws.close();
    } catch {
      /* already gone */
    }
    this.cleanup();
  }

  /**
   * One of this user's computers was signed out (http/routes/computers.ts):
   * close so every app reconnects. The signed-out one fails at the token mint
   * (its session is gone); the others are back at once.
   */
  reconnectIfUser(userId: string): boolean {
    if (this.closed || this.userId !== userId) return false;
    try {
      this.ws.close(1012, "signed_out_elsewhere");
    } catch {
      /* already gone */
    }
    return true;
  }

  /** Forward a release hint once this connection has authenticated. */
  hintVersionAvailable(version: string): boolean {
    if (!this.helloSeen || !this.userId) return false;
    this.send({ t: "version-available", version });
    return true;
  }

  /** Forward a messages hint once this connection has authenticated, if its
   *  client advertises the `messages` cap. */
  hintMessagesChanged(): boolean {
    if (!this.helloSeen || !this.userId || !this.caps.has(MESSAGES_CAP)) return false;
    this.send({ t: "messages-changed" });
    return true;
  }

  private send(control: ServerControl): void {
    // Control frames are never withheld: they're tens of bytes and losing one is
    // a correctness bug (a dropped `drop` leaves revoked content live on the
    // client; a dropped `ready` leaves it stuck "connecting"). They may therefore
    // push the socket queue past the cap, by the total size of the control frames
    // issued while it is blocked — bounded in time by the stall check, which
    // terminates a peer that is draining none of them.
    this.write(JSON.stringify(control), false);
  }

  private sendBinary(bytes: Uint8Array): void {
    this.write(bytes, true);
  }

  /**
   * The one place bytes leave this connection. `ws` owns a single outbound FIFO
   * per socket and writes in call order, so handing frames straight over is what
   * preserves global ordering — there is no second queue for a later frame to
   * jump. A frame is indivisible, so a send may take the queue up to `cap +
   * frame`; with `backfillConcurrency` producers admitted together the peak is
   * `cap + concurrency × largest frame` (see `config.vaultSendCapBytes`).
   */
  private write(payload: string | Uint8Array, binary: boolean): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.sentBytes +=
      typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
    this.ws.send(payload, { binary });
  }

  /**
   * Refuse this connection, telling the client WHY in the close frame.
   *
   * The `{t:"err"}` message races the close and routinely loses, so the code is
   * the only signal the client can rely on. Closing with no code at all (which is
   * what a bare `ws.close()` sends — 1005) left a rejected token indistinguishable
   * from a rebooting server, so the client blind-retried a credential the server
   * had already refused, all the way up its backoff ladder. Keep these in lockstep
   * with `WS_CLOSE_*` in `desktop/src/lib/sync/vaultSyncEngine.ts`.
   */
  private fail(message: string, code: number = WS_CLOSE_PROTOCOL): void {
    console.warn(
      `[vault-channel] refusing user=${this.userId ?? "?"} vault=${this.vaultId ?? "?"}: ${message}`,
    );
    this.send({ t: "err", message });
    this.ws.close(code, message.slice(0, 120));
    if (this.deps.raw && !this.helloSeen) {
      // Whatever more it sends is not read: it hears why, then the socket goes.
      this.ws.pause?.();
      setTimeout(() => this.ws.terminate?.(), REFUSED_LINGER_MS).unref?.();
    }
    this.cleanup();
  }

  private cleanup(): void {
    if (this.closed) {
      // Idempotent, but a late abort()/close() still needs the timers gone.
      this.stopSampler();
      this.releaseWaiters();
      return;
    }
    this.closed = true;
    clearTimeout(this.helloTimer);
    clearTimeout(this.turnIdleTimer);
    this.leavePreHello?.();
    this.leavePreHello = null;
    this.deps.raw?.off("data", this.onArriving);
    this.freeHelloBytes();
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.giveBackHelloTurn();
    this.stopSampler();
    // Unpark every producer so its `awaitSendCapacity` returns false and the
    // pool unwinds instead of holding this connection's state alive.
    this.releaseWaiters();
    this.pendingResync.clear();
    this.resyncing.clear();
    this.deps.onGone(this);
    // Tell the vault this user is gone so teammates clear their presence dot.
    // Guard on `announced` so we only emit for connections that ever appeared.
    if (this.announced && this.userId && this.vaultId) {
      const { name = "", color = "", status = "" } = this.myPresence ?? {};
      void this.pubsub.publish(
        vaultTopic(this.vaultId),
        encodePubsubPresence({ userId: this.userId, docId: null, name, color, status }),
      );
      this.announced = false;
    }
    if (this.releaseKey) {
      this.releaseKey();
      this.releaseKey = null;
    }
    if (this.docCrypto) {
      this.docCrypto.key.fill(0);
      this.docCrypto = null;
    }
    if (this.unsubscribeUser) {
      this.unsubscribeUser();
      this.unsubscribeUser = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }
}

/** Normalize whatever `ws` hands a binary message handler (Buffer, ArrayBuffer,
 *  or a fragment array) into one flat Uint8Array. */
function toBuffer(data: unknown): Buffer {
  return Buffer.isBuffer(data) ? data : typeof data === "string" ? Buffer.from(data) : Buffer.from(toBytes(data));
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (ArrayBuffer.isView(data)) {
    const v = data as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  return new Uint8Array(0);
}

/** Run `fn` over items with at most `limit` in flight. Errors are swallowed per
 *  item (each fn already logs), so one bad doc never aborts the whole backfill. */
async function runPool<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const workers = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await fn(item).catch(() => {});
    }
  });
  await Promise.all(workers);
}
