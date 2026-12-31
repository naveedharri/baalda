//! The vault commands both apps run: the desktop app through Tauri
//! (`apps/desktop/src-tauri/src/commands.rs` wraps each one), the headless
//! client through Node (`crates/baalda-node`). One body per command, so the two
//! can never disagree about what a write, a rename or a bootstrap page does.

use crate::attachments::{self, AttachmentMeta, FileStat};
use crate::error::{AppError, AppResult};
use crate::events::Sink;
use crate::host::{require_vault, require_vault_at, Inner};
use crate::ops::ExcludedHash;
use crate::index::{BootstrapRow, FileRow, FileText, Index, NoteMeta, NoteTitle, YjsPruneReport, YjsState, YjsStateVector};
use crate::notefile::WriteOutcome;
use crate::notefile;
use crate::tree::{self, TreeNode};
use crate::vault;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

// ---- Bulk sync: bootstrap pages + batched materialize ---------------------
//
// Two batch commands that replace the per-note IPC storm of a cold join. Both
// are epoch-pinned, both are idempotent, and neither can write over content.

/// The vault-root store `attachments.rs` owns. Content-addressed bytes, hidden
/// from the sidebar, never a note and never in the CRDT pipeline.
const ATTACHMENTS_PREFIX: &str = "attachments/";
const MAX_SEGMENT_BYTES: usize = 255;
const MAX_PATH_BYTES: usize = 1024;

/// Per-phase timings of one `open_vault`, in whole ms.
///
/// Returned on `VaultInfo` rather than only logged: `log::info!` reaches the
/// `tauri dev` terminal (tauri_plugin_log is registered for debug builds only,
/// see lib.rs), and the numbers that decide anything are the ones a shipped
/// install can report. `None` on the infos that open nothing (`get_last_vault`).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpenTiming {
    /// `Index::open` + `migrate`.
    pub index_open_ms: u64,
    /// `watcher::start` — creating the recursive `notify` watch.
    pub watcher_ms: u64,
    /// Spawning the rebuild thread and waiting for it to hold the index lock
    /// (the `ready` handshake in `open_vault_inner`).
    pub publish_ms: u64,
    /// Reading + rewriting the app config's recents list.
    pub config_ms: u64,
    pub total_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub path: String,
    pub name: String,
    /// The vault epoch (see `state::Inner::vault_epoch`) in effect for this
    /// info. For an open (`open_vault`, `pick_vault`, `create_vault`,
    /// `open_vault_in_root`) it is the epoch that open established, so the
    /// caller can pin every follow-up write to *this* vault. Purely
    /// informational for `get_last_vault`, which doesn't open anything.
    pub epoch: u64,
    /// How long each phase of the open that produced this info took. Absent on
    /// the infos that open nothing, so the UI can tell a real open's numbers
    /// from a config read's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<OpenTiming>,
}

/// Log a `load_yjs_state` past this payload size. The largest doc on the vault
/// this was measured against holds 17.7 MB of CRDT and ~40 docs are over 1 MB;
/// below that the line is noise, above it it is the number that explains a slow
/// note open on someone else's install.
pub const LARGE_DOC_LOG_BYTES: usize = 1024 * 1024;

/// Marker prefix on the error a vault-epoch mismatch produces. Callers in the TS
/// sync layer match on it to tell "your vault moved out from under you" (drop the
/// work silently) apart from a real I/O failure.
pub const VAULT_MISMATCH: &str = "vault-mismatch";

pub fn vault_info(path: &Path, epoch: u64) -> VaultInfo {
    // A filesystem/drive root (`/`, `D:\`) has no `file_name`, but it is a
    // legal vault root (opened by path — the native picker can't select one).
    // Label it by the path itself, trimmed of trailing separators, rather than
    // the old anonymous "vault".
    let name = match path.file_name().and_then(|s| s.to_str()) {
        Some(n) => n.to_string(),
        None => root_label(&path.to_string_lossy()),
    };
    VaultInfo {
        path: path.to_string_lossy().to_string(),
        name,
        epoch,
        timing: None,
    }
}

/// Payload of the `index-ready` event: the background index rebuild that
/// `open_vault` starts has committed. `epoch` lets the UI drop a stale one.
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IndexReady {
    pub path: String,
    pub epoch: u64,
    pub ok: bool,
    pub ms: u64,
    /// Notes the rebuild left out because they could not be read as text.
    pub skipped: usize,
}

/// Which vault a folder on disk belongs to, per its own `.context/config.json`.
/// Every field is optional: a never-synced folder has neither, and a folder
/// written before the `organizationId` stamp existed has only the collection id.
/// `Deserialize` too, so `peek_vault_stamp` can read it straight out of the file
/// and let serde discard everything else (see that command for why that matters).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStamp {
    #[serde(default)]
    pub organization_id: Option<String>,
    #[serde(default)]
    pub server_vault_id: Option<String>,
    /// The server it syncs with; not there in a folder from before it was kept.
    #[serde(default)]
    pub server_url: Option<String>,
}

/// Read one file out of `.context/`. Absent is `None`, never an error — a vault
/// that has never synced (or never typed a property) has no such file, and that
/// is an ordinary state, not a failure.
pub fn read_context_file(vault: &Path, name: &str) -> AppResult<Option<String>> {
    match std::fs::read_to_string(vault.join(".context").join(name)) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Replace one file in `.context/`, atomically. A bare `fs::write` truncates
/// first, so a crash (or a full disk) mid-write leaves a half-written file —
/// which for `config.json` reads as "this vault knows nothing about its notes"
/// and re-registers everything. See `notefile::write_atomic_fsync`.
///
/// Never makes the vault folder itself: a save landing after the folder
/// vanished (a disk unplugged, the folder deleted or moved) would otherwise
/// bring it back with only `.context` in it, and a missing synced folder is
/// never made again.
pub fn write_context_file(vault: &Path, name: &str, content: &str) -> AppResult<()> {
    crate::vault::require_vault_root(vault)?;
    notefile::write_atomic_fsync(&vault.join(".context").join(name), content.as_bytes())
}

/// What [`set_sync_rules`] did.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRulesApplied {
    /// The patterns differ from the ones in force before, so the tree, the
    /// index and the sync map all moved.
    pub changed: bool,
}

/// The pure half of [`vault_root_state`].
pub fn vault_root_state_of(vault: &Path) -> &'static str {
    match std::fs::metadata(vault) {
        Ok(m) if m.is_dir() => "dir",
        Ok(_) => "not-dir",
        Err(_) => "missing",
    }
}

