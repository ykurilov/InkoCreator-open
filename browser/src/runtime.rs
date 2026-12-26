//! Cross-platform Chromium runtime discovery, version probing, and pinned
//! AliasMode Chromium 159 (`v159.0.8154.113-aliasmode.1`) download & SHA-256 verification.
//!
//! Linux x64 primary target:
//! - Archive: `aliasmode-chromium-159.0.8154.113-linux-x64.tar.zst`
//! - Archive SHA-256: `b9a1c12c79291af87f0292566b69fa5ee208aa37f15a8ce7b509f6960ee25c6e`
//! - Binary (`chrome`) SHA-256: `29a037cf23dab06900496b8828fbc3b545366ef97b33f20012f0e2a9d9d8b471`
//!
//! Also discovers `/opt/antidebot/runtimes/*` (Docker pre-baked image), `<data_dir>/runtimes/*`,
//! `ANTIDEBOT_CHROMIUM_BIN`, and macOS Chrome for Testing / Patched Chromium for local `cargo test`.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use crate::models::{AppSettings, RuntimeCapabilities, RuntimeInfo, RuntimeKind};
use crate::process::canonicalize_or_abs;

/// Default system-wide runtime directory baked into the Docker image.
pub const OPT_RUNTIMES_DIR: &str = "/opt/antidebot/runtimes";

/// Pinned GPL-3.0 AliasMode Chromium 159 (`v159.0.8154.113-aliasmode.1`) Linux x64 release constants.
pub const PATCHED_CHROMIUM_VERSION: &str = "159.0.8154.113";
pub const PATCHED_CHROMIUM_RELEASE_TAG: &str = "v159.0.8154.113-aliasmode.1";
pub const PATCHED_CHROMIUM_DIR_NAME: &str = "patched-chromium-159.0.8154.113";
pub const PATCHED_CHROMIUM_DISPLAY_NAME: &str = "AliasMode Chromium 159 (C++ antidetect)";

// Linux x64 (.tar.zst)
pub const PATCHED_CHROMIUM_LINUX_X64_URL: &str = "https://github.com/aliasmode/aliasmode-chromium/releases/download/v159.0.8154.113-aliasmode.1/aliasmode-chromium-159.0.8154.113-linux-x64.tar.zst";
pub const PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SHA256: &str =
    "b9a1c12c79291af87f0292566b69fa5ee208aa37f15a8ce7b509f6960ee25c6e";
pub const PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SIZE: u64 = 175_301_010;
pub const PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_ROOT: &str =
    "aliasmode-chromium-159.0.8154.113-linux-x64";
pub const PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_REL: &str = "chrome";
pub const PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_SHA256: &str =
    "29a037cf23dab06900496b8828fbc3b545366ef97b33f20012f0e2a9d9d8b471";

// macOS arm64 (.zip) — remains on v159.0.8154.34-aliasmode.1 (no macos-arm64 asset in .113 release)
pub const PATCHED_CHROMIUM_MACOS_ARM64_VERSION: &str = "159.0.8154.34";
pub const PATCHED_CHROMIUM_MACOS_ARM64_DIR_NAME: &str = "patched-chromium-159.0.8154.34";
pub const PATCHED_CHROMIUM_MACOS_ARM64_URL: &str = "https://github.com/aliasmode/aliasmode-chromium/releases/download/v159.0.8154.34-aliasmode.1/aliasmode-chromium-159.0.8154.34-macos-arm64.zip";
pub const PATCHED_CHROMIUM_MACOS_ARM64_ARCHIVE_SHA256: &str =
    "03e4fb374a39159ed83cfc8248cec119ad94cc5669d3f33a3e99aa5f1da2f04c";
pub const PATCHED_CHROMIUM_MACOS_ARM64_ARCHIVE_SIZE: u64 = 167_691_557;
pub const PATCHED_CHROMIUM_MACOS_ARM64_ARCHIVE_ROOT: &str =
    "aliasmode-chromium-159.0.8154.34-macos-arm64";
pub const PATCHED_CHROMIUM_MACOS_ARM64_EXECUTABLE_REL: &str =
    "Chromium.app/Contents/MacOS/Chromium";
pub const PATCHED_CHROMIUM_MACOS_ARM64_EXECUTABLE_SHA256: &str =
    "cefb8981ec7f4bb55ba94434251f7986d39e448e80a59a407953843690a5aefa";

