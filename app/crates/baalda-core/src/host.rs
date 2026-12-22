//! The open vault: its folder, its index, its watcher and the epoch every
//! vault-relative command is pinned to. The desktop app keeps one in its
//! Tauri state; the headless client keeps one per process.

use crate::cmd::IndexReady;
use crate::error::{AppError, AppResult};
use crate::events::Sink;
use crate::index::Index;
use crate::watcher::VaultWatcher;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub use crate::cmd::VAULT_MISMATCH;

#[derive(Default)]
pub struct Inner {
    pub vault: Option<PathBuf>,
    pub index: Option<Arc<Mutex<Index>>>,
    pub watcher: Option<VaultWatcher>,
    /// Monotonic counter bumped on EVERY vault open. There is one vault slot,
    /// so a vault-relative command resolves against whatever vault is open
    /// when it *lands* — not the vault its caller intended. Callers that write
    /// (or read in order to write) pass the epoch they started under; a mismatch
    /// is rejected instead of writing vault A's data into vault B's folder.
    pub vault_epoch: u64,
    /// Which app this is, for the folder lock (`sync_lock.rs`).
    pub lock_app: crate::sync_lock::LockApp,
    /// The open vault's folder lock; dropping it releases the folder.
    pub lock: Option<crate::sync_lock::HeldLock>,
}

/// Reject a command whose caller pinned a different vault epoch than the one
/// currently open. `expected == None` means the caller didn't pin anything (UI
/// reads, user-driven edits) — those keep the legacy "whatever is open" behaviour.
pub fn check_epoch(expected: Option<u64>, current: u64) -> AppResult<()> {
    match expected {
        Some(e) if e != current => Err(AppError::new(format!(
            "{VAULT_MISMATCH}: caller pinned vault epoch {e}, but epoch {current} is open"
        ))),
        _ => Ok(()),
    }
}

/// `require_vault`, but asserting the caller's expected vault epoch first, so a
/// command that crossed a vault switch fails instead of resolving against the
/// wrong vault. Every vault-relative command the sync layer drives goes through
/// here with the epoch its VaultScope was opened under.
pub fn require_vault_at(
    inner: &Mutex<Inner>,
    expected_epoch: Option<u64>,
) -> AppResult<(PathBuf, Arc<Mutex<Index>>)> {
    let inner = inner.lock().unwrap();
    check_epoch(expected_epoch, inner.vault_epoch)?;
    let vault = inner
        .vault
        .clone()
        .ok_or_else(|| AppError::new("no vault is open"))?;
    let index = inner
        .index
        .clone()
        .ok_or_else(|| AppError::new("index not initialized"))?;
    Ok((vault, index))
}

/// Resolve the open vault WITHOUT an epoch assertion. Only for commands that
/// purely read the index for display — nothing writes based on their result,
/// so "whatever vault is open" is the correct answer. Anything that writes, or
/// whose result is written back, must use `require_vault_at`.
pub fn require_vault(inner: &Mutex<Inner>) -> AppResult<(PathBuf, Arc<Mutex<Index>>)> {
    require_vault_at(inner, None)
}

/// How many times the background index rebuild retries a BUSY database, and the
/// first backoff step (doubled per attempt: 500ms, 1s, 2s). See the retry loop in
/// `open_vault_inner` for why a locked database is worth retrying rather than
/// reporting.
pub const REBUILD_BUSY_RETRIES: u32 = 3;
pub const REBUILD_BUSY_BACKOFF_MS: u64 = 500;

/// What opening a vault measured, for the open log line.
pub struct OpenedVault {
    pub epoch: u64,
    pub opened_at: std::time::Instant,
    pub index_open_ms: u64,
    pub watcher_ms: u64,
    pub publish_ms: u64,
}