/// One mapped note whose indexed file hash differs from its disk base.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftEntry {
    pub doc_id: String,
    pub path: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskDrift {
    pub doc_id: String,
    pub path: String,
    pub sha256: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentEvidence {
    pub bases: Vec<(String, String)>,
    pub files: Vec<(String, String)>,
}

/// A bounded local cleanup batch. Every path still goes through the file-only
/// deletion guard; this command never recursively deletes directories.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundRemoval {
    pub path: String,
    pub doc_id: Option<String>,
    /// Remove only while the file still hashes to THIS doc's disk base (the
    /// bytes last agreed with the server). A save made moments before an
    /// access change can reach the disk before the index has re-read it, so a
    /// caller that judged the note clean from the index would otherwise delete
    /// an edit it never saw. A changed file stays, with `CHANGED_ON_DISK`,
    /// and is judged again on the next pass. No recorded base: no check.
    #[serde(default)]
    pub if_at_base_of: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundRemovalOutcome {
    pub path: String,
    pub error: Option<String>,
}

pub fn remove_inbound_files(
    vault: &Path,
    index: &Mutex<Index>,
    items: Vec<InboundRemoval>,
    allow_excluded: bool,
    check_epoch: impl Fn() -> AppResult<()>,
) -> AppResult<Vec<InboundRemovalOutcome>> {
    if items.len() > 64 {
        return Err(AppError::new("inbound removal batch exceeds 64 files"));
    }
    let mut outcomes = Vec::with_capacity(items.len());
    let mut removed = Vec::new();
    for item in items {
        // Re-check between files so a vault switch cancels the remaining work.
        check_epoch()?;
        let result = vault::resolve_in_vault(&vault, &item.path).and_then(|abs| {
            if let Some(base_doc) = item.if_at_base_of.as_deref() {
                let base = index.lock().unwrap().get_disk_base(base_doc)?;
                if let Some(base) = base {
                    if abs.is_file() && notefile::sha256_file(&abs)? != base {
                        return Err(AppError::new(CHANGED_ON_DISK));
                    }
                }
            }
            notefile::delete_file_with(&vault, &item.path, allow_excluded)?;
            removed.push((abs, item.doc_id));
            Ok(())
        });
        outcomes.push(InboundRemovalOutcome {
            path: item.path,
            error: result.err().map(|e| e.to_string()),
        });
    }
    // One index transaction and one backlink resolution pass per batch,
    // rather than rescanning the link index after every removed file.
    let guard = index.lock().unwrap();
    let paths: Vec<PathBuf> = removed.iter().map(|(path, _)| path.clone()).collect();
    let failures = guard.remove_notes(&vault, &paths)?;
    for (abs, doc_id) in removed {
        let result = if let Some((_, error)) = failures.iter().find(|(path, _)| *path == abs) {
            Err(error.to_string())
        } else if let Some(doc_id) = doc_id {
            guard.clear_yjs_doc(&doc_id).map_err(|error| error.to_string())
        } else {
            Ok(())
        };
        if let Err(error) = result {
            if let Some(outcome) = outcomes.iter_mut().find(|outcome| vault.join(&outcome.path) == abs) {
                outcome.error = Some(error);
            }
        }
    }
    Ok(outcomes)
}

/// Split the `[u32 meta_len][meta JSON][payload]` frame the binary-inbound
/// commands take (see `ipcCodec.ts` `frame`). The command args ride INSIDE the
/// frame because a raw `invoke` payload is the whole body (the desktop's
/// `raw_frame` explains why). Borrowed in, borrowed out: the normal path copies
/// nothing.
pub fn split_frame<'a, M: serde::de::DeserializeOwned>(
    bytes: &'a [u8],
) -> AppResult<(M, &'a [u8])> {
    if bytes.len() < 4 {
        return Err(AppError::new("binary ipc: truncated frame"));
    }
    let meta_len = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let head = 4usize
        .checked_add(meta_len)
        .filter(|h| *h <= bytes.len())
        .ok_or_else(|| AppError::new("binary ipc: meta length past end of frame"))?;
    let meta: M = serde_json::from_slice(&bytes[4..head])?;
    Ok((meta, &bytes[head..]))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendUpdateMeta {
    pub doc_id: String,
    pub expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSnapshotMeta {
    pub doc_id: String,
    pub expected_epoch: Option<u64>,
    /// Where the snapshot ends and the state vector begins in the payload.
    pub snapshot_len: usize,
    /// The COMPACTION WATERMARK: the last `yjs_updates.id` this snapshot folds
    /// in. Absent ⇒ delete nothing (see `Index::save_yjs_snapshot`).
    #[serde(default)]
    pub up_to: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveVectorsMeta {
    pub expected_epoch: Option<u64>,
    /// `(doc_id, state_vector byte length)`, in payload order.
    pub entries: Vec<(String, usize)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBinaryMeta {
    pub rel_path: String,
    pub expected_epoch: Option<u64>,
}

/// Frame a doc's CRDT state as raw bytes — see `ipcCodec.ts` `decodeYjsState`:
///
/// ```text
/// [u8  has_snapshot]  1 when a snapshot row exists
/// [u32 snapshot_len]  0 when has_snapshot == 0
/// [snapshot bytes]
/// [u32 update_count]
/// update_count × ([u32 len][bytes])
/// [u8  has_last_id]   1 when the log was non-empty        ─┐ trailer
/// [i64 last_update_id] 0 when has_last_id == 0            ─┘ (9 bytes)
/// ```
///
/// Little-endian throughout. An explicit flag byte rather than a length
/// sentinel, because a zero-length snapshot and a missing snapshot are
/// genuinely different states here: `save_yjs_state_vectors` creates rows with a
/// NULL snapshot, and `Index::load_yjs_state` goes out of its way to keep the
/// two apart.
///
/// **Why the watermark is a TRAILER and not a header.** It is the
/// `yjs_updates.id` of the last update in this frame, which a bridge needs so a
/// load-time compaction can truncate exactly the rows it just read (see
/// `YjsState::last_update_id`). Appending it leaves every existing byte at the
/// offset it was at, so `ipcCodec.ts decodeYjsState` — which stops after
/// `update_count` updates and never looks further — keeps working untouched,
/// and `ipc.ts loadYjsState` reads the 9 bytes at the end. A header would have
/// cost a `buf.slice()` copy of the whole frame (17.7 MB on the largest doc
/// measured) purely to re-align the payload, which is the cost this format
/// exists to avoid.
pub fn encode_yjs_state(state: &YjsState) -> Vec<u8> {
    let snapshot_len = state.snapshot.as_ref().map_or(0, |s| s.len());
    let mut out = Vec::with_capacity(
        1 + 4
            + snapshot_len
            + 4
            + state.updates.iter().map(|u| 4 + u.len()).sum::<usize>()
            + YJS_STATE_TRAILER_BYTES,
    );
    out.push(u8::from(state.snapshot.is_some()));
    out.extend_from_slice(&(snapshot_len as u32).to_le_bytes());
    if let Some(s) = &state.snapshot {
        out.extend_from_slice(s);
    }
    out.extend_from_slice(&(state.updates.len() as u32).to_le_bytes());
    for u in &state.updates {
        out.extend_from_slice(&(u.len() as u32).to_le_bytes());
        out.extend_from_slice(u);
    }
    out.push(u8::from(state.last_update_id.is_some()));
    out.extend_from_slice(&state.last_update_id.unwrap_or(0).to_le_bytes());
    out
}

/// Frame the state-vector manifest — see `ipcCodec.ts` `decodeStateVectors`:
///
/// ```text
/// [u32 count]
/// count × ([u32 id_len][id utf8][u32 sv_len][sv bytes])
/// ```
///
/// `u32` for the id length too, not `u16`: doc ids are UUIDs today, but the
/// framing must not carry that assumption, and four bytes per row is nothing
/// against the 6,283 rows one launch reads.
pub fn encode_state_vectors(rows: &[YjsStateVector]) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        4 + rows
            .iter()
            .map(|r| 8 + r.doc_id.len() + r.state_vector.len())
            .sum::<usize>(),
    );
    out.extend_from_slice(&(rows.len() as u32).to_le_bytes());
    for r in rows {
        let id = r.doc_id.as_bytes();
        out.extend_from_slice(&(id.len() as u32).to_le_bytes());
        out.extend_from_slice(id);
        out.extend_from_slice(&(r.state_vector.len() as u32).to_le_bytes());
        out.extend_from_slice(&r.state_vector);
    }
    out
}

/// One doc of a bootstrap page, decoded from the frame.
#[derive(Debug, Clone)]
pub struct BootstrapEntry {
    pub doc_id: String,
    pub rel_path: String,
    /// The markdown the server's Y.Doc serializes to.
    pub content: String,
    /// That doc's merged Yjs update (its snapshot), verbatim.
    pub snapshot: Vec<u8>,
    pub state_vector: Vec<u8>,
}

/// What the batch did with one doc. `written`/`unchanged` mean the CRDT rows are
/// stored and the TS side may `markPushed`; `conflict` and `rejected` mean the
/// doc still needs the slow path (a `DocSync`, or a cold apply through
/// `VaultDocStore`, which MERGES).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapOutcome {
    pub doc_id: String,
    /// `written` | `unchanged` | `conflict` | `rejected`.
    pub status: String,
    pub reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapEntryMeta {
    pub doc_id: String,
    pub rel_path: String,
    pub content_len: usize,
    pub snapshot_len: usize,
    pub state_vector_len: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapBatchMeta {
    pub expected_epoch: Option<u64>,
    pub entries: Vec<BootstrapEntryMeta>,
}

/// Apply one bootstrap page: N docs' markdown + CRDT, in one IPC and one
/// SQLite transaction.
///
/// ## The eligibility rule (this is `startup.ts decideSeed`, for the bulk case)
///
/// | local CRDT rows | local file | outcome |
/// |---|---|---|
/// | none | missing or 0 bytes | `written` — file + snapshot + state vector |
/// | none | non-empty, sha256 == content | `unchanged` — **still writes the CRDT rows** |
/// | none | non-empty, differs | `conflict` — writes NOTHING |
/// | any | any | `rejected` — the TS side cold-applies, which merges |
///
/// `unchanged` is what makes a crash mid-page idempotent: the files are written
/// before the transaction commits, so a killed process can leave files with no
/// CRDT rows, and a re-apply must still be allowed to write them — otherwise
/// those docs are stranded and the vault channel re-backfills them forever.
/// Re-applying a page that DID commit is a no-op: every entry then has CRDT rows
/// and comes back `rejected`, having written nothing.
///
/// ## What it is not
///
/// Not all-or-nothing across files, and it does not need to be: each file is
/// atomic on its own (`write_note`'s temp + rename), every outcome is
/// idempotent, and the caller's page cursor only advances after this returns.
///
/// ## Watcher interaction — deliberately no suppression set
///
/// The rows are written INSIDE this call's transaction, so when the
/// 150 ms-debounced watcher drains these paths, `index_one`'s hash gate
/// (`index.rs`, "The hash gate") finds `notes.sha256` already equal to the bytes
/// on disk, returns `IndexedNote::Unchanged`, and `watcher.rs mark_unchanged`
/// flags each `files-changed` entry `unchanged: true` — which the TS side
/// already drops. A Rust-side suppression set would be a second, weaker copy of
/// a guarantee the hash gate already gives.
pub fn apply_bootstrap_entries(
    vault: &Path,
    index: &Index,
    entries: &[BootstrapEntry],
) -> AppResult<Vec<BootstrapOutcome>> {
    let mut outcomes: Vec<BootstrapOutcome> = Vec::with_capacity(entries.len());
    let mut rows: Vec<BootstrapRow> = Vec::with_capacity(entries.len());
    // Where each queued row's outcome sits, so a transaction-level refusal can
    // correct it in place rather than guessing later.
    let mut row_slots: Vec<usize> = Vec::with_capacity(entries.len());

    for entry in entries {
        if let Some(reason) = refuse_bulk_note_path(&entry.rel_path) {
            outcomes.push(BootstrapOutcome::new(
                &entry.doc_id,
                "rejected",
                Some(reason),
            ));
            continue;
        }
        // Any local CRDT at all and the fast path is off: this device holds ops
        // the page does not contain, and a snapshot write would drop them.
        match index.has_local_crdt(&entry.doc_id) {
            Ok(true) => {
                outcomes.push(BootstrapOutcome::new(
                    &entry.doc_id,
                    "rejected",
                    Some("the doc already has local CRDT state".into()),
                ));
                continue;
            }
            Ok(false) => {}
            Err(e) => {
                outcomes.push(BootstrapOutcome::new(&entry.doc_id, "rejected", Some(e.0)));
                continue;
            }
        }
        match notefile::write_note_if_absent_or_empty(vault, &entry.rel_path, &entry.content) {
            Ok(WriteOutcome::Conflict) => {
                outcomes.push(BootstrapOutcome::new(
                    &entry.doc_id,
                    "conflict",
                    Some("the file on disk has different content".into()),
                ));
            }
            Ok(outcome) => {
                row_slots.push(outcomes.len());
                outcomes.push(BootstrapOutcome::new(
                    &entry.doc_id,
                    if outcome == WriteOutcome::Written {
                        "written"
                    } else {
                        "unchanged"
                    },
                    None,
                ));
                rows.push(BootstrapRow {
                    doc_id: entry.doc_id.clone(),
                    rel_path: entry.rel_path.clone(),
                    snapshot: entry.snapshot.clone(),
                    state_vector: entry.state_vector.clone(),
                    content_sha: notefile::sha256_hex(&entry.content),
                });
            }
            Err(e) => {
                outcomes.push(BootstrapOutcome::new(&entry.doc_id, "rejected", Some(e.0)));
            }
        }
    }

    // ONE transaction for the whole page: index + rebind + snapshot upserts.
    let failures = index.commit_bootstrap_rows(vault, &rows)?;
    for (doc_id, err) in failures {
        if let Some(slot) = row_slots
            .iter()
            .find(|i| outcomes[**i].doc_id == doc_id)
            .copied()
        {
            outcomes[slot].status = "rejected".to_string();
            outcomes[slot].reason = Some(err.0);
        }
    }
    Ok(outcomes)
}

/// One server-only note to materialize as a local placeholder.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterializeItem {
    pub rel_path: String,
    /// The server's doc id for this path. `None` leaves the index row on
    /// whatever id it already has.
    pub doc_id: Option<String>,
}

/// What the batch did with one path.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterializeOutcome {
    pub rel_path: String,
    /// The file did not exist and was created EMPTY. False means it was already
    /// there and was left byte-for-byte alone.
    pub created: bool,
    /// The index row at this path now carries the server's `doc_id`.
    pub rebound: bool,
    /// Why the placeholder could not be written, when it could not — e.g. the
    /// path is a symbolic link (#216), which the desktop surfaces in Health.
    pub error: Option<String>,
}

/// Materialize N server-only notes as create-only placeholders, then index and
/// re-key them in ONE transaction with ONE link pass.
///
/// This is the registry's join loop, batched: it used to be 2-3 IPC round trips
/// per note, each with its own transaction, and each `rebind_note_id` carried a
/// `LinkScope::All` pass — a whole-`links` scan per note, which was the single
/// largest cost of joining a vault.
///
/// Every write is `write_note_if_missing`: create-only, never an overwrite. That
/// guard is why the 428-note incident (a lazily-loaded tree mistaken for the
/// whole vault) cost nothing, and the batching must not weaken it.
pub fn materialize_notes(
    vault: &Path,
    index: &Index,
    items: &[MaterializeItem],
) -> AppResult<Vec<MaterializeOutcome>> {
    materialize_notes_with(vault, index, items, true)
}

/// [`materialize_notes`] for files that are already on disk: index and re-key
/// them, and NEVER create a missing one. A path that is not there (or not a
/// regular file) is left out, `created: false, rebound: false`.
///
/// For a folder move made outside the app: the move is paired from a listing,
/// the server is asked, and only then are the moved files indexed under their
/// kept ids. A note deleted in that window must stay deleted; the create-only
/// batch wrote it back empty, and the delete was lost.
pub fn index_existing_notes(
    vault: &Path,
    index: &Index,
    items: &[MaterializeItem],
) -> AppResult<Vec<MaterializeOutcome>> {
    materialize_notes_with(vault, index, items, false)
}

/// Persist a walk's hash cache, if it moved. A failure here costs a re-hash
/// next pass and nothing else, so it is logged rather than returned.
pub fn save_hash_cache(
    index: &std::sync::Mutex<crate::index::Index>,
    before: &HashMap<String, attachments::HashEntry>,
    listing: &attachments::AttachmentListing,
) {
    if !listing.changed {
        return;
    }
    let guard = index.lock().unwrap();
    if let Err(e) = guard.save_attachment_hash_cache(before, &listing.cache) {
        log::warn!("[attachments] hash cache write failed: {e}");
    }
}

/// Label for a path with no `file_name` (a filesystem/drive root): the path
/// itself minus trailing separators, so `D:\\` reads "D:" — except a bare `/`,
/// which has nothing left after the trim and stays as it is.
pub fn root_label(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        path.to_string()
    } else {
        trimmed.to_string()
    }
}

