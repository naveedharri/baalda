import { isPlainColor } from "./awareness-guard.js";
// Framing for the vault replication channel (spec 05 §3.1). Two wire surfaces,
// both binary-first so Yjs updates never get base64-inflated on the hot path:
//
//   1. WebSocket frames (server <-> client):
//        - control: JSON text frames (handshake, ready, drop, error)
//        - data:    binary frames  [docIdLen u16 BE][docId utf8][update bytes]
//   2. PubSub payloads (server <-> server, across instances):
//        [type u8][ ...type-specific ... ]
//        0x01 update    -> [0x01][docIdLen u16 BE][docId][update]
//        0x02 acl-change-> [0x02]            (vault-wide; connections re-eval)
//
// Keeping every byte layout here makes the channel logic small and the framing
// unit-testable without a socket or Redis.
//
// A third surface was added for push-to-talk voice (see "Voice broadcast"
// below): client->server binary frames, which until then were unused entirely.

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---- WebSocket control frames (JSON text) ----

/** Client's opening frame: proves access + declares what it already has. */
export interface HelloFrame {
  t: "hello";
  token: string;
  /** docId -> base64 state vector, for docs the client already holds. */
  manifest: Record<string, string>;
  /** Optional recently-touched docIds to backfill first (spec 05 §4). */
  priority?: string[];
  /**
   * doc ids of `files` rows (tree binaries) this client holds on disk.
   *
   * Separate from {@link manifest} because a binary has no CRDT and therefore no
   * state vector to advertise — there is nothing for the backfill to diff, and
   * putting a sentinel in the manifest would have the backfill open a Y.Doc per
   * PDF. The ONE thing these ids are for is the set arithmetic behind
   * `ready.revoked`: a file set to Private has to leave the ex-reader's disk
   * exactly as a note does, and the server can only name what the client says it
   * holds.
   *
   * They count toward `REVOKED_CAP` alongside the manifest's notes — one frame,
   * one budget, and a vault whose revocation is mostly binaries must not be able
   * to push its notes out of the list.
   *
   * Absent on clients that predate this (they simply never have a file named).
   */
  files?: string[];
  /** Mapped notes held locally, including those with no CRDT state vector yet. */
  held?: string[];
  /**
   * Opaque per-app-instance id, echoed by the client on its registry HTTP writes
   * (`x-baalda-origin`). It lets the channel skip telling a client about a
   * structural change it made itself — a 500-note reconcile used to bounce ~1,100
   * `registry` frames straight back to its author, each costing a full
   * per-subscriber ACL recompute. Absent ⇒ no self-exclusion (older clients).
   */
  origin?: string;
  /**
   * Optional feature flags this client understands, e.g. `["voice"]`.
   *
   * Load-bearing for anything that adds a NEW binary server->client frame. JSON
   * control frames are forward-compatible (an old client's `parseServerControl`
   * returns null for an unknown `t` and ignores it), but the binary path is not:
   * it assumes every binary frame is `[docIdLen u16][docId][update]` and would
   * feed a voice frame straight into `coldApply` as a bogus doc update. Releases
   * auto-update, so old clients stay in the field — the server must only send a
   * new binary frame type to a connection that asked for it.
   */
  caps?: string[];
  /**
   * How much of the channel this connection wants.
   *
   * `"live-only"` says the client is fetching its cold state over the bootstrap
   * HTTP routes and needs the socket ONLY for live updates: the server skips
   * `backfill()` entirely and still sends `ready`. Everything on `ready` is
   * either free set arithmetic (`revoked`) or one query over the readable set
   * (`empty`), and all three lists are what the client acts on — so withholding
   * them to save the backfill would trade a download for a stuck vault.
   * `behind` may come back empty in this mode, because it is a BY-PRODUCT of the
   * backfill diff and there is no backfill; the bootstrap session's byte-sized
   * doc list answers the same question.
   *
   * Absent ⇒ full backfill, which is every shipped client.
   */
  mode?: "live-only";
  /**
   * Client-held vault keys (W3): the vault key, base64 (32 bytes). Verified
   * against `vaults.vk_check`; when valid, held in the process key cache for
   * this connection's lifetime (background work only). Never logged.
   */
  vk?: string;
}

/** A teammate's live "who's viewing what" state, forwarded to every subscriber
 *  of the vault so the sidebar can show presence dots on notes/folders. `docId`
 *  null means "not viewing anything" (or gone) — clients clear that user. The
 *  `userId` is stamped by the server from the token, never trusted from the
 *  client, so presence can't be spoofed. */
export interface PresenceState {
  userId: string;
  docId: string | null;
  name: string;
  color: string;
  status: string;
  /** Optional status moment ("coffee", "meeting"…) for clients that show one;
   *  `status` then carries its plain tone (away/busy) for clients that don't. */
  moment?: string;
}

/** Who last changed a note's text, as the notes listing says it. */
export interface EditStamp {
  docId: string;
  by: string | null;
  name: string | null;
  at: string;
}

