//! Big files (videos): read once, sent and fetched in pieces, continued after a
//! restart. Everything smaller keeps the one-request transfers of
//! [`crate::attachments`].
//!
//! Three things live here because they need the disk:
//!  - the one read that gives a file its sha256 AND one sha256 per upload part,
//!    remembered by file identity, so a rename or a move never reads it again;
//!  - a download that grows in `.context/partial/` piece by piece and only
//!    becomes the real file once all of it is there and hashes right;
//!  - how much room the disk has left.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tokio::io::AsyncWriteExt;

use crate::attachments::{self, DownloadOutcome};
use crate::error::{AppError, AppResult};
use crate::notefile::FileSha;
use crate::vault::{require_vault_root, resolve_in_vault};

/// Everything one read of a big file told us.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LargeFileSums {
    pub sha256: String,
    pub size: u64,
    #[serde(skip)]
    pub mtime_ns: i64,
    /// Length of every part but the last.
    pub part_bytes: u64,
    /// One sha256 per part, in order: what each sent part is compared with.
    pub part_sha256: Vec<String>,
}

/// Prefix of the error when a file was written to while it was being read.
pub const CHANGED_DURING_READ: &str = "file changed while it was read";

/// Size and mtime of a regular file (a link is not one).
fn stamp(abs: &Path) -> AppResult<(u64, i64)> {
    let meta = std::fs::symlink_metadata(abs)?;
    if !meta.is_file() {
        return Err(AppError::new("not a file"));
    }
    Ok((meta.len(), attachments::mtime_ns(&meta)))
}

/// Read a file once: its sha256 and the sha256 of each part of `part_bytes`.
/// Refused when the file changed underneath the read.
pub fn read_sums(abs: &Path, part_bytes: u64) -> AppResult<LargeFileSums> {
    if part_bytes == 0 {
        return Err(AppError::new("invalid part size"));
    }
    let before = stamp(abs)?;
    let mut file = std::fs::File::open(abs)?;
    let mut buf = vec![0u8; 1 << 20];
    let mut whole = FileSha::new();
    let mut part = FileSha::new();
    let mut in_part = 0u64;
    let mut size = 0u64;
    let mut parts = Vec::new();
    loop {
        // Never across a part's end, so each chunk belongs to one part.
        let want = (part_bytes - in_part).min(buf.len() as u64) as usize;
        let n = match file.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        };
        whole.update(&buf[..n]);
        part.update(&buf[..n]);
        in_part += n as u64;
        size += n as u64;
        if in_part == part_bytes {
            parts.push(std::mem::replace(&mut part, FileSha::new()).hex());
            in_part = 0;
        }
    }
    if in_part > 0 {
        parts.push(part.hex());
    }
    let after = stamp(abs)?;
    if before != after || after.0 != size {
        return Err(AppError::new(CHANGED_DURING_READ));
    }
    Ok(LargeFileSums { sha256: whole.hex(), size, mtime_ns: after.1, part_bytes, part_sha256: parts })
}

/// Copy `src` to the new file `to`, noting on the way what [`read_sums`] would:
/// a video from another disk is then never read a second time. `moved` hears
/// how many bytes arrived so far and stops the copy by answering `false`
/// (`Ok(None)`). The caller removes `to` when this did not finish.
pub fn copy_with_sums(
    src: &Path,
    to: &Path,
    part_bytes: u64,
    mut moved: impl FnMut(u64) -> bool,
) -> std::io::Result<Option<LargeFileSums>> {
    use std::io::Write;
    let mut from = std::fs::File::open(src)?;
    let mut out = std::fs::File::create(to)?;
    let mut buf = vec![0u8; 1 << 20];
    let (mut whole, mut part) = (FileSha::new(), FileSha::new());
    let (mut in_part, mut size) = (0u64, 0u64);
    let mut parts = Vec::new();
    loop {
        let want = (part_bytes - in_part).min(buf.len() as u64) as usize;
        let n = match from.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        out.write_all(&buf[..n])?;
        whole.update(&buf[..n]);
        part.update(&buf[..n]);
        in_part += n as u64;
        size += n as u64;
        if in_part == part_bytes {
            parts.push(std::mem::replace(&mut part, FileSha::new()).hex());
            in_part = 0;
        }
        if !moved(size) {
            return Ok(None);
        }
    }
    if in_part > 0 {
        parts.push(part.hex());
    }
    out.sync_all()?;
    drop(out);
    let mtime_ns = attachments::mtime_ns(&std::fs::metadata(to)?);
    Ok(Some(LargeFileSums { sha256: whole.hex(), size, mtime_ns, part_bytes, part_sha256: parts }))
}

