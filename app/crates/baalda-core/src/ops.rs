//! Vault operations shared by the desktop app's commands and the headless
//! client. Each one takes the vault path and returns plain data; the callers
//! own the locking and the threading.

use crate::{notefile, vault};
use std::path::Path;

/// One excluded file's content hash (#401), see [`excluded_hashes_impl`].
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedHash {
    pub path: String,
    pub sha256: String,
    pub is_note: bool,
}

/// sha256 of every surfaced file at or under these EXCLUDED paths (#401),
/// capped at 5000 files. The delete drain pairs a note or binary that vanished
/// with one of these to tell "moved into a folder that doesn't sync" (park it)
/// from a delete. Paths that are not excluded, gone, or links are skipped.
pub fn excluded_hashes_impl(vault: &Path, paths: &[String]) -> Vec<ExcludedHash> {
    const CAP: usize = 5000;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for rel in paths {
        let rel = rel.trim_start_matches('/');
        if rel.is_empty() || vault::rel_path_is_ignored(rel) || !vault::is_excluded_any_kind(vault, rel) {
            continue;
        }
        let Ok(abs) = vault::resolve_in_vault(vault, rel) else { continue };
        let walker = walkdir::WalkDir::new(&abs).follow_links(false).into_iter().filter_entry(|e| {
            e.file_name().to_str().map(|n| !vault::is_ignored_name(n)).unwrap_or(false)
        });
        for entry in walker.flatten() {
            if out.len() >= CAP {
                return out;
            }
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(name) = entry.file_name().to_str() else { continue };
            if !vault::is_allowed_file(name) {
                continue;
            }
            let Ok(r) = entry.path().strip_prefix(vault) else { continue };
            let r = r.to_string_lossy().replace('\\', "/");
            if !seen.insert(r.clone()) {
                continue;
            }
            let Ok(sha) = notefile::sha256_file(entry.path()) else { continue };
            out.push(ExcludedHash { path: r, sha256: sha, is_note: vault::is_note_file(name) });
        }
    }
    out
}