/// Errors returned by Chromium runtime discovery, resolution, or installation.
#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("no Chromium runtime available; bake aliasmode-chromium in /opt/antidebot/runtimes or set ANTIDEBOT_CHROMIUM_BIN")]
    NoRuntimeAvailable,
    #[error("requested runtime '{0}' was not found")]
    RuntimeNotFound(String),
    #[error("invalid Chromium binary: {0}")]
    InvalidBinary(String),
    #[error("HTTP error while downloading runtime: {0}")]
    Http(String),
    #[error("runtime download failed: {0}")]
    DownloadFailed(String),
    #[error("runtime unpack failed: {0}")]
    UnpackFailed(String),
    #[error("SHA-256 mismatch: expected {expected}, actual {actual}")]
    ChecksumMismatch { expected: String, actual: String },
    #[error("filesystem error: {0}")]
    Io(#[from] io::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Progress update emitted while downloading and installing a Chromium runtime.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeDownloadProgress {
    pub runtime_id: String,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub stage: String,
}

/// Extracts the major Chromium version number from a `--version` string or bare version string.
pub fn extract_chromium_major(version: &str) -> Option<u32> {
    for token in version.split_whitespace() {
        let mut parts = token.split('.');
        let first = parts.next()?;
        let second = parts.next();
        if second.is_some()
            && !first.is_empty()
            && first.bytes().all(|b| b.is_ascii_digit())
        {
            if let Ok(major) = first.parse::<u32>() {
                if major > 0 {
                    return Some(major);
                }
            }
        }
    }
    None
}

/// Computes lowercase hex SHA-256 digest of a file on disk using streaming reads.
pub fn compute_file_sha256(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode_lower(&hasher.finalize()))
}

/// Returns `true` for forbidden third-party/branded macOS paths that must never be touched.
pub fn is_forbidden_runtime_path(path: &Path) -> bool {
    let normalized = path.to_string_lossy().to_lowercase();
    normalized.contains("/applications/aliasmode.app")
        || normalized.contains("com.aliasmode.desktop")
        || normalized.contains("/applications/google chrome.app")
}