/// The error a removal answers when the file moved on since its disk base.
pub const CHANGED_ON_DISK: &str = "changed on disk since it last synced; kept";

/// The byte width of `encode_yjs_state`'s trailer. `ipc.ts loadYjsState` reads
/// the same nine bytes off the end of the buffer.
pub const YJS_STATE_TRAILER_BYTES: usize = 9;

/// The Rust twin of `src/lib/sync/inbound.ts`'s path allowlist. `Some(reason)`
/// when the path is refused.
///
/// Why an allowlist and not just `resolve_in_vault`: that one blocks `..` and
/// absolute paths but deliberately PERMITS `.context/`, because that is how the
/// vault's own config is read. A server row saying `rel_path =
/// ".context/config.json"` — and `rel_path` is whatever string MCP's
/// `create_note` was handed — would otherwise be "write the server's bytes over
/// this vault's doc-id map". Dot-prefixed segments are refused wholesale for the
/// same reason `vault.rs is_ignored_name` skips them: a file the walk and the
/// watcher ignore is a file this app can never see again.
pub fn refuse_bulk_note_path(rel: &str) -> Option<String> {
    if rel.is_empty() || rel.len() > MAX_PATH_BYTES {
        return Some("path is empty or too long".into());
    }
    if rel.starts_with('/') || rel.contains('\\') {
        return Some("absolute or backslash paths are not allowed".into());
    }
    if rel.chars().any(|c| c.is_control()) {
        return Some("path contains control characters".into());
    }
    if rel.to_ascii_lowercase().starts_with(ATTACHMENTS_PREFIX) {
        return Some("attachments/ is not a note path".into());
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Some("path has an empty or traversal segment".into());
        }
        if seg.len() > MAX_SEGMENT_BYTES {
            return Some("path segment is too long".into());
        }
        // Covers `.context`, `.git` and every hidden directory the walker skips.
        if vault::is_ignored_name(seg) {
            return Some(format!("'{seg}' is an ignored or denied directory"));
        }
    }
    let ext = rel.rsplit_once('.').map(|(stem, e)| {
        (
            !stem.is_empty() && !stem.ends_with('/'),
            e.to_ascii_lowercase(),
        )
    });
    match ext {
        // `vault::NOTE_EXTS` itself, not a copy: that list, `src/lib/formats.ts`,
        // `sync/registry.ts` and `sync/inbound.ts` are ONE contract, pinned by
        // `formatsLockstep.test.ts`, and a fourth literal here could drift.
        Some((true, e)) if vault::NOTE_EXTS.contains(&e.as_str()) => None,
        _ => Some("not a note extension".into()),
    }
}

