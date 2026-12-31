// SPDX-License-Identifier: Apache-2.0
//
// The column search index of a keyed vault (migrations 115–117).
//
// Search ranks every candidate by its words (search-score.ts): how many query
// words are words of the note or file, how many are found inside one of its
// words, and how many distinct words it has. Scoring every candidate means
// opening every row's word set, which grows with the vault. This index gives the SAME numbers while reading only what the
// query touches: the word sets become one vocabulary and posting lists per
// segment, each segment keeps every entry's distinct-word count, and only the
// posting blocks of words that contain a query word are opened. A query word
// is found inside an entry's word exactly when the entry's posting list for
// that word names it, and is one of its words when that word equals it.
//
// Entries are split into segments in Postgres `ORDER BY doc_id` order, so ties
// keep the order the full scan gives them. An item re-indexed after its
// segment was built is scored from its own row, and its old entry no longer
// counts: an entry counts only while `search_col_docs` points at it with the
// stamp the item still has. Items are never left out: a row this index cannot
// hold exactly (unopenable, an odd word) is marked to be scored from its own
// row at every search.
//
// FILES (`blob_text`, keyed by blob id) use the same index; a file's words
// are its upload path's and its text's. The upload path is never changed (a
// new upload is a new blob) and is part of the entry's stamp anyway. Which
// files a reader may see is decided at search time, as for the row scan.
import { createHmac, hkdfSync } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, inflateRawSync } from "node:zlib";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { aadFor, open, seal } from "../crypto/envelope.js";
import type { DocCrypto } from "../crypto/doc-crypto.js";
import { AWAITING_REMOVAL } from "../blobs/attachment-cleanup.js";
import { SUPERSEDED } from "../blobs/versions.js";
import { openBlobScoreRow, openBlobTextRow, openScoreRow, openSearchRow, type SealedScoreRow } from "./sealed-index.js";
import { breather } from "../util/breathe.js";
import { SealedHeads, type SealedHead } from "./sealed-heads.js";
import { isPast, pastBound, type KindBound } from "./search-bound.js";
import { fileWordSet, rankScore, wordSetOfText, wordSetOfTokens, type WordSet } from "./search-score.js";

/** Notes (`note_index`) or files (`blob_text`). */
export type ColumnKind = "note" | "file";

type Queryable = Pick<pg.Pool, "query">;
const deflateRawAsync = promisify(deflateRaw) as (plain: Buffer) => Promise<Buffer>;
type Connectable = Queryable & { connect?: () => Promise<pg.PoolClient>; totalCount?: number };

const DEFAULT_SEG_DOCS = 8192;
let SEG_DOCS = DEFAULT_SEG_DOCS;
/** Tests only: smaller segments. */
export function setColumnSegDocsForTests(n: number | null): void {
  SEG_DOCS = n ?? DEFAULT_SEG_DOCS;
}
/**
 * A segment also closes once its entries hold this many words between them.
 * A build keeps one segment's words in memory, and a count of entries alone
 * did not bound that: long files (a PDF, a book) carry many distinct words
 * each, so a segment of them held far more than the server could spare.
 */
const DEFAULT_SEG_TERMS = 1_000_000;
let SEG_TERMS = DEFAULT_SEG_TERMS;
/** Tests only: a smaller word budget per segment. */
export function setColumnSegTermsForTests(n: number | null): void {
  SEG_TERMS = n ?? DEFAULT_SEG_TERMS;
}
/** Changed rows read at a time when writing an add-on segment. */
const DELTA_READ_ROWS = 1000;
/** A word set larger than this is read alone, never as part of a batch of rows. */
const ROW_INLINE_BYTES = 32 * 1024;
const encFits = (t: string) => `CASE WHEN octet_length(${t}.search_score_enc) <= ${ROW_INLINE_BYTES} THEN ${t}.search_score_enc END AS enc,
            coalesce(octet_length(${t}.search_score_enc), 0) > ${ROW_INLINE_BYTES} AS enc_alone`;

/**
 * Collects entries and writes a segment whenever the entry or word budget is
 * reached, so a build or an add-on holds at most one segment's words.
 */
class SegmentWriter {
  private pending: ColumnDoc[] = [];
  private terms = 0;
  constructor(
    private readonly client: pg.PoolClient,
    private readonly c: DocCrypto,
    private readonly kind: ColumnKind,
    public next: number,
  ) {}
  async add(d: ColumnDoc): Promise<void> {
    this.pending.push(d);
    this.terms += d.n;
    if (this.pending.length >= SEG_DOCS || this.terms >= SEG_TERMS) await this.flush();
  }
  async flush(): Promise<void> {
    if (this.pending.length === 0) return;
    const docs = this.pending;
    this.pending = [];
    this.terms = 0;
    await writeSegment(this.client, this.c, this.kind, this.next++, docs);
  }
}
const POSTING_BLOCK_BYTES = 64 * 1024;
/** Rows indexed this long before a build are re-checked at search time (a
 *  transaction that started before the build and committed after it). */
export const COLUMN_CHANGE_MARGIN_MS = 15 * 60_000;
/** Below this many rows a vault is scored row by row (fast enough). */
export const COLUMN_MIN_ROWS = 300;
/** Changed notes that make a refresh write an add-on segment at once. */
export const COLUMN_DELTA_ROWS = 64;
/** Any changed note makes a refresh write one after this long. */
export const COLUMN_DELTA_AGE_MS = 10 * 60_000;
/** A full rebuild past this many segments or this share of replaced entries. */
export const COLUMN_MAX_SEGMENTS = 96;
export const COLUMN_DEAD_SHARE = 0.25;
const MAX_PLAIN = 512 * 1024 * 1024;
/** A search opens the segments' vocabularies in groups of about this many
 *  stored bytes (at least one), and lets each group go before the next. */
const HEADS_AT_ONCE_BYTES = 4 * 1024 * 1024;
/** Posting blocks read at once. */
const PARTS_AT_ONCE = 200;
/** Matching words looked up before other requests may run. */
const TERMS_AT_ONCE = 4096;
/** Extra candidates per segment, for entries the final check drops. */
const SPARE = 8;

// ── sealing ─────────────────────────────────────────────────────────────────
//
// Like an encrypted Lucene directory: every part is sealed on its own (AES-GCM,
// bound by its AAD to the vault, segment and part name), so a search opens only
// the parts it reads. What a search fetches is visible to someone watching the
// database's queries, so the order of words in the vocabulary says nothing
// without the vault key: words are ordered by a keyed hash, so posting block
// numbers say nothing about which words were searched.

/** A key for names and order only, derived from the vault key (HKDF). */
function orderKey(c: DocCrypto): Buffer {
  return Buffer.from(hkdfSync("sha256", c.key, Buffer.from(c.vaultId, "utf8"), "baalda search-columns order v1", 32));
}

