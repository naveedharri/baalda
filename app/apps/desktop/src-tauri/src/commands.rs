//! The Tauri command surface — the entire Phase 0 disk + index API exposed to
//! the React UI. All disk I/O happens here (or in the modules these call);
//! the UI never touches the filesystem directly.

use crate::attachments::{self, AttachmentMeta, FileStat};
use crate::error::{io_ctx, AppError, AppResult};
use crate::import_export;
use crate::import_job::{self, ImportProgress, ImportSummary};
use crate::index::{
    Backlink, FileRow, FileText, GraphEdge, Index, NoteMeta, NoteTitle, ResolvedLink,
    SearchResult, YjsPruneReport,
};
use crate::notefile;
use crate::state::AppState;
use crate::checks::{self, EmptyTrashReport, VaultChecks};
use crate::stats::{self, VaultStats};
use crate::tree::TreeNode;
use crate::vault;
use baalda_core::ops::{excluded_hashes_impl, ExcludedHash};
// Moved to the shared crate so the headless client runs the same bodies.
pub use baalda_core::cmd::{OpenTiming, VaultInfo, LARGE_DOC_LOG_BYTES, VAULT_MISMATCH, vault_info, IndexReady, VaultStamp, read_context_file, write_context_file, SyncRulesApplied, vault_root_state_of, DriftEntry, DiskDrift, ContentEvidence, InboundRemoval, InboundRemovalOutcome, remove_inbound_files, AppendUpdateMeta, SaveSnapshotMeta, SaveVectorsMeta, WriteBinaryMeta, encode_yjs_state, encode_state_vectors, BootstrapEntry, BootstrapOutcome, BootstrapEntryMeta, BootstrapBatchMeta, apply_bootstrap_entries, MaterializeItem, MaterializeOutcome, materialize_notes, index_existing_notes, save_hash_cache, root_label, CHANGED_ON_DISK, YJS_STATE_TRAILER_BYTES, refuse_bulk_note_path, materialize_notes_with};

/// The bytes of a binary-inbound command's body. A `Raw` body borrows, so the
/// normal path copies nothing. The `Json` arm is not dead code: the postMessage
/// fallback transport JSON-encodes the payload into a number array, and
/// accepting both is what keeps it from turning into "saving silently stopped
/// working". (Not `options.headers` either: that same transport treats headers
/// differently, so a header-based design would work until the day the custom
/// protocol is blocked.)
fn invoke_bytes(body: &tauri::ipc::InvokeBody) -> AppResult<std::borrow::Cow<'_, [u8]>> {
    use std::borrow::Cow;
    use tauri::ipc::InvokeBody;
    Ok(match body {
        InvokeBody::Raw(b) => Cow::Borrowed(b.as_slice()),
        InvokeBody::Json(v) => Cow::Owned(
            serde_json::from_value::<Vec<u8>>(v.clone())
                .map_err(|e| AppError::new(format!("binary ipc: bad json payload: {e}")))?,
        ),
    })
}

#[cfg(test)]
/// A binary-inbound command's frame: meta and payload (`baalda_core::cmd::split_frame`).
fn raw_frame<'a, M: serde::de::DeserializeOwned>(
    body: &'a tauri::ipc::InvokeBody,
) -> AppResult<(M, std::borrow::Cow<'a, [u8]>)> {
    use std::borrow::Cow;
    match invoke_bytes(body)? {
        Cow::Borrowed(b) => {
            let (m, p) = baalda_core::cmd::split_frame(b)?;
            Ok((m, Cow::Borrowed(p)))
        }
        Cow::Owned(v) => {
            let (m, p) = baalda_core::cmd::split_frame::<M>(&v)?;
            Ok((m, Cow::Owned(p.to_vec())))
        }
    }
}
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;




/// One entry in the "recently opened vaults" list surfaced on the welcome
/// screen. `opened_at` is epoch-millis of the last open (0 if unknown, e.g. a
/// migrated legacy `last_vault`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentVault {
    pub path: String,
    pub name: String,
    pub opened_at: u64,
}

/// How many recent vaults we keep in config / show on the welcome screen.
const RECENT_LIMIT: usize = 10;


#[derive(Serialize, Deserialize, Default, Clone)]
pub struct AppConfig {
    /// Legacy single last-opened vault. Superseded by `recent_vaults`; kept so
    /// old configs migrate cleanly and nothing else that reads it breaks.
    last_vault: Option<String>,
    /// Most-recently-opened vaults, newest first (see `RecentVault`).
    #[serde(default)]
    recent_vaults: Vec<RecentVault>,
    /// Sync server base URL (spec 04 §7 — configurable; default in the TS layer).
    #[serde(default)]
    server_url: Option<String>,
    /// Root directory the app manages: one persistent subfolder per vault,
    /// plus a stable `current` symlink repointed to the active vault so
    /// external tools (e.g. Claude Desktop MCP) can target one fixed path.
    /// `alias` keeps pre-rename configs (which used `workspace_root`) loadable —
    /// same migration pattern as `last_vault` → `recent_vaults` above.
    #[serde(default, alias = "workspace_root")]
    vaults_root: Option<String>,
}

// ---- helpers --------------------------------------------------------------



/// See [`baalda_core::host::require_vault`].
fn require_vault(state: &State<AppState>) -> AppResult<(PathBuf, Arc<Mutex<Index>>)> {
    baalda_core::host::require_vault(&state.inner)
}

/// See [`baalda_core::host::require_vault_at`].
fn require_vault_at(
    state: &State<AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<(PathBuf, Arc<Mutex<Index>>)> {
    baalda_core::host::require_vault_at(&state.inner, expected_epoch)
}

/// Path of the app's own `config.json`, resolved (and its directory created)
/// once per process.
///
/// `app_config_dir()` + `create_dir_all` is a syscall pair, and it used to be
/// charged on every single `read_config` — thirteen-plus times per launch, for a
/// directory that exists after the first one.
///
/// **Fallback (#128).** On Windows `app_config_dir()` is under `%APPDATA%` — the
/// *roaming* profile, and therefore precisely the directory a redirected/roaming
/// profile or a OneDrive Known Folder Move can point somewhere this process
/// cannot create or write under. A failure there used to abort the whole vault
/// open with an unattributed "The system cannot find the file specified.
/// (os error 2)". So when it is unusable we fall back to `app_local_data_dir()`
/// (`%LOCALAPPDATA%\<bundle id>` on Windows — never roamed, never redirected by
/// KFM; `~/Library/Application Support/<bundle id>` on macOS,
/// `$XDG_DATA_HOME/<bundle id>` on Linux).
///
/// Deliberately NOT the vault's own `.context/`, the other obvious candidate:
/// this file holds the recents list, the server URL and the vaults root, it has
/// to be readable BEFORE any vault is open (that is how the app decides which
/// vault to open), and `.context/config.json` is already a *different*,
/// vault-scoped file that travels with the vault — putting account-shaped state
/// there would sync it to whoever the folder is shared with.
///
/// Both paths are logged, and if neither works the contextual error is returned
/// rather than the config being silently dropped.
fn config_path(app: &AppHandle) -> AppResult<PathBuf> {
    static PATH: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(p) = PATH.get() {
        return Ok(p.clone());
    }
    let primary = app
        .path()
        .app_config_dir()
        .map_err(|e| AppError::new(format!("Couldn't locate the settings folder: {e}")));
    let primary_err = match &primary {
        Ok(dir) => match prepare_config_dir(dir) {
            Ok(()) => return Ok(PATH.get_or_init(|| dir.join("config.json")).clone()),
            Err(e) => e.to_string(),
        },
        Err(e) => e.to_string(),
    };
    // Loud, because the app is now keeping its settings somewhere the user (and
    // the next person debugging this) would not look first.
    log::warn!("[config] the settings folder is unusable ({primary_err}) — falling back to the local app-data folder");
    let fallback = app
        .path()
        .app_local_data_dir()
        .map_err(|e| AppError::new(format!("Couldn't locate the local app-data folder: {e}")))?;
    prepare_config_dir(&fallback)
        .map_err(|e| AppError::new(format!("{primary_err} — and the fallback failed too: {e}")))?;
    log::warn!(
        "[config] using the fallback settings folder {}",
        fallback.display()
    );
    Ok(PATH.get_or_init(|| fallback.join("config.json")).clone())
}

/// Create `dir` and prove a file can actually be written in it.
///
/// `create_dir_all` returning Ok is not the same as the directory being usable —
/// a redirected profile or an offline network home can hand back a path that
/// exists and refuses writes — and the point of the fallback above is to find
/// that out once, at resolve time, rather than on the first `write_config`,
/// which happens in the middle of a vault open.
fn prepare_config_dir(dir: &Path) -> AppResult<()> {
    std::fs::create_dir_all(dir).map_err(io_ctx("create the settings folder", dir))?;
    let probe = dir.join(".write-test");
    std::fs::write(&probe, b"").map_err(io_ctx("write to the settings folder", dir))?;
    let _ = std::fs::remove_file(&probe);
    Ok(())
}

fn load_config_from_disk(app: &AppHandle) -> AppConfig {
    // Every failure here silently costs the user their recents, server URL and
    // vaults root, so each one says so in the log rather than defaulting mutely.
    let path = match config_path(app) {
        Ok(p) => p,
        Err(e) => {
            log::warn!("[config] no settings file ({e}) — using defaults for this session");
            return AppConfig::default();
        }
    };
    match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
            log::warn!(
                "[config] {} is not readable JSON ({e}) — using defaults",
                path.display()
            );
            AppConfig::default()
        }),
        // First launch: nothing written yet. Not a problem, not worth a line.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => AppConfig::default(),
        Err(e) => {
            log::warn!(
                "[config] couldn't read {} ({e}) — using defaults",
                path.display()
            );
            AppConfig::default()
        }
    }
}

/// The app config, from `AppState`'s cache after the first read (see
/// `AppState::config` for why the cache is sound).
fn read_config(app: &AppHandle, state: &State<AppState>) -> AppConfig {
    if let Some(cfg) = state.config.lock().unwrap().as_ref() {
        return cfg.clone();
    }
    let cfg = load_config_from_disk(app);
    *state.config.lock().unwrap() = Some(cfg.clone());
    cfg
}

/// Temp file + rename. A write that stopped half-way (the disk full, the
/// computer off) left a file the next launch could not read, and the app then
/// started with no known vaults and the default server.
fn write_settings_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let done = std::fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_all()))
        .and_then(|()| std::fs::rename(&tmp, path));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

fn write_config(app: &AppHandle, state: &State<AppState>, cfg: &AppConfig) -> AppResult<()> {
    let p = config_path(app)?;
    write_settings_file(&p, serde_json::to_string_pretty(cfg)?.as_bytes())
        .map_err(io_ctx("write the settings file", &p))?;
    *state.config.lock().unwrap() = Some(cfg.clone());
    Ok(())
}

fn now_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}




/// The epoch of the currently-open vault (0 when none has been opened). The TS
/// layer reads this when it starts a VaultScope for a vault it didn't just open.
#[tauri::command]
pub async fn get_vault_epoch(state: State<'_, AppState>) -> AppResult<u64> {
    Ok(state.inner.lock().unwrap().vault_epoch)
}

/// Open a vault: build/refresh its index, start the watcher, remember it, and
/// emit `vault-opened`. Shared by `pick_vault` and `open_vault`.
///
/// Thin wrapper over [`open_vault_impl`] so that EVERY failure of an open lands
/// in the log with the folder that was being opened. This is the funnel both
/// buttons of the vault-setup prompt come through, and in #128 a Windows user
/// saw only "The system cannot find the file specified. (os error 2)" with no
/// record anywhere of which step or which path produced it.
fn open_vault_inner(app: &AppHandle, state: &State<AppState>, path: PathBuf) -> AppResult<VaultInfo> {
    let attempted = path.display().to_string();
    open_vault_impl(app, state, path).map_err(|e| {
        log::error!("[open_vault] failed for {attempted}: {e}");
        e
    })
}

fn open_vault_impl(app: &AppHandle, state: &State<AppState>, path: PathBuf) -> AppResult<VaultInfo> {
    crate::folder_safety::check_vault_folder(&path, app.path().home_dir().ok().as_deref())?;
    if !path.is_dir() {
        return Err(AppError::new(format!(
            "Couldn't open the folder {}: it isn't a folder (it may have been moved, renamed or deleted)",
            path.display()
        )));
    }

    // Grant the runtime fs scope for this vault (spec 01 §3). Rust does the I/O
    // with std::fs regardless, but this keeps the plugin scope consistent.
    {
        use tauri_plugin_fs::FsExt;
        let scope = app.fs_scope();
        let _ = scope.allow_directory(&path, true);
    }
    // Grant the asset-protocol scope for the same directory so the webview can
    // stream vault files (e.g. `<img src>` in notes) via convertFileSrc.
    let _ = app.asset_protocol_scope().allow_directory(&path, true);

    let opened = baalda_core::host::open_vault(&state.inner, path.clone(), crate::TauriSink::shared(app))?;
    let baalda_core::host::OpenedVault { epoch, opened_at, index_open_ms, watcher_ms, publish_ms } = opened;
    let config_started = std::time::Instant::now();
    let mut info = vault_info(&path, epoch);
    // Preserve other config keys (e.g. server_url) when updating recents.
    let mut cfg = read_config(app, state);
    cfg.last_vault = Some(info.path.clone()); // kept for back-compat
    // Move this vault to the front of the recents list (dedup by path), stamp
    // the open time, and cap the list length.
    cfg.recent_vaults.retain(|r| r.path != info.path);
    cfg.recent_vaults.insert(
        0,
        RecentVault {
            path: info.path.clone(),
            name: info.name.clone(),
            opened_at: now_ms(),
        },
    );
    cfg.recent_vaults.truncate(RECENT_LIMIT);
    write_config(app, state, &cfg)?;
    let config_ms = config_started.elapsed().as_millis() as u64;
    let total_ms = opened_at.elapsed().as_millis() as u64;

    info.timing = Some(OpenTiming {
        index_open_ms,
        watcher_ms,
        publish_ms,
        config_ms,
        total_ms,
    });
    // One line per open. Everything but the background rebuild used to be
    // unmeasured on a real machine, so "launching is slow" had no numbers.
    log::info!(
        "[open_vault] {} — index_open {index_open_ms}ms watcher {watcher_ms}ms publish {publish_ms}ms config {config_ms}ms total {total_ms}ms",
        path.display()
    );
    app.emit("vault-opened", info.clone())?;
    Ok(info)
}

// ---- vault commands -------------------------------------------------------