impl BootstrapOutcome {
    pub fn new(doc_id: &str, status: &str, reason: Option<String>) -> Self {
        Self {
            doc_id: doc_id.to_string(),
            status: status.to_string(),
            reason,
        }
    }
}

pub fn materialize_notes_with(
    vault: &Path,
    index: &Index,
    items: &[MaterializeItem],
    create_missing: bool,
) -> AppResult<Vec<MaterializeOutcome>> {
    let mut outcomes: Vec<MaterializeOutcome> = Vec::with_capacity(items.len());
    // (rel_path, doc_id) for the rows that exist on disk, plus where each one's
    // outcome sits.
    let mut rows: Vec<(String, Option<String>)> = Vec::with_capacity(items.len());
    let mut row_slots: Vec<usize> = Vec::with_capacity(items.len());

    for item in items {
        if let Some(reason) = refuse_bulk_note_path(&item.rel_path) {
            log::warn!(
                "[materialize] refusing {:?}: {reason:?}",
                item.rel_path
            );
            outcomes.push(MaterializeOutcome {
                rel_path: item.rel_path.clone(),
                created: false,
                rebound: false,
                error: None,
            });
            continue;
        }
        if !create_missing
            && !matches!(crate::vault::vault_path_state(vault, &item.rel_path), crate::vault::PathState::Regular)
        {
            outcomes.push(MaterializeOutcome {
                rel_path: item.rel_path.clone(),
                created: false,
                rebound: false,
                error: None,
            });
            continue;
        }
        let created = match notefile::write_note_if_missing(vault, &item.rel_path, "") {
            Ok(made) => made,
            Err(e) => {
                // Per-path and non-fatal: one unwritable placeholder must not
                // cost the rest of the join.
                log::warn!("[materialize] {}: {}", item.rel_path, e.0);
                outcomes.push(MaterializeOutcome {
                    rel_path: item.rel_path.clone(),
                    created: false,
                    rebound: false,
                    error: Some(e.0),
                });
                continue;
            }
        };
        row_slots.push(outcomes.len());
        outcomes.push(MaterializeOutcome {
            rel_path: item.rel_path.clone(),
            created,
            rebound: false,
            error: None,
        });
        rows.push((item.rel_path.clone(), item.doc_id.clone()));
    }

    let rebound = index.commit_materialized(vault, &rows)?;
    for (slot, ok) in row_slots.into_iter().zip(rebound) {
        outcomes[slot].rebound = ok;
    }
    Ok(outcomes)
}

// ---- The commands ---------------------------------------------------------
//
// Each desktop command of the same name calls these; its doc comment says why
// it does what it does.

