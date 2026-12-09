// SPDX-License-Identifier: Apache-2.0
//
// The column search index of a keyed vault (migration 115).
//
// Search scores every candidate note as
//   cos(embed(query), vector) + 0.1 * matched / |query words|
// where `matched` counts the query words found inside the note's word set.
// Scoring every note means opening every note's vector and word set: about
// 1.2 s for a 72k-note vault, growing with the vault. This index gives the
// SAME numbers while reading only what the query touches:
//
//  · cos: the query vector has a few non-zero buckets, and a product with a
//    zero adds nothing, so the dot product over the query's buckets in
//    ascending order is bit-for-bit the full loop's. Each bucket is its own
//    sealed part (the non-zero values of that bucket per note), and each
//    note's squared norm is kept, so cos is computed exactly as
//    `cosineSimilarity` does.
//  · matched: the word sets become one vocabulary and posting lists. A query
//    word counts when it is a substring of one of the note's words, which is
//    exactly `tokenSet.includes(q)` (query words never contain the space that
//    joins a word set). Only the posting blocks of matching words are opened.
//
// Notes are split into segments in Postgres `ORDER BY doc_id` order, so ties
// keep the order the full scan gives them. A note re-indexed after its segment
// was built is scored from its own row, and its old entry no longer counts:
// an entry counts only while `search_col_docs` points at it with the stamp the
// note still has. Notes are never left out: a row this index cannot hold
// exactly (no score blob, an odd vector, an odd word set) is marked to be
// scored from its own row at every search.
//
// FILES (`blob_text`, keyed by blob id) use the same index. A file's keyword
// count is taken over its upload path's words and its text's words together
// (`keywordMatchCount(q, pathTokens + " " + tokens)`), so its entry holds the
// union of both; a file whose path is not plain ASCII, or whose row has no
// word set, is matched as a substring of `lower(rel_path + " " + text)`, and
// its entry then holds the maximal runs of word characters of that lowered
// text, which is the same test. The upload path is never changed (a new upload
// is a new blob) and is part of the entry's stamp anyway. Which files a reader
// may see is decided at search time, as for the row scan.
import { createHmac, hkdfSync } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { aadFor, open, seal } from "../crypto/envelope.js";
import type { DocCrypto } from "../crypto/doc-crypto.js";
import { AWAITING_REMOVAL } from "../blobs/attachment-cleanup.js";
import { EMBED_DIM } from "./embedder.js";
import { openBlobScoreRow, openBlobTextRow, openScoreRow, type SealedScoreRow } from "./sealed-index.js";
import { searchTokenSet } from "./search-tokens.js";

/** Notes (`note_index`) or files (`blob_text`). */
export type ColumnKind = "note" | "file";

type Queryable = Pick<pg.Pool, "query">;
type Connectable = Queryable & { connect?: () => Promise<pg.PoolClient>; totalCount?: number };

const DEFAULT_SEG_DOCS = 8192;
let SEG_DOCS = DEFAULT_SEG_DOCS;
/** Tests only: smaller segments. */
export function setColumnSegDocsForTests(n: number | null): void {
  SEG_DOCS = n ?? DEFAULT_SEG_DOCS;
}
const POSTING_BLOCK_BYTES = 64 * 1024;
/** Rows indexed this long before a build are re-checked at search time (a
 *  transaction that started before the build and committed after it). */
export const COLUMN_CHANGE_MARGIN_MS = 15 * 60_000;
/** Below this many notes a vault is scored row by row (fast enough). */
export const COLUMN_MIN_ROWS = 300;
/** Changed notes that make a refresh write an add-on segment at once. */
export const COLUMN_DELTA_ROWS = 64;
/** Any changed note makes a refresh write one after this long. */
export const COLUMN_DELTA_AGE_MS = 10 * 60_000;
/** A full rebuild past this many segments or this share of replaced entries. */
export const COLUMN_MAX_SEGMENTS = 96;
export const COLUMN_DEAD_SHARE = 0.25;
const MAX_PLAIN = 512 * 1024 * 1024;
/** Extra candidates per segment, for entries the final check drops. */
const SPARE = 8;

