import { noteLastSeenForVault } from "./members/last-seen.js";
import { HASH_OLD_SESSIONS_AFTER_MS, hashOldSessions } from "./auth/session-store.js";
import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import { config } from "./config.js";
import { createApp } from "./http/app.js";
import {
  createSyncServer,
  disconnectDoc,
  disconnectUserInVault,
  disconnectUserEverywhere,
  evictDoc,
} from "./sync/hocuspocus.js";
import { attachSyncUpgrade } from "./sync/http-upgrade.js";
import { createPubSub } from "./sync/pubsub.js";
import { createKickFanout } from "./sync/kicks.js";
import { connectSetGenerations } from "./permissions/set-builds.js";
import { VaultChannel } from "./sync/vault-channel.js";
import {
  setAppearanceChangedPublisher,
  setMemberJoinedPublisher, setMemberRemovedPublisher,
  setOrgChangedPublisher,
  setSkillsChangedPublisher,
  setSyncRulesChangedPublisher,
} from "./sync/member-events.js";
import { publishUserEvent, setUserEventPublisher } from "./sync/user-events.js";
import { setMessagesPublisher } from "./messages/events.js";
import { flushIndexQueue, indexOrphanedMarks, setLiveDocLookup } from "./index/indexer.js";
import { runShutdown } from "./shutdown.js";
import { startBlobGc, stopBlobGc } from "./blobs/gc.js";
import { startTrashPurge, stopTrashPurge } from "./trash/scheduler.js";
import { startKeyRecovery, stopKeyRecovery } from "./crypto/key-recovery.js";
import { resolvePepperAtBoot } from "./auth/pepper-boot.js";
import { resolveMasterKeyAtBoot } from "./crypto/master-key.js";
import { startServerKeys, stopServerKeys } from "./crypto/server-keys.js";
import { startCryptoBackfill, stopCryptoBackfill } from "./crypto/backfill.js";
import { startTokenExpiry, stopTokenExpiry } from "./mcp/token-expiry.js";
import { setLapseNotifier, startLapseScheduler, stopLapseScheduler } from "./billing/lapse.js";
import { formatDocName } from "./sync/doc-name.js";
import { setTrashActivityPublisher } from "./trash/activity.js";
import { startInvitationSweep, stopInvitationSweep } from "./invitations/scheduler.js";
import { setInvitationActivityPublisher } from "./invitations/sweep.js";
import { pool } from "./db/pool.js";
import { flushMcpTokenUsage } from "./mcp/tokens.js";
import { invalidateReadableCache } from "./permissions/readable-cache.js";
import { createDocWriter } from "./mcp/doc-writer.js";
import { createVersionCapture, isFirstContent, type VersionCapture } from "./versions/capture.js";
import {
  BrakeGrowthCoalescer,
  isShrinkHeld,
  setShrinkBrakeGrowHook,
  setShrinkBrakeHook,
  setShrinkBrakeReleaseHook,
  setShrinkHook,
  shrinkBrake,
} from "./versions/shrink-guard.js";
import { recordBrakeEngaged, updateBrakeCount } from "./versions/brake-events.js";
import { createReleaseWatch, releaseWatchConfig, setActiveReleaseWatch } from "./sync/release-watch.js";
import { setReleaseAvailability } from "./http/client-version.js";
import { setSignedOutPublisher } from "./http/routes/computers.js";
import {
  loadTopUpWindow,
  maybeDailyCheckpoint,
  topUpCheckpoint,
} from "./versions/checkpoints.js";

/**
 * Entry point. Runs two listeners in one Node process:
 *   - HTTP API (Hono + Better Auth) on PORT (default 3010). The Hocuspocus
 *     sync WebSocket is ALSO reachable here at /sync, via the same shared
 *     instance below — this is what single-port deploys (Docker/Railway) use.
 *   - Hocuspocus WebSocket sync on HOCUSPOCUS_PORT (default 3011), kept
 *     as-is for back-compat with existing desktop builds and local dev.
 * See README "Ports".
 */
