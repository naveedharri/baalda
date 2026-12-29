//! Shared application state: the currently-open vault, its live index, and the
//! watcher handle. Guarded by a single mutex; commands clone out the pieces
//! they need and release the lock quickly.

use crate::oauth::OauthResult;
use std::collections::HashMap;
use std::sync::mpsc::Receiver;
use std::sync::Mutex;

#[derive(Default)]
pub struct AppState {
    pub inner: Mutex<Inner>,
    /// Pending Google-OAuth loopback handoff: `google_oauth_listen` parks the
    /// receiver here; `google_oauth_await` takes it out and blocks on it. Its
    /// own mutex so it never contends with the vault/index lock.
    pub oauth_rx: Mutex<Option<Receiver<OauthResult>>>,
    /// The parsed app `config.json`, cached after its first read.
    ///
    /// Its OWN mutex, deliberately: a config read must never queue behind the
    /// vault/index lock, which the background rebuild holds for the whole of a
    /// vault open. `None` means "not loaded yet"; `write_config` replaces the
    /// cached value rather than invalidating it, so the next read never touches
    /// the disk. Correct only while this process is the sole writer of the file,
    /// which it is (single-instance plugin) — a future "reload settings from
    /// disk" would have to clear this.
    pub config: Mutex<Option<crate::commands::AppConfig>>,
    /// HTML view leases are issued to the host, never to the opaque guest.
    /// Individual tokens prevent a late unmount from revoking a newer frame.
    pub(crate) dashboard_views: Mutex<HashMap<String, crate::dashboard::DashboardViewLease>>,
    /// Places outside the vault the person picked or dropped (host_paths.rs).
    pub host_paths: crate::host_paths::HostPaths,
    /// Imports being copied right now, by the id the page gave them.
    pub imports: Mutex<HashMap<String, ImportRun>>,
}

pub struct ImportRun {
    pub stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub list: std::path::PathBuf,
}

pub use baalda_core::host::Inner;