/// Make `to` a copy of `src` that shares its space on the disk (macOS, same
/// volume). `false`: not possible here, copy the bytes instead.
#[cfg(target_os = "macos")]
pub fn clone_file(src: &Path, to: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    let c = |p: &Path| std::ffi::CString::new(p.as_os_str().as_bytes()).ok();
    let (Some(a), Some(b)) = (c(src), c(to)) else { return false };
    // SAFETY: both paths end in NUL.
    if unsafe { libc::clonefile(a.as_ptr(), b.as_ptr(), 0) } != 0 {
        return false;
    }
    // A copy made here: this app's own permissions, and new today. A locked
    // source gives a locked copy, which could not be renamed into place.
    // SAFETY: the path ends in NUL.
    let ready = unsafe { libc::chflags(b.as_ptr(), 0) } == 0
        && std::fs::set_permissions(to, std::fs::Permissions::from_mode(0o644)).is_ok()
        && std::fs::File::options()
            .write(true)
            .open(to)
            .and_then(|f| f.set_modified(std::time::SystemTime::now()))
            .is_ok();
    if !ready {
        let _ = std::fs::remove_file(to);
    }
    ready
}

#[cfg(not(target_os = "macos"))]
pub fn clone_file(_: &Path, _: &Path) -> bool {
    false
}

/// Do these two places lie on the same disk?
#[cfg(unix)]
pub fn same_disk(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    matches!((std::fs::metadata(a), std::fs::metadata(b)), (Ok(a), Ok(b)) if a.dev() == b.dev())
}

#[cfg(not(unix))]
pub fn same_disk(_: &Path, _: &Path) -> bool {
    false
}

/// The file a listing or a saved sum is about, wherever it lives now.
pub fn file_key(abs: &Path) -> Option<String> {
    crate::index::file_identity(abs)
}

// ---- Downloads -------------------------------------------------------------

/// Where unfinished downloads wait: hidden, never synced, never indexed.
const PARTIAL_DIR: &str = ".context/partial";

/// The partial file of one version. Named by its sha256, so the same video
/// listed in two folders continues the same download, and a new version never
/// continues an old one.
fn partial_path(vault: &Path, sha256: &str) -> AppResult<PathBuf> {
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::new("invalid sha256"));
    }
    require_vault_root(vault)?;
    Ok(vault.join(PARTIAL_DIR).join(format!("{}.part", sha256.to_ascii_lowercase())))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialDownload {
    pub sha256: String,
    pub bytes: u64,
}

/// Every unfinished download of this vault.
pub fn list_partials(vault: &Path) -> AppResult<Vec<PartialDownload>> {
    let dir = vault.join(PARTIAL_DIR);
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(sha) = name.strip_suffix(".part").filter(|s| s.len() == 64) else { continue };
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            out.push(PartialDownload { sha256: sha.to_string(), bytes: meta.len() });
        }
    }
    out.sort_by(|a, b| a.sha256.cmp(&b.sha256));
    Ok(out)
}

/// Forget an unfinished download (access ended, the file was deleted).
pub fn drop_partial(vault: &Path, sha256: &str) -> AppResult<()> {
    match std::fs::remove_file(partial_path(vault, sha256)?) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// What one piece did.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PieceOutcome {
    /// The store's answer. Anything but 206 (or a whole 200) wrote nothing.
    pub status: u16,
    /// How much of the file is here now.
    pub bytes: u64,
    pub error: Option<String>,
}