// ── sealing ─────────────────────────────────────────────────────────────────
//
// Like an encrypted Lucene directory: every part is sealed on its own (AES-GCM,
// bound by its AAD to the vault, segment and part name), so a search opens only
// the parts it reads. What a search fetches is visible to someone watching the
// database's queries, so neither a part's name nor the order of words in the
// vocabulary says anything without the vault key: bucket parts are named by a
// keyed hash of their number, and words are ordered by a keyed hash (posting
// block numbers then say nothing about which words were searched).

/** A key for names and order only, derived from the vault key (HKDF). */
function orderKey(c: DocCrypto): Buffer {
  return Buffer.from(hkdfSync("sha256", c.key, Buffer.from(c.vaultId, "utf8"), "baalda search-columns order v1", 32));
}

/** The stored name of bucket `i`'s part. */
export function bucketPartName(order: Buffer, i: number): string {
  return "b" + createHmac("sha256", order).update(`bucket:${i}`).digest("hex").slice(0, 20);
}

function partAad(c: DocCrypto, kind: string, seg: number, part: string): Buffer {
  return aadFor("search_columns", kind, c.vaultId, `${seg}.${part}`);
}
function sealPart(c: DocCrypto, kind: string, seg: number, part: string, plain: Buffer): Buffer {
  return seal(c.key, partAad(c, kind, seg, part), deflateRawSync(plain), c.generation);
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

// ── one note's entry ────────────────────────────────────────────────────────

export interface ColumnDoc {
  docId: string;
  stamp: string;
  vec: Float64Array;
  terms: string[];
}

/**
 * The entry for one note, or null when this index cannot reproduce its score
 * exactly (it is then scored from its own row at every search).
 */
export function columnDocOf(c: DocCrypto, docId: string, stamp: string, enc: Buffer | null): ColumnDoc | null {
  if (!enc) return null;
  let s;
  try {
    s = openScoreRow(c, docId, enc);
  } catch {
    return null;
  }
  if (typeof s.tokens !== "string") return null;
  return entryOf(docId, stamp, s.vector, s.tokens === "" ? [] : s.tokens.split(" "));
}

/** An entry from a vector and a word list, or null when either is unusable. */
function entryOf(docId: string, stamp: string, vector: unknown, terms: string[]): ColumnDoc | null {
  if (!Array.isArray(vector) || vector.length !== EMBED_DIM) return null;
  const vec = new Float64Array(EMBED_DIM);
  for (let i = 0; i < EMBED_DIM; i++) {
    const v = vector[i];
    // Non-negative finite values only: then an untouched bucket adds exactly
    // nothing and a touched one makes the score positive.
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    vec[i] = v;
  }
  // Ids are stored newline-joined per segment.
  if (docId.includes("\n")) return null;
  for (const t of terms) {
    if (t === "" || t.includes("\n") || t.includes(" ") || Buffer.from(t, "utf8").toString("utf8") !== t) return null;
  }
  return { docId, stamp, vec, terms };
}

/** Distinct maximal runs of word characters: a query word is a substring of
 *  `text` exactly when it is a substring of one of them. */
export function wordRuns(lowered: string): string[] {
  return Array.from(new Set(lowered.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []));
}

const NON_ASCII = /[^\x01-\x7f]/;

/**
 * The entry for one file, or null when it cannot be reproduced exactly.
 * `full` fetches the row's sealed full text (only for the substring rule).
 */
export async function fileDocOf(
  c: DocCrypto,
  blobId: string,
  stamp: string,
  relPath: string,
  scoreEnc: Buffer | null,
  full: () => Promise<Buffer | null>,
): Promise<ColumnDoc | null> {
  let s: SealedScoreRow | null = null;
  if (scoreEnc) {
    try {
      s = openBlobScoreRow(c, blobId, scoreEnc);
    } catch {
      s = null;
    }
  }
  const nonAscii = NON_ASCII.test(relPath);
  if (s && Array.isArray(s.vector) && typeof s.tokens === "string" && !nonAscii) {
    const pathTokens = searchTokenSet(relPath) ?? "";
    const terms = new Set<string>();
    for (const x of pathTokens.split(" ")) if (x) terms.add(x);
    for (const x of s.tokens.split(" ")) if (x) terms.add(x);
    return entryOf(blobId, stamp, s.vector, [...terms]);
  }
  // The search reads the full row here; so does the entry.
  const enc = await full();
  if (!enc) return null;
  let row;
  try {
    row = openBlobTextRow(c, blobId, enc);
  } catch {
    return null;
  }
  if (!row.vector) return null;
  if (row.tokens === null || nonAscii) return entryOf(blobId, stamp, row.vector, wordRuns(`${relPath} ${row.body}`.toLowerCase()));
  const pathTokens = searchTokenSet(relPath) ?? "";
  const terms = new Set<string>();
  for (const x of pathTokens.split(" ")) if (x) terms.add(x);
  for (const x of row.tokens.split(" ")) if (x) terms.add(x);
  return entryOf(blobId, stamp, row.vector, [...terms]);
}

// ── segment encoding ────────────────────────────────────────────────────────

export interface EncodedSegment {
  head: Buffer;
  buckets: Map<number, Buffer>;
  blocks: Buffer[];
}

/** Plaintext parts of one segment; `docs` in segment order. */
export function encodeSegment(docs: ColumnDoc[], order: Buffer): EncodedSegment {
  const n = docs.length;
  const nb = new Float64Array(n);
  docs.forEach((d, o) => {
    let s = 0;
    for (let i = 0; i < EMBED_DIM; i++) s += d.vec[i] * d.vec[i];
    nb[o] = s;
  });
  const post = new Map<string, number[]>();
  docs.forEach((d, o) => {
    for (const t of d.terms) {
      let p = post.get(t);
      if (!p) post.set(t, (p = []));
      if (p[p.length - 1] !== o) p.push(o);
    }
  });
  const rank = new Map<string, string>();
  for (const t of post.keys()) rank.set(t, createHmac("sha256", order).update(t).digest("base64"));
  const terms = [...post.keys()].sort((a, b) => {
    const x = rank.get(a)!;
    const y = rank.get(b)!;
    return x < y ? -1 : x > y ? 1 : 0;
  });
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
  }
  if (started) blocks.push(o.done());

  const vocabBytes = Buffer.from(vocab, "utf8");
  const head = Buffer.alloc(16 + 8 * n + 4 * terms.length + 4 * blockFirst.length + vocabBytes.length);
  let w = 0;
  head.writeUInt32LE(n, w);
  head.writeUInt32LE(terms.length, (w += 4));
  head.writeUInt32LE(blockFirst.length, (w += 4));
  head.writeUInt32LE(vocabBytes.length, (w += 4));
  w += 4;
  for (let i = 0; i < n; i++, w += 8) head.writeDoubleLE(nb[i], w);
  for (let i = 0; i < terms.length; i++, w += 4) head.writeUInt32LE(starts[i], w);
  for (let i = 0; i < blockFirst.length; i++, w += 4) head.writeUInt32LE(blockFirst[i], w);
  vocabBytes.copy(head, w);

  const buckets = new Map<number, Buffer>();
  for (let i = 0; i < EMBED_DIM; i++) {
    let count = 0;
    for (const d of docs) if (d.vec[i] !== 0) count++;
    if (count === 0) continue;
    const b = Buffer.alloc(4 + 12 * count);
    b.writeUInt32LE(count, 0);
    let oo = 4;
    let vo = 4 + 4 * count;
    docs.forEach((d, ord) => {
      if (d.vec[i] === 0) return;
      b.writeUInt32LE(ord, oo);
      b.writeDoubleLE(d.vec[i], vo);
      oo += 4;
      vo += 8;
    });
    buckets.set(i, b);
  }
  return { head, buckets, blocks };
}

