//! Copying files and folders into the vault, one after another.
//!
//! A drop can be a terabyte of videos, so an import is a list with a place in
//! it: worked out first, then copied file by file. A big one is saved (in the
//! app's own folder, never the vault: only what the person chose here may ever
//! be read) and goes on after a restart. A file appears in the vault only once
//! all of it is there, so each can sync while the next is still being copied.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use baalda_core::large_files::{self, LargeFileSums};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::import_export::{join_rel, normalized_name};
use crate::vault::{is_allowed_file, is_ignored_name, resolve_in_vault};

/// From this size a file is cloned where the disk can, and its checksums are
/// noted while it is copied. The sync layer's own line (`LARGE_FILE_BYTES`).
const LARGE_FILE: u64 = 100 * 1024 * 1024;
/// The upload's part size (`UPLOAD_PART_BYTES`).
const PART_BYTES: u64 = 16 * 1024 * 1024;
/// Room left on the disk by an import that brings big files.
const KEEP_FREE: u64 = 5 * 1024 * 1024 * 1024;
/// A shorter import is over before anyone could quit: not saved.
const SAVE_FROM_BYTES: u64 = 50 * 1024 * 1024;
const SAVE_FROM_FILES: usize = 200;

/// Outcome of an import, surfaced to the UI.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    /// Vault-relative paths of the created top-level items (notes/folders),
    /// so the UI can focus/refresh them.
    pub imported: Vec<String>,
    /// Total files copied (including nested files and attachments).
    pub files: usize,
    /// Files/dirs left out (ignored names, links) or not copied (`failed`).
    pub skipped: usize,
    /// Every file that could not be copied, with why.
    pub failed: Vec<ImportFailure>,
    /// Files copied that Baalda neither shows nor syncs (their type is not one
    /// it knows). Before, nobody was told that only this computer has them.
    #[serde(default)]
    pub unsynced: Vec<String>,
    /// Files the whole import has.
    pub total: usize,
    /// Nothing was copied: the disk is this many bytes short.
    pub missing_bytes: Option<u64>,
    /// The person stopped it, or its vault was closed (it goes on there later).
    pub stopped: Option<Stop>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFailure {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stop {
    /// By the person: over.
    Cancelled,
    /// The vault was closed: goes on when it is open again.
    Paused,
}

/// What an import that cannot go on right now is waiting for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Waiting {
    /// The drive the files are on was unplugged.
    Drive,
    /// The disk of the vault is full.
    Space,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub files: usize,
    pub total: usize,
    pub bytes: u64,
    pub total_bytes: u64,
    pub waiting: Option<Waiting>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    src: PathBuf,
    /// The folder it goes into, and the name it gets there.
    parent: String,
    name: String,
    size: u64,
    /// Chosen by itself, not inside a chosen folder.
    top: bool,
}

/// One import: everything it copies and how far it is.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    vault: PathBuf,
    dirs: Vec<String>,
    items: Vec<Item>,
    next: usize,
    /// Where `items[next]` is being written, and the temporary file it grows in.
    writing: Option<(String, String)>,
    #[serde(default)]
    summary: ImportSummary,
}

/// The import's surroundings: its owner, the screen, the index, the saved list.
pub trait Host {
    fn stop(&self) -> Option<Stop> {
        None
    }
    fn progress(&mut self, _: &ImportProgress) {}
    fn save(&mut self, _: &Job) {}
    /// A big file landed with its checksums known.
    fn sums(&mut self, _abs: &Path, _: &LargeFileSums) {}
    fn wait(&mut self) {
        std::thread::sleep(Duration::from_secs(3));
    }
    fn free(&self, path: &Path) -> Option<u64> {
        large_files::free_space(path)
    }
    /// Is the drive this file was on gone?
    fn unplugged(&self, src: &Path) -> bool {
        drive_of(src).is_some_and(|d| !d.exists())
    }
}

