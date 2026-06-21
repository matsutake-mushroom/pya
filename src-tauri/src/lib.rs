use reqwest::{redirect::Policy, Client};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs,
    io::Write,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::UNIX_EPOCH,
};
use tauri::{ipc::Response, Manager, State};
use url::Url;

const MAX_DOWNLOAD_BYTES: usize = 256 * 1024 * 1024;
const IGNORED_DIRECTORIES: &[&str] = &[".git", "node_modules", "target"];
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
struct Workspace {
    root: Arc<PathBuf>,
}

struct AppState {
    workspace: Workspace,
    cache_dir: PathBuf,
    client: Client,
    package_network: AtomicBool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceInfo {
    root: String,
    display_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceEntry {
    path: String,
    kind: &'static str,
    size: u64,
    modified_ms: Option<u128>,
}

fn normalize_relative(path: &str) -> Result<PathBuf, String> {
    if path.trim().is_empty() {
        return Err("The workspace-relative path is empty.".into());
    }
    if path.contains('\\')
        || path
            .as_bytes()
            .get(1)
            .is_some_and(|separator| *separator == b':')
    {
        return Err(format!(
            "Platform-specific or absolute path is not allowed: {path}"
        ));
    }
    let candidate = Path::new(path);
    let mut normalized = PathBuf::new();
    for component in candidate.components() {
        match component {
            Component::Normal(value) => normalized.push(value),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("Path escapes the workspace: {path}"));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err("The workspace-relative path is empty.".into());
    }
    Ok(normalized)
}

impl Workspace {
    fn new(root: PathBuf) -> Self {
        Self {
            root: Arc::new(root),
        }
    }

    fn validate_existing(&self, relative: &str) -> Result<PathBuf, String> {
        let relative = normalize_relative(relative)?;
        self.reject_symlink_components(&relative)?;
        let path = self.root.join(relative);
        let canonical = fs::canonicalize(&path)
            .map_err(|error| format!("Could not access {}: {error}", path.display()))?;
        if !canonical.starts_with(self.root.as_ref()) {
            return Err("Resolved path escapes the workspace.".into());
        }
        Ok(canonical)
    }

    fn validate_for_write(&self, relative: &str) -> Result<PathBuf, String> {
        let relative = normalize_relative(relative)?;
        self.reject_symlink_components(&relative)?;
        let path = self.root.join(&relative);
        let parent = path
            .parent()
            .ok_or_else(|| "The path has no parent directory.".to_string())?;
        fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create {}: {error}", parent.display()))?;
        self.reject_symlink_components(&relative)?;
        let canonical_parent = fs::canonicalize(parent)
            .map_err(|error| format!("Could not resolve {}: {error}", parent.display()))?;
        if !canonical_parent.starts_with(self.root.as_ref()) {
            return Err("Resolved parent path escapes the workspace.".into());
        }
        Ok(path)
    }

    fn reject_symlink_components(&self, relative: &Path) -> Result<(), String> {
        let mut current = self.root.as_ref().clone();
        for component in relative.components() {
            let Component::Normal(value) = component else {
                return Err("Invalid workspace-relative path.".into());
            };
            current.push(value);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(format!(
                        "Symbolic links are not accessible from the notebook: {}",
                        current.display()
                    ));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(error) => {
                    return Err(format!("Could not inspect {}: {error}", current.display()));
                }
            }
        }
        Ok(())
    }
}

fn workspace_argument() -> Result<PathBuf, String> {
    let mut positional: Option<OsString> = None;
    for argument in std::env::args_os().skip(1) {
        if argument.to_string_lossy().starts_with('-') {
            continue;
        }
        positional = Some(argument);
        break;
    }
    let candidate = positional
        .map(PathBuf::from)
        .unwrap_or(std::env::current_dir().map_err(|error| error.to_string())?);
    let canonical = fs::canonicalize(&candidate)
        .map_err(|error| format!("Could not open workspace {}: {error}", candidate.display()))?;
    if !canonical.is_dir() {
        return Err(format!(
            "Workspace is not a directory: {}",
            canonical.display()
        ));
    }
    Ok(canonical)
}

fn relative_string(root: &Path, path: &Path) -> Result<String, String> {
    path.strip_prefix(root)
        .map_err(|_| "Path is outside the workspace.".to_string())
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}

fn list_directory(
    root: &Path,
    directory: &Path,
    output: &mut Vec<WorkspaceEntry>,
) -> Result<(), String> {
    let entries = fs::read_dir(directory)
        .map_err(|error| format!("Could not list {}: {error}", directory.display()))?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| format!("Could not inspect {}: {error}", path.display()))?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let relative = relative_string(root, &path)?;
        if metadata.is_dir() {
            if IGNORED_DIRECTORIES.iter().any(|ignored| {
                path.file_name()
                    .is_some_and(|name| name == std::ffi::OsStr::new(ignored))
            }) {
                continue;
            }
            output.push(WorkspaceEntry {
                path: relative,
                kind: "directory",
                size: 0,
                modified_ms: metadata
                    .modified()
                    .ok()
                    .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                    .map(|value| value.as_millis()),
            });
            list_directory(root, &path, output)?;
        } else if metadata.is_file() {
            output.push(WorkspaceEntry {
                path: relative,
                kind: "file",
                size: metadata.len(),
                modified_ms: metadata
                    .modified()
                    .ok()
                    .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                    .map(|value| value.as_millis()),
            });
        }
    }
    Ok(())
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "The destination has no parent directory.".to_string())?;
    let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(".pya-write-{}-{sequence}.tmp", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut file = fs::File::create(&temporary)
            .map_err(|error| format!("Could not create {}: {error}", temporary.display()))?;
        file.write_all(data)
            .map_err(|error| format!("Could not write {}: {error}", temporary.display()))?;
        file.sync_all()
            .map_err(|error| format!("Could not sync {}: {error}", temporary.display()))?;
        #[cfg(windows)]
        if path.exists() {
            fs::remove_file(path)
                .map_err(|error| format!("Could not replace {}: {error}", path.display()))?;
        }
        fs::rename(&temporary, path)
            .map_err(|error| format!("Could not replace {}: {error}", path.display()))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[tauri::command]
fn workspace_info(state: State<'_, AppState>) -> WorkspaceInfo {
    let root = state.workspace.root.as_ref();
    WorkspaceInfo {
        root: root.to_string_lossy().into_owned(),
        display_name: root
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.to_string_lossy().into_owned()),
    }
}

