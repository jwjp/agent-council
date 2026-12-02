use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    path::{Component, Path, PathBuf},
};

#[derive(Serialize)]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub directory: bool,
    pub fingerprint: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct AttachmentHint {
    pub path: String,
    #[serde(default)]
    pub fingerprint: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
pub struct SavedDraft {
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentHint>,
}

impl SavedDraft {
    pub fn read(value: Option<serde_json::Value>, fallback: &str) -> Self {
        match value {
            Some(serde_json::Value::String(text)) => Self {
                text,
                attachments: Vec::new(),
            },
            Some(value) => serde_json::from_value(value).unwrap_or_else(|_| Self {
                text: fallback.into(),
                attachments: Vec::new(),
            }),
            None => Self {
                text: fallback.into(),
                attachments: Vec::new(),
            },
        }
    }

    pub fn validate(&self) -> Result<()> {
        anyhow::ensure!(self.text.len() <= 64000, "Draft is too long");
        anyhow::ensure!(self.attachments.len() <= 20, "Too many selected files");
        anyhow::ensure!(
            self.attachments.iter().all(|hint| hint.path.len() <= 1024
                && hint
                    .fingerprint
                    .as_ref()
                    .is_some_and(|value| value.len() <= 128)
                && self.text.contains(&format!("@{{{}}}", hint.path))),
            "Invalid draft file selection"
        );
        Ok(())
    }
}

#[derive(Serialize)]
pub struct Listing {
    pub entries: Vec<Entry>,
    pub truncated: bool,
}

pub(crate) fn visible(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.starts_with('.')
        && !matches!(
            lower.as_str(),
            "node_modules"
                | "target"
                | "dist"
                | "build"
                | "venv"
                | "__pycache__"
                | "vendor"
                | "multi_ai_runs"
                | "web-dist"
        )
}

fn relative_path(path: &Path) -> String {
    path.components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn fingerprint(metadata: &std::fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
    format!(
        "m:{}:{}",
        metadata.len(),
        modified.map_or(0, |time| time.as_nanos())
    )
}

pub fn selection_fingerprint(
    folder: &str,
    profiles: &[crate::model::AgentProfile],
    relative: &str,
) -> Result<String> {
    let selected = attachments(folder, profiles, &format!("@{{{relative}}}"), &[])?;
    anyhow::ensure!(
        selected.len() == 1 && selected[0] == relative,
        "Invalid selected project file"
    );
    let path = Path::new(folder).canonicalize()?.join(relative);
    let metadata = std::fs::metadata(&path)?;
    // Bound hashing work during a UI selection. Large files retain metadata detection.
    if metadata.len() > 16 * 1024 * 1024 {
        return Ok(fingerprint(&metadata));
    }
    let mut reader = std::io::BufReader::new(std::fs::File::open(path)?);
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let count = reader.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        hasher.update(&chunk[..count]);
    }
    Ok(format!("sha256:{:x}", hasher.finalize()))
}

pub(crate) fn private_dirs(profiles: &[crate::model::AgentProfile]) -> Vec<PathBuf> {
    let mut private = vec![crate::model::data_dir()];
    for provider in crate::agent_accounts::PROVIDERS {
        private.push(crate::agent_accounts::managed_root(provider));
        private.push(crate::agent_accounts::default_dir(provider));
    }
    private.extend(
        profiles
            .iter()
            .map(|profile| PathBuf::from(&profile.config_dir)),
    );
    private
        .into_iter()
        .filter_map(|path| path.canonicalize().ok())
        .collect()
}

pub fn attachments(
    folder: &str,
    profiles: &[crate::model::AgentProfile],
    request: &str,
    hints: &[AttachmentHint],
) -> Result<Vec<String>> {
    let root = Path::new(folder).canonicalize()?;
    let private = private_dirs(profiles);
    let re = regex::Regex::new(r"@\{([^{}]+)\}")?;
    let mut selected = Vec::new();
    for capture in re.captures_iter(request) {
        let relative = capture[1].to_owned();
        if selected.contains(&relative) {
            continue;
        }
        anyhow::ensure!(
            selected.len() < 20 && relative.len() <= 1024,
            "Select at most 20 project files"
        );
        let path = Path::new(&relative);
        anyhow::ensure!(
            path.components()
                .all(|part| matches!(part, Component::Normal(_))
                    && visible(&part.as_os_str().to_string_lossy())),
            "Invalid selected project file"
        );
        anyhow::ensure!(
            !relative.chars().any(char::is_control),
            "Invalid selected project file"
        );
        let candidate = root.join(path);
        let resolved = candidate
            .canonicalize()
            .context("Selected project file is missing")?;
        anyhow::ensure!(
            resolved == candidate
                && resolved.starts_with(&root)
                && resolved.is_file()
                && !private.iter().any(|dir| resolved.starts_with(dir)),
            "Selected project file is outside the project scope"
        );
        if let Some(hint) = hints
            .iter()
            .find(|hint| hint.path == relative)
            .and_then(|hint| hint.fingerprint.as_deref())
        {
            let actual = if hint.starts_with("sha256:") {
                selection_fingerprint(folder, profiles, &relative)?
            } else {
                let metadata = fingerprint(&std::fs::metadata(&resolved)?);
                if hint.starts_with("m:") {
                    metadata
                } else {
                    metadata.trim_start_matches("m:").to_owned()
                }
            };
            anyhow::ensure!(
                actual == hint,
                "Selected project file changed. Remove it and select it again."
            );
        }
        selected.push(relative);
    }
    anyhow::ensure!(
        hints.iter().all(|hint| selected.contains(&hint.path)),
        "Attachment is not present in the request"
    );
    Ok(selected)
}

// Validate planned paths, including new files, without treating them as an OS sandbox.
pub(crate) fn planned_paths(settings: &crate::model::Settings, paths: &[String]) -> Result<()> {
    anyhow::ensure!(
        !paths.is_empty() && paths.len() <= 20,
        "A task needs 1–20 project file paths."
    );
    let root = Path::new(&settings.folder).canonicalize()?;
    let mut private = private_dirs(&settings.agent_profiles);
    private.extend(
        settings
            .references
            .iter()
            .filter_map(|p| Path::new(p).canonicalize().ok()),
    );
    for raw in paths {
        anyhow::ensure!(
            !raw.is_empty()
                && raw.len() <= 1024
                && !raw.contains('\\')
                && !raw.contains(':')
                && !raw.chars().any(char::is_control),
            "Invalid task file path."
        );
        let path = Path::new(raw);
        anyhow::ensure!(
            path.components()
                .all(|p| matches!(p, Component::Normal(_))
                    && visible(&p.as_os_str().to_string_lossy())),
            "Task paths must be visible project-relative files."
        );
        let candidate = root.join(path);
        let mut ancestor = candidate.as_path();
        let name = path
            .file_name()
            .context("A task path must name a file")?
            .to_string_lossy()
            .to_ascii_lowercase();
        anyhow::ensure!(
            !matches!(
                name.as_str(),
                "auth.json"
                    | "credentials.json"
                    | "secrets.json"
                    | "secrets.yaml"
                    | "secrets.yml"
                    | "secrets.toml"
                    | "secrets.txt"
            ),
            "Task path is a private credential file."
        );
        loop {
            match std::fs::symlink_metadata(ancestor) {
                Ok(meta) => {
                    anyhow::ensure!(
                        !meta.file_type().is_symlink() && ancestor.canonicalize()? == ancestor,
                        "Task path uses a symlink."
                    );
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    ancestor = ancestor.parent().context("Invalid task path")?
                }
                Err(e) => return Err(e.into()),
            }
        }
        anyhow::ensure!(
            !candidate.is_dir() && !private.iter().any(|p| candidate.starts_with(p)),
            "Task path is private or read-only."
        );
    }
    Ok(())
}

pub fn list(
    folder: &str,
    profiles: &[crate::model::AgentProfile],
    relative: &str,
    query: &str,
) -> Result<Listing> {
    anyhow::ensure!(
        relative.len() <= 1024 && query.len() <= 100,
        "File query is too long"
    );
    let root = Path::new(folder).canonicalize()?;
    let private = private_dirs(profiles);
    let relative = Path::new(relative);
    anyhow::ensure!(
        relative
            .components()
            .all(|part| matches!(part, Component::Normal(_))),
        "Invalid project path"
    );
    anyhow::ensure!(
        relative
            .components()
            .all(|part| visible(&part.as_os_str().to_string_lossy())),
        "Excluded project path"
    );
    let start = root.join(relative);
    anyhow::ensure!(
        start.canonicalize()? == start && start.is_dir(),
        "Folder is outside the project"
    );
    let searching = !query.trim().is_empty();
    let needle = query.trim().to_lowercase();
    let mut pending = vec![start];
    let mut entries = Vec::new();
    let mut visited = 0;
    let mut truncated = false;
    while let Some(dir) = pending.pop() {
        let mut children = std::fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
        children.sort_by_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        for child in children {
            visited += 1;
            if visited > 10_000 || entries.len() >= 200 {
                truncated = true;
                break;
            }
            let name = child.file_name().to_string_lossy().into_owned();
            if !visible(&name) || name.chars().any(char::is_control) {
                continue;
            }
            let kind = child.file_type()?;
            if kind.is_symlink() || (!kind.is_file() && !kind.is_dir()) {
                continue;
            }
            let path = child.path();
            if path.canonicalize()? != path || private.iter().any(|dir| path.starts_with(dir)) {
                continue;
            }
            let path = path.strip_prefix(&root)?;
            let display = relative_path(path);
            if !searching || display.to_lowercase().contains(&needle) {
                entries.push(Entry {
                    path: display,
                    name,
                    directory: kind.is_dir(),
                    fingerprint: if kind.is_file() {
                        Some(fingerprint(&child.metadata()?))
                    } else {
                        None
                    },
                });
            }
            if searching && kind.is_dir() {
                pending.push(root.join(path));
            }
        }
        if truncated || !searching {
            break;
        }
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
    });
    Ok(Listing { entries, truncated })
}