/**
 * Last line of defence for the whole process.
 *
 * Node 22 exits on an unhandled rejection, and this server has hooks it does not
 * own the call sites of — Hocuspocus invokes `onChange` unawaited and uncaught,
 * so one rejected query there used to end the process and drop every connected
 * client. Each call site still handles its own errors (see `onChange`); this
 * catches the ones nobody anticipated rather than trading a degraded request for
 * a total outage.
 *
 * `uncaughtException` is the same bargain and the more dangerous one — the
 * process continues with unknown state — but for a relay whose durable state is
 * in Postgres, a logged exception beats every open socket dying at once. A
 * supervisor restart is still the right answer to a *repeating* one, which is
 * why these are loud.
 */
function installProcessGuards(): void {
  process.on("unhandledRejection", (reason) => {
    console.error("[process] unhandled promise rejection (keeping the process alive):", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[process] uncaught exception (keeping the process alive):", err);
  });
}

/**
 * How long a clean stop may take before the process exits anyway. Below the
 * platform's grace period (`drainingSeconds`, app/.railway/railway.ts).
 */
const SHUTDOWN_DEADLINE_MS = 25_000;
/** After the old process's grace period (`drainingSeconds`), with room to spare. */
const ORPHAN_MARKS_DELAY_MS = 90_000;
const ORPHAN_MARKS_EVERY_MS = 60 * 60_000;
const ORPHAN_MARKS_MIN_AGE_MS = 10 * 60_000;
/** The open documents get this long to close; then the search rows and versions are written regardless. */
const SHUTDOWN_DOCUMENTS_MS = 10_000;

async function main() {
  installProcessGuards();
  // The account-key pepper is settled before anything can hash or verify a
  // password; a changed or missing one stops the boot instead of silently
  // breaking every peppered sign-in (auth/pepper-boot.ts).
  const pepper = await resolvePepperAtBoot();
  if (pepper !== "off") console.log(`[auth] account-key pepper: ${pepper === "env" ? "from ACCOUNT_KEY_PEPPER" : "generated by this server, kept in the database"}`);
  // The master key that wraps every vault key (crypto/master-key.ts). Refuses
  // to start on a key that would leave the stored vault keys unreadable.
  const master = await resolveMasterKeyAtBoot();
  if (master !== "off") {
    console.log(`[server-keys] master key: ${master === "env" ? "from VAULT_MASTER_KEY" : "generated by this server, kept in the database"}`);
    await startServerKeys();
  }
  // Vault replication channel (spec 05): pub/sub is in-memory unless REDIS_URL
  // is set, in which case fanout spans instances (HA / rolling deploys).
  const pubsub = await createPubSub(config.redisUrl);
  const vaultChannel = new VaultChannel({
    pubsub,
    // A client (re)connecting during a shrink-brake hold is told why (#252).
    brakeState: (userId, vaultId) => shrinkBrake.holdOf(userId, vaultId),
    noteLastSeen: noteLastSeenForVault,
  });

  // Every publish below is fire-and-forget, and every one of them can reject
  // (pub/sub is Redis when REDIS_URL is set). `void promise` does NOT handle a
  // rejection — it only silences the linter — so an un-caught one is an
  // unhandled rejection, which Node 22 treats as fatal: a momentary Redis blip
  // would kill the server. `announceMemberJoined`'s own try/catch doesn't help
  // either; it wraps the synchronous call, which returns immediately.
  //
  // So the `.catch` goes INSIDE the `void`, at every site. A broadcast that
  // doesn't land is a client that refreshes a little later; a crashed process is
  // every client dropping at once.
  const broadcastFailed = (what: string) => (err: unknown) =>
    console.error(`[vault-channel] ${what} publish failed:`, err);

  // Let the HTTP/auth layer announce member joins onto the vault channel, so
  // connected teammates refresh their roster + celebrate without a reload.
  setMemberJoinedPublisher((vaultId, name) => {
    void vaultChannel.publishMemberJoined(vaultId, name).catch(broadcastFailed("member-joined"));
  });
  // Invitations reach the invitee's open apps live, on whatever vault channel
  // they have open (sync/user-events.ts).
  setUserEventPublisher((userId, event) => {
    void publishUserEvent(pubsub, userId, event).catch(broadcastFailed("user-event"));
  });
  // One of a person's sign-ins was ended ("Sign it out"): close their
  // live sockets; the signed-out computer fails at the token mint, the
  // others reconnect at once.
  // Sent over the pub/sub, so every server instance closes its own (with
  // several instances, or during a rolling deploy, the signed-out computer may
  // be connected to another one than the one that took the click).
  const SIGNED_OUT_TOPIC = "signed-out";
  await pubsub.subscribe(SIGNED_OUT_TOPIC, (payload) => {
    const userId = new TextDecoder().decode(payload);
    if (!userId) return;
    try {
      // (`sync` is created below; a message arriving before that finds nothing to close.)
      disconnectUserEverywhere(sync, userId);
      vaultChannel.reconnectUser(userId);
    } catch (err) {
      console.error("[sign-ins] closing connections failed:", (err as Error).message);
    }
  });
  // Note-socket kicks reach every instance (sync/kicks.ts). (`sync` is created
  // below; these only run on a request or a message, after startup.)
  // Readable-set announcements reach every instance (permissions/set-builds.ts).
  // …and drop this instance's display-only readable sets too.
  await connectSetGenerations(pubsub, invalidateReadableCache);
  const kicks = await createKickFanout(pubsub, {
    vault: (vaultId) => {
      const prefix = formatDocName(vaultId, "");
      for (const [name, doc] of sync.hocuspocus.documents) {
        if (!name.startsWith(prefix)) continue;
        for (const conn of doc.getConnections()) conn.close();
      }
    },
    doc: (vaultId, docId) => disconnectDoc(sync, vaultId, docId),
    evict: (vaultId, docId) => evictDoc(sync, vaultId, docId),
    user: (vaultId, userId) => void disconnectUserInVault(sync, vaultId, userId),
  });
  setSignedOutPublisher((userId) => {
    void pubsub.publish(SIGNED_OUT_TOPIC, new TextEncoder().encode(userId)).catch(broadcastFailed("signed-out"));
  });
  // A removed/departed member's vault-channel sockets are told and closed.
  setMemberRemovedPublisher((vaultId, orgId, userId, reason) => {
    // …and their per-doc sockets too. Our own DELETE route kicks every doc,
    // but Better Auth's remove-member / leave paths only reach this publisher:
    // without this an open note kept streaming to a removed member until the
    // token expired. A reconnect fails at onAuthenticate (no membership).
    // (`sync` is created below; this only runs on a request, after startup.)
    kicks.user(vaultId, userId);
    void vaultChannel
      .publishMemberRemoved(vaultId, orgId, userId, reason)
      .catch(broadcastFailed("member-removed"));
  });
  // A vault rename / icon change reaches teammates' switchers live (#306).
  setOrgChangedPublisher((vaultId, change) => {
    void vaultChannel.publishOrgChanged(vaultId, change).catch(broadcastFailed("org-changed"));
  });
  // A vault appearance change applies live on every member's app.
  setAppearanceChangedPublisher((vaultId, change) => {
    void vaultChannel
      .publishAppearanceChanged(vaultId, change)
      .catch(broadcastFailed("appearance-changed"));
  });
  // A skill publish / delivery change reaches every member's desktop skills sync.
  setSkillsChangedPublisher((vaultId, orgId) => {
    void vaultChannel
      .publishSkillsChanged(vaultId, orgId)
      .catch(broadcastFailed("skills-changed"));
  });
  // A sync-rules change (#401) reaches every member's desktop.
  setSyncRulesChangedPublisher((vaultId, orgId, revision) => {
    void vaultChannel
      .publishSyncRulesChanged(vaultId, orgId, revision)
      .catch(broadcastFailed("sync-rules-changed"));
  });
  // Soft delete / restore / purge → open Activity feeds refetch Trash (#260).
  // Messages (messages/events.ts): "all" rides the one process-wide topic every
  // instance listens on; "user" rides that user's topic like invitations do.
  await vaultChannel.listenForMessages();
  setMessagesPublisher((event) => {
    if (event.scope === "all") {
      void vaultChannel.publishMessagesChanged().catch(broadcastFailed("messages-changed"));
    } else {
      void publishUserEvent(pubsub, event.userId, { t: "messages-changed" }).catch(
        broadcastFailed("messages-changed"),
      );
    }
  });
  setTrashActivityPublisher((vaultId) => {
    void vaultChannel.publishActivityChanged(vaultId).catch(broadcastFailed("activity-changed"));
  });

  // An invitation expired unaccepted → the inviter's and the admins' Activity
  // feeds refetch (#268). Notices are per org; the channel is per collection.
  setInvitationActivityPublisher((organizationId) => {
    void pool
      .query<{ id: string }>("SELECT id FROM vaults WHERE organization_id = $1", [organizationId])
      .then(({ rows }) => Promise.all(rows.map((r) => vaultChannel.publishActivityChanged(r.id))))
      .catch(broadcastFailed("activity-changed"));
  });

  // Version capture is created below (it needs the doc writer, which needs the
  // sync server, which needs this hook) — hence the late binding. Every edit,
  // however it arrived, ends up in exactly one place.
  let versionCapture: VersionCapture | null = null;
  const noteEdited = (
    vaultId: string,
    docId: string,
    userId: string | null,
    source?: string | null,
  ) => versionCapture?.touch(vaultId, docId, userId, source);

  // Every persisted doc change is fanned out to background vault subscribers.
  const sync = createSyncServer(
    config.hocuspocusPort,
    (vaultId, docId, update) => {
      void vaultChannel
        .publishDocUpdate(vaultId, docId, update)
        .catch(broadcastFailed("doc-update"));
    },
    noteEdited,
    // A read-only socket's dropped edit becomes a `rejected` frame for its user.
    (vaultId, docId, userId) => {
      void vaultChannel.publishRejected(vaultId, userId, docId).catch(broadcastFailed("rejected"));
    },
  );
  await sync.listen();
  // The indexer reads a loaded doc's text from memory rather than reloading it
  // from Postgres after every debounced edit burst.
  setLiveDocLookup((vaultId, docId) => sync.hocuspocus.documents.get(formatDocName(vaultId, docId)));
  // Re-indexes a stopped process had scheduled but not run: only their marks
  // are read, once, after the old process has had its grace period.
  const startedAt = performance.now();
  const orphanMarksTimer = setTimeout(() => {
    indexOrphanedMarks(performance.now() - startedAt, undefined, { pauseMs: 200 })
      .then((n) => n > 0 && console.log(`[indexer] indexed ${n} note(s) a restart had left waiting.`))
      .catch((err) => console.error("[indexer] restart re-index failed:", err));
  }, ORPHAN_MARKS_DELAY_MS);
  orphanMarksTimer.unref?.();
  setTimeout(() => {
    hashOldSessions().catch((err) => console.error("[auth] converting old sign-ins failed:", (err as Error).message));
  }, HASH_OLD_SESSIONS_AFTER_MS).unref?.();
  // And hourly after that: a mark an overlapping old process wrote and never
  // got to (it was killed) would otherwise wait for the next restart. Marks
  // younger than ten minutes may still belong to a live timer here.
  const orphanMarksEvery = setInterval(() => {
    indexOrphanedMarks(ORPHAN_MARKS_MIN_AGE_MS, undefined, { pauseMs: 200 })
      .then((n) => n > 0 && console.log(`[indexer] indexed ${n} note(s) a stopped process had left waiting.`))
      .catch((err) => console.error("[indexer] waiting re-index failed:", err));
  }, ORPHAN_MARKS_EVERY_MS);
  orphanMarksEvery.unref?.();

  // Both structural and ACL changes drop this instance's display-only readable
  // sets for the vault first (#261, `permissions/readable-cache.ts`).
  const onRegistryChanged = (vaultId: string, originId: string | null) => {
    invalidateReadableCache(vaultId);
    void vaultChannel
      .publishRegistryChanged(vaultId, originId)
      .catch(broadcastFailed("registry-changed"));
  };

  // The detached write path never reaches Hocuspocus, so it reports edits here.
  const docWriter = createDocWriter(
    sync,
    (vaultId, docId, update) => vaultChannel.publishDocUpdate(vaultId, docId, update),
    noteEdited,
  );

  // A single update that wipes most of a note keeps the text it replaced (#200).
  // …and every open Activity feed in the vault refetches once it is stored
  // (#260), instead of polling for it.
  // The writer's own key rides along (W3); `preShrink` copies it synchronously.
  setShrinkHook((vaultId, docId, previousText, _userId, crypto) => {
    void (versionCapture?.preShrink(vaultId, docId, previousText, crypto) ?? Promise.resolve())
      .then(() => vaultChannel.publishActivityChanged(vaultId))
      .catch(broadcastFailed("activity-changed"));
  });
  // A BURST of them from one user in one vault engages the brake (#252): kick
  // that user's live sockets there so they reconnect read-only for the hold,
  // tell their app why (a `brake` frame, never `rejected`), and record it for
  // the vault's owners/admins, whose Activity refetches.
  //
  // When the hold ends — it lapses, or an owner/admin releases it — the user's
  // sockets are kicked again so they reconnect WRITABLE, and their app hears
  // `brake { held: false }`. Without that the read-only re-admission outlived
  // the hold until something else happened to reconnect them.
  const lapseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const brakeKey = (vaultId: string, userId: string) => `${vaultId}\u0000${userId}`;
  const brakeLifted = (vaultId: string, userId: string) => {
    const closed = disconnectUserInVault(sync, vaultId, userId);
    if (closed > 0) {
      console.info(`[versions] shrink brake lifted: reconnecting ${closed} connection(s) in vault ${vaultId}`);
    }
  };
  // The recorded event of each live hold, so its count can be corrected as
  // in-flight shrinks keep arriving after it engaged (#275).
  const brakeEventIds = new Map<string, Promise<string | null>>();
  const brakeGrowth = new BrakeGrowthCoalescer(1_000, (vaultId, userId) => {
    const hold = shrinkBrake.holdOf(userId, vaultId);
    const eventId = brakeEventIds.get(brakeKey(vaultId, userId));
    if (!hold || !eventId) return; // lapsed or released meanwhile
    const count = hold.count;
    void vaultChannel
      .publishBrake(vaultId, userId, { held: true, until: hold.until, count })
      .catch(broadcastFailed("brake"));
    void eventId
      .then((id) => (id ? updateBrakeCount(id, count) : false))
      .then((changed) => (changed ? vaultChannel.publishActivityChanged(vaultId) : undefined))
      .catch((err) => console.error("[versions] shrink brake count update failed:", err));
  });
  setShrinkBrakeGrowHook((vaultId, userId) => brakeGrowth.grew(vaultId, userId));
  setShrinkBrakeHook((vaultId, userId, hold) => {
    const closed = disconnectUserInVault(sync, vaultId, userId);
    console.warn(`[versions] shrink brake: closed ${closed} live connection(s) in vault ${vaultId}`);
    void vaultChannel
      .publishBrake(vaultId, userId, { held: true, until: hold.until, count: hold.count })
      .catch(broadcastFailed("brake"));
    const key = brakeKey(vaultId, userId);
    const recorded = recordBrakeEngaged(vaultId, userId, hold.count, new Date(hold.until)).then(
      (id) => {
        void vaultChannel.publishActivityChanged(vaultId).catch(broadcastFailed("activity-changed"));
        return id;
      },
      (err) => {
        console.error("[versions] shrink brake record failed:", err);
        return null;
      },
    );
    brakeEventIds.set(key, recorded);
    clearTimeout(lapseTimers.get(key));
    const timer = setTimeout(() => {
      lapseTimers.delete(key);
      if (isShrinkHeld(userId, vaultId)) return; // re-engaged meanwhile: its own timer
      brakeEventIds.delete(key);
      brakeGrowth.cancel(vaultId, userId);
      brakeLifted(vaultId, userId);
      void vaultChannel.publishBrake(vaultId, userId, { held: false }).catch(broadcastFailed("brake"));
      void vaultChannel.publishActivityChanged(vaultId).catch(broadcastFailed("activity-changed"));
    }, Math.max(0, hold.until - Date.now()) + 50);
    timer.unref?.();
    lapseTimers.set(key, timer);
  });
  // Release (owner/admin, `http/routes/shrink-brake.ts`): every instance drops
  // its own hold and re-admits that user's sockets writable — the hold is
  // in-memory per process, so the release travels over pub/sub (in-memory by
  // default, Redis when REDIS_URL spans instances).
  const BRAKE_RELEASE_TOPIC = "shrink-brake:release";
  await pubsub.subscribe(BRAKE_RELEASE_TOPIC, (payload) => {
    try {
      const { vaultId, userId } = JSON.parse(new TextDecoder().decode(payload)) as {
        vaultId?: unknown;
        userId?: unknown;
      };
      if (typeof vaultId !== "string" || typeof userId !== "string") return;
      shrinkBrake.release(userId, vaultId);
      const key = brakeKey(vaultId, userId);
      clearTimeout(lapseTimers.get(key));
      lapseTimers.delete(key);
      brakeEventIds.delete(key);
      brakeGrowth.cancel(vaultId, userId);
      brakeLifted(vaultId, userId);
    } catch (err) {
      console.error("[versions] shrink brake release message failed:", err);
    }
  });
  setShrinkBrakeReleaseHook((vaultId, userId) => {
    void pubsub
      .publish(BRAKE_RELEASE_TOPIC, new TextEncoder().encode(JSON.stringify({ vaultId, userId })))
      .catch(broadcastFailed("brake-release"));
    void vaultChannel.publishBrake(vaultId, userId, { held: false }).catch(broadcastFailed("brake"));
    void vaultChannel.publishActivityChanged(vaultId).catch(broadcastFailed("activity-changed"));
  });

  versionCapture = createVersionCapture({
    docWriter,
    // Version capture's only broadcast is the "last edited by" stamp, which
    // moves no row and grants nothing — so it goes out as a meta-only frame,
    // not a structural `registry-changed` that made every subscriber recompute
    // its readable set and re-pull the whole registry per stamped doc (#262).
    // The stamped note's id lets the channel skip members who cannot read it.
    onRegistryChanged: (vaultId, _originId, docId) =>
      void vaultChannel
        .publishMetaChanged(vaultId, docId ? [docId] : undefined)
        .catch(broadcastFailed("meta-changed")),
    idleMs: config.versionIdleMs,
    // Activity-triggered daily checkpoint — no scheduler, and the freshness
    // test runs under a per-vault advisory lock so instances don't stampede.
    dailyCheckpoint: (vaultId) => maybeDailyCheckpoint({ vaultId, docWriter }),
    // A doc's first content (any route) never triggers the daily checkpoint,
    // and tops up the newest one if it stored that doc structure-only.
    firstContent: (docId) => isFirstContent(docId),
    checkpointTopUp: {
      window: (vaultId) => loadTopUpWindow(pool, vaultId),
      apply: (vaultId, checkpointId, docIds) =>
        topUpCheckpoint(pool, docWriter, vaultId, checkpointId, docIds),
    },
  });

  const app = createApp({
    disconnectDoc: (vaultId, docId) => kicks.doc(vaultId, docId),
    evictDoc: (vaultId, docId) => kicks.evict(vaultId, docId),
    // Share create/revoke → subscribers re-evaluate their readable-doc set.
    onAclChanged: (vaultId, users) => {
      invalidateReadableCache(vaultId);
      void vaultChannel.publishAclChanged(vaultId, users).catch(broadcastFailed("acl-changed"));
    },
    // Folder/note create/rename/move/delete → subscribers re-pull the registry.
    // Coalesced per vault inside the channel, and skipped for the client whose
    // own write caused it (`originId`).
    onRegistryChanged,
    // MCP tools write notes through the same sync server, so AI edits persist,
    // re-index, and broadcast exactly like a human edit — to open editors via
    // Hocuspocus when the doc is live, and to background subscribers via this
    // publisher when it isn't (the detached path never reaches Hocuspocus, so
    // it has to fan out itself).
    //
    // Returned, not `void`ed: `DocUpdatePublisher` accepts a promise so the
    // doc-writer awaits and swallows a rejection on our behalf.
    docWriter,
  });

  const httpServer = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`HTTP API listening on http://localhost:${info.port}`);
    console.log(`Hocuspocus sync listening on ws://localhost:${config.hocuspocusPort}`);
    console.log(`Hocuspocus sync also reachable at ws://localhost:${info.port}/sync`);
    console.log(`Vault sync channel at ws://localhost:${info.port}${config.vaultSyncPath}`);
  }) as HttpServer;

  // Same `sync` instance as HOCUSPOCUS_PORT, so auth/persistence/disconnectDoc
  // apply identically regardless of which port a client connects through.
  const syncWss = attachSyncUpgrade(httpServer, sync, [config.vaultSyncPath]);
  // Vault replication channel shares the HTTP port at config.vaultSyncPath. Its
  // upgrade handler ignores non-matching paths, so it coexists with /sync.
  const vaultWss = vaultChannel.attachUpgrade(httpServer);

  // New desktop release → hint connected apps to check now (#269). Off with
  // RELEASE_MANIFEST_URL=off or RELEASE_POLL_MINUTES=0; an offline host just
  // never sends the hint.
  const releaseCfg = releaseWatchConfig();
  const releaseWatch = releaseCfg
    ? createReleaseWatch({
        ...releaseCfg,
        onNewVersion: (version) => {
          const told = vaultChannel.broadcastVersionAvailable(version);
          console.info(`[release-watch] hinted ${told} connection(s)`);
        },
      })
    : null;
  // A raised MIN_CLIENT_VERSION waits for its build on every platform.
  if (releaseWatch) setReleaseAvailability((min) => releaseWatch.buildsAvailableAtLeast(min));
  setActiveReleaseWatch(releaseWatch);

  // Attachment lifecycle. Three sweeps, run after the deletes and uploads that
  // call for them (plus once after start and a 6 h backstop), each serialized
  // across instances by its own advisory lock:
  //   · abandoned uploads — a `pending` blob row holds its content's dedupe
  //     slot, so leaving them would make a later upload of the same bytes adopt
  //     an upload that never finished;
  //   · the deletion queue — objects whose row a vault cascade or an org delete
  //     already removed without knowing an object store exists;
  //   · unreferenced attachments, only when BLOB_GC_ENABLED says so.
  startBlobGc();
  // Safety net for deleted notes whose purge right after the delete was missed
  // (a crash): once after start, then daily.
  startTrashPurge();
  // W3: a keyed vault's upkeep (sealing, plaintext clean-up, search index),
  // booked only while a member's key is held. No-op with BAALDA_VAULT_KEYS off.
  startCryptoBackfill();
  // Launch safety net: recovery copies of vault keys sealed to an offline key
  // while KEY_RECOVERY_PUBLIC_KEY is set; unset, every copy is deleted.
  startKeyRecovery();
  // Billing lapse (account read-only): on a flip, the same ACL fan-out as
  // PUT team-access, and close the collection's live sockets so
  // `onAuthenticate` re-admits them with the new readOnly.
  setLapseNotifier((vaultId) => {
    invalidateReadableCache(vaultId);
    void vaultChannel.publishAclChanged(vaultId).catch(broadcastFailed("acl-changed"));
    kicks.vault(vaultId);
  });
  startLapseScheduler();
  startTokenExpiry();
  // Invitation reminders (one email a day before expiry, only when email is
  // configured) and one Activity notice per invitation that expired (#268).
  startInvitationSweep();

  // A clean stop writes what lives only in memory, in this order, within
  // SHUTDOWN_DEADLINE_MS (the platform's grace period, `drainingSeconds` in
  // app/.railway/railway.ts, is longer): no new work; the open documents
  // stored; their search rows (the index reads what was just stored); the
  // edit-time stamps and versions they owe. Whatever the deadline cuts off is
  // already written down (`index_pending` edit marks, `purge_after`,
  // `blob_deletions`) and is picked up by the next process.
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log("Shutting down…");
    clearTimeout(orphanMarksTimer);
    const outcome = await runShutdown(
      [
        {
          // First: take no new work while the rest is written.
          name: "stop timers",
          run: () => {
            stopBlobGc();
            stopTrashPurge();
            stopKeyRecovery();
            stopServerKeys();
            stopCryptoBackfill();
            stopLapseScheduler();
            stopTokenExpiry();
            stopInvitationSweep();
            clearTimeout(orphanMarksTimer);
            clearInterval(orphanMarksEvery);
            releaseWatch?.stop();
            syncWss.close();
            vaultWss.close();
            httpServer.close();
          },
        },
        { name: "mcp usage", run: () => flushMcpTokenUsage() },
        // A document that never unloads must not hold up the search rows.
        { name: "documents", run: () => sync.destroy(), limitMs: SHUTDOWN_DOCUMENTS_MS },
        { name: "search rows", run: () => flushIndexQueue() },
        { name: "versions", run: () => versionCapture?.drain() },
        { name: "version timers", run: () => versionCapture?.stop() },
        { name: "mcp usage", run: () => flushMcpTokenUsage() },
        { name: "pubsub", run: () => pubsub.close() },
      ],
      SHUTDOWN_DEADLINE_MS,
    );
    if (outcome === "deadline") console.error(`[shutdown] not done after ${SHUTDOWN_DEADLINE_MS} ms, exiting`);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