export type ServerControl =
  /**
   * Initial backfill drained.
   *
   * `empty` names the readable docs that hold NOTHING on the server — no
   * snapshot, no logged update. Backfill sends no frame for those, so without
   * this the client cannot distinguish "the server has nothing" from "my
   * backfill hasn't reached it yet", and a note registered but never uploaded
   * (the 2026-08 bulk-register incident) stays blank forever. Named docs are the
   * client's cue to seed from its own disk. `emptyTruncated` means the list hit
   * the server's cap and another pass is needed.
   *
   * `behind` names the readable docs for which the CLIENT'S manifest ran ahead
   * of the server — it holds ops we have never received (an edit typed while
   * offline and never flushed, a push cut short). The backfill is downstream
   * only, so this is the client's cue to push those docs over their per-doc
   * sockets; without it they stayed local forever while every connect
   * re-delivered an empty diff for them (see `DocDiff.clientAhead`).
   * `behindTruncated` means the list hit the cap.
   *
   * `revoked` names the docs THIS CLIENT'S OWN MANIFEST claims — i.e. copies it
   * is holding — that are NOT in the caller's readable set any more. It is the
   * server STATING a revocation instead of leaving the client to infer one from
   * a listing that came back short. That distinction is the whole point: the
   * desktop refuses to remove files wholesale unless an access change was
   * announced, and the live announcement (`acl-changed` -> `reauth`) only
   * reaches a client that was CONNECTED when the owner changed the rules. Set a
   * vault to Private while a member's app is closed and their next launch had
   * nothing behind it, so the revoked notes stayed readable on their disk until
   * some unrelated ACL change happened. This frame fires on EVERY connect, so a
   * cold launch is covered. `revokedTruncated` means the list hit the cap.
   *
   * Bounded by the client's own manifest, never by the vault: a private-by-
   * default vault with thousands of docs the member never had names none of
   * them, because the client holds none of them.
   *
   * `tombstones` names the docs this client holds (manifest ∪ held ∪ files)
   * that are SOFT-DELETED in this vault — in Trash, or deleted and awaiting
   * purge. A tombstoned doc is never also in `revoked`: a delete is not an
   * access change, and the client handles it as a delete (its unseen edits can
   * still be pushed into the Trash copy until `purge_after`). Capped at 2000;
   * `tombstonesTruncated` means more exist and the registry pull's tombstones
   * remain the complete answer.
   *
   * `covered` names the manifest docs whose hello state vector the server's
   * stored state fully covers: equal, or the server ahead (the backfill that
   * preceded this frame delivered the rest). The client holds no op the server
   * lacks, so it may record the server-acknowledged base for them. Never a doc
   * in `behind`, `revoked` or `tombstones`; omitted in live-only mode (no
   * backfill ran). Capped at 2000; `coveredTruncated` means more qualified.
   *
   * Every field is OMITTED when it has nothing to say, so the overwhelmingly
   * common frame stays byte-identical to `{"t":"ready"}`. Old clients ignore
   * unknown keys (`parseServerControl` switches on `t` and reads only what it
   * knows), which is why these could be added without a capability flag —
   * unlike a new *binary* frame, see {@link HelloFrame.caps}.
   */
  | {
      t: "ready";
      empty?: string[];
      emptyTruncated?: true;
      behind?: string[];
      behindTruncated?: true;
      revoked?: string[];
      revokedTruncated?: true;
      tombstones?: string[];
      tombstonesTruncated?: true;
      covered?: string[];
      coveredTruncated?: true;
    }
  | { t: "revoked"; docIds: string[] }
  /** Many docs became readable at once. `docIds` names them only when they came
   *  from this client's own changes and nobody edited them since: a client that
   *  sent them all has nothing to download. Absent: download as before. */
  | { t: "bootstrap"; docIds?: string[] }
  | { t: "drop"; docId: string } // access lost / doc removed -> client evicts
  /**
   * The server DROPPED an edit this user sent on the doc's own Hocuspocus
   * socket, because that connection is read-only (a view grant, a lock, a
   * Read-only vault). Hocuspocus only answers such a message with a bare
   * `syncStatus: false`, which the provider does not surface; this frame is the
   * explicit signal so the desktop can park the unsent edit (keep it locally,
   * marked unsynced) instead of believing it landed. Addressed to the user who
   * sent it only, throttled per connection, and sent only for updates that
   * carry ops the server lacks. Old clients ignore an unknown `t`.
   */
  | { t: "rejected"; docId: string; reason: "read_only" }
  /** ACL changed in this vault -> client re-mints its open doc's token.
   *  `readableChanged`: what THIS connection may read moved (docs added or
   *  lost), so its re-pull is news, not a maybe; old clients ignore it. */
  | { t: "reauth"; readableChanged?: true }
  /**
   * Folders/notes structure changed -> client re-pulls the registry. `meta`
   * marks a window that carried ONLY "last edited by" stamps (no create, move,
   * rename or delete): the tree and the readable set are unchanged, so a client
   * may fold it into a throttled pull instead of pulling at once (#262). An
   * older client ignores the field and pulls, which is what it always did.
   * `edits` carries those stamps themselves: a client that applies them has
   * nothing left to list.
   */
  | { t: "registry"; meta?: true; edits?: EditStamp[] }
  /**
   * Something the Activity feed lists changed in this vault: a note was
   * soft-deleted, restored or purged, or a `pre-shrink` version was kept. The
   * client refetches its trash / shrink listings on this instead of polling
   * them (#260). Old clients ignore an unknown `t`.
   */
  | { t: "activity" }
  | { t: "member"; name: string } // a new teammate joined the vault -> refresh + celebrate
  /**
   * The vault's name or icon changed (#306). Carries the new values so the
   * client patches its vault list in place; old clients ignore an unknown `t`.
   */
  | { t: "org"; name?: string; logo?: string | null }
  /**
   * The vault's shared appearance changed (owner/admin `PUT
   * /api/orgs/:orgId/appearance`). Carries the whole settings object so the
   * client applies it without a GET; old clients ignore an unknown `t`.
   */
  | { t: "appearance-changed"; orgId: string; settings: Record<string, unknown>; updatedAt: string }
  /**
   * The vault's delivered team skills changed (publish, delivery/pin change,
   * delete, skill settings; docs/SKILLS.md). A hint to refetch
   * `GET /api/skills/manifest`; old clients ignore an unknown `t`.
   */
  | { t: "skills-changed"; orgId: string }
  /**
   * The vault's sync rules changed (owner/admin `PUT
   * /api/orgs/:orgId/sync-rules`, #401). A hint to refetch them; old clients
   * ignore an unknown `t`.
   */
  | { t: "sync-rules-changed"; orgId: string; revision: number }
  | ({ t: "presence" } & PresenceState) // a teammate's live viewing state changed
  /**
   * A new desktop release exists (`sync/release-watch.ts`, #269). A HINT to run
   * the client's own update check now — the updater still fetches and verifies
   * the release itself, so this can never deliver or force anything. Sent to
   * every authenticated connection; older clients ignore an unknown `t`.
   */
  | { t: "version-available"; version: string }
  /**
   * The in-app messages for this user changed (`messages/events.ts`): an
   * operator created, edited or archived one, or the user acted on one from
   * another device. A hint to refetch `GET /api/messages`. Sent only to
   * clients advertising the `messages` cap; old clients ignore an unknown `t`.
   */
  | { t: "messages-changed" }
  /**
   * User-addressed (sync/user-events.ts), sent only to clients advertising the
   * `invitations` cap: an invitation to ANY vault arrived for this user, or one
   * was accepted, declined or cancelled. A hint to re-read the invitation list.
   */
  | {
      t: "invitation";
      invitationId: string;
      orgId: string;
      orgName: string;
      inviterName: string;
      role: string;
    }
  | { t: "invitation-gone"; invitationId: string }
  /** A vault offered to this user (#452) / the offer ended. Cap `vault-transfers`. */
  | { t: "vault-transfer"; orgId: string; orgName: string; fromName: string }
  | { t: "vault-transfer-gone"; orgId: string }
  /** The list of vaults this user is in changed. Cap `vault-list`. A hint to re-read it. */
  | { t: "vaults-changed" }
  /**
   * The shrink burst brake (#252) holds — or stopped holding — THIS user's
   * content writes in this vault. Addressed to that user only. `held: true`
   * carries when the hold lapses (`until`, ms epoch) and how many notes engaged
   * it; `held: false` means it lifted (lapsed or released by an owner/admin).
   * Deliberately NOT `rejected`/`readOnly`: the client keeps every local edit
   * and only shows that sync is paused. Older clients ignore an unknown `t`.
   */
  | { t: "brake"; held: boolean; until?: number; count?: number }
  /**
   * THIS user is no longer a member of the vault (`orgId`): an owner/admin
   * removed them (`removed`) or they left (`left`). Addressed to that user's
   * connections only, and only to clients advertising the `member-removed`
   * cap; the server closes the socket with `WS_CLOSE_UNAUTHORIZED` right after,
   * cap or not, and every reconnect then fails at the token mint (403).
   */
  | { t: "member-removed"; orgId: string; userId: string; reason: MemberRemovedReason }
  | { t: "err"; message: string };

