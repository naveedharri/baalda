//! The disk side of the Baalda command line: the same vault commands the
//! desktop app runs (`baalda_core::cmd`), reachable from Node by name. The CLI's
//! stand-in for Tauri's `invoke` calls `Host.invoke(cmd, argsJson, frame)`, so
//! `apps/desktop/src/lib/ipc.ts` stays the one place every call's shape is
//! written down.
//!
//! Answers are tagged by their first byte: 0 = JSON, 1 = raw bytes (the
//! commands whose desktop version answers a binary `Response`).

#![deny(clippy::all)]

use baalda_core::cmd;
use baalda_core::error::AppError;
use baalda_core::events::{EventSink, Sink};
use baalda_core::host::Inner;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

enum Out {
    Json(Vec<u8>),
    Raw(Vec<u8>),
}

fn err(m: &str) -> AppError {
    AppError::new(m)
}

fn args<T: serde::de::DeserializeOwned>(json: &str) -> std::result::Result<T, AppError> {
    serde_json::from_str(json).map_err(|e| AppError::new(format!("invalid args: {e}")))
}

fn json_out<T: serde::Serialize>(v: T) -> std::result::Result<Out, AppError> {
    serde_json::to_vec(&v).map(Out::Json).map_err(|e| AppError::new(e.to_string()))
}

async fn blocking<F>(f: F) -> std::result::Result<Out, AppError>
where
    F: FnOnce() -> std::result::Result<Out, AppError> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::new(e.to_string()))?
}

/// Events (`files-changed`, `index-ready`, …) go to one JS callback as
/// `{"event": …, "payload": …}` text.
struct JsSink(ThreadsafeFunction<String, (), String, Status, false, true>);