/// Fetch the next piece of a file, from wherever the partial stands.
///
/// What arrived before a connection broke is kept, so the next call goes on
/// from there. A store that ignores the range and sends the whole file starts
/// the partial over and takes all of it.
pub async fn fetch_piece(
    vault: &Path,
    url: &str,
    headers: &HashMap<String, String>,
    sha256: &str,
    size: u64,
    piece_bytes: u64,
    server_url: Option<&str>,
) -> AppResult<PieceOutcome> {
    attachments::refuse_local_target(url, server_url).await?;
    let path = partial_path(vault, sha256)?;
    let dir = path.parent().ok_or_else(|| AppError::new("invalid partial path"))?;
    std::fs::create_dir_all(dir)?;
    let mut have = match std::fs::symlink_metadata(&path) {
        Ok(m) if m.is_file() => m.len(),
        Ok(_) => return Err(AppError::new("the partial download is not a file")),
        Err(_) => 0,
    };
    if have > size {
        // Never ours at this length: start again.
        std::fs::remove_file(&path)?;
        have = 0;
    }
    if have == size {
        return Ok(PieceOutcome { status: 206, bytes: have, error: None });
    }
    let end = have.saturating_add(piece_bytes.max(1)).min(size); // exclusive
    let mut map = attachments::header_map(headers)?;
    map.insert(
        reqwest::header::RANGE,
        reqwest::header::HeaderValue::from_str(&format!("bytes={have}-{}", end - 1))
            .map_err(|_| AppError::new("invalid range"))?,
    );
    let mut res = attachments::unless_stuck(attachments::client()?.get(url).headers(map).send())
        .await?
        .map_err(|e| AppError::new(format!("download failed: {}", e.without_url())))?;
    let status = res.status().as_u16();
    let until = match status {
        206 => {
            let want = format!("bytes {have}-{}/{size}", end - 1);
            let got = res
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            if got != want {
                return Err(AppError::new(format!("download failed: asked for {want}, got \"{got}\"")));
            }
            end
        }
        200 => {
            have = 0;
            size
        }
        _ => {
            let mut body = attachments::unless_stuck(res.text()).await?.unwrap_or_default();
            attachments::truncate_at_char_boundary(&mut body, attachments::ERROR_BODY_MAX);
            return Ok(PieceOutcome { status, bytes: have, error: Some(body) });
        }
    };
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(have > 0)
        .truncate(have == 0)
        .open(&path)
        .await?;
    let outcome: AppResult<()> = async {
        while let Some(chunk) = attachments::unless_stuck(res.chunk())
            .await?
            .map_err(|e| AppError::new(format!("download failed: {}", e.without_url())))?
        {
            if have + chunk.len() as u64 > until {
                return Err(AppError::new("download failed: the store sent more than was asked for"));
            }
            file.write_all(&chunk).await?;
            have += chunk.len() as u64;
        }
        Ok(())
    }
    .await;
    // Kept on a failure too: those bytes are good as far as they go, and the
    // whole file is checked before it is used.
    file.flush().await?;
    outcome?;
    if have != until {
        return Err(AppError::new(format!("download failed: {have} of {until} bytes arrived")));
    }
    Ok(PieceOutcome { status, bytes: have, error: None })
}

/// The last step: the whole partial hashes right, the place is still free (or
/// still holds the version it replaces), and it becomes the real file.
///
/// Same guards as `attachments::download_file`: the path comes from the server.
pub fn finish_download(
    vault: &Path,
    rel: &str,
    sha256: &str,
    size: u64,
    tree: bool,
    only_over: Option<&str>,
) -> AppResult<(DownloadOutcome, i64)> {
    attachments::guard_download_target(vault, rel, tree)?;
    let partial = partial_path(vault, sha256)?;
    let abs = resolve_in_vault(vault, rel)?;
    crate::vault::refuse_through_link(vault, rel)?;
    let have = std::fs::symlink_metadata(&partial)?.len();
    if have != size {
        return Err(AppError::new(format!("download failed: {have} of {size} bytes arrived")));
    }
    let got = crate::notefile::sha256_file(&partial)?;
    if !got.eq_ignore_ascii_case(sha256) {
        let _ = std::fs::remove_file(&partial);
        return Err(AppError::new(format!("downloaded bytes hash to {got}, expected {sha256}")));
    }
    if !attachments::still_replaceable(&abs, only_over) {
        return Err(AppError::new(attachments::CHANGED_MEANWHILE));
    }
    std::fs::File::open(&partial).and_then(|f| f.sync_all()).ok();
    let parent = abs.parent().ok_or_else(|| AppError::new("attachment has no parent directory"))?;
    let name = abs
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| AppError::new("invalid file name"))?
        .to_string();
    let created = attachments::create_dirs_tracked(parent)?;
    attachments::mark_from_elsewhere(&partial, &name);
    // Refused (on Windows, the file held open by another program): the partial
    // stays complete, so trying again costs no download.
    if let Err(e) = std::fs::rename(&partial, &abs) {
        attachments::remove_created_dirs(&created);
        return Err(e.into());
    }
    let mtime = stamp(&abs)?.1;
    Ok((DownloadOutcome { status: 200, bytes: size, sha256: got }, mtime))
}

// ---- Room on the disk ------------------------------------------------------

