//! Binary attachment I/O under the vault's `attachments/` dir (spec 02 §2).
//! Path-validated (traversal-rejected) like all other disk access; writes are
//! atomic (temp file + rename). Attachments are NEVER fed into the note/CRDT
//! pipeline — this module only reads/writes raw bytes and lists metadata.

use crate::error::{AppError, AppResult};
use crate::notefile::{sha256_file, FileSha};
use crate::vault::{
    is_allowed_file, is_ignored_name, is_note_file, rel_path_is_ignored, require_vault_root,
    resolve_in_vault,
};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

/// Metadata for one attachment file (vault-relative), used by the sync diff.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    /// Vault-relative, forward-slash path (e.g. "attachments/img.png").
    pub rel_path: String,
    pub size: u64,
    /// Hex-encoded SHA-256 of the file contents. `None` for a big file nothing
    /// has read yet: it IS there, what it holds is simply not known. Never to be
    /// taken for a missing or a changed file.
    pub sha256: Option<String>,
    /// Last-modified time in Unix milliseconds (0 when the OS won't say). The
    /// sync layer holds back an upload while this is younger than its quiet
    /// period: a file still being written must not be announced by a sha its
    /// final bytes will not have.
    #[serde(default)]
    pub modified_ms: i64,
}

/// Size + mtime of one vault file, for the file card's header. Deliberately
/// cheap: the card wants "4.2 MB, yesterday", and reading 25 MB of video
/// through the IPC bridge to learn that would be absurd.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub size: u64,
    /// Milliseconds since the Unix epoch, or `None` when the OS won't say.
    pub modified: Option<i64>,
    /// Creation ("birth") time in ms since the Unix epoch, or `None` where the
    /// platform/filesystem doesn't record one (many Linux filesystems). The
    /// sync layer's same-path conflict rule orders a local file against the
    /// server note's `created_at` with it, falling back to `modified`.
    #[serde(default)]
    pub created: Option<i64>,
}