function partAad(c: DocCrypto, kind: string, seg: number, part: string): Buffer {
  return aadFor("search_columns", kind, c.vaultId, `${seg}.${part}`);
}
async function sealPart(c: DocCrypto, kind: string, seg: number, part: string, plain: Buffer): Promise<Buffer> {
  return seal(c.key, partAad(c, kind, seg, part), await deflateRawAsync(plain), c.generation);
}
function openPart(c: DocCrypto, kind: string, seg: number, part: string, sealed: Buffer): Buffer {
  return inflateRawSync(open(c.key, partAad(c, kind, seg, part), sealed), { maxOutputLength: MAX_PLAIN });
}

class Out {
  buf = Buffer.allocUnsafe(1 << 16);
  len = 0;
  private room(n: number) {
    if (this.len + n <= this.buf.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.buf.length * 2, this.len + n));
    this.buf.copy(next, 0, 0, this.len);
    this.buf = next;
  }
  varint(v: number) {
    this.room(5);
    while (v >= 0x80) {
      this.buf[this.len++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.buf[this.len++] = v;
  }
  done(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.len));
  }
}

// ── one entry ───────────────────────────────────────────────────────────────

export interface ColumnDoc {
  docId: string;
  stamp: string;
  /** Its distinct words (search-score.ts `WordSet`), and how many. */
  terms: string[];
  n: number;
}

/** An entry from a word set, or null when a word cannot be stored. */
function entryOf(docId: string, stamp: string, ws: WordSet): ColumnDoc | null {
  // Ids are stored newline-joined per segment.
  if (docId.includes("\n")) return null;
  const terms = ws.padded.split(" ").filter((t) => t !== "");
  if (terms.length !== ws.n) return null;
  for (const t of terms) {
    if (t.includes("\n") || Buffer.from(t, "utf8").toString("utf8") !== t) return null;
  }
  return { docId, stamp, terms, n: ws.n };
}

/**
 * The entry for one note: the words the row scan scores it by. `full` fetches
 * the row's sealed full text (a note with no stored word set, or a score row
 * that does not open). Null = scored from its own row at every search.
 */
export async function noteDocOf(
  c: DocCrypto,
  docId: string,
  stamp: string,
  title: string | null,
  scoreEnc: Buffer | null,
  full: () => Promise<Buffer | null>,
): Promise<ColumnDoc | null> {
  if (scoreEnc) {
    let s: SealedScoreRow | null = null;
    try {
      s = openScoreRow(c, docId, scoreEnc);
    } catch {
      s = null;
    }
    if (s && typeof s.tokens === "string") return entryOf(docId, stamp, wordSetOfTokens(s.tokens));
  }
  const enc = await full();
  if (!enc) return null;
  try {
    const row = openSearchRow(c, docId, enc);
    return entryOf(docId, stamp, row.tokens !== null ? wordSetOfTokens(row.tokens) : wordSetOfText(`${title ?? ""} ${row.body}`));
  } catch {
    return null;
  }
}

/** The entry for one file: its upload path's words and its text's. */
export async function fileDocOf(
  c: DocCrypto,
  blobId: string,
  stamp: string,
  relPath: string,
  scoreEnc: Buffer | null,
  full: () => Promise<Buffer | null>,
): Promise<ColumnDoc | null> {
  let text: WordSet | null = null;
  if (scoreEnc) {
    let s: SealedScoreRow | null = null;
    try {
      s = openBlobScoreRow(c, blobId, scoreEnc);
    } catch {
      s = null;
    }
    if (s && typeof s.tokens === "string") text = wordSetOfTokens(s.tokens);
  }
  if (!text) {
    const enc = await full();
    if (!enc) return null;
    try {
      const row = openBlobTextRow(c, blobId, enc);
      text = row.tokens !== null ? wordSetOfTokens(row.tokens) : wordSetOfText(row.body);
    } catch {
      return null;
    }
  }
  return entryOf(blobId, stamp, fileWordSet(relPath, text));
}

// ── segment encoding ────────────────────────────────────────────────────────

/** The stored layout; an index of another layout is rebuilt, never read. */
export const COLUMN_FORMAT = 2;
const HEAD_MAGIC = 0x32435342; // "BSC2"

export interface EncodedSegment {
  head: Buffer;
  blocks: Buffer[];
}

/** Plaintext parts of one segment; `docs` in segment order. */
export async function encodeSegment(docs: ColumnDoc[], order: Buffer): Promise<EncodedSegment> {
  // A segment can hold very many words: other requests run in between.
  const breathe = breather(256);
  const n = docs.length;
  const post = new Map<string, number[]>();
  for (let o = 0; o < docs.length; o++) {
    for (const t of docs[o].terms) {
      let p = post.get(t);
      if (!p) post.set(t, (p = []));
      if (p[p.length - 1] !== o) p.push(o);
      await breathe();
    }
  }
  // Sorted by rank, one first character at a time: the same order as one sort.
  const groups = new Map<string, Array<[rank: string, term: string]>>();
  for (const t of post.keys()) {
    const r = createHmac("sha256", order).update(t).digest("base64");
    const g = groups.get(r[0]);
    if (g) g.push([r, t]);
    else groups.set(r[0], [[r, t]]);
    await breathe();
  }
  const terms: string[] = [];
  const turn = breather(1);
  for (const first of [...groups.keys()].sort()) {
    const g = groups.get(first)!.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [, t] of g) terms.push(t);
    await turn();
  }
  const vocab = terms.join("\n");
  const starts = new Uint32Array(terms.length);
  let at = 0;
  terms.forEach((t, i) => {
    starts[i] = at;
    at += t.length + 1;
  });
  const blocks: Buffer[] = [];
  const blockFirst: number[] = [];
  let o = new Out();
  let started = false;
  for (let t = 0; t < terms.length; t++) {
    if (!started) {
      blockFirst.push(t);
      started = true;
    }
    const p = post.get(terms[t])!;
    o.varint(p.length);
    let prev = 0;
    for (const x of p) {
      o.varint(x - prev);
      prev = x;
    }
    if (o.len >= POSTING_BLOCK_BYTES) {
      blocks.push(o.done());
      o = new Out();
      started = false;
    }
    await breathe();
  }
  if (started) blocks.push(o.done());

  const vocabBytes = Buffer.from(vocab, "utf8");
  const head = Buffer.alloc(20 + 4 * n + 4 * terms.length + 4 * blockFirst.length + vocabBytes.length);
  let w = 0;
  head.writeUInt32LE(HEAD_MAGIC, w);
  head.writeUInt32LE(n, (w += 4));
  head.writeUInt32LE(terms.length, (w += 4));
  head.writeUInt32LE(blockFirst.length, (w += 4));
  head.writeUInt32LE(vocabBytes.length, (w += 4));
  w += 4;
  for (let i = 0; i < n; i++, w += 4) head.writeUInt32LE(docs[i].n, w);
  for (let i = 0; i < terms.length; i++, w += 4) head.writeUInt32LE(starts[i], w);
  for (let i = 0; i < blockFirst.length; i++, w += 4) head.writeUInt32LE(blockFirst[i], w);
  vocabBytes.copy(head, w);
  return { head, blocks };
}