/// Open `path` as THE vault: install its cached sync rules, open its index,
/// start its watcher, reconcile the index in the background and publish it
/// under a new epoch. The caller checks the folder is one it may open first.
pub fn open_vault(inner: &Mutex<Inner>, path: PathBuf, sink: Sink) -> AppResult<OpenedVault> {
    if !path.is_dir() {
        return Err(AppError::new(format!(
            "Couldn't open the folder {}: it isn't a folder (it may have been moved, renamed or deleted)",
            path.display()
        )));
    }
    // The vault's sync rules (#401) BEFORE anything walks it: the rebuild below,
    // the watcher and the first tree listing must all see the same excluded
    // paths, and the network has not answered yet — the cached copy is the
    // last set the vault's owners/admins wrote (empty: today's behaviour).
    crate::sync_rules::load_and_install(&path);

    // One app per folder (sync_lock.rs): refused before anything is opened.
    let app = inner.lock().unwrap().lock_app;
    let held = crate::sync_lock::hold(&path, app, sink.clone())?;

    let opened_at = std::time::Instant::now();
    let index = Arc::new(Mutex::new(Index::open(&path)?));
    let index_open_ms = opened_at.elapsed().as_millis() as u64;

    // The watcher first, so nothing that changes during the rebuild below is
    // missed: its drain thread queues behind the same index lock and re-indexes
    // any file the rebuild may have seen too (idempotent).
    let watcher_started = std::time::Instant::now();
    let watcher = crate::watcher::start(path.clone(), index.clone(), sink.clone())?;
    let watcher_ms = watcher_started.elapsed().as_millis() as u64;

    let publish_started = std::time::Instant::now();
    let epoch = {
        let mut inner = inner.lock().unwrap();
        // Every open invalidates the previous vault's epoch, so any command still
        // in flight for it is rejected rather than applied to this one.
        let epoch = inner.vault_epoch + 1;

        // Reconcile the index with disk in the BACKGROUND (#84). This used to run
        // inline, so opening a large vault returned nothing to the UI until every
        // changed/new `.md` had been re-parsed — a multi-second blank on first
        // open, read as "the app hangs". The sidebar listing needs no index (it
        // walks the disk), so the vault is usable at once; anything that does
        // need the index (titles, search, backlinks, the sync reconcile) simply
        // waits on its lock and gets the rebuilt answer.
        //
        // The rebuild thread takes the index lock BEFORE this open publishes the
        // index into the state (the `ready` handshake below), so no command can
        // read a stale index in between: the first reader blocks until the
        // rebuild commits, exactly as if it had been inline. Correctness of every
        // index reader is unchanged; only who waits for the rebuild is.
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
        let (bg_index, bg_path, bg_sink) = (index.clone(), path.clone(), sink.clone());
        // The rebuild reconciles the `files` table but extracts nothing — vault
        // open must not pay for parsing every document in the vault — so it
        // hands the stale paths to the extraction worker, which does that off
        // this thread and outside the index mutex.
        let bg_queue = watcher.extract_queue();
        std::thread::spawn(move || {
            let guard = bg_index.lock().unwrap();
            let _ = ready_tx.send(());
            let started = std::time::Instant::now();
            // A busy database is a TIMING failure, not a broken vault, and it must
            // not be permanent: this thread holds the process-wide index mutex, so
            // `SQLITE_BUSY` here means a SECOND connection to the same file is
            // mid-write — the previous open's `Index` (and its watcher drain
            // thread) still winding down after a switch back to a vault. Past the
            // 5s `busy_timeout` rusqlite surfaces that as an error, and a single
            // attempt left the index stale for the rest of the session: titles,
            // search and backlinks all answer from it, and a vault switch is
            // exactly when it has the most catching up to do.
            //
            // `rebuild` is idempotent and preserves doc_ids, so retrying is safe.
            // The sleeps deliberately keep the mutex: giving it up would let a UI
            // reader see the stale index and render wrong titles, which is the
            // thing the whole ready-handshake above exists to prevent.
            let mut result = guard.rebuild_report(&bg_path);
            for attempt in 1..=REBUILD_BUSY_RETRIES {
                let busy = match &result {
                    Ok(_) => false,
                    Err(e) => {
                        let m = e.to_string().to_ascii_lowercase();
                        m.contains("locked") || m.contains("busy")
                    }
                };
                if !busy {
                    break;
                }
                log::warn!(
                    "[index] rebuild found {} busy (attempt {attempt}/{REBUILD_BUSY_RETRIES}) — retrying",
                    bg_path.display()
                );
                std::thread::sleep(std::time::Duration::from_millis(
                    REBUILD_BUSY_BACKOFF_MS << (attempt - 1),
                ));
                result = guard.rebuild_report(&bg_path);
            }
            drop(guard);
            let (ok, skipped) = match result {
                Ok(report) => {
                    if report.skipped > 0 {
                        log::error!(
                            "[index] rebuild of {} skipped {} unreadable note(s)",
                            bg_path.display(),
                            report.skipped
                        );
                    }
                    bg_queue.enqueue(report.pending);
                    // Not ok only when there were notes and none could be read.
                    (report.skipped == 0 || report.skipped < report.notes, report.skipped)
                }
                Err(e) => {
                    log::error!("[index] rebuild failed for {}: {e}", bg_path.display());
                    (false, 0)
                }
            };
            // Tells the UI the index is current: titles/backlinks/graph refresh.
            crate::events::emit(
                &bg_sink,
                "index-ready",
                IndexReady {
                    path: bg_path.to_string_lossy().to_string(),
                    epoch,
                    ok,
                    ms: started.elapsed().as_millis() as u64,
                    skipped,
                },
            );
        });
        // Wait until the rebuild thread HOLDS the index lock (sub-millisecond),
        // then publish. A `recv` error means the thread died before locking, in
        // which case the index is simply stale-but-consistent, as before.
        let _ = ready_rx.recv();

        inner.vault = Some(path.clone());
        inner.index = Some(index);
        inner.watcher = Some(watcher); // replaces & drops any previous watcher
        inner.lock = Some(held); // releases the previous vault's lock
        inner.vault_epoch = epoch;
        epoch
    };

    let publish_ms = publish_started.elapsed().as_millis() as u64;

    // Temp files a killed or crashed run left mid-write (a download, a save):
    // invisible to the tree and sync, but they kept their bytes forever.
    {
        let sweep_root = path.clone();
        std::thread::spawn(move || {
            let n = crate::notefile::sweep_stale_temp_files(
                &sweep_root,
                std::process::id(),
                crate::notefile::STALE_TEMP_AGE,
            );
            if n > 0 {
                log::info!("[temp-sweep] removed {n} unfinished temp file(s) in {}", sweep_root.display());
            }
        });
    }

    Ok(OpenedVault { epoch, opened_at, index_open_ms, watcher_ms, publish_ms })
}