/// Bytes this user may still write on the disk holding `path`; `None` when the
/// system won't say.
#[cfg(unix)]
pub fn free_space(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: the path ends in NUL, and the struct is plain numbers the call fills.
    unsafe {
        #[cfg(target_os = "macos")]
        {
            // statvfs counts in 32 bits on macOS, too few for a big disk.
            let mut s: libc::statfs = std::mem::zeroed();
            (libc::statfs(c.as_ptr(), &mut s) == 0).then(|| s.f_bavail as u64 * s.f_bsize as u64)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut s: libc::statvfs = std::mem::zeroed();
            (libc::statvfs(c.as_ptr(), &mut s) == 0).then(|| s.f_bavail as u64 * s.f_frsize as u64)
        }
    }
}

#[cfg(windows)]
pub fn free_space(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, free: *mut u64, total: *mut u64, all: *mut u64) -> i32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: the path ends in NUL; the two optional outputs may be null.
    let ok = unsafe {
        GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut())
    };
    (ok != 0).then_some(free)
}

#[cfg(not(any(unix, windows)))]
pub fn free_space(_: &Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::{list_binaries_cached, ByteRange, DeferLarge};
    use crate::notefile::sha256_file;
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
    }

    fn sample(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i.wrapping_mul(31) ^ (i >> 8)) as u8).collect()
    }

    fn sha(bytes: &[u8]) -> String {
        crate::attachments::sha256_bytes(bytes)
    }

    /// How the pretend store answers one request.
    #[derive(Clone, Copy, PartialEq)]
    enum Answer {
        Range,
        /// Says it sends the range, then hangs up after this many bytes.
        CutAfter(usize),
        /// Ignores the range (an old proxy).
        Whole,
        Refuse,
        /// Another range than the one asked for.
        WrongRange,
    }

    /// A store holding one file. Returns its address and the ranges asked for.
    fn store(bytes: Vec<u8>, answers: Vec<Answer>) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v", listener.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for i in 0.. {
                let Ok((mut sock, _)) = listener.accept() else { return };
                let mut head = Vec::new();
                let mut b = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") && sock.read(&mut b).unwrap_or(0) == 1 {
                    head.push(b[0]);
                }
                let head = String::from_utf8_lossy(&head).to_lowercase();
                let range = head.lines().find_map(|l| l.strip_prefix("range: bytes=")).unwrap_or("").to_string();
                log.lock().unwrap().push(range.clone());
                let (a, z) = range.split_once('-').unwrap();
                let (a, z): (usize, usize) = (a.parse().unwrap(), z.parse().unwrap());
                let how = answers.get(i).copied().unwrap_or(Answer::Range);
                let part = &bytes[a..=z];
                let total = bytes.len();
                let (line, body, cut) = match how {
                    Answer::Whole => (format!("200 OK\r\ncontent-length: {total}"), &bytes[..], total),
                    Answer::Refuse => ("403 Forbidden\r\ncontent-length: 2".into(), &b"no"[..], 2),
                    Answer::WrongRange => (
                        format!("206 P\r\ncontent-range: bytes 0-{}/{total}\r\ncontent-length: {}", part.len() - 1, part.len()),
                        part,
                        part.len(),
                    ),
                    _ => (
                        format!("206 P\r\ncontent-range: bytes {a}-{z}/{total}\r\ncontent-length: {}", part.len()),
                        part,
                        if let Answer::CutAfter(n) = how { n } else { part.len() },
                    ),
                };
                let _ = sock.write_all(format!("HTTP/1.1 {line}\r\nconnection: close\r\n\r\n").as_bytes());
                let _ = sock.write_all(&body[..cut.min(body.len())]);
            }
        });
        (url, asked)
    }

    fn piece(vault: &Path, url: &str, bytes: &[u8], len: u64) -> AppResult<PieceOutcome> {
        block_on(fetch_piece(vault, url, &HashMap::new(), &sha(bytes), bytes.len() as u64, len, None))
    }

    #[test]
    fn one_read_gives_the_whole_and_every_part() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("v.mp4");
        for (len, part) in [(0usize, 7u64), (1, 7), (7, 7), (8, 7), (3_000_000, 1 << 20), (2 << 20, 1 << 20)] {
            let bytes = sample(len);
            std::fs::write(&path, &bytes).unwrap();
            let s = read_sums(&path, part).unwrap();
            assert_eq!(s.sha256, sha(&bytes));
            assert_eq!(s.sha256, sha256_file(&path).unwrap());
            assert_eq!(s.part_sha256, bytes.chunks(part as usize).map(sha).collect::<Vec<_>>());
            assert_eq!(s.size, len as u64);
        }
    }

    #[test]
    fn a_big_file_nobody_read_is_listed_as_present_without_a_sha() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        std::fs::write(vault.join("big.mp4"), sample(100)).unwrap();
        std::fs::write(vault.join("small.png"), sample(99)).unwrap();
        let index = crate::index::Index::open_in_memory().unwrap();
        let list = || {
            let before = index.attachment_hash_cache().unwrap();
            let known = |abs: &Path, size: u64, mtime: i64| {
                index.large_file_sums(&file_key(abs)?, size, mtime).unwrap().map(|s| s.sha256)
            };
            let l = list_binaries_cached(vault, &before, Some(&DeferLarge { from_bytes: 100, known: &known })).unwrap();
            index.save_attachment_hash_cache(&before, &l.cache).unwrap();
            l.items.into_iter().map(|i| (i.rel_path, i.sha256)).collect::<Vec<_>>()
        };
        assert_eq!(list(), vec![("big.mp4".into(), None), ("small.png".into(), Some(sha(&sample(99))))]);

        let sums = read_sums(&vault.join("big.mp4"), 16).unwrap();
        index.save_large_file_sums(&file_key(&vault.join("big.mp4")).unwrap(), &sums).unwrap();
        assert_eq!(list()[0], ("big.mp4".into(), Some(sums.sha256.clone())));

        // Moved and renamed: still known, nothing read again.
        std::fs::create_dir(vault.join("Films")).unwrap();
        std::fs::rename(vault.join("big.mp4"), vault.join("Films/a.mp4")).unwrap();
        assert_eq!(list()[0], ("Films/a.mp4".into(), Some(sums.sha256.clone())));
        // Written to: not known any more, and still there.
        std::fs::write(vault.join("Films/a.mp4"), sample(101)).unwrap();
        assert_eq!(list()[0], ("Films/a.mp4".into(), None));
    }

    /// A read that finishes while a listing runs keeps its row.
    #[test]
    fn a_listing_never_drops_a_sha_saved_while_it_ran() {
        let index = crate::index::Index::open_in_memory().unwrap();
        let e = |n: u64| crate::attachments::HashEntry { size: n, mtime_ns: n as i64, sha256: format!("{n}") };
        let map = |rows: &[(&str, u64)]| rows.iter().map(|(p, n)| (p.to_string(), e(*n))).collect::<HashMap<_, _>>();
        index.save_attachment_hash_cache(&HashMap::new(), &map(&[("a", 1), ("gone", 2), ("edited.mp4", 3)])).unwrap();
        let before = index.attachment_hash_cache().unwrap();
        index.remember_attachment_hash("new.mp4", &e(4)).unwrap();
        index.remember_attachment_hash("edited.mp4", &e(5)).unwrap();
        index.save_attachment_hash_cache(&before, &map(&[("a", 1)])).unwrap();
        assert_eq!(index.attachment_hash_cache().unwrap(), map(&[("a", 1), ("new.mp4", 4), ("edited.mp4", 5)]));
    }

    #[test]
    fn a_download_grows_in_pieces_and_lands_only_when_whole() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let bytes = sample(1000);
        let id = sha(&bytes);
        let (url, asked) = store(bytes.clone(), vec![Answer::Range, Answer::CutAfter(30), Answer::Range]);
        assert_eq!(piece(vault, &url, &bytes, 400).unwrap().bytes, 400);
        assert!(!vault.join("Films").exists());
        assert!(finish_download(vault, "Films/v.mp4", &id, 1000, true, Some("")).is_err());
        // Cut off: what arrived is kept, and the next piece starts there.
        assert!(piece(vault, &url, &bytes, 400).is_err());
        assert_eq!(list_partials(vault).unwrap(), vec![PartialDownload { sha256: id.clone(), bytes: 430 }]);
        assert_eq!(piece(vault, &url, &bytes, 400).unwrap().bytes, 830);
        assert_eq!(piece(vault, &url, &bytes, 400).unwrap().bytes, 1000);
        assert_eq!(*asked.lock().unwrap(), ["0-399", "400-799", "430-829", "830-999"]);
        // Complete: nothing more is asked for.
        assert_eq!(piece(vault, &url, &bytes, 400).unwrap().bytes, 1000);
        assert_eq!(asked.lock().unwrap().len(), 4);

        let (out, _) = finish_download(vault, "Films/v.mp4", &id, 1000, true, Some("")).unwrap();
        assert_eq!((out.bytes, out.sha256), (1000, id));
        assert_eq!(std::fs::read(vault.join("Films/v.mp4")).unwrap(), bytes);
        assert!(list_partials(vault).unwrap().is_empty());
    }

    #[test]
    fn a_store_without_ranges_sends_it_whole_and_a_refusal_writes_nothing() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let bytes = sample(500);
        let (url, _) = store(bytes.clone(), vec![Answer::Range, Answer::Refuse, Answer::WrongRange, Answer::Whole]);
        assert_eq!(piece(vault, &url, &bytes, 100).unwrap().bytes, 100);
        let refused = piece(vault, &url, &bytes, 100).unwrap();
        assert_eq!((refused.status, refused.bytes, refused.error.as_deref()), (403, 100, Some("no")));
        assert!(piece(vault, &url, &bytes, 100).is_err());
        assert_eq!(piece(vault, &url, &bytes, 100).unwrap().bytes, 500);
        finish_download(vault, "v.mp4", &sha(&bytes), 500, true, None).unwrap();
        assert_eq!(std::fs::read(vault.join("v.mp4")).unwrap(), bytes);
    }

    #[test]
    fn damaged_bytes_never_land_and_a_file_changed_here_is_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let bytes = sample(300);
        let id = sha(&bytes);
        let (url, _) = store(bytes.clone(), vec![]);
        piece(vault, &url, &bytes, 300).unwrap();
        let partial = vault.join(".context/partial").join(format!("{id}.part"));
        let mut bad = bytes.clone();
        bad[150] ^= 1;
        std::fs::write(&partial, &bad).unwrap();
        let err = finish_download(vault, "v.mp4", &id, 300, true, None).unwrap_err();
        assert!(err.to_string().contains("hash to"), "{err}");
        assert!(!partial.exists() && !vault.join("v.mp4").exists());

        piece(vault, &url, &bytes, 300).unwrap();
        std::fs::write(vault.join("v.mp4"), b"mine").unwrap();
        let err = finish_download(vault, "v.mp4", &id, 300, true, Some(&sha(b"old"))).unwrap_err();
        assert!(err.to_string().contains(crate::attachments::CHANGED_MEANWHILE));
        assert_eq!(std::fs::read(vault.join("v.mp4")).unwrap(), b"mine");
        // The guards on a server's path hold here too.
        for rel in [".context/x.mp4", "../x.mp4", "Notes/a.md"] {
            assert!(finish_download(vault, rel, &id, 300, true, None).is_err(), "{rel}");
        }
        for name in ["../../x", "abc", ""] {
            assert!(drop_partial(vault, name).is_err());
        }
        drop_partial(vault, &id).unwrap();
        drop_partial(vault, &id).unwrap();
        assert!(list_partials(vault).unwrap().is_empty());
    }

    #[test]
    fn a_part_that_is_not_what_was_read_is_never_sent_whole() {
        let tmp = tempfile::tempdir().unwrap();
        let vault = tmp.path();
        let bytes = sample(64);
        std::fs::write(vault.join("v.mp4"), &bytes).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/p", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            while let Ok((mut sock, _)) = listener.accept() {
                let mut all = Vec::new();
                let mut b = [0u8; 4096];
                while let Ok(n) = sock.read(&mut b) {
                    all.extend_from_slice(&b[..n]);
                    let end = all.windows(4).position(|w| w == b"\r\n\r\n");
                    if n == 0 || end.is_some_and(|e| all.len() - e - 4 >= 32) {
                        break;
                    }
                }
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\netag: \"x\"\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            }
        });
        let send = |sha256: String| {
            block_on(crate::attachments::upload_file(
                vault, "v.mp4", &url, "PUT", &HashMap::new(),
                Some(ByteRange { start: 32, end: 64, sha256: Some(sha256) }), Some("whole"), Some(64), None,
            ))
        };
        assert_eq!(send(sha(&bytes[32..])).unwrap().etag.as_deref(), Some("\"x\""));
        let err = send(sha(&bytes[..32])).unwrap_err();
        assert!(err.to_string().starts_with(crate::attachments::CHANGED_DURING_UPLOAD), "{err}");
    }

    #[test]
    fn the_disk_says_how_much_room_is_left() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(free_space(tmp.path()).is_some_and(|b| b > 0));
        assert_eq!(free_space(&tmp.path().join("nothing-here")), None);
    }
}
