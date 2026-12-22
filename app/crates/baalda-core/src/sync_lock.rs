//! One app per vault folder: `.context/sync.lock` names the app keeping the
//! folder in sync (the desktop app or the command line), and is rewritten every
//! [`HEARTBEAT`] while it does. Two apps syncing one folder would each read the
//! other's writes as edits made on this computer.
//!
//! A lock counts while its last heartbeat is under [`STALE`] old, wherever it
//! was written (a folder on a network drive is seen from several computers), so
//! an app that crashed frees the folder within [`STALE`], and a process id
//! reused after a restart never locks anyone out. Each heartbeat re-reads the
//! file first: an app that slept past [`STALE`] and finds another app holding
//! the folder stops instead of writing over it ([`LOCK_LOST_EVENT`]).
//!
//! A lock left by a process that is gone, on this computer (same host name
//! and, on Linux, the same process namespace, so two containers sharing one
//! folder never judge each other's process ids), is free at once: a run killed
//! hard can start again straight away.
//!
//! The command line refuses a folder any other app holds. The desktop app
//! refuses only one the command line holds: two desktop builds (production and
//! staging) opening one folder is how it has always behaved.

use crate::error::{AppError, AppResult};
use crate::events::Sink;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const LOCK_FILE: &str = "sync.lock";
pub const HEARTBEAT: Duration = Duration::from_secs(30);
pub const STALE: Duration = Duration::from_secs(90);
/// Every refusal starts with this, so a caller can tell it from other errors.
pub const FOLDER_IN_USE: &str = "This folder is in use";
/// Sent when a heartbeat finds another app now holds the folder.
pub const LOCK_LOST_EVENT: &str = "sync-lock-lost";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum LockApp {
    #[default]
    Desktop,
    Cli,
}