interface Head {
  n: number;
  nb: Float64Array;
  starts: Uint32Array;
  blockFirst: Uint32Array;
  vocab: string;
}

function decodeHead(b: Buffer): Head {
  const n = b.readUInt32LE(0);
  const t = b.readUInt32LE(4);
  const blocks = b.readUInt32LE(8);
  const vb = b.readUInt32LE(12);
  let r = 16;
  const nb = new Float64Array(n);
  for (let i = 0; i < n; i++, r += 8) nb[i] = b.readDoubleLE(r);
  const starts = new Uint32Array(t);
  for (let i = 0; i < t; i++, r += 4) starts[i] = b.readUInt32LE(r);
  const blockFirst = new Uint32Array(blocks);
  for (let i = 0; i < blocks; i++, r += 4) blockFirst[i] = b.readUInt32LE(r);
  if (r + vb !== b.length) throw new Error("search columns: bad head");
  return { n, nb, starts, blockFirst, vocab: b.toString("utf8", r, r + vb) };
}

interface Bucket {
  ords: Uint32Array;
  vals: Float64Array;
}

function decodeBucket(b: Buffer): Bucket {
  const count = b.readUInt32LE(0);
  if (b.length !== 4 + 12 * count) throw new Error("search columns: bad bucket");
  const ords = new Uint32Array(count);
  const vals = new Float64Array(count);
  let r = 4;
  for (let i = 0; i < count; i++, r += 4) ords[i] = b.readUInt32LE(r);
  for (let i = 0; i < count; i++, r += 8) vals[i] = b.readDoubleLE(r);
  return { ords, vals };
}