export type MemberRemovedReason = "removed" | "left";

/** Client's post-hello presence frame: declares what note it's currently on.
 *  `docId` is null when the client has no note open. `userId` is intentionally
 *  absent — the server derives it from the authenticated token. */
export interface PresenceFrame {
  t: "presence";
  docId: string | null;
  name: string;
  color: string;
  status: string;
  /** See {@link PresenceState.moment}. */
  moment?: string;
}

/** A moment id is a short lowercase word; anything else is dropped, never relayed. */
const MOMENT_RE = /^[a-z]{1,16}$/;

/** Longest presence name relayed (a display name or an email address). */
export const PRESENCE_NAME_MAX = 256;
/** Longest colour, status or doc id a real client sends; longer frames are dropped. */
const PRESENCE_FIELD_MAX = 256;
const NEUTRAL_COLOR = "#94a3b8";

/** At most `max` UTF-16 units, never ending on half a surrogate pair. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * Parse a client presence text frame; null if it isn't one. Every field is
 * bounded: a presence is copied to every socket in the vault, so one huge
 * field would be multiplied by the number of people connected.
 */
export function parsePresence(text: string): PresenceFrame | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.t !== "presence") return null;
  if (o.docId !== null && typeof o.docId !== "string") return null;
  if (typeof o.name !== "string" || typeof o.color !== "string" || typeof o.status !== "string") {
    return null;
  }
  if (
    o.color.length > PRESENCE_FIELD_MAX ||
    o.status.length > PRESENCE_FIELD_MAX ||
    (typeof o.docId === "string" && o.docId.length > PRESENCE_FIELD_MAX)
  ) {
    return null;
  }
  return {
    t: "presence",
    docId: (o.docId as string | null) ?? null,
    name: clip(o.name, PRESENCE_NAME_MAX),
    // Anything but a plain colour is not passed on: it goes into styles.
    color: isPlainColor(o.color) ? o.color : NEUTRAL_COLOR,
    status: o.status,
    ...(typeof o.moment === "string" && MOMENT_RE.test(o.moment) ? { moment: o.moment } : {}),
  };
}