/// Native folder picker → open the chosen vault. Returns None if cancelled.
#[tauri::command]
pub async fn pick_vault(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<VaultInfo>> {
    let folder = app.dialog().file().blocking_pick_folder();
    let Some(folder) = folder else {
        return Ok(None);
    };
    let path = folder
        .into_path()
        .map_err(|e| AppError::new(format!("invalid folder: {e}")))?;
    Ok(Some(open_vault_inner(&app, &state, path)?))
}

/// Open a vault by absolute path (used for auto-reopen of the last vault).
#[tauri::command]
pub async fn open_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<VaultInfo> {
    open_vault_inner(&app, &state, PathBuf::from(path))
}

/// The last-opened vault path from config (None on first launch). This does NOT
/// open the vault, so the returned `epoch` is the currently-open one (0 at
/// launch) — callers must pin the epoch returned by the subsequent `open_vault`.
#[tauri::command]
pub async fn get_last_vault(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Option<VaultInfo>> {
    let cfg = read_config(&app, &state);
    let epoch = state.inner.lock().unwrap().vault_epoch;
    Ok(cfg.last_vault.and_then(|p| {
        let path = PathBuf::from(p);
        path.is_dir().then(|| vault_info(&path, epoch))
    }))
}

/// Recently opened vaults, newest first, pruned to those that still exist on
/// disk. Migrates a legacy `last_vault` into the list on first read.
#[tauri::command]
pub async fn get_recent_vaults(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Vec<RecentVault>> {
    let mut cfg = read_config(&app, &state);

    // One-time migration: fold a legacy single last_vault into the list.
    if cfg.recent_vaults.is_empty() {
        if let Some(p) = cfg.last_vault.clone() {
            let path = PathBuf::from(&p);
            if path.is_dir() {
                cfg.recent_vaults.push(RecentVault {
                    name: vault_info(&path, 0).name,
                    path: p,
                    opened_at: 0,
                });
            }
        }
    }

    // Drop entries whose folder has since been moved/deleted; persist if changed.
    if prune_missing_recents(&mut cfg.recent_vaults) {
        let _ = write_config(&app, &state, &cfg);
    }

    Ok(cfg.recent_vaults)
}

/// Drop recents whose folder no longer exists (moved, renamed, trashed by a
/// vault delete), so no list ever offers to open a path that is gone. Returns
/// whether anything was dropped.
fn prune_missing_recents(recents: &mut Vec<RecentVault>) -> bool {
    let before = recents.len();
    recents.retain(|r| Path::new(&r.path).is_dir());
    recents.len() != before
}

/// Remove one vault from the recents list (welcome-screen "×").
#[tauri::command]
pub async fn remove_recent_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<()> {
    let mut cfg = read_config(&app, &state);
    cfg.recent_vaults.retain(|r| r.path != path);
    if cfg.last_vault.as_deref() == Some(path.as_str()) {
        cfg.last_vault = None;
    }
    write_config(&app, &state, &cfg)
}

/// The one sentence the UI shows when a vault folder cannot be trashed. The
/// raw `trash` error (an `Os { … }` debug dump from Finder's AppleScript) goes
/// to the log only.
pub const TRASH_FAILED_MESSAGE: &str = "Couldn't move the folder to the Trash. Close any Finder dialog and try again, or delete the folder yourself.";

const TRASH_ATTEMPTS: u32 = 3;
const TRASH_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(300);

/// Run `primary` up to `attempts` times, `delay` apart, then `fallback` once.
/// Returns the last error when everything failed. Pure so it can be tested
/// without touching the real Trash.
fn trash_with_retry(
    attempts: u32,
    delay: std::time::Duration,
    mut primary: impl FnMut() -> Result<(), String>,
    fallback: Option<&mut dyn FnMut() -> Result<(), String>>,
) -> Result<(), String> {
    let mut last = String::new();
    for i in 0..attempts.max(1) {
        match primary() {
            Ok(()) => return Ok(()),
            Err(e) => {
                log::warn!("move to trash failed (attempt {}/{attempts}): {e}", i + 1);
                last = e;
            }
        }
        if i + 1 < attempts {
            std::thread::sleep(delay);
        }
    }
    if let Some(fallback) = fallback {
        match fallback() {
            Ok(()) => return Ok(()),
            Err(e) => {
                log::warn!("move to trash failed (fallback): {e}");
                last = e;
            }
        }
    }
    Err(last)
}

/// Move `dir` to the OS Trash. On macOS the NSFileManager call goes first: the
/// crate's default drives Finder through AppleScript, which fails outright
/// with "The Finder is busy" (-15260) whenever Finder has a dialog open. Finder
/// stays as the fallback (it supports "Put Back").
fn move_dir_to_trash(dir: &Path) -> AppResult<()> {
    #[cfg(target_os = "macos")]
    let result = {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        let mut ns = trash::TrashContext::default();
        ns.set_delete_method(DeleteMethod::NsFileManager);
        let mut finder = || trash::delete(dir).map_err(|e| e.to_string());
        trash_with_retry(
            TRASH_ATTEMPTS,
            TRASH_RETRY_DELAY,
            || ns.delete(dir).map_err(|e| e.to_string()),
            Some(&mut finder),
        )
    };
    #[cfg(not(target_os = "macos"))]
    let result = trash_with_retry(
        TRASH_ATTEMPTS,
        TRASH_RETRY_DELAY,
        || trash::delete(dir).map_err(|e| e.to_string()),
        None,
    );
    result.map_err(|e| {
        log::warn!("could not move {} to trash: {e}", dir.display());
        AppError::new(TRASH_FAILED_MESSAGE)
    })
}

/// Let go of `dir` when it is the folder in the open slot: the watcher and the
/// index's SQLite file keep handles inside it, and Windows refuses to move a
/// folder that has any ("Some operations were aborted"), so deleting the vault
/// you were just in always failed there. The UI has closed it already.
fn release_if_open(state: &AppState, dir: &Path) {
    let (watcher, index) = {
        let mut inner = state.inner.lock().unwrap();
        let same = inner.vault.as_deref().is_some_and(|open| {
            match (std::fs::canonicalize(open), std::fs::canonicalize(dir)) {
                (Ok(a), Ok(b)) => a == b,
                _ => open == dir,
            }
        });
        if !same {
            return;
        }
        inner.vault = None;
        (inner.watcher.take(), inner.index.take())
    };
    // Dropped outside the lock: the watcher's drop joins its threads, which
    // may need that lock themselves.
    drop(watcher);
    drop(index);
}

/// Move a local vault's folder — and all its notes — to the OS trash, then
/// forget it from the recents list. Used by the local-vault "Delete vault"
/// action. This is the only copy of a local vault (no server), so we trash
/// (recoverable) instead of hard-deleting, and the UI gates it behind the
/// standard confirm dialog.
#[tauri::command]
pub async fn delete_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<()> {
    let dir = PathBuf::from(&path);
    // Already gone (trashed by hand, or a synced vault's folder never made
    // here): nothing to trash, but still forget it everywhere below.
    let missing = !dir.exists();
    if !missing && !dir.is_dir() {
        return Err(AppError::new("selected path is not a folder"));
    }
    // A missing parent means this is a filesystem root — never a real vault
    // folder. Refuse rather than trash an entire drive.
    if dir.parent().is_none() {
        return Err(AppError::new("refusing to delete a filesystem root"));
    }
    // Only a vault: a folder with Baalda's own data in it, or one this app
    // opened before.
    if !missing
        && !dir.join(".context").is_dir()
        && !read_config(&app, &state).recent_vaults.iter().any(|r| r.path == path)
    {
        return Err(AppError::new("that folder is not a vault"));
    }
    if !missing {
        release_if_open(&state, &dir);
        // Off the async runtime: the retry sleeps between attempts.
        let target = dir.clone();
        tauri::async_runtime::spawn_blocking(move || move_dir_to_trash(&target))
            .await
            .map_err(|e| {
                log::warn!("move to trash task failed: {e}");
                AppError::new(TRASH_FAILED_MESSAGE)
            })??;
    }
    // A `<root>/current` link that pointed at this folder now dangles.
    remove_current_link_to(&dir);
    // Also drop it from recents / last_vault so it doesn't linger in the switcher.
    let mut cfg = read_config(&app, &state);
    cfg.recent_vaults.retain(|r| r.path != path);
    if cfg.last_vault.as_deref() == Some(path.as_str()) {
        cfg.last_vault = None;
    }
    write_config(&app, &state, &cfg)
}

/// Reset local copy (#228): PERMANENTLY delete the open vault's folder on this
/// device so the caller can recreate it and sync a fresh copy down from the
/// server. Not the Trash, by product decision: the server copy is the backup,
/// and the UI names every unsynced note before it lets this run.
///
/// Guarded by [`check_reset_target`]; the watcher and index are released
/// before the delete so nothing re-creates files inside the folder mid-way.
#[tauri::command]
pub async fn reset_vault_local_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (open, _) = require_vault_at(&state, expected_epoch)?;
    let vaults_root = read_config(&app, &state)
        .vaults_root
        .map(PathBuf::from)
        .or_else(|| default_vaults_root(&app).ok());
    let home = app.path().home_dir().ok();
    let target = check_reset_target(Path::new(&path), &open, vaults_root.as_deref(), home.as_deref())?;
    // Stop the watcher and let go of the index first. Taken out under the lock,
    // dropped outside it: the watcher's drop joins its threads, which may need
    // the index lock themselves.
    let (watcher, index) = {
        let mut inner = state.inner.lock().unwrap();
        (inner.watcher.take(), inner.index.take())
    };
    drop(watcher);
    drop(index);
    std::fs::remove_dir_all(&target).map_err(io_ctx("delete the vault folder", &target))
}

/// The refusals of [`reset_vault_local_copy`], pure so each one is testable.
/// Returns the canonical folder to delete.
pub fn check_reset_target(
    target: &Path,
    open_vault: &Path,
    vaults_root: Option<&Path>,
    home: Option<&Path>,
) -> AppResult<PathBuf> {
    let refuse = |why: &str| -> AppResult<PathBuf> {
        Err(AppError::new(format!("Refusing to reset {}: {why}", target.display())))
    };
    let meta = match std::fs::symlink_metadata(target) {
        Ok(m) => m,
        Err(_) => return refuse("the folder doesn't exist"),
    };
    if meta.file_type().is_symlink() {
        return refuse("it is a link, not the vault folder itself");
    }
    if !meta.is_dir() {
        return refuse("it isn't a folder");
    }
    let canon = match std::fs::canonicalize(target) {
        Ok(p) => p,
        Err(_) => return refuse("its location can't be resolved"),
    };
    let open_canon = std::fs::canonicalize(open_vault).unwrap_or_else(|_| open_vault.to_path_buf());
    if canon != open_canon {
        return refuse("it isn't the vault that is open");
    }
    if canon.parent().is_none() {
        return refuse("it is a filesystem root");
    }
    if let Some(home) = home {
        let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
        if home.starts_with(&canon) {
            return refuse("it is your home folder or contains it");
        }
    }
    if let Some(root) = vaults_root {
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        if root.starts_with(&canon) {
            return refuse("it is the vaults folder or contains it");
        }
    }
    if !canon.join(".context").is_dir() {
        return refuse("it has no .context folder, so it doesn't look like a vault");
    }
    Ok(canon)
}

/// Membership ended (removed by an owner/admin, or left): PERMANENTLY delete
/// that vault's folder on this device. Not the Trash and no recovery copy, by
/// product decision (2026-10-09): a departed member keeps no copy of the
/// team's notes. The UI calls this only on a positive server signal.
///
/// Guarded by [`check_departed_target`]. When the folder is the open vault the
/// watcher and index are released first, and the vault slot is cleared.
#[tauri::command]
pub async fn delete_departed_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    organization_id: String,
) -> AppResult<usize> {
    let vaults_root = read_config(&app, &state)
        .vaults_root
        .map(PathBuf::from)
        .or_else(|| default_vaults_root(&app).ok());
    let home = app.path().home_dir().ok();
    let target = check_departed_target(Path::new(&path), &organization_id, vaults_root.as_deref(), home.as_deref())?;
    let (watcher, index) = {
        let mut inner = state.inner.lock().unwrap();
        let is_open = inner
            .vault
            .as_ref()
            .and_then(|v| std::fs::canonicalize(v).ok())
            .is_some_and(|v| v == target);
        if is_open {
            inner.vault = None;
            (inner.watcher.take(), inner.index.take())
        } else {
            (None, None)
        }
    };
    drop(watcher);
    drop(index);
    let kept = remove_departed_contents(&target)?;
    if kept > 0 {
        log::info!(
            "[vault] membership ended: kept {kept} item(s) that never synced in {}",
            target.display()
        );
    }
    let mut cfg = read_config(&app, &state);
    cfg.recent_vaults.retain(|r| r.path != path);
    if cfg.last_vault.as_deref() == Some(path.as_str()) {
        cfg.last_vault = None;
    }
    write_config(&app, &state, &cfg)?;
    Ok(kept)
}

/// Membership ended: remove the vault's content and keep only what never
/// belonged to it (#401). A person's own work kept in the vault folder under a
/// "Don't sync" rule, a dot or build folder, a `.git`, or a file type Baalda
/// does not sync existed only on this computer, and deleting it here would be
/// the one place a sync rule loses data.
///
/// "Belonged to the vault" is judged by the folder's own `.context/config.json`
/// (read before `.context` goes): every path it registered — `docs`, `files`,
/// `folders`, and the `parked` items a rule hid after they synced — is the
/// team's and is removed wherever it sits, hidden or not. Every file the vault
/// would sync under its cached rules (`.context/sync-rules.json`; none means
/// today's defaults) is removed too, as is OS bookkeeping. Kept: files never
/// registered that could not sync, and symlinks (never followed). Emptied
/// folders go, and the vault folder itself when nothing is kept. Returns how
/// many entries were kept (a wholly kept folder counts once).
pub fn remove_departed_contents(target: &Path) -> AppResult<usize> {
    use std::collections::HashSet;
    let rules = crate::sync_rules::read_cached(target)
        .and_then(|doc| crate::sync_rules::SyncRules::compile(doc).ok())
        .unwrap_or_default();
    let groups = rules.doc().opt_in_groups();
    let registered: HashSet<String> = registered_paths(target);
    struct Ctx<'a> {
        rules: &'a crate::sync_rules::SyncRules,
        groups: u8,
        registered: &'a HashSet<String>,
    }
    impl Ctx<'_> {
        fn is_registered(&self, rel: &str) -> bool {
            self.registered.contains(&rel.to_lowercase())
        }
        fn holds_registered(&self, dir_rel: &str) -> bool {
            let prefix = format!("{}/", dir_rel.to_lowercase());
            self.registered.iter().any(|p| p.starts_with(&prefix))
        }
    }
    fn junk(name: &str) -> bool {
        name.starts_with("._") || crate::vault::OS_JUNK.iter().any(|j| name.eq_ignore_ascii_case(j))
    }
    fn walk(dir: &Path, rel: &str, hidden_above: bool, cx: &Ctx, kept: &mut usize) -> AppResult<()> {
        let entries = std::fs::read_dir(dir).map_err(io_ctx("read the vault folder", dir))?;
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let path = entry.path();
            let ft = std::fs::symlink_metadata(&path)?.file_type();
            if rel.is_empty() && name == ".context" && ft.is_dir() {
                continue; // removed last, after everything it describes
            }
            // The vault's sync rules: the team's text, written here by sync.
            if rel.is_empty() && name == crate::sync_rules::RULES_FILE && ft.is_file() {
                std::fs::remove_file(&path).map_err(io_ctx("delete a file", &path))?;
                continue;
            }
            if ft.is_symlink() {
                *kept += 1;
                continue;
            }
            let hidden = hidden_above
                || crate::vault::is_ignored_name_with(&name, cx.groups)
                || cx.rules.excludes_entry(&child_rel, ft.is_dir());
            if ft.is_dir() {
                // A hidden folder the vault never registered anything in is
                // wholly the person's own (a checkout, node_modules): keep it
                // without walking it.
                if hidden && !cx.is_registered(&child_rel) && !cx.holds_registered(&child_rel) {
                    *kept += 1;
                    continue;
                }
                walk(&path, &child_rel, hidden, cx, kept)?;
                // Only an emptied folder goes; one still holding kept work stays.
                let _ = std::fs::remove_dir(&path);
            } else if cx.is_registered(&child_rel)
                || junk(&name)
                || (!hidden && crate::vault::is_allowed_with(&name, cx.groups))
            {
                std::fs::remove_file(&path).map_err(io_ctx("delete a file", &path))?;
            } else {
                *kept += 1;
            }
        }
        Ok(())
    }
    let cx = Ctx { rules: &rules, groups, registered: &registered };
    let mut kept = 0usize;
    walk(target, "", false, &cx, &mut kept)?;
    let ctx = target.join(".context");
    if ctx.is_dir() {
        std::fs::remove_dir_all(&ctx).map_err(io_ctx("delete the vault's sync data", &ctx))?;
    }
    if kept == 0 {
        std::fs::remove_dir(target).map_err(io_ctx("delete the vault folder", target))?;
    }
    Ok(kept)
}

/// Every vault-relative path (lowercased) the folder's sync config registered:
/// `docs`/`files`/`folders` keys and the `parked` values. Unreadable config ⇒
/// none, so only the syncable-file rule applies.
fn registered_paths(target: &Path) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    let Ok(bytes) = std::fs::read(target.join(".context").join("config.json")) else {
        return out;
    };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return out;
    };
    for key in ["docs", "files", "folders"] {
        if let Some(map) = v.get(key).and_then(|m| m.as_object()) {
            out.extend(map.keys().map(|k| k.to_lowercase()));
        }
    }
    if let Some(parked) = v.get("parked").and_then(|m| m.as_object()) {
        for group in parked.values() {
            if let Some(map) = group.as_object() {
                out.extend(map.values().filter_map(|p| p.as_str()).map(|p| p.to_lowercase()));
            }
        }
    }
    out
}

/// The refusals of [`delete_departed_vault`], pure so each one is testable.
/// The folder must be a real directory (never a link), not a filesystem root,
/// not the home folder or the vaults root (nor contain either), and its own
/// `.context/config.json` must be stamped with exactly `organization_id`.
/// Returns the canonical folder to delete.
pub fn check_departed_target(
    target: &Path,
    organization_id: &str,
    vaults_root: Option<&Path>,
    home: Option<&Path>,
) -> AppResult<PathBuf> {
    let refuse = |why: &str| -> AppResult<PathBuf> {
        Err(AppError::new(format!("Refusing to delete {}: {why}", target.display())))
    };
    if organization_id.trim().is_empty() {
        return refuse("no vault id was given");
    }
    let meta = match std::fs::symlink_metadata(target) {
        Ok(m) => m,
        Err(_) => return refuse("the folder doesn't exist"),
    };
    if meta.file_type().is_symlink() {
        return refuse("it is a link, not the vault folder itself");
    }
    if !meta.is_dir() {
        return refuse("it isn't a folder");
    }
    let canon = match std::fs::canonicalize(target) {
        Ok(p) => p,
        Err(_) => return refuse("its location can't be resolved"),
    };
    if canon.parent().is_none() {
        return refuse("it is a filesystem root");
    }
    if let Some(home) = home {
        let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
        if home.starts_with(&canon) {
            return refuse("it is your home folder or contains it");
        }
    }
    if let Some(root) = vaults_root {
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        if root.starts_with(&canon) {
            return refuse("it is the vaults folder or contains it");
        }
    }
    let stamp = std::fs::File::open(canon.join(".context").join("config.json"))
        .ok()
        .and_then(|f| serde_json::from_reader::<_, VaultStamp>(std::io::BufReader::new(f)).ok());
    match stamp.and_then(|s| s.organization_id) {
        Some(id) if id == organization_id => Ok(canon),
        Some(_) => refuse("it is stamped with a different vault"),
        None => refuse("it carries no vault stamp"),
    }
}

/// Create a brand-new empty vault folder `<parent>/<name>` and open it. A name
/// whose folder is taken gets a numeric suffix (see `free_vault_dir`) rather
/// than an error — duplicate vault names are allowed.
#[tauri::command]
pub async fn create_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    parent: String,
    name: String,
) -> AppResult<VaultInfo> {
    let name = name.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
    {
        return Err(AppError::new("invalid vault name"));
    }
    let dir = free_vault_dir(Path::new(&parent), name)
        .ok_or_else(|| AppError::new("a folder with that name already exists"))?;
    crate::folder_safety::check_vault_folder(&dir, app.path().home_dir().ok().as_deref())?;
    std::fs::create_dir_all(&dir).map_err(io_ctx("create the folder", &dir))?;
    open_vault_inner(&app, &state, dir)
}