interface Head {
  n: number;
  /** Distinct words per entry. */
  nd: Uint32Array;
  starts: Uint32Array;
  blockFirst: Uint32Array;
  vocab: string;
}

function decodeHead(b: Buffer): Head {
  if (b.length < 20 || b.readUInt32LE(0) !== HEAD_MAGIC) throw new Error("search columns: head of another layout");
  const n = b.readUInt32LE(4);
  const t = b.readUInt32LE(8);
  const blocks = b.readUInt32LE(12);
  const vb = b.readUInt32LE(16);
  let r = 20;
  const nd = new Uint32Array(n);
  for (let i = 0; i < n; i++, r += 4) nd[i] = b.readUInt32LE(r);
  const starts = new Uint32Array(t);
  for (let i = 0; i < t; i++, r += 4) starts[i] = b.readUInt32LE(r);
  const blockFirst = new Uint32Array(blocks);
  for (let i = 0; i < blocks; i++, r += 4) blockFirst[i] = b.readUInt32LE(r);
  if (r + vb !== b.length) throw new Error("search columns: bad head");
  return { n, nd, starts, blockFirst, vocab: b.toString("utf8", r, r + vb) };
}

/** Length of vocabulary word `t`. */
function termLength(h: Head, t: number): number {
  const end = t + 1 < h.starts.length ? h.starts[t + 1] - 1 : h.vocab.length;
  return end - h.starts[t];
}

/**
 * Indexes of the vocabulary words containing `tok`, from word `first` on and
 * at most `limit` of them: the word to go on from, or -1 when there are no more.
 */
function termsContaining(h: Head, tok: string, first: number, limit: number, each: (t: number) => void): number {
  if (first >= h.starts.length) return -1;
  let from = h.starts[first];
  for (let found = 0; ; ) {
    const p = h.vocab.indexOf(tok, from);
    if (p < 0) return -1;
    let lo = first;
    let hi = h.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (h.starts[mid] <= p) lo = mid;
      else hi = mid - 1;
    }
    each(lo);
    first = lo + 1;
    if (first >= h.starts.length) return -1;
    if (++found >= limit) return first;
    from = h.starts[first];
  }
}