/**
 * A hello is a few flat lists of ids and one flat map, so it opens a handful of
 * brackets and is made of long entries. Text of any other shape would take many
 * times its own size in memory once parsed; it is refused before that.
 */
const HELLO_BRACKETS_MAX = 64;
const HELLO_ENTRY_MIN = 16;

function looksLikeHello(text: string): boolean {
  let brackets = 0;
  for (const open of ["[", "{"]) {
    for (let i = text.indexOf(open); i >= 0; i = text.indexOf(open, i + 1)) if (++brackets > HELLO_BRACKETS_MAX) return false;
  }
  let room = text.length / HELLO_ENTRY_MIN + 50_000;
  for (let i = text.indexOf(","); i >= 0; i = text.indexOf(",", i + 1)) if (--room < 0) return false;
  return true;
}

export function parseHello(text: string): HelloFrame | null {
  if (!looksLikeHello(text)) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !v ||
    typeof v !== "object" ||
    (v as { t?: unknown }).t !== "hello" ||
    typeof (v as { token?: unknown }).token !== "string" ||
    typeof (v as { manifest?: unknown }).manifest !== "object" ||
    (v as { manifest: unknown }).manifest === null
  ) {
    return null;
  }
  const f = v as HelloFrame;
  return {
    t: "hello",
    token: f.token,
    manifest: f.manifest ?? {},
    priority: Array.isArray(f.priority) ? f.priority : undefined,
    files: Array.isArray(f.files)
      ? f.files.filter((d): d is string => typeof d === "string" && d !== "")
      : undefined,
    held: Array.isArray(f.held)
      ? f.held.filter((d): d is string => typeof d === "string" && d !== "")
      : undefined,
    origin: typeof f.origin === "string" && f.origin ? f.origin : undefined,
    caps: Array.isArray(f.caps) ? f.caps.filter((c): c is string => typeof c === "string") : undefined,
    // Exactly one recognised value; anything else is an older or a confused
    // client and gets the full backfill, which is always correct if slower.
    mode: f.mode === "live-only" ? "live-only" : undefined,
    // W3: optional vault key (base64, 32 bytes); verified by the channel.
    vk: typeof f.vk === "string" && f.vk ? f.vk : undefined,
  };
}

// ---- WebSocket data frame (binary) ----

export function encodeWsUpdate(docId: string, update: Uint8Array): Uint8Array {
  return frameDocPayload(docId, update);
}

export function decodeWsUpdate(
  bytes: Uint8Array,
): { docId: string; update: Uint8Array } | null {
  return unframeDocPayload(bytes);
}

// ---- Voice broadcast (push-to-talk) ----
//
// Live, EPHEMERAL audio: while a user holds the talk button their client emits
// small chunks that the relay fans out to every other member of the vault, who
// plays them as they land. Nothing is stored — not on the server, not on any
// client. There is no blob, no row, no file, and no history; a chunk that
// arrives while a listener is offline is simply gone.
//
// Frame layout (identical in both directions, so one codec serves both):
//
//   [0x01 VOICE][headerLen u16 BE][header JSON utf8][audio bytes]
//
// The header is JSON because it is tiny and needs to stay extensible; the audio
// stays raw so it is never base64-inflated. Keys are one character because this
// rides once per chunk (~10/s while talking) — see {@link VoiceHeader}.
//
// Client->server headers carry only the transmission id, sequence and end flag.
// The server re-frames with the speaker's identity stamped from the token — the
// same anti-spoofing rule presence follows, and one the note-level ping notably
// does NOT (there, `ping.name` is whatever the sender claims).

/** Type byte for a voice frame. Client->server binary was an unused namespace
 *  before this, so the leading byte keeps room for future frame types. */
export const VOICE_FRAME = 0x01;

/**
 * Largest audio payload accepted in one chunk. At the 16 kHz mono PCM16 the
 * desktop sends (32 KB/s) this is two seconds of speech, so a client using the
 * intended ~10 chunks/s cadence sits ~20x under it; the cap only exists to stop
 * a malicious client from framing something huge.
 */
export const MAX_VOICE_CHUNK_BYTES = 64 * 1024;