pub fn append_yjs_update(
    inner: &Mutex<Inner>,
    frame: &[u8],
) -> AppResult<i64> {
    let (meta, update) = split_frame::<AppendUpdateMeta>(frame)?;
    // The CRDT log lives in the vault's own `.context/index.sqlite`, so an
    // epoch-less append that crossed a switch would file vault A's doc history
    // under vault B.
    let (_, index) = require_vault_at(inner, meta.expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.append_yjs_update(&meta.doc_id, &update)
}

pub fn apply_bootstrap_batch(
    inner: &Mutex<Inner>,
    frame: &[u8],
) -> AppResult<Vec<BootstrapOutcome>> {
    let (meta, body) = split_frame::<BootstrapBatchMeta>(frame)?;
    // Epoch FIRST: these are one vault's doc ids and one vault's paths, and a
    // page applied across a vault switch would write vault A's notes into B.
    let (vault, index) = require_vault_at(inner, meta.expected_epoch)?;

    let mut entries: Vec<BootstrapEntry> = Vec::with_capacity(meta.entries.len());
    let mut off = 0usize;
    // The meta carries only lengths, so a short body is a malformed frame,
    // never a silently truncated note.
    let mut take = |len: usize| -> AppResult<&[u8]> {
        let end = off
            .checked_add(len)
            .filter(|e| *e <= body.len())
            .ok_or_else(|| AppError::new("binary ipc: bootstrap entry past end of frame"))?;
        let slice = &body[off..end];
        off = end;
        Ok(slice)
    };
    for e in &meta.entries {
        let content = std::str::from_utf8(take(e.content_len)?)
            .map_err(|_| AppError::new("binary ipc: note content is not valid utf-8"))?
            .to_string();
        let snapshot = take(e.snapshot_len)?.to_vec();
        let state_vector = take(e.state_vector_len)?.to_vec();
        entries.push(BootstrapEntry {
            doc_id: e.doc_id.clone(),
            rel_path: e.rel_path.clone(),
            content,
            snapshot,
            state_vector,
        });
    }

    let guard = index.lock().unwrap();
    apply_bootstrap_entries(&vault, &guard, &entries)
}

pub fn binary_exists(
    inner: &Mutex<Inner>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    attachments::binary_exists(&vault, &rel_path)
}

pub fn clear_yjs_doc(
    inner: &Mutex<Inner>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.clear_yjs_doc(&doc_id)
}

pub fn content_evidence(
    inner: &Mutex<Inner>,
    doc_ids: Vec<String>,
    expected_epoch: Option<u64>,
) -> AppResult<ContentEvidence> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    let (bases, files) = guard.content_evidence(&doc_ids)?;
    Ok(ContentEvidence { bases, files })
}

pub fn delete_file(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let abs = vault::resolve_in_vault(&vault, &path)?;
    notefile::delete_file(&vault, &path)?;
    index.lock().unwrap().remove_note(&vault, &abs)?;
    Ok(())
}

pub fn delete_files_batch(
    inner: &Mutex<Inner>,
    items: Vec<InboundRemoval>,
    expected_epoch: Option<u64>,
    allow_excluded: Option<bool>,
) -> AppResult<Vec<InboundRemovalOutcome>> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    remove_inbound_files(&vault, &index, items, allow_excluded.unwrap_or(false), || {
        require_vault_at(inner, expected_epoch).map(|_| ())
    })
}

pub fn delete_folder_if_empty(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
    allow_excluded: Option<bool>,
) -> AppResult<bool> {
    // Epoch-pinned like `trash_note`: driven by a debounced registry pull that
    // can outlive a vault switch.
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let abs = vault::resolve_in_vault(&vault, &path)?;
    let removed = notefile::delete_folder_if_empty_with(&vault, &path, allow_excluded.unwrap_or(false))?;
    if removed {
        index.lock().unwrap().remove_note(&vault, &abs)?;
    }
    Ok(removed)
}

pub fn delete_path(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
    defer_links: Option<bool>,
) -> AppResult<()> {
    // Epoch-pinned for the same reason as `rename_path`, and it matters more here:
    // a delete that lands in the wrong vault destroys a file at the same relative
    // path in a vault the user wasn't even looking at.
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let abs = vault::resolve_in_vault(&vault, &path)?;
    notefile::delete_path(&vault, &path)?;
    let guard = index.lock().unwrap();
    if defer_links.unwrap_or(false) {
        // One of many: the caller pays the link pass once, at its end.
        guard.remove_note_deferring_links(&vault, &abs)
    } else {
        guard.remove_note(&vault, &abs)
    }
}

pub async fn download_attachment(
    inner: &Mutex<Inner>,
    url: String,
    rel_path: String,
    headers: Option<HashMap<String, String>>,
    expected_sha256: Option<String>,
    tree: Option<bool>,
    expected_epoch: Option<u64>,
    server_url: Option<String>,
    only_over: Option<String>,
) -> AppResult<attachments::DownloadOutcome> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    attachments::download_file(
        &vault,
        &rel_path,
        &url,
        &headers.unwrap_or_default(),
        expected_sha256.as_deref(),
        // Absent means the hidden store, which is what every caller meant
        // before tree binaries existed.
        tree.unwrap_or(false),
        server_url.as_deref(),
        only_over.as_deref(),
    )
    .await
}

pub fn ensure_folder(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    notefile::ensure_folder(&vault, &path)
}

pub fn excluded_hashes(
    inner: &Mutex<Inner>,
    paths: Vec<String>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<ExcludedHash>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    Ok(crate::ops::excluded_hashes_impl(&vault, &paths))
}

/// `path` is the file on disk, inside the open vault (what an asset URL names).
pub fn is_real_pdf(inner: &Mutex<Inner>, path: String) -> AppResult<bool> {
    let (vault, _) = require_vault_at(inner, None)?;
    let rel = Path::new(&path)
        .strip_prefix(&vault)
        .map_err(|_| AppError::new("not a file of the open vault"))?;
    attachments::is_real_pdf(&vault, &rel.to_string_lossy())
}

pub fn file_stat(
    inner: &Mutex<Inner>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<FileStat> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    attachments::file_stat(&vault, &rel_path)
}

/// Can this Word or Excel file be opened in the app's own viewer without
/// filling the memory? See `extract::viewable`.
pub fn office_file_viewable(
    inner: &Mutex<Inner>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    let bytes = attachments::read_binary_file(&vault, &rel_path)?;
    Ok(crate::extract::viewable(&bytes))
}