/// Discovers usable Chromium runtimes in strict priority order:
/// 1. `ANTIDEBOT_CHROMIUM_BIN` environment variable
/// 2. `custom_path` (from settings)
/// 3. Pre-baked Docker runtimes under `/opt/antidebot/runtimes/*/`
/// 4. Managed runtimes under `<data_dir>/runtimes/*/`
/// 5. Standard Linux/macOS Chromium and Playwright caches
///
/// Final list prioritizes `PatchedChromium` above `ChromeForTesting` and `StockChromium`.
pub fn discover_runtimes(data_dir: &Path, custom_path: Option<&str>) -> Vec<RuntimeInfo> {
    let mut out = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    // 1. ANTIDEBOT_CHROMIUM_BIN env override
    if let Ok(env_bin) = std::env::var("ANTIDEBOT_CHROMIUM_BIN") {
        let trimmed = env_bin.trim();
        if !trimmed.is_empty() {
            if let Some(p) = resolve_custom_runtime_binary(Path::new(trimmed)) {
                let kind = detect_custom_runtime_kind(&p);
                push_runtime_candidate(
                    &mut out,
                    &mut seen,
                    &p,
                    "env-custom".to_owned(),
                    None,
                    kind,
                    false,
                );
            }
        }
    }

    // 2. Custom path from settings
    if let Some(raw_custom) = custom_path.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(p) = resolve_custom_runtime_binary(Path::new(raw_custom)) {
            let kind = detect_custom_runtime_kind(&p);
            push_runtime_candidate(
                &mut out,
                &mut seen,
                &p,
                "custom".to_owned(),
                None,
                kind,
                false,
            );
        }
    }

    // 3. Pre-baked system runtimes (/opt/antidebot/runtimes/*) and 4. Managed (<data_dir>/runtimes/*)
    let runtime_roots = [
        (PathBuf::from(OPT_RUNTIMES_DIR), "opt"),
        (data_dir.join("runtimes"), "managed"),
    ];

    for (root, prefix) in runtime_roots {
        scan_managed_runtime_root(&root, prefix, &mut out, &mut seen);
    }

    // 5. Platform-specific fallbacks (Linux system / Playwright, macOS CfT / Playwright)
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = dirs::home_dir() {
            let pw_root = home.join(".cache/ms-playwright");
            scan_playwright_cache(&pw_root, &mut out, &mut seen);
        }
        for (id, label, path) in [
            ("system-chromium", "Chromium", "/usr/bin/chromium"),
            (
                "system-chromium-browser",
                "Chromium",
                "/usr/bin/chromium-browser",
            ),
        ] {
            let bin = PathBuf::from(path);
            if bin.is_file() {
                push_runtime_candidate(
                    &mut out,
                    &mut seen,
                    &bin,
                    id.to_owned(),
                    Some(label.to_owned()),
                    RuntimeKind::StockChromium,
                    false,
                );
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            let agent_browser_cft = home.join(
                ".local/share/agent-browser/current/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            );
            if agent_browser_cft.is_file() && !is_forbidden_runtime_path(&agent_browser_cft) {
                push_runtime_candidate(
                    &mut out,
                    &mut seen,
                    &agent_browser_cft,
                    "agent-browser-cft".to_owned(),
                    Some("Chrome for Testing (agent-browser)".to_owned()),
                    RuntimeKind::ChromeForTesting,
                    false,
                );
            }

            let pw_root = home.join("Library/Caches/ms-playwright");
            scan_playwright_cache(&pw_root, &mut out, &mut seen);
        }

        for (id, label, kind, path) in [
            (
                "applications-cft",
                "Google Chrome for Testing",
                RuntimeKind::ChromeForTesting,
                "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            ),
            (
                "applications-chromium",
                "Chromium",
                RuntimeKind::StockChromium,
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
            ),
        ] {
            let bin = PathBuf::from(path);
            if bin.is_file() && !is_forbidden_runtime_path(&bin) {
                push_runtime_candidate(
                    &mut out,
                    &mut seen,
                    &bin,
                    id.to_owned(),
                    Some(label.to_owned()),
                    kind,
                    false,
                );
            }
        }
    }

    // Prioritize PatchedChromium above ChromeForTesting and StockChromium.
    out.sort_by_key(|r| runtime_kind_priority(r.kind));
    out
}

/// Resolves the active Chromium runtime according to [`AppSettings`].
pub fn resolve_active_runtime(
    data_dir: &Path,
    settings: &AppSettings,
) -> Result<RuntimeInfo, RuntimeError> {
    let runtimes = discover_runtimes(data_dir, settings.custom_chromium_path.as_deref());
    if runtimes.is_empty() {
        return Err(RuntimeError::NoRuntimeAvailable);
    }

    if let Some(ref wanted_id) = settings.active_runtime_id {
        let trimmed = wanted_id.trim();
        if !trimmed.is_empty() {
            if let Some(found) = runtimes.iter().find(|r| r.id == trimmed) {
                return Ok(found.clone());
            }
        }
    }

    Ok(runtimes[0].clone())
}

/// Downloads the pinned AliasMode Chromium 159 archive for the current OS/arch,
/// verifies both archive SHA-256 and extracted executable SHA-256, and installs
/// it atomically under `<data_dir>/runtimes/patched-chromium-<version>/`.
pub async fn download_patched_chromium(
    data_dir: &Path,
    on_progress: impl Fn(RuntimeDownloadProgress) + Send + 'static,
) -> Result<RuntimeInfo, RuntimeError> {
    let (url, archive_sha, archive_size, archive_root, exec_rel, exec_sha, version, dir_name, is_tar_zst) =
        if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
            (
                PATCHED_CHROMIUM_LINUX_X64_URL,
                PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SHA256,
                PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SIZE,
                PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_ROOT,
                PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_REL,
                PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_SHA256,
                PATCHED_CHROMIUM_VERSION,
                PATCHED_CHROMIUM_DIR_NAME,
                true,
            )
        } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            (
                PATCHED_CHROMIUM_MACOS_ARM64_URL,
                PATCHED_CHROMIUM_MACOS_ARM64_ARCHIVE_SHA256,
                PATCHED_CHROMIUM_MACOS_ARM64_ARCHIVE_SIZE,
                PATCHED_CHROMIUM_MACOS_ARM64_ARCHIVE_ROOT,
                PATCHED_CHROMIUM_MACOS_ARM64_EXECUTABLE_REL,
                PATCHED_CHROMIUM_MACOS_ARM64_EXECUTABLE_SHA256,
                PATCHED_CHROMIUM_MACOS_ARM64_VERSION,
                PATCHED_CHROMIUM_MACOS_ARM64_DIR_NAME,
                false,
            )
        } else {
            return Err(RuntimeError::DownloadFailed(
                "Pinned AliasMode Chromium 159 downloader supports linux/x86_64 and macos/arm64"
                    .to_owned(),
            ));
        };

    download_patched_chromium_from(
        data_dir,
        url,
        archive_sha,
        archive_size,
        archive_root,
        exec_rel,
        exec_sha,
        version,
        dir_name,
        is_tar_zst,
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn download_patched_chromium_from(
    data_dir: &Path,
    download_url: &str,
    expected_archive_sha256: &str,
    expected_archive_size: u64,
    archive_root: &str,
    executable_rel: &str,
    expected_executable_sha256: &str,
    version: &str,
    dir_name: &str,
    is_tar_zst: bool,
    on_progress: impl Fn(RuntimeDownloadProgress) + Send + 'static,
) -> Result<RuntimeInfo, RuntimeError> {
    let runtime_id = format!("managed-{dir_name}");
    let runtimes_root = data_dir.join("runtimes");
    fs::create_dir_all(&runtimes_root)?;

    let final_dir = runtimes_root.join(dir_name);
    let direct_existing = final_dir.join(executable_rel);
    let existing_bin = if direct_existing.is_file() {
        Some(direct_existing)
    } else {
        find_chromium_binary_in_dir(&final_dir)
    };

    if let Some(bin) = existing_bin {
        if let Ok(actual_sha) = compute_file_sha256(&bin) {
            if actual_sha.eq_ignore_ascii_case(expected_executable_sha256) {
                let probed_ver =
                    probe_binary_version(&bin).unwrap_or_else(|| format!("Chromium {version}"));
                on_progress(RuntimeDownloadProgress {
                    runtime_id: runtime_id.clone(),
                    downloaded_bytes: expected_archive_size,
                    total_bytes: Some(expected_archive_size),
                    stage: "ready".to_owned(),
                });
                return Ok(RuntimeInfo {
                    id: runtime_id,
                    name: patched_display_name(version, Some(&probed_ver)),
                    version: probed_ver,
                    kind: RuntimeKind::PatchedChromium,
                    executable_path: canonicalize_or_abs(&bin)
                        .to_string_lossy()
                        .into_owned(),
                    sha256: Some(actual_sha),
                    capabilities: capabilities_for_kind(RuntimeKind::PatchedChromium),
                    managed: true,
                    installed: true,
                });
            }
        }
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| RuntimeError::Http(e.to_string()))?;

    on_progress(RuntimeDownloadProgress {
        runtime_id: runtime_id.clone(),
        downloaded_bytes: 0,
        total_bytes: Some(expected_archive_size),
        stage: "downloading".to_owned(),
    });

    let ext = if is_tar_zst { "tar.zst" } else { "zip" };
    let part_path = runtimes_root.join(format!(
        ".{dir_name}-{}.{ext}.part",
        Uuid::new_v4().simple()
    ));

    let resp = client
        .get(download_url)
        .send()
        .await
        .map_err(|e| RuntimeError::Http(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(RuntimeError::DownloadFailed(format!(
            "download returned HTTP {}",
            resp.status()
        )));
    }

    let total_bytes = resp.content_length().or(Some(expected_archive_size));
    let mut downloaded: u64 = 0;

    let download_res: Result<String, RuntimeError> = async {
        let mut out_file = File::create(&part_path)?;
        let mut hasher = Sha256::new();
        let mut stream = resp.bytes_stream();
        let mut last_emit_at = Instant::now();
        let mut last_emit_bytes: u64 = 0;

        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| RuntimeError::DownloadFailed(e.to_string()))?;
            out_file.write_all(&chunk)?;
            hasher.update(&chunk);
            downloaded = downloaded.saturating_add(chunk.len() as u64);

            if downloaded.saturating_sub(last_emit_bytes) >= 256 * 1024
                || last_emit_at.elapsed() >= Duration::from_millis(120)
            {
                last_emit_bytes = downloaded;
                last_emit_at = Instant::now();
                on_progress(RuntimeDownloadProgress {
                    runtime_id: runtime_id.clone(),
                    downloaded_bytes: downloaded,
                    total_bytes,
                    stage: "downloading".to_owned(),
                });
            }
        }
        out_file.sync_all()?;
        Ok(hex_encode_lower(&hasher.finalize()))
    }
    .await;

    let actual_archive_sha = match download_res {
        Ok(sha) => sha,
        Err(err) => {
            let _ = fs::remove_file(&part_path);
            return Err(err);
        }
    };

    if !actual_archive_sha.eq_ignore_ascii_case(expected_archive_sha256) {
        let _ = fs::remove_file(&part_path);
        return Err(RuntimeError::ChecksumMismatch {
            expected: expected_archive_sha256.to_ascii_lowercase(),
            actual: actual_archive_sha,
        });
    }

    let stage_dir = runtimes_root.join(format!(
        ".{dir_name}-stage-{}",
        Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&stage_dir)?;

    let unpack_res = if is_tar_zst {
        unpack_runtime_tar_zst(&part_path, &stage_dir)
    } else {
        unpack_runtime_zip(&part_path, &stage_dir)
    };
    let _ = fs::remove_file(&part_path);
    if let Err(err) = unpack_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    let nested_root = stage_dir.join(archive_root);
    let (install_src_dir, staged_bin) = if nested_root.join(executable_rel).is_file() {
        (nested_root.clone(), nested_root.join(executable_rel))
    } else if stage_dir.join(executable_rel).is_file() {
        (stage_dir.clone(), stage_dir.join(executable_rel))
    } else if let Some(found_bin) = find_chromium_binary_in_dir(&stage_dir) {
        (stage_dir.clone(), found_bin)
    } else {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(RuntimeError::UnpackFailed(format!(
            "Patched Chromium executable '{executable_rel}' not found inside extracted archive"
        )));
    };

    let actual_exec_sha = match compute_file_sha256(&staged_bin) {
        Ok(s) => s,
        Err(err) => {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(RuntimeError::Io(err));
        }
    };

    if !actual_exec_sha.eq_ignore_ascii_case(expected_executable_sha256) {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(RuntimeError::ChecksumMismatch {
            expected: expected_executable_sha256.to_ascii_lowercase(),
            actual: actual_exec_sha,
        });
    }

    let backup_dir = if final_dir.exists() {
        let bak = runtimes_root.join(format!(".{dir_name}-old-{}", Uuid::new_v4().simple()));
        if fs::rename(&final_dir, &bak).is_ok() {
            Some(bak)
        } else {
            let _ = fs::remove_dir_all(&final_dir);
            None
        }
    } else {
        None
    };

    if let Err(err) = fs::rename(&install_src_dir, &final_dir) {
        let _ = fs::remove_dir_all(&stage_dir);
        if let Some(bak) = backup_dir {
            let _ = fs::rename(&bak, &final_dir);
        }
        return Err(RuntimeError::Io(err));
    }

    if install_src_dir != stage_dir {
        let _ = fs::remove_dir_all(&stage_dir);
    }
    if let Some(bak) = backup_dir {
        let _ = fs::remove_dir_all(&bak);
    }

    let final_direct = final_dir.join(executable_rel);
    let final_bin = if final_direct.is_file() {
        final_direct
    } else {
        find_chromium_binary_in_dir(&final_dir).ok_or_else(|| {
            RuntimeError::UnpackFailed("executable missing after atomic rename".to_owned())
        })?
    };

    let probed_ver =
        probe_binary_version(&final_bin).unwrap_or_else(|| format!("Chromium {version}"));

    on_progress(RuntimeDownloadProgress {
        runtime_id: runtime_id.clone(),
        downloaded_bytes: total_bytes.unwrap_or(downloaded),
        total_bytes: total_bytes.or(Some(downloaded)),
        stage: "ready".to_owned(),
    });

    Ok(RuntimeInfo {
        id: runtime_id,
        name: patched_display_name(version, Some(&probed_ver)),
        version: probed_ver,
        kind: RuntimeKind::PatchedChromium,
        executable_path: canonicalize_or_abs(&final_bin)
            .to_string_lossy()
            .into_owned(),
        sha256: Some(actual_exec_sha),
        capabilities: capabilities_for_kind(RuntimeKind::PatchedChromium),
        managed: true,
        installed: true,
    })
}

// ============================================================================
// Internal Discovery, Capability & Unpack Helpers
// ============================================================================

fn scan_managed_runtime_root(
    runtimes_root: &Path,
    id_prefix: &str,
    out: &mut Vec<RuntimeInfo>,
    seen: &mut HashSet<PathBuf>,
) {
    let Ok(entries) = fs::read_dir(runtimes_root) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && !p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with('.'))
        })
        .collect();
    dirs.sort_by(|a, b| b.file_name().cmp(&a.file_name()));

    for dir in dirs {
        if let Some(bin) = find_chromium_binary_in_dir(&dir) {
            if !is_forbidden_runtime_path(&bin) {
                let folder = dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("managed");
                let kind = detect_managed_runtime_kind(folder, &bin);
                let label_override = managed_runtime_label(folder, kind, &bin);
                push_runtime_candidate(
                    out,
                    seen,
                    &bin,
                    format!("{id_prefix}-{folder}"),
                    label_override,
                    kind,
                    true,
                );
            }
        }
    }
}

