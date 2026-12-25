//! Files and folders outside the vault that the person pointed at themselves:
//! picked in a system dialog, or dropped on the window. The commands that read
//! or write outside the vault take only these, or something inside one of them.

use crate::error::{AppError, AppResult};
use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

/// The newest are kept: a drop of very many files is one entry each.
const KEEP: usize = 20_000;

#[derive(Default)]
pub struct HostPaths(Mutex<VecDeque<PathBuf>>);

impl HostPaths {
    pub fn chosen<P: AsRef<Path>>(&self, paths: impl IntoIterator<Item = P>) {
        let mut kept = self.0.lock().unwrap();
        for p in paths {
            let p = p.as_ref();
            // The same place chosen again counts as the newest.
            if kept.len() < 256 {
                kept.retain(|k| k != p);
            }
            kept.push_back(p.to_path_buf());
        }
        while kept.len() > KEEP {
            kept.pop_front();
        }
    }

    pub fn check(&self, path: &str) -> AppResult<()> {
        let p = Path::new(path);
        let plain = p.is_absolute() && !p.components().any(|c| matches!(c, Component::ParentDir));
        if plain && self.0.lock().unwrap().iter().any(|k| p.starts_with(k)) {
            return Ok(());
        }
        Err(AppError::new("choose the file or folder again"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_was_chosen_and_what_is_inside_it() {
        let root = std::env::temp_dir();
        let at = |s: &str| root.join(s).to_string_lossy().to_string();
        let paths = HostPaths::default();
        assert!(paths.check(&at("a.txt")).is_err());
        paths.chosen([at("a.txt"), at("dir")]);
        assert!(paths.check(&at("a.txt")).is_ok());
        assert!(paths.check(&at("dir/x/b.md")).is_ok());
        assert!(paths.check(&at("a.txt.bak")).is_err());
        assert!(paths.check(&at("dir/../other")).is_err());
        assert!(paths.check("a.txt").is_err());
    }
}
