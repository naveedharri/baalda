import { plainColor } from "../presence/plainColor";
import { parseVaultAppearanceSettings, type VaultAppearanceSettings } from "../appearanceSettings";

// Client half of the vault replication channel framing (spec 05 §3.1). Mirrors
// the server's `sync/vault-protocol.ts`: JSON text control frames + binary data
// frames [docIdLen u16 BE][docId utf8][update bytes]. Kept tiny and pure so the
// engine's socket handling is unit-testable without a real WebSocket.

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface HelloFrame {
  t: "hello";
  token: string;
  /** docId -> base64 state vector for docs the client already holds. */
  manifest: Record<string, string>;
  /** Recently-touched docIds to backfill first (spec 05 §4). */
  priority?: string[];
  /**
   * doc ids of the `files` rows (tree binaries) this device holds on disk.
   *
   * Not in {@link manifest}, because a binary has no CRDT and so no state vector
   * — there is nothing to diff and nothing to backfill. The one thing the server
   * does with them is the `ready.revoked` set arithmetic: a `.pdf` set to Private
   * has to leave this disk exactly as a note does, and the server can only name
   * what we tell it we hold. They share the notes' `REVOKED_CAP`.
   */
  files?: string[];
  /** Mapped notes held locally, including those with no CRDT state vector yet. */
  held?: string[];
  /** W3: the vault key (base64), only for a keyed vault whose key verified. */
  vk?: string;
  /**
   * This app instance's id (`ApiClient.getClientId()`), the same value sent as
   * `x-baalda-origin` on registry writes. Lets the server skip telling us to
   * re-pull a structural change we made ourselves.
   */
  origin?: string;
  /**
   * Ask the server for a LIVE channel only: no cold `backfill()`.
   *
   * Sent while the bulk engine owns the download — the bootstrap route pages the
   * same content out over HTTP with a resumable cursor, and having both deliver
   * it means every doc arrives twice. The server still computes and sends
   * `ready` (`empty`/`revoked`; `behind` may be empty), because those three
   * lists are authorities the session needs on every connect, backfill or not.
   *
   * Omitted (not `false`) when the backfill IS wanted, so the common frame stays
   * byte-identical to what every shipped server already parses; an older server
   * ignores the unknown field and simply backfills, which is today's behaviour.
   */
  mode?: "live-only";
  /**
   * Feature flags this build understands. The server withholds any NEW binary
   * frame type from a client that didn't list it — without that, an older build
   * would run a voice chunk through {@link decodeUpdateFrame} and apply the
   * garbage as a doc update. Releases auto-update, so old builds stay live.
   */
  caps?: string[];
}

/** What this build can handle beyond the original protocol. Sent in `hello`. */
export const CLIENT_CAPS = ["voice", "revocation-batches", "bulk-regrant", "member-removed", "invitations", "messages", "vault-transfers", "vault-list"];

/** A teammate's live "who's viewing what" state (mirror of the server type).
 *  `docId` null means the user isn't viewing anything (or left) — clear them. */
export interface PresenceState {
  userId: string;
  docId: string | null;
  name: string;
  color: string;
  status: string;
  /** Optional status moment; see `statusToWire` in lib/prefs.ts. */
  moment?: string;
}

/** Who last changed a note's text, carried by a `registry` meta frame. */
export interface NoteEditStamp {
  docId: string;
  userId: string | null;
  name: string | null;
  at: string;
}

/** The stamps of a meta frame, or null when it carries none this build can read
 *  whole (the notes listing is then asked, as before). */
function parseEditStamps(v: unknown): NoteEditStamp[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > 2000) return null;
  const text = (x: unknown): x is string | null => x === null || typeof x === "string";
  const out: NoteEditStamp[] = [];
  for (const e of v as Array<{ docId?: unknown; by?: unknown; name?: unknown; at?: unknown } | null>) {
    if (!e || typeof e.docId !== "string" || !e.docId || typeof e.at !== "string") return null;
    if (!text(e.by) || !text(e.name) || Number.isNaN(Date.parse(e.at))) return null;
    out.push({ docId: e.docId, userId: e.by, name: e.name, at: e.at });
  }
  return out;
}