fn scan_playwright_cache(
    pw_root: &Path,
    out: &mut Vec<RuntimeInfo>,
    seen: &mut HashSet<PathBuf>,
) {
    let Ok(entries) = fs::read_dir(pw_root) else {
        return;
    };
    let mut pw_revisions: Vec<(u64, String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(rev_str) = name.strip_prefix("chromium-") else {
            continue;
        };
        let rev_num = rev_str.parse::<u64>().unwrap_or(0);
        if let Some(bin) = find_playwright_cft_binary(&path) {
            pw_revisions.push((rev_num, name.to_owned(), bin));
        }
    }
    pw_revisions.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    for (_, rev_name, bin) in pw_revisions {
        if !is_forbidden_runtime_path(&bin) {
            push_runtime_candidate(
                out,
                seen,
                &bin,
                format!("playwright-{rev_name}"),
                Some(format!("Chrome for Testing ({rev_name})")),
                RuntimeKind::ChromeForTesting,
                false,
            );
        }
    }
}

fn runtime_kind_priority(kind: RuntimeKind) -> u8 {
    match kind {
        RuntimeKind::PatchedChromium => 0,
        RuntimeKind::ChromeForTesting => 1,
        RuntimeKind::StockChromium => 2,
    }
}

fn patched_display_name(version_hint: &str, probed_version: Option<&str>) -> String {
    let major = probed_version
        .and_then(extract_chromium_major)
        .or_else(|| extract_chromium_major(version_hint));
    match major {
        Some(159) => PATCHED_CHROMIUM_DISPLAY_NAME.to_owned(),
        Some(m) => format!("AliasMode Chromium {m} (C++ antidetect)"),
        None => "AliasMode Chromium (C++ antidetect)".to_owned(),
    }
}

