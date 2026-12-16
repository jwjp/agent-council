//! Bounded, disposable working copies. These prevent accidental shared writes, not
//! access to the original folder by full-access tools. Never modify the Git index.
use crate::{files, model::Settings};
use anyhow::{ensure, Context, Result};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const FILE_LIMIT: usize = 16 * 1024 * 1024;
const TOTAL_LIMIT: usize = 128 * 1024 * 1024;
type Snapshot = BTreeMap<String, Vec<u8>>;

fn merge_lease(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Permit our rename and readers, but fail if any writer still has the
        // original inode open. Hold this handle through publication and rollback.
        options.share_mode(0x1 | 0x4); // FILE_SHARE_READ | FILE_SHARE_DELETE
    }
    let file = options
        .open(path)
        .context("Original file is busy or unavailable; changes were not applied")?;
    #[cfg(unix)]
    fs2::FileExt::try_lock_exclusive(&file).context("Original file is locked")?;
    Ok(file)
}

pub(crate) struct Workspace {
    pub(crate) root: PathBuf,
    base: Snapshot,
    private: Vec<PathBuf>,
    retained: std::sync::atomic::AtomicBool,
}

fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink() && path.canonicalize()? == path,
        "Workspace file uses a symlink or is not a regular file"
    );
    ensure!(
        meta.len() <= FILE_LIMIT as u64,
        "Delegation file exceeds 16 MiB"
    );
    let mut bytes = Vec::new();
    File::open(path)?
        .take((FILE_LIMIT + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= FILE_LIMIT, "Delegation file exceeds 16 MiB");
    Ok(Some(bytes))
}

fn snapshot(root: &Path, private: &[PathBuf]) -> Result<Snapshot> {
    let mut pending = vec![root.to_owned()];
    let mut result = Snapshot::new();
    let mut count = 0;
    let mut total = 0;
    while let Some(dir) = pending.pop() {
        for child in fs::read_dir(dir)? {
            let child = child?;
            count += 1;
            ensure!(count <= 12000, "Delegation copy exceeds 12000 entries");
            let path = child.path();
            let name = child.file_name().to_string_lossy().into_owned();
            if !files::visible(&name)
                || name.chars().any(char::is_control)
                || private.iter().any(|p| path.starts_with(p))
            {
                continue;
            }
            let kind = child.file_type()?;
            if kind.is_symlink() {
                continue;
            }
            ensure!(
                path.canonicalize()? == path,
                "Delegation copy contains a linked path"
            );
            if kind.is_dir() {
                pending.push(path);
            } else if kind.is_file() {
                let relative = path
                    .strip_prefix(root)?
                    .to_str()
                    .context("Delegation needs UTF-8 paths")?
                    .replace('\\', "/");
                // Match the private-file rules used to validate task assignments.
                if [
                    "auth.json",
                    "credentials.json",
                    "secrets.json",
                    "secrets.yaml",
                    "secrets.yml",
                    "secrets.toml",
                    "secrets.txt",
                ]
                .contains(&name.to_ascii_lowercase().as_str())
                {
                    continue;
                }
                let bytes = read(&path)?.context("Project changed while copying")?;
                total += bytes.len();
                ensure!(
                    result.len() < 4000 && total <= TOTAL_LIMIT,
                    "Delegation copy exceeds 4000 files or 128 MiB"
                );
                result.insert(relative, bytes);
            }
        }
    }
    Ok(result)
}

impl Workspace {
    pub(crate) fn create(settings: &Settings) -> Result<Self> {
        let source = Path::new(&settings.folder).canonicalize()?;
        let mut private = files::private_dirs(&settings.agent_profiles);
        private.extend(
            settings
                .references
                .iter()
                .filter_map(|p| Path::new(p).canonicalize().ok()),
        );
        let base = snapshot(&source, &private)?;
        let container = std::env::temp_dir().canonicalize()?;
        let root = container.join(format!("agent-council-task-{}", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&root)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&root)?;
        let workspace = Self {
            root: root.canonicalize()?,
            base,
            private,
            retained: std::sync::atomic::AtomicBool::new(false),
        };
        for (relative, bytes) in &workspace.base {
            let target = workspace.root.join(relative);
            fs::create_dir_all(target.parent().unwrap())?;
            fs::write(&target, bytes)?;
            fs::set_permissions(&target, fs::metadata(source.join(relative))?.permissions())?;
        }
        Ok(workspace)
    }