/// A vault-relative path under `parent_rel` that doesn't already exist,
/// inserting ` (N)` before the extension (files) or after the name (dirs).
fn unique_rel(vault: &Path, parent_rel: &str, name: &str, is_dir: bool, taken: &[String]) -> AppResult<String> {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && !is_dir => name.split_at(i),
        _ => (name, ""),
    };
    for i in 0..10_000 {
        // The first clash is " (1)", as sync names a second file (`numberedPath.ts`).
        let candidate = if i == 0 { name.to_string() } else { format!("{stem} ({i}){ext}") };
        let rel = join_rel(parent_rel, &candidate);
        if !resolve_in_vault(vault, &rel)?.exists() && !taken.contains(&rel) {
            return Ok(rel);
        }
    }
    Err(AppError::new("could not find a free name"))
}

fn reason(e: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        NotFound => "it is no longer there".into(),
        PermissionDenied => "this app may not read it".into(),
        _ => e.to_string(),
    }
}

/// The disk `path` is on: its mount point (macOS, Linux) or drive (Windows).
#[cfg(unix)]
fn drive_of(path: &Path) -> Option<PathBuf> {
    // By name, since a drive that is gone can't be asked: the systems put
    // removable disks in these folders.
    let mut c = path.components();
    let depth = match path.to_str()? {
        p if p.starts_with("/Volumes/") => 3,
        p if p.starts_with("/run/media/") => 5,
        p if p.starts_with("/media/") => 4,
        p if p.starts_with("/mnt/") => 3,
        _ => return None,
    };
    let root: PathBuf = c.by_ref().take(depth).collect();
    Some(root)
}

#[cfg(not(unix))]
fn drive_of(path: &Path) -> Option<PathBuf> {
    use std::path::Component;
    match path.components().next()? {
        Component::Prefix(p) => Some(PathBuf::from(format!("{}\\", p.as_os_str().to_string_lossy()))),
        _ => None,
    }
}

impl Job {
    /// Work out what goes where. Nothing is written yet.
    pub fn plan(vault: &Path, dest_rel: &str, sources: &[String]) -> Self {
        let mut job = Self {
            vault: vault.to_path_buf(),
            dirs: Vec::new(),
            items: Vec::new(),
            next: 0,
            writing: None,
            summary: ImportSummary::default(),
        };
        for src in sources {
            let src = Path::new(src);
            let name = src.file_name().and_then(|n| n.to_str()).unwrap_or("");
            match src.metadata() {
                _ if name.is_empty() || is_ignored_name(name) => job.summary.skipped += 1,
                Ok(m) if m.is_dir() => match unique_rel(vault, dest_rel, name, true, &job.dirs) {
                    Ok(root) => {
                        job.dirs.push(root.clone());
                        job.summary.imported.push(root.clone());
                        job.plan_dir(src, &root);
                    }
                    Err(e) => job.fail(name, e.to_string()),
                },
                // Everything keeps its real name and extension; only
                // `.markdown` is normalized to `.md`. Nothing is rerouted.
                Ok(m) if m.is_file() => job.items.push(Item {
                    src: src.to_path_buf(),
                    parent: dest_rel.to_string(),
                    name: normalized_name(name),
                    size: m.len(),
                    top: true,
                }),
                Ok(_) => job.summary.skipped += 1,
                Err(e) => job.fail(name, reason(&e)),
            }
        }
        job.summary.total = job.items.len();
        job
    }

    fn plan_dir(&mut self, dir: &Path, rel: &str) {
        let entries = match std::fs::read_dir(dir) {
            Ok(e) => e,
            Err(e) => return self.fail(rel, reason(&e)),
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().to_string();
            let kind = entry.file_type();
            if is_ignored_name(&name) {
                self.summary.skipped += 1;
            } else if kind.as_ref().is_ok_and(|t| t.is_dir()) {
                let child = join_rel(rel, &name);
                self.dirs.push(child.clone());
                self.plan_dir(&entry.path(), &child);
            } else if kind.as_ref().is_ok_and(|t| t.is_file()) {
                self.items.push(Item {
                    src: entry.path(),
                    parent: rel.to_string(),
                    name: normalized_name(&name),
                    size: entry.metadata().map_or(0, |m| m.len()),
                    top: false,
                });
            } else {
                self.summary.skipped += 1;
            }
        }
    }

    pub fn vault(&self) -> &Path {
        &self.vault
    }