#[tauri::command]
fn list_workspace_entries(state: State<'_, AppState>) -> Result<Vec<WorkspaceEntry>, String> {
    let mut output = Vec::new();
    list_directory(
        state.workspace.root.as_ref(),
        state.workspace.root.as_ref(),
        &mut output,
    )?;
    output.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(output)
}

#[tauri::command]
fn read_workspace_file(path: String, state: State<'_, AppState>) -> Result<Response, String> {
    let path = state.workspace.validate_existing(&path)?;
    if !path.is_file() {
        return Err("Requested path is not a file.".into());
    }
    let data =
        fs::read(&path).map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    Ok(Response::new(data))
}

#[tauri::command]
fn write_workspace_file(
    path: String,
    data: Vec<u8>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let path = state.workspace.validate_for_write(&path)?;
    atomic_write(&path, &data)
}

#[tauri::command]
fn remove_workspace_file(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let path = state.workspace.validate_existing(&path)?;
    if !path.is_file() {
        return Err("Only files can be removed.".into());
    }
    fs::remove_file(&path).map_err(|error| format!("Could not remove {}: {error}", path.display()))
}

#[tauri::command]
fn set_package_network(enabled: bool, state: State<'_, AppState>) {
    state.package_network.store(enabled, Ordering::SeqCst);
}