fn managed_runtime_label(folder: &str, kind: RuntimeKind, bin_path: &Path) -> Option<String> {
    if kind != RuntimeKind::PatchedChromium {
        return None;
    }
    let version_hint = folder
        .strip_prefix("patched-chromium-")
        .or_else(|| folder.strip_prefix("aliasmode-chromium-"))
        .unwrap_or(folder);
    let probed = probe_binary_version(bin_path);
    Some(patched_display_name(version_hint, probed.as_deref()))
}

pub fn capabilities_for_kind(kind: RuntimeKind) -> RuntimeCapabilities {
    match kind {
        RuntimeKind::ChromeForTesting | RuntimeKind::StockChromium => RuntimeCapabilities {
            supports_load_extension: true,
            supports_native_fingerprint_flags: false,
            supports_native_webrtc_ip: false,
            supports_native_window_label: false,
            supports_keep_alive: false,
        },
        RuntimeKind::PatchedChromium => RuntimeCapabilities {
            supports_load_extension: true,
            supports_native_fingerprint_flags: true,
            supports_native_webrtc_ip: true,
            supports_native_window_label: true,
            supports_keep_alive: true,
        },
    }
}

fn push_runtime_candidate(
    out: &mut Vec<RuntimeInfo>,
    seen: &mut HashSet<PathBuf>,
    bin_path: &Path,
    id: String,
    label_override: Option<String>,
    kind: RuntimeKind,
    managed: bool,
) {
    let canon = canonicalize_or_abs(bin_path);
    if is_forbidden_runtime_path(&canon) || !seen.insert(canon.clone()) {
        return;
    }

    let version_raw = probe_binary_version(&canon).unwrap_or_else(|| "unknown".to_owned());
    let name = label_override.unwrap_or_else(|| match kind {
        RuntimeKind::ChromeForTesting => {
            if let Some(major) = extract_chromium_major(&version_raw) {
                format!("Chrome for Testing {major}")
            } else {
                "Chrome for Testing".to_owned()
            }
        }
        RuntimeKind::StockChromium => {
            if let Some(major) = extract_chromium_major(&version_raw) {
                format!("Chromium {major}")
            } else {
                "Chromium".to_owned()
            }
        }
        RuntimeKind::PatchedChromium => patched_display_name(&version_raw, Some(&version_raw)),
    });

    out.push(RuntimeInfo {
        id,
        name,
        version: version_raw,
        kind,
        executable_path: canon.to_string_lossy().into_owned(),
        sha256: None,
        capabilities: capabilities_for_kind(kind),
        managed,
        installed: true,
    });
}