impl LockApp {
    fn as_str(self) -> &'static str {
        match self {
            LockApp::Desktop => "desktop",
            LockApp::Cli => "cli",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LockInfo {
    pub app: String,
    pub pid: u32,
    pub host: String,
    pub token: String,
    pub started_at: u64,
    pub heartbeat_at: u64,
    /// Linux: the writer's process namespace (`/proc/self/ns/pid`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid_ns: Option<String>,
}

/// Tokens of the locks this process wrote (a vault opened again here).
static OWN_TOKENS: once_cell::sync::Lazy<std::sync::Mutex<std::collections::HashSet<String>>> =
    once_cell::sync::Lazy::new(Default::default);

fn pid_namespace() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link("/proc/self/ns/pid").ok().map(|p| p.display().to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// Is a process with this id running here? Unknown counts as running.
fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        if pid == 0 || pid > i32::MAX as u32 {
            return true;
        }
        // Signal 0 checks without sending anything; "not permitted" = it exists.
        let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
        r == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
            fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
            fn CloseHandle(handle: *mut c_void) -> i32;
        }
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const ERROR_INVALID_PARAMETER: i32 = 87;
        const WAIT_OBJECT_0: u32 = 0;
        // SAFETY: plain Win32 calls; the handle is checked and closed once.
        unsafe {
            let h = OpenProcess(SYNCHRONIZE, 0, pid);
            if h.is_null() {
                // No such process; anything else (not permitted) = it exists.
                return std::io::Error::last_os_error().raw_os_error() != Some(ERROR_INVALID_PARAMETER);
            }
            // An ended process someone still holds a handle to opens too: it is signalled.
            let ended = WaitForSingleObject(h, 0) == WAIT_OBJECT_0;
            CloseHandle(h);
            !ended
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        true
    }
}

/// Written here by a process that has ended.
fn holder_gone(holder: &LockInfo) -> bool {
    holder.host == host_name()
        && holder.pid_ns == pid_namespace()
        && holder.pid != std::process::id()
        && !pid_alive(holder.pid)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn lock_path(root: &Path) -> PathBuf {
    root.join(".context").join(LOCK_FILE)
}

/// This computer's name, as other apps will read it in a refusal.
pub fn host_name() -> String {
    static NAME: once_cell::sync::Lazy<String> = once_cell::sync::Lazy::new(|| {
        for var in ["BAALDA_HOST_NAME", "HOSTNAME", "COMPUTERNAME"] {
            if let Ok(v) = std::env::var(var) {
                if !v.trim().is_empty() {
                    return v.trim().to_string();
                }
            }
        }
        std::process::Command::new("hostname")
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "another computer".to_string())
    });
    NAME.clone()
}

/// The lock file as it is now, if it can be read.
pub fn read(root: &Path) -> Option<LockInfo> {
    let text = std::fs::read_to_string(lock_path(root)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Still held: a heartbeat under [`STALE`] old by the writer's clock, or a
/// file written under [`STALE`] ago by this computer's (clocks differ).
fn is_live(root: &Path, info: &LockInfo) -> bool {
    if holder_gone(info) {
        return false;
    }
    let now = now_ms();
    let stale = STALE.as_millis() as u64;
    if now.saturating_sub(info.heartbeat_at) < stale && info.heartbeat_at <= now + stale {
        return true;
    }
    std::fs::metadata(lock_path(root))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .map(|age| age < STALE)
        .unwrap_or(false)
}

fn write(root: &Path, info: &LockInfo) -> AppResult<()> {
    // Never the vault folder itself: one that vanished (a disk unplugged, the
    // folder deleted) is never made again by a lock, here or by a heartbeat.
    if !root.is_dir() {
        return Err(AppError::new(format!("{} is missing", root.display())));
    }
    let dir = root.join(".context");
    std::fs::create_dir_all(&dir)?;
    let tmp = dir.join(format!(".{LOCK_FILE}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, serde_json::to_vec(info).map_err(|e| AppError::new(e.to_string()))?)?;
    if let Err(e) = std::fs::rename(&tmp, lock_path(root)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

fn refusal(holder: &LockInfo) -> AppError {
    let who = if holder.app == "cli" { "the Baalda command line" } else { "the Baalda app" };
    let stop = if holder.app == "cli" { "Stop it there first" } else { "Close the vault there first" };
    AppError::new(format!(
        "{FOLDER_IN_USE} by {who} on {}. {stop}, or wait a minute and try again.",
        holder.host
    ))
}

/// Does `app` give way to `holder`?
fn yields_to(app: LockApp, holder: &LockInfo) -> bool {
    match app {
        LockApp::Cli => true,
        LockApp::Desktop => holder.app == "cli",
    }
}

/// A lock this process wrote (a vault opened again in the same app). By its
/// token, never by process id: two containers can both be process 1.
fn is_own(app: LockApp, holder: &LockInfo) -> bool {
    holder.app == app.as_str() && OWN_TOKENS.lock().map(|t| t.contains(&holder.token)).unwrap_or(false)
}

/// One app at a time looks at the lock and writes it. The system lets go of
/// this by itself when a process ends, so it can't be left behind. None = the
/// disk doesn't do such locks, or someone sat on it for long: go on without.
fn take_turn(root: &Path) -> Option<std::fs::File> {
    let dir = root.join(".context");
    if !root.is_dir() || std::fs::create_dir_all(&dir).is_err() {
        return None;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(format!("{LOCK_FILE}.turn")))
        .ok()?;
    for _ in 0..150 {
        match file.try_lock() {
            Ok(()) => return Some(file),
            Err(std::fs::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(20)),
            Err(std::fs::TryLockError::Error(_)) => return None,
        }
    }
    None
}

/// Take the folder for `app`, or say who holds it.
pub fn acquire(root: &Path, app: LockApp) -> AppResult<LockInfo> {
    // Without turns two apps starting together both found the folder free, and
    // each wrote and read back its own lock before the other's: both synced it
    // until the next heartbeat.
    let _turn = take_turn(root);
    if let Some(holder) = read(root) {
        if is_live(root, &holder) && !is_own(app, &holder) && yields_to(app, &holder) {
            return Err(refusal(&holder));
        }
    }
    let now = now_ms();
    let mine = LockInfo {
        app: app.as_str().to_string(),
        pid: std::process::id(),
        host: host_name(),
        token: uuid::Uuid::new_v4().to_string(),
        started_at: now,
        heartbeat_at: now,
        pid_ns: pid_namespace(),
    };
    write(root, &mine)?;
    if let Ok(mut t) = OWN_TOKENS.lock() {
        t.insert(mine.token.clone());
    }
    // Where turns can't be taken, the last rename wins, and the other one
    // mostly reads that here.
    match read(root) {
        Some(now_there) if now_there.token == mine.token => Ok(mine),
        Some(other) if yields_to(app, &other) => Err(refusal(&other)),
        _ => Ok(mine),
    }
}

/// Rewrite the heartbeat if the folder is still ours. False = another app has it.
pub fn heartbeat(root: &Path, token: &str) -> AppResult<bool> {
    match read(root) {
        Some(mut info) if info.token == token => {
            info.heartbeat_at = now_ms();
            write(root, &info)?;
            Ok(true)
        }
        // Another app's lock, or none at all (someone cleared `.context`):
        // stop rather than guess who should be syncing.
        _ => Ok(false),
    }
}

/// Remove the lock if it is still ours.
pub fn release(root: &Path, token: &str) {
    if read(root).map(|i| i.token == token).unwrap_or(false) {
        let _ = std::fs::remove_file(lock_path(root));
    }
}

/// The open vault's lock: kept fresh by a thread, released when dropped.
pub struct HeldLock {
    root: PathBuf,
    token: String,
    stop: Arc<AtomicBool>,
}

impl HeldLock {
    pub fn token(&self) -> &str {
        &self.token
    }
}

/// What one heartbeat found.
#[derive(Debug, PartialEq)]
enum Beat {
    /// Still this app's to sync (its lock rewritten, or taken back).
    Kept,
    /// An app this one gives way to holds the folder now: stop syncing.
    Lost(LockInfo),
}

/// One heartbeat for the lock `mine` that `app` holds. Keeps it fresh, and
/// takes it back when nobody holds the folder (the file removed, unreadable,
/// or left stale by an app this one doesn't give way to: another desktop build
/// that closed the vault or quit). A live lock of such an app is left alone and
/// looked at again next time, so a command line taking the folder later is
/// still noticed. Only an app this one gives way to ends the watch.
fn beat(root: &Path, app: LockApp, mine: &LockInfo) -> AppResult<Beat> {
    if heartbeat(root, &mine.token)? {
        return Ok(Beat::Kept);
    }
    match read(root) {
        Some(holder) if yields_to(app, &holder) => Ok(Beat::Lost(holder)),
        Some(holder) if is_live(root, &holder) => Ok(Beat::Kept),
        _ => {
            write(root, &LockInfo { heartbeat_at: now_ms(), ..mine.clone() })?;
            Ok(Beat::Kept)
        }
    }
}

/// Take the folder and keep it: [`acquire`] plus the heartbeat thread.
pub fn hold(root: &Path, app: LockApp, sink: Sink) -> AppResult<HeldLock> {
    let info = acquire(root, app)?;
    let stop = Arc::new(AtomicBool::new(false));
    let (t_root, t_mine, t_stop) = (root.to_path_buf(), info.clone(), stop.clone());
    std::thread::spawn(move || {
        let step = Duration::from_millis(500);
        let mut waited = Duration::ZERO;
        loop {
            std::thread::sleep(step);
            if t_stop.load(Ordering::Relaxed) {
                return;
            }
            waited += step;
            if waited < HEARTBEAT {
                continue;
            }
            waited = Duration::ZERO;
            match beat(&t_root, app, &t_mine) {
                Ok(Beat::Kept) => {}
                Ok(Beat::Lost(holder)) => {
                    if t_stop.load(Ordering::Relaxed) {
                        return;
                    }
                    log::warn!("[lock] another app now keeps {} in sync", t_root.display());
                    crate::events::emit(
                        &sink,
                        LOCK_LOST_EVENT,
                        serde_json::json!({ "app": holder.app, "host": holder.host }),
                    );
                    return;
                }
                Err(e) => log::warn!("[lock] heartbeat failed for {}: {e}", t_root.display()),
            }
        }
    });
    Ok(HeldLock { root: root.to_path_buf(), token: info.token, stop })
}

impl Drop for HeldLock {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        release(&self.root, &self.token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A process that ends at once / that keeps running, on either system.
    fn short_process() -> std::process::Command {
        if cfg!(windows) {
            let mut c = std::process::Command::new("cmd");
            c.args(["/c", "exit"]);
            c
        } else {
            std::process::Command::new("true")
        }
    }
    fn long_process() -> std::process::Command {
        let mut c = std::process::Command::new(if cfg!(windows) { "ping" } else { "sleep" });
        c.args(if cfg!(windows) { &["-n", "30", "127.0.0.1"][..] } else { &["30"][..] });
        c.stdout(std::process::Stdio::null());
        c
    }

    fn stamp(root: &Path, app: &str, pid: u32, host: &str, age_ms: u64) {
        let at = now_ms().saturating_sub(age_ms);
        write(
            root,
            &LockInfo {
                app: app.into(),
                pid,
                host: host.into(),
                token: "other".into(),
                started_at: at,
                heartbeat_at: at,
                pid_ns: pid_namespace(),
            },
        )
        .unwrap();
    }

    fn age_file(root: &Path, secs: u64) {
        let old = SystemTime::now() - Duration::from_secs(secs);
        let f = std::fs::File::options().write(true).open(lock_path(root)).unwrap();
        f.set_modified(old).unwrap();
    }

    #[test]
    fn a_free_folder_is_taken_and_released() {
        let d = tempfile::tempdir().unwrap();
        let info = acquire(d.path(), LockApp::Cli).unwrap();
        assert_eq!(read(d.path()).unwrap().token, info.token);
        assert!(heartbeat(d.path(), &info.token).unwrap());
        release(d.path(), &info.token);
        assert!(read(d.path()).is_none());
    }

    #[test]
    fn the_command_line_refuses_a_folder_the_app_has_open() {
        let d = tempfile::tempdir().unwrap();
        stamp(d.path(), "desktop", 1, "macbook", 1_000);
        let e = acquire(d.path(), LockApp::Cli).unwrap_err().to_string();
        assert!(e.starts_with(FOLDER_IN_USE), "{e}");
        assert!(e.contains("the Baalda app on macbook"), "{e}");
    }

    #[test]
    fn the_app_refuses_a_folder_the_command_line_keeps_but_not_another_app() {
        let d = tempfile::tempdir().unwrap();
        stamp(d.path(), "cli", 1, "server", 1_000);
        let e = acquire(d.path(), LockApp::Desktop).unwrap_err().to_string();
        assert!(e.contains("the Baalda command line on server"), "{e}");
        stamp(d.path(), "desktop", 1, "other-mac", 1_000);
        assert!(acquire(d.path(), LockApp::Desktop).is_ok());
    }

    #[test]
    fn a_lock_with_no_heartbeat_for_a_while_is_taken_over() {
        let d = tempfile::tempdir().unwrap();
        stamp(d.path(), "desktop", 1, "macbook", STALE.as_millis() as u64 + 5_000);
        age_file(d.path(), STALE.as_secs() + 5);
        assert!(acquire(d.path(), LockApp::Cli).is_ok());
    }

    #[test]
    fn a_fresh_file_counts_even_when_the_writers_clock_is_behind() {
        let d = tempfile::tempdir().unwrap();
        stamp(d.path(), "desktop", 1, "macbook", 10 * 60_000);
        assert!(acquire(d.path(), LockApp::Cli).is_err());
    }

    #[test]
    fn a_heartbeat_after_another_app_took_over_says_so_and_writes_nothing() {
        let d = tempfile::tempdir().unwrap();
        let mine = acquire(d.path(), LockApp::Cli).unwrap();
        stamp(d.path(), "cli", 2, "elsewhere", 0);
        assert!(!heartbeat(d.path(), &mine.token).unwrap());
        assert_eq!(read(d.path()).unwrap().host, "elsewhere");
        release(d.path(), &mine.token);
        assert!(read(d.path()).is_some(), "release must not remove another app's lock");
    }

    #[test]
    fn opening_the_same_folder_again_in_the_same_app_is_fine() {
        let d = tempfile::tempdir().unwrap();
        let first = acquire(d.path(), LockApp::Cli).unwrap();
        let second = acquire(d.path(), LockApp::Cli).unwrap();
        assert_ne!(first.token, second.token);
    }

    #[test]
    fn a_lock_left_here_by_a_process_that_ended_is_taken_at_once() {
        let d = tempfile::tempdir().unwrap();
        let mut child = short_process().spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        stamp(d.path(), "cli", pid, &host_name(), 0);
        assert!(acquire(d.path(), LockApp::Cli).is_ok());
    }

    #[test]
    fn a_lock_held_here_by_a_running_process_counts() {
        let d = tempfile::tempdir().unwrap();
        let mut child = long_process().spawn().unwrap();
        stamp(d.path(), "cli", child.id(), &host_name(), 0);
        let r = acquire(d.path(), LockApp::Cli);
        let _ = child.kill();
        let _ = child.wait();
        assert!(r.is_err());
    }

    #[test]
    fn a_lock_from_another_process_with_this_ones_id_is_not_ours() {
        // Two containers sharing a folder can both be process 1.
        let d = tempfile::tempdir().unwrap();
        stamp(d.path(), "cli", std::process::id(), &host_name(), 0);
        assert!(acquire(d.path(), LockApp::Cli).is_err());
    }

    #[test]
    fn a_lock_from_another_namespace_is_never_judged_by_its_process_id() {
        let d = tempfile::tempdir().unwrap();
        let mut child = short_process().spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        let at = now_ms();
        write(
            d.path(),
            &LockInfo {
                app: "cli".into(),
                pid,
                host: host_name(),
                token: "other".into(),
                started_at: at,
                heartbeat_at: at,
                pid_ns: Some("pid:[1]".into()),
            },
        )
        .unwrap();
        assert!(acquire(d.path(), LockApp::Cli).is_err());
    }

    #[test]
    fn the_app_stops_only_when_the_command_line_takes_its_folder() {
        let d = tempfile::tempdir().unwrap();
        let mine = acquire(d.path(), LockApp::Desktop).unwrap();
        assert_eq!(beat(d.path(), LockApp::Desktop, &mine).unwrap(), Beat::Kept);
        stamp(d.path(), "cli", 2, "server", 0);
        match beat(d.path(), LockApp::Desktop, &mine).unwrap() {
            Beat::Lost(h) => assert_eq!((h.app.as_str(), h.host.as_str()), ("cli", "server")),
            other => panic!("{other:?}"),
        }
        // A stale command line lock still means it took the folder at some point.
        age_file(d.path(), STALE.as_secs() + 5);
        assert!(matches!(beat(d.path(), LockApp::Desktop, &mine).unwrap(), Beat::Lost(_)));
    }

    #[test]
    fn the_app_keeps_watching_while_another_desktop_build_holds_the_folder() {
        let d = tempfile::tempdir().unwrap();
        let mine = acquire(d.path(), LockApp::Desktop).unwrap();
        stamp(d.path(), "desktop", 2, "macbook", 0);
        assert_eq!(beat(d.path(), LockApp::Desktop, &mine).unwrap(), Beat::Kept);
        assert_eq!(read(d.path()).unwrap().token, "other", "a live lock of another build is left alone");
        // That build quits without removing its lock: once stale, the app takes it back,
        // so a command line starting now is refused instead of syncing beside it.
        stamp(d.path(), "desktop", 2, "macbook", STALE.as_millis() as u64 + 5_000);
        age_file(d.path(), STALE.as_secs() + 5);
        assert_eq!(beat(d.path(), LockApp::Desktop, &mine).unwrap(), Beat::Kept);
        assert_eq!(read(d.path()).unwrap().token, mine.token);
        assert!(acquire(d.path(), LockApp::Cli).is_err());
        // And a command line that takes it later is still noticed.
        stamp(d.path(), "cli", 3, "server", 0);
        assert!(matches!(beat(d.path(), LockApp::Desktop, &mine).unwrap(), Beat::Lost(_)));
    }

    #[test]
    fn a_vanished_folder_is_never_made_again_by_a_heartbeat() {
        // An unplugged disk or a deleted vault: writing the lock back would
        // re-create the folder (with only `.context` in it) where it was.
        for app in [LockApp::Desktop, LockApp::Cli] {
            let d = tempfile::tempdir().unwrap();
            let root = d.path().join("Vault");
            std::fs::create_dir(&root).unwrap();
            let mine = acquire(&root, app).unwrap();
            std::fs::remove_dir_all(&root).unwrap();
            let _ = beat(&root, app, &mine);
            assert!(!root.exists(), "the heartbeat made the folder again");
            assert!(acquire(&root, app).is_err());
            assert!(!root.exists(), "taking the lock made the folder again");
        }
    }

    #[test]
    fn a_removed_lock_is_written_again() {
        for app in [LockApp::Desktop, LockApp::Cli] {
            let d = tempfile::tempdir().unwrap();
            let mine = acquire(d.path(), app).unwrap();
            std::fs::remove_file(lock_path(d.path())).unwrap();
            assert_eq!(beat(d.path(), app, &mine).unwrap(), Beat::Kept);
            assert_eq!(read(d.path()).unwrap().token, mine.token);
            if app == LockApp::Desktop {
                // (A command line in this same process reads its own token as its own.)
                assert!(acquire(d.path(), LockApp::Cli).is_err(), "a command line must not start beside it");
            }
            std::fs::write(lock_path(d.path()), b"not json").unwrap();
            assert_eq!(beat(d.path(), app, &mine).unwrap(), Beat::Kept);
            assert_eq!(read(d.path()).unwrap().token, mine.token);
        }
    }

    #[test]
    fn the_command_line_stops_when_any_other_app_takes_its_folder() {
        let d = tempfile::tempdir().unwrap();
        let mine = acquire(d.path(), LockApp::Cli).unwrap();
        stamp(d.path(), "desktop", 2, "macbook", 0);
        assert!(matches!(beat(d.path(), LockApp::Cli, &mine).unwrap(), Beat::Lost(_)));
    }

    #[test]
    fn a_held_lock_is_released_when_dropped() {
        let d = tempfile::tempdir().unwrap();
        let sink: Sink = Arc::new(crate::events::NoSink);
        let held = hold(d.path(), LockApp::Cli, sink).unwrap();
        assert!(read(d.path()).is_some());
        drop(held);
        assert!(read(d.path()).is_none());
    }
}