impl EventSink for JsSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) {
        let text = serde_json::json!({ "event": event, "payload": payload }).to_string();
        self.0.call(text, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

#[derive(Deserialize)]
struct AOpenVault {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ABinaryExists {
    rel_path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AClearYjsDoc {
    doc_id: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AContentEvidence {
    doc_ids: Vec<String>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ADeleteFile {
    path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ADeleteFilesBatch {
    items: Vec<baalda_core::cmd::InboundRemoval>,
    expected_epoch: Option<u64>,
    allow_excluded: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ADeleteFolderIfEmpty {
    path: String,
    expected_epoch: Option<u64>,
    allow_excluded: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ADeletePath {
    path: String,
    expected_epoch: Option<u64>,
    defer_links: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ADownloadAttachment {
    url: String,
    rel_path: String,
    headers: Option<HashMap<String, String>>,
    expected_sha256: Option<String>,
    tree: Option<bool>,
    expected_epoch: Option<u64>,
    server_url: Option<String>,
    only_over: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AEnsureFolder {
    path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AExcludedHashes {
    paths: Vec<String>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AFileStat {
    rel_path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AFlushDeferredLinks {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AFolderExists {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AGetDiskBase {
    doc_id: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AGetFileText {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AGetNoteMeta {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AGetSyncRules {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AGetVaultConfig {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AHealNoteId {
    path: String,
    doc_id: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListAttachments {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListBinaries {
    defer_from_bytes: Option<u64>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AHashLargeFile {
    rel_path: String,
    part_bytes: u64,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AFetchLargePiece {
    url: String,
    headers: Option<HashMap<String, String>>,
    sha256: String,
    size: u64,
    piece_bytes: u64,
    server_url: Option<String>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AFinishLargeDownload {
    rel_path: String,
    sha256: String,
    size: u64,
    tree: Option<bool>,
    only_over: Option<String>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AEpochOnly {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ADropPartialDownload {
    sha256: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ASetTransferState {
    key: String,
    value: Option<String>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListChildren {
    path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListDiskDrift {
    entries: Vec<baalda_core::cmd::DriftEntry>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListNoteTitles {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListTree {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AListYjsStateVectors {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ALoadYjsState {
    doc_id: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AMaterializeNotesBatch {
    items: Vec<baalda_core::cmd::MaterializeItem>,
    expected_epoch: Option<u64>,
    index_only: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ANoteExists {
    path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct APeekVaultStamp {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct APruneYjsDocs {
    live: Vec<String>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AReadBinaryFile {
    rel_path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AReadNote {
    path: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AReadRulesFile {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ARebindNoteId {
    path: String,
    doc_id: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ARenamePath {
    from: String,
    to: String,
    expected_epoch: Option<u64>,
    allow_excluded_target: Option<bool>,
    defer_links: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ASetDiskBase {
    doc_id: String,
    sha256: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ASetSyncRules {
    doc: baalda_core::sync_rules::RulesDoc,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ASetVaultConfig {
    content: String,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ASwapNoteIds {
    entries: Vec<baalda_core::cmd::DriftEntry>,
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AUploadAttachment {
    rel_path: String,
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    range: Option<baalda_core::attachments::ByteRange>,
    expected_sha256: Option<String>,
    expected_size: Option<u64>,
    expected_epoch: Option<u64>,
    server_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AVaultRootState {
    expected_epoch: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AWriteNote {
    path: String,
    content: String,
    expected_epoch: Option<u64>,
    doc_id: Option<String>,
    expected_sha: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AWriteNoteIfMissing {
    path: String,
    content: String,
    expected_epoch: Option<u64>,
    doc_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct AWriteRulesFile {
    text: String,
    expected_epoch: Option<u64>,
}

#[napi]
pub struct Host {
    inner: Arc<Mutex<Inner>>,
    sink: Sink,
}

#[napi]
impl Host {
    #[napi(constructor)]
    pub fn new(on_event: Function<String, ()>) -> Result<Self> {
        let tsfn = on_event
            .build_threadsafe_function::<String>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        Ok(Host {
            inner: Arc::new(Mutex::new(Inner {
                lock_app: baalda_core::sync_lock::LockApp::Cli,
                ..Inner::default()
            })),
            sink: Arc::new(JsSink(tsfn)),
        })
    }

    /// Run one vault command. `json` is the command's arguments as the desktop
    /// sends them (camelCase); `frame` the body of a binary-inbound command.
    #[napi]
    pub async fn invoke(&self, cmd: String, json: String, frame: Option<Buffer>) -> Result<Buffer> {
        let inner = self.inner.clone();
        let sink = self.sink.clone();
        let frame: Option<Vec<u8>> = frame.map(|b| b.to_vec());
        let out = dispatch(cmd, json, frame, inner, sink).await;
        match out {
            Ok(Out::Json(mut v)) => {
                v.insert(0, 0);
                Ok(v.into())
            }
            Ok(Out::Raw(mut v)) => {
                v.insert(0, 1);
                Ok(v.into())
            }
            Err(e) => Err(Error::from_reason(e.to_string())),
        }
    }

    /// Stop the watcher and let the index go (the process is ending).
    #[napi]
    pub fn close(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.watcher = None;
        inner.index = None;
        inner.vault = None;
        inner.lock = None; // the folder is free for another app
    }
}

#[allow(unused_variables)]
async fn dispatch(
    name: String,
    json: String,
    frame: Option<Vec<u8>>,
    inner: Arc<Mutex<Inner>>,
    sink: Sink,
) -> std::result::Result<Out, AppError> {
    match name.as_str() {
        "open_vault" => blocking(move || {
            let a: AOpenVault = args(&json)?;
            let path = PathBuf::from(a.path);
            let opened = baalda_core::host::open_vault(&inner, path.clone(), sink)?;
            json_out(cmd::vault_info(&path, opened.epoch))
        })
        .await,
        "append_yjs_update" => blocking(move || { let frame = frame.ok_or_else(|| err("binary command without a body"))?; cmd::append_yjs_update(&inner, &frame).and_then(json_out) }).await,
        "apply_bootstrap_batch" => blocking(move || { let frame = frame.ok_or_else(|| err("binary command without a body"))?; cmd::apply_bootstrap_batch(&inner, &frame).and_then(json_out) }).await,
        "binary_exists" => blocking(move || { let a: ABinaryExists = args(&json)?; cmd::binary_exists(&inner, a.rel_path, a.expected_epoch).and_then(json_out) }).await,
        "clear_yjs_doc" => blocking(move || { let a: AClearYjsDoc = args(&json)?; cmd::clear_yjs_doc(&inner, a.doc_id, a.expected_epoch).and_then(json_out) }).await,
        "content_evidence" => blocking(move || { let a: AContentEvidence = args(&json)?; cmd::content_evidence(&inner, a.doc_ids, a.expected_epoch).and_then(json_out) }).await,
        "delete_file" => blocking(move || { let a: ADeleteFile = args(&json)?; cmd::delete_file(&inner, a.path, a.expected_epoch).and_then(json_out) }).await,
        "delete_files_batch" => blocking(move || { let a: ADeleteFilesBatch = args(&json)?; cmd::delete_files_batch(&inner, a.items, a.expected_epoch, a.allow_excluded).and_then(json_out) }).await,
        "delete_folder_if_empty" => blocking(move || { let a: ADeleteFolderIfEmpty = args(&json)?; cmd::delete_folder_if_empty(&inner, a.path, a.expected_epoch, a.allow_excluded).and_then(json_out) }).await,
        "delete_path" => blocking(move || { let a: ADeletePath = args(&json)?; cmd::delete_path(&inner, a.path, a.expected_epoch, a.defer_links).and_then(json_out) }).await,
        "download_attachment" => { let a: ADownloadAttachment = args(&json)?; cmd::download_attachment(&inner, a.url, a.rel_path, a.headers, a.expected_sha256, a.tree, a.expected_epoch, a.server_url, a.only_over).await.and_then(json_out) }
        "ensure_folder" => blocking(move || { let a: AEnsureFolder = args(&json)?; cmd::ensure_folder(&inner, a.path, a.expected_epoch).and_then(json_out) }).await,
        "excluded_hashes" => blocking(move || { let a: AExcludedHashes = args(&json)?; cmd::excluded_hashes(&inner, a.paths, a.expected_epoch).and_then(json_out) }).await,
        "file_stat" => blocking(move || { let a: AFileStat = args(&json)?; cmd::file_stat(&inner, a.rel_path, a.expected_epoch).and_then(json_out) }).await,
        "flush_deferred_links" => blocking(move || { let a: AFlushDeferredLinks = args(&json)?; cmd::flush_deferred_links(&inner, a.expected_epoch).and_then(json_out) }).await,
        "folder_exists" => blocking(move || { let a: AFolderExists = args(&json)?; cmd::folder_exists(a.path).and_then(json_out) }).await,
        "get_disk_base" => blocking(move || { let a: AGetDiskBase = args(&json)?; cmd::get_disk_base(&inner, a.doc_id, a.expected_epoch).and_then(json_out) }).await,
        "get_file_text" => blocking(move || { let a: AGetFileText = args(&json)?; cmd::get_file_text(&inner, a.path).and_then(json_out) }).await,
        "get_note_meta" => blocking(move || { let a: AGetNoteMeta = args(&json)?; cmd::get_note_meta(&inner, a.path).and_then(json_out) }).await,
        "get_sync_rules" => blocking(move || { let a: AGetSyncRules = args(&json)?; cmd::get_sync_rules(&inner, a.expected_epoch).and_then(json_out) }).await,
        "get_vault_config" => blocking(move || { let a: AGetVaultConfig = args(&json)?; cmd::get_vault_config(&inner, a.expected_epoch).and_then(json_out) }).await,
        "heal_note_id" => blocking(move || { let a: AHealNoteId = args(&json)?; cmd::heal_note_id(&inner, a.path, a.doc_id, a.expected_epoch).and_then(json_out) }).await,
        "list_attachments" => blocking(move || { let a: AListAttachments = args(&json)?; cmd::list_attachments(&inner, a.expected_epoch).and_then(json_out) }).await,
        "list_binaries" => blocking(move || { let a: AListBinaries = args(&json)?; cmd::list_binaries(&inner, a.defer_from_bytes, a.expected_epoch).and_then(json_out) }).await,
        "list_children" => blocking(move || { let a: AListChildren = args(&json)?; cmd::list_children(&inner, a.path, a.expected_epoch).and_then(json_out) }).await,
        "list_disk_drift" => blocking(move || { let a: AListDiskDrift = args(&json)?; cmd::list_disk_drift(&inner, a.entries, a.expected_epoch).and_then(json_out) }).await,
        "list_file_rows" => blocking(move || { cmd::list_file_rows(&inner).and_then(json_out) }).await,
        "list_note_titles" => blocking(move || { let a: AListNoteTitles = args(&json)?; cmd::list_note_titles(&inner, a.expected_epoch).and_then(json_out) }).await,
        "list_tree" => blocking(move || { let a: AListTree = args(&json)?; cmd::list_tree(&inner, a.expected_epoch).and_then(json_out) }).await,
        "list_yjs_state_vectors" => blocking(move || { let a: AListYjsStateVectors = args(&json)?; cmd::list_yjs_state_vectors(&inner, a.expected_epoch).map(Out::Raw) }).await,
        "load_yjs_state" => blocking(move || { let a: ALoadYjsState = args(&json)?; cmd::load_yjs_state(&inner, a.doc_id, a.expected_epoch).map(Out::Raw) }).await,
        "materialize_notes_batch" => blocking(move || { let a: AMaterializeNotesBatch = args(&json)?; cmd::materialize_notes_batch(&inner, a.items, a.expected_epoch, a.index_only).and_then(json_out) }).await,
        "note_exists" => blocking(move || { let a: ANoteExists = args(&json)?; cmd::note_exists(&inner, a.path, a.expected_epoch).and_then(json_out) }).await,
        "peek_vault_stamp" => blocking(move || { let a: APeekVaultStamp = args(&json)?; cmd::peek_vault_stamp(a.path).and_then(json_out) }).await,
        "prune_yjs_docs" => blocking(move || { let a: APruneYjsDocs = args(&json)?; cmd::prune_yjs_docs(&inner, a.live, a.expected_epoch).and_then(json_out) }).await,
        "read_binary_file" => blocking(move || { let a: AReadBinaryFile = args(&json)?; cmd::read_binary_file(&inner, a.rel_path, a.expected_epoch).map(Out::Raw) }).await,
        "read_note" => blocking(move || { let a: AReadNote = args(&json)?; cmd::read_note(&inner, a.path, a.expected_epoch).and_then(json_out) }).await,
        "read_rules_file" => blocking(move || { let a: AReadRulesFile = args(&json)?; cmd::read_rules_file(&inner, a.expected_epoch).and_then(json_out) }).await,
        "rebind_note_id" => blocking(move || { let a: ARebindNoteId = args(&json)?; cmd::rebind_note_id(&inner, a.path, a.doc_id, a.expected_epoch).and_then(json_out) }).await,
        "rename_path" => blocking(move || { let a: ARenamePath = args(&json)?; cmd::rename_path(&inner, a.from, a.to, a.expected_epoch, a.allow_excluded_target, a.defer_links).and_then(json_out) }).await,
        "save_yjs_snapshot" => blocking(move || { let frame = frame.ok_or_else(|| err("binary command without a body"))?; cmd::save_yjs_snapshot(&inner, &frame).and_then(json_out) }).await,
        "save_yjs_state_vectors" => blocking(move || { let frame = frame.ok_or_else(|| err("binary command without a body"))?; cmd::save_yjs_state_vectors(&inner, &frame).and_then(json_out) }).await,
        "set_disk_base" => blocking(move || { let a: ASetDiskBase = args(&json)?; cmd::set_disk_base(&inner, a.doc_id, a.sha256, a.expected_epoch).and_then(json_out) }).await,
        "set_sync_rules" => blocking(move || { let a: ASetSyncRules = args(&json)?; cmd::set_sync_rules(&sink, &inner, a.doc, a.expected_epoch).and_then(json_out) }).await,
        "set_vault_config" => blocking(move || { let a: ASetVaultConfig = args(&json)?; cmd::set_vault_config(&inner, a.content, a.expected_epoch).and_then(json_out) }).await,
        "swap_note_ids" => blocking(move || { let a: ASwapNoteIds = args(&json)?; cmd::swap_note_ids(&inner, a.entries, a.expected_epoch).and_then(json_out) }).await,
        "hash_large_file" => blocking(move || { let a: AHashLargeFile = args(&json)?; cmd::hash_large_file(&inner, a.rel_path, a.part_bytes, a.expected_epoch).and_then(json_out) }).await,
        "fetch_large_piece" => { let a: AFetchLargePiece = args(&json)?; cmd::fetch_large_piece(&inner, a.url, a.headers, a.sha256, a.size, a.piece_bytes, a.server_url, a.expected_epoch).await.and_then(json_out) }
        "finish_large_download" => blocking(move || { let a: AFinishLargeDownload = args(&json)?; cmd::finish_large_download(&inner, a.rel_path, a.sha256, a.size, a.tree, a.only_over, a.expected_epoch).and_then(json_out) }).await,
        "list_partial_downloads" => blocking(move || { let a: AEpochOnly = args(&json)?; cmd::list_partial_downloads(&inner, a.expected_epoch).and_then(json_out) }).await,
        "drop_partial_download" => blocking(move || { let a: ADropPartialDownload = args(&json)?; cmd::drop_partial_download(&inner, a.sha256, a.expected_epoch).and_then(json_out) }).await,
        "vault_free_space" => blocking(move || { let a: AEpochOnly = args(&json)?; cmd::vault_free_space(&inner, a.expected_epoch).and_then(json_out) }).await,
        "list_transfer_states" => blocking(move || { let a: AEpochOnly = args(&json)?; cmd::list_transfer_states(&inner, a.expected_epoch).and_then(json_out) }).await,
        "set_transfer_state" => blocking(move || { let a: ASetTransferState = args(&json)?; cmd::set_transfer_state(&inner, a.key, a.value, a.expected_epoch).and_then(json_out) }).await,
        "upload_attachment" => { let a: AUploadAttachment = args(&json)?; cmd::upload_attachment(&inner, a.rel_path, a.url, a.method, a.headers, a.range, a.expected_sha256, a.expected_size, a.expected_epoch, a.server_url).await.and_then(json_out) }
        "vault_root_state" => blocking(move || { let a: AVaultRootState = args(&json)?; cmd::vault_root_state(&inner, a.expected_epoch).and_then(json_out) }).await,
        "write_binary_file" => blocking(move || { let frame = frame.ok_or_else(|| err("binary command without a body"))?; cmd::write_binary_file(&inner, &frame).and_then(json_out) }).await,
        "write_note" => blocking(move || { let a: AWriteNote = args(&json)?; cmd::write_note(&inner, a.path, a.content, a.expected_epoch, a.doc_id, a.expected_sha).and_then(json_out) }).await,
        "write_note_if_missing" => blocking(move || { let a: AWriteNoteIfMissing = args(&json)?; cmd::write_note_if_missing(&inner, a.path, a.content, a.expected_epoch, a.doc_id).and_then(json_out) }).await,
        "write_rules_file" => blocking(move || { let a: AWriteRulesFile = args(&json)?; cmd::write_rules_file(&inner, a.text, a.expected_epoch).and_then(json_out) }).await,
        "write_tree_binary" => blocking(move || { let frame = frame.ok_or_else(|| err("binary command without a body"))?; cmd::write_tree_binary(&inner, &frame).and_then(json_out) }).await,
        other => Err(AppError::new(format!("unknown command: {other}"))),
    }
}