/// Stat a vault-relative file. Read-scoped like `read_binary_file` (the whole
/// vault, not just `attachments/`) — the card opens for tree files too.
pub fn file_stat(vault: &Path, rel: &str) -> AppResult<FileStat> {
    let abs = resolve_in_vault(vault, rel)?;
    let meta = std::fs::metadata(&abs)?;
    if !meta.is_file() {
        return Err(AppError::new("not a file"));
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    Ok(FileStat { size: meta.len(), modified, created })
}

/// Whether a `.pdf` really holds a PDF, so it may be drawn in a frame. The
/// asset protocol names a type from the bytes and falls back to a web page, so
/// a web page called `x.pdf` would run as one. The `%PDF-` mark may come a
/// little into the file (readers allow it), but never after any markup.
pub fn is_real_pdf(vault: &Path, rel: &str) -> AppResult<bool> {
    let abs = resolve_in_vault(vault, rel)?;
    let named = abs.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !named || !std::fs::metadata(&abs)?.is_file() {
        return Ok(false);
    }
    let mut head = Vec::with_capacity(1024);
    std::io::Read::read_to_end(&mut std::io::Read::take(std::fs::File::open(&abs)?, 1024), &mut head)?;
    let mark = head.windows(5).position(|w| w == b"%PDF-");
    Ok(mark.is_some_and(|at| !head[..at].contains(&b'<')))
}

/// Is there a FILE at this vault-relative path?
///
/// `Ok(false)` only for a definite answer — nothing there, or something that is
/// not a file. Every other failure (a permission error, an interrupted call) is
/// an `Err`, never a `false`: the disk-delete queue deletes the server's copy of
/// whatever this calls absent, so "couldn't look" must not read as "gone".
pub fn binary_exists(vault: &Path, rel: &str) -> AppResult<bool> {
    let abs = resolve_in_vault(vault, rel)?;
    match std::fs::metadata(&abs) {
        Ok(meta) => Ok(meta.is_file()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        // A component of the path that is a file, not a directory: nothing can
        // exist below it, which is as definite as NotFound.
        Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// Hex SHA-256 over raw bytes.
pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut s = String::with_capacity(64);
    for b in digest {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// Read a binary file at ANY vault-relative path.
///
/// The read/write asymmetry here is deliberate, not an oversight: writes are
/// confined to `attachments/` (`ensure_attachment_rel`, so nothing can drop
/// bytes next to a user's notes), while reads answer for the whole vault. Every
/// viewer needs that — a PDF, a CSV, a `.docx` or a video imported into
/// `Projects/` is a tree file, not an attachment, and refusing to read it would
/// make the sidebar list files nothing can open. `resolve_in_vault` is still
/// what bounds the path, so `..`/absolute escapes are rejected either way.
pub fn read_binary_file(vault: &Path, rel: &str) -> AppResult<Vec<u8>> {
    let abs = resolve_in_vault(vault, rel)?;
    Ok(std::fs::read(&abs)?)
}

/// A binary write may only target the `attachments/` subtree — never a note
/// path, the hidden `.context/` store, or any ignored/dotfile segment.
/// Server-supplied blob `rel_path`s flow into `write_binary_file`, so this
/// bounds an attacker-chosen path. Defence in depth behind the TS
/// `isSafeAttachmentRelPath` download filter and `resolve_in_vault`'s traversal
/// check.
fn ensure_attachment_rel(rel: &str) -> AppResult<()> {
    let mut segs = rel.split('/');
    if segs.next() != Some("attachments") {
        return Err(AppError::new("attachment path must be under attachments/"));
    }
    let mut named = false;
    for seg in segs {
        named = true;
        if seg.is_empty() || seg == "." || seg == ".." || is_ignored_name(seg) {
            return Err(AppError::new("invalid attachment path segment"));
        }
    }
    if !named {
        return Err(AppError::new("attachment path must name a file"));
    }
    Ok(())
}

/// The write guard for a binary that lives in the TREE rather than in
/// `attachments/` — a `.docx` a teammate dropped into `Team/`, which another
/// device has to materialise at that same path.
///
/// Deliberately a SECOND guard rather than a relaxation of
/// {@link ensure_attachment_rel}: that one still bounds every
/// `attachments/`-targeted write, and widening it would hand a member who sets
/// a blob's `rel_path` the whole vault. What this one accepts is exactly the set
/// the binary walk produces — a surfaced, non-note extension outside `.context`,
/// `.git`, dotfiles and `DENIED_DIRS` — so a server-supplied path can name a
/// file the user could have dropped there themselves and nothing else. Notes
/// are refused because they belong to the CRDT pipeline; a blob must never be
/// able to overwrite one.
fn ensure_tree_binary_rel(rel: &str) -> AppResult<()> {
    if rel.is_empty() || rel_path_is_ignored(rel) {
        return Err(AppError::new("invalid tree binary path"));
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if !is_allowed_file(name) || is_note_file(name) {
        return Err(AppError::new("not a syncable binary file type"));
    }
    Ok(())
}

/// Atomic write of raw bytes to a TREE binary path (see
/// {@link ensure_tree_binary_rel}). Same temp+rename as `write_binary_file`,
/// different accepted set.
pub fn write_tree_binary(vault: &Path, rel: &str, bytes: &[u8]) -> AppResult<()> {
    ensure_tree_binary_rel(rel)?;
    crate::vault::refuse_excluded(vault, rel, false)?;
    write_bytes_atomic(vault, rel, bytes)
}

/// Atomic write of raw bytes: temp file in the same dir, then rename over the
/// target so readers never observe a half-written file. Creates parent dirs.
pub fn write_binary_file(vault: &Path, rel: &str, bytes: &[u8]) -> AppResult<()> {
    ensure_attachment_rel(rel)?;
    write_bytes_atomic(vault, rel, bytes)
}

/// The write itself, once a caller's guard has accepted the path. Private, so
/// nothing can reach it without passing one of the two guards above.
fn write_bytes_atomic(vault: &Path, rel: &str, bytes: &[u8]) -> AppResult<()> {
    let abs = resolve_in_vault(vault, rel)?;
    require_vault_root(vault)?;
    crate::vault::refuse_through_link(vault, rel)?;
    let parent = abs
        .parent()
        .ok_or_else(|| AppError::new("attachment has no parent directory"))?;
    std::fs::create_dir_all(parent)?;

    let file_name = abs
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| AppError::new("invalid file name"))?;
    // Unique per call, never one shared `.{name}.tmp`: two writers of the same
    // path would otherwise interleave into it (see `notefile::temp_sibling`).
    let tmp = crate::notefile::temp_sibling(parent, file_name);

    // A failed write or rename takes its temp file with it: on Windows a file
    // another program holds open (a PDF in a viewer) refuses the rename, which
    // left one hidden copy of the whole file beside it per attempt.
    if let Err(e) = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, &abs)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// One cached hash: what a file looked like the last time we hashed it.
///
/// `(size, mtime_ns)` is the validity key — the same pair the `files` table
/// uses to decide a note/binary is unchanged. Not a perfect change detector in
/// theory (a same-size write inside one filesystem timestamp tick), but the
/// files under `attachments/` are content-addressed and never edited in place,
/// so in practice a changed file is a NEW path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HashEntry {
    pub size: u64,
    pub mtime_ns: i64,
    pub sha256: String,
}

/// What one `attachments/` walk produced.
pub struct AttachmentListing {
    /// The listing itself, sorted by path.
    pub items: Vec<AttachmentMeta>,
    /// The cache as it should now be persisted: exactly the files that exist,
    /// so writing it back is also the prune.
    pub cache: HashMap<String, HashEntry>,
    /// How many files actually had to be read+hashed this pass (0 = all cached).
    pub hashed: usize,
    /// Whether `cache` differs from what was passed in (nothing to write if not).
    pub changed: bool,
}

/// List every file under the vault's `attachments/` dir (recursively), skipping
/// dotfiles/dotfolders. Returns an empty list if the dir is absent.
///
/// Uncached: hashes every file. Kept for callers (and tests) that have no index
/// to cache into — {@link list_attachments_cached} is what the sync path uses.
pub fn list_attachments(vault: &Path) -> AppResult<Vec<AttachmentMeta>> {
    Ok(list_attachments_cached(vault, &HashMap::new())?.items)
}

/// The same walk, but reusing a previously-computed sha256 whenever the file's
/// `(size, mtime)` is unchanged.
///
/// This is the difference between an attachment reconcile that costs a `stat`
/// per file and one that re-reads every byte in `attachments/` — which the
/// watcher can fire every few seconds, and which on a vault holding a few
/// hundred megabytes of images and video is seconds of disk I/O for an answer
/// that never changes. Files that DO need hashing are streamed
/// (`notefile::sha256_file`), so a 500 MB video costs a 64 KB buffer rather
/// than a 500 MB allocation.
pub fn list_attachments_cached(
    vault: &Path,
    cached: &HashMap<String, HashEntry>,
) -> AppResult<AttachmentListing> {
    let root = vault.join(ATTACHMENTS_DIR);
    let mut found: Vec<(String, PathBuf, u64, i64)> = Vec::new();
    if root.is_dir() {
        walk(vault, &root, &|_| true, &mut found)?;
    }
    hash_listing(found, cached, None)
}

/// How a listing treats big files: one of at least `from_bytes` is never read
/// here. Its sha comes from the cache, else from `known` (what an earlier read
/// of the same file on disk said, under whatever name it had then), else it is
/// listed as not read yet.
pub struct DeferLarge<'a> {
    pub from_bytes: u64,
    pub known: &'a dyn Fn(&Path, u64, i64) -> Option<String>,
}

/// The vault-root store for content-addressed attachments (editor drops).
/// Mirrors `vault.rs`'s own constant and `stats.rs ATTACHMENTS_DIR`.
pub const ATTACHMENTS_DIR: &str = "attachments";
/// The same, as a path prefix — compared per file, so it is a constant rather
/// than a `format!` per candidate.
const ATTACHMENTS_PREFIX: &str = "attachments/";

/// Does the binary sync mirror this vault-relative path?
///
/// Two sets, deliberately: everything under the root `attachments/` store (its
/// files are content-addressed and hidden, and the names are ours, so the
/// extension is not a question anyone asked), plus every TREE binary — a
/// surfaced, non-note extension anywhere else in the vault. `.context/`,
/// `.git`, dotfiles and `DENIED_DIRS` are out of both, and notes are out of the
/// second: they ride the CRDT bridge, not the blob store.
pub fn is_syncable_binary(rel: &str) -> bool {
    if rel.is_empty() || rel_path_is_ignored(rel) {
        return false;
    }
    if rel.starts_with(ATTACHMENTS_PREFIX) {
        return true;
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    is_allowed_file(name) && !is_note_file(name)
}

/// The same listing over the WHOLE vault: `attachments/` plus every tree binary
/// (see {@link is_syncable_binary}).
///
/// A strict superset of {@link list_attachments_cached}, which is why the two
/// share one hash cache: the binary walk re-states every attachment entry, so
/// writing its cache back prunes nothing the attachment walk still wants. (The
/// reverse is not true — an `attachments/`-only walk would prune the tree
/// entries — which is why `list_attachments` has no caller left in the sync
/// path.)
pub fn list_binaries_cached(
    vault: &Path,
    cached: &HashMap<String, HashEntry>,
    defer: Option<&DeferLarge>,
) -> AppResult<AttachmentListing> {
    let mut found: Vec<(String, PathBuf, u64, i64)> = Vec::new();
    if vault.is_dir() {
        walk(vault, vault, &is_syncable_binary, &mut found)?;
    }
    hash_listing(found, cached, defer)
}

/// Every syncable binary in the vault, hashed. The uncached twin of
/// {@link list_binaries_cached}, for callers and tests with no index.
pub fn list_binaries(vault: &Path) -> AppResult<Vec<AttachmentMeta>> {
    Ok(list_binaries_cached(vault, &HashMap::new(), None)?.items)
}

/// Hash what a walk found, reusing a cached sha wherever `(size, mtime)` says
/// the bytes cannot have moved. Shared by both walks — the only difference
/// between them is which files reach here.
fn hash_listing(
    mut found: Vec<(String, PathBuf, u64, i64)>,
    cached: &HashMap<String, HashEntry>,
    defer: Option<&DeferLarge>,
) -> AppResult<AttachmentListing> {
    // Deterministic order (stable diffs, stable tests).
    found.sort_by(|a, b| a.0.cmp(&b.0));

    let mut items = Vec::with_capacity(found.len());
    let mut cache: HashMap<String, HashEntry> = HashMap::with_capacity(found.len());
    let mut hashed = 0usize;
    for (rel, abs, size, mtime_ns) in found {
        let hit = cached
            .get(&rel)
            .filter(|e| e.size == size && e.mtime_ns == mtime_ns)
            .map(|e| e.sha256.clone());
        let big = defer.filter(|d| size >= d.from_bytes);
        let hit = hit.or_else(|| big.and_then(|d| (d.known)(&abs, size, mtime_ns)));
        if hit.is_none() && big.is_some() {
            items.push(AttachmentMeta { rel_path: rel, size, sha256: None, modified_ms: mtime_ns / 1_000_000 });
            continue;
        }
        let sha = match hit {
            Some(sha) => sha,
            None => {
                hashed += 1;
                match sha256_file(&abs) {
                    Ok(sha) => sha,
                    // Gone between the walk and its hash: not in the listing.
                    Err(_) if !abs.exists() => continue,
                    Err(e) => return Err(e.into()),
                }
            }
        };
        cache.insert(
            rel.clone(),
            HashEntry { size, mtime_ns, sha256: sha.clone() },
        );
        items.push(AttachmentMeta {
            rel_path: rel,
            size,
            sha256: Some(sha),
            modified_ms: mtime_ns / 1_000_000,
        });
    }
    // A prune is just "the new map has fewer/other keys", so one comparison
    // covers both a vanished file and a re-hashed one.
    let changed = cache != *cached;
    Ok(AttachmentListing { items, cache, hashed, changed })
}

/// Collect `(rel_path, abs, size, mtime_ns)` for every non-ignored file under
/// `dir` that `keep` accepts. Deliberately reads no contents — hashing is the
/// caller's decision, because the cache may already know the answer.
///
/// `keep` is asked about the vault-relative PATH, not the name: "is this under
/// `attachments/`" is the one question the whole-vault walk cannot answer from
/// a file name alone.
fn walk(
    vault: &Path,
    dir: &Path,
    keep: &dyn Fn(&str) -> bool,
    out: &mut Vec<(String, PathBuf, u64, i64)>,
) -> AppResult<()> {
    // A file or folder that disappears while the walk runs (a move, a download's
    // rename, an editor's save) is simply not in the listing: it is gone. Failing
    // the whole walk instead stopped every pass that needed it, folder-move
    // pairing included, for as long as anything in the vault kept changing.
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && dir != vault => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue; // skip dotfiles / .context / .git / node_modules and our .*.tmp writes
        }
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        if file_type.is_dir() {
            // The vault's sync rules (#401): never walked, never uploaded.
            if crate::sync_rules::excludes(vault, &rel_from(vault, &path), true) {
                continue;
            }
            walk(vault, &path, keep, out)?;
        } else if file_type.is_file() {
            let rel = rel_from(vault, &path);
            if !keep(&rel) || crate::sync_rules::excludes(vault, &rel, false) {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            };
            out.push((rel, path, meta.len(), mtime_ns(&meta)));
        }
    }
    Ok(())
}

/// A file's mtime in nanoseconds since the Unix epoch, or 0 when the OS won't
/// say. Nanoseconds (not the millis `file_stat` reports) because this is a
/// change DETECTOR: a rewrite inside the same millisecond is exactly the case
/// a coarser stamp misses.
pub(crate) fn mtime_ns(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0)
}

/// Vault-relative forward-slash path of `abs` under `root`.
fn rel_from(root: &Path, abs: &Path) -> String {
    abs.strip_prefix(root)
        .unwrap_or(abs)
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect::<Vec<_>>()
        .join("/")
}

// ---- Transport: bytes move through Rust, not the webview -------------------
//
// The webview can PUT to a presigned URL, but every part of doing so is worse:
// the bucket then needs CORS for a `tauri://localhost` Origin, the CSP's
// `connect-src` has to permit whatever plain-http MinIO a self-hoster runs, and
// a 500 MB video has to exist in the JS heap first. These two commands stream
// straight from/to disk instead. `lib/api.ts` keeps a webview fallback for the
// cases where an invoke is not available.
//
// AUTH IS THE CALLER'S BUSINESS, deliberately. Upload URLs carry their own
// credential — an S3 signature, or our own route's `?t=` upload token — and S3
// REJECTS a request that presents both a presign and an `Authorization` header,
// so nothing here adds one. The only headers sent are the ones passed in.

/// How long a connection gets to be established before we give up.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// How long a transfer may go without a single byte moving. A limit on the
/// whole time instead (it was 30 minutes) cut off every big file on a slow
/// connection, however well it was going.
const STUCK_AFTER: Duration = Duration::from_secs(60);

/// The wait for the answer once the whole body is handed over: the system may
/// still be sending what it holds, and a store checks what it received.
const ANSWER_WAIT: Duration = Duration::from_secs(3 * 60);

/// One step of a download (the answer, or the next bytes), given up on when
/// nothing arrives.
pub(crate) async fn unless_stuck<T>(step: impl std::future::Future<Output = T>) -> AppResult<T> {
    tokio::time::timeout(STUCK_AFTER, step)
        .await
        .map_err(|_| AppError::new("download failed: nothing arrived for a minute"))
}

/// Send an upload, given up on when its body stops being read (the connection
/// no longer takes anything) or no answer follows it. `moved` counts the reads,
/// `verified` says the body is complete.
async fn send_unless_stuck(
    req: reqwest::RequestBuilder,
    moved: Arc<std::sync::atomic::AtomicU64>,
    verified: Arc<std::sync::atomic::AtomicBool>,
    stuck_after: Duration,
    answer_wait: Duration,
) -> AppResult<reqwest::Response> {
    use std::sync::atomic::Ordering::SeqCst;
    let watch = async {
        let mut seen = moved.load(SeqCst);
        loop {
            let done = verified.load(SeqCst);
            tokio::time::sleep(if done { answer_wait } else { stuck_after }).await;
            let now = moved.load(SeqCst);
            if now == seen && verified.load(SeqCst) == done {
                return;
            }
            seen = now;
        }
    };
    let send = req.send();
    tokio::pin!(send, watch);
    std::future::poll_fn(|cx| {
        use std::future::Future;
        use std::task::Poll;
        if let Poll::Ready(r) = send.as_mut().poll(cx) {
            return Poll::Ready(r.map_err(|e| AppError::new(format!("upload failed: {}", e.without_url()))));
        }
        match watch.as_mut().poll(cx) {
            Poll::Ready(()) => Poll::Ready(Err(AppError::new("upload failed: the connection stopped moving"))),
            Poll::Pending => Poll::Pending,
        }
    })
    .await
}

/// Cap on how much of a failed response we quote back to the TS layer.
pub(crate) const ERROR_BODY_MAX: usize = 2048;

/// Truncate to at most `max` BYTES, backing up to the nearest char boundary.
///
/// `String::truncate` panics when the index splits a multibyte char, and the
/// only caller is an error path — an S3/MinIO XML fault naming a non-ASCII key,
/// or a proxy's localized HTML — so the crash would arrive exactly when the
/// transport was already failing. (`str::floor_char_boundary` is still
/// unstable, hence the hand-rolled walk.)
pub(crate) fn truncate_at_char_boundary(s: &mut String, max: usize) {
    if s.len() <= max {
        return;
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

/// One shared client, built once.
///
/// `redirect(none)` is a SECURITY setting, not a preference: reqwest forwards
/// `Authorization` across a redirect, and `GET /api/blobs/:id` answers 302 to a
/// presigned S3 URL — which rejects a request carrying both a signature and a
/// bearer. The desktop therefore asks `GET /api/blobs/:id/url` for the target
/// and fetches THAT; a 3xx arriving here is a bug or a hostile server, and is
/// surfaced as the status rather than followed.
///
/// The crypto provider is INSTALLED here, not left to a crate feature: reqwest
/// is built with `rustls-no-provider` (matching what `tauri-plugin-updater`
/// already turns on, so there is one copy of reqwest), and rustls 0.23 wants a
/// process-default provider before ANY `ClientConfig` exists — without one,
/// `build()` panics from inside rather than returning an error, which is how a
/// dropped PDF turned into "No rustls crypto provider is configured" the first
/// time the transport ran. It lives next to the client rather than in `lib.rs`
/// setup for two reasons: this transport is the only consumer, so a `setup`
/// hook would be action-at-a-distance for a panic that happens here; and the
/// updater installs its own provider on its own path, so there is no single
/// startup point that owns the choice. `install_default` returns `Err` when one
/// is ALREADY installed (the updater got there first, or a second `Lazy` init
/// raced) — that is the success case too, so the result is deliberately
/// ignored. `ring` is the same backend hyper-rustls already compiles in.
///
/// The build error is mapped rather than unwrapped so a future misconfiguration
/// surfaces as a command error instead of killing the invoke.
///
/// A computer with no certificate store (a small container image without the
/// ca-certificates package, where the command line runs) can't start the
/// system's certificate check, and the client failed to build: every transfer
/// failed, plain http included, and was retried forever. It then falls back to
/// the bundled Mozilla roots.
static HTTP: Lazy<Result<reqwest::Client, String>> = Lazy::new(|| {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let builder = || {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
    };
    builder().build().or_else(|first| {
        let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .filter_map(|c| reqwest::Certificate::from_der(c.as_ref()).ok());
        builder()
            .tls_certs_only(roots)
            .build()
            .map_err(|e| format!("{first}; with the bundled certificates: {e}"))
    })
});

pub(crate) fn client() -> AppResult<reqwest::Client> {
    match HTTP.as_ref() {
        Ok(c) => Ok(c.clone()),
        Err(e) => Err(AppError::new(format!("HTTP client unavailable: {e}"))),
    }
}

/// Half-open byte range `[start, end)` of the file to send — one multipart part.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
    /// What these bytes hash to, when the file was read before
    /// ([`crate::large_files::read_sums`]): the part is compared with it.
    #[serde(default)]
    pub sha256: Option<String>,
}

/// What an upload PUT answered. The STATUS is returned rather than turned into
/// an error because the TS flow branches on it (an expired presign is a 403 to
/// re-mint, a 409 is "retry the PUT", a 5xx is "next pass").
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadOutcome {
    pub status: u16,
    /// S3's part receipt; `complete` replays it back. Absent on our own route.
    pub etag: Option<String>,
    /// A truncated body, only when the status was not 2xx.
    pub error: Option<String>,
}

/// What a download wrote. `bytes` is what landed on disk; `sha256` is what it
/// hashes to, already checked against the expected value when one was given.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOutcome {
    pub status: u16,
    pub bytes: u64,
    pub sha256: String,
}

/// Turn a plain string map into request headers, refusing anything malformed
/// rather than silently dropping it — a presign that loses its `content-length`
/// fails in a much more confusing place.
pub(crate) fn header_map(headers: &HashMap<String, String>) -> AppResult<reqwest::header::HeaderMap> {
    use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
    let mut out = HeaderMap::with_capacity(headers.len());
    for (k, v) in headers {
        let name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|_| AppError::new(format!("invalid header name: {k}")))?;
        let value = HeaderValue::from_str(v)
            .map_err(|_| AppError::new(format!("invalid value for header {k}")))?;
        out.insert(name, value);
    }
    Ok(out)
}