function blockOf(h: Head, t: number): number {
  let lo = 0;
  let hi = h.blockFirst.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (h.blockFirst[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The words of block `k`: from the first, up to (not including) the last. */
function blockRange(h: Head, k: number): [first: number, last: number] {
  return [h.blockFirst[k], k + 1 < h.blockFirst.length ? h.blockFirst[k + 1] : h.starts.length];
}

/** For every word of block `k` with bits in `need` (`words` per word of the block), OR them into each of its notes' masks. */
function applyBlock(h: Head, k: number, body: Buffer, need: Uint32Array, mask: Uint32Array, words: number): void {
  const [first, last] = blockRange(h, k);
  let r = 0;
  const varint = () => {
    let v = 0;
    let shift = 0;
    for (;;) {
      const x = body[r++];
      if (x === undefined) throw new Error("search columns: bad block");
      v += (x & 0x7f) * 2 ** shift;
      if (x < 0x80) return v;
      shift += 7;
    }
  };
  for (let t = first; t < last; t++) {
    const count = varint();
    const at = (t - first) * words;
    let bits = false;
    for (let w = 0; w < words; w++) if (need[at + w] !== 0) bits = true;
    let ord = 0;
    for (let i = 0; i < count; i++) {
      ord += varint();
      if (bits) for (let w = 0; w < words; w++) mask[ord * words + w] |= need[at + w];
    }
  }
}

// ── building ────────────────────────────────────────────────────────────────

async function writeSegment(client: pg.PoolClient, c: DocCrypto, kind: string, seg: number, docs: ColumnDoc[]): Promise<void> {
  const order = orderKey(c);
  const enc = await encodeSegment(docs, order).finally(() => order.fill(0));
  await client.query(
    `INSERT INTO search_col_segments (vault_id, kind, seg_no, generation, docs, ids, head_enc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [c.vaultId, kind, seg, c.generation, docs.length, docs.map((d) => d.docId).join("\n"), await sealPart(c, kind, seg, "h", enc.head)],
  );
  const parts: Array<[string, Buffer]> = [];
  enc.blocks.forEach((b, k) => parts.push([`p${k}`, b]));
  for (let i = 0; i < parts.length; i += 32) {
    const slice = parts.slice(i, i + 32);
    const bodies = await Promise.all(slice.map(([name, plain]) => sealPart(c, kind, seg, name, plain)));
    await client.query(
      `INSERT INTO search_col_parts (vault_id, kind, seg_no, part, body_enc)
       SELECT $1, $2, $3, x.part, x.body FROM unnest($4::text[], $5::bytea[]) AS x(part, body)`,
      [c.vaultId, kind, seg, slice.map((p) => p[0]), bodies],
    );
  }
  await placeDocs(client, c.vaultId, kind, seg, docs.map((d, ord) => ({ id: d.docId, ord, stamp: d.stamp })));
}

async function placeDocs(
  client: Queryable,
  vaultId: string,
  kind: string,
  seg: number,
  rows: Array<{ id: string; ord: number; stamp: string }>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += 5000) {
    const slice = rows.slice(i, i + 5000);
    await client.query(
      `INSERT INTO search_col_docs (vault_id, kind, doc_id, seg_no, ord, stamp)
       SELECT $1, $2, x.id, $3, x.ord, x.stamp FROM unnest($4::text[], $5::int[], $6::text[]) AS x(id, ord, stamp)
       ON CONFLICT (vault_id, kind, doc_id) DO UPDATE SET seg_no = EXCLUDED.seg_no, ord = EXCLUDED.ord, stamp = EXCLUDED.stamp`,
      [vaultId, kind, seg, slice.map((r) => r.id), slice.map((r) => r.ord), slice.map((r) => r.stamp)],
    );
  }
}

interface BuildRow {
  doc_id: string;
  stamp: string;
  enc: Buffer | null;
  /** `enc` was left out of the batch (large): read it by itself. */
  enc_alone?: boolean;
  rel_path?: string | null;
  title?: string | null;
}

/** A file entry's stamp: its text row's time and its upload path. */
export const FILE_STAMP = (bt: string, b: string) => `(${bt}.updated_at::text || '|' || md5(coalesce(${b}.rel_path, '')))`;

/**
 * Every row of the vault (deleted notes and hidden files too: who may see
 * what is checked at search time, so a restored note needs no rebuild).
 */
function allRowsSql(kind: ColumnKind): string {
  return kind === "note"
    ? `SELECT ni.doc_id, ni.updated_at::text AS stamp, ${encFits("ni")}, ni.title
         FROM note_index ni WHERE ni.vault_id = $1 AND ni.doc_id > $2 ORDER BY ni.doc_id LIMIT $3`
    : `SELECT bt.blob_id AS doc_id, ${FILE_STAMP("bt", "b")} AS stamp, ${encFits("bt")}, b.rel_path
         FROM blob_text bt JOIN blobs b ON b.id = bt.blob_id
        WHERE bt.vault_id = $1 AND bt.blob_id > $2 ORDER BY bt.blob_id LIMIT $3`;
}

function someRowsSql(kind: ColumnKind): string {
  return kind === "note"
    ? `SELECT ni.doc_id, ni.updated_at::text AS stamp, ${encFits("ni")}, ni.title
         FROM note_index ni WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[]) ORDER BY ni.doc_id`
    : `SELECT bt.blob_id AS doc_id, ${FILE_STAMP("bt", "b")} AS stamp, ${encFits("bt")}, b.rel_path
         FROM blob_text bt JOIN blobs b ON b.id = bt.blob_id
        WHERE bt.vault_id = $1 AND bt.blob_id = ANY($2::text[]) ORDER BY bt.blob_id`;
}

/** Rows indexed since `$2` (less the margin) that the index does not hold as they are now. */
function changedOnlySql(kind: ColumnKind): string {
  return kind === "note"
    ? `SELECT ni.doc_id
         FROM note_index ni
         LEFT JOIN search_col_docs d ON d.vault_id = ni.vault_id AND d.kind = 'note' AND d.doc_id = ni.doc_id
        WHERE ni.vault_id = $1
          AND ni.updated_at > $2::timestamptz - make_interval(secs => $3::double precision / 1000)
          AND (d.doc_id IS NULL OR d.stamp <> ni.updated_at::text)`
    : `SELECT bt.blob_id AS doc_id
         FROM blob_text bt
         JOIN blobs b ON b.id = bt.blob_id
         LEFT JOIN search_col_docs d ON d.vault_id = bt.vault_id AND d.kind = 'file' AND d.doc_id = bt.blob_id
        WHERE bt.vault_id = $1
          AND bt.updated_at > $2::timestamptz - make_interval(secs => $3::double precision / 1000)
          AND (d.doc_id IS NULL OR d.stamp <> ${FILE_STAMP("bt", "b")})`;
}

/** Those, plus rows marked to be scored from their own row: what a search scores row by row. */
function changedIdsSql(kind: ColumnKind): string {
  return `${changedOnlySql(kind)}
 UNION
 SELECT d.doc_id FROM search_col_docs d WHERE d.vault_id = $1 AND d.kind = '${kind}' AND d.seg_no = -1`;
}

async function withLock<T>(db: Connectable, vaultId: string, kind: ColumnKind, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect!();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`search-columns:${vaultId}:${kind}`]);
    const out = await run(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** One row's entry, or null (then scored from its own row). */
async function entryOfRow(c: DocCrypto, kind: ColumnKind, client: Queryable, row: BuildRow): Promise<ColumnDoc | null> {
  let r = row;
  if (row.enc_alone) {
    const { rows } = await client.query<{ enc: Buffer | null }>(
      kind === "note"
        ? "SELECT search_score_enc AS enc FROM note_index WHERE doc_id = $1"
        : "SELECT search_score_enc AS enc FROM blob_text WHERE blob_id = $1",
      [row.doc_id],
    );
    r = { ...row, enc: rows[0]?.enc ?? null };
  }
  if (kind === "note") {
    return noteDocOf(c, r.doc_id, r.stamp, r.title ?? null, r.enc, async () => {
      const { rows } = await client.query<{ search_enc: Buffer | null }>("SELECT search_enc FROM note_index WHERE doc_id = $1", [r.doc_id]);
      return rows[0]?.search_enc ?? null;
    });
  }
  return fileDocOf(c, r.doc_id, r.stamp, r.rel_path ?? "", r.enc, async () => {
    const { rows } = await client.query<{ search_enc: Buffer | null }>("SELECT search_enc FROM blob_text WHERE blob_id = $1", [r.doc_id]);
    return rows[0]?.search_enc ?? null;
  });
}

/** Rebuild a keyed vault's whole column index of one kind. Returns its segment count. */
export async function buildSearchColumns(c: DocCrypto, db: Connectable = defaultPool, kind: ColumnKind = "note"): Promise<number> {
  return withLock(db, c.vaultId, kind, async (client) => {
    // Taken BEFORE any row is read: whatever is indexed after it is "changed".
    const builtAt = (await client.query<{ t: string }>("SELECT clock_timestamp()::text AS t")).rows[0].t;
    await client.query("DELETE FROM search_col_segments WHERE vault_id = $1 AND kind = $2", [c.vaultId, kind]);
    await client.query("DELETE FROM search_col_docs WHERE vault_id = $1 AND kind = $2", [c.vaultId, kind]);
    const out = new SegmentWriter(client, c, kind, 0);
    const own: Array<{ id: string; ord: number; stamp: string }> = [];
    let after = "";
    for (;;) {
      const { rows } = await client.query<BuildRow>(allRowsSql(kind), [c.vaultId, after, 1000]);
      for (const r of rows) {
        const d = await entryOfRow(c, kind, client, r);
        if (!d) own.push({ id: r.doc_id, ord: 0, stamp: r.stamp });
        else await out.add(d);
      }
      if (rows.length < 1000) break;
      after = rows[rows.length - 1].doc_id;
    }
    await out.flush();
    const seg = out.next;
    await placeDocs(client, c.vaultId, kind, -1, own);
    await client.query(
      `INSERT INTO search_col_state (vault_id, kind, generation, built_at, full_built_at, format, full_segs)
       VALUES ($1, $4, $2, $3, $3, $5, $6)
       ON CONFLICT (vault_id, kind) DO UPDATE SET generation = EXCLUDED.generation, built_at = EXCLUDED.built_at,
         full_built_at = EXCLUDED.full_built_at, format = EXCLUDED.format, full_segs = EXCLUDED.full_segs`,
      [c.vaultId, c.generation, builtAt, kind, COLUMN_FORMAT, seg],
    );
    // The page index of this kind is replaced by this one.
    await client.query("DELETE FROM search_pages WHERE vault_id = $1 AND kind = $2", [c.vaultId, kind]);
    return seg;
  });
}

/**
 * Keep the index current (background work, key from the key cache): a full
 * build when missing, of another key generation, or worn out; an add-on
 * segment for rows indexed since the last build once there are enough of
 * them or they have waited long enough.
 */
export async function refreshSearchColumns(
  c: DocCrypto,
  db: Connectable = defaultPool,
  opts: { force?: boolean; kind?: ColumnKind } = {},
): Promise<"built" | "delta" | "fresh" | "small"> {
  const kind = opts.kind ?? "note";
  const { rows: st } = await db.query<{ generation: number; format: number; built_at: string; age_ms: number; segs: number; full_segs: number; seg_docs: number; placed: number }>(
    `SELECT s.generation, s.format, s.built_at::text AS built_at, s.full_segs,
            (extract(epoch FROM clock_timestamp() - s.built_at) * 1000)::float8 AS age_ms,
            (SELECT count(*)::int FROM search_col_segments g WHERE g.vault_id = s.vault_id AND g.kind = s.kind) AS segs,
            (SELECT coalesce(sum(docs), 0)::int FROM search_col_segments g WHERE g.vault_id = s.vault_id AND g.kind = s.kind) AS seg_docs,
            (SELECT count(*)::int FROM search_col_docs d WHERE d.vault_id = s.vault_id AND d.kind = s.kind AND d.seg_no >= 0) AS placed
       FROM search_col_state s WHERE s.vault_id = $1 AND s.kind = $2`,
    [c.vaultId, kind],
  );
  const s = st[0];
  if (!s) {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${kind === "note" ? "note_index" : "blob_text"} WHERE vault_id = $1 LIMIT $2) x`,
      [c.vaultId, COLUMN_MIN_ROWS],
    );
    if (!opts.force && rows[0].n < COLUMN_MIN_ROWS) return "small";
    await buildSearchColumns(c, db, kind);
    return "built";
  }
  if (kind === "file") {
    // A deleted file's text row goes by cascade on several paths, so its place
    // here is dropped at the next look (a note's goes with its index row).
    const { rows: swept } = await db.query<{ seg_no: number }>(
      `DELETE FROM search_col_docs d WHERE d.vault_id = $1 AND d.kind = 'file'
          AND NOT EXISTS (SELECT 1 FROM blob_text x WHERE x.blob_id = d.doc_id)
        RETURNING d.seg_no`,
      [c.vaultId],
    );
    s.placed -= swept.filter((r) => r.seg_no >= 0).length;
  }
  const dead = s.seg_docs > 0 ? (s.seg_docs - s.placed) / s.seg_docs : 0;
  // Only add-on segments count toward a rebuild: a large vault's full build
  // may itself write many segments (the word budget), and counting those
  // would rebuild it at every look.
  const addOns = s.segs - s.full_segs;
  if (s.generation !== c.generation || s.format !== COLUMN_FORMAT || addOns >= COLUMN_MAX_SEGMENTS || dead > COLUMN_DEAD_SHARE) {
    await buildSearchColumns(c, db, kind);
    return "built";
  }
  const { rows: changed } = await db.query<{ doc_id: string }>(changedOnlySql(kind), [c.vaultId, s.built_at, COLUMN_CHANGE_MARGIN_MS]);
  if (changed.length === 0) return "fresh";
  if (!opts.force && changed.length < COLUMN_DELTA_ROWS && s.age_ms < COLUMN_DELTA_AGE_MS) return "fresh";
  return withLock(db, c.vaultId, kind, async (client) => {
    const { rows: cur } = await client.query<{ built_at: string; generation: number; format: number }>(
      "SELECT built_at::text AS built_at, generation, format FROM search_col_state WHERE vault_id = $1 AND kind = $2",
      [c.vaultId, kind],
    );
    if (!cur[0] || cur[0].generation !== c.generation || cur[0].format !== COLUMN_FORMAT) return "fresh";
    const builtAt = (await client.query<{ t: string }>("SELECT clock_timestamp()::text AS t")).rows[0].t;
    const { rows: ids } = await client.query<{ doc_id: string }>(changedOnlySql(kind), [c.vaultId, cur[0].built_at, COLUMN_CHANGE_MARGIN_MS]);
    const { rows: mx } = await client.query<{ n: number }>(
      "SELECT coalesce(max(seg_no), -1)::int + 1 AS n FROM search_col_segments WHERE vault_id = $1 AND kind = $2",
      [c.vaultId, kind],
    );
    const out = new SegmentWriter(client, c, kind, mx[0].n);
    const own: Array<{ id: string; ord: number; stamp: string }> = [];
    // Sorted so the add-on entries keep the doc id order one read gave them.
    const wanted = ids.map((r) => r.doc_id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 0; i < wanted.length; i += DELTA_READ_ROWS) {
      const { rows } = await client.query<BuildRow>(someRowsSql(kind), [c.vaultId, wanted.slice(i, i + DELTA_READ_ROWS)]);
      for (const r of rows) {
        const d = await entryOfRow(c, kind, client, r);
        if (d) await out.add(d);
        else own.push({ id: r.doc_id, ord: 0, stamp: r.stamp });
      }
    }
    await out.flush();
    await placeDocs(client, c.vaultId, kind, -1, own);
    // Rows gone from the index since: their entries go (they would only fail the check).
    await client.query(
      `DELETE FROM search_col_docs d WHERE d.vault_id = $1 AND d.kind = $3 AND d.doc_id = ANY($2::text[])
          AND NOT EXISTS (SELECT 1 FROM ${kind === "note" ? "note_index x WHERE x.doc_id" : "blob_text x WHERE x.blob_id"} = d.doc_id AND x.vault_id = $1)`,
      [c.vaultId, ids.map((r) => r.doc_id), kind],
    );
    await client.query("UPDATE search_col_state SET built_at = $2 WHERE vault_id = $1 AND kind = $3", [c.vaultId, builtAt, kind]);
    return "delta";
  });
}

// ── searching ───────────────────────────────────────────────────────────────

export interface ColumnQuery {
  qTokens: string[];
  k: number;
  /** A later page: only matches after this place (search-pages.ts). */
  after?: KindBound;
}

export interface ColumnHit {
  docId: string;
  score: number;
}

/** Score notes from their own rows; `emit` once per live row per query. */
export type ScoreOwnRows = (ids: string[], emit: (qi: number, docId: string, score: number) => void) => Promise<void>;

export interface ColumnStats {
  segments: number;
  parts: number;
  own: number;
  checked: number;
  widened: number;
  /** Segment vocabularies read from the database (the rest were kept). */
  headsRead?: number;
  /** Milliseconds per step, in order. */
  laps?: Record<string, number>;
}

const heads = new SealedHeads();

interface Seg {
  no: number;
  n: number;
  /** Scoped readers only: 1 = readable. */
  allow: Uint8Array | null;
}

/**
 * Each query's best `k` notes, in the order scoring every candidate gives
 * (score descending, then Postgres doc_id order). Null when the vault has no
 * usable column index: the caller scores another way.
 *
 * `readable`: the caller's readable note ids, or null for a reader of every
 * live note of the vault.
 */
/** Which files a reader may see (the row scan's rule). */
export interface FileScope {
  /** Readable doc ids, or null for a reader of the whole vault. */
  docIds: string[] | null;
  /** Vault-wide reader: also the `attachments/` drops with no doc. */
  wide: boolean;
}

/** The row scan's file visibility, over aliases bt / b / f; `$d` doc ids, `$w` the wide flag. */
function fileVisible(fs: FileScope, d: number, w: number): string {
  return `b.status = 'ready' AND (
    (b.doc_id IS NOT NULL AND ${
      fs.docIds === null
        ? `$${d}::text[] IS NULL AND (f.id IS NOT NULL OR EXISTS (
            SELECT 1 FROM notes nx WHERE nx.id = b.doc_id AND nx.vault_id = $1 AND nx.deleted_at IS NULL))`
        : `b.doc_id = ANY($${d}::text[])`
    })
    OR (b.doc_id IS NULL AND $${w}::boolean AND NOT ${AWAITING_REMOVAL("b")} AND NOT ${SUPERSEDED("b")}))`;
}

export async function columnSearch(opts: {
  db: Connectable;
  crypto: DocCrypto;
  queries: ColumnQuery[];
  /** Notes: the caller's readable note ids, or null for a reader of every live note. Files: ignored. */
  readable: ReadonlySet<string> | null;
  scoreOwn: ScoreOwnRows;
  stats?: ColumnStats;
  /** Default "note". */
  kind?: ColumnKind;
  /** Files only: who may see which file, exactly as the row scan decides it. */
  files?: FileScope;
}): Promise<ColumnHit[][] | null> {
  const { db, crypto: c, queries } = opts;
  const kind: ColumnKind = opts.kind ?? "note";
  let readable = opts.readable;
  let lapAt = Date.now();
  const lap = (name: string) => {
    if (opts.stats) {
      const laps = (opts.stats.laps ??= {});
      laps[name] = (laps[name] ?? 0) + Date.now() - lapAt;
    }
    lapAt = Date.now();
  };
  const own = typeof db.connect === "function" && typeof db.totalCount === "number" ? await db.connect() : null;
  const x: Queryable = own ?? db;
  try {
    // One snapshot: segments, places and checks agree with each other.
    if (own) await own.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: st } = await x.query<{ generation: number; format: number; built_at: string }>(
      "SELECT generation, format, built_at::text AS built_at FROM search_col_state WHERE vault_id = $1 AND kind = $2",
      [c.vaultId, kind],
    );
    if (!st[0] || st[0].generation !== c.generation || st[0].format !== COLUMN_FORMAT) return null;
    const fs = opts.files ?? { docIds: null, wide: false };
    if (kind === "file") {
      // A reader of part of the vault: the files it may see, once.
      readable = null;
      if (fs.docIds !== null) {
        const { rows } = await x.query<{ blob_id: string }>(
          `SELECT bt.blob_id FROM blob_text bt
             JOIN blobs b ON b.id = bt.blob_id
             LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
            WHERE bt.vault_id = $1 AND ${fileVisible(fs, 2, 3)}`,
          [c.vaultId, fs.docIds, fs.wide],
        );
        readable = new Set(rows.map((r) => r.blob_id));
      }
    }
    const breathe = breather(1);
    // 1. Notes changed since the build, and rows the index cannot hold: scored
    //    from their own rows.
    const { rows: changedRows } = await x.query<{ doc_id: string }>(changedIdsSql(kind), [c.vaultId, st[0].built_at, COLUMN_CHANGE_MARGIN_MS]);
    const changed = new Set(changedRows.map((r) => r.doc_id));
    lap("changed");
    const ownIds = [...changed].filter((id) => !readable || readable.has(id));
    if (opts.stats) opts.stats.own = ownIds.length;
    const ownScores = queries.map(() => new Map<string, number>());
    if (ownIds.length > 0) await opts.scoreOwn(ownIds, (qi, id, score) => ownScores[qi].set(id, score));

    lap("own");
    // 2. Every entry's score, a few segments at a time: the vocabulary, then the
    //    posting blocks of the words that contain a query word, then the score
    //    exactly as the row scan computes it (search-score.ts; 0 = no query word
    //    inside any of its words). Only the scores are kept, so what a search
    //    holds does not grow with how many words its query is found in.
    const startedAt = Date.now();
    const { rows: sizes } = await x.query<{ seg_no: number; bytes: number; version: string }>(
      `SELECT seg_no, octet_length(head_enc)::int AS bytes, xmin::text AS version
         FROM search_col_segments WHERE vault_id = $1 AND kind = $3 AND generation = $2 ORDER BY seg_no`,
      [c.vaultId, c.generation, kind],
    );
    const versionOf = new Map(sizes.map((s) => [s.seg_no, s.version]));
    const groups: number[][] = [];
    let groupBytes = Infinity;
    for (const s of sizes) {
      if (groupBytes + s.bytes > HEADS_AT_ONCE_BYTES) {
        groups.push([]);
        groupBytes = 0;
      }
      groups[groups.length - 1].push(s.seg_no);
      groupBytes += s.bytes;
    }
    const popcount = (v: number) => {
      let n = 0;
      while (v) {
        v &= v - 1;
        n++;
      }
      return n;
    };
    const wordsOf = queries.map((q) => Math.max(1, Math.ceil(q.qTokens.length / 32)));
    const segs: Seg[] = [];
    /** Per query, per segment. */
    const scores: Float64Array[][] = queries.map(() => []);
    let partCount = 0;
    try {
      for (const group of groups) {
        // Kept from an earlier search where the row is still the same one.
        const kept = new Map<number, SealedHead>();
        for (const no of group) {
          const hit = heads.get(SealedHeads.key(c.vaultId, kind, no), versionOf.get(no)!);
          if (hit) kept.set(no, hit);
        }
        const missing = group.filter((no) => !kept.has(no));
        if (missing.length > 0) {
          const { rows: read } = await x.query<{ seg_no: number; docs: number; ids: string; head_enc: Buffer }>(
            `SELECT seg_no, docs, ids, head_enc
               FROM search_col_segments WHERE vault_id = $1 AND kind = $3 AND generation = $2 AND seg_no = ANY($4::int[])`,
            [c.vaultId, c.generation, kind, missing],
          );
          for (const r of read) {
            const value = { docs: r.docs, ids: r.ids, head: r.head_enc };
            kept.set(r.seg_no, value);
            heads.put(SealedHeads.key(c.vaultId, kind, r.seg_no), versionOf.get(r.seg_no)!, value, startedAt);
          }
        }
        if (opts.stats) opts.stats.headsRead = (opts.stats.headsRead ?? 0) + missing.length;
        const rows = group.flatMap((no) => {
          const s = kept.get(no);
          return s ? [{ seg_no: no, docs: s.docs, ids: readable === null ? null : s.ids, head_enc: s.head }] : [];
        });
        // need[qi] = posting block -> per word of it, bits: first the query words
        // it contains, then (after `wordsOf[qi]` words) the query words it IS.
        const open: Map<number, { head: Head; need: Array<Map<number, Uint32Array>>; masks: Uint32Array[] }> = new Map();
        const wantParts: Array<[number, string]> = [];
        for (const r of rows) {
          await breathe();
          const head = decodeHead(openPart(c, kind, r.seg_no, "h", r.head_enc));
          const ids = r.ids === null ? null : r.docs === 0 ? [] : r.ids.split("\n");
          if (head.n !== r.docs || (ids && ids.length !== r.docs)) throw new Error("segment size");
          // A scoped reader: which entries it may see, worked out once per search.
          let allow: Uint8Array | null = null;
          if (ids) {
            allow = new Uint8Array(r.docs);
            for (let o = 0; o < ids.length; o++) if (readable!.has(ids[o])) allow[o] = 1;
          }
          segs.push({ no: r.seg_no, n: r.docs, allow });
          const need = queries.map(() => new Map<number, Uint32Array>());
          for (const [qi, q] of queries.entries()) {
            const W = wordsOf[qi];
            for (const [j, tok] of q.qTokens.entries()) {
              let k = -1;
              let first = 0;
              let last = 0;
              let bits!: Uint32Array;
              for (let from = 0; from >= 0; ) {
                from = termsContaining(head, tok, from, TERMS_AT_ONCE, (t) => {
                  if (t >= last) {
                    k = blockOf(head, t);
                    [first, last] = blockRange(head, k);
                    const have = need[qi].get(k);
                    bits = have ?? new Uint32Array((last - first) * 2 * W);
                    if (!have) need[qi].set(k, bits);
                  }
                  const at = (t - first) * 2 * W;
                  bits[at + (j >>> 5)] |= 1 << (j & 31);
                  if (termLength(head, t) === tok.length) bits[at + W + (j >>> 5)] |= 1 << (j & 31);
                });
                await breathe();
              }
            }
          }
          open.set(r.seg_no, { head, need, masks: queries.map((_, qi) => new Uint32Array(need[qi].size ? r.docs * 2 * wordsOf[qi] : 0)) });
          for (const k of new Set(need.flatMap((per) => [...per.keys()]))) wantParts.push([r.seg_no, `p${k}`]);
        }
        lap("vocab");
        for (let i = 0; i < wantParts.length; i += PARTS_AT_ONCE) {
          const slice = wantParts.slice(i, i + PARTS_AT_ONCE);
          const { rows: found } = await x.query<{ seg_no: number; part: string; body_enc: Buffer }>(
            `SELECT p.seg_no, p.part, p.body_enc FROM search_col_parts p
               JOIN unnest($2::int[], $3::text[]) AS w(seg, part) ON p.seg_no = w.seg AND p.part = w.part
              WHERE p.vault_id = $1 AND p.kind = $4`,
            [c.vaultId, slice.map((w) => w[0]), slice.map((w) => w[1]), kind],
          );
          if (found.length !== slice.length) throw new Error("missing posting block");
          for (const p of found) {
            const s = open.get(p.seg_no)!;
            const k = Number(p.part.slice(1));
            const body = openPart(c, kind, p.seg_no, p.part, p.body_enc);
            for (let qi = 0; qi < queries.length; qi++) {
              const bits = s.need[qi].get(k);
              if (bits) applyBlock(s.head, k, body, bits, s.masks[qi], 2 * wordsOf[qi]);
            }
            partCount++;
            await breathe();
          }
        }
        lap("parts");
        for (const { head, masks } of open.values()) {
          for (const [qi, q] of queries.entries()) {
            const out = new Float64Array(head.n);
            scores[qi].push(out);
            const mask = masks[qi];
            const W = wordsOf[qi];
            for (let o = 0; mask.length > 0 && o < head.n; o++) {
              let partial = 0;
              let exact = 0;
              for (let w = 0; w < W; w++) {
                partial += popcount(mask[o * 2 * W + w]);
                exact += popcount(mask[o * 2 * W + W + w]);
              }
              if (partial > 0) out[o] = rankScore(q.qTokens.length, head.nd[o], exact, partial);
            }
          }
          await breathe();
        }
        lap("score");
      }
    } catch (err) {
      console.error(`[search-columns] vault=${c.vaultId} unreadable index, scoring rows instead:`, (err as Error).message);
      return null;
    }
    if (opts.stats) {
      opts.stats.segments = segs.length;
      opts.stats.parts = partCount;
    }

    // 3. Per segment the best (k + spare) positive scores, checked against
    //    where each note's current entry is; widened when a segment lost more
    //    than its spare (its next best could belong in the result).
    const results: ColumnHit[][] = [];
    for (let qi = 0; qi < queries.length; qi++) {
      const q = queries[qi];
      // A later page: of the entries with exactly the last score, those whose
      // id comes after it, in the database's order.
      const tiedPast = new Set<string>();
      if (q.after && typeof q.after.tie === "object") {
        const tied: Array<[number, number]> = [];
        segs.forEach((s, si) => {
          const sc = scores[qi][si];
          for (let o = 0; o < s.n; o++) if (sc[o] === q.after!.score && !(s.allow && s.allow[o] === 0)) tied.push([s.no, o]);
        });
        if (tied.length > 0) {
          const { rows } = await x.query<{ seg_no: number; ord: number }>(
            `SELECT d.seg_no, d.ord FROM unnest($2::int[], $3::int[]) AS w(seg, ord)
               JOIN search_col_docs d ON d.vault_id = $1 AND d.kind = $4 AND d.seg_no = w.seg AND d.ord = w.ord
              WHERE d.doc_id > $5`,
            [c.vaultId, tied.map((t) => t[0]), tied.map((t) => t[1]), kind, q.after.tie.id],
          );
          for (const r of rows) tiedPast.add(`${r.seg_no}.${r.ord}`);
        }
      }
      let spare = SPARE;
      for (;;) {
        // Per segment its best L = k + spare positive entries (score, then
        // segment order, which is doc_id order); then, over all segments, only
        // those at or above the (L)th best score are checked.
        const limit = q.k + spare;
        const kept: Array<Array<{ ord: number; score: number }>> = [];
        segs.forEach((s, si) => {
          const sc = scores[qi][si];
          const keep: Array<{ ord: number; score: number }> = [];
          for (let o = 0; o < s.n; o++) {
            const v = sc[o];
            if (!(v > 0)) continue;
            if (s.allow && s.allow[o] === 0) continue;
            if (q.after && !(isPast(q.after, v) ?? tiedPast.has(`${s.no}.${o}`))) continue;
            if (keep.length === limit && v <= keep[keep.length - 1].score) continue;
            let i = keep.length;
            while (i > 0 && v > keep[i - 1].score) i--;
            keep.splice(i, 0, { ord: o, score: v });
            if (keep.length > limit) keep.pop();
          }
          kept.push(keep);
        });
        const all = kept.flatMap((keep, si) => keep.map((e) => ({ si, ...e })));
        all.sort((a, b) => b.score - a.score);
        const cutoff = all.length > limit ? all[limit - 1].score : -Infinity;
        const cand = all.filter((e) => e.score >= cutoff);
        const { rows: ok } = await x.query<{ seg_no: number; ord: number; doc_id: string }>(
          kind === "note"
            ? `SELECT d.seg_no, d.ord, d.doc_id
                 FROM unnest($2::int[], $3::int[]) AS w(seg, ord)
                 JOIN search_col_docs d ON d.vault_id = $1 AND d.kind = 'note' AND d.seg_no = w.seg AND d.ord = w.ord
                 JOIN note_index ni ON ni.doc_id = d.doc_id AND ni.vault_id = $1 AND ni.updated_at::text = d.stamp
                 JOIN notes n ON n.id = d.doc_id AND n.deleted_at IS NULL AND ($4::boolean OR n.vault_id = $1)`
            : `SELECT d.seg_no, d.ord, d.doc_id
                 FROM unnest($2::int[], $3::int[]) AS w(seg, ord)
                 -- A reader of part of the vault: every candidate came from the files it
                 -- may see in this same snapshot, so only the stamp is checked.
                 JOIN search_col_docs d ON d.vault_id = $1 AND d.kind = 'file' AND d.seg_no = w.seg AND d.ord = w.ord
                 JOIN blob_text bt ON bt.blob_id = d.doc_id AND bt.vault_id = $1
                 JOIN blobs b ON b.id = bt.blob_id
                 LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
                WHERE ${FILE_STAMP("bt", "b")} = d.stamp AND $4::boolean IS NOT NULL
                  AND ${readable !== null && own ? "$5::text[] IS NULL AND $6::boolean IS NOT NULL" : fileVisible(fs, 5, 6)}`,
          kind === "note"
            ? [c.vaultId, cand.map((e) => segs[e.si].no), cand.map((e) => e.ord), readable !== null]
            : [c.vaultId, cand.map((e) => segs[e.si].no), cand.map((e) => e.ord), true, readable !== null && own ? null : fs.docIds, fs.wide],
        );
        lap("check");
        if (opts.stats) opts.stats.checked += cand.length;
        const at = new Map(ok.map((r) => [`${r.seg_no}.${r.ord}`, r.doc_id]));
        const lost = new Array<number>(segs.length).fill(0);
        const valid: ColumnHit[] = [];
        for (const e of cand) {
          const id = at.get(`${segs[e.si].no}.${e.ord}`);
          if (!id || changed.has(id) || (readable && !readable.has(id))) {
            lost[e.si]++;
            continue;
          }
          valid.push({ docId: id, score: e.score });
        }
        // Widen when an unchecked entry could still belong in the top k:
        //  · fewer than k valid, and something was left unchecked (a full
        //    segment, or entries under the cutoff);
        //  · a full segment whose kept entries were all checked lost more than
        //    its spare: its next entries, never kept, could outrank the rest.
        const leftOut = cand.length < all.length || kept.some((keep) => keep.length === limit);
        const segShort = kept.some((keep, si) => keep.length === limit && keep[keep.length - 1].score >= cutoff && lost[si] > spare);
        if ((valid.length < q.k && leftOut) || segShort) {
          spare *= 8;
          if (opts.stats) opts.stats.widened++;
          continue;
        }
        // 4. Own-row scores join; zero scores fill in doc_id order when fewer
        //    than k notes scored above zero.
        const pool = new Map<string, number>(valid.map((h) => [h.docId, h.score]));
        let nonZeroOwn = 0;
        for (const [id, score] of await pastBound(x, q.after, ownScores[qi])) {
          pool.set(id, score);
          if (score !== 0) nonZeroOwn++;
        }
        let positives = 0;
        for (const v of pool.values()) if (v > 0) positives++;
        // (A later page holds matches only.)
        if (positives < q.k && !q.after) {
          const { rows: first } = await x.query<{ doc_id: string }>(
            kind === "note"
              ? `SELECT ni.doc_id FROM note_index ni JOIN notes n ON n.id = ni.doc_id AND n.deleted_at IS NULL
                  WHERE ni.vault_id = $1 AND (CASE WHEN $2::text[] IS NULL THEN n.vault_id = $1 ELSE ni.doc_id = ANY($2::text[]) END)
                  ORDER BY ni.doc_id LIMIT $3`
              : `SELECT bt.blob_id AS doc_id FROM blob_text bt
                   JOIN blobs b ON b.id = bt.blob_id
                   LEFT JOIN files f ON f.id = b.doc_id AND f.vault_id = b.vault_id
                  WHERE bt.vault_id = $1 AND $2::text[] IS NULL AND ${fileVisible(fs, 4, 5)}
                  ORDER BY bt.blob_id LIMIT $3`,
            kind === "note"
              ? [c.vaultId, readable ? [...readable] : null, q.k + positives + nonZeroOwn]
              : [c.vaultId, null, q.k + positives + nonZeroOwn, fs.docIds, fs.wide],
          );
          for (const r of first) if (!pool.has(r.doc_id)) pool.set(r.doc_id, 0);
        }
    lap("fill");
        // 5. Final order: score, then the database's doc_id order.
        const ids = [...pool.keys()];
        const { rows: ranked } = await x.query<{ id: string }>("SELECT x AS id FROM unnest($1::text[]) AS x ORDER BY x", [ids]);
        const rank = new Map(ranked.map((r, i) => [r.id, i]));
        const list = ids.map((id) => ({ docId: id, score: pool.get(id)!, r: rank.get(id)! }));
        list.sort((a, b) => b.score - a.score || a.r - b.r);
        results.push(list.slice(0, q.k).map(({ docId, score }) => ({ docId, score })));
    lap("rank");
        break;
      }
    }
    return results;
  } finally {
    if (own) {
      await own.query("ROLLBACK").catch(() => undefined);
      own.release();
    }
  }
}