pub fn flush_deferred_links(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (_vault, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.flush_deferred_links()
}

pub fn folder_exists(
    path: String,
) -> AppResult<bool> {
    Ok(Path::new(&path).is_dir())
}

pub fn get_disk_base(
    inner: &Mutex<Inner>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.get_disk_base(&doc_id)
}

pub fn get_file_text(
    inner: &Mutex<Inner>,
    path: String,
) -> AppResult<Option<FileText>> {
    let (_, index) = require_vault(inner)?;
    let guard = index.lock().unwrap();
    guard.file_text(&path)
}

pub fn get_note_meta(
    inner: &Mutex<Inner>,
    path: String,
) -> AppResult<Option<NoteMeta>> {
    let (_, index) = require_vault(inner)?;
    let guard = index.lock().unwrap();
    guard.get_note_meta(&path)
}

pub fn get_sync_rules(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<crate::sync_rules::RulesDoc>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    Ok(crate::sync_rules::read_cached(&vault))
}

pub fn get_vault_config(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    read_context_file(&vault, "config.json")
}

pub fn heal_note_id(
    inner: &Mutex<Inner>,
    path: String,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (_vault, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.heal_note_id(&path, &doc_id)
}

pub fn list_attachments(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<AttachmentMeta>> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let cached = {
        let guard = index.lock().unwrap();
        // A cache read that fails is not a reason to fail the listing: the
        // worst case is that we hash everything, which is what we did before.
        guard.attachment_hash_cache().unwrap_or_default()
    };
    // Only this store's rows: the walk says nothing about files elsewhere.
    let cached: HashMap<_, _> =
        cached.into_iter().filter(|(p, _)| p.starts_with("attachments/")).collect();
    let listing = attachments::list_attachments_cached(&vault, &cached)?;
    save_hash_cache(&index, &cached, &listing);
    Ok(listing.items)
}

/// `defer_from_bytes`: files at least this big are not read here. One nothing
/// has read yet comes back without a sha (see [`hash_large_file`]).
pub fn list_binaries(
    inner: &Mutex<Inner>,
    defer_from_bytes: Option<u64>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<AttachmentMeta>> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let cached = {
        let guard = index.lock().unwrap();
        guard.attachment_hash_cache().unwrap_or_default()
    };
    let known = |abs: &Path, size: u64, mtime_ns: i64| {
        let id = crate::large_files::file_key(abs)?;
        let guard = index.lock().unwrap();
        guard.large_file_sums(&id, size, mtime_ns).ok().flatten().map(|s| s.sha256)
    };
    let defer = defer_from_bytes.map(|from_bytes| attachments::DeferLarge { from_bytes, known: &known });
    let listing = attachments::list_binaries_cached(&vault, &cached, defer.as_ref())?;
    save_hash_cache(&index, &cached, &listing);
    Ok(listing.items)
}

/// Read one big file: its sha256 and one per upload part. Remembered, so a
/// second call, a rename or a move costs no read.
pub fn hash_large_file(
    inner: &Mutex<Inner>,
    rel_path: String,
    part_bytes: u64,
    expected_epoch: Option<u64>,
) -> AppResult<crate::large_files::LargeFileSums> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let abs = vault::resolve_in_vault(&vault, &rel_path)?;
    vault::refuse_through_link(&vault, &rel_path)?;
    let meta = std::fs::symlink_metadata(&abs)?;
    let mtime_ns = attachments::mtime_ns(&meta);
    let id = crate::large_files::file_key(&abs);
    let known = match &id {
        Some(id) => index.lock().unwrap().large_file_sums(id, meta.len(), mtime_ns)?,
        None => None,
    };
    let sums = match known.filter(|s| s.part_bytes == part_bytes) {
        Some(s) => s,
        // Read without the index: other work goes on meanwhile.
        None => {
            let sums = crate::large_files::read_sums(&abs, part_bytes)?;
            // The name may stand for another file by now.
            if let Some(id) = crate::large_files::file_key(&abs).filter(|now| Some(now) == id.as_ref()) {
                index.lock().unwrap().save_large_file_sums(&id, &sums)?;
            }
            sums
        }
    };
    let entry = attachments::HashEntry {
        size: sums.size,
        mtime_ns: sums.mtime_ns,
        sha256: sums.sha256.clone(),
    };
    index.lock().unwrap().remember_attachment_hash(&rel_path, &entry)?;
    Ok(sums)
}

/// See [`crate::large_files::fetch_piece`].
#[allow(clippy::too_many_arguments)]
pub async fn fetch_large_piece(
    inner: &Mutex<Inner>,
    url: String,
    headers: Option<HashMap<String, String>>,
    sha256: String,
    size: u64,
    piece_bytes: u64,
    server_url: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<crate::large_files::PieceOutcome> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    crate::large_files::fetch_piece(
        &vault,
        &url,
        &headers.unwrap_or_default(),
        &sha256,
        size,
        piece_bytes,
        server_url.as_deref(),
    )
    .await
}

/// See [`crate::large_files::finish_download`]. The new file's sha is known, so
/// the next listing does not read it again.
pub fn finish_large_download(
    inner: &Mutex<Inner>,
    rel_path: String,
    sha256: String,
    size: u64,
    tree: Option<bool>,
    only_over: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<attachments::DownloadOutcome> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let (out, mtime_ns) = crate::large_files::finish_download(
        &vault,
        &rel_path,
        &sha256,
        size,
        tree.unwrap_or(false),
        only_over.as_deref(),
    )?;
    let entry = attachments::HashEntry { size, mtime_ns, sha256: out.sha256.clone() };
    if let Err(e) = index.lock().unwrap().remember_attachment_hash(&rel_path, &entry) {
        log::warn!("[attachments] hash cache write failed: {e}");
    }
    Ok(out)
}

pub fn list_partial_downloads(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<crate::large_files::PartialDownload>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    crate::large_files::list_partials(&vault)
}

pub fn drop_partial_download(
    inner: &Mutex<Inner>,
    sha256: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    crate::large_files::drop_partial(&vault, &sha256)
}

/// Bytes free on the disk the vault is on; `null` when the system won't say.
pub fn vault_free_space(inner: &Mutex<Inner>, expected_epoch: Option<u64>) -> AppResult<Option<u64>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    Ok(crate::large_files::free_space(&vault))
}

pub fn list_transfer_states(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<(String, String)>> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.transfer_states()
}

pub fn set_transfer_state(
    inner: &Mutex<Inner>,
    key: String,
    value: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.set_transfer_state(&key, value.as_deref())
}

pub fn list_children(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<TreeNode>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    tree::list_children(&vault, &path)
}

pub fn list_disk_drift(
    inner: &Mutex<Inner>,
    entries: Vec<DriftEntry>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<DiskDrift>> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let pairs: Vec<(String, String)> = entries.into_iter().map(|e| (e.doc_id, e.path)).collect();
    let guard = index.lock().unwrap();
    Ok(guard
        .disk_drift(&pairs)?
        .into_iter()
        .map(|(doc_id, path, sha256)| DiskDrift { doc_id, path, sha256 })
        .collect())
}

pub fn list_file_rows(
    inner: &Mutex<Inner>,
) -> AppResult<Vec<FileRow>> {
    let (_, index) = require_vault(inner)?;
    let guard = index.lock().unwrap();
    guard.file_rows()
}