    fn fail(&mut self, name: &str, reason: String) {
        self.summary.skipped += 1;
        self.summary.failed.push(ImportFailure { name: name.to_string(), reason });
    }

    fn total_bytes(&self) -> u64 {
        self.items.iter().map(|i| i.size).sum()
    }

    /// Worth keeping across a restart?
    fn is_long(&self) -> bool {
        self.items.len() >= SAVE_FROM_FILES || self.total_bytes() >= SAVE_FROM_BYTES
    }

    /// Bytes the disk is short of, for what is still to copy.
    fn missing(&self, host: &impl Host) -> Option<u64> {
        let mut need = 0u64;
        for i in &self.items[self.next..] {
            // On one Mac disk a copy shares the space of the original.
            let shares = cfg!(target_os = "macos") && i.size >= LARGE_FILE && large_files::same_disk(&i.src, &self.vault);
            if !shares {
                need += i.size;
            }
        }
        let keep = if need >= LARGE_FILE { KEEP_FREE } else { 0 };
        let short = (need + keep).saturating_sub(host.free(&self.vault)?);
        (short > 0).then_some(short)
    }

    /// Copy what is still to copy, from where it stopped.
    pub fn run(&mut self, host: &mut impl Host) -> ImportSummary {
        if self.next == 0 && self.writing.is_none() {
            if let Some(short) = self.missing(host) {
                return ImportSummary { missing_bytes: Some(short), total: self.items.len(), ..Default::default() };
            }
            for rel in &self.dirs {
                if let Ok(abs) = resolve_in_vault(&self.vault, rel) {
                    let _ = std::fs::create_dir_all(abs);
                }
            }
        }
        let total_bytes = self.total_bytes();
        let mut before: u64 = self.items[..self.next].iter().map(|i| i.size).sum();
        while let Some(item) = self.items.get(self.next).cloned() {
            if let Some(s) = host.stop() {
                return self.ended(s);
            }
            let at = ImportProgress {
                files: self.next,
                total: self.items.len(),
                bytes: before,
                total_bytes,
                waiting: None,
            };
            host.progress(&at);
            match self.copy_one(&item, host, &at) {
                Ok(Some(rel)) => {
                    self.summary.files += 1;
                    if !is_allowed_file(&item.name) {
                        self.summary.unsynced.push(rel.clone());
                    }
                    if item.top {
                        self.summary.imported.push(rel);
                    }
                }
                Ok(None) => return self.ended(host.stop().unwrap_or(Stop::Cancelled)),
                Err(e) => {
                    let waiting = if host.unplugged(&item.src) {
                        Some(Waiting::Drive)
                    } else if e.kind() == std::io::ErrorKind::StorageFull {
                        Some(Waiting::Space)
                    } else {
                        None
                    };
                    if waiting.is_some() {
                        // Nothing is given up: the same file again, once it can.
                        host.progress(&ImportProgress { waiting, ..at });
                        host.wait();
                        continue;
                    }
                    self.fail(&item.name, reason(&e));
                }
            }
            before += item.size;
            self.next += 1;
            self.writing = None;
            if self.is_long() {
                host.save(self);
            }
        }
        self.summary.clone()
    }

    fn ended(&self, stop: Stop) -> ImportSummary {
        ImportSummary { stopped: Some(stop), ..self.summary.clone() }
    }