fn method_of(method: &str) -> AppResult<reqwest::Method> {
    // The method comes with the server's answer; an upload is a PUT.
    if method.eq_ignore_ascii_case("PUT") {
        Ok(reqwest::Method::PUT)
    } else {
        Err(AppError::new(format!("invalid upload method: {method:?}")))
    }
}

/// An address only this computer answers on (loopback, link-local).
fn is_this_computer(ip: std::net::IpAddr) -> bool {
    match ip.to_canonical() {
        std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_link_local() || v4.is_unspecified(),
        std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unicast_link_local() || v6.is_unspecified(),
    }
}

/// Does this URL's host lead to this computer itself? A name that can't be
/// looked up answers false: the request will fail, or go through a proxy.
fn leads_to_this_computer(url: &reqwest::Url) -> bool {
    use std::net::ToSocketAddrs;
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    (host, url.port_or_known_default().unwrap_or(443))
        .to_socket_addrs()
        .is_ok_and(|mut addrs| addrs.any(|a| is_this_computer(a.ip())))
}

/// Refuse a transfer address that points back at this computer, unless the
/// sync server is itself here (a local server). The server names the address,
/// and what listens on this computer is none of its business. A private network
/// address is fine: a self-hosted store often has one.
pub(crate) async fn refuse_local_target(url: &str, server_url: Option<&str>) -> AppResult<()> {
    let Some(server) = server_url.and_then(|s| reqwest::Url::parse(s).ok()) else { return Ok(()) };
    let target = reqwest::Url::parse(url).map_err(|_| AppError::new("invalid transfer address"))?;
    if target.origin() == server.origin() {
        return Ok(());
    }
    let refused = tokio::task::spawn_blocking(move || {
        leads_to_this_computer(&target) && !leads_to_this_computer(&server)
    })
    .await
    .unwrap_or(false);
    if refused {
        return Err(AppError::new("the server gave a transfer address on this computer"));
    }
    Ok(())
}

/// Prefix of the error an upload returns when the bytes it streamed are not
/// the bytes the intent declared. The TS side matches on it (`attachments.ts
/// isChangedDuringUpload`): transient, never `complete`d, rehashed next pass.
pub const CHANGED_DURING_UPLOAD: &str = "file changed during upload";

fn changed_error(rel: &str, why: &str) -> AppError {
    AppError::new(format!("{CHANGED_DURING_UPLOAD}: {rel}: {why}"))
}