/// `<parent>/<name>`, or the first free `<parent>/<name> 2`, `… 3`, … if that
/// folder is taken. None if every candidate up to 99 exists.
///
/// A vault's identity is its `doc_id`s, never its name, so two vaults may share
/// a display name — including one already on this disk. This used to be a hard
/// error ("a folder with that name already exists"), which made a name someone
/// else had picked (a teammate's vault, an old folder of your own) un-typeable
/// rather than merely un-repeatable as a *folder*. A local vault is named by
/// its folder, so the second "hey" reads "hey 2" — nameable, and renamable
/// from Finder — instead of refusing to be created at all.
fn free_vault_dir(parent: &Path, name: &str) -> Option<PathBuf> {
    let first = parent.join(name);
    if !first.exists() {
        return Some(first);
    }
    (2..100).map(|n| parent.join(format!("{name} {n}"))).find(|d| !d.exists())
}

/// Report whether a folder already looks like a vault (has our `.context/` index
/// or contains markdown notes). The vault picker calls this after "New vault"
/// picks a parent, so it can offer to *open* an existing vault instead of
/// nesting a new empty one inside it.
#[tauri::command(async)]
pub fn is_vault(path: String) -> AppResult<bool> {
    Ok(crate::vault::is_vault(std::path::Path::new(&path)))
}

/// The configured sync server base URL, if the user has set one.
#[tauri::command]
pub async fn get_server_url(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Option<String>> {
    Ok(read_config(&app, &state).server_url)
}

// ---- vaults root + `current` pointer --------------------------------------
//
// A vault (server org) maps 1:1 to a local folder. The app owns one root
// directory; each vault gets a persistent subfolder under it, and switching
// vaults repoints `<root>/current` at the active folder. Folders bound to a
// vault before the root existed keep their original location — the root is
// only where *new* vault folders are created.

/// User-visible name of the default managed-root folder. Layer-1 brand surface
/// (spec: rebrand policy) — the one place the default root folder name is set.
const DEFAULT_ROOT_DIR_NAME: &str = crate::folder_safety::ROOT_DIR_NAME;

/// Default managed root: `<home>/Documents/Baalda Vaults`. Lives under Documents
/// so it's easy to find in the OS file browser (Finder/Explorer both surface
/// Documents in their sidebar) instead of being buried at the top of home.
fn default_vaults_root(app: &AppHandle) -> AppResult<PathBuf> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| AppError::new(format!("Couldn't locate your home folder: {e}")))?;
    Ok(home.join("Documents").join(DEFAULT_ROOT_DIR_NAME))
}

/// Create `root` (refusing an unsafe one) and only then persist it, so a root
/// that could not be created is never remembered. Shared by every root setter.
/// When the root moves, the old root's `current` link is removed and, with a
/// vault open, re-created inside the new root; vault folders stay put.
fn create_and_persist_root(app: &AppHandle, state: &State<AppState>, root: &Path) -> AppResult<()> {
    let home = app.path().home_dir().ok();
    crate::folder_safety::check_vaults_root(root, home.as_deref())?;
    std::fs::create_dir_all(root)
        .map_err(|e| crate::folder_safety::root_create_error(&e, root, home.as_deref()))?;
    let mut cfg = read_config(app, state);
    let old = cfg.vaults_root.clone().map(PathBuf::from);
    cfg.vaults_root = Some(root.to_string_lossy().to_string());
    write_config(app, state, &cfg)?;
    if let Some(old) = old.filter(|o| o.as_path() != root) {
        remove_current_link(&old);
        let open = state.inner.lock().unwrap().vault.clone();
        if let Some(open) = open {
            repoint_current(root, &open);
        }
    }
    Ok(())
}

/// Pick a root: refuse the top of the disk and folders above home, then nest
/// a dedicated "Baalda Vaults" folder under the pick (unless it is one already
/// or is the current root), create it, persist it, and return it.
fn choose_root(app: &AppHandle, state: &State<AppState>, picked: &Path) -> AppResult<PathBuf> {
    let home = app.path().home_dir().ok();
    crate::folder_safety::check_vaults_root(picked, home.as_deref())?;
    let current = read_config(app, state).vaults_root.map(PathBuf::from);
    let root = crate::folder_safety::nest_vaults_root(picked, current.as_deref());
    create_and_persist_root(app, state, &root)?;
    Ok(root)
}