    /// Copy one file. `Ok(None)`: stopped on the way.
    fn copy_one(&mut self, item: &Item, host: &mut impl Host, at: &ImportProgress) -> std::io::Result<Option<String>> {
        let io = |e: AppError| std::io::Error::other(e.to_string());
        // Interrupted on this very file: it is either all there, or its
        // temporary file is in the way.
        if let Some((rel, tmp)) = self.writing.take() {
            if let Ok(tmp) = resolve_in_vault(&self.vault, &tmp) {
                let _ = std::fs::remove_file(tmp);
            }
            let there = resolve_in_vault(&self.vault, &rel).ok().and_then(|p| p.metadata().ok());
            if there.is_some_and(|m| m.is_file() && m.len() == item.size) {
                return Ok(Some(rel));
            }
        }
        let rel = unique_rel(&self.vault, &item.parent, &item.name, false, &[]).map_err(io)?;
        let abs = resolve_in_vault(&self.vault, &rel).map_err(io)?;
        let parent = abs.parent().ok_or_else(|| std::io::Error::other("no folder"))?;
        // The shape the clean-up at vault open knows (`temp_sibling_pid`).
        static N: AtomicU64 = AtomicU64::new(0);
        let tmp_name = format!(".import.{}.{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        let tmp = parent.join(&tmp_name);
        self.writing = Some((rel.clone(), join_rel(rel.rsplit_once('/').map_or("", |(p, _)| p), &tmp_name)));
        if self.is_long() {
            host.save(self);
        }
        std::fs::create_dir_all(parent)?;
        let mut sums = None;
        let copied = if item.size >= LARGE_FILE && large_files::clone_file(&item.src, &tmp) {
            Ok(true)
        } else if item.size >= LARGE_FILE {
            let mut told = Instant::now();
            large_files::copy_with_sums(&item.src, &tmp, PART_BYTES, |n| {
                if told.elapsed() >= Duration::from_millis(250) {
                    told = Instant::now();
                    host.progress(&ImportProgress { bytes: at.bytes + n, ..at.clone() });
                }
                host.stop().is_none()
            })
            .map(|s| {
                sums = s;
                sums.is_some()
            })
        } else {
            // The copy gets this app's own permissions, never a read-only source's.
            std::fs::File::open(&item.src).and_then(|mut from| {
                let mut to = std::fs::File::create(&tmp)?;
                std::io::copy(&mut from, &mut to).map(|_| true)
            })
        };
        match copied.and_then(|done| if done { std::fs::rename(&tmp, &abs).map(|_| true) } else { Ok(false) }) {
            Ok(true) => {
                if let Some(s) = &sums {
                    host.sums(&abs, s);
                }
                Ok(Some(rel))
            }
            other => {
                let _ = std::fs::remove_file(&tmp);
                other.map(|_| None)
            }
        }
    }
}

struct Plain;
impl Host for Plain {}

/// Plan and copy in one go, with nobody watching.
pub fn import_paths(vault: &Path, dest_rel: &str, sources: &[String]) -> ImportSummary {
    Job::plan(vault, dest_rel, sources).run(&mut Plain)
}

// ---- Saved lists -----------------------------------------------------------

/// Write a job's list beside the settings: whole, or not at all.
pub fn save(path: &Path, job: &Job) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(job)?)?;
    std::fs::rename(&tmp, path)
}