/** Per-connection inbound voice budget: bytes per second of audio a single
 *  speaker may push before the relay starts dropping their chunks. 128 KB/s is
 *  4x the intended PCM16 rate, so it never trips on honest traffic. */
export const VOICE_RATE_BYTES_PER_SEC = 128 * 1024;

/** Chunk header. Short keys: this rides on every chunk of every transmission. */
export interface VoiceHeader {
  /** Transmission id — groups the chunks of one press-and-hold into a stream.
   *  Client-chosen and opaque; two people talking at once produce two ids. */
  s: string;
  /** Chunk index within the transmission, from 0. Lets the receiver order
   *  chunks and notice a gap without trusting arrival order. */
  n: number;
  /** 1 on the final chunk (the moment the button came up). */
  f?: 0 | 1;
  /** Audio encoding, e.g. `"pcm16"`. First chunk only. */
  fmt?: string;
  /** Sample rate in Hz. First chunk only. */
  sr?: number;
  /** Speaker's user id. Server->client only, stamped from the token. */
  u?: string;
  /** Speaker's display name. Server->client, first chunk only. */
  m?: string;
  /** Speaker's presence color. Server->client, first chunk only. */
  c?: string;
}

export interface VoiceFrame {
  header: VoiceHeader;
  audio: Uint8Array;
}

export function encodeVoiceFrame(header: VoiceHeader, audio: Uint8Array): Uint8Array {
  const h = enc.encode(JSON.stringify(header));
  if (h.length > 0xffff) throw new Error("voice header too long to frame");
  const out = new Uint8Array(3 + h.length + audio.length);
  out[0] = VOICE_FRAME;
  out[1] = (h.length >> 8) & 0xff;
  out[2] = h.length & 0xff;
  out.set(h, 3);
  out.set(audio, 3 + h.length);
  return out;
}

/** Decode a voice frame; null for anything malformed or not a voice frame.
 *  Never throws — this parses bytes straight off a socket. */
/** A voice header is a few short fields; anything longer is not one. */
export const MAX_VOICE_HEADER_BYTES = 1024;
const MAX_VOICE_STREAM_ID = 128;
const MAX_VOICE_FORMAT = 32;

export function decodeVoiceFrame(bytes: Uint8Array): VoiceFrame | null {
  if (bytes.length < 3 || bytes[0] !== VOICE_FRAME) return null;
  const hLen = (bytes[1] << 8) | bytes[2];
  if (hLen > MAX_VOICE_HEADER_BYTES) return null;
  if (bytes.length < 3 + hLen) return null;
  let header: unknown;
  try {
    header = JSON.parse(dec.decode(bytes.subarray(3, 3 + hLen)));
  } catch {
    return null;
  }
  if (!header || typeof header !== "object") return null;
  const h = header as Record<string, unknown>;
  // `s` and `n` are the two fields the relay and the receiver both rely on;
  // everything else is optional metadata that may legitimately be absent.
  if (typeof h.s !== "string" || !h.s || h.s.length > MAX_VOICE_STREAM_ID) return null;
  if (h.fmt !== undefined && (typeof h.fmt !== "string" || h.fmt.length > MAX_VOICE_FORMAT)) return null;
  if (typeof h.n !== "number" || !Number.isSafeInteger(h.n) || h.n < 0) return null;
  const audio = bytes.subarray(3 + hLen);
  if (audio.length > MAX_VOICE_CHUNK_BYTES) return null;
  // Only the closing frame of a transmission may carry no audio.
  if (audio.length === 0 && h.f !== 1) return null;
  return {
    header: {
      s: h.s,
      n: h.n,
      ...(h.f === 1 ? { f: 1 as const } : {}),
      ...(typeof h.fmt === "string" ? { fmt: h.fmt } : {}),
      ...(typeof h.sr === "number" ? { sr: h.sr } : {}),
      ...(typeof h.u === "string" ? { u: h.u } : {}),
      ...(typeof h.m === "string" ? { m: h.m } : {}),
      ...(typeof h.c === "string" ? { c: h.c } : {}),
    },
    audio,
  };
}

// ---- PubSub payloads (binary, cross-instance) ----

export const PS_UPDATE = 0x01;
export const PS_ACL_CHANGED = 0x02;
export const PS_REGISTRY_CHANGED = 0x03;
export const PS_MEMBER_JOINED = 0x04;
export const PS_PRESENCE = 0x05;
export const PS_PRESENCE_QUERY = 0x06;
export const PS_VOICE = 0x07;
export const PS_REJECTED = 0x08;
/** "Last edited by" stamps only — see the `meta` flag on the `registry` frame. */
export const PS_META_CHANGED = 0x09;
/** Trash or shrink-event listings changed — see the `activity` frame. */
export const PS_ACTIVITY_CHANGED = 0x0a;
/** A user's shrink-brake hold engaged or lifted — see the `brake` frame. */
export const PS_BRAKE = 0x0b;
/** The vault's (organization's) name or icon changed — see the `org` frame. */
export const PS_ORG_CHANGED = 0x0c;

/** A user lost membership of the vault — see the `member-removed` frame.
 *  Addressed to that user only; every instance closes their sockets. */