fn resolve_custom_runtime_binary(custom: &Path) -> Option<PathBuf> {
    if is_forbidden_runtime_path(custom) {
        return None;
    }
    let bin = if custom.is_file() {
        custom.to_path_buf()
    } else if custom.is_dir() {
        let is_app_bundle = custom.extension().and_then(|e| e.to_str()) == Some("app");
        if is_app_bundle {
            app_bundle_executable(custom)?
        } else {
            find_chromium_binary_in_dir(custom)?
        }
    } else {
        return None;
    };
    (!is_forbidden_runtime_path(&bin)).then_some(bin)
}

fn app_bundle_executable(bundle: &Path) -> Option<PathBuf> {
    let macos_dir = bundle.join("Contents/MacOS");
    if let Some(stem) = bundle.file_stem() {
        let direct = macos_dir.join(stem);
        if direct.is_file() {
            return Some(direct);
        }
    }
    fs::read_dir(&macos_dir)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| path.is_file())
}

fn detect_custom_runtime_kind(bin_path: &Path) -> RuntimeKind {
    let lower = bin_path.to_string_lossy().to_lowercase();
    if lower.contains("apostate")
        || lower.contains("aliasmode-chromium")
        || lower.contains("cloak")
        || lower.contains("patched")
    {
        return RuntimeKind::PatchedChromium;
    }
    if let Some(parent) = bin_path.parent() {
        if parent.join("patched.marker").exists() {
            return RuntimeKind::PatchedChromium;
        }
    }
    if probe_supports_fingerprint_flags(bin_path) {
        return RuntimeKind::PatchedChromium;
    }
    if lower.contains("chrome for testing") {
        RuntimeKind::ChromeForTesting
    } else {
        RuntimeKind::StockChromium
    }
}