export type ServerControl =
  | {
      t: "ready";
      /**
       * Readable docIds the server holds NO CRDT state for — it has a `notes`
       * row but not one byte of content. Sent on every connect/reconnect, and
       * the AUTHORITY on what still needs uploading: the client's own `pushed`
       * checkpoint is a local optimisation that a crashed run, a fresh device or
       * a wiped `.context/` can silently get wrong (613 notes registered with
       * zero content in prod).
       *
       * Absent when there are none.
       */
      empty?: string[];
      /** The server had more empty docs than it would name in one frame (cap
       *  2000), so another `hello` is needed to fetch the next batch. */
      emptyTruncated?: boolean;
      /**
       * Readable docIds for which OUR manifest ran ahead of the server: this
       * device holds ops the server has never received (typed offline and never
       * flushed, a push cut short, a mint that failed). The backfill is
       * downstream-only, so these must be pushed over their per-doc sockets —
       * whatever the local `pushed` checkpoint claims. Until the server said so,
       * such a doc re-downloaded an empty diff on every connect (40 notes
       * "syncing" on every reload of one vault) and its edits stayed local.
       *
       * Absent when there are none.
       */
      behind?: string[];
      /** More than one frame would name (cap 2000). */
      behindTruncated?: boolean;
      /**
       * Readable-no-longer docIds: docs OUR OWN hello told the server we hold
       * (the manifest's notes AND `files`' tree binaries), which are not in our
       * readable set any more. The server STATING a
       * revocation instead of us inferring one from a short listing.
       *
       * This is what covers a revocation that happened while the app was shut.
       * The live announcement (`reauth`) only reaches a client that was
       * connected at the time, so "Vault -> Private while the member's app is
       * closed" left the notes readable on their disk indefinitely. This rides
       * every `ready`, so the next launch carries the authority the removal
       * needs — and, unlike `reauth`, it NAMES the docs, which lets the planner
       * cross-check the registry listing against it.
       *
       * Bounded by our own manifest: a vault full of docs we never had names
       * none of them. Absent when there are none.
       */
      revoked?: string[];
      /** More than one frame would name (cap 2000). */
      revokedTruncated?: boolean;
      /**
       * Docs our hello claims (manifest or `held`) that are SOFT-DELETED in this
       * vault. Treated exactly like the registry pull's tombstones, and never
       * as a revocation even when `revoked` names the same id (a deleted doc
       * also leaves the readable set). Absent from older servers.
       */
      tombstones?: string[];
      /** More than one frame would name (cap 2000). */
      tombstonesTruncated?: boolean;
      /**
       * Manifest docs whose hello state vector the server FULLY covers — the
       * server holds every op we said we had. The acknowledgement the inbound
       * destruction gate reads (`VaultRegistry.recordAck`), recorded as the
       * exact vector we sent. Omitted in live-only mode and by older servers;
       * never overlaps `tombstones`/`revoked`.
       */
      covered?: string[];
      /** More than one frame would name. */
      coveredTruncated?: boolean;
    }
  | { t: "revoked"; docIds: string[] }
  /** Many docs became readable at once; `docIds` names them when they all came
   *  from this app's own changes, untouched since. */
  | { t: "bootstrap"; docIds?: string[] }
  | { t: "drop"; docId: string }
  /** Our READ-ONLY connection tried to push ops for `docId`, and the server
   *  dropped them (throttled server-side, ~5 s per connection). */
  | { t: "rejected"; docId: string; reason: "read_only" }
  | { t: "reauth"; readableChanged?: true }
  /** `meta`: the window carried only "last edited by" stamps, nothing
   *  structural (#262) — the session folds it into a throttled pull. */
  | { t: "registry"; meta?: true; edits?: NoteEditStamp[] }
  /** The vault's Trash or shrink-event listings changed (#260). */
  | { t: "activity" }
  | { t: "member"; name: string }
  /** `userId` lost membership of vault `orgId` (removed by an owner/admin, or
   *  left). Sent only to that user's own sockets, then the server closes them. */
  | { t: "member-removed"; orgId: string; userId: string; reason: "removed" | "left" }
  /** The vault's name or icon changed (#306): patch the vault list in place. */
  | { t: "org"; name?: string; logo?: string | null }
  /** The vault's appearance defaults changed: the WHOLE settings object. */
  | { t: "appearance-changed"; orgId?: string; settings: VaultAppearanceSettings; updatedAt?: string }
  /** The vault's team skills changed (publish, delivery, pin, delete,
   *  settings): a hint to refetch the skills manifest, nothing more. */
  | { t: "skills-changed"; orgId: string }
  /** The vault's sync rules changed (#401): a hint to refetch and apply them. */
  | { t: "sync-rules-changed"; orgId: string; revision: number }
  /** This user's pending messages changed: a hint to refetch `GET /api/messages`. */
  | { t: "messages-changed" }
  | ({ t: "presence" } & PresenceState)
  /** A new release exists (#269): a hint to run the normal update check now. */
  | { t: "version-available"; version: string }
  /** Addressed to THIS user, whatever vault the channel is for (`invitations`
   *  cap): an invitation arrived, or one was answered/cancelled elsewhere. */
  | {
      t: "invitation";
      invitationId: string;
      orgId: string;
      orgName: string;
      inviterName: string;
      role: string;
    }
  | { t: "invitation-gone"; invitationId: string }
  /** A vault is being offered to THIS user (#452), or the offer ended
   *  (`vault-transfers` cap). A hint to re-read the offers. */
  | { t: "vault-transfer"; orgId: string; orgName: string; fromName: string }
  | { t: "vault-transfer-gone"; orgId: string }
  /** The list of vaults THIS user is in changed (`vault-list` cap): re-read it. */
  | { t: "vaults-changed" }
  /** The shrink burst brake (#252) paused — or stopped pausing — THIS user's
   *  content writes in this vault. `until` (ms epoch) and `count` come with a
   *  pause. Never a refusal: local edits stay and sync once it lifts. */
  | { t: "brake"; held: boolean; until?: number; count?: number }
  | { t: "err"; message: string };