pub fn list_note_titles(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<NoteTitle>> {
    // Epoch-pinned like `list_tree`: the registry uses these ids as the doc_ids it
    // registers server-side, so the wrong vault's ids would fork every note.
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.list_note_titles()
}

pub fn list_tree(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<TreeNode> {
    // Epoch-pinned for the sync layer: the registry feeds this tree straight into
    // `syncStructure`, so returning the WRONG vault's tree is what created one
    // vault's folders/notes under another vault's server rows.
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    tree::list_tree(&vault)
}

pub fn list_yjs_state_vectors(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<u8>> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    // A read-only WAL connection never waits on the open-time rebuild that
    // holds the index mutex; fall back to the locked path if it cannot open.
    let rows = match Index::list_yjs_state_vectors_readonly(&vault) {
        Ok(rows) => rows,
        Err(_) => {
            let guard = index.lock().unwrap();
            guard.list_yjs_state_vectors()?
        }
    };
    Ok(encode_state_vectors(&rows))
}

pub fn load_yjs_state(
    inner: &Mutex<Inner>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<u8>> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let started = std::time::Instant::now();
    let loaded = {
        let guard = index.lock().unwrap();
        guard.load_yjs_state(&doc_id)?
    };
    let updates = loaded.updates.len();
    let bytes = encode_yjs_state(&loaded);
    if bytes.len() >= LARGE_DOC_LOG_BYTES {
        log::info!(
            "[yjs] load {doc_id}: {} B in {updates} updates, framed in {} ms",
            bytes.len(),
            started.elapsed().as_millis()
        );
    }
    Ok(bytes)
}

pub fn materialize_notes_batch(
    inner: &Mutex<Inner>,
    items: Vec<MaterializeItem>,
    expected_epoch: Option<u64>,
    index_only: Option<bool>,
) -> AppResult<Vec<MaterializeOutcome>> {
    // Epoch-pinned like `rebind_note_id`: the doc ids come from ONE vault's
    // registry map, and writing them into another vault's index forks its notes.
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    if index_only.unwrap_or(false) {
        return index_existing_notes(&vault, &guard, &items);
    }
    materialize_notes(&vault, &guard, &items)
}

pub fn note_exists(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    // Epoch-pinned like every other vault-relative call behind a debounce: this
    // one runs 2.5 s after the event that armed it, which is easily long enough
    // for a vault switch.
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    vault::resolve_in_vault(&vault, &path)?;
    // Not `is_file()`, which follows links (#216): a link at a note path is
    // invisible to the tree walk, so the delete drain must see it as gone too,
    // or a moved note keeps its stale identity alive behind the link.
    Ok(vault::vault_path_state(&vault, &path) == vault::PathState::Regular)
}

pub fn peek_vault_stamp(
    path: String,
) -> AppResult<Option<VaultStamp>> {
    let p = Path::new(&path);
    if !p.is_dir() {
        return Ok(None);
    }
    let Ok(file) = std::fs::File::open(p.join(".context").join("config.json")) else {
        return Ok(None);
    };
    let reader = std::io::BufReader::new(file);
    Ok(serde_json::from_reader::<_, VaultStamp>(reader).ok())
}

pub fn prune_yjs_docs(
    inner: &Mutex<Inner>,
    live: Vec<String>,
    expected_epoch: Option<u64>,
) -> AppResult<YjsPruneReport> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    let mut report = guard.prune_yjs_docs(&live)?;
    // Only rewrite the file when the prune actually freed something; VACUUM on a
    // clean 900 MB database is minutes of pointless I/O on every vault open.
    if report.docs_removed > 0 || report.updates_removed > 0 {
        report.bytes_reclaimed = guard.vacuum()?;
    }
    Ok(report)
}

pub fn read_binary_file(
    inner: &Mutex<Inner>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<u8>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    let bytes = attachments::read_binary_file(&vault, &rel_path)?;
    Ok(bytes)
}

pub fn read_note(
    inner: &Mutex<Inner>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    notefile::read_note(&vault, &path)
}

pub fn read_rules_file(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    crate::sync_rules::read_rules_file(&vault)
}

pub fn rebind_note_id(
    inner: &Mutex<Inner>,
    path: String,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    // Epoch-pinned because the doc_id comes from the registry map of ONE vault;
    // writing it into another vault's index would fork that vault's note.
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let rebound = index.lock().unwrap().rebind_note_id(&path, &doc_id);
    rebound
}

pub fn rename_path(
    inner: &Mutex<Inner>,
    from: String,
    to: String,
    expected_epoch: Option<u64>,
    allow_excluded_target: Option<bool>,
    defer_links: Option<bool>,
) -> AppResult<String> {
    // Epoch-pinned because the UI renames a multi-select in a loop: every lap
    // after the first runs past an await, and a rename applied to the wrong vault
    // moves a same-named file the user never touched.
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let old_abs = vault::resolve_in_vault(&vault, &from)?;
    let allow = allow_excluded_target.unwrap_or(false);
    let new_rel = notefile::rename_path_opts(&vault, &from, &to, allow)?;
    let new_abs = vault::resolve_in_vault(&vault, &new_rel)?;
    let guard = index.lock().unwrap();
    if allow && vault::is_excluded_any_kind(&vault, &new_rel) {
        // Followed into a folder that doesn't sync (#401): the index forgets the
        // rows (search, links, the sidebar) while the CRDT tables, keyed by
        // doc_id, stay for the day the rule goes and `rebind_note_id` returns it.
        let gone = [old_abs.clone()];
        let _ = guard.remove_notes(&vault, &gone);
        let _ = guard.remove_files(&vault, &gone);
    } else {
        // Keep doc_id stable across the move (file or folder subtree). A
        // follow of many renames defers the link pass to one
        // `flush_deferred_links` at its end (`Index::rename_note_opts`).
        guard.rename_note_opts(&vault, &old_abs, &new_abs, defer_links.unwrap_or(false))?;
    }
    Ok(new_rel)
}

pub fn save_yjs_snapshot(
    inner: &Mutex<Inner>,
    frame: &[u8],
) -> AppResult<()> {
    let (meta, body) = split_frame::<SaveSnapshotMeta>(frame)?;
    if meta.snapshot_len > body.len() {
        return Err(AppError::new(
            "binary ipc: snapshot length past end of frame",
        ));
    }
    let (snapshot, state_vector) = body.split_at(meta.snapshot_len);
    let (_, index) = require_vault_at(inner, meta.expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.save_yjs_snapshot(&meta.doc_id, snapshot, state_vector, meta.up_to)
}

pub fn save_yjs_state_vectors(
    inner: &Mutex<Inner>,
    frame: &[u8],
) -> AppResult<()> {
    let (meta, body) = split_frame::<SaveVectorsMeta>(frame)?;
    // The vectors are concatenated in `entries` order; the meta carries only
    // their lengths, so a short body is a malformed frame, never a silent
    // truncation of somebody's manifest.
    let mut entries: Vec<(String, Vec<u8>)> = Vec::with_capacity(meta.entries.len());
    let mut off = 0usize;
    for (doc_id, len) in meta.entries {
        let end = off
            .checked_add(len)
            .filter(|e| *e <= body.len())
            .ok_or_else(|| AppError::new("binary ipc: state vector past end of frame"))?;
        entries.push((doc_id, body[off..end].to_vec()));
        off = end;
    }
    let (_, index) = require_vault_at(inner, meta.expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.save_yjs_state_vectors(&entries)
}

pub fn set_disk_base(
    inner: &Mutex<Inner>,
    doc_id: String,
    sha256: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let guard = index.lock().unwrap();
    guard.set_disk_base(&doc_id, &sha256)
}

pub fn set_sync_rules(
    sink: &Sink,
    inner: &Mutex<Inner>,
    doc: crate::sync_rules::RulesDoc,
    expected_epoch: Option<u64>,
) -> AppResult<SyncRulesApplied> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let before = crate::sync_rules::read_cached(&vault);
    // A pattern change, or a file-type switch: either changes what the walk surfaces.
    let changed = before.as_ref().map(|d| d.patterns.as_str()).unwrap_or("") != doc.patterns
        || before.as_ref().map(|d| d.opt_in_groups()).unwrap_or(0) != doc.opt_in_groups();
    let same_doc = before.as_ref() == Some(&doc);
    if !same_doc {
        crate::sync_rules::save_and_install(&vault, doc)?;
    }
    if changed {
        let queue = inner.lock().unwrap().watcher.as_ref().map(|w| w.extract_queue());
        let started = std::time::Instant::now();
        let guard = index.lock().unwrap();
        let result = guard.rebuild_report(&vault);
        drop(guard);
        let (ok, skipped) = match result {
            Ok(report) => {
                if let Some(q) = queue {
                    q.enqueue(report.pending);
                }
                (true, report.skipped)
            }
            Err(e) => {
                log::error!("[sync-rules] index rebuild failed for {}: {e}", vault.display());
                (false, 0)
            }
        };
        let epoch = inner.lock().unwrap().vault_epoch;
        crate::events::emit(
            sink,
            "index-ready",
            IndexReady {
                path: vault.to_string_lossy().to_string(),
                epoch,
                ok,
                ms: started.elapsed().as_millis() as u64,
                skipped,
            },
        );
    }
    Ok(SyncRulesApplied { changed })
}

pub fn set_vault_config(
    inner: &Mutex<Inner>,
    content: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    // This file is the ONLY copy of the vault's doc-id map, and it is rewritten
    // on every registry pull — see `write_context_file` for why that is atomic.
    write_context_file(&vault, "config.json", &content)
}

pub fn swap_note_ids(
    inner: &Mutex<Inner>,
    entries: Vec<DriftEntry>,
    expected_epoch: Option<u64>,
) -> AppResult<usize> {
    let (_, index) = require_vault_at(inner, expected_epoch)?;
    let pairs: Vec<(String, String)> = entries.into_iter().map(|e| (e.path, e.doc_id)).collect();
    let guard = index.lock().unwrap();
    guard.swap_note_ids(&pairs)
}

pub async fn upload_attachment(
    inner: &Mutex<Inner>,
    rel_path: String,
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    range: Option<attachments::ByteRange>,
    expected_sha256: Option<String>,
    expected_size: Option<u64>,
    expected_epoch: Option<u64>,
    server_url: Option<String>,
) -> AppResult<attachments::UploadOutcome> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    let out = attachments::upload_file(
        &vault,
        &rel_path,
        &url,
        method.as_deref().unwrap_or("PUT"),
        &headers.unwrap_or_default(),
        range,
        expected_sha256.as_deref(),
        expected_size,
        server_url.as_deref(),
    )
    .await;
    // The bytes moved under us: forget this path's cached sha so the next
    // pass re-reads the file instead of trusting a `(size, mtime)` hit.
    if let Err(e) = &out {
        if e.to_string().starts_with(attachments::CHANGED_DURING_UPLOAD) {
            let guard = index.lock().unwrap();
            if let Err(e) = guard.forget_attachment_hash(&rel_path) {
                log::warn!("[attachments] hash cache prune failed: {e}");
            }
        }
    }
    out
}

pub fn vault_root_state(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    Ok(vault_root_state_of(&vault).to_string())
}

pub fn write_binary_file(
    inner: &Mutex<Inner>,
    frame: &[u8],
) -> AppResult<()> {
    let (meta, bytes) = split_frame::<WriteBinaryMeta>(frame)?;
    let (vault, _) = require_vault_at(inner, meta.expected_epoch)?;
    attachments::write_binary_file(&vault, &meta.rel_path, &bytes)
}

pub fn write_note(
    inner: &Mutex<Inner>,
    path: String,
    content: String,
    expected_epoch: Option<u64>,
    doc_id: Option<String>,
    expected_sha: Option<String>,
) -> AppResult<&'static str> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    // Compare-and-swap (#216): the bridge passes the hash of the file it last
    // agreed with. A file that moved on since is NOT overwritten — the answer
    // is "stale" (a value, not an error) and the bridge re-ingests instead.
    if notefile::write_note_cas(&vault, &path, &content, expected_sha.as_deref())?
        == notefile::WriteNoteOutcome::Stale
    {
        return Ok("stale");
    }
    // Re-index immediately so search/backlinks are fresh without waiting for
    // the watcher echo.
    let abs = vault::resolve_in_vault(&vault, &path)?;
    let guard = index.lock().unwrap();
    // The bridge's egest names its doc: record these bytes as the doc's disk
    // base right after they landed (#200), so a later launch can tell "the
    // file is exactly what we last wrote" from "someone edited the file".
    if let Some(doc_id) = doc_id.as_deref() {
        guard.set_disk_base(doc_id, &notefile::sha256_hex(&content))?;
    }
    guard.index_note(&vault, &abs)?;
    // One id per note: a file this write created (or a row that never held
    // local history) takes the writer's doc id, not a fresh one.
    if let Some(doc_id) = doc_id.as_deref() {
        if let Err(e) = guard.adopt_writer_id(&path, doc_id) {
            log::warn!("[index] couldn't key {path} by its doc id: {e}");
        }
    }
    Ok("written")
}