#[tauri::command]
fn report_frontend_status(stage: String, detail: Option<String>) {
    if let Some(detail) = detail {
        eprintln!("[frontend] {stage}: {detail}");
    } else {
        eprintln!("[frontend] {stage}");
    }
}

fn validate_package_url(url: &str) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|error| format!("Invalid package URL: {error}"))?;
    if parsed.scheme() != "https" {
        return Err("Only HTTPS package downloads are allowed.".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Package URL has no host.".to_string())?;
    if !matches!(
        host,
        "pypi.org" | "files.pythonhosted.org" | "cdn.jsdelivr.net"
    ) {
        return Err(format!("Package host is not allowed: {host}"));
    }
    Ok(parsed)
}

#[tauri::command]
async fn fetch_package_resource(
    url: String,
    state: State<'_, AppState>,
) -> Result<Response, String> {
    let parsed = validate_package_url(&url)?;
    let digest = hex::encode(Sha256::digest(parsed.as_str().as_bytes()));
    let cache_path = state.cache_dir.join("package-downloads").join(digest);

    if cache_path.is_file() {
        let data = fs::read(&cache_path)
            .map_err(|error| format!("Could not read package cache: {error}"))?;
        return Ok(Response::new(data));
    }

    if !state.package_network.load(Ordering::SeqCst) {
        return Err(format!(
            "Network is blocked and this resource is not cached: {}",
            parsed
        ));
    }

    let response = state
        .client
        .get(parsed)
        .send()
        .await
        .map_err(|error| format!("Package download failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Package server returned HTTP {} for {}",
            response.status(),
            url
        ));
    }
    if response
        .content_length()
        .is_some_and(|length| length as usize > MAX_DOWNLOAD_BYTES)
    {
        return Err("Package resource exceeds the 256 MiB limit.".into());
    }
    let data = response
        .bytes()
        .await
        .map_err(|error| format!("Could not read package response: {error}"))?;
    if data.len() > MAX_DOWNLOAD_BYTES {
        return Err("Package resource exceeds the 256 MiB limit.".into());
    }

    let parent = cache_path
        .parent()
        .ok_or_else(|| "Invalid package cache path.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Could not create package cache: {error}"))?;
    atomic_write(&cache_path, &data)?;
    Ok(Response::new(data.to_vec()))
}

fn build_client() -> Result<Client, String> {
    Client::builder()
        .redirect(Policy::none())
        .user_agent("pyodide-anywhere/0.1.0")
        .build()
        .map_err(|error| format!("Could not initialize HTTP client: {error}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let workspace = workspace_argument().unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(2);
    });
    let client = build_client().unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(2);
    });

    tauri::Builder::default()
        .setup(move |app| {
            let cache_dir = app
                .path()
                .app_cache_dir()
                .map_err(|error| format!("Could not locate application cache: {error}"))?;
            app.manage(AppState {
                workspace: Workspace::new(workspace.clone()),
                cache_dir,
                client: client.clone(),
                package_network: AtomicBool::new(false),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            workspace_info,
            list_workspace_entries,
            read_workspace_file,
            write_workspace_file,
            remove_workspace_file,
            set_package_network,
            report_frontend_status,
            fetch_package_resource
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pyodide Anywhere");
}

#[cfg(test)]
mod tests {
    use super::normalize_relative;
    use std::path::PathBuf;

    #[test]
    fn accepts_workspace_relative_paths() {
        assert_eq!(
            normalize_relative("data/input.csv").unwrap(),
            PathBuf::from("data/input.csv")
        );
    }

    #[test]
    fn rejects_parent_traversal() {
        assert!(normalize_relative("../secret.txt").is_err());
        assert!(normalize_relative("data/../../secret.txt").is_err());
    }

    #[test]
    fn rejects_absolute_paths() {
        assert!(normalize_relative("/etc/passwd").is_err());
        assert!(normalize_relative(r"C:\Users\secret.txt").is_err());
    }
}