export function encodeHello(frame: Omit<HelloFrame, "t">): string {
  return JSON.stringify({ t: "hello", ...frame });
}

/** Encode this client's presence frame (which note we're currently viewing).
 *  `userId` is omitted — the server stamps it from our authenticated token. */
export function encodePresence(frame: {
  docId: string | null;
  name: string;
  color: string;
  status: string;
}): string {
  return JSON.stringify({ t: "presence", ...frame });
}

/** Parse a server text control frame; null if it isn't one we recognise. */
export function parseServerControl(text: string): ServerControl | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const t = (v as { t?: unknown }).t;
  if (t === "ready") {
    const o = v as Record<string, unknown>;
    // Defensive on purpose: `empty` is new, so an older server omits it and a
    // future one may widen it. Anything that isn't an array of non-empty strings
    // is dropped rather than trusted — a bad entry here would put a bogus docId
    // at the FRONT of the upload queue.
    const ids = (v: unknown): string[] | null =>
      Array.isArray(v) ? v.filter((d): d is string => typeof d === "string" && d.length > 0) : null;
    const empty = ids(o.empty);
    const behind = ids(o.behind);
    const revoked = ids(o.revoked);
    const tombstones = ids(o.tombstones);
    const covered = ids(o.covered);
    return {
      t: "ready",
      ...(empty && empty.length > 0 ? { empty } : {}),
      ...(o.emptyTruncated === true ? { emptyTruncated: true } : {}),
      ...(behind && behind.length > 0 ? { behind } : {}),
      ...(o.behindTruncated === true ? { behindTruncated: true } : {}),
      ...(revoked && revoked.length > 0 ? { revoked } : {}),
      ...(o.revokedTruncated === true ? { revokedTruncated: true } : {}),
      ...(tombstones && tombstones.length > 0 ? { tombstones } : {}),
      ...(o.tombstonesTruncated === true ? { tombstonesTruncated: true } : {}),
      ...(covered && covered.length > 0 ? { covered } : {}),
      ...(o.coveredTruncated === true ? { coveredTruncated: true } : {}),
    };
  }
  if (t === "bootstrap") {
    const docIds = (v as { docIds?: unknown }).docIds;
    return Array.isArray(docIds) && docIds.length > 0 && docIds.every((id) => typeof id === "string" && id.length > 0)
      ? { t: "bootstrap", docIds }
      : { t: "bootstrap" };
  }
  if (t === "revoked") {
    const docIds = (v as { docIds?: unknown }).docIds;
    if (!Array.isArray(docIds) || docIds.length > 2000 ||
        !docIds.every((id) => typeof id === "string" && id.length > 0)) return null;
    return { t: "revoked", docIds };
  }
  if (t === "reauth") {
    return (v as { readableChanged?: unknown }).readableChanged === true
      ? { t: "reauth", readableChanged: true }
      : { t: "reauth" };
  }
  if (t === "registry") {
    if ((v as { meta?: unknown }).meta !== true) return { t: "registry" };
    const edits = parseEditStamps((v as { edits?: unknown }).edits);
    return edits ? { t: "registry", meta: true, edits } : { t: "registry", meta: true };
  }
  if (t === "activity") return { t: "activity" };
  if (t === "vaults-changed") return { t: "vaults-changed" };
  if (t === "member-removed") {
    const o = v as { orgId?: unknown; userId?: unknown; reason?: unknown };
    if (typeof o.orgId !== "string" || o.orgId.length === 0) return null;
    if (typeof o.userId !== "string" || o.userId.length === 0) return null;
    if (o.reason !== "removed" && o.reason !== "left") return null;
    return { t: "member-removed", orgId: o.orgId, userId: o.userId, reason: o.reason };
  }
  if (t === "vault-transfer" || t === "vault-transfer-gone") {
    const o = v as Record<string, unknown>;
    if (typeof o.orgId !== "string" || !o.orgId) return null;
    if (t === "vault-transfer-gone") return { t, orgId: o.orgId };
    const str = (x: unknown) => (typeof x === "string" ? x : "");
    return { t, orgId: o.orgId, orgName: str(o.orgName), fromName: str(o.fromName) };
  }
  if (t === "invitation" || t === "invitation-gone") {
    const o = v as Record<string, unknown>;
    if (typeof o.invitationId !== "string") return null;
    if (t === "invitation-gone") return { t, invitationId: o.invitationId };
    const str = (x: unknown) => (typeof x === "string" ? x : "");
    return {
      t,
      invitationId: o.invitationId,
      orgId: str(o.orgId),
      orgName: str(o.orgName),
      inviterName: str(o.inviterName),
      role: str(o.role) || "member",
    };
  }
  if (t === "member" && typeof (v as { name?: unknown }).name === "string") {
    return { t: "member", name: (v as { name: string }).name };
  }
  if (t === "org") {
    const o = v as { name?: unknown; logo?: unknown };
    const frame: { t: "org"; name?: string; logo?: string | null } = { t: "org" };
    if (typeof o.name === "string") frame.name = o.name;
    if (typeof o.logo === "string" || o.logo === null) frame.logo = o.logo;
    return frame;
  }
  // Accept the contract's `type` spelling as well as this protocol's `t`.
  if (t === "appearance-changed" || (v as { type?: unknown }).type === "appearance-changed") {
    const o = v as { orgId?: unknown; settings?: unknown; updatedAt?: unknown };
    return {
      t: "appearance-changed",
      ...(typeof o.orgId === "string" ? { orgId: o.orgId } : {}),
      settings: parseVaultAppearanceSettings(o.settings),
      ...(typeof o.updatedAt === "string" ? { updatedAt: o.updatedAt } : {}),
    };
  }
  if (t === "skills-changed") {
    const orgId = (v as { orgId?: unknown }).orgId;
    return typeof orgId === "string" && orgId ? { t: "skills-changed", orgId } : null;
  }
  if (t === "sync-rules-changed") {
    const o = v as { orgId?: unknown; revision?: unknown };
    return typeof o.orgId === "string" && o.orgId
      ? { t: "sync-rules-changed", orgId: o.orgId, revision: typeof o.revision === "number" ? o.revision : 0 }
      : null;
  }
  if (t === "messages-changed") return { t: "messages-changed" };
  if (t === "presence") {
    const o = v as Record<string, unknown>;
    if (
      typeof o.userId === "string" &&
      (o.docId === null || typeof o.docId === "string") &&
      typeof o.name === "string" &&
      typeof o.color === "string" &&
      typeof o.status === "string"
    ) {
      return {
        t: "presence",
        userId: o.userId,
        docId: (o.docId as string | null) ?? null,
        name: o.name,
        color: plainColor(o.color) ?? "",
        status: o.status,
        ...(typeof o.moment === "string" ? { moment: o.moment } : {}),
      };
    }
    return null;
  }
  if (t === "rejected") {
    const r = v as { docId?: unknown; reason?: unknown };
    // Only the reason this build understands; anything else is ignored like
    // any unknown frame.
    if (typeof r.docId === "string" && r.docId.length > 0 && r.reason === "read_only") {
      return { t: "rejected", docId: r.docId, reason: "read_only" };
    }
    return null;
  }
  if (t === "version-available") {
    const ver = (v as { version?: unknown }).version;
    return typeof ver === "string" && ver.length > 0 && ver.length <= 64
      ? { t: "version-available", version: ver }
      : null;
  }
  if (t === "brake") {
    const o = v as { held?: unknown; until?: unknown; count?: unknown };
    if (typeof o.held !== "boolean") return null;
    if (!o.held) return { t: "brake", held: false };
    const num = (x: unknown): number | undefined =>
      typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
    const until = num(o.until);
    const count = num(o.count);
    return {
      t: "brake",
      held: true,
      ...(until !== undefined ? { until } : {}),
      ...(count !== undefined ? { count: Math.floor(count) } : {}),
    };
  }
  if (t === "drop" && typeof (v as { docId?: unknown }).docId === "string") {
    return { t: "drop", docId: (v as { docId: string }).docId };
  }
  if (t === "err" && typeof (v as { message?: unknown }).message === "string") {
    return { t: "err", message: (v as { message: string }).message };
  }
  return null;
}