/** Indexes of the vocabulary words containing `tok`. */
function termsContaining(h: Head, tok: string, each: (t: number) => void): void {
  let from = 0;
  for (;;) {
    const p = h.vocab.indexOf(tok, from);
    if (p < 0) return;
    let lo = 0;
    let hi = h.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (h.starts[mid] <= p) lo = mid;
      else hi = mid - 1;
    }
    each(lo);
    if (lo + 1 >= h.starts.length) return;
    from = h.starts[lo + 1];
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

/** For every word of block `k` that `need` names, OR its bits into each of its notes' masks. */
function applyBlock(h: Head, k: number, body: Buffer, need: Map<number, Uint32Array>, mask: Uint32Array, words: number): void {
  const first = h.blockFirst[k];
  const last = k + 1 < h.blockFirst.length ? h.blockFirst[k + 1] : h.starts.length;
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
    const bits = need.get(t);
    let ord = 0;
    for (let i = 0; i < count; i++) {
      ord += varint();
      if (bits) for (let w = 0; w < words; w++) mask[ord * words + w] |= bits[w];
    }
  }
}

// ── building ────────────────────────────────────────────────────────────────

async function writeSegment(client: pg.PoolClient, c: DocCrypto, kind: string, seg: number, docs: ColumnDoc[]): Promise<void> {
  const order = orderKey(c);
  const enc = encodeSegment(docs, order);
  await client.query(
    `INSERT INTO search_col_segments (vault_id, kind, seg_no, generation, docs, ids, head_enc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [c.vaultId, kind, seg, c.generation, docs.length, docs.map((d) => d.docId).join("\n"), sealPart(c, kind, seg, "h", enc.head)],
  );
  const parts: Array<[string, Buffer]> = [];
  for (const [i, b] of enc.buckets) parts.push([bucketPartName(order, i), b]);
  order.fill(0);
  enc.blocks.forEach((b, k) => parts.push([`p${k}`, b]));
  for (let i = 0; i < parts.length; i += 32) {
    const slice = parts.slice(i, i + 32);
    await client.query(
      `INSERT INTO search_col_parts (vault_id, kind, seg_no, part, body_enc)
       SELECT $1, $2, $3, x.part, x.body FROM unnest($4::text[], $5::bytea[]) AS x(part, body)`,
      [c.vaultId, kind, seg, slice.map((p) => p[0]), slice.map(([name, plain]) => sealPart(c, kind, seg, name, plain))],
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
  rel_path?: string | null;
}

/** A file entry's stamp: its text row's time and its upload path. */
export const FILE_STAMP = (bt: string, b: string) => `(${bt}.updated_at::text || '|' || md5(coalesce(${b}.rel_path, '')))`;

/**
 * Every row of the vault (deleted notes and hidden files too: who may see
 * what is checked at search time, so a restored note needs no rebuild).
 */
function allRowsSql(kind: ColumnKind): string {
  return kind === "note"
    ? `SELECT ni.doc_id, ni.updated_at::text AS stamp, ni.search_score_enc AS enc
         FROM note_index ni WHERE ni.vault_id = $1 AND ni.doc_id > $2 ORDER BY ni.doc_id LIMIT $3`
    : `SELECT bt.blob_id AS doc_id, ${FILE_STAMP("bt", "b")} AS stamp, bt.search_score_enc AS enc, b.rel_path
         FROM blob_text bt JOIN blobs b ON b.id = bt.blob_id
        WHERE bt.vault_id = $1 AND bt.blob_id > $2 ORDER BY bt.blob_id LIMIT $3`;
}

function someRowsSql(kind: ColumnKind): string {
  return kind === "note"
    ? `SELECT ni.doc_id, ni.updated_at::text AS stamp, ni.search_score_enc AS enc
         FROM note_index ni WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[]) ORDER BY ni.doc_id`
    : `SELECT bt.blob_id AS doc_id, ${FILE_STAMP("bt", "b")} AS stamp, bt.search_score_enc AS enc, b.rel_path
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
async function entryOfRow(c: DocCrypto, kind: ColumnKind, client: Queryable, r: BuildRow): Promise<ColumnDoc | null> {
  if (kind === "note") return columnDocOf(c, r.doc_id, r.stamp, r.enc);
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
    let seg = 0;
    let pending: ColumnDoc[] = [];
    const own: Array<{ id: string; ord: number; stamp: string }> = [];
    let after = "";
    for (;;) {
      const { rows } = await client.query<BuildRow>(allRowsSql(kind), [c.vaultId, after, 1000]);
      for (const r of rows) {
        const d = await entryOfRow(c, kind, client, r);
        if (!d) own.push({ id: r.doc_id, ord: 0, stamp: r.stamp });
        else pending.push(d);
        if (pending.length >= SEG_DOCS) {
          await writeSegment(client, c, kind, seg++, pending);
          pending = [];
        }
      }
      if (rows.length < 1000) break;
      after = rows[rows.length - 1].doc_id;
    }
    if (pending.length > 0) await writeSegment(client, c, kind, seg++, pending);
    await placeDocs(client, c.vaultId, kind, -1, own);
    await client.query(
      `INSERT INTO search_col_state (vault_id, kind, generation, built_at, full_built_at)
       VALUES ($1, $4, $2, $3, $3)
       ON CONFLICT (vault_id, kind) DO UPDATE SET generation = EXCLUDED.generation, built_at = EXCLUDED.built_at,
         full_built_at = EXCLUDED.full_built_at`,
      [c.vaultId, c.generation, builtAt, kind],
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
  const { rows: st } = await db.query<{ generation: number; built_at: string; age_ms: number; segs: number; seg_docs: number; placed: number }>(
    `SELECT s.generation, s.built_at::text AS built_at,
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
  const dead = s.seg_docs > 0 ? (s.seg_docs - s.placed) / s.seg_docs : 0;
  if (s.generation !== c.generation || s.segs >= COLUMN_MAX_SEGMENTS || dead > COLUMN_DEAD_SHARE) {
    await buildSearchColumns(c, db, kind);
    return "built";
  }
  const { rows: changed } = await db.query<{ doc_id: string }>(changedOnlySql(kind), [c.vaultId, s.built_at, COLUMN_CHANGE_MARGIN_MS]);
  if (changed.length === 0) return "fresh";
  if (!opts.force && changed.length < COLUMN_DELTA_ROWS && s.age_ms < COLUMN_DELTA_AGE_MS) return "fresh";
  return withLock(db, c.vaultId, kind, async (client) => {
    const { rows: cur } = await client.query<{ built_at: string; generation: number }>(
      "SELECT built_at::text AS built_at, generation FROM search_col_state WHERE vault_id = $1 AND kind = $2",
      [c.vaultId, kind],
    );
    if (!cur[0] || cur[0].generation !== c.generation) return "fresh";
    const builtAt = (await client.query<{ t: string }>("SELECT clock_timestamp()::text AS t")).rows[0].t;
    const { rows: ids } = await client.query<{ doc_id: string }>(changedOnlySql(kind), [c.vaultId, cur[0].built_at, COLUMN_CHANGE_MARGIN_MS]);
    const { rows } = await client.query<BuildRow>(someRowsSql(kind), [c.vaultId, ids.map((r) => r.doc_id)]);
    const docs: ColumnDoc[] = [];
    const own: Array<{ id: string; ord: number; stamp: string }> = [];
    for (const r of rows) {
      const d = await entryOfRow(c, kind, client, r);
      if (d) docs.push(d);
      else own.push({ id: r.doc_id, ord: 0, stamp: r.stamp });
    }
    const { rows: mx } = await client.query<{ n: number }>(
      "SELECT coalesce(max(seg_no), -1)::int + 1 AS n FROM search_col_segments WHERE vault_id = $1 AND kind = $2",
      [c.vaultId, kind],
    );
    for (let i = 0; i < docs.length; i += SEG_DOCS) await writeSegment(client, c, kind, mx[0].n + i / SEG_DOCS, docs.slice(i, i + SEG_DOCS));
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
  qVec: number[];
  qTokens: string[];
  k: number;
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
  /** Milliseconds per step, in order. */
  laps?: Record<string, number>;
}

interface Seg {
  no: number;
  n: number;
  /** Scoped readers only: 1 = readable. */
  allow: Uint8Array | null;
  head: Head;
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
    OR (b.doc_id IS NULL AND $${w}::boolean AND NOT ${AWAITING_REMOVAL("b")}))`;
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
  if (queries.some((q) => q.qVec.length !== EMBED_DIM)) return null;
  let lapAt = Date.now();
  const lap = (name: string) => {
    if (opts.stats) (opts.stats.laps ??= {})[name] = Date.now() - lapAt;
    lapAt = Date.now();
  };
  const own = typeof db.connect === "function" && typeof db.totalCount === "number" ? await db.connect() : null;
  const x: Queryable = own ?? db;
  try {
    // One snapshot: segments, places and checks agree with each other.
    if (own) await own.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows: st } = await x.query<{ generation: number; built_at: string }>(
      "SELECT generation, built_at::text AS built_at FROM search_col_state WHERE vault_id = $1 AND kind = $2",
      [c.vaultId, kind],
    );
    if (!st[0] || st[0].generation !== c.generation) return null;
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
    let segs: Seg[];
    try {
      const { rows } = await x.query<{ seg_no: number; docs: number; ids: string | null; head_enc: Buffer }>(
        `SELECT seg_no, docs, CASE WHEN $3::boolean THEN ids END AS ids, head_enc
           FROM search_col_segments WHERE vault_id = $1 AND kind = $4 AND generation = $2 ORDER BY seg_no`,
        [c.vaultId, c.generation, readable !== null, kind],
      );
      segs = rows.map((r) => {
        const head = decodeHead(openPart(c, kind, r.seg_no, "h", r.head_enc));
        const ids = r.ids === null ? null : r.docs === 0 ? [] : r.ids.split("\n");
        if (head.n !== r.docs || (ids && ids.length !== r.docs)) throw new Error("search columns: segment size");
        // A scoped reader: which entries it may see, worked out once per search.
        let allow: Uint8Array | null = null;
        if (ids) {
          allow = new Uint8Array(r.docs);
          for (let o = 0; o < ids.length; o++) if (readable!.has(ids[o])) allow[o] = 1;
        }
        return { no: r.seg_no, n: r.docs, allow, head };
      });
    } catch (err) {
      console.error(`[search-columns] vault=${c.vaultId} unreadable index, scoring rows instead:`, (err as Error).message);
      return null;
    }
    lap("heads");
    if (opts.stats) opts.stats.segments = segs.length;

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
    // 2. The parts the queries need: their buckets, then the posting blocks of
    //    the words that contain a query word.
    const bucketNos = new Set<number>();
    for (const q of queries) q.qVec.forEach((v, i) => v !== 0 && bucketNos.add(i));
    const wordsOf = queries.map((q) => Math.max(1, Math.ceil(q.qTokens.length / 32)));
    // need[qi][seg] = word index -> bits of the query words it contains
    const need = queries.map((q, qi) =>
      segs.map((s) => {
        const m = new Map<number, Uint32Array>();
        q.qTokens.forEach((tok, j) =>
          termsContaining(s.head, tok, (t) => {
            let bits = m.get(t);
            if (!bits) m.set(t, (bits = new Uint32Array(wordsOf[qi])));
            bits[j >>> 5] |= 1 << (j & 31);
          }),
        );
        return m;
      }),
    );
    const order = orderKey(c);
    const bucketName = new Map<number, string>();
    for (const i of bucketNos) bucketName.set(i, bucketPartName(order, i));
    order.fill(0);
    const wantParts: Array<[number, string]> = [];
    segs.forEach((s, si) => {
      for (const i of bucketNos) wantParts.push([s.no, bucketName.get(i)!]);
      const blocks = new Set<number>();
      for (const per of need) for (const t of per[si].keys()) blocks.add(blockOf(s.head, t));
      for (const k of blocks) wantParts.push([s.no, `p${k}`]);
    });
    lap("vocab");
    const parts = new Map<string, Buffer>();
    try {
      for (let i = 0; i < wantParts.length; i += 400) {
        const slice = wantParts.slice(i, i + 400);
        const { rows } = await x.query<{ seg_no: number; part: string; body_enc: Buffer }>(
          `SELECT p.seg_no, p.part, p.body_enc FROM search_col_parts p
             JOIN unnest($2::int[], $3::text[]) AS w(seg, part) ON p.seg_no = w.seg AND p.part = w.part
            WHERE p.vault_id = $1 AND p.kind = $4`,
          [c.vaultId, slice.map((w) => w[0]), slice.map((w) => w[1]), kind],
        );
        for (const r of rows) parts.set(`${r.seg_no}.${r.part}`, openPart(c, kind, r.seg_no, r.part, r.body_enc));
      }
    } catch (err) {
      console.error(`[search-columns] vault=${c.vaultId} unreadable part, scoring rows instead:`, (err as Error).message);
      return null;
    }
    lap("parts");
    if (opts.stats) opts.stats.parts = parts.size;
    const buckets = new Map<string, Bucket>();
    const bucket = (seg: number, i: number): Bucket | null => {
      const key = `${seg}.${bucketName.get(i)}`;
      let b = buckets.get(key);
      if (!b) {
        const raw = parts.get(key);
        if (!raw) return null;
        buckets.set(key, (b = decodeBucket(raw)));
      }
      return b;
    };

    // 3. Every note's score per segment, exactly as cosineSimilarity + the
    //    keyword boost compute it. 0 = untouched (scores 0 exactly).
    const scores = queries.map((q, qi) => {
      let na = 0;
      for (let i = 0; i < q.qVec.length; i++) na += q.qVec[i] * q.qVec[i];
      const qb = q.qVec.map((v, i) => (v !== 0 ? i : -1)).filter((i) => i >= 0);
      const Q = q.qTokens.length;
      const words = wordsOf[qi];
      return segs.map((s, si) => {
        const dot = new Float64Array(s.n);
        for (const i of qb) {
          const b = bucket(s.no, i);
          if (!b) continue;
          const qv = q.qVec[i];
          for (let e = 0; e < b.ords.length; e++) dot[b.ords[e]] += qv * b.vals[e];
        }
        let mask: Uint32Array | null = null;
        if (Q > 0 && need[qi][si].size > 0) {
          mask = new Uint32Array(s.n * words);
          const blocks = new Set<number>();
          for (const t of need[qi][si].keys()) blocks.add(blockOf(s.head, t));
          for (const k of blocks) {
            const body = parts.get(`${s.no}.p${k}`);
            if (!body) throw new Error("search columns: missing posting block");
            applyBlock(s.head, k, body, need[qi][si], mask, words);
          }
        }
        const out = new Float64Array(s.n);
        for (let o = 0; o < s.n; o++) {
          let matched = 0;
          if (mask) {
            for (let w = 0; w < words; w++) {
              let v = mask[o * words + w];
              while (v) {
                v &= v - 1;
                matched++;
              }
            }
          }
          if (dot[o] === 0 && matched === 0) continue;
          const sim = na === 0 || s.head.nb[o] === 0 ? 0 : dot[o] / (Math.sqrt(na) * Math.sqrt(s.head.nb[o]));
          out[o] = sim + (Q > 0 ? 0.1 * (matched / Q) : 0);
        }
        return out;
      });
    });

    lap("score");
    // 4. Per segment the best (k + spare) positive scores, checked against
    //    where each note's current entry is; widened when a segment lost more
    //    than its spare (its next best could belong in the result).
    const results: ColumnHit[][] = [];
    for (let qi = 0; qi < queries.length; qi++) {
      const q = queries[qi];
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
        // 5. Own-row scores join; zero scores fill in doc_id order when fewer
        //    than k notes scored above zero.
        const pool = new Map<string, number>(valid.map((h) => [h.docId, h.score]));
        let nonZeroOwn = 0;
        for (const [id, score] of ownScores[qi]) {
          pool.set(id, score);
          if (score !== 0) nonZeroOwn++;
        }
        let positives = 0;
        for (const v of pool.values()) if (v > 0) positives++;
        if (positives < q.k) {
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
        // 6. Final order: score, then the database's doc_id order.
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