export const PS_MEMBER_REMOVED = 0x0e;

export type OrgChange = { name?: string; logo?: string | null };

/** The vault's shared appearance changed — see the `appearance-changed` frame. */
export const PS_APPEARANCE_CHANGED = 0x0d;

export type AppearanceChange = {
  orgId: string;
  settings: Record<string, unknown>;
  updatedAt: string;
};

/** The vault's team skills changed — see the `skills-changed` frame. */
export const PS_SKILLS_CHANGED = 0x0f;

/** In-app messages changed for everyone (`messages/events.ts` scope "all").
 *  Published on {@link MESSAGES_TOPIC}, never a vault topic: every instance
 *  subscribes once and tells its own `messages`-cap connections. No body. */
export const PS_MESSAGES_CHANGED = 0x10;

/** The vault's sync rules changed — see the `sync-rules-changed` frame. */
export const PS_SYNC_RULES_CHANGED = 0x11;

/** JSON body after the type: `{orgId, revision}`. */
export function encodePubsubSyncRulesChanged(orgId: string, revision: number): Uint8Array {
  const body = enc.encode(JSON.stringify({ orgId, revision }));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_SYNC_RULES_CHANGED;
  out.set(body, 1);
  return out;
}

/** The one process-wide topic message hints travel on. */
export const MESSAGES_TOPIC = "messages";

export function encodePubsubMessagesChanged(): Uint8Array {
  return new Uint8Array([PS_MESSAGES_CHANGED]);
}

/** JSON body after the type: `{orgId}`. */
export function encodePubsubSkillsChanged(orgId: string): Uint8Array {
  const body = enc.encode(JSON.stringify({ orgId }));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_SKILLS_CHANGED;
  out.set(body, 1);
  return out;
}

export function encodePubsubAppearanceChanged(change: AppearanceChange): Uint8Array {
  const body = enc.encode(JSON.stringify(change));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_APPEARANCE_CHANGED;
  out.set(body, 1);
  return out;
}

/** JSON body after the type: only the fields that are present. */
export function encodePubsubOrgChanged(change: OrgChange): Uint8Array {
  const body = enc.encode(JSON.stringify(change));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_ORG_CHANGED;
  out.set(body, 1);
  return out;
}

export function encodePubsubUpdate(docId: string, update: Uint8Array): Uint8Array {
  const body = frameDocPayload(docId, update);
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_UPDATE;
  out.set(body, 1);
  return out;
}

/**
 * Access changed in a vault. `users` names the people the change was FOR (a
 * level of their own, a group they are in, a group they joined or left), so
 * their connections say `readableChanged` even when no doc moved: an empty
 * folder just shared reaches nobody's readable doc set, and without the hint
 * that member's device held the pull back up to 30 s. Older instances read the
 * first byte only.
 */
export function encodePubsubAclChanged(users: readonly string[] = []): Uint8Array {
  if (users.length === 0) return new Uint8Array([PS_ACL_CHANGED]);
  const body = enc.encode(JSON.stringify([...new Set(users)]));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_ACL_CHANGED;
  out.set(body, 1);
  return out;
}

/**
 * Structure changed in a vault. `origins` names the client(s) whose HTTP writes
 * caused it (see {@link HelloFrame.origin}); a connection self-excludes only when
 * EVERY contributing origin is its own — if two clients changed things inside one
 * coalescing window, both must still hear about the other's change. An empty list
 * means "unknown origin", i.e. notify everyone (the safe default).
 */
export function encodePubsubRegistryChanged(origins: string[] = []): Uint8Array {
  if (origins.length === 0) return new Uint8Array([PS_REGISTRY_CHANGED]);
  const body = enc.encode(JSON.stringify(origins));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_REGISTRY_CHANGED;
  out.set(body, 1);
  return out;
}

/** Last-edited stamps changed in a vault, and nothing structural. Carries no
 *  origin: the stamp is written by the sync server, which has none. An older
 *  instance decodes the unknown type as null and drops it (a stale "edited by"
 *  for the length of a rolling deploy, nothing worse).
 *
 *  `docIds` names the stamped notes, so a connection that can read none of them
 *  is not told (its listing would not change). An empty list means "unknown":
 *  every connection hears it, exactly like the bare one-byte frame older
 *  instances send and read (they ignore the body). */
export function encodePubsubMetaChanged(docIds: string[] = []): Uint8Array {
  if (docIds.length === 0) return new Uint8Array([PS_META_CHANGED]);
  const body = enc.encode(JSON.stringify(docIds));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_META_CHANGED;
  out.set(body, 1);
  return out;
}

/** The vault's trash or shrink-event listings changed. */
export function encodePubsubActivityChanged(): Uint8Array {
  return new Uint8Array([PS_ACTIVITY_CHANGED]);
}

export function encodePubsubMemberJoined(name: string): Uint8Array {
  const n = enc.encode(name);
  const out = new Uint8Array(1 + n.length);
  out[0] = PS_MEMBER_JOINED;
  out.set(n, 1);
  return out;
}