pub fn write_note_if_missing(
    inner: &Mutex<Inner>,
    path: String,
    content: String,
    expected_epoch: Option<u64>,
    doc_id: Option<String>,
) -> AppResult<bool> {
    let (vault, index) = require_vault_at(inner, expected_epoch)?;
    if !notefile::write_note_if_missing(&vault, &path, &content)? {
        return Ok(false);
    }
    let abs = vault::resolve_in_vault(&vault, &path)?;
    let guard = index.lock().unwrap();
    guard.index_note(&vault, &abs)?;
    // A placeholder for a known note (a materialize, a refused delete put
    // back) is that note: key its row by the note's id, never a fresh one.
    if let Some(doc_id) = doc_id.as_deref() {
        if let Err(e) = guard.adopt_writer_id(&path, doc_id) {
            log::warn!("[index] couldn't key {path} by its doc id: {e}");
        }
    }
    Ok(true)
}

pub fn write_rules_file(
    inner: &Mutex<Inner>,
    text: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (vault, _) = require_vault_at(inner, expected_epoch)?;
    crate::sync_rules::write_rules_file(&vault, &text)
}

pub fn write_tree_binary(
    inner: &Mutex<Inner>,
    frame: &[u8],
) -> AppResult<()> {
    let (meta, bytes) = split_frame::<WriteBinaryMeta>(frame)?;
    let (vault, _) = require_vault_at(inner, meta.expected_epoch)?;
    attachments::write_tree_binary(&vault, &meta.rel_path, &bytes)
}

#[cfg(test)]
mod context_file_tests {
    use super::*;

    #[test]
    fn a_vanished_vault_folder_is_never_made_again_by_a_settings_write() {
        let d = tempfile::tempdir().unwrap();
        let vault = d.path().join("Vault");
        std::fs::create_dir(&vault).unwrap();
        write_context_file(&vault, "config.json", "{}").unwrap();
        assert_eq!(read_context_file(&vault, "config.json").unwrap().as_deref(), Some("{}"));
        std::fs::remove_dir_all(&vault).unwrap();
        assert!(write_context_file(&vault, "config.json", "{}").is_err());
        assert!(!vault.exists(), "the settings write made the folder again");
    }
}