/// The effective vaults root. With none stored, or a stored one above home,
/// the default is CREATED first and persisted only after that succeeded. A
/// stored root that is not a dedicated folder (home, or its Desktop, Documents
/// or Downloads itself, from an older build) gets a "Baalda Vaults" folder
/// nested under it. A permission refusal under Documents comes back with the
/// `documents_denied` prefix (see `folder_safety::root_create_error`).
#[tauri::command]
pub async fn get_vaults_root(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<String> {
    let home = app.path().home_dir().ok();
    let stored = read_config(&app, &state)
        .vaults_root
        .map(PathBuf::from)
        .filter(|r| crate::folder_safety::vaults_root_refusal(r, home.as_deref()).is_none());
    let root = match stored {
        Some(r) if crate::folder_safety::vault_folder_refusal(&r, home.as_deref()).is_none() => {
            // `Documents\Baalda Vaults` on a default install — a redirected or
            // OneDrive-managed Documents is exactly where this fails (#128).
            std::fs::create_dir_all(&r)
                .map_err(|e| crate::folder_safety::root_create_error(&e, &r, home.as_deref()))?;
            r
        }
        Some(r) => {
            let nested = r.join(DEFAULT_ROOT_DIR_NAME);
            create_and_persist_root(&app, &state, &nested)?;
            nested
        }
        None => {
            let d = default_vaults_root(&app)?;
            create_and_persist_root(&app, &state, &d)?;
            d
        }
    };
    Ok(root.to_string_lossy().to_string())
}

/// Change the managed vaults root (existing vault folders keep their location;
/// only newly created ones land under the new root). Returns the stored root,
/// which is `<path>/Baalda Vaults` unless `path` is already such a folder.
#[tauri::command]
pub async fn set_vaults_root(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<String> {
    Ok(choose_root(&app, &state, Path::new(&path))?.to_string_lossy().to_string())
}

/// Put the vaults root back to `<home>/Documents/Baalda Vaults` (Account
/// Settings → Vaults → Reset to default); returns it.
#[tauri::command]
pub async fn reset_vaults_root(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<String> {
    let d = default_vaults_root(&app)?;
    create_and_persist_root(&app, &state, &d)?;
    Ok(d.to_string_lossy().to_string())
}

/// Native folder picker for the managed vaults root; persists and returns the
/// final (nested) root.
#[tauri::command]
pub async fn pick_vaults_root(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Option<String>> {
    let Some(folder) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = folder
        .into_path()
        .map_err(|e| AppError::new(format!("invalid folder: {e}")))?;
    Ok(Some(choose_root(&app, &state, &path)?.to_string_lossy().to_string()))
}

/// Native folder picker that only returns the chosen path (does NOT open it as
/// a vault). Used to let the user pick the local folder for a vault, which
/// is then opened via `open_vault_in_root`.
#[tauri::command]
pub async fn pick_folder(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<String>> {
    let Some(folder) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let path = folder
        .into_path()
        .map_err(|e| AppError::new(format!("invalid folder: {e}")))?;
    state.host_paths.chosen([&path]);
    Ok(Some(path.to_string_lossy().to_string()))
}

/// Native multi-file picker. Returns the chosen absolute paths, or None if the
/// dialog was cancelled.
#[tauri::command]
pub async fn pick_files(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<Vec<String>>> {
    let Some(files) = app.dialog().file().blocking_pick_files() else {
        return Ok(None);
    };
    let paths: Vec<String> = files
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    state.host_paths.chosen(&paths);
    Ok(Some(paths))
}

/// Native picker for one file of a kind (the saved vault key's .txt).
#[tauri::command]
pub async fn pick_file(
    app: AppHandle,
    state: State<'_, AppState>,
    label: String,
    exts: Vec<String>,
) -> AppResult<Option<String>> {
    let exts: Vec<&str> = exts.iter().map(String::as_str).collect();
    let Some(file) = app.dialog().file().add_filter(&label, &exts).blocking_pick_file() else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|e| AppError::new(format!("invalid path: {e}")))?;
    state.host_paths.chosen([&path]);
    Ok(Some(path.to_string_lossy().to_string()))
}

/// Native save-file dialog (used for single-note export). Returns the chosen
/// absolute path, or None if cancelled.
#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    default_name: String,
) -> AppResult<Option<String>> {
    let Some(file) = app
        .dialog()
        .file()
        .set_file_name(&default_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|e| AppError::new(format!("invalid path: {e}")))?;
    state.host_paths.chosen([&path]);
    Ok(Some(path.to_string_lossy().to_string()))
}

/// Import external files/folders into the vault under `dest` (vault-relative;
/// "" = root). Copies bytes, then indexes any new `.md` notes synchronously so
/// search/backlinks are fresh (the watcher echo also refreshes the sidebar).
///
/// Returns once everything is copied, which for a folder of videos can be hours:
/// `on_progress` hears how far it is, [`stop_import`] ends it, and one that was
/// interrupted goes on with [`resume_imports`].
#[tauri::command]
pub async fn import_paths(
    app: AppHandle,
    dest: String,
    sources: Vec<String>,
    job_id: String,
    on_progress: tauri::ipc::Channel<ImportProgress>,
    expected_epoch: Option<u64>,
) -> AppResult<ImportSummary> {
    // Epoch-pinned: the caller sits behind a native file-picker dialog, the longest
    // await in the app, and `dest` is a path from the tree that was on screen when
    // it opened. Without the pin an import could copy files into a different vault.
    let state = app.state::<AppState>();
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    for source in &sources {
        state.host_paths.check(source)?;
    }
    if !job_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(AppError::new("invalid import id"));
    }
    let list = imports_dir(&app)?.join(format!("{job_id}.json"));
    run_import(app.clone(), job_id, list, on_progress, expected_epoch, move || {
        import_job::Job::plan(&vault, &dest, &sources)
    })
    .await?
    .ok_or_else(|| AppError::new("this import is already running"))
}

/// Go on with the imports of the open vault that a quit or a crash interrupted.
#[tauri::command]
pub async fn resume_imports(
    app: AppHandle,
    job_id: String,
    on_progress: tauri::ipc::Channel<ImportProgress>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<ImportSummary>> {
    let (vault, _) = require_vault_at(&app.state::<AppState>(), expected_epoch)?;
    let mut out = Vec::new();
    for (list, job) in import_job::saved(&imports_dir(&app)?, &vault) {
        let next = move || job;
        let Some(done) = run_import(app.clone(), job_id.clone(), list, on_progress.clone(), expected_epoch, next).await? else {
            continue; // being copied right now
        };
        let over = done.stopped.is_some();
        out.push(done);
        if over {
            break;
        }
    }
    Ok(out)
}

/// Stop an import. What it copied stays.
#[tauri::command]
pub fn stop_import(state: State<'_, AppState>, job_id: String) {
    if let Some(run) = state.imports.lock().unwrap().get(&job_id) {
        run.stop.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

fn imports_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let settings = config_path(app)?;
    Ok(settings.with_file_name("imports"))
}

struct ImportHost {
    app: AppHandle,
    list: PathBuf,
    stop: Arc<std::sync::atomic::AtomicBool>,
    epoch: u64,
    on_progress: tauri::ipc::Channel<ImportProgress>,
    told: std::time::Instant,
    index: Arc<Mutex<Index>>,
}

impl import_job::Host for ImportHost {
    fn stop(&self) -> Option<import_job::Stop> {
        if self.stop.load(std::sync::atomic::Ordering::Relaxed) {
            return Some(import_job::Stop::Cancelled);
        }
        require_vault_at(&self.app.state::<AppState>(), Some(self.epoch))
            .is_err()
            .then_some(import_job::Stop::Paused)
    }
    fn progress(&mut self, p: &ImportProgress) {
        // Many small files a second: the screen needs only a few of them.
        if p.waiting.is_none() && self.told.elapsed() < std::time::Duration::from_millis(200) {
            return;
        }
        self.told = std::time::Instant::now();
        let _ = self.on_progress.send(p.clone());
    }
    fn save(&mut self, job: &import_job::Job) {
        if let Err(e) = import_job::save(&self.list, job) {
            log::warn!("[import] the list could not be saved: {e}");
        }
    }
    fn sums(&mut self, abs: &Path, s: &baalda_core::large_files::LargeFileSums) {
        if let Some(key) = baalda_core::large_files::file_key(abs) {
            if let Err(e) = self.index.lock().unwrap().save_large_file_sums(&key, s) {
                log::warn!("[import] checksums not kept: {e}");
            }
        }
    }
}

async fn run_import(
    app: AppHandle,
    id: String,
    list: PathBuf,
    on_progress: tauri::ipc::Channel<ImportProgress>,
    expected_epoch: Option<u64>,
    job: impl FnOnce() -> import_job::Job + Send + 'static,
) -> AppResult<Option<ImportSummary>> {
    // Hours of disk work: on a thread of its own, never one the app waits on.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (vault, index) = require_vault_at(&state, expected_epoch)?;
        let epoch = expected_epoch.unwrap_or_else(|| state.inner.lock().unwrap().vault_epoch);
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            // Looked at and claimed under one lock: a list is never copied twice at once.
            let mut running = state.imports.lock().unwrap();
            if running.values().any(|r| r.list == list) {
                return Ok(None);
            }
            running.insert(id.clone(), crate::state::ImportRun { stop: stop.clone(), list: list.clone() });
        }
        let mut job = job();
        let summary = job.run(&mut ImportHost {
            app: app.clone(),
            list: list.clone(),
            stop,
            epoch,
            on_progress,
            told: std::time::Instant::now(),
            index: index.clone(),
        });
        state.imports.lock().unwrap().remove(&id);
        if summary.stopped != Some(import_job::Stop::Paused) {
            let _ = std::fs::remove_file(&list);
        } else if let Err(e) = import_job::save(&list, &job) {
            log::warn!("[import] the list could not be saved: {e}");
        }
        // Index every new note under the imported top-level items — collected FIRST,
        // then handed to the index as ONE batch. Indexing them one at a time re-ran a
        // whole-vault link-resolution pass per file, so importing a folder of 1000
        // notes cost 1000 of them (see `Index::index_notes`).
        if summary.stopped != Some(import_job::Stop::Paused) {
            let mut md_paths: Vec<PathBuf> = Vec::new();
            for rel in &summary.imported {
                if let Ok(abs) = vault::resolve_in_vault(&vault, rel) {
                    collect_md_tree(&abs, &mut md_paths);
                }
            }
            let guard = index.lock().unwrap();
            for (path, err) in guard.index_notes(&vault, &md_paths)?.failures {
                eprintln!("[import] index failed for {}: {err}", path.display());
            }
        }
        Ok(Some(summary))
    })
    .await
    .map_err(|e| AppError::new(format!("the import ended early: {e}")))?
}

/// Collect every `.md` file at/under `abs` (best-effort; an unreadable dir is
/// skipped rather than failing the whole import).
fn collect_md_tree(abs: &Path, out: &mut Vec<PathBuf>) {
    if abs.is_dir() {
        if let Ok(entries) = std::fs::read_dir(abs) {
            for entry in entries.flatten() {
                collect_md_tree(&entry.path(), out);
            }
        }
    } else if abs.extension().and_then(|e| e.to_str()) == Some("md") {
        out.push(abs.to_path_buf());
    }
}

/// Export a note, folder subtree, or the whole vault (`rel == ""`) to `dest`.
/// For a directory source, `dest` is a destination directory; for a single
/// file, `dest` is the exact target path from the Save dialog.
#[tauri::command]
pub async fn export_path(
    state: State<'_, AppState>,
    rel: String,
    dest: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    // Epoch-pinned like `import_paths` (same post-dialog window). Exporting the
    // wrong vault's notes to the chosen destination leaks them out of the vault
    // the user actually picked.
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    state.host_paths.check(&dest)?;
    import_export::export_path(&vault, &rel, &dest)
}

/// Open a vault's folder, repoint `<root>/current` at it, then make it the
/// active vault. The folder may live anywhere (a legacy folder bound before the
/// root existed), but `current` always tracks it.
///
/// `create` gates the mkdir: only the paths that deliberately mint a NEW folder
/// (auto-folder on switch, "start empty") pass true. Reopening a REMEMBERED
/// binding must not create — `create_dir_all` here used to silently resurrect a
/// folder the user had moved/renamed in Finder, and the registry then
/// re-materialized the whole vault into the empty ghost (a duplicate copy).
#[tauri::command]
pub async fn open_vault_in_root(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    create: Option<bool>,
) -> AppResult<VaultInfo> {
    let folder = PathBuf::from(&path);
    // Before any mkdir: a picked home folder (or Desktop/Documents/Downloads
    // itself) is refused with a sentence the UI shows as-is.
    crate::folder_safety::check_vault_folder(&folder, app.path().home_dir().ok().as_deref())?;
    if create.unwrap_or(false) {
        // The first thing BOTH vault-setup buttons do ("Open a folder…" reaches
        // here with the folder the user picked, "Start with an empty folder"
        // with one under the vaults root) — so this is the first of the three
        // places #128 could have been failing, and it now says which.
        std::fs::create_dir_all(&folder).map_err(io_ctx("create the folder", &folder))?;
    } else if !folder.is_dir() {
        return Err(AppError::new(format!(
            "Couldn't find the vault folder {path} — it may have been moved, renamed or deleted"
        )));
    }
    if let Some(root) = read_config(&app, &state).vaults_root {
        repoint_current(Path::new(&root), &folder);
    }
    open_vault_inner(&app, &state, folder)
}

/// Forget the launch auto-reopen target (recents are untouched). Called when
/// the user deliberately lands on the welcome screen — closing the vault,
/// signing out, removing the open vault from this device — so a reload or
/// relaunch respects that choice instead of reopening the folder they just
/// left. The next vault open re-arms it (`remember_recent`).
#[tauri::command]
pub async fn clear_last_vault(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    let mut cfg = read_config(&app, &state);
    cfg.last_vault = None;
    write_config(&app, &state, &cfg)
}

/// Does this absolute path exist as a directory? Lets the vault-switch flow tell
/// "bound folder moved/deleted" (rediscover it) from "folder present but failed
/// to open" (surface the error) without attempting the open.
#[tauri::command(async)]
pub fn folder_exists(path: String) -> AppResult<bool> {
    baalda_core::cmd::folder_exists(path)
}


/// The two IDENTITY fields of a folder's `.context/config.json`, read without
/// opening the folder as the active vault (contrast `get_vault_config`, which is
/// epoch-pinned to the open one). This is the discovery probe behind
/// `store.setActiveOrganization`'s rediscovery pass and the launch path's three
/// "which vault does this folder belong to?" checks: it identifies a folder as an
/// existing local copy of a vault so a switch reopens it instead of
/// auto-creating a duplicate under the vaults root.
///
/// Parsed HERE, and streamed rather than slurped, because the rest of that file
/// is the vault's doc-id map: ~1.85 MB on a 6k-note vault, which the launch path
/// used to ship over IPC and JSON-parse in the webview three times over purely to
/// learn one string. `serde` skips the unknown members without allocating them,
/// so this stays a ~60-byte answer no matter how big the map gets.
///
/// Best-effort by design — a missing folder, a non-vault folder, an unreadable or
/// malformed config all answer None, so one bad candidate can't abort a scan.
/// `#[tauri::command(async)]` on a sync fn: it does blocking file I/O, so it runs
/// on Tauri's thread pool instead of the main thread (and unit tests can still
/// call it directly).
#[tauri::command(async)]
pub fn peek_vault_stamp(path: String) -> AppResult<Option<VaultStamp>> {
    baalda_core::cmd::peek_vault_stamp(path)
}

/// Immediate subdirectories of the managed vaults root (absolute paths), for the
/// rediscovery candidate list — auto-created folders may have aged out of the
/// recents list. Skips dotfiles and symlinks (which also excludes `current`).
#[tauri::command]
pub async fn list_vaults_root_dirs(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<Vec<String>> {
    let Some(root) = read_config(&app, &state).vaults_root else {
        return Ok(Vec::new());
    };
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            out.push(entry.path().to_string_lossy().to_string());
        }
    }
    Ok(out)
}

/// Remove `<root>/current` when it is a link (never a real folder of that
/// name). Used when the vaults root moves, so the old root keeps no stale link.
fn remove_current_link(root: &Path) {
    let link = root.join("current");
    if std::fs::symlink_metadata(&link).is_ok_and(|m| m.file_type().is_symlink()) {
        if let Err(e) = std::fs::remove_file(&link) {
            log::warn!("[vault] couldn't remove the old `current` link: {e}");
        }
    }
}

/// Remove the sibling `current` link when it points at `dir` (a vault folder
/// that was just deleted), so the vaults root keeps no dangling link. A link to
/// any other vault, or a real folder named `current`, is left alone.
fn remove_current_link_to(dir: &Path) {
    let Some(root) = dir.parent() else { return };
    let link = root.join("current");
    let is_link = std::fs::symlink_metadata(&link).is_ok_and(|m| m.file_type().is_symlink());
    if !is_link {
        return;
    }
    let points_here = std::fs::read_link(&link).is_ok_and(|t| {
        let t = if t.is_absolute() { t } else { root.join(t) };
        t == dir
    });
    if points_here {
        if let Err(e) = std::fs::remove_file(&link) {
            log::warn!("[vault] couldn't remove the `current` link: {e}");
        }
    }
}

/// Point `<root>/current` at `target`. Best-effort: it never clobbers a real
/// directory squatting the `current` name, and symlink failures are non-fatal
/// (the pointer is a convenience for external tools, not required for sync).
fn repoint_current(root: &Path, target: &Path) {
    let link = root.join("current");
    match std::fs::symlink_metadata(&link) {
        Ok(meta) if meta.file_type().is_symlink() => {
            let _ = std::fs::remove_file(&link);
        }
        Ok(_) => {
            eprintln!("[vault] `current` is not a symlink; leaving it in place");
            return;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            eprintln!("[vault] cannot stat `current`: {e}");
            return;
        }
    }
    #[cfg(unix)]
    if let Err(e) = std::os::unix::fs::symlink(target, &link) {
        eprintln!("[vault] symlink failed: {e}");
    }
    #[cfg(windows)]
    if let Err(e) = std::os::windows::fs::symlink_dir(target, &link) {
        eprintln!("[vault] symlink_dir failed: {e}");
    }
}

/// Raw contents of the open vault's `.context/config.json`, or None if absent.
/// The TS sync layer owns the schema (server vault id + doc-id mapping); Rust is
/// a dumb reader/writer so the registry mapping travels with the vault, not the
/// app profile (spec 03 §5 "store server vault id in .context/config.json").
///
/// `expected_epoch` is the vault epoch the caller pinned (see `check_epoch`).
/// It's a read, but its result is written back to the SAME file, so reading the
/// wrong vault's config is how two vaults' doc maps got merged.
#[tauri::command]
pub async fn get_vault_config(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    baalda_core::cmd::get_vault_config(&state.inner, expected_epoch)
}



/// Overwrite the open vault's `.context/config.json` with `content`.
#[tauri::command]
pub async fn set_vault_config(
    state: State<'_, AppState>,
    content: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    baalda_core::cmd::set_vault_config(&state.inner, content, expected_epoch)
}

/// Raw contents of the open vault's `.context/types.json`, or None if absent.
/// The Properties panel's per-vault type registry (`{version, types:{key:type}}`
/// — the TS layer owns that schema too). A dedicated pair rather than a generic
/// `.context` file API: one more file does not justify a path parameter into a
/// directory CLAUDE.md calls sacred and hidden, which would be a traversal
/// surface for the sake of twenty lines.
///
/// Epoch-pinned like `get_vault_config`, and for the same reason: the result is
/// written back to the SAME file, so reading the wrong vault's registry is how
/// two vaults' types would get merged.
#[tauri::command]
pub async fn get_vault_types(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    read_context_file(&vault, "types.json")
}

/// Replace `.context/types.json`. Atomic + fsync'd like the config beside it:
/// a half-written registry would read as "this vault types nothing" and every
/// property would silently fall back to inference.
#[tauri::command]
pub async fn set_vault_types(
    state: State<'_, AppState>,
    content: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    write_context_file(&vault, "types.json", &content)
}

/// The open vault's `.context/whoami.md` for local AI tools (#423): who is
/// signed in and what they may change. `Some` writes it (atomic), `None`
/// removes it (signed out, or the vault doesn't sync). One fixed file, like
/// `types.json`: no path parameter into `.context`.
#[tauri::command]
pub async fn set_agent_info(
    state: State<'_, AppState>,
    content: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    write_or_remove_agent_info(&vault, content.as_deref())
}

pub(crate) const AGENT_INFO_FILE: &str = "whoami.md";

/// Sign-out: take `.context/whoami.md` out of EVERY vault this app knows
/// (its own recent list), not only the open one, so a vault left earlier in
/// the session doesn't keep naming someone who signed out (#423). The paths
/// come from the app's own config, never from the UI; only a folder that is a
/// vault (has `.context`) is touched, and only that one file. Returns how
/// many files went.
#[tauri::command]
pub async fn clear_agent_info_everywhere(app: AppHandle, state: State<'_, AppState>) -> AppResult<usize> {
    let cfg = read_config(&app, &state);
    let mut paths: Vec<PathBuf> = cfg.recent_vaults.iter().map(|r| PathBuf::from(&r.path)).collect();
    if let Some(p) = cfg.last_vault.as_ref() {
        paths.push(PathBuf::from(p));
    }
    // The open vault is left to its epoch-pinned writer (set_agent_info): a
    // slow disk in this list must never remove a file it just rewrote for
    // whoever signed straight back in.
    let open = require_vault_at(&state, None).ok().map(|(v, _)| same_dir_key(&v));
    paths.retain(|p| Some(same_dir_key(p)) != open);
    Ok(clear_agent_info_in(&paths))
}

fn same_dir_key(p: &std::path::Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

fn clear_agent_info_in(vaults: &[PathBuf]) -> usize {
    let mut removed = 0;
    for v in vaults {
        let file = v.join(".context").join(AGENT_INFO_FILE);
        if !v.join(".context").is_dir() || std::fs::symlink_metadata(&file).is_err() {
            continue;
        }
        if write_or_remove_agent_info(v, None).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn write_or_remove_agent_info(vault: &Path, content: Option<&str>) -> AppResult<()> {
    match content {
        Some(text) => write_context_file(vault, AGENT_INFO_FILE, text),
        None => match std::fs::remove_file(vault.join(".context").join(AGENT_INFO_FILE)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        },
    }
}


/// Frontmatter keys used anywhere in the vault, most-used first. Feeds the
/// Properties panel's name suggestions.
#[tauri::command]
pub async fn list_property_keys(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<crate::index::PropertyKeyCount>> {
    let (_, index) = require_vault_at(&state, expected_epoch)?;
    let keys = index.lock().unwrap().list_property_keys()?;
    Ok(keys)
}

/// Every `#tag` in the vault, most-used first. Feeds the editor's `#`
/// completion. Capped at 500: a picker is a shortlist, and a vault with more
/// distinct tags than that is not one where scrolling to number 501 is the
/// answer.
#[tauri::command]
pub async fn list_tags(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<crate::index::TagCount>> {
    let (_, index) = require_vault_at(&state, expected_epoch)?;
    let tags = index.lock().unwrap().list_tags(500)?;
    Ok(tags)
}

/// One note's stored editor UI state (the folded sections), as opaque JSON the
/// TS layer owns. `None` for a note that has never been folded.
#[tauri::command]
pub async fn get_note_ui_state(
    state: State<'_, AppState>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    let (_, index) = require_vault_at(&state, expected_epoch)?;
    let value = index.lock().unwrap().get_note_ui_state(&doc_id)?;
    Ok(value)
}

/// Replace one note's editor UI state.
#[tauri::command]
pub async fn set_note_ui_state(
    state: State<'_, AppState>,
    doc_id: String,
    ui_state: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (_, index) = require_vault_at(&state, expected_epoch)?;
    index.lock().unwrap().set_note_ui_state(&doc_id, &ui_state)?;
    Ok(())
}

/// Distinct values seen for one frontmatter key (array members flattened).
#[tauri::command]
pub async fn list_property_values(
    state: State<'_, AppState>,
    key: String,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<String>> {
    let (_, index) = require_vault_at(&state, expected_epoch)?;
    let values = index.lock().unwrap().list_property_values(&key, 200)?;
    Ok(values)
}

/// Persist the sync server base URL (app config, next to last_vault).
#[tauri::command]
pub async fn set_server_url(
    app: AppHandle,
    state: State<'_, AppState>,
    url: Option<String>,
) -> AppResult<()> {
    let mut cfg = read_config(&app, &state);
    // Normalize empty string to None so the TS default kicks back in.
    cfg.server_url = url.filter(|s| !s.trim().is_empty());
    write_config(&app, &state, &cfg)
}

// ---- tree + file commands -------------------------------------------------

#[tauri::command]
pub async fn list_tree(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<TreeNode> {
    baalda_core::cmd::list_tree(&state.inner, expected_epoch)
}

// ---- sync rules (#401) ------------------------------------------------------

/// The vault's last-known sync rules (the `.context/sync-rules.json` cache), or
/// `None` when this vault has never been given any.
#[tauri::command]
pub async fn get_sync_rules(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<crate::sync_rules::RulesDoc>> {
    baalda_core::cmd::get_sync_rules(&state.inner, expected_epoch)
}


/// Make `doc` the vault's sync rules: cache it, install it, and re-reconcile
/// the index so excluded notes and files leave it (and lifted ones come back).
///
/// Only INDEX rows move. The CRDT tables, file identities and the sync map's
/// ids are untouched, so nothing is deleted and lifting a rule restores the same
/// notes. The sync layer parks what it held at excluded paths itself.
#[tauri::command]
pub async fn set_sync_rules(
    app: AppHandle,
    state: State<'_, AppState>,
    doc: crate::sync_rules::RulesDoc,
    expected_epoch: Option<u64>,
) -> AppResult<SyncRulesApplied> {
    baalda_core::cmd::set_sync_rules(&crate::TauriSink::shared(&app), &state.inner, doc, expected_epoch)
}

/// The vault's `.baaldaignore` (#401): the on-disk face of its sync rules,
/// or `None` when there is no such file (or it is not a plain file).
#[tauri::command]
pub async fn read_rules_file(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    baalda_core::cmd::read_rules_file(&state.inner, expected_epoch)
}

/// Write the vault's `.baaldaignore` when its text differs. Returns whether it
/// wrote. The watcher's echo of this write is answered by comparing texts.
#[tauri::command]
pub async fn write_rules_file(
    state: State<'_, AppState>,
    text: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::write_rules_file(&state.inner, text, expected_epoch)
}

/// Lazy sidebar loading: return only one directory's immediate children.
/// `path` is the vault-relative dir ("" = root). Sub-dirs come back as
/// expandable-but-unloaded folders (empty `children`); the UI fetches deeper
/// levels on expand. Keeps vault switching O(entries) instead of O(all notes).
#[tauri::command]
pub async fn list_children(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<TreeNode>> {
    baalda_core::cmd::list_children(&state.inner, path, expected_epoch)
}

#[tauri::command]
pub async fn read_note(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    baalda_core::cmd::read_note(&state.inner, path, expected_epoch)
}

/// Does a note file exist on disk right now?
///
/// A DISK question, unlike `get_note_meta`, which answers from the index. The
/// sync layer re-asks it before propagating a disk-observed delete to the server:
/// the watcher's report is up to 2.5 s old by then, and in that window an editor's
/// unlink-and-rewrite save, a `git checkout`, or a re-created file all put the
/// note back. `read_note` failing is the blunt instrument this replaces — it
/// cannot tell "gone" from "unreadable", and it reads the whole file to find out.
#[tauri::command]
pub async fn note_exists(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::note_exists(&state.inner, path, expected_epoch)
}

/// Is the open vault's root folder still a folder? `"dir"`, `"missing"`, or
/// `"not-dir"` (a file now sits where the folder was).
///
/// The sync layer asks before every structural pass and on every watcher batch
/// (#221): a vault root renamed, moved or unmounted while the app is open leaves
/// the watcher on a dead path, and any pull or delete drain that ran against it
/// would re-create the old folder from the server or read the whole vault as
/// deleted. Follows links, like the watcher's own root check — a vault opened
/// through a linked folder is still a vault while the link resolves.
#[tauri::command]
pub async fn vault_root_state(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    baalda_core::cmd::vault_root_state(&state.inner, expected_epoch)
}


/// Save a recovery copy of local text that could not be synced
/// (see `notefile::write_trash_copy`). The file itself is already gone.
#[tauri::command]
pub async fn write_trash_copy(
    state: State<'_, AppState>,
    path: String,
    stamp: String,
    content: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    notefile::write_trash_copy(&vault, &path, &stamp, &content)
}

/// Copy a local binary into `.context/trash/<stamp>/…` before the blob mirror
/// replaces it with the server's version (see `notefile::copy_to_trash`).
#[tauri::command]
pub async fn copy_to_trash(
    state: State<'_, AppState>,
    path: String,
    stamp: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    notefile::copy_to_trash(&vault, &path, &stamp)
}

/// Re-key the index row at `path` to `doc_id` after an out-of-app rename (see
/// `Index::rebind_note_id`). Returns false when there is no row there, or when
/// the id already belongs to another path.
#[tauri::command]
pub async fn rebind_note_id(
    state: State<'_, AppState>,
    path: String,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::rebind_note_id(&state.inner, path, doc_id, expected_epoch)
}

/// The sync layer's fork heal: key the note at `path` by `doc_id`
/// (`Index::heal_note_id`). False when refused.
#[tauri::command]
pub async fn heal_note_id(
    state: State<'_, AppState>,
    path: String,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::heal_note_id(&state.inner, path, doc_id, expected_epoch)
}

#[tauri::command]
pub async fn write_note(
    state: State<'_, AppState>,
    path: String,
    content: String,
    expected_epoch: Option<u64>,
    doc_id: Option<String>,
    expected_sha: Option<String>,
) -> AppResult<&'static str> {
    baalda_core::cmd::write_note(&state.inner, path, content, expected_epoch, doc_id, expected_sha)
}

/// The doc's recorded disk base (sha256 of the bytes last synced between its
/// file and its CRDT), or `None` when this device never recorded one.
#[tauri::command]
pub async fn get_disk_base(
    state: State<'_, AppState>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    baalda_core::cmd::get_disk_base(&state.inner, doc_id, expected_epoch)
}



/// The mapped notes whose file changed since this device last agreed with
/// the CRDT on it (#284): `notes.sha256` (refreshed by the open-time rebuild)
/// versus `yjs_disk_base`. Used at launch to push closed-app edits.
#[tauri::command]
pub async fn list_disk_drift(
    state: State<'_, AppState>,
    entries: Vec<DriftEntry>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<DiskDrift>> {
    baalda_core::cmd::list_disk_drift(&state.inner, entries, expected_epoch)
}


/// Disk bases of these docs plus every indexed file's hash (folder swaps).
#[tauri::command]
pub async fn content_evidence(
    state: State<'_, AppState>,
    doc_ids: Vec<String>,
    expected_epoch: Option<u64>,
) -> AppResult<ContentEvidence> {
    baalda_core::cmd::content_evidence(&state.inner, doc_ids, expected_epoch)
}

/// Trade index ids between paths (two folders swapped): see `Index::swap_note_ids`.
#[tauri::command]
pub async fn swap_note_ids(
    state: State<'_, AppState>,
    entries: Vec<DriftEntry>,
    expected_epoch: Option<u64>,
) -> AppResult<usize> {
    baalda_core::cmd::swap_note_ids(&state.inner, entries, expected_epoch)
}

/// Record a doc's disk base after the bridge read a file INTO the doc.
#[tauri::command]
pub async fn set_disk_base(
    state: State<'_, AppState>,
    doc_id: String,
    sha256: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    baalda_core::cmd::set_disk_base(&state.inner, doc_id, sha256, expected_epoch)
}

/// Create a note only if it doesn't exist yet; returns true when it was created.
/// Used by the registry to materialize server-only notes without ever being able
/// to overwrite local content — see `notefile::write_note_if_missing`.
#[tauri::command]
pub async fn write_note_if_missing(
    state: State<'_, AppState>,
    path: String,
    content: String,
    expected_epoch: Option<u64>,
    doc_id: Option<String>,
) -> AppResult<bool> {
    baalda_core::cmd::write_note_if_missing(&state.inner, path, content, expected_epoch, doc_id)
}

#[tauri::command]
pub async fn create_note(
    state: State<'_, AppState>,
    parent: String,
    name: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    let (vault, index) = require_vault_at(&state, expected_epoch)?;
    let rel = notefile::create_note(&vault, &parent, &name)?;
    let abs = vault::resolve_in_vault(&vault, &rel)?;
    index.lock().unwrap().index_note(&vault, &abs)?;
    Ok(rel)
}

#[tauri::command]
pub async fn create_folder(
    state: State<'_, AppState>,
    parent: String,
    name: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    notefile::create_folder(&vault, &parent, &name)
}

#[tauri::command]
pub async fn rename_path(
    state: State<'_, AppState>,
    from: String,
    to: String,
    expected_epoch: Option<u64>,
    allow_excluded_target: Option<bool>,
    defer_links: Option<bool>,
) -> AppResult<String> {
    baalda_core::cmd::rename_path(&state.inner, from, to, expected_epoch, allow_excluded_target, defer_links)
}

/// The one link pass a run of `rename_path { deferLinks: true }` owes. Cheap
/// when nothing is owed. True when a pass ran.
#[tauri::command]
pub async fn flush_deferred_links(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::flush_deferred_links(&state.inner, expected_epoch)
}

/// sha256 of every surfaced file at or under these EXCLUDED paths (#401),
/// capped at 5000 files. The delete drain pairs a note or binary that vanished
/// with one of these to tell "moved into a folder that doesn't sync" (park it)
/// from a delete. Paths that are not excluded, gone, or links are skipped.
#[tauri::command]
pub async fn excluded_hashes(
    state: State<'_, AppState>,
    paths: Vec<String>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<ExcludedHash>> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    tauri::async_runtime::spawn_blocking(move || Ok(excluded_hashes_impl(&vault, &paths)))
        .await
        .map_err(|e| AppError::new(e.to_string()))?
}

/// Idempotent folder create, for reconciliation (see `notefile::ensure_folder`).
#[tauri::command]
pub async fn ensure_folder(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::ensure_folder(&state.inner, path, expected_epoch)
}

/// Legacy helper: move a note into the vault's recovery area.
#[tauri::command]
pub async fn trash_note(
    state: State<'_, AppState>,
    path: String,
    stamp: String,
    expected_epoch: Option<u64>,
) -> AppResult<String> {
    // Epoch-pinned for the same reason as `delete_path`, and it matters as much:
    // this is driven by a debounced registry pull that can outlive a vault switch.
    let (vault, index) = require_vault_at(&state, expected_epoch)?;
    let abs = vault::resolve_in_vault(&vault, &path)?;
    let dest = notefile::trash_note(&vault, &path, &stamp)?;
    // Drop the index row rather than renaming it: the doc_id has to be RELEASED so
    // a file later recreated at this path is indexed as new, instead of reviving a
    // soft-deleted server row as an unsyncable ghost. (Renaming the row would also
    // leave a phantom `.context/...` path in FTS results.)
    index.lock().unwrap().remove_note(&vault, &abs)?;
    Ok(dest)
}

/// Remove a folder the server has deleted — but only when it is empty by now
/// (its notes leave via their own tombstones first). Returns whether it was
/// removed; a folder still holding anything stays on disk, which is the safe
/// direction (see `notefile::delete_folder_if_empty`).
#[tauri::command]
pub async fn delete_folder_if_empty(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
    allow_excluded: Option<bool>,
) -> AppResult<bool> {
    baalda_core::cmd::delete_folder_if_empty(&state.inner, path, expected_epoch, allow_excluded)
}

/// Delete a single FILE, refusing a directory (`notefile::delete_file`).
///
/// The inbound reconciler's removal for a REVOKED note, which is the one delete
/// in the app that leaves no recoverable copy. Separate from `delete_path` so
/// that path's deliberate recursion stays reachable only from the sidebar, where
/// the user picked the folder themselves.
#[tauri::command]
pub async fn delete_file(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    baalda_core::cmd::delete_file(&state.inner, path, expected_epoch)
}




#[cfg(test)]
fn remove_inbound_file(vault: &Path, index: &Mutex<Index>, item: &InboundRemoval) -> AppResult<()> {
    let outcomes = remove_inbound_files(vault, index, vec![InboundRemoval {
        path: item.path.clone(), doc_id: item.doc_id.clone(), if_at_base_of: item.if_at_base_of.clone(),
    }], false, || Ok(()))?;
    if let Some(error) = &outcomes[0].error {
        return Err(AppError::new(error));
    }
    Ok(())
}

#[tauri::command(async)]
pub fn delete_files_batch(
    state: State<'_, AppState>,
    items: Vec<InboundRemoval>,
    expected_epoch: Option<u64>,
    allow_excluded: Option<bool>,
) -> AppResult<Vec<InboundRemovalOutcome>> {
    baalda_core::cmd::delete_files_batch(&state.inner, items, expected_epoch, allow_excluded)
}


#[tauri::command]
pub async fn delete_path(
    state: State<'_, AppState>,
    path: String,
    expected_epoch: Option<u64>,
    defer_links: Option<bool>,
) -> AppResult<()> {
    baalda_core::cmd::delete_path(&state.inner, path, expected_epoch, defer_links)
}

// ---- query commands -------------------------------------------------------

/// Search the vault: notes AND the tree binaries whose text was extracted, as
/// one ranked list. The command keeps its name (it is the front-end's
/// `ipc.searchNotes`) but the answer has covered both tiers since PR3 — see
/// `Index::search_all` for the merge rule.
#[tauri::command]
pub async fn search_notes(
    state: State<'_, AppState>,
    query: String,
) -> AppResult<Vec<SearchResult>> {
    let (_, index) = require_vault(&state)?;
    let guard = index.lock().unwrap();
    guard.search_all(&query)
}

/// The extracted plain text of one tree binary, by vault-relative path.
///
/// `None` when the path has no `files` row (a note, an attachment, something the
/// walk ignores, or a file the index has not reached yet). The text is a DERIVED
/// cache — never the file, never authoritative — which is exactly what makes it
/// safe for the sync layer to upload as `blob_text` instead of re-extracting the
/// bytes in Node.
#[tauri::command]
pub async fn get_file_text(
    state: State<'_, AppState>,
    path: String,
) -> AppResult<Option<FileText>> {
    baalda_core::cmd::get_file_text(&state.inner, path)
}

/// Every tier-2 `files` row: id, path, ext, kind, size, text status.
///
/// The sync layer's half of the ACL fix — a tree binary is registered on the
/// server under THIS id, so the two sides name one identity and the blob's
/// `doc_id` resolves through `shares` like a note's. One call rather than a
/// `get_file_text` per path: the binary walk asks about every file it found.
#[tauri::command]
pub async fn list_file_rows(state: State<'_, AppState>) -> AppResult<Vec<FileRow>> {
    baalda_core::cmd::list_file_rows(&state.inner)
}

#[tauri::command]
pub async fn get_backlinks(
    state: State<'_, AppState>,
    note_id: String,
) -> AppResult<Vec<Backlink>> {
    let (_, index) = require_vault(&state)?;
    let guard = index.lock().unwrap();
    guard.get_backlinks(&note_id)
}

/// Every resolved edge of the note graph in one call — backs the Graph view so
/// it no longer fires one `get_backlinks` per note.
#[tauri::command]
pub async fn graph_edges(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> AppResult<Vec<GraphEdge>> {
    let (_, index) = require_vault(&state)?;
    let guard = index.lock().unwrap();
    guard.graph_edges_up_to(limit)
}

/// The edges touching the given notes only — the Graph view's per-change delta
/// (#83), so an edit to one note no longer re-reads the whole edge set.
#[tauri::command]
pub async fn graph_edges_for(
    state: State<'_, AppState>,
    note_ids: Vec<String>,
) -> AppResult<Vec<GraphEdge>> {
    let (_, index) = require_vault(&state)?;
    let guard = index.lock().unwrap();
    guard.graph_edges_for(&note_ids)
}

#[tauri::command]
pub async fn get_note_meta(
    state: State<'_, AppState>,
    path: String,
) -> AppResult<Option<NoteMeta>> {
    baalda_core::cmd::get_note_meta(&state.inner, path)
}

#[tauri::command]
pub async fn resolve_wikilink(
    state: State<'_, AppState>,
    name: String,
) -> AppResult<Option<ResolvedLink>> {
    let (_, index) = require_vault(&state)?;
    let guard = index.lock().unwrap();
    guard.resolve_wikilink(&name)
}

#[tauri::command]
pub async fn list_note_titles(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<NoteTitle>> {
    baalda_core::cmd::list_note_titles(&state.inner, expected_epoch)
}

// ---- CRDT persistence commands (Phase 1, spec 02 §4) ----------------------
//
// The TS bridge owns all Yjs semantics; these commands are a thin durable store.
//
// Reads answer with RAW BYTES (`tauri::ipc::Response`), framed by the encoders
// below and decoded by `src/lib/ipcCodec.ts`. They used to answer with
// serde-serialized `Vec<u8>`, i.e. JSON number arrays: the largest doc on the
// vault this was measured against holds 17.7 MB of CRDT, which is ≈62 MB of
// JSON text for the webview to parse before a character of the note is on
// screen, and ~40 docs there are over 1 MB. The frame formats are pinned by
// `encode_yjs_state_round_trips` / `encode_state_vectors_round_trips` here and
// by `src/lib/__tests__/ipcCodec.test.ts` against the same byte fixtures.









/// Append one Yjs update to a doc's log. Takes a raw frame — see `raw_frame`.
///
/// Answers with the row's `yjs_updates.id`: the caller tracks the highest one it
/// has seen and hands it back as `save_yjs_snapshot`'s `upTo`, so a snapshot can
/// only ever truncate the log it actually covers (desktop-audit #4).
///
/// `#[tauri::command(async)]` on a SYNC fn (Tauri's own `sync_threadpool`
/// mode): the body runs to completion before the future is built, so the
/// `Request` borrow never crosses an await, and it still runs off the main
/// thread.
#[tauri::command(async)]
pub fn append_yjs_update(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<i64> {
    baalda_core::cmd::append_yjs_update(&state.inner, &invoke_bytes(request.body())?)
}

#[tauri::command]
pub async fn load_yjs_state(
    state: State<'_, AppState>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<tauri::ipc::Response> {
    baalda_core::cmd::load_yjs_state(&state.inner, doc_id, expected_epoch).map(tauri::ipc::Response::new)
}

/// Write a doc's merged snapshot + state vector. Raw frame: the payload is the
/// snapshot followed by the state vector, split at `snapshotLen`.
///
/// `upTo` is the watermark the log is truncated to; omitting it writes the
/// snapshot and deletes NOTHING.
#[tauri::command(async)]
pub fn save_yjs_snapshot(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<()> {
    baalda_core::cmd::save_yjs_snapshot(&state.inner, &invoke_bytes(request.body())?)
}

/// Persist a batch of per-doc Yjs state vectors (the durable sync manifest).
///
/// Batched on purpose: the vault-wide background feed touches many docs, and one
/// IPC round trip + one SQLite transaction for the batch is what keeps that off
/// the hot path. Epoch-pinned like every other CRDT write — the manifest lives in
/// the vault's own `.context/index.sqlite`.
#[tauri::command(async)]
pub fn save_yjs_state_vectors(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<()> {
    baalda_core::cmd::save_yjs_state_vectors(&state.inner, &invoke_bytes(request.body())?)
}

/// Discard one doc's local CRDT (the local half of an oversized-note repair).
#[tauri::command]
pub async fn clear_yjs_doc(
    state: State<'_, AppState>,
    doc_id: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    baalda_core::cmd::clear_yjs_doc(&state.inner, doc_id, expected_epoch)
}

/// Collect dead CRDT docs, then reclaim the file.
///
/// `live` is the caller's COMPLETE set of doc ids still in use — the TS registry
/// owns that map (`.context/config.json`), which is why this is driven from the
/// UI layer rather than derived here: Rust's `notes.id` and the server's
/// `doc_id` are not guaranteed to be the same value in a vault whose index was
/// built before it was registered, so a Rust-side guess would delete live docs.
///
/// One command rather than two so a caller cannot prune and then skip the
/// vacuum, which is the combination that frees nothing a user can see.
#[tauri::command]
pub async fn prune_yjs_docs(
    state: State<'_, AppState>,
    live: Vec<String>,
    expected_epoch: Option<u64>,
) -> AppResult<YjsPruneReport> {
    baalda_core::cmd::prune_yjs_docs(&state.inner, live, expected_epoch)
}

/// Every state vector this vault holds, for the sync engine's `hello` manifest.
#[tauri::command]
pub async fn list_yjs_state_vectors(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<tauri::ipc::Response> {
    baalda_core::cmd::list_yjs_state_vectors(&state.inner, expected_epoch).map(tauri::ipc::Response::new)
}









/// Apply one bootstrap page. Raw frame: the payload is every entry's
/// `content || snapshot || stateVector`, concatenated in `entries` order —
/// the shape `save_yjs_state_vectors` already uses.
///
/// `#[tauri::command(async)]` on a SYNC fn, like the other framed commands: the
/// body runs to completion before the future is built, so the `Request` borrow
/// never crosses an await, and it still runs off the main thread.
///
/// The index mutex is held across the file writes as well as the transaction.
/// That is deliberate: it keeps the watcher's own index pass from landing
/// between a write and the row that makes it `unchanged`, and a page is bounded
/// (256 docs server-side).
#[tauri::command(async)]
pub fn apply_bootstrap_batch(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<Vec<BootstrapOutcome>> {
    baalda_core::cmd::apply_bootstrap_batch(&state.inner, &invoke_bytes(request.body())?)
}






/// Materialize a batch of server-only notes. Plain JSON — no bytes cross here,
/// these placeholders are empty by construction.
#[tauri::command]
pub async fn materialize_notes_batch(
    state: State<'_, AppState>,
    items: Vec<MaterializeItem>,
    expected_epoch: Option<u64>,
    index_only: Option<bool>,
) -> AppResult<Vec<MaterializeOutcome>> {
    baalda_core::cmd::materialize_notes_batch(&state.inner, items, expected_epoch, index_only)
}

// ---- Attachment I/O (Phase 3 blob store, spec 02 §2) ----------------------
//
// Reads answer with raw bytes (`tauri::ipc::Response`) like the CRDT reads
// above — no framing needed, the whole body is the file. Every path is
// validated to stay inside the vault. These never touch the note/CRDT pipeline.

#[tauri::command]
pub async fn read_binary_file(
    state: State<'_, AppState>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<tauri::ipc::Response> {
    baalda_core::cmd::read_binary_file(&state.inner, rel_path, expected_epoch).map(tauri::ipc::Response::new)
}

/// Whether a `.pdf` holds a real PDF (see `attachments::is_real_pdf`).
#[tauri::command]
pub async fn is_real_pdf(state: State<'_, AppState>, path: String) -> AppResult<bool> {
    baalda_core::cmd::is_real_pdf(&state.inner, path)
}

/// Size + mtime of one vault file, without reading it. The file card prints a
/// size for every non-note format, and a 25 MB video is not worth a round trip
/// through the IPC bridge to learn how big it is.
#[tauri::command]
pub async fn file_stat(
    state: State<'_, AppState>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<FileStat> {
    baalda_core::cmd::file_stat(&state.inner, rel_path, expected_epoch)
}

/// Disk-truth for the binary delete queue — see `attachments::binary_exists`.
#[tauri::command]
pub async fn binary_exists(
    state: State<'_, AppState>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::binary_exists(&state.inner, rel_path, expected_epoch)
}

#[tauri::command(async)]
pub fn write_binary_file(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<()> {
    baalda_core::cmd::write_binary_file(&state.inner, &invoke_bytes(request.body())?)
}

/// Materialize a binary that lives in the TREE — a `.docx` a teammate dropped
/// into `Team/`, arriving on this device as a blob with that rel_path.
///
/// A second command rather than a looser `write_binary_file`: the
/// `attachments/` guard still bounds every write aimed at the hidden store, and
/// this one accepts exactly what the binary walk produces (see
/// `attachments.rs ensure_tree_binary_rel`). Notes are refused here as firmly
/// as `.context/` is — a blob must never be able to overwrite a CRDT note.
#[tauri::command(async)]
pub fn write_tree_binary(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<()> {
    baalda_core::cmd::write_tree_binary(&state.inner, &invoke_bytes(request.body())?)
}

/// The attachment listing the sync diff runs on — path, size and sha256 for
/// every file under `attachments/`.
///
/// Hashes come from the index's `attachment_hashes` cache whenever the file's
/// `(size, mtime)` is unchanged, so a reconcile triggered by an unrelated
/// watcher event costs a `stat` per file instead of re-reading every byte in
/// the store. The lock is taken twice and briefly — read the cache, walk and
/// hash outside it, write back only when something moved — because hashing a
/// large video while holding the index lock would stall every other query.
#[tauri::command]
pub async fn list_attachments(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<AttachmentMeta>> {
    baalda_core::cmd::list_attachments(&state.inner, expected_epoch)
}

/// The same listing over the WHOLE vault: `attachments/` plus every tree binary
/// (a `.docx` in `Team/`, a `.mp4` in `Media/`). This is what the sync diff
/// runs on since tree binaries became `files` rows — `list_attachments` stays
/// for callers that want only the hidden store.
///
/// Same two brief lock takes as `list_attachments`, and the same cache: the
/// binary walk is a superset of the attachment walk, so writing its cache back
/// prunes nothing the other one wants.
#[tauri::command]
pub async fn list_binaries(
    state: State<'_, AppState>,
    defer_from_bytes: Option<u64>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<AttachmentMeta>> {
    baalda_core::cmd::list_binaries(&state.inner, defer_from_bytes, expected_epoch)
}

// Big files, piece by piece: see `baalda_core::large_files`.

#[tauri::command(async)]
pub fn hash_large_file(
    state: State<'_, AppState>,
    rel_path: String,
    part_bytes: u64,
    expected_epoch: Option<u64>,
) -> AppResult<baalda_core::large_files::LargeFileSums> {
    baalda_core::cmd::hash_large_file(&state.inner, rel_path, part_bytes, expected_epoch)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn fetch_large_piece(
    state: State<'_, AppState>,
    url: String,
    headers: Option<HashMap<String, String>>,
    sha256: String,
    size: u64,
    piece_bytes: u64,
    server_url: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<baalda_core::large_files::PieceOutcome> {
    baalda_core::cmd::fetch_large_piece(&state.inner, url, headers, sha256, size, piece_bytes, server_url, expected_epoch).await
}

#[tauri::command(async)]
pub fn finish_large_download(
    state: State<'_, AppState>,
    rel_path: String,
    sha256: String,
    size: u64,
    tree: Option<bool>,
    only_over: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<attachments::DownloadOutcome> {
    baalda_core::cmd::finish_large_download(&state.inner, rel_path, sha256, size, tree, only_over, expected_epoch)
}

#[tauri::command(async)]
pub fn list_partial_downloads(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<baalda_core::large_files::PartialDownload>> {
    baalda_core::cmd::list_partial_downloads(&state.inner, expected_epoch)
}

#[tauri::command(async)]
pub fn drop_partial_download(
    state: State<'_, AppState>,
    sha256: String,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    baalda_core::cmd::drop_partial_download(&state.inner, sha256, expected_epoch)
}

#[tauri::command(async)]
pub fn vault_free_space(state: State<'_, AppState>, expected_epoch: Option<u64>) -> AppResult<Option<u64>> {
    baalda_core::cmd::vault_free_space(&state.inner, expected_epoch)
}

#[tauri::command(async)]
pub fn list_transfer_states(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<(String, String)>> {
    baalda_core::cmd::list_transfer_states(&state.inner, expected_epoch)
}

#[tauri::command(async)]
pub fn set_transfer_state(
    state: State<'_, AppState>,
    key: String,
    value: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    baalda_core::cmd::set_transfer_state(&state.inner, key, value, expected_epoch)
}


/// Stream one attachment (or one multipart part of it) to a presigned URL.
///
/// See `attachments.rs` for why the bytes go through Rust instead of the
/// webview, and why NOTHING here adds an `Authorization` header: the URL
/// carries its own credential, and S3 rejects a request that has both.
#[tauri::command]
pub async fn upload_attachment(
    state: State<'_, AppState>,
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
    baalda_core::cmd::upload_attachment(&state.inner, rel_path, url, method, headers, range, expected_sha256, expected_size, expected_epoch, server_url).await
}

/// Stream a URL into `attachments/<…>`, verifying the sha256 before the rename.
///
/// Epoch-pinned like every other vault-relative write: a download that started
/// before a vault switch must not land in the vault the user moved to.
#[tauri::command]
pub async fn download_attachment(
    state: State<'_, AppState>,
    url: String,
    rel_path: String,
    headers: Option<HashMap<String, String>>,
    expected_sha256: Option<String>,
    tree: Option<bool>,
    expected_epoch: Option<u64>,
    server_url: Option<String>,
    only_over: Option<String>,
) -> AppResult<attachments::DownloadOutcome> {
    baalda_core::cmd::download_attachment(&state.inner, url, rel_path, headers, expected_sha256, tree, expected_epoch, server_url, only_over).await
}

/// Asked before the Word and Excel viewers read a file (`cmd::office_file_viewable`).
#[tauri::command]
pub async fn office_file_viewable(
    state: State<'_, AppState>,
    rel_path: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    baalda_core::cmd::office_file_viewable(&state.inner, rel_path, expected_epoch)
}

/// A one-shot census of the open vault for Vault Settings → Health: what is in
/// it, what the local CRDT store costs, and what is recently touched. See
/// `stats.rs` for the ignore rules and `src/lib/health/types.ts` for the shape.
///
/// Epoch-pinned like `list_note_titles`: the page reports paths and doc_ids, and
/// a census that crossed a vault switch would describe the wrong vault's disk.
/// One walk plus four aggregate queries; it reads no file contents.
#[tauri::command]
pub async fn vault_stats(
    state: State<'_, AppState>,
    live_docs: std::collections::HashMap<String, String>,
    today_start_ms: Option<i64>,
    expected_epoch: Option<u64>,
) -> AppResult<VaultStats> {
    let (vault, index) = require_vault_at(&state, expected_epoch)?;
    let guard = index.lock().unwrap();
    stats::collect(&vault, &guard, &live_docs, today_start_ms)
}

/// The integrity half of the Health page: fifteen checks over the same vault,
/// each with a true count and up to 25 example rows. See `checks.rs` for every
/// rule and `src/lib/health/types.ts` for the shape.
///
/// Epoch-pinned and `live_docs`-taking for the same reasons as `vault_stats`:
/// the results name paths and doc ids, and `orphan-history` uses the registry
/// map so it agrees with what the sweep would actually reclaim.
///
/// Heavier than `vault_stats` — it reads note contents — but bounded: nothing at
/// or above the server's 10 MB cap is read, and embed scanning stops at 2 MB.
#[tauri::command]
pub async fn vault_checks(
    state: State<'_, AppState>,
    live_docs: std::collections::HashMap<String, String>,
    expected_epoch: Option<u64>,
) -> AppResult<VaultChecks> {
    let (vault, index) = require_vault_at(&state, expected_epoch)?;
    let guard = index.lock().unwrap();
    checks::collect(&vault, &guard, &live_docs)
}

/// Delete every recovery copy under `<vault>/.context/trash`.
///
/// The one destructive command that never touches a note: the files it removes
/// are copies the app made of things already deleted, and the directory itself
/// survives so the next delete has somewhere to go. The path is derived from the
/// vault root alone — no caller-supplied component — and a symlinked trash
/// directory is refused rather than followed.
#[tauri::command]
pub async fn empty_trash(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<EmptyTrashReport> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    checks::empty_trash(&vault)
}

/// Re-reconcile the index against the `.md` files on disk — the remedy for the
/// `stale-index` and `unindexed-markdown` checks.
///
/// `Index::rebuild` is incremental and preserves every doc_id (and never touches
/// the CRDT tables), so this is safe to run at any time; it is not a "drop and
/// recreate". Emits `index-ready`, the same event the background rebuild at vault
/// open emits, so titles, backlinks and the graph catch up exactly as they do
/// then. Synchronous on purpose: the caller is a button that shows a spinner, and
/// holding the index lock is what makes "done" mean done.
#[tauri::command]
pub async fn rebuild_index(
    app: AppHandle,
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, index) = require_vault_at(&state, expected_epoch)?;
    let (epoch, queue) = {
        let inner = state.inner.lock().unwrap();
        (
            inner.vault_epoch,
            inner.watcher.as_ref().map(|w| w.extract_queue()),
        )
    };
    let started = std::time::Instant::now();
    let result = {
        let guard = index.lock().unwrap();
        guard.rebuild_report(&vault)
    };
    let ok = result.as_ref().is_ok_and(|r| r.skipped == 0 || r.skipped < r.notes);
    let skipped = result.as_ref().map(|r| r.skipped).unwrap_or(0);
    // Same hand-off as vault open: the rows are reconciled here, the text is
    // extracted on the worker thread.
    if let (Ok(report), Some(queue)) = (&result, queue) {
        queue.enqueue(report.pending.clone());
    }
    let _ = app.emit(
        "index-ready",
        IndexReady {
            path: vault.to_string_lossy().to_string(),
            epoch,
            ok,
            ms: started.elapsed().as_millis() as u64,
            skipped,
        },
    );
    result.map(|_| ())
}

/// Read an arbitrary host file the user just dropped/picked (absolute path).
/// Unlike `read_binary_file` this is NOT vault-scoped — the bytes are on their
/// way into an attachment; the path came from a user drag-drop, not the tree.
#[tauri::command]
pub async fn read_external_file(
    state: State<'_, AppState>,
    path: String,
    max_bytes: Option<u64>,
) -> AppResult<tauri::ipc::Response> {
    state.host_paths.check(&path)?;
    let max = max_bytes.unwrap_or(EXTERNAL_MAX_BYTES).min(EXTERNAL_MAX_BYTES);
    Ok(tauri::ipc::Response::new(read_external_capped(&path, Some(max))?))
}

/// Past any limit the app itself names: nothing larger is ever read whole.
const EXTERNAL_MAX_BYTES: u64 = 1024 * 1024 * 1024;

/// The prefix of the refusal `read_external_file` gives a file over its limit;
/// `ipc.ts readExternalFile` parses the size back out of it.
pub const EXTERNAL_TOO_LARGE: &str = "file too large:";

/// Read a dropped file, refusing one over `max_bytes` from its metadata BEFORE
/// reading it. Reading first and checking after put a multi-gigabyte video
/// whole into this process and then into the webview, only to refuse it.
fn read_external_capped(path: &str, max_bytes: Option<u64>) -> AppResult<Vec<u8>> {
    if let Some(max) = max_bytes {
        let len = std::fs::metadata(path)
            .map_err(|e| AppError::new(format!("read external file failed: {e}")))?
            .len();
        if len > max {
            return Err(AppError::new(format!("{EXTERNAL_TOO_LARGE} {len}")));
        }
    }
    std::fs::read(path).map_err(|e| AppError::new(format!("read external file failed: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::{YjsState, YjsStateVector};
    use baalda_core::host::check_epoch;

    /// Windows won't move a folder with open handles inside it, and the trash
    /// is a move: deleting the open vault has to let go of its index first.
    #[test]
    fn deleting_the_open_vault_lets_go_of_its_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("Fresh");
        let other = tmp.path().join("Other");
        std::fs::create_dir_all(&vault).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let state = AppState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.vault = Some(vault.clone());
            inner.index = Some(Arc::new(Mutex::new(Index::open(&vault).unwrap())));
        }
        // Another vault being deleted leaves the open one alone.
        release_if_open(&state, &other);
        assert!(state.inner.lock().unwrap().index.is_some());
        #[cfg(windows)]
        assert!(std::fs::rename(&vault, tmp.path().join("Moved")).is_err());

        release_if_open(&state, &vault);
        assert!(state.inner.lock().unwrap().vault.is_none());
        std::fs::rename(&vault, tmp.path().join("Moved")).unwrap();
    }

    #[test]
    fn an_external_file_over_its_limit_is_refused_before_it_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, vec![7u8; 2048]).unwrap();
        let p = path.to_str().unwrap();
        let err = read_external_capped(p, Some(1024)).unwrap_err();
        assert_eq!(err.0, format!("{EXTERNAL_TOO_LARGE} 2048"));
        assert_eq!(read_external_capped(p, Some(2048)).unwrap().len(), 2048);
        assert_eq!(read_external_capped(p, None).unwrap().len(), 2048);
    }

    #[test]
    fn trash_retry_succeeds_on_a_later_attempt_without_the_fallback() {
        let mut calls = 0;
        let mut fallback_calls = 0;
        let mut fallback = || { fallback_calls += 1; Ok(()) };
        let out = trash_with_retry(
            3,
            std::time::Duration::ZERO,
            || { calls += 1; if calls < 3 { Err("The Finder is busy".into()) } else { Ok(()) } },
            Some(&mut fallback),
        );
        assert!(out.is_ok());
        assert_eq!(calls, 3);
        assert_eq!(fallback_calls, 0);
    }

    #[test]
    fn trash_retry_falls_back_after_every_attempt_fails() {
        let mut calls = 0;
        let mut fallback_calls = 0;
        let mut fallback = || { fallback_calls += 1; Ok(()) };
        let out = trash_with_retry(
            3,
            std::time::Duration::ZERO,
            || { calls += 1; Err("busy".into()) },
            Some(&mut fallback),
        );
        assert!(out.is_ok());
        assert_eq!(calls, 3);
        assert_eq!(fallback_calls, 1);
    }

    #[test]
    fn trash_retry_reports_the_last_error_when_everything_fails() {
        let mut fallback = || Err::<(), String>("finder failed".into());
        let out = trash_with_retry(2, std::time::Duration::ZERO, || Err("ns failed".into()), Some(&mut fallback));
        assert_eq!(out.unwrap_err(), "finder failed");
        let out = trash_with_retry(2, std::time::Duration::ZERO, || Err("ns failed".into()), None);
        assert_eq!(out.unwrap_err(), "ns failed");
    }

    #[test]
    fn trash_failure_message_is_one_plain_sentence() {
        assert!(!TRASH_FAILED_MESSAGE.contains("Os {"));
        assert!(TRASH_FAILED_MESSAGE.starts_with("Couldn't move the folder to the Trash."));
    }

    #[test]
    fn prune_missing_recents_drops_deleted_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let kept = tmp.path().join("Kept");
        std::fs::create_dir_all(&kept).unwrap();
        let entry = |p: &Path| RecentVault {
            name: "x".into(),
            path: p.display().to_string(),
            opened_at: 0,
        };
        let mut list = vec![entry(&tmp.path().join("Gone")), entry(&kept)];
        assert!(prune_missing_recents(&mut list));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path, kept.display().to_string());
        assert!(!prune_missing_recents(&mut list));
    }

    #[cfg(unix)]
    #[test]
    fn remove_current_link_to_only_drops_a_link_to_the_deleted_vault() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let gone = root.join("Gone");
        let other = root.join("Other");
        std::fs::create_dir_all(&other).unwrap();
        // Points at another vault: kept.
        std::os::unix::fs::symlink(&other, root.join("current")).unwrap();
        remove_current_link_to(&gone);
        assert!(std::fs::symlink_metadata(root.join("current")).is_ok());
        // Points at the deleted vault (now dangling): removed.
        std::fs::remove_file(root.join("current")).unwrap();
        std::os::unix::fs::symlink(&gone, root.join("current")).unwrap();
        remove_current_link_to(&gone);
        assert!(std::fs::symlink_metadata(root.join("current")).is_err());
        // A real folder named `current` is never touched.
        std::fs::create_dir_all(root.join("current")).unwrap();
        remove_current_link_to(&root.join("current"));
        assert!(root.join("current").is_dir());
    }

    #[test]
    fn reset_target_deletes_only_the_open_vault_root() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let root = home.join("Documents").join("Baalda Vaults");
        let vault = root.join("Team");
        std::fs::create_dir_all(vault.join(".context")).unwrap();
        std::fs::write(vault.join("a.md"), "x").unwrap();
        let ok = check_reset_target(&vault, &vault, Some(&root), Some(&home)).unwrap();
        std::fs::remove_dir_all(&ok).unwrap();
        assert!(!vault.exists());
        assert!(root.is_dir(), "the vaults root survives");
    }

    #[test]
    fn reset_target_refusals() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let root = home.join("Documents").join("Baalda Vaults");
        let vault = root.join("Team");
        let other = root.join("Other");
        std::fs::create_dir_all(vault.join(".context")).unwrap();
        std::fs::create_dir_all(other.join(".context")).unwrap();
        let no_ctx = tmp.path().join("plain");
        std::fs::create_dir_all(&no_ctx).unwrap();
        let err = |t: &Path, open: &Path| {
            check_reset_target(t, open, Some(&root), Some(&home)).unwrap_err().to_string()
        };
        // Missing.
        assert!(err(&tmp.path().join("nope"), &vault).contains("doesn't exist"));
        // Not the open vault.
        assert!(err(&other, &vault).contains("isn't the vault that is open"));
        // A symlink to the open vault.
        #[cfg(unix)]
        {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(&vault, &link).unwrap();
            assert!(err(&link, &vault).contains("link"));
        }
        // A file.
        let file = tmp.path().join("f.txt");
        std::fs::write(&file, "x").unwrap();
        assert!(err(&file, &file).contains("isn't a folder"));
        // Filesystem root.
        assert!(err(Path::new("/"), Path::new("/")).contains("filesystem root"));
        // Home.
        std::fs::create_dir_all(home.join(".context")).unwrap();
        assert!(err(&home, &home).contains("home folder"));
        // The vaults root itself, and an ancestor of it.
        std::fs::create_dir_all(root.join(".context")).unwrap();
        assert!(err(&root, &root).contains("vaults folder"));
        let docs = home.join("Documents");
        std::fs::create_dir_all(docs.join(".context")).unwrap();
        assert!(err(&docs, &docs).contains("vaults folder"));
        // No `.context`.
        assert!(err(&no_ctx, &no_ctx).contains(".context"));
        // Nothing was deleted by any refusal.
        assert!(vault.is_dir() && other.is_dir() && root.is_dir() && no_ctx.is_dir());
    }

    #[test]
    fn vault_root_state_reports_a_vanished_or_replaced_root() {
        let tmp = tempfile::tempdir().unwrap();
        let v = tmp.path().join("vault");
        std::fs::create_dir(&v).unwrap();
        assert_eq!(vault_root_state_of(&v), "dir");
        std::fs::rename(&v, tmp.path().join("moved")).unwrap();
        assert_eq!(vault_root_state_of(&v), "missing");
        std::fs::write(&v, "x").unwrap();
        assert_eq!(vault_root_state_of(&v), "not-dir");
        #[cfg(unix)]
        {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(tmp.path().join("moved"), &link).unwrap();
            assert_eq!(vault_root_state_of(&link), "dir", "a linked root is still a vault");
        }
    }

    #[test]
    fn inbound_batch_file_removal_preserves_directories_and_metadata() {
        let tmp = tempfile::tempdir().unwrap();
        let index = Mutex::new(Index::open_in_memory().unwrap());
        std::fs::create_dir(tmp.path().join("Docs")).unwrap();
        std::fs::create_dir(tmp.path().join(".context")).unwrap();
        std::fs::write(tmp.path().join("Docs/n.md"), "note").unwrap();
        std::fs::write(tmp.path().join(".context/config.json"), "{}").unwrap();
        index.lock().unwrap().append_yjs_update("d1", &[1]).unwrap();
        for path in ["Docs", ".context/config.json", "../outside.md"] {
            assert!(remove_inbound_file(tmp.path(), &index, &InboundRemoval {
                path: path.into(), doc_id: Some("d1".into()), if_at_base_of: None,
            }).is_err());
        }
        assert!(tmp.path().join("Docs/n.md").exists());
        assert!(tmp.path().join(".context/config.json").exists());
        assert_eq!(index.lock().unwrap().load_yjs_state("d1").unwrap().update_count, 1);
        remove_inbound_file(tmp.path(), &index, &InboundRemoval {
            path: "Docs/n.md".into(), doc_id: Some("d1".into()), if_at_base_of: None,
        }).unwrap();
        assert!(!tmp.path().join("Docs/n.md").exists());
        assert!(tmp.path().join("Docs").exists());
        assert_eq!(index.lock().unwrap().load_yjs_state("d1").unwrap().update_count, 0);
    }

    #[test]
    fn inbound_removal_at_base_keeps_a_file_saved_since_it_last_synced() {
        let tmp = tempfile::tempdir().unwrap();
        let index = Mutex::new(Index::open_in_memory().unwrap());
        std::fs::create_dir(tmp.path().join("Docs")).unwrap();
        std::fs::write(tmp.path().join("Docs/n.md"), "synced").unwrap();
        index.lock().unwrap().set_disk_base("d1", &notefile::sha256_hex("synced")).unwrap();
        index.lock().unwrap().append_yjs_update("d1", &[1]).unwrap();
        // Saved moments before the access change: kept, CRDT untouched.
        std::fs::write(tmp.path().join("Docs/n.md"), "synced\nan edit\n").unwrap();
        let err = remove_inbound_file(tmp.path(), &index, &InboundRemoval {
            path: "Docs/n.md".into(), doc_id: Some("d1".into()), if_at_base_of: Some("d1".into()),
        }).unwrap_err();
        assert_eq!(err.to_string(), CHANGED_ON_DISK);
        assert!(tmp.path().join("Docs/n.md").exists());
        assert_eq!(index.lock().unwrap().load_yjs_state("d1").unwrap().update_count, 1);
        // Back at its base: removed as before.
        std::fs::write(tmp.path().join("Docs/n.md"), "synced").unwrap();
        remove_inbound_file(tmp.path(), &index, &InboundRemoval {
            path: "Docs/n.md".into(), doc_id: Some("d1".into()), if_at_base_of: Some("d1".into()),
        }).unwrap();
        assert!(!tmp.path().join("Docs/n.md").exists());
        // No recorded base: no check.
        std::fs::write(tmp.path().join("Docs/m.md"), "anything").unwrap();
        remove_inbound_file(tmp.path(), &index, &InboundRemoval {
            path: "Docs/m.md".into(), doc_id: None, if_at_base_of: Some("d2".into()),
        }).unwrap();
        assert!(!tmp.path().join("Docs/m.md").exists());
    }


    /// The decision behind `config_path`'s fallback (#128). `config_path` itself
    /// needs an `AppHandle`, so the part that is actually testable is the probe:
    /// it must accept a directory it can create AND write in, and reject one it
    /// cannot — otherwise the fallback either never fires or always does.
    #[test]
    fn prepare_config_dir_accepts_a_writable_directory() {
        let tmp = tempfile::tempdir().unwrap();
        // Nested, because `app_config_dir()` on a fresh install does not exist yet.
        let dir = tmp.path().join("com.baalda.context");
        prepare_config_dir(&dir).expect("a fresh writable dir must be usable");
        assert!(dir.is_dir());
        // The probe cleans up after itself — a `.write-test` left behind would
        // sit next to the user's settings forever.
        assert!(!dir.join(".write-test").exists());
    }

    #[test]
    fn prepare_config_dir_rejects_a_path_blocked_by_a_file() {
        // A FILE where the directory should be is the one unusable-path case
        // that behaves the same on every platform (making a directory
        // unwritable needs chmod, which is a no-op for root and absent on
        // Windows — so that case is deliberately not tested here).
        let tmp = tempfile::tempdir().unwrap();
        let blocked = tmp.path().join("not-a-dir");
        std::fs::write(&blocked, b"x").unwrap();
        let err = prepare_config_dir(&blocked).unwrap_err().to_string();
        // The whole point of the change: the message names the operation AND
        // the path, so support can tell it from the other two os-error-2 sites.
        assert!(err.starts_with("Couldn't create the settings folder "), "{err}");
        assert!(err.contains("not-a-dir"), "{err}");
    }

    /// A vault opened at a filesystem/drive root has no `file_name`; its label
    /// must fall back to the path itself, never the anonymous "vault".
    #[test]
    fn vault_info_names_filesystem_roots() {
        // Ordinary folder: the folder's own name.
        let v = vault_info(Path::new("/home/me/Notes"), 1);
        assert_eq!(v.name, "Notes");
        // Unix root: nothing to trim — keep the path.
        let v = vault_info(Path::new("/"), 1);
        assert_eq!(v.name, "/");
        // Windows drive root (verbatim string, host-independent): trailing
        // separator trimmed so the label reads "D:".
        assert_eq!(root_label("D:\\"), "D:");
        assert_eq!(root_label("/"), "/");
    }

    /// Membership ended: what the vault synced goes, what a rule kept local stays.
    #[test]
    fn departed_removal_keeps_what_never_synced() {
        let dir = tempfile::tempdir().unwrap();
        let v = dir.path().join("team");
        let w = |rel: &str| {
            let p = v.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        };
        std::fs::create_dir_all(v.join(".context")).unwrap();
        std::fs::write(
            v.join(".context/config.json"),
            r#"{"organizationId":"org-1","docs":{"Notes/a.md":"d1","projects/app/context.md":"d2"},
                "files":{"projects/app/node_modules/x/index.js":"f9"},
                "parked":{"docs":{"d3":"projects/app/code/synced-before-the-rule.md"}}}"#,
        )
        .unwrap();
        std::fs::write(
            v.join(".context/sync-rules.json"),
            r#"{"patterns":"/projects/app/code/\n","types":{},"folders":{}}"#,
        )
        .unwrap();
        w("Notes/a.md");
        w("Notes/.DS_Store");
        w("attachments/abc.png");
        w("projects/app/context.md");
        w("projects/app/code/main.py");
        w("projects/app/code/synced-before-the-rule.md");
        w("projects/app/node_modules/y/local-only.js");
        w("projects/app/code/.git/HEAD");
        w("projects/app/.git/config");
        w("projects/app/node_modules/x/index.js");
        w(".obsidian/app.json");
        w("tools/setup.exe");
        w(".baaldaignore");
        let kept = remove_departed_contents(&v).unwrap();
        // Synced content and the CRDT store are gone, and the emptied folder too.
        // Synced content, what the vault registered anywhere (a parked note under
        // the rule, a file the team synced before build folders were hidden),
        // and the CRDT store are gone.
        for gone in [
            "Notes",
            "attachments",
            "projects/app/context.md",
            "projects/app/code/synced-before-the-rule.md",
            "projects/app/node_modules/x",
            ".baaldaignore",
            ".context",
        ] {
            assert!(!v.join(gone).exists(), "{gone} should be removed");
        }
        // Never registered and never syncable: existed only here, kept.
        for stays in [
            "projects/app/code/main.py",
            "projects/app/code/.git/HEAD",
            "projects/app/.git/config",
            "projects/app/node_modules/y/local-only.js",
            ".obsidian/app.json",
            "tools/setup.exe",
        ] {
            assert!(v.join(stays).exists(), "{stays} should be kept");
        }
        assert!(kept > 0);
        assert!(v.exists(), "the folder stays while it holds kept work");

        // A vault holding only synced content leaves nothing behind.
        let v2 = dir.path().join("plain");
        std::fs::create_dir_all(v2.join(".context")).unwrap();
        std::fs::write(v2.join(".context/config.json"), "{}").unwrap();
        std::fs::create_dir_all(v2.join("A")).unwrap();
        std::fs::write(v2.join("A/n.md"), "x").unwrap();
        std::fs::write(v2.join(".baaldaignore"), "/build/\n").unwrap();
        assert_eq!(remove_departed_contents(&v2).unwrap(), 0);
        assert!(!v2.exists());
    }

    /// Membership-loss deletion is permanent, so its target checks are strict.
    #[test]
    fn departed_target_requires_matching_stamp_and_refuses_links_and_roots() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("vaults");
        let vault = root.join("team");
        std::fs::create_dir_all(vault.join(".context")).unwrap();
        std::fs::write(
            vault.join(".context").join("config.json"),
            r#"{"organizationId":"org-1","serverVaultId":"col-1"}"#,
        )
        .unwrap();
        // Matching stamp: allowed.
        assert!(check_departed_target(&vault, "org-1", Some(&root), None).is_ok());
        // Another vault's id: refused.
        assert!(check_departed_target(&vault, "org-2", Some(&root), None).is_err());
        // Empty id: refused.
        assert!(check_departed_target(&vault, "", Some(&root), None).is_err());
        // The vaults root itself (and anything containing it): refused.
        assert!(check_departed_target(&root, "org-1", Some(&root), None).is_err());
        // Home or a folder containing home: refused.
        assert!(check_departed_target(&vault, "org-1", Some(&root), Some(&vault.join(".context"))).is_err());
        // No stamp: refused.
        let bare = root.join("bare");
        std::fs::create_dir_all(bare.join(".context")).unwrap();
        assert!(check_departed_target(&bare, "org-1", Some(&root), None).is_err());
        // Missing folder: refused.
        assert!(check_departed_target(&root.join("nope"), "org-1", Some(&root), None).is_err());
        // A link to the vault: refused.
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&vault, &link).unwrap();
            assert!(check_departed_target(&link, "org-1", Some(&root), None).is_err());
        }
    }

    /// The rediscovery/launch probe must identify a vault folder without opening
    /// it, must return only the identity fields (never the doc map beside them),
    /// and must answer None — never an error — for everything that isn't a vault
    /// folder: a scan over recents can't have one bad candidate abort the pass.
    #[test]
    fn peek_vault_stamp_reads_identity_without_opening() {
        let dir = tempfile::tempdir().unwrap();

        // A stamped config, with a doc map beside the identity fields (the real
        // shape — on a big vault that map is megabytes). Only the two fields
        // come back.
        let vault = dir.path().join("my-vault");
        std::fs::create_dir_all(vault.join(".context")).unwrap();
        std::fs::write(
            vault.join(".context").join("config.json"),
            r#"{"organizationId":"org-1","serverVaultId":"col-1","docs":{"a.md":"d1"},"pushed":["d1"]}"#,
        )
        .unwrap();
        let got = peek_vault_stamp(vault.to_string_lossy().to_string())
            .unwrap()
            .expect("stamped config");
        assert_eq!(got.organization_id.as_deref(), Some("org-1"));
        assert_eq!(got.server_vault_id.as_deref(), Some("col-1"));

        // A legacy (pre-stamp) config: the collection id alone, which is what
        // heals such a folder in place. Some(stamp) with a None org, NOT None —
        // the caller distinguishes "not a vault" from "vault, org unknown".
        let legacy = dir.path().join("legacy");
        std::fs::create_dir_all(legacy.join(".context")).unwrap();
        std::fs::write(
            legacy.join(".context").join("config.json"),
            r#"{"serverVaultId":"col-9"}"#,
        )
        .unwrap();
        let got = peek_vault_stamp(legacy.to_string_lossy().to_string())
            .unwrap()
            .expect("legacy config");
        assert_eq!(got.organization_id, None);
        assert_eq!(got.server_vault_id.as_deref(), Some("col-9"));

        // Malformed JSON: None, not an error.
        let broken = dir.path().join("broken");
        std::fs::create_dir_all(broken.join(".context")).unwrap();
        std::fs::write(broken.join(".context").join("config.json"), "{not json").unwrap();
        assert!(peek_vault_stamp(broken.to_string_lossy().to_string())
            .unwrap()
            .is_none());

        // A plain folder (no .context): None.
        let plain = dir.path().join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        assert!(peek_vault_stamp(plain.to_string_lossy().to_string())
            .unwrap()
            .is_none());

        // A path that doesn't exist / isn't a directory: None, not an error.
        let missing = dir.path().join("gone");
        assert!(peek_vault_stamp(missing.to_string_lossy().to_string())
            .unwrap()
            .is_none());
        let file = dir.path().join("note.md");
        std::fs::write(&file, "x").unwrap();
        assert!(peek_vault_stamp(file.to_string_lossy().to_string())
            .unwrap()
            .is_none());
    }

    /// The `ipcCodec.ts` `frame` encoder, in Rust, for the inbound tests.
    fn frame(meta: serde_json::Value, payload: &[u8]) -> Vec<u8> {
        let meta = serde_json::to_vec(&meta).unwrap();
        let mut out = Vec::with_capacity(4 + meta.len() + payload.len());
        out.extend_from_slice(&(meta.len() as u32).to_le_bytes());
        out.extend_from_slice(&meta);
        out.extend_from_slice(payload);
        out
    }

    #[derive(Deserialize, Debug, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct TestMeta {
        doc_id: String,
        expected_epoch: Option<u64>,
    }

    /// The normal (custom-protocol) transport: one raw body, meta prefix and
    /// payload split without copying the payload.
    #[test]
    fn raw_frame_splits_meta_and_body() {
        let buf = frame(
            serde_json::json!({ "docId": "d1", "expectedEpoch": 7 }),
            &[1, 2, 3],
        );
        let body = tauri::ipc::InvokeBody::Raw(buf);
        let (meta, payload) = raw_frame::<TestMeta>(&body).unwrap();
        assert_eq!(
            meta,
            TestMeta {
                doc_id: "d1".to_string(),
                expected_epoch: Some(7)
            }
        );
        assert_eq!(&*payload, &[1, 2, 3]);

        // An empty payload is legal (a zero-byte attachment, an empty vector).
        let body = tauri::ipc::InvokeBody::Raw(frame(
            serde_json::json!({ "docId": "d1", "expectedEpoch": null }),
            &[],
        ));
        let (meta, payload) = raw_frame::<TestMeta>(&body).unwrap();
        assert_eq!(meta.expected_epoch, None);
        assert!(payload.is_empty());
    }

    /// The postMessage fallback transport, which JSON-encodes the payload as a
    /// number array. If this arm ever goes, saving stops working on any install
    /// where the custom-protocol IPC is blocked — silently.
    #[test]
    fn raw_frame_accepts_a_json_payload() {
        let buf = frame(
            serde_json::json!({ "docId": "d2", "expectedEpoch": null }),
            &[9, 8],
        );
        let body = tauri::ipc::InvokeBody::Json(serde_json::to_value(&buf).unwrap());
        let (meta, payload) = raw_frame::<TestMeta>(&body).unwrap();
        assert_eq!(meta.doc_id, "d2");
        assert_eq!(&*payload, &[9, 8]);
    }

    /// A frame too short to hold its own length prefix must be an error, not a
    /// panic on a slice index.
    #[test]
    fn raw_frame_rejects_a_truncated_frame() {
        for bytes in [vec![], vec![0u8], vec![0u8, 0, 0]] {
            let body = tauri::ipc::InvokeBody::Raw(bytes);
            assert!(raw_frame::<TestMeta>(&body).is_err());
        }
    }

    /// A meta length that runs past the buffer (corruption, or a mismatched
    /// encoder) must be rejected rather than slicing out of bounds.
    #[test]
    fn raw_frame_rejects_a_meta_length_past_the_end() {
        let mut buf = frame(
            serde_json::json!({ "docId": "d3", "expectedEpoch": null }),
            &[1],
        );
        buf[0] = 0xff;
        buf[1] = 0xff;
        let body = tauri::ipc::InvokeBody::Raw(buf);
        let err = raw_frame::<TestMeta>(&body).unwrap_err();
        assert!(err.0.contains("binary ipc"), "{}", err.0);
    }

    /// The `ipcCodec.ts` decoder, in Rust, so a round trip pins the frame
    /// format from this side too. `src/lib/__tests__/ipcCodec.test.ts` asserts
    /// the same byte fixtures from the TS side.
    fn decode_yjs_state(buf: &[u8]) -> (Option<Vec<u8>>, Vec<Vec<u8>>, Option<i64>) {
        let mut off = 0usize;
        let has_snapshot = buf[off] == 1;
        off += 1;
        let take_u32 = |buf: &[u8], off: &mut usize| -> usize {
            let n = u32::from_le_bytes([buf[*off], buf[*off + 1], buf[*off + 2], buf[*off + 3]]);
            *off += 4;
            n as usize
        };
        let snapshot_len = take_u32(buf, &mut off);
        let snapshot = if has_snapshot {
            Some(buf[off..off + snapshot_len].to_vec())
        } else {
            None
        };
        off += snapshot_len;
        let count = take_u32(buf, &mut off);
        let mut updates = Vec::with_capacity(count);
        for _ in 0..count {
            let len = take_u32(buf, &mut off);
            updates.push(buf[off..off + len].to_vec());
            off += len;
        }
        let has_last_id = buf[off] == 1;
        off += 1;
        let raw = i64::from_le_bytes(buf[off..off + 8].try_into().unwrap());
        off += 8;
        assert_eq!(off, buf.len(), "frame must be consumed exactly");
        (snapshot, updates, has_last_id.then_some(raw))
    }

    fn yjs_state(snapshot: Option<Vec<u8>>, updates: Vec<Vec<u8>>) -> YjsState {
        let update_count = updates.len() as i64;
        let last_update_id = (update_count > 0).then_some(update_count * 10);
        YjsState {
            snapshot,
            updates,
            update_count,
            last_update_id,
        }
    }

    /// The Rust half of the path allowlist must refuse exactly what
    /// `src/lib/sync/inbound.ts` refuses, plus `attachments/`. `resolve_in_vault`
    /// is NOT a substitute: it permits `.context/`, which is how the vault's own
    /// config is read.
    #[test]
    fn bulk_path_allowlist_is_the_twin_of_inbound_ts() {
        for ok in [
            "Note.md",
            "Folder/Sub/Note.markdown",
            "a/b/c.txt",
            "Canvas.canvas",
            "page.html",
        ] {
            assert!(
                refuse_bulk_note_path(ok).is_none(),
                "{ok} should be allowed"
            );
        }
        for bad in [
            "",
            "../escape.md",
            "/abs/note.md",
            "C:\\note.md",
            ".context/config.json",
            ".context/trash/x.md",
            ".git/HEAD.md",
            "Notes/.hidden/x.md",
            ".hidden.md",
            "attachments/abcdef01.md",
            "Attachments/abcdef01.md",
            "node_modules/pkg/readme.md",
            "dist/out.md",
            "Notes//double.md",
            "Notes/report.pdf",
            "Notes/image.png",
            "noextension",
            "trailing/.md",
            "with\u{0}null.md",
        ] {
            assert!(
                refuse_bulk_note_path(bad).is_some(),
                "{bad:?} should be refused"
            );
        }
        // Long paths and segments.
        assert!(refuse_bulk_note_path(&format!("{}.md", "x".repeat(300))).is_some());
        assert!(refuse_bulk_note_path(&format!("{}/a.md", "d/".repeat(600))).is_some());
    }

    /// The bootstrap frame is the same `[u32 metaLen][meta JSON][payload]` shape
    /// `ipcCodec.ts frame()` builds, with each entry's three parts concatenated
    /// in `entries` order. Pinned here so a change on either side fails a test
    /// rather than silently splitting a note in the wrong place.
    #[test]
    fn bootstrap_frame_splits_each_entry_into_its_three_parts() {
        let meta = serde_json::json!({
            "expectedEpoch": 4,
            "entries": [
                { "docId": "d1", "relPath": "A.md", "contentLen": 5, "snapshotLen": 3, "stateVectorLen": 2 },
                { "docId": "d2", "relPath": "B.md", "contentLen": 0, "snapshotLen": 1, "stateVectorLen": 0 },
            ],
        });
        let meta_bytes = serde_json::to_vec(&meta).unwrap();
        let mut framed = Vec::new();
        framed.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
        framed.extend_from_slice(&meta_bytes);
        framed.extend_from_slice(b"alpha"); // d1 content
        framed.extend_from_slice(&[1, 2, 3]); // d1 snapshot
        framed.extend_from_slice(&[7, 7]); // d1 state vector
        framed.extend_from_slice(&[9]); // d2 snapshot (empty content + sv)

        let body = tauri::ipc::InvokeBody::Raw(framed);
        let (parsed, payload) = raw_frame::<BootstrapBatchMeta>(&body).unwrap();
        assert_eq!(parsed.expected_epoch, Some(4));
        assert_eq!(parsed.entries.len(), 2);

        let mut off = 0usize;
        let mut take = |n: usize| {
            let s = payload[off..off + n].to_vec();
            off += n;
            s
        };
        let e0 = &parsed.entries[0];
        assert_eq!(take(e0.content_len), b"alpha".to_vec());
        assert_eq!(take(e0.snapshot_len), vec![1, 2, 3]);
        assert_eq!(take(e0.state_vector_len), vec![7, 7]);
        let e1 = &parsed.entries[1];
        assert!(take(e1.content_len).is_empty(), "a 0-length part is legal");
        assert_eq!(take(e1.snapshot_len), vec![9]);
        assert!(take(e1.state_vector_len).is_empty());
        assert_eq!(off, payload.len(), "the payload is exactly consumed");
    }

    /// `upTo` is optional on the wire: an older caller that omits it must still
    /// deserialize, and must mean "delete nothing" rather than "delete all".
    #[test]
    fn save_snapshot_meta_defaults_its_watermark_to_none() {
        let with: SaveSnapshotMeta =
            serde_json::from_str(r#"{"docId":"d","snapshotLen":2,"upTo":41}"#).unwrap();
        assert_eq!(with.up_to, Some(41));
        let without: SaveSnapshotMeta =
            serde_json::from_str(r#"{"docId":"d","snapshotLen":2}"#).unwrap();
        assert_eq!(without.up_to, None);
    }

    /// Both bulk commands must resolve the vault (and its epoch) BEFORE they
    /// touch anything — a page applied across a vault switch would write vault
    /// A's notes into vault B. Source-level, like `formatsLockstep.test.ts`:
    /// the ordering is the invariant and there is no Tauri `State` to build in
    /// a unit test.
    #[test]
    fn the_bulk_commands_pin_the_vault_epoch_first() {
        let src = include_str!("commands.rs");
        for (cmd, pin, work) in [
            (
                "pub fn apply_bootstrap_batch",
                "require_vault_at(&state, meta.expected_epoch)?",
                "apply_bootstrap_entries(&vault, &guard, &entries)",
            ),
            (
                "pub async fn materialize_notes_batch",
                "require_vault_at(&state, expected_epoch)?",
                "materialize_notes(&vault, &guard, &items)",
            ),
        ] {
            let body = &src[src.find(cmd).unwrap_or_else(|| panic!("{cmd} is gone"))..];
            let pin_at = body.find(pin).unwrap_or_else(|| panic!("{cmd} lost its epoch pin"));
            let work_at = body.find(work).unwrap_or_else(|| panic!("{cmd} lost its body"));
            assert!(pin_at < work_at, "{cmd} must pin the epoch before it works");
        }
    }

    /// The four shapes a doc's persisted state actually takes, byte-for-byte.
    /// A missing snapshot and an empty snapshot are different states (a state
    /// vector recorded for a never-snapshotted doc leaves a NULL snapshot), so
    /// the flag byte has to survive the round trip on its own.
    #[test]
    fn encode_yjs_state_round_trips() {
        let cases = vec![
            yjs_state(None, vec![]),
            yjs_state(None, vec![vec![1, 2], vec![3], vec![4, 5, 6]]),
            yjs_state(Some(vec![9, 9, 9]), vec![]),
            // Includes a zero-length update: a length prefix of 0 must not read
            // as "end of frame".
            yjs_state(Some(vec![7]), vec![vec![], vec![255, 0, 128]]),
        ];
        for state in &cases {
            let (snapshot, updates, last_update_id) =
                decode_yjs_state(&encode_yjs_state(state));
            assert_eq!(snapshot, state.snapshot);
            assert_eq!(updates, state.updates);
            // The compaction watermark rides in the trailer, and `None` (an
            // empty log) must not decode as 0 — 0 is a legal rowid.
            assert_eq!(last_update_id, state.last_update_id);
        }

        // The empty state is the shortest legal frame: flag + len + count, then
        // the 9-byte trailer with its flag clear.
        assert_eq!(encode_yjs_state(&yjs_state(None, vec![])), vec![0; 18]);
        // An EMPTY snapshot still sets the flag byte, so it cannot be confused
        // with a doc that has none.
        assert_eq!(
            encode_yjs_state(&yjs_state(Some(vec![]), vec![]))[0],
            1,
            "an empty snapshot is not a missing snapshot"
        );
    }

    /// Doc ids are UUIDs today; the framing must not depend on that, hence the
    /// multi-byte id (its byte length and its char count differ).
    #[test]
    fn encode_state_vectors_round_trips() {
        let rows = vec![
            YjsStateVector {
                doc_id: "doc-1".to_string(),
                state_vector: vec![1, 2, 3],
            },
            YjsStateVector {
                doc_id: "notité-🔒".to_string(),
                state_vector: vec![],
            },
        ];
        let buf = encode_state_vectors(&rows);

        let mut off = 0usize;
        let take_u32 = |buf: &[u8], off: &mut usize| -> usize {
            let n = u32::from_le_bytes([buf[*off], buf[*off + 1], buf[*off + 2], buf[*off + 3]]);
            *off += 4;
            n as usize
        };
        let count = take_u32(&buf, &mut off);
        assert_eq!(count, 2);
        for expected in &rows {
            let id_len = take_u32(&buf, &mut off);
            let id = std::str::from_utf8(&buf[off..off + id_len]).unwrap();
            off += id_len;
            let sv_len = take_u32(&buf, &mut off);
            let sv = buf[off..off + sv_len].to_vec();
            off += sv_len;
            assert_eq!(id, expected.doc_id);
            assert_eq!(sv, expected.state_vector);
        }
        assert_eq!(off, buf.len(), "frame must be consumed exactly");

        // An empty manifest is a bare count of zero, not an empty body.
        assert_eq!(encode_state_vectors(&[]), vec![0, 0, 0, 0]);
    }

    /// Two vaults may share a name (identity is the doc_ids, not the name), so
    /// a taken folder must not make the name un-typeable — it takes a suffix.
    #[test]
    fn free_vault_dir_suffixes_a_taken_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // Free name: used exactly as typed.
        assert_eq!(free_vault_dir(root, "hey").unwrap(), root.join("hey"));
        // Taken twice over: the first free suffix wins, and the user's name
        // stays recognizable in it.
        std::fs::create_dir_all(root.join("hey")).unwrap();
        assert_eq!(free_vault_dir(root, "hey").unwrap(), root.join("hey 2"));
        std::fs::create_dir_all(root.join("hey 2")).unwrap();
        assert_eq!(free_vault_dir(root, "hey").unwrap(), root.join("hey 3"));
        // A file (not a folder) in the way still counts as taken — creating the
        // vault there would fail.
        std::fs::write(root.join("note"), "x").unwrap();
        assert_eq!(free_vault_dir(root, "note").unwrap(), root.join("note 2"));
    }

    /// `folder_exists` is what tells "bound folder moved" (rediscover) from
    /// "folder present but failed to open" (prompt) — a file must not count.
    #[test]
    fn folder_exists_is_directories_only() {
        let dir = tempfile::tempdir().unwrap();
        assert!(folder_exists(dir.path().to_string_lossy().to_string()).unwrap());
        let file = dir.path().join("note.md");
        std::fs::write(&file, "x").unwrap();
        assert!(!folder_exists(file.to_string_lossy().to_string()).unwrap());
        assert!(!folder_exists(
            dir.path().join("gone").to_string_lossy().to_string()
        )
        .unwrap());
    }

    /// A config.json written before the `workspace_root` → `vaults_root` rename
    /// must still load, so upgrading users keep their managed-root path instead
    /// of silently falling back to the default and orphaning their vaults.
    #[test]
    fn app_config_loads_legacy_workspace_root_alias() {
        let legacy = r#"{"workspace_root": "/home/me/Documents/Baalda Vaults"}"#;
        let cfg: AppConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!(
            cfg.vaults_root.as_deref(),
            Some("/home/me/Documents/Baalda Vaults")
        );
    }

    /// A caller that pins the epoch it started under is accepted only while that
    /// vault is still the open one — this is what stops an in-flight sync write
    /// from landing in the vault the user just switched to.
    #[test]
    fn check_epoch_rejects_a_stale_pin() {
        assert!(check_epoch(Some(7), 7).is_ok());
        let err = check_epoch(Some(7), 8).unwrap_err();
        assert!(
            err.0.starts_with(VAULT_MISMATCH),
            "mismatch must be recognisable by the TS sync layer: {}",
            err.0
        );
        // A vault opened while the caller was mid-flight, then re-opened back to
        // the same folder, still counts as a different epoch (paths repeat, epochs
        // don't).
        assert!(check_epoch(Some(1), 3).is_err());
    }

    /// `.context/types.json` (the Properties panel's per-vault type registry)
    /// and `config.json` share one reader/writer pair. Absent must be None, not
    /// an error — a vault that has never typed a property has no such file, and
    /// the panel would otherwise show a failure on every note. The epoch pin
    /// itself is `check_epoch`'s, covered above.
    #[test]
    fn context_files_round_trip_and_report_absence() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        std::fs::create_dir_all(vault.join(".context")).unwrap();

        assert_eq!(read_context_file(vault, "types.json").unwrap(), None);

        let body = r#"{"version":1,"types":{"due":"date"}}"#;
        write_context_file(vault, "types.json", body).unwrap();
        assert_eq!(
            read_context_file(vault, "types.json").unwrap().as_deref(),
            Some(body)
        );

        // A rewrite replaces, never appends — and it must not disturb the doc-id
        // map living beside it.
        write_context_file(vault, "config.json", r#"{"serverVaultId":"col-1"}"#).unwrap();
        write_context_file(vault, "types.json", r#"{"version":1,"types":{}}"#).unwrap();
        assert_eq!(
            read_context_file(vault, "types.json").unwrap().as_deref(),
            Some(r#"{"version":1,"types":{}}"#)
        );
        assert_eq!(
            read_context_file(vault, "config.json").unwrap().as_deref(),
            Some(r#"{"serverVaultId":"col-1"}"#)
        );
    }

    /// Unpinned callers (UI reads, user-driven edits) keep the legacy behaviour:
    /// resolve against whatever vault is open. Enforcement is opt-in.
    #[test]
    fn check_epoch_ignores_an_absent_pin() {
        assert!(check_epoch(None, 0).is_ok());
        assert!(check_epoch(None, 42).is_ok());
    }

    /// `epoch` must survive the camelCase serialization the UI receives.
    #[test]
    fn vault_info_serializes_the_epoch() {
        let json = serde_json::to_string(&vault_info(Path::new("/tmp/My Vault"), 5)).unwrap();
        assert!(json.contains("\"epoch\":5"), "{json}");
        assert!(json.contains("\"name\":\"My Vault\""), "{json}");
    }

    /// The current field name deserializes, and a round-trip writes it back
    /// under the new `vaults_root` key (not the legacy alias).
    #[test]
    fn app_config_round_trips_vaults_root() {
        let current = r#"{"vaults_root": "/tmp/vaults"}"#;
        let cfg: AppConfig = serde_json::from_str(current).unwrap();
        assert_eq!(cfg.vaults_root.as_deref(), Some("/tmp/vaults"));

        let json = serde_json::to_string(&cfg).unwrap();
        assert!(json.contains("vaults_root"));
        assert!(!json.contains("workspace_root"));
    }
}

#[cfg(test)]
mod agent_info_tests {
    use super::*;

    /// A write that cannot finish leaves the old settings, and nothing beside them.
    #[test]
    fn settings_are_replaced_whole_or_not_at_all() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        write_settings_file(&path, b"{\"a\":1}").unwrap();
        write_settings_file(&path, b"{\"a\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"a\":2}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        // The rename cannot land on a folder: refused, and no temp file stays.
        let busy = dir.path().join("busy.json");
        std::fs::create_dir_all(busy.join("x")).unwrap();
        assert!(write_settings_file(&busy, b"{}").is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn writes_then_removes_the_one_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".context")).unwrap();
        write_or_remove_agent_info(dir.path(), Some("# Who\n")).unwrap();
        let path = dir.path().join(".context").join(AGENT_INFO_FILE);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Who\n");
        write_or_remove_agent_info(dir.path(), None).unwrap();
        assert!(!path.exists());
        // Removing what isn't there is fine (signed out twice).
        write_or_remove_agent_info(dir.path(), None).unwrap();
    }

    #[test]
    fn sign_out_clears_every_known_vault_and_nothing_else() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let not_vault = tempfile::tempdir().unwrap();
        for d in [a.path(), b.path()] {
            std::fs::create_dir_all(d.join(".context")).unwrap();
            write_or_remove_agent_info(d, Some("x")).unwrap();
            std::fs::write(d.join(".context").join("config.json"), "{}").unwrap();
        }
        std::fs::write(not_vault.path().join(AGENT_INFO_FILE), "keep").unwrap();
        let gone = clear_agent_info_in(&[a.path().to_path_buf(), b.path().to_path_buf(), not_vault.path().to_path_buf(), PathBuf::from("/nonexistent/x")]);
        assert_eq!(gone, 2);
        for d in [a.path(), b.path()] {
            assert!(!d.join(".context").join(AGENT_INFO_FILE).exists());
            assert!(d.join(".context").join("config.json").exists());
        }
        assert!(not_vault.path().join(AGENT_INFO_FILE).exists());
    }
}