#[derive(Serialize)]
pub struct Preview {
    pub path: String,
    pub name: String,
    pub text: String,
    pub line: Option<usize>,
    pub truncated: bool,
    pub start_line: usize,
}

fn target(raw: &str) -> Result<(String, Option<usize>)> {
    let decoded = urlencoding::decode(raw)
        .context("Invalid file link")?
        .into_owned();
    let mut path = decoded.trim().to_owned();
    if let Some(p) = path.strip_prefix("file:///") {
        path = if cfg!(windows) {
            p.to_owned()
        } else {
            format!("/{p}")
        };
    }
    anyhow::ensure!(
        !path.contains('\0') && !path.starts_with("//") && !path.starts_with(r"\\"),
        "Unsupported file link"
    );
    let mut line = None;
    if let Some((p, fragment)) = path.rsplit_once('#') {
        line = fragment
            .strip_prefix('L')
            .and_then(|s| s.split('-').next()?.parse().ok());
        path = p.to_owned();
    }
    let re = regex::Regex::new(r":(\d+)(?::\d+)?$")?;
    if let Some(c) = re.captures(&path) {
        line = c[1].parse().ok();
        path.truncate(c.get(0).unwrap().start());
    }
    anyhow::ensure!(!path.is_empty(), "Choose a file link");
    Ok((path, line.filter(|&n| n > 0)))
}