/** Fan a teammate's viewing state out to the vault (JSON body after the type). */
export function encodePubsubPresence(p: PresenceState): Uint8Array {
  const body = enc.encode(JSON.stringify(p));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_PRESENCE;
  out.set(body, 1);
  return out;
}

/**
 * Fan one voice chunk out to the vault. `frame` is the already-encoded
 * server->client {@link encodeVoiceFrame} payload, speaker identity included,
 * so every instance forwards the exact same bytes it would have sent locally
 * and no re-framing happens on the receiving side.
 */
export function encodePubsubVoice(frame: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + frame.length);
  out[0] = PS_VOICE;
  out.set(frame, 1);
  return out;
}

/** A read-only connection's edit was dropped; addressed to `userId` only. */
export function encodePubsubRejected(userId: string, docId: string, reason: "read_only"): Uint8Array {
  const body = enc.encode(JSON.stringify({ userId, docId, reason }));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_REJECTED;
  out.set(body, 1);
  return out;
}

/** A user's shrink-brake hold engaged (`held`, with `until` + `count`) or
 *  lifted; addressed to `userId` only. */
export function encodePubsubBrake(
  userId: string,
  held: boolean,
  until?: number,
  count?: number,
): Uint8Array {
  const body = enc.encode(
    JSON.stringify({
      userId,
      held,
      ...(held && until !== undefined ? { until } : {}),
      ...(held && count !== undefined ? { count } : {}),
    }),
  );
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_BRAKE;
  out.set(body, 1);
  return out;
}

/** `userId` stopped being a member of `orgId`; addressed to that user only. */
export function encodePubsubMemberRemoved(
  orgId: string,
  userId: string,
  reason: MemberRemovedReason,
): Uint8Array {
  const body = enc.encode(JSON.stringify({ orgId, userId, reason }));
  const out = new Uint8Array(1 + body.length);
  out[0] = PS_MEMBER_REMOVED;
  out.set(body, 1);
  return out;
}

/** Ask every connection in the vault to re-announce its presence — sent when a
 *  client joins so it learns who's already viewing what (stateless: no instance
 *  holds the whole roster, so newcomers pull it via a re-announce round). */
export function encodePubsubPresenceQuery(): Uint8Array {
  return new Uint8Array([PS_PRESENCE_QUERY]);
}

export type PubsubMessage =
  | { type: "update"; docId: string; update: Uint8Array }
  | { type: "acl-changed"; users: string[] }
  | { type: "registry-changed"; origins: string[] }
  | { type: "meta-changed"; docIds?: string[] }
  | { type: "activity-changed" }
  | { type: "member-joined"; name: string }
  | { type: "org-changed"; change: OrgChange }
  | { type: "appearance-changed"; change: AppearanceChange }
  | { type: "skills-changed"; orgId: string }
  | { type: "sync-rules-changed"; orgId: string; revision: number }
  | { type: "messages-changed" }
  | { type: "presence"; presence: PresenceState }
  | { type: "presence-query" }
  | { type: "voice"; frame: Uint8Array; speakerId: string }
  | { type: "rejected"; userId: string; docId: string; reason: "read_only" }
  | { type: "brake"; userId: string; held: boolean; until?: number; count?: number }
  | { type: "member-removed"; orgId: string; userId: string; reason: MemberRemovedReason };