/// An `AsyncRead` that hashes and counts what passes through it and FAILS the
/// read that would complete the body when the total length or (for a whole
/// file) the sha256 differs from what was declared. Failing that last read is
/// what aborts the request before the store sees a complete, wrong object; the
/// reason is also recorded in `mismatch`, because a transport error does not
/// carry it back out of `send()`.
struct VerifyingReader<R> {
    inner: R,
    len: u64,
    seen: u64,
    hasher: FileSha,
    expected_sha256: Option<String>,
    /// Bytes handed over so far, watched for a stuck connection.
    moved: Arc<std::sync::atomic::AtomicU64>,
    mismatch: Arc<Mutex<Option<String>>>,
    /// Set once the read that completes the body passed its checks. A 2xx
    /// is only success with this set: a server may answer before the body
    /// reached its end, and then nothing was ever verified.
    verified: Arc<std::sync::atomic::AtomicBool>,
    done: bool,
}

impl<R> VerifyingReader<R> {
    fn new(
        inner: R,
        len: u64,
        expected_sha256: Option<String>,
        mismatch: Arc<Mutex<Option<String>>>,
        verified: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self {
            inner,
            len,
            seen: 0,
            hasher: FileSha::new(),
            expected_sha256: expected_sha256.map(|s| s.to_ascii_lowercase()),
            moved: Arc::default(),
            mismatch,
            verified,
            done: false,
        }
    }

    fn fail(&mut self, why: String) -> std::io::Error {
        *self.mismatch.lock().unwrap() = Some(why.clone());
        std::io::Error::new(std::io::ErrorKind::InvalidData, why)
    }

    /// The end-of-body check: `None` when the bytes are what was declared.
    fn verdict(&mut self) -> Option<String> {
        if self.seen != self.len {
            return Some(format!("sent {} of {} bytes", self.seen, self.len));
        }
        let want = self.expected_sha256.as_ref()?;
        let got = self.hasher.clone().hex();
        (got != *want).then(|| format!("streamed sha256 {got}, intent declared {want}"))
    }
}

impl<R: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for VerifyingReader<R> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        use std::task::Poll;
        let this = self.get_mut();
        if this.done {
            return Poll::Ready(Ok(()));
        }
        let before = buf.filled().len();
        match std::pin::Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
            Poll::Ready(Ok(())) => {
                let fresh = &buf.filled()[before..];
                let eof = fresh.is_empty();
                this.seen += fresh.len() as u64;
                this.hasher.update(fresh);
                this.moved.fetch_add(fresh.len() as u64, std::sync::atomic::Ordering::SeqCst);
                // Judge on the read that completes the body (hyper may never
                // poll past `content-length`), or at a premature EOF.
                if eof || this.seen >= this.len {
                    this.done = eof;
                    if let Some(why) = this.verdict() {
                        this.done = true;
                        // An erroring read must hand back nothing (the
                        // `AsyncRead` contract): the final chunk never leaves.
                        buf.set_filled(before);
                        return Poll::Ready(Err(this.fail(why)));
                    }
                    this.verified.store(true, std::sync::atomic::Ordering::SeqCst);
                }
                Poll::Ready(Ok(()))
            }
        }
    }
}

/// Stream a vault file (or one byte range of it) to `url`.
///
/// READ scope is the whole vault, like `read_binary_file` — the sync layer only
/// ever passes `attachments/…`, but an imported binary living in a note folder
/// is a legitimate upload source. `resolve_in_vault` is still what bounds it.
///
/// The body is a `ReaderStream`, so the file is read in chunks as the socket
/// drains. `content-length` comes from the caller's headers (the presign SIGNS
/// it), which is also what keeps hyper from falling back to chunked encoding —
/// S3 rejects a chunked presigned PUT.
pub async fn upload_file(
    vault: &Path,
    rel: &str,
    url: &str,
    method: &str,
    headers: &HashMap<String, String>,
    range: Option<ByteRange>,
    expected_sha256: Option<&str>,
    expected_size: Option<u64>,
    server_url: Option<&str>,
) -> AppResult<UploadOutcome> {
    refuse_local_target(url, server_url).await?;
    let abs = resolve_in_vault(vault, rel)?;
    crate::vault::refuse_through_link(vault, rel)?;
    let meta = std::fs::metadata(&abs)?;
    if !meta.is_file() {
        return Err(AppError::new("not a file"));
    }
    if let Some(want) = expected_size {
        if meta.len() != want {
            return Err(changed_error(
                rel,
                &format!("size is {} bytes, intent declared {want}", meta.len()),
            ));
        }
    }
    let part_sha = range.as_ref().and_then(|r| r.sha256.clone());
    let (start, len) = match &range {
        Some(r) => {
            if r.end < r.start || r.end > meta.len() {
                return Err(AppError::new(format!(
                    "range {}..{} is outside {rel} ({} bytes)",
                    r.start,
                    r.end,
                    meta.len()
                )));
            }
            (r.start, r.end - r.start)
        }
        None => (0, meta.len()),
    };

    let mut file = tokio::fs::File::open(&abs).await?;
    if start > 0 {
        file.seek(std::io::SeekFrom::Start(start)).await?;
    }
    // Hash and count exactly what goes on the wire. The sha the intent declared
    // came from a hash pass that may predate a writer (an AI agent still saving
    // an image): streaming whatever is on disk NOW put truncated bytes in the
    // store under the declared sha, and every other device's download failed
    // its hash check forever. A whole-file upload is verified against that sha;
    // a part against its own sha when the caller knows it, else for length.
    let mismatch: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let expect_sha = if range.is_none() { expected_sha256.map(str::to_owned) } else { part_sha };
    // An empty body may never be polled at all, so it is judged here.
    let verified = Arc::new(std::sync::atomic::AtomicBool::new(false));
    if len == 0 {
        if let Some(want) = expect_sha.as_deref() {
            let empty = FileSha::new().hex();
            if !want.eq_ignore_ascii_case(&empty) {
                return Err(changed_error(rel, &format!("file is empty, intent declared {want}")));
            }
        }
        verified.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    let reader = VerifyingReader::new(file.take(len), len, expect_sha, mismatch.clone(), verified.clone());
    let moved = reader.moved.clone();
    let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::with_capacity(reader, 64 << 10));

    let mut req = client()?
        .request(method_of(method)?, url)
        .headers(header_map(headers)?)
        .body(body);
    // Belt and braces: if the server's presign did not name a length, supply
    // the one we are actually sending so the request never goes out chunked.
    if !headers.keys().any(|k| k.eq_ignore_ascii_case("content-length")) {
        req = req.header(reqwest::header::CONTENT_LENGTH, len);
    }

    let sent = send_unless_stuck(req, moved, verified.clone(), STUCK_AFTER, ANSWER_WAIT).await;
    // The verifier fails the body stream, which aborts the request — but the
    // server may still have answered (or the transport reports something
    // generic), so the recorded mismatch is what decides, whatever came back.
    if let Some(why) = mismatch.lock().unwrap().take() {
        return Err(changed_error(rel, &why));
    }
    let res = sent?;
    let status = res.status().as_u16();
    // A 2xx that arrived before the body reached its end proves nothing about
    // the bytes: the sha check never ran. Never report that as success.
    if (200..300).contains(&status) && !verified.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(AppError::new(format!(
            "upload failed: the server answered before all {len} bytes of {rel} were sent"
        )));
    }
    let etag = res
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let error = if (200..300).contains(&status) {
        None
    } else {
        let mut body = res.text().await.unwrap_or_default();
        truncate_at_char_boundary(&mut body, ERROR_BODY_MAX);
        Some(body)
    };
    Ok(UploadOutcome { status, etag, error })
}

/// Stream `url` into a vault-relative binary path, atomically.
///
/// WRITE scope is one of the two guards, never `resolve_in_vault` alone: the
/// path comes from the SERVER, so a member who set a blob's `rel_path` to
/// `.context/…` or to a note must not be able to make every teammate's client
/// overwrite it. `tree: false` is the `attachments/` store
/// (`ensure_attachment_rel`); `tree: true` is a binary that lives in the tree
/// (`ensure_tree_binary_rel`) — a surfaced non-note extension outside the
/// ignored dirs, and nothing else.
///
/// Bytes land in `.<name>.tmp` beside the target and are hashed as they are
/// written; the rename only happens once the digest matches `expected_sha256`.
/// A mismatch (or any non-2xx) deletes the temp file and fails — half a file
/// under the real name would look like a valid attachment to the next diff.
///
/// `only_over` says what may be there when the bytes land: `""` nothing, a
/// sha256 only that version. Anything else (someone saved the file meanwhile)
/// is kept and the download refused with [`CHANGED_MEANWHILE`].
pub async fn download_file(
    vault: &Path,
    rel: &str,
    url: &str,
    headers: &HashMap<String, String>,
    expected_sha256: Option<&str>,
    tree: bool,
    server_url: Option<&str>,
    only_over: Option<&str>,
) -> AppResult<DownloadOutcome> {
    refuse_local_target(url, server_url).await?;
    guard_download_target(vault, rel, tree)?;
    let abs = resolve_in_vault(vault, rel)?;
    require_vault_root(vault)?;
    crate::vault::refuse_through_link(vault, rel)?;
    let parent = abs
        .parent()
        .ok_or_else(|| AppError::new("attachment has no parent directory"))?;
    // The folders this download makes are its own: a download that fails (a
    // dropped connection, a teammate's delete winning the race, a bad hash)
    // takes back the EMPTY ones it made. Left behind, the empty folder had no
    // server identity, so this device registered it as a NEW folder and a
    // folder a teammate had just deleted came back for everyone (five-app test,
    // 2026-12-04: a picture's download hung for a minute while its folder was
    // deleted).
    let created = create_dirs_tracked(parent)?;
    let out = fetch_into(&abs, parent, url, headers, expected_sha256, only_over).await;
    if out.is_err() {
        remove_created_dirs(&created);
    }
    out
}