fn detect_managed_runtime_kind(folder_name: &str, bin_path: &Path) -> RuntimeKind {
    let lower_folder = folder_name.to_lowercase();
    if lower_folder.contains("patched")
        || lower_folder.contains("apostate")
        || lower_folder.contains("aliasmode-chromium")
    {
        return RuntimeKind::PatchedChromium;
    }
    let lower_bin = bin_path.to_string_lossy().to_lowercase();
    if lower_bin.contains("chrome for testing") || lower_folder.starts_with("cft-") {
        RuntimeKind::ChromeForTesting
    } else {
        RuntimeKind::StockChromium
    }
}

fn find_playwright_cft_binary(revision_dir: &Path) -> Option<PathBuf> {
    let subdirs = [
        "chrome-linux",
        "chrome-linux64",
        "chrome-mac-arm64",
        "chrome-mac-x64",
        "chrome-mac",
    ];
    for sub in subdirs {
        let base = revision_dir.join(sub);
        for rel in [
            "chrome",
            "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "Chromium.app/Contents/MacOS/Chromium",
        ] {
            let candidate = base.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Finds a Chromium executable inside a runtime folder on Linux (`chrome` / `chromium`)
/// or macOS (`*.app/Contents/MacOS/...`), checking root and one nested subdirectory level.
pub fn find_chromium_binary_in_dir(root: &Path) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    if let Some(bin) = find_binary_in_single_dir(root) {
        return Some(bin);
    }
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if let Some(bin) = find_binary_in_single_dir(&path) {
                    return Some(bin);
                }
            }
        }
    }
    None
}

fn find_binary_in_single_dir(dir: &Path) -> Option<PathBuf> {
    const KNOWN_RELS: &[&str] = &[
        "chrome",
        "chromium",
        "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "Chromium.app/Contents/MacOS/Chromium",
    ];
    for rel in KNOWN_RELS {
        let p = dir.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && path.extension().and_then(|e| e.to_str()) == Some("app") {
            if let Some(bin) = app_bundle_executable(&path) {
                return Some(bin);
            }
        }
    }
    None
}

type VersionCacheKey = (PathBuf, u64, u64);

fn version_cache() -> &'static Mutex<HashMap<VersionCacheKey, String>> {
    static CACHE: OnceLock<Mutex<HashMap<VersionCacheKey, String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn probe_binary_version(bin_path: &Path) -> Option<String> {
    let meta = fs::metadata(bin_path).ok()?;
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key = (bin_path.to_path_buf(), size, mtime);

    if let Ok(cache) = version_cache().lock() {
        if let Some(cached) = cache.get(&key) {
            return Some(cached.clone());
        }
    }

    let output = run_command_with_timeout(bin_path, &["--version"], Duration::from_secs(3))?;
    let trimmed = output.trim().to_owned();
    if trimmed.is_empty() {
        return None;
    }

    if let Ok(mut cache) = version_cache().lock() {
        cache.insert(key, trimmed.clone());
    }
    Some(trimmed)
}