pub fn read(
    folder: &str,
    references: &[String],
    profiles: &[crate::model::AgentProfile],
    raw: &str,
) -> Result<Preview> {
    let (link, line) = target(raw)?;
    let path = Path::new(&link);
    let candidates = if path.is_absolute() {
        vec![path.to_path_buf()]
    } else {
        std::iter::once(folder)
            .chain(references.iter().map(String::as_str))
            .flat_map(|p| {
                let root = Path::new(p);
                let mut candidates = vec![root.join(path)];
                if let Some(name) = root.file_name() {
                    if let Ok(relative) = path.strip_prefix(name) {
                        candidates.push(root.join(relative));
                    }
                }
                candidates
            })
            .collect::<Vec<PathBuf>>()
    };
    let path = candidates
        .into_iter()
        .find_map(|p| p.canonicalize().ok().filter(|p| p.is_file()))
        .context("File not found in the project or reference folders.")?;
    let allowed = std::iter::once(folder)
        .chain(references.iter().map(String::as_str))
        .filter_map(|p| Path::new(p).canonicalize().ok())
        .any(|root| path.starts_with(root));
    anyhow::ensure!(
        allowed,
        "This file is outside the project and reference folders."
    );
    anyhow::ensure!(
        !crate::agent_accounts::PROVIDERS
            .into_iter()
            .flat_map(|provider| [
                crate::agent_accounts::managed_root(provider),
                crate::agent_accounts::default_dir(provider),
            ])
            .chain(
                profiles
                    .iter()
                    .map(|profile| PathBuf::from(&profile.config_dir))
            )
            .any(|folder| folder
                .canonicalize()
                .is_ok_and(|root| path.starts_with(root))),
        "Agent account folders are private."
    );
    const MAX: u64 = 512 * 1024;
    let mut bytes = Vec::new();
    std::fs::File::open(&path)?
        .take(MAX + 1)
        .read_to_end(&mut bytes)?;
    let mut truncated = bytes.len() as u64 > MAX;
    bytes.truncate(MAX as usize);
    anyhow::ensure!(
        !bytes.contains(&0),
        "This file is binary and cannot be previewed as text."
    );
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    let lines = text.split('\n').collect::<Vec<_>>();
    let start = if lines.len() > 3000 {
        line.unwrap_or(1)
            .saturating_sub(1200)
            .min(lines.len() - 3000)
    } else {
        0
    };
    if lines.len() > 3000 {
        text = lines[start..start + 3000].join("\n");
        truncated = true;
    }
    Ok(Preview {
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        path: path.to_string_lossy().trim_start_matches(r"\\?\").into(),
        text,
        line,
        truncated,
        start_line: start + 1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn links_preserve_drive_colons_and_line_numbers() {
        assert_eq!(
            target("C:/work/main.py:8:2").unwrap(),
            ("C:/work/main.py".into(), Some(8))
        );
        assert_eq!(
            target("src/My%20file.rs#L12-L18").unwrap(),
            ("src/My file.rs".into(), Some(12))
        );
        #[cfg(unix)]
        assert_eq!(
            target("file:///Users/tester/main.rs#L8").unwrap(),
            ("/Users/tester/main.rs".into(), Some(8))
        );
    }
    #[test]
    fn preview_resolves_references_but_rejects_escape() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let project = root.join("project");
        let reference = root.join("reference");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir(&reference).unwrap();
        std::fs::write(reference.join("한글.rs"), "first\n둘째").unwrap();
        std::fs::write(root.join("outside.txt"), "private").unwrap();
        std::fs::write(project.join("binary.dat"), [0, 1, 2, 3]).unwrap();
        let p = project.to_str().unwrap();
        let refs = vec![reference.to_string_lossy().into_owned()];
        let preview = read(p, &refs, &[], "한글.rs:2").unwrap();
        assert_eq!(preview.line, Some(2));
        assert!(preview.text.contains("둘째"));
        assert!(read(p, &refs, &[], "../outside.txt").is_err());
        assert!(read(p, &refs, &[], "binary.dat").is_err());
        std::fs::write(
            project.join("long.txt"),
            (1..=7000)
                .map(|n| format!("line {n}"))
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        let long = read(p, &refs, &[], "long.txt:6000").unwrap();
        assert!(long.start_line > 1 && long.truncated);
        assert_eq!(long.text.split('\n').count(), 3000);
        assert!(long.text.contains("line 6000"));
        assert!(read(p, &refs, &[], "javascript:alert(1)").is_err());
        assert!(root
            .canonicalize()
            .unwrap()
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn project_listing_searches_nested_files_without_hidden_or_generated_paths() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        std::fs::create_dir(root.join("node_modules")).unwrap();
        std::fs::create_dir(root.join(".private")).unwrap();
        std::fs::create_dir_all(root.join("profiles/claude-login")).unwrap();
        std::fs::write(root.join("src/nested/main.rs"), "fn main() {}").unwrap();
        std::fs::write(root.join("node_modules/hidden.rs"), "").unwrap();
        std::fs::write(root.join(".private/key.rs"), "").unwrap();
        std::fs::write(root.join("profiles/claude-login/secret.rs"), "").unwrap();
        let folder = root.to_str().unwrap();
        let profiles = vec![crate::model::AgentProfile {
            name: "claude-extra".into(),
            config_dir: root
                .join("profiles/claude-login")
                .to_string_lossy()
                .into_owned(),
            display_name: None,
        }];
        let top = list(folder, &[], "", "").unwrap();
        assert_eq!(
            top.entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            ["profiles", "src"]
        );
        let found = list(folder, &[], "", "main").unwrap();
        assert_eq!(found.entries.len(), 1);
        assert_eq!(found.entries[0].path, "src/nested/main.rs");
        assert!(list(folder, &profiles, "", "secret")
            .unwrap()
            .entries
            .is_empty());
        assert!(list(folder, &[], "../", "").is_err());
        assert!(list(folder, &[], "node_modules", "").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn selected_files_are_scoped_and_rechecked_before_job_start() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/main.rs"), "first").unwrap();
        std::fs::write(root.join(".secret"), "private").unwrap();
        let folder = root.to_str().unwrap();
        let listed = list(folder, &[], "src", "").unwrap();
        let hint = AttachmentHint {
            path: "src/main.rs".into(),
            fingerprint: listed.entries[0].fingerprint.clone(),
        };
        assert_eq!(
            attachments(folder, &[], "Fix @{src/main.rs}", &[hint.clone()]).unwrap(),
            ["src/main.rs"]
        );
        std::fs::write(root.join("src/main.rs"), "changed content").unwrap();
        assert!(attachments(folder, &[], "Fix @{src/main.rs}", &[hint])
            .unwrap_err()
            .to_string()
            .contains("changed"));
        assert!(attachments(folder, &[], "Check @{../outside}", &[]).is_err());
        assert!(attachments(folder, &[], "Check @{.secret}", &[]).is_err());
        std::fs::write(root.join("src/main.rs"), "aaaaa").unwrap();
        let hashed = AttachmentHint {
            path: "src/main.rs".into(),
            fingerprint: Some(selection_fingerprint(folder, &[], "src/main.rs").unwrap()),
        };
        std::fs::write(root.join("src/main.rs"), "bbbbb").unwrap();
        assert!(attachments(folder, &[], "Fix @{src/main.rs}", &[hashed])
            .unwrap_err()
            .to_string()
            .contains("changed"));
        let saved = SavedDraft {
            text: "Fix @{src/main.rs}".into(),
            attachments: vec![AttachmentHint {
                path: "src/main.rs".into(),
                fingerprint: Some("sha256:test".into()),
            }],
        };
        saved.validate().unwrap();
        let restored = SavedDraft::read(Some(serde_json::to_value(saved).unwrap()), "");
        assert_eq!(restored.attachments[0].path, "src/main.rs");
        assert_eq!(
            SavedDraft::read(Some(serde_json::json!("old draft")), "").text,
            "old draft"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