/// May a path the SERVER named be written? (See [`download_file`].)
pub(crate) fn guard_download_target(vault: &Path, rel: &str, tree: bool) -> AppResult<()> {
    if !tree {
        return ensure_attachment_rel(rel);
    }
    ensure_tree_binary_rel(rel)?;
    // Not a permanent failure on purpose: lifting the rule makes it valid.
    crate::vault::refuse_excluded(vault, rel, false)
}

/// Every missing directory from `dir` up to the first one that exists, deepest
/// first, then `create_dir_all(dir)`: what this call made, so it can take it back.
pub(crate) fn create_dirs_tracked(dir: &Path) -> AppResult<Vec<PathBuf>> {
    let mut missing = Vec::new();
    let mut cur = Some(dir);
    while let Some(d) = cur {
        if d.exists() {
            break;
        }
        missing.push(d.to_path_buf());
        cur = d.parent();
    }
    std::fs::create_dir_all(dir)?;
    Ok(missing)
}

/// Remove the directories `create_dirs_tracked` made, deepest first, only
/// while they are empty: anything another writer put there in the meantime
/// keeps its folder (and so every folder above it).
pub(crate) fn remove_created_dirs(dirs: &[PathBuf]) {
    for d in dirs {
        if std::fs::remove_dir(d).is_err() {
            break;
        }
    }
}

/// A download's refusal when the file changed while the bytes were on their way.
pub const CHANGED_MEANWHILE: &str = "the file changed on this computer during the download";

pub(crate) fn still_replaceable(abs: &Path, only_over: Option<&str>) -> bool {
    let Some(want) = only_over else { return true };
    if std::fs::symlink_metadata(abs).is_err() {
        return true;
    }
    !want.is_empty()
        && crate::notefile::sha256_file(abs).is_ok_and(|have| have.eq_ignore_ascii_case(want))
}

/// The fetch half of `download_file`: temp file, hash, rename.
async fn fetch_into(
    abs: &Path,
    parent: &Path,
    url: &str,
    headers: &HashMap<String, String>,
    expected_sha256: Option<&str>,
    only_over: Option<&str>,
) -> AppResult<DownloadOutcome> {
    let file_name = abs
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| AppError::new("invalid file name"))?;
    // Unique per call, never one shared `.{name}.tmp`: two writers of the same
    // path would otherwise interleave into it (see `notefile::temp_sibling`).
    let tmp = crate::notefile::temp_sibling(parent, file_name);

    let mut res = unless_stuck(client()?.get(url).headers(header_map(headers)?).send())
        .await?
        .map_err(|e| AppError::new(format!("download failed: {}", e.without_url())))?;
    let status = res.status().as_u16();
    if !(200..300).contains(&status) {
        let mut body = res.text().await.unwrap_or_default();
        truncate_at_char_boundary(&mut body, ERROR_BODY_MAX);
        // A 3xx lands here too: see `HTTP`'s redirect policy for why we refuse
        // to follow one rather than leak the bearer to a presigned host.
        return Err(AppError::new(format!("download failed: HTTP {status} {body}")));
    }

    let mut file = tokio::fs::File::create(&tmp).await?;
    let mut hasher = FileSha::new();
    let mut written: u64 = 0;
    let outcome: AppResult<()> = async {
        while let Some(chunk) = unless_stuck(res.chunk())
            .await?
            .map_err(|e| AppError::new(format!("download failed: {}", e.without_url())))?
        {
            hasher.update(&chunk);
            written += chunk.len() as u64;
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        Ok(())
    }
    .await;
    drop(file);
    if let Err(e) = outcome {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }

    let sha256 = hasher.hex();
    if let Some(expected) = expected_sha256 {
        if !expected.is_empty() && !expected.eq_ignore_ascii_case(&sha256) {
            let _ = std::fs::remove_file(&tmp);
            return Err(AppError::new(format!(
                "downloaded bytes hash to {sha256}, expected {expected}"
            )));
        }
    }
    if !still_replaceable(abs, only_over) {
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::new(CHANGED_MEANWHILE));
    }
    mark_from_elsewhere(&tmp, file_name);
    // Refused (on Windows, the file held open by another program): the
    // download is not kept beside it as a hidden copy.
    if let Err(e) = std::fs::rename(&tmp, abs) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(DownloadOutcome { status, bytes: written, sha256 })
}