/** Decode a binary data frame from the server into {docId, update}. */
export function decodeUpdateFrame(
  bytes: Uint8Array,
): { docId: string; update: Uint8Array } | null {
  if (bytes.length < 2) return null;
  const idLen = (bytes[0] << 8) | bytes[1];
  if (bytes.length < 2 + idLen) return null;
  const docId = dec.decode(bytes.subarray(2, 2 + idLen));
  const update = bytes.subarray(2 + idLen);
  return { docId, update };
}

// ---- Voice broadcast (mirror of the server's framing) --------------------
//
//   [0x01 VOICE][headerLen u16 BE][header JSON utf8][audio bytes]
//
// Ephemeral by construction: chunks are played as they arrive and dropped. The
// client never writes them to disk, the CRDT, or the index.

export const VOICE_FRAME = 0x01;

/** Chunk header. Short keys — this rides on every chunk (~10/s while talking). */
export interface VoiceHeader {
  /** Transmission id: groups the chunks of one press-and-hold. */
  s: string;
  /** Chunk index within the transmission, from 0. */
  n: number;
  /** 1 on the final chunk (button released). */
  f?: 0 | 1;
  /** Audio encoding, e.g. `"pcm16"`. First chunk only. */
  fmt?: string;
  /** Sample rate in Hz. First chunk only. */
  sr?: number;
  /** Speaker's user id — inbound only; the server stamps it from the token. */
  u?: string;
  /** Speaker's display name. Inbound, first chunk only. */
  m?: string;
  /** Speaker's presence colour. Inbound, first chunk only. */
  c?: string;
}