    pub(crate) fn merge(&self, settings: &Settings, assigned: &[String]) -> Result<usize> {
        self.merge_inner(settings, assigned).map_err(|error| {
            self.retain();
            anyhow::anyhow!(
                "{error:#}. Changes retained in local temporary copy: {}",
                self.root.display()
            )
        })
    }

    pub(crate) fn retain(&self) {
        self.retained
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    fn merge_inner(&self, settings: &Settings, assigned: &[String]) -> Result<usize> {
        files::planned_paths(settings, assigned)?;
        for path in assigned {
            read(&self.root.join(path))?;
        }
        let source = Path::new(&settings.folder).canonicalize()?;
        let after = snapshot(&self.root, &[])?;
        let names: BTreeSet<_> = self.base.keys().chain(after.keys()).collect();
        let mut changes = Vec::new();
        let mut leases = Vec::new();
        for path in names {
            if self.base.get(path) == after.get(path) {
                continue;
            }
            ensure!(
                assigned.iter().any(|a| path_key(a) == path_key(path)),
                "Worker changed unassigned file: {path}. No changes from this task were applied."
            );
            ensure!(
                !self
                    .private
                    .iter()
                    .any(|p| source.join(path).starts_with(p)),
                "Private merge target"
            );
            if source.join(path).exists() {
                leases.push(merge_lease(&source.join(path))?);
            }
            let current = read(&source.join(path))?;
            if current.as_ref() == after.get(path) {
                continue;
            }
            ensure!(current.as_ref() == self.base.get(path), "Merge conflict: {path} changed in the original project. No changes from this task were applied.");
            changes.push((path.clone(), after.get(path).cloned()));
        }
        // Check every path before touching any destination. Publish with create-new
        // semantics so a file created concurrently is never silently overwritten.
        let mut applied: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
        let result = (|| -> Result<()> {
            for (path, bytes) in &changes {
                files::planned_paths(settings, &[path.clone()])?;
                let target = source.join(path);
                fs::create_dir_all(target.parent().unwrap())?;
                ensure!(
                    read(&target)?.as_ref() == self.base.get(path),
                    "Merge conflict: {path} changed before application"
                );
                let backup = if self.base.contains_key(path) {
                    let backup = target
                        .with_file_name(format!(".agent-council-{}.bak", uuid::Uuid::new_v4()));
                    fs::rename(&target, &backup)?;
                    applied.push((target.clone(), Some(backup.clone())));
                    ensure!(
                        read(&backup)?.as_ref() == self.base.get(path),
                        "Merge conflict: {path} changed during application"
                    );
                    Some(backup)
                } else {
                    applied.push((target.clone(), None));
                    None
                };
                if let Some(bytes) = bytes {
                    let prepared = target
                        .with_file_name(format!(".agent-council-{}.tmp", uuid::Uuid::new_v4()));
                    let publish = (|| -> Result<()> {
                        let mut file = OpenOptions::new()
                            .write(true)
                            .create_new(true)
                            .open(&prepared)?;
                        file.write_all(bytes)?;
                        file.sync_all()?;
                        if let Some(backup) = &backup {
                            fs::set_permissions(&prepared, fs::metadata(backup)?.permissions())?;
                        }
                        // Unlike rename, this cannot overwrite a file created since validation.
                        fs::hard_link(&prepared, &target)?;
                        Ok(())
                    })();
                    let _ = fs::remove_file(prepared);
                    publish?;
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            // Restore only files still equal to our proposal; preserve intervening edits.
            let mut recovery = Vec::new();
            for ((target, backup), (_, proposed)) in applied.iter().zip(changes.iter()).rev() {
                if read(target).ok().flatten().as_ref() == proposed.as_ref() {
                    if target.exists() {
                        let _ = fs::remove_file(target);
                    }
                }
                if let Some(backup) = backup {
                    if fs::hard_link(backup, target).is_ok() {
                        let _ = fs::remove_file(backup);
                    } else {
                        recovery.push(backup.display().to_string());
                    }
                }
            }
            anyhow::bail!("{error}. Merge stopped. Recovery backups: {recovery:?}");
        }
        for (_, backup) in applied {
            if let Some(path) = backup {
                let _ = fs::remove_file(path);
            }
        }
        Ok(changes.len())
    }
}

pub(crate) fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.into()
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        // Only the UUID directory created by this instance, never a computed user path.
        if !self.retained.load(std::sync::atomic::Ordering::Relaxed)
            && self.root.parent().and_then(|p| p.canonicalize().ok())
                == std::env::temp_dir().canonicalize().ok()
            && self
                .root
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("agent-council-task-"))
            && self.root.canonicalize().ok().as_ref() == Some(&self.root)
        {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn project() -> (PathBuf, Settings) {
        let dir = std::env::temp_dir().join(format!("council-copy-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let s = Settings {
            folder: dir.to_string_lossy().into(),
            ..Settings::default()
        };
        (dir, s)
    }
    #[test]
    fn copies_dirty_bytes_and_merges_add_modify_delete_without_git() {
        let (root, s) = project();
        fs::write(root.join("a.md"), b"dirty\r\n").unwrap();
        fs::write(root.join("delete.md"), b"remove").unwrap();
        fs::write(root.join("auth.json"), b"private").unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join(".git/index"), b"untouched index").unwrap();
        let w = Workspace::create(&s).unwrap();
        assert_eq!(fs::read(w.root.join("a.md")).unwrap(), b"dirty\r\n");
        assert!(!w.root.join(".git").exists());
        assert!(!w.root.join("auth.json").exists());
        fs::write(w.root.join("a.md"), b"updated\r\n").unwrap();
        fs::remove_file(w.root.join("delete.md")).unwrap();
        fs::create_dir(w.root.join("new")).unwrap();
        fs::write(w.root.join("new/file.bin"), [0, 255, 1]).unwrap();
        assert_eq!(
            w.merge(
                &s,
                &["a.md".into(), "delete.md".into(), "new/file.bin".into()]
            )
            .unwrap(),
            3
        );
        assert_eq!(fs::read(root.join("a.md")).unwrap(), b"updated\r\n");
        assert!(!root.join("delete.md").exists());
        assert_eq!(fs::read(root.join("new/file.bin")).unwrap(), [0, 255, 1]);
        assert_eq!(
            fs::read(root.join(".git/index")).unwrap(),
            b"untouched index"
        );
        drop(w);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn conflicts_and_out_of_scope_edits_apply_nothing_and_preserve_proposals() {
        let (root, s) = project();
        fs::write(root.join("a.md"), b"before").unwrap();
        fs::write(root.join("b.md"), b"before").unwrap();
        let w = Workspace::create(&s).unwrap();
        fs::write(w.root.join("a.md"), b"worker").unwrap();
        fs::write(w.root.join("b.md"), b"worker").unwrap();
        assert!(w
            .merge(&s, &["a.md".into()])
            .unwrap_err()
            .to_string()
            .contains("unassigned"));
        assert_eq!(fs::read(root.join("a.md")).unwrap(), b"before");
        fs::write(root.join("b.md"), b"user").unwrap();
        assert!(w
            .merge(&s, &["a.md".into(), "b.md".into()])
            .unwrap_err()
            .to_string()
            .contains("Merge conflict"));
        assert_eq!(fs::read(root.join("a.md")).unwrap(), b"before");
        assert_eq!(fs::read(root.join("b.md")).unwrap(), b"user");
        let copy = w.root.clone();
        drop(w);
        assert!(copy.exists());
        assert!(
            copy.parent().unwrap().canonicalize().unwrap()
                == std::env::temp_dir().canonicalize().unwrap()
        );
        fs::remove_dir_all(copy).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(windows)]
    #[test]
    fn active_original_writer_prevents_replacement() {
        let (root, s) = project();
        fs::write(root.join("a.md"), b"before").unwrap();
        let w = Workspace::create(&s).unwrap();
        fs::write(w.root.join("a.md"), b"worker").unwrap();
        let _editor = OpenOptions::new()
            .write(true)
            .open(root.join("a.md"))
            .unwrap();
        let error = w.merge(&s, &["a.md".into()]).unwrap_err().to_string();
        assert!(error.contains("busy"));
        assert_eq!(fs::read(root.join("a.md")).unwrap(), b"before");
        w.retained
            .store(false, std::sync::atomic::Ordering::Relaxed);
        drop(w);
        drop(_editor);
        fs::remove_dir_all(root).unwrap();
    }
}