/// The unfinished imports of one vault.
pub fn saved(dir: &Path, vault: &Path) -> Vec<(PathBuf, Job)> {
    let mut out: Vec<(PathBuf, Job)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| {
            let job: Job = serde_json::from_slice(&std::fs::read(&p).ok()?).ok()?;
            (job.vault == vault).then_some((p, job))
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Test {
        saved: Option<Job>,
        stop_after: Option<usize>,
        saves: usize,
        waits: usize,
        waiting: Vec<Waiting>,
        free: Option<u64>,
        sums: Vec<LargeFileSums>,
        on_wait: Option<Box<dyn FnMut()>>,
        stops: RefCell<usize>,
    }
    impl Host for Test {
        fn stop(&self) -> Option<Stop> {
            *self.stops.borrow_mut() += 1;
            self.stop_after.filter(|n| *self.stops.borrow() > *n).map(|_| Stop::Paused)
        }
        fn save(&mut self, job: &Job) {
            self.saves += 1;
            self.saved = Some(job.clone());
        }
        fn progress(&mut self, p: &ImportProgress) {
            self.waiting.extend(p.waiting);
        }
        fn sums(&mut self, _: &Path, s: &LargeFileSums) {
            self.sums.push(s.clone());
        }
        fn wait(&mut self) {
            self.waits += 1;
            assert!(self.waits < 50, "waited for ever");
            if let Some(f) = &mut self.on_wait {
                f();
            }
        }
        fn free(&self, _: &Path) -> Option<u64> {
            self.free
        }
        fn unplugged(&self, src: &Path) -> bool {
            self.on_wait.is_some() && !src.ancestors().nth(2).unwrap().join("Videos").exists()
        }
    }

    /// Unplugged and plugged in again: it waits, says so, and misses nothing.
    #[test]
    fn waits_for_the_drive() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("V");
        std::fs::create_dir_all(&vault).unwrap();
        let src = many(tmp.path(), 6);
        let mut job = Job::plan(&vault, "", &[src.to_string_lossy().to_string()]);
        let away = tmp.path().join("away");
        std::fs::rename(&src, &away).unwrap();
        let (back, mut left) = (src.clone(), 3);
        let mut host = Test {
            on_wait: Some(Box::new(move || {
                left -= 1;
                if left == 0 {
                    std::fs::rename(&away, &back).unwrap();
                }
            })),
            ..Default::default()
        };
        // "Sub/…" and "Videos/…" lie at different depths; both under Videos.
        job.items.retain(|i| !i.parent.ends_with("Sub"));
        let n = job.items.len();
        let s = job.run(&mut host);
        assert_eq!((s.files, s.skipped, host.waits), (n, 0, 3));
        assert_eq!(host.waiting, vec![Waiting::Drive; 3]);
    }

    fn many(dir: &Path, n: usize) -> PathBuf {
        let src = dir.join("Videos");
        std::fs::create_dir_all(src.join("Sub")).unwrap();
        for i in 0..n {
            let at = if i % 3 == 0 { src.join("Sub") } else { src.clone() };
            std::fs::write(at.join(format!("{i:04}.mp4")), format!("video {i}")).unwrap();
        }
        src
    }
    fn tree(dir: &Path) -> Vec<(String, String)> {
        let mut out: Vec<_> = walkdir::WalkDir::new(dir)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .map(|e| {
                let rel = e.path().strip_prefix(dir).unwrap().to_string_lossy().to_string();
                (rel, std::fs::read_to_string(e.path()).unwrap())
            })
            .collect();
        out.sort();
        out
    }

    /// Stopped after every possible step and started again from the saved list:
    /// always each file once, never a copy or a leftover.
    #[test]
    fn stopped_anywhere_it_goes_on_with_nothing_missing_or_double() {
        for at in (1..=230).step_by(7) {
            let tmp = tempfile::tempdir().unwrap();
            let vault = tmp.path().join("V");
            std::fs::create_dir_all(&vault).unwrap();
            let src = many(tmp.path(), 210);
            let mut job = Job::plan(&vault, "", &[src.to_string_lossy().to_string()]);
            let mut first = Test { stop_after: Some(at), ..Default::default() };
            let s = job.run(&mut first);
            if at < 210 {
                assert_eq!(s.stopped, Some(Stop::Paused));
                let json = serde_json::to_vec(&first.saved.unwrap_or(job)).unwrap();
                let mut again: Job = serde_json::from_slice(&json).unwrap();
                let s = again.run(&mut Test::default());
                assert_eq!((s.files, s.skipped, s.stopped), (210, 0, None));
            }
            assert_eq!(tree(&vault.join("Videos")), tree(&src), "stopped at {at}");
            assert_eq!(std::fs::read_dir(&vault).unwrap().count(), 1);
        }
    }

    /// Killed between the file landing and the list being saved, or in the
    /// middle of a file.
    #[test]
    fn killed_on_a_file_it_is_neither_doubled_nor_left_half() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("V");
        std::fs::create_dir_all(vault.join("Videos/Sub")).unwrap();
        let src = many(tmp.path(), 201);
        let mut job = Job::plan(&tmp.path().join("V"), "", &[src.to_string_lossy().to_string()]);
        // The plan was made while the folder was new.
        for d in &mut job.dirs {
            *d = d.replacen("Videos (1)", "Videos", 1);
        }
        for i in &mut job.items {
            i.parent = i.parent.replacen("Videos (1)", "Videos", 1);
        }
        let item = job.items[0].clone();
        let rel = format!("{}/{}", item.parent, item.name);
        std::fs::copy(&item.src, vault.join(&rel)).unwrap();
        std::fs::write(vault.join(&item.parent).join(".import.1.0.tmp"), "half").unwrap();
        job.writing = Some((rel, format!("{}/.import.1.0.tmp", item.parent)));
        let s = job.run(&mut Test::default());
        assert_eq!(s.files, 201);
        assert_eq!(tree(&vault.join("Videos")), tree(&src));
    }

    #[test]
    fn names_every_file_that_could_not_be_copied() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("V");
        std::fs::create_dir_all(&vault).unwrap();
        let src = many(tmp.path(), 5);
        let mut job = Job::plan(&vault, "", &[src.to_string_lossy().to_string()]);
        std::fs::remove_file(src.join("0001.mp4")).unwrap();
        let s = job.run(&mut Test::default());
        assert_eq!((s.files, s.skipped), (4, 1));
        assert_eq!(s.failed[0].name, "0001.mp4");
        assert_eq!(s.failed[0].reason, "it is no longer there");
    }

    #[test]
    fn names_the_copied_files_that_do_not_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("V");
        let src = tmp.path().join("Server");
        std::fs::create_dir_all(&vault).unwrap();
        std::fs::create_dir_all(src.join("units")).unwrap();
        for f in ["notes.md", "units/web.service", "units/LICENSE"] {
            std::fs::write(src.join(f), "x").unwrap();
        }
        let s = Job::plan(&vault, "", &[src.to_string_lossy().to_string()]).run(&mut Test::default());
        assert_eq!((s.files, s.skipped), (3, 0));
        assert_eq!(s.unsynced, ["Server/units/LICENSE", "Server/units/web.service"]);
    }

    #[test]
    fn a_full_disk_is_said_before_anything_is_copied() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path().join("V");
        std::fs::create_dir_all(&vault).unwrap();
        let src = many(tmp.path(), 5);
        let need: u64 = tree(&src).iter().map(|(_, c)| c.len() as u64).sum();
        let mut job = Job::plan(&vault, "", &[src.to_string_lossy().to_string()]);
        let s = job.run(&mut Test { free: Some(need - 1), ..Default::default() });
        assert_eq!(s.missing_bytes, Some(1));
        assert_eq!(std::fs::read_dir(&vault).unwrap().count(), 0);
        let s = job.run(&mut Test { free: Some(need), ..Default::default() });
        assert_eq!(s.files, 5);
    }

    #[test]
    fn a_big_file_is_read_once_and_its_checksums_are_right() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("a.mp4");
        let body: Vec<u8> = (0..5_000_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&src, &body).unwrap();
        let to = tmp.path().join("b.mp4");
        let s = large_files::copy_with_sums(&src, &to, 1 << 20, |_| true).unwrap().unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), body);
        assert_eq!(s, large_files::read_sums(&to, 1 << 20).unwrap());
        assert!(large_files::copy_with_sums(&src, &to, 1 << 20, |n| n < 2_000_000).unwrap().is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_clone_is_a_file_of_its_own() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, to) = (tmp.path().join("a"), tmp.path().join("b"));
        std::fs::write(&src, b"video").unwrap();
        let mut p = std::fs::metadata(&src).unwrap().permissions();
        p.set_readonly(true);
        std::fs::set_permissions(&src, p).unwrap();
        assert!(large_files::clone_file(&src, &to));
        std::fs::write(&to, b"edited").unwrap();
        assert_eq!(std::fs::read(&src).unwrap(), b"video");
    }

    #[cfg(unix)]
    #[test]
    fn knows_the_drive_a_file_is_on() {
        for (p, d) in [
            ("/Volumes/SSD/a/b.mp4", Some("/Volumes/SSD")),
            ("/media/ada/SSD/b.mp4", Some("/media/ada/SSD")),
            ("/run/media/ada/SSD/b.mp4", Some("/run/media/ada/SSD")),
            ("/Users/ada/b.mp4", None),
        ] {
            assert_eq!(drive_of(Path::new(p)), d.map(PathBuf::from), "{p}");
        }
        assert!(Plain.unplugged(Path::new("/Volumes/not-a-drive-of-this-computer/a.mp4")));
    }

    #[test]
    fn only_this_vaults_unfinished_imports_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("imports");
        for v in ["V1", "V2"] {
            save(&dir.join(format!("{v}.json")), &Job::plan(&tmp.path().join(v), "", &[])).unwrap();
        }
        let found = saved(&dir, &tmp.path().join("V2"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].1.vault, tmp.path().join("V2"));
    }
}