/// Files that can run something when opened (scripts, archives, old Office
/// files) carry the system's own "came from the internet" mark, as a browser's
/// download does, so the system asks before it runs one. Best effort: a disk
/// that keeps no such marks still gets the file.
pub(crate) fn mark_from_elsewhere(tmp: &Path, name: &str) {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let ext = ext.as_str();
    let can_run = crate::vault::CODE_EXTS.contains(&ext)
        || crate::vault::EXTRA_EXTS.contains(&ext)
        || matches!(ext, "py" | "sh" | "xlsm" | "zip" | "tar" | "gz" | "tgz" | "7z");
    if !can_run {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let value = format!("0083;{secs:x};Baalda;");
        if let Ok(path) = std::ffi::CString::new(tmp.as_os_str().as_bytes()) {
            // SAFETY: both strings end in NUL and outlive the call; the length is the value's own.
            unsafe {
                libc::setxattr(
                    path.as_ptr(),
                    c"com.apple.quarantine".as_ptr(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                    0,
                );
            }
        }
    }
    #[cfg(windows)]
    {
        let mut mark = tmp.as_os_str().to_os_string();
        mark.push(":Zone.Identifier");
        let _ = std::fs::write(mark, "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = tmp;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn a_script_from_a_teammate_is_marked_and_a_picture_is_not() {
        use std::os::unix::ffi::OsStrExt;
        let tmp = tempfile::tempdir().unwrap();
        for (name, marked) in [("a.sh", true), ("b.ZIP", true), ("c.png", false), ("d.pdf", false)] {
            let path = tmp.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            mark_from_elsewhere(&path, name);
            let c = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            let len = unsafe {
                libc::getxattr(c.as_ptr(), c"com.apple.quarantine".as_ptr(), std::ptr::null_mut(), 0, 0, 0)
            };
            assert_eq!(len > 0, marked, "{name}");
        }
    }

    #[test]
    fn a_failed_download_takes_back_the_empty_folders_it_made() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        std::fs::create_dir_all(vault.join("Kept")).unwrap();
        std::fs::write(vault.join("Kept/other.png"), b"x").unwrap();
        // Nothing listens on port 1: the request fails before any byte.
        let url = "http://127.0.0.1:1/blob";
        let out = block_on(download_file(vault, "Gone/Deeper/pic.png", url, &HashMap::new(), None, true, None, None));
        assert!(out.is_err());
        assert!(!vault.join("Gone").exists(), "the folders it made are taken back");
        // A folder that was already there stays, with what is in it.
        let out = block_on(download_file(vault, "Kept/New/pic.png", url, &HashMap::new(), None, true, None, None));
        assert!(out.is_err());
        assert!(!vault.join("Kept/New").exists());
        assert!(vault.join("Kept/other.png").exists());
    }

    #[test]
    fn a_download_lands_only_on_what_it_was_asked_to_replace() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/blob", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            while let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 3\r\nconnection: close\r\n\r\nnew");
            }
        });
        let get = |over: Option<&str>| block_on(download_file(vault, "pic.png", &url, &HashMap::new(), None, true, None, over));
        std::fs::write(vault.join("pic.png"), b"mine").unwrap();
        let old = sha256_bytes(b"old");
        for over in [Some(""), Some(old.as_str())] {
            assert!(get(over).unwrap_err().to_string().contains(CHANGED_MEANWHILE));
            assert_eq!(std::fs::read(vault.join("pic.png")).unwrap(), b"mine");
        }
        get(Some(&sha256_bytes(b"mine"))).unwrap();
        assert_eq!(std::fs::read(vault.join("pic.png")).unwrap(), b"new");
        std::fs::remove_file(vault.join("pic.png")).unwrap();
        get(Some("")).unwrap();
        assert_eq!(std::fs::read_dir(vault).unwrap().count(), 1);
    }

    /// A linked folder in the vault (`Projects -> ~/code`): a teammate's file
    /// under that name never lands in, nor replaces, what the link points at.
    #[cfg(unix)]
    #[test]
    fn nothing_is_written_through_a_linked_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        std::fs::create_dir_all(outside.path().join("app")).unwrap();
        std::fs::write(outside.path().join("app/setup.png"), b"mine").unwrap();
        std::os::unix::fs::symlink(outside.path(), vault.join("Projects")).unwrap();

        let err = write_tree_binary(vault, "Projects/app/setup.png", b"theirs").unwrap_err();
        assert!(err.0.contains("linked folder"), "{err}");
        let err = write_tree_binary(vault, "Projects/new/x.png", b"theirs").unwrap_err();
        assert!(err.0.contains("linked folder"), "{err}");
        // The download is refused before any request.
        let url = "http://127.0.0.1:1/blob";
        let err = block_on(download_file(vault, "Projects/app/setup.png", url, &HashMap::new(), None, true, None, None)).unwrap_err();
        assert!(err.0.contains("linked folder"), "{err}");
        assert_eq!(std::fs::read(outside.path().join("app/setup.png")).unwrap(), b"mine");
        assert!(!outside.path().join("new").exists());
    }

    #[test]
    fn taking_back_stops_at_a_folder_someone_else_filled() {
        let tmp = tempfile::tempdir().unwrap();
        let made = create_dirs_tracked(&tmp.path().join("A/B/C")).unwrap();
        assert_eq!(made.len(), 3);
        std::fs::write(tmp.path().join("A/B/note.md"), b"hi").unwrap();
        remove_created_dirs(&made);
        assert!(!tmp.path().join("A/B/C").exists());
        assert!(tmp.path().join("A/B/note.md").exists());
    }

    /// A connection that stops taking bytes, and one that never answers, are
    /// given up on; one that is only slow is not.
    #[test]
    fn an_upload_is_given_up_on_only_when_nothing_moves() {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicBool, AtomicU64};
        #[derive(Clone, Copy, PartialEq)]
        enum Peer { Deaf, NoAnswer, Slow }
        let run = |peer: Peer| {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/p", listener.local_addr().unwrap());
            let len: u64 = 24 << 20; // more than the system holds for us
            std::thread::spawn(move || {
                let (mut sock, _) = listener.accept().unwrap();
                let mut buf = vec![0u8; 1 << 20];
                let mut got = 0u64;
                while peer != Peer::Deaf && got < len {
                    let Ok(n) = sock.read(&mut buf) else { return };
                    got += n as u64;
                    if peer == Peer::Slow {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                }
                if peer != Peer::Slow {
                    std::thread::sleep(Duration::from_secs(20));
                }
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
                std::thread::sleep(Duration::from_millis(200));
            });
            block_on(async move {
                let verified = Arc::new(AtomicBool::new(false));
                let reader = VerifyingReader::new(tokio::io::repeat(7).take(len), len, None, Arc::default(), verified.clone());
                let moved: Arc<AtomicU64> = reader.moved.clone();
                let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(reader));
                let req = client().unwrap().put(url).header("content-length", len).body(body);
                let t = std::time::Instant::now();
                let out = send_unless_stuck(req, moved, verified, Duration::from_millis(400), Duration::from_millis(800)).await;
                (out.map(|r| r.status().as_u16()).map_err(|e| e.to_string()), t.elapsed())
            })
        };
        for peer in [Peer::Deaf, Peer::NoAnswer] {
            let (out, took) = run(peer);
            assert!(out.unwrap_err().contains("stopped moving"));
            assert!(took < Duration::from_secs(8), "{took:?}");
        }
        assert_eq!(run(Peer::Slow).0, Ok(200));
    }

    /// Run one future to completion. A hand-rolled `#[tokio::test]`, so the
    /// test build does not pull a proc-macro crate for two async cases.
    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }

    #[test]
    fn a_file_gone_between_walk_and_hash_is_left_out_of_the_listing() {
        // A folder moved (or a download renamed into place) while the walk ran:
        // the file the walk saw is not there to hash. It used to fail the whole
        // listing, and with it every folder-move pairing in the vault.
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("Docs")).unwrap();
        std::fs::write(tmp.path().join("Docs/kept.pdf"), b"%PDF-1").unwrap();
        let found = vec![
            ("Docs/gone.pdf".to_string(), tmp.path().join("Docs/gone.pdf"), 6, 1),
            ("Docs/kept.pdf".to_string(), tmp.path().join("Docs/kept.pdf"), 6, 1),
        ];
        let listing = hash_listing(found, &HashMap::new(), None).unwrap();
        let paths: Vec<_> = listing.items.iter().map(|i| i.rel_path.as_str()).collect();
        assert_eq!(paths, vec!["Docs/kept.pdf"]);
        // A whole subfolder gone mid-walk is skipped the same way.
        let mut out = Vec::new();
        walk(tmp.path(), &tmp.path().join("Moved away"), &|_| true, &mut out).unwrap();
        assert!(out.is_empty());
        // The vault root itself missing is still an error.
        assert!(walk(&tmp.path().join("nope"), &tmp.path().join("nope"), &|_| true, &mut out).is_err());
    }

    #[test]
    fn write_read_roundtrip_is_byte_identical() {
        let tmp = tempfile::tempdir().unwrap();
        let bytes = vec![0x89u8, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x42];
        write_binary_file(tmp.path(), "attachments/logo.png", &bytes).unwrap();
        let got = read_binary_file(tmp.path(), "attachments/logo.png").unwrap();
        assert_eq!(got, bytes);
        // No leftover temp file.
        let leftovers: Vec<_> = std::fs::read_dir(tmp.path().join("attachments"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    /// A replace the OS refuses (on Windows, another program holding the file
    /// open) leaves no hidden temp copy beside it, for a write or a download.
    /// A folder in the file's place refuses the final rename on every platform.
    #[test]
    fn a_refused_replace_leaves_no_temp_file() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        std::fs::create_dir_all(vault.join("Docs/report.pdf/inside")).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 3\r\n\r\nnew");
            }
        });
        let written = write_tree_binary(vault, "Docs/report.pdf", b"new");
        let fetched = block_on(download_file(
            vault,
            "Docs/report.pdf",
            &format!("http://{addr}/blob"),
            &HashMap::new(),
            None,
            true,
            None,
            None,
        ));
        assert!(written.is_err());
        // Refused at the rename, after the bytes arrived (not a failed request).
        let why = fetched.unwrap_err().to_string();
        assert!(why.contains("os error"), "{why}");
        let names: Vec<String> = std::fs::read_dir(vault.join("Docs"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["report.pdf".to_string()]);
    }

    #[test]
    fn write_creates_nested_parent_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/sub/deep/file.bin", &[1, 2, 3]).unwrap();
        assert!(tmp.path().join("attachments/sub/deep/file.bin").is_file());
    }

    #[test]
    fn rejects_path_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(write_binary_file(tmp.path(), "../escape.bin", &[1]).is_err());
        assert!(read_binary_file(tmp.path(), "../../etc/passwd").is_err());
        assert!(write_binary_file(tmp.path(), "attachments/../../x.bin", &[1]).is_err());
    }

    #[test]
    fn write_confined_to_attachments_subtree() {
        let tmp = tempfile::tempdir().unwrap();
        // A server-supplied rel_path targeting a note or the hidden .context
        // store must be refused even though it does not escape the vault.
        assert!(write_binary_file(tmp.path(), ".context/index.sqlite", &[1]).is_err());
        assert!(write_binary_file(tmp.path(), "Team Plans.md", &[1]).is_err());
        assert!(write_binary_file(tmp.path(), "attachments/.context/x", &[1]).is_err());
        assert!(write_binary_file(tmp.path(), "attachments/.hidden", &[1]).is_err());
        assert!(write_binary_file(tmp.path(), "attachments", &[1]).is_err());
        // Legitimate attachment paths still work.
        assert!(write_binary_file(tmp.path(), "attachments/ok.png", &[1]).is_ok());
        assert!(write_binary_file(tmp.path(), "attachments/sub/ok.pdf", &[1]).is_ok());
    }

    #[test]
    fn rejects_absolute_paths() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(read_binary_file(tmp.path(), "/etc/passwd").is_err());
    }

    #[test]
    fn only_a_real_pdf_may_be_framed() {
        let tmp = tempfile::tempdir().unwrap();
        let put = |name: &str, bytes: &[u8]| std::fs::write(tmp.path().join(name), bytes).unwrap();
        put("a.pdf", b"%PDF-1.7\n...");
        put("b.PDF", b"\xef\xbb\xbf\r\n%PDF-1.4");
        put("c.pdf", b"<script>1</script>");
        put("d.pdf", b"<script>1</script>%PDF-1.7");
        put("e.html", b"%PDF-1.7");
        put("f.pdf", b"");
        let mut late = vec![b' '; 1024];
        late.extend_from_slice(b"%PDF-1.7");
        put("g.pdf", &late);
        assert!(is_real_pdf(tmp.path(), "a.pdf").unwrap());
        assert!(is_real_pdf(tmp.path(), "b.PDF").unwrap());
        for no in ["c.pdf", "d.pdf", "e.html", "f.pdf", "g.pdf"] {
            assert!(!is_real_pdf(tmp.path(), no).unwrap(), "{no}");
        }
        assert!(is_real_pdf(tmp.path(), "missing.pdf").is_err());
        assert!(is_real_pdf(tmp.path(), "../a.pdf").is_err());
    }

    #[test]
    fn file_stat_reports_size_and_refuses_escapes() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/clip.mp4", &[7u8; 2048]).unwrap();
        let stat = file_stat(tmp.path(), "attachments/clip.mp4").unwrap();
        assert_eq!(stat.size, 2048);
        assert!(stat.modified.unwrap_or(0) > 0);

        // Same path rules as every other disk read: no traversal, no absolute
        // path, and a directory is not a file.
        assert!(file_stat(tmp.path(), "../../etc/passwd").is_err());
        assert!(file_stat(tmp.path(), "/etc/passwd").is_err());
        assert!(file_stat(tmp.path(), "attachments").is_err());
        assert!(file_stat(tmp.path(), "attachments/missing.png").is_err());
    }

    /// Walk once, then walk again with the cache the first walk produced —
    /// with a DELIBERATELY WRONG sha in it. Getting the wrong sha back proves
    /// the second walk trusted the cache instead of re-reading the file.
    #[test]
    fn cached_hash_is_reused_when_size_and_mtime_match() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/a.png", &[1, 2, 3]).unwrap();

        let first = list_attachments_cached(tmp.path(), &HashMap::new()).unwrap();
        assert_eq!(first.hashed, 1);
        assert!(first.changed);

        let mut poisoned = first.cache.clone();
        poisoned.get_mut("attachments/a.png").unwrap().sha256 = "cafebabe".into();
        let second = list_attachments_cached(tmp.path(), &poisoned).unwrap();
        assert_eq!(second.hashed, 0, "unchanged file must not be re-hashed");
        assert_eq!(second.items[0].sha256.as_deref(), Some("cafebabe"));

        // A clean second pass agrees with the first and has nothing to write.
        let third = list_attachments_cached(tmp.path(), &first.cache).unwrap();
        assert_eq!(third.hashed, 0);
        assert!(!third.changed);
        assert_eq!(third.items[0].sha256, first.items[0].sha256);
    }

    #[test]
    fn a_changed_file_is_re_hashed() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/a.png", &[1, 2, 3]).unwrap();
        let first = list_attachments_cached(tmp.path(), &HashMap::new()).unwrap();

        // Same path, different bytes AND a different mtime — the pair is the
        // validity key, and a rewrite moves both.
        std::thread::sleep(std::time::Duration::from_millis(10));
        write_binary_file(tmp.path(), "attachments/a.png", &[9, 9, 9, 9]).unwrap();
        let second = list_attachments_cached(tmp.path(), &first.cache).unwrap();
        assert_eq!(second.hashed, 1);
        assert!(second.changed);
        assert_eq!(second.items[0].sha256, Some(sha256_bytes(&[9, 9, 9, 9])));
    }

    #[test]
    fn cache_prunes_paths_that_vanished() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/a.png", &[1]).unwrap();
        write_binary_file(tmp.path(), "attachments/b.pdf", &[2]).unwrap();
        let first = list_attachments_cached(tmp.path(), &HashMap::new()).unwrap();
        assert_eq!(first.cache.len(), 2);

        std::fs::remove_file(tmp.path().join("attachments/b.pdf")).unwrap();
        let second = list_attachments_cached(tmp.path(), &first.cache).unwrap();
        assert!(second.changed);
        assert_eq!(second.items.len(), 1);
        // The map handed back IS the new cache, so writing it back is the prune.
        assert!(!second.cache.contains_key("attachments/b.pdf"));
        assert!(second.cache.contains_key("attachments/a.png"));
    }

    /// The hash cache round-trips through the index the way the command uses
    /// it: read → walk → write back, with the write doubling as the prune.
    #[test]
    fn index_round_trips_and_prunes_the_hash_cache() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/a.png", &[1]).unwrap();
        write_binary_file(tmp.path(), "attachments/b.pdf", &[2]).unwrap();
        let index = crate::index::Index::open_in_memory().unwrap();
        assert!(index.attachment_hash_cache().unwrap().is_empty());

        let first = list_attachments_cached(tmp.path(), &HashMap::new()).unwrap();
        index.save_attachment_hash_cache(&HashMap::new(), &first.cache).unwrap();
        let stored = index.attachment_hash_cache().unwrap();
        assert_eq!(stored, first.cache);

        std::fs::remove_file(tmp.path().join("attachments/b.pdf")).unwrap();
        let second = list_attachments_cached(tmp.path(), &stored).unwrap();
        assert_eq!(second.hashed, 0, "the surviving file was already cached");
        index.save_attachment_hash_cache(&stored, &second.cache).unwrap();
        let after = index.attachment_hash_cache().unwrap();
        assert_eq!(after.len(), 1);
        assert!(!after.contains_key("attachments/b.pdf"));
    }

    /// The download side is the one that takes a SERVER-supplied path, so it
    /// refuses anything outside `attachments/` before it opens a socket.
    #[test]
    fn download_refuses_paths_outside_attachments() {
        let tmp = tempfile::tempdir().unwrap();
        let headers = HashMap::new();
        for rel in [
            ".context/index.sqlite",
            "Team Plans.md",
            "attachments/../escape.bin",
            "attachments/.hidden",
            "attachments",
        ] {
            let err = block_on(download_file(
                tmp.path(),
                rel,
                "http://127.0.0.1:9/never-reached",
                &headers,
                None,
                false,
                None,
                None,
            ));
            assert!(err.is_err(), "{rel} must be refused");
        }
        // Nothing was created on the way to those refusals.
        assert!(!tmp.path().join("attachments").exists());
    }

    /// The tree-scoped download takes a server path too, and its accepted set
    /// is exactly `write_tree_binary`'s — notes and the hidden store included in
    /// what it refuses.
    #[test]
    fn tree_download_refuses_everything_write_tree_binary_refuses() {
        let tmp = tempfile::tempdir().unwrap();
        let headers = HashMap::new();
        for rel in [
            ".context/index.sqlite",
            "Team/Plans.md",
            "Team/../../escape.png",
            "Team/.hidden/x.png",
            "node_modules/pkg/logo.png",
            "Team/Makefile",
        ] {
            let err = block_on(download_file(
                tmp.path(),
                rel,
                "http://127.0.0.1:9/never-reached",
                &headers,
                None,
                true,
                None,
                None,
            ));
            assert!(err.is_err(), "{rel} must be refused");
        }
    }

    /// `write_tree_binary` is the materialize guard: a surfaced non-note
    /// extension anywhere the walk would have found it, and nothing else.
    #[test]
    fn write_tree_binary_accepts_only_tree_binaries() {
        let tmp = tempfile::tempdir().unwrap();
        for rel in ["Team/report.docx", "Media/clip.mp4", "attachments/x.png", "top.csv"] {
            write_tree_binary(tmp.path(), rel, &[1, 2, 3]).unwrap_or_else(|e| panic!("{rel}: {e:?}"));
            assert!(tmp.path().join(rel).is_file());
        }
        for rel in [
            "Notes/Plan.md",          // a note: the CRDT pipeline owns it
            "Notes/page.html",        // ditto (NOTE_EXTS is wider than markdown)
            ".context/config.json",   // the hidden store, never writable
            "../escape.png",          // traversal
            "/etc/evil.png",          // absolute
            "Team/.hidden/x.png",     // dotfile segment
            "node_modules/a/logo.png",// a denied dir
            "Notes/script.js",        // not a surfaced extension
            "Notes/x.txt",            // a note extension, despite looking inert
        ] {
            assert!(
                write_tree_binary(tmp.path(), rel, &[1]).is_err(),
                "{rel} must be refused"
            );
        }
    }

    /// The whole-vault walk: every tree binary plus the `attachments/` store,
    /// and nothing the tree walk itself ignores.
    #[test]
    fn binary_walk_covers_the_tree_and_skips_notes_and_ignored_dirs() {
        let tmp = tempfile::tempdir().unwrap();
        let write = |rel: &str| {
            let abs = tmp.path().join(rel);
            std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
            std::fs::write(&abs, rel.as_bytes()).unwrap();
        };
        write("Team/report.docx");
        write("Team/Notes.md");
        write("Media/clip.mp4");
        write("attachments/abc123.png");
        write("attachments/no-extension");
        write(".context/index.sqlite");
        write(".hidden/secret.png");
        write("node_modules/pkg/logo.png");
        write("Team/script.js");
        write("Team/notes.txt");

        let items = list_binaries(tmp.path()).unwrap();
        let paths: Vec<_> = items.iter().map(|i| i.rel_path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "Media/clip.mp4",
                "Team/report.docx",
                // The store is listed whatever the file is called — its names
                // are ours, and an extension-less blob still has to sync.
                "attachments/abc123.png",
                "attachments/no-extension",
            ]
        );
        // Every entry carries a real hash (the diff is keyed by it).
        assert!(items.iter().all(|i| i.sha256.as_ref().is_some_and(|s| s.len() == 64)));
    }

    /// The binary walk is a superset of the attachment walk, which is what lets
    /// the two share one hash cache.
    #[test]
    fn binary_walk_is_a_superset_of_the_attachment_walk() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/a.png", &[1, 2, 3]).unwrap();
        write_tree_binary(tmp.path(), "Team/report.docx", &[4, 5]).unwrap();
        let attachments = list_attachments(tmp.path()).unwrap();
        let binaries = list_binaries(tmp.path()).unwrap();
        for a in &attachments {
            assert!(
                binaries.iter().any(|b| b.rel_path == a.rel_path && b.sha256 == a.sha256),
                "{} missing from the binary walk",
                a.rel_path
            );
        }
        assert_eq!(binaries.len(), attachments.len() + 1);
    }

    /// A part upload names a byte range; one outside the file is a bug in the
    /// caller's arithmetic, not something to send a truncated part for.
    #[test]
    fn upload_refuses_a_range_past_the_end_of_the_file() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/clip.mp4", &[7u8; 64]).unwrap();
        let headers = HashMap::new();
        let err = block_on(upload_file(
            tmp.path(),
            "attachments/clip.mp4",
            "http://127.0.0.1:9/never-reached",
            "PUT",
            &headers,
            Some(ByteRange { start: 0, end: 65, sha256: None }),
            None,
            None,
            None,
        ));
        assert!(err.is_err());
        // An escaping read path is refused by `resolve_in_vault` just the same.
        assert!(block_on(upload_file(
            tmp.path(),
            "../../etc/passwd",
            "http://127.0.0.1:9/never-reached",
            "PUT",
            &headers,
            None,
            None,
            None,
            None,
        ))
        .is_err());
    }

    /// Read everything a `VerifyingReader` yields, as the upload body would.
    fn drain_verified(
        bytes: &[u8],
        len: u64,
        sha: Option<&str>,
    ) -> (std::io::Result<Vec<u8>>, Option<String>) {
        let mismatch = Arc::new(Mutex::new(None));
        let mut r = VerifyingReader::new(
            tokio::io::AsyncReadExt::take(bytes, len),
            len,
            sha.map(str::to_owned),
            mismatch.clone(),
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
        );
        let mut out = Vec::new();
        let res = block_on(r.read_to_end(&mut out)).map(|_| out);
        let why = mismatch.lock().unwrap().clone();
        (res, why)
    }

    #[test]
    fn verifying_reader_passes_the_declared_bytes() {
        let bytes = vec![3u8; 200_000];
        let sha = sha256_bytes(&bytes);
        let (res, why) = drain_verified(&bytes, bytes.len() as u64, Some(&sha));
        assert_eq!(res.unwrap(), bytes);
        assert!(why.is_none());
    }

    /// The production bug: the intent declared the FINISHED file's sha and
    /// size, but the bytes on disk at PUT time were a different image.
    #[test]
    fn verifying_reader_fails_when_the_bytes_are_not_the_declared_ones() {
        let declared = vec![1u8; 4096];
        let on_disk = vec![2u8; 4096];
        let (res, why) =
            drain_verified(&on_disk, 4096, Some(&sha256_bytes(&declared)));
        assert!(res.is_err());
        assert!(why.unwrap().contains("streamed sha256"));
    }

    /// A file truncated mid-upload ends early: the short body is refused.
    #[test]
    fn verifying_reader_fails_on_a_short_body() {
        let bytes = vec![9u8; 100];
        let (res, why) = drain_verified(&bytes, 150, None);
        assert!(res.is_err());
        assert!(why.unwrap().contains("sent 100 of 150"));
    }

    /// Before any network: a file whose size no longer matches the intent is
    /// refused with the distinct error, and a matching size with the wrong
    /// bytes fails the body and reports the same error (the URL never answers).
    #[test]
    fn upload_reports_a_file_changed_during_upload() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/img.png", &[5u8; 64]).unwrap();
        let headers = HashMap::new();
        let declared = sha256_bytes(&[6u8; 64]);
        let err = block_on(upload_file(
            tmp.path(),
            "attachments/img.png",
            "http://127.0.0.1:9/never-reached",
            "PUT",
            &headers,
            None,
            Some(&declared),
            Some(80),
            None,
        ))
        .unwrap_err();
        assert!(err.to_string().starts_with(CHANGED_DURING_UPLOAD), "{err}");
    }

    /// Against a real local socket: the server reads the request, and the
    /// upload of the wrong bytes comes back as the changed error, not a 200.
    #[test]
    fn upload_of_mismatched_bytes_never_reports_success() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/img.png", &[5u8; 64]).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            if let Ok((mut sock, _)) = listener.accept() {
                // Read the WHOLE request (until the client stops sending or
                // gives up) before answering, as a real store does. Replying
                // after the first read raced the client's body stream: under
                // a busy test run the 200 could land before the body reached
                // its end, where the sha check runs, and the test failed.
                let mut buf = [0u8; 4096];
                let _ = sock.set_read_timeout(Some(Duration::from_millis(500)));
                while matches!(sock.read(&mut buf), Ok(n) if n > 0) {}
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
            }
        });
        let headers = HashMap::new();
        let declared = sha256_bytes(&[6u8; 64]);
        let res = block_on(upload_file(
            tmp.path(),
            "attachments/img.png",
            &format!("http://{addr}/put"),
            "PUT",
            &headers,
            None,
            Some(&declared),
            Some(64),
            None,
        ));
        let err = res.expect_err("mismatched bytes must not report success");
        assert!(err.to_string().starts_with(CHANGED_DURING_UPLOAD), "{err}");
    }

    /// A server that answers 200 before the body reached its end (so the sha
    /// check never ran) must not make wrong bytes look uploaded. This is the
    /// race the old version of the test above lost under a busy test run.
    #[test]
    fn an_early_200_is_never_success() {
        let tmp = tempfile::tempdir().unwrap();
        let big = vec![5u8; 8 * 1024 * 1024];
        write_binary_file(tmp.path(), "attachments/big.bin", &big).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf); // headers only, then answer at once
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
                std::thread::sleep(Duration::from_millis(300));
            }
        });
        let headers = HashMap::new();
        let declared = sha256_bytes(&[6u8; 16]); // never the file's sha
        let res = block_on(upload_file(
            tmp.path(),
            "attachments/big.bin",
            &format!("http://{addr}/put"),
            "PUT",
            &headers,
            None,
            Some(&declared),
            Some(big.len() as u64),
            None,
        ));
        assert!(res.is_err(), "an early 200 reported success: {res:?}");
    }

    /// The client is built lazily on the FIRST transfer, and with
    /// `rustls-no-provider` that build panics unless a crypto provider was
    /// installed as the process default — which is exactly what shipped: every
    /// unit test stopped short of building a client, so a dropped PDF was the
    /// first thing to find out. Constructing it here is the regression test.
    #[test]
    fn http_client_builds_with_a_crypto_provider() {
        let c = client().expect("shared HTTP client must build");
        // A second call takes the same `Lazy`, and installing the provider
        // again must not turn into an error either.
        let _ = client().expect("shared HTTP client must stay available");
        // Building a request off it exercises the TLS config the panic came
        // from, without opening a socket.
        assert!(c
            .get("https://example.invalid/never-fetched")
            .build()
            .is_ok());
    }

    /// The error path quotes a failed response back to TS, and a body whose
    /// 2048th byte lands mid-character used to panic `String::truncate`.
    #[test]
    fn error_body_truncation_survives_multibyte_characters() {
        // 1000 × 3 bytes = 3000 bytes, and NO char boundary at 2048 (2048 is
        // not a multiple of 3), which is the case that panicked.
        let mut body = "字".repeat(1000);
        assert_eq!(body.len(), 3000);
        truncate_at_char_boundary(&mut body, ERROR_BODY_MAX);
        assert!(body.len() <= ERROR_BODY_MAX);
        assert_eq!(body.len(), 2046, "backs up to the nearest char boundary");
        assert!(body.chars().all(|c| c == '字'));

        // Shorter than the cap, exactly on it, and empty are all no-ops.
        let mut short = "ok".to_string();
        truncate_at_char_boundary(&mut short, ERROR_BODY_MAX);
        assert_eq!(short, "ok");
        let mut exact = "a".repeat(ERROR_BODY_MAX);
        truncate_at_char_boundary(&mut exact, ERROR_BODY_MAX);
        assert_eq!(exact.len(), ERROR_BODY_MAX);
        // A single char wider than the cap truncates to nothing rather than
        // splitting it.
        let mut wide = "😀".to_string();
        truncate_at_char_boundary(&mut wide, 2);
        assert_eq!(wide, "");
    }

    #[test]
    fn list_is_empty_without_attachments_dir() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(list_attachments(tmp.path()).unwrap().is_empty());
    }

    #[test]
    fn lists_files_recursively_and_skips_dotfiles() {
        let tmp = tempfile::tempdir().unwrap();
        write_binary_file(tmp.path(), "attachments/a.png", &[1, 2, 3]).unwrap();
        write_binary_file(tmp.path(), "attachments/sub/b.pdf", &[4, 5]).unwrap();
        // A dotfile should be skipped.
        std::fs::write(tmp.path().join("attachments/.DS_Store"), b"junk").unwrap();

        let list = list_attachments(tmp.path()).unwrap();
        let paths: Vec<_> = list.iter().map(|a| a.rel_path.clone()).collect();
        assert_eq!(paths, vec!["attachments/a.png", "attachments/sub/b.pdf"]);

        let a = list.iter().find(|m| m.rel_path == "attachments/a.png").unwrap();
        assert_eq!(a.size, 3);
        assert_eq!(a.sha256, Some(sha256_bytes(&[1, 2, 3])));
    }

    #[test]
    fn a_transfer_never_goes_back_to_this_computer_for_a_server_elsewhere() {
        let ask = |url: &str, server: Option<&str>| block_on(refuse_local_target(url, server)).is_ok();
        let away = Some("http://192.0.2.10:3010");
        for url in ["http://127.0.0.1:9/x", "http://[::1]:9/x", "http://169.254.1.1/x", "http://0.0.0.0:9/", "http://[::ffff:127.0.0.1]/"] {
            assert!(!ask(url, away), "{url}");
        }
        // The server itself, a store on a private network, a local server.
        assert!(ask("http://192.0.2.10:3010/api/blobs/1", away));
        assert!(ask("http://10.0.0.5:9000/bucket/x", away));
        assert!(ask("http://127.0.0.1:9000/x", Some("http://localhost:3010")));
        assert!(method_of("DELETE").is_err());
        assert!(method_of("put").is_ok());
    }
}