fn probe_supports_fingerprint_flags(bin_path: &Path) -> bool {
    run_command_with_timeout(bin_path, &["--help"], Duration::from_secs(2))
        .map(|out| {
            out.contains("--fingerprint-noise")
                || out.contains("--fingerprint-platform")
                || out.contains("--aliasmode-window-label")
        })
        .unwrap_or(false)
}

fn run_command_with_timeout(bin: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                let out = child.wait_with_output().ok()?;
                return Some(String::from_utf8_lossy(&out.stdout).into_owned());
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn unpack_runtime_tar_zst(archive_path: &Path, dest_dir: &Path) -> Result<(), RuntimeError> {
    let status = Command::new("tar")
        .arg("--use-compress-program=zstd")
        .arg("-xf")
        .arg(archive_path)
        .arg("-C")
        .arg(dest_dir)
        .status()
        .map_err(|e| RuntimeError::UnpackFailed(format!("failed to invoke tar+zstd: {e}")))?;
    if !status.success() {
        return Err(RuntimeError::UnpackFailed(format!(
            "tar --use-compress-program=zstd exited with status {status}"
        )));
    }
    Ok(())
}

fn unpack_runtime_zip(zip_path: &Path, dest_dir: &Path) -> Result<(), RuntimeError> {
    #[cfg(target_os = "macos")]
    {
        let status = Command::new("/usr/bin/ditto")
            .arg("-x")
            .arg("-k")
            .arg(zip_path)
            .arg(dest_dir)
            .status()
            .map_err(|e| RuntimeError::UnpackFailed(format!("failed to invoke ditto: {e}")))?;
        if !status.success() {
            return Err(RuntimeError::UnpackFailed(format!(
                "ditto exited with status {status}"
            )));
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let status = Command::new("unzip")
            .arg("-q")
            .arg(zip_path)
            .arg("-d")
            .arg(dest_dir)
            .status()
            .map_err(|e| RuntimeError::UnpackFailed(format!("failed to invoke unzip: {e}")))?;
        if !status.success() {
            return Err(RuntimeError::UnpackFailed(format!(
                "unzip exited with status {status}"
            )));
        }
        Ok(())
    }
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_v159_linux_x64_constants_are_valid_sha256() {
        assert_eq!(PATCHED_CHROMIUM_VERSION, "159.0.8154.113");
        assert_eq!(PATCHED_CHROMIUM_RELEASE_TAG, "v159.0.8154.113-aliasmode.1");
        assert_eq!(PATCHED_CHROMIUM_DIR_NAME, "patched-chromium-159.0.8154.113");
        assert_eq!(
            PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SHA256,
            "b9a1c12c79291af87f0292566b69fa5ee208aa37f15a8ce7b509f6960ee25c6e"
        );
        assert_eq!(
            PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_SHA256,
            "29a037cf23dab06900496b8828fbc3b545366ef97b33f20012f0e2a9d9d8b471"
        );
        assert_eq!(PATCHED_CHROMIUM_MACOS_ARM64_VERSION, "159.0.8154.34");
        assert_eq!(PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SHA256.len(), 64);
        assert_eq!(PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_SHA256.len(), 64);
        assert!(PATCHED_CHROMIUM_LINUX_X64_URL.ends_with(".tar.zst"));
        assert!(PATCHED_CHROMIUM_LINUX_X64_ARCHIVE_SHA256
            .chars()
            .all(|c| c.is_ascii_hexdigit()));
        assert!(PATCHED_CHROMIUM_LINUX_X64_EXECUTABLE_SHA256
            .chars()
            .all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn discovers_linux_chrome_binary_in_managed_patched_folder_with_top_priority() {
        let dir = std::env::temp_dir().join(format!(
            "antidebot-runtime-test-{}",
            Uuid::new_v4().simple()
        ));
        let patched_dir = dir
            .join("runtimes")
            .join("patched-chromium-159.0.8154.113");
        fs::create_dir_all(&patched_dir).unwrap();
        let fake_chrome = patched_dir.join("chrome");
        fs::write(&fake_chrome, "#!/bin/sh\necho 'Chromium 159.0.8154.113'\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_chrome, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let found = discover_runtimes(&dir, None);
        let first = found
            .iter()
            .find(|r| r.id == "managed-patched-chromium-159.0.8154.113")
            .expect("patched linux runtime discovered");
        assert_eq!(first.kind, RuntimeKind::PatchedChromium);
        assert!(first.capabilities.supports_native_fingerprint_flags);
        assert!(first.capabilities.supports_native_webrtc_ip);
        assert_eq!(extract_chromium_major(&first.version), Some(159));

        let _ = fs::remove_dir_all(&dir);
    }
}