export function decodePubsub(bytes: Uint8Array): PubsubMessage | null {
  if (bytes.length < 1) return null;
  switch (bytes[0]) {
    case PS_UPDATE: {
      const parsed = unframeDocPayload(bytes.subarray(1));
      return parsed ? { type: "update", ...parsed } : null;
    }
    case PS_ACL_CHANGED: {
      if (bytes.length === 1) return { type: "acl-changed", users: [] };
      try {
        const parsed: unknown = JSON.parse(dec.decode(bytes.subarray(1)));
        const users = Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : [];
        return { type: "acl-changed", users };
      } catch {
        return { type: "acl-changed", users: [] };
      }
    }
    case PS_REGISTRY_CHANGED: {
      if (bytes.length === 1) return { type: "registry-changed", origins: [] };
      try {
        const parsed: unknown = JSON.parse(dec.decode(bytes.subarray(1)));
        const origins = Array.isArray(parsed)
          ? parsed.filter((o): o is string => typeof o === "string")
          : [];
        return { type: "registry-changed", origins };
      } catch {
        // Unparseable origin list ⇒ fall back to notifying everyone.
        return { type: "registry-changed", origins: [] };
      }
    }
    case PS_META_CHANGED: {
      // No ids (the bare frame) ⇒ no `docIds`: every connection hears it.
      if (bytes.length === 1) return { type: "meta-changed" };
      try {
        const parsed: unknown = JSON.parse(dec.decode(bytes.subarray(1)));
        const docIds = Array.isArray(parsed)
          ? parsed.filter((d): d is string => typeof d === "string")
          : [];
        return docIds.length > 0 ? { type: "meta-changed", docIds } : { type: "meta-changed" };
      } catch {
        // Unparseable id list ⇒ fall back to telling everyone.
        return { type: "meta-changed" };
      }
    }
    case PS_ACTIVITY_CHANGED:
      return { type: "activity-changed" };
    case PS_MEMBER_JOINED:
      return { type: "member-joined", name: dec.decode(bytes.subarray(1)) };
    case PS_ORG_CHANGED: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as { name?: unknown; logo?: unknown };
        const change: OrgChange = {};
        if (typeof p.name === "string") change.name = p.name;
        if (typeof p.logo === "string" || p.logo === null) change.logo = p.logo;
        return { type: "org-changed", change };
      } catch {
        return { type: "org-changed", change: {} };
      }
    }
    case PS_APPEARANCE_CHANGED: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as Partial<AppearanceChange>;
        if (
          typeof p.orgId !== "string" ||
          typeof p.updatedAt !== "string" ||
          !p.settings ||
          typeof p.settings !== "object" ||
          Array.isArray(p.settings)
        ) {
          return null;
        }
        return {
          type: "appearance-changed",
          change: { orgId: p.orgId, settings: p.settings, updatedAt: p.updatedAt },
        };
      } catch {
        return null;
      }
    }
    case PS_PRESENCE: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as PresenceState;
        if (typeof p?.userId !== "string") return null;
        return { type: "presence", presence: p };
      } catch {
        return null;
      }
    }
    case PS_PRESENCE_QUERY:
      return { type: "presence-query" };
    case PS_VOICE: {
      // Copy: the frame is forwarded to sockets after this buffer may be reused,
      // and a subarray would keep the whole pubsub payload alive besides.
      const frame = bytes.slice(1);
      const parsed = decodeVoiceFrame(frame);
      // The speaker id is what lets a connection skip echoing audio back to the
      // person talking, so a frame without one is unusable, not merely odd.
      if (!parsed?.header.u) return null;
      return { type: "voice", frame, speakerId: parsed.header.u };
    }
    case PS_REJECTED: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as {
          userId?: unknown;
          docId?: unknown;
          reason?: unknown;
        };
        if (typeof p.userId !== "string" || typeof p.docId !== "string" || p.reason !== "read_only") {
          return null;
        }
        return { type: "rejected", userId: p.userId, docId: p.docId, reason: "read_only" };
      } catch {
        return null;
      }
    }
    case PS_BRAKE: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as {
          userId?: unknown;
          held?: unknown;
          until?: unknown;
          count?: unknown;
        };
        if (typeof p.userId !== "string" || typeof p.held !== "boolean") return null;
        return {
          type: "brake",
          userId: p.userId,
          held: p.held,
          ...(p.held && typeof p.until === "number" ? { until: p.until } : {}),
          ...(p.held && typeof p.count === "number" ? { count: p.count } : {}),
        };
      } catch {
        return null;
      }
    }
    case PS_MESSAGES_CHANGED:
      return { type: "messages-changed" };
    case PS_SYNC_RULES_CHANGED: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as { orgId?: unknown; revision?: unknown };
        if (typeof p?.orgId !== "string" || typeof p.revision !== "number") return null;
        return { type: "sync-rules-changed", orgId: p.orgId, revision: p.revision };
      } catch {
        return null;
      }
    }
    case PS_SKILLS_CHANGED: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as { orgId?: unknown };
        if (typeof p?.orgId !== "string") return null;
        return { type: "skills-changed", orgId: p.orgId };
      } catch {
        return null;
      }
    }
    case PS_MEMBER_REMOVED: {
      try {
        const p = JSON.parse(dec.decode(bytes.subarray(1))) as {
          orgId?: unknown;
          userId?: unknown;
          reason?: unknown;
        };
        if (typeof p.orgId !== "string" || typeof p.userId !== "string") return null;
        if (p.reason !== "removed" && p.reason !== "left") return null;
        return { type: "member-removed", orgId: p.orgId, userId: p.userId, reason: p.reason };
      } catch {
        return null;
      }
    }
    default:
      return null;
  }
}

// ---- shared [docIdLen u16 BE][docId][rest] framing ----

function frameDocPayload(docId: string, update: Uint8Array): Uint8Array {
  const id = enc.encode(docId);
  // Bounded at 0xff, not 0xffff, and that is load-bearing rather than tidiness:
  // doc-update and voice frames share the one binary path to the client, which
  // tells them apart by the first byte. Capping the id length here pins the
  // update frame's high length byte to 0x00, so VOICE_FRAME (0x01) can never
  // collide with it. Ids are UUID/Better-Auth TEXT (~32-36 bytes), so the real
  // ceiling is ~7x what anything actually uses.
  if (id.length > 0xff) throw new Error("docId too long to frame");
  const out = new Uint8Array(2 + id.length + update.length);
  out[0] = (id.length >> 8) & 0xff;
  out[1] = id.length & 0xff;
  out.set(id, 2);
  out.set(update, 2 + id.length);
  return out;
}

function unframeDocPayload(
  bytes: Uint8Array,
): { docId: string; update: Uint8Array } | null {
  if (bytes.length < 2) return null;
  const idLen = (bytes[0] << 8) | bytes[1];
  if (bytes.length < 2 + idLen) return null;
  const docId = dec.decode(bytes.subarray(2, 2 + idLen));
  const update = bytes.subarray(2 + idLen);
  return { docId, update };
}