export interface VoiceFrame {
  header: VoiceHeader;
  audio: Uint8Array;
}

export function encodeVoiceFrame(header: VoiceHeader, audio: Uint8Array): Uint8Array {
  const h = enc.encode(JSON.stringify(header));
  const out = new Uint8Array(3 + h.length + audio.length);
  out[0] = VOICE_FRAME;
  out[1] = (h.length >> 8) & 0xff;
  out[2] = h.length & 0xff;
  out.set(h, 3);
  out.set(audio, 3 + h.length);
  return out;
}

/** Decode an inbound voice frame; null if it isn't one. Never throws. */
export function decodeVoiceFrame(bytes: Uint8Array): VoiceFrame | null {
  if (bytes.length < 3 || bytes[0] !== VOICE_FRAME) return null;
  const hLen = (bytes[1] << 8) | bytes[2];
  if (bytes.length < 3 + hLen) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dec.decode(bytes.subarray(3, 3 + hLen)));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const h = parsed as Record<string, unknown>;
  if (typeof h.s !== "string" || !h.s) return null;
  if (typeof h.n !== "number" || !Number.isSafeInteger(h.n) || h.n < 0) return null;
  // `u` is required inbound: an unattributed chunk can't be shown or grouped.
  if (typeof h.u !== "string" || !h.u) return null;
  return {
    header: {
      s: h.s,
      n: h.n,
      ...(h.f === 1 ? { f: 1 as const } : {}),
      ...(typeof h.fmt === "string" ? { fmt: h.fmt } : {}),
      ...(typeof h.sr === "number" ? { sr: h.sr } : {}),
      u: h.u,
      ...(typeof h.m === "string" ? { m: h.m } : {}),
      ...(plainColor(h.c) ? { c: plainColor(h.c)! } : {}),
    },
    audio: bytes.subarray(3 + hLen),
  };
}

/**
 * True when a binary frame from the server is voice rather than a doc update.
 *
 * The two share the binary path and only the first byte separates them. That is
 * unambiguous because a doc-update frame opens with `docIdLen` as u16 BE and the
 * server caps doc ids at 0xff bytes, so its high byte is always 0x00 — never
 * {@link VOICE_FRAME}. Don't relax that cap without changing this.
 */
export function isVoiceFrame(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes[0] === VOICE_FRAME;
}

/** base64 <-> bytes helpers (browser `atob`/`btoa`, Node `Buffer` fallback). */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }
  return Buffer.from(bytes).toString("base64");
}

export { enc as textEncoder };
