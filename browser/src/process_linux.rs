//! Native Linux process inspection via `/proc/<pid>/exe` and `/proc/<pid>/cmdline` —
//! zero `ps` spawning, 100% safe for spaces and Unicode/Cyrillic in executable paths and arguments.
//!
//! Pure parsing and mock-`/proc` scanning helpers compile on all platforms so unit tests verify
//! Linux process inspection logic both on macOS and inside Linux Docker containers.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::process_macos::{canonicalize_or_abs, extract_arg_value, send_sigkill, ProcessInfo};

/// Default Linux procfs mount point.
pub const PROC_ROOT: &str = "/proc";

/// Lists all inspectable processes on Linux by reading `/proc/<pid>/exe` and `/proc/<pid>/cmdline`.
#[cfg(target_os = "linux")]
pub fn list_processes() -> io::Result<Vec<ProcessInfo>> {
    list_processes_in(Path::new(PROC_ROOT))
}

#[cfg(not(target_os = "linux"))]
pub fn list_processes() -> io::Result<Vec<ProcessInfo>> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "native Linux /proc process listing is only supported on Linux",
    ))
}

/// Inspects a single Linux process by `pid` via `/proc/<pid>/exe` and `/proc/<pid>/cmdline`.
#[cfg(target_os = "linux")]
pub fn inspect_process(pid: u32) -> Option<ProcessInfo> {
    inspect_process_in(Path::new(PROC_ROOT), pid)
}

#[cfg(not(target_os = "linux"))]
pub fn inspect_process(_pid: u32) -> Option<ProcessInfo> {
    None
}

/// Scans an arbitrary `proc_root` directory (normally `/proc`, or a temp dir in unit tests).
pub fn list_processes_in(proc_root: &Path) -> io::Result<Vec<ProcessInfo>> {
    let entries = fs::read_dir(proc_root)?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !name.bytes().all(|b| b.is_ascii_digit()) || name.is_empty() {
            continue;
        }
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        if let Some(info) = inspect_process_in(proc_root, pid) {
            out.push(info);
        }
    }
    Ok(out)
}

/// Inspects a single process under `proc_root/<pid>`.
///
/// Ignores Linux zombie (`Z`) and dead (`X`/`x`) processes via `/proc/<pid>/stat`,
/// reads `/proc/<pid>/exe` (stripping Linux's `" (deleted)"` suffix if the binary was replaced
/// while running) and NUL-delimited `/proc/<pid>/cmdline`.
pub fn inspect_process_in(proc_root: &Path, pid: u32) -> Option<ProcessInfo> {
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let pid_dir = proc_root.join(pid.to_string());
    if let Ok(stat_raw) = fs::read_to_string(pid_dir.join("stat")) {
        if is_zombie_or_dead_stat(&stat_raw) {
            return None;
        }
    }
    let exe_raw = fs::read_link(pid_dir.join("exe")).ok()?;
    let exe_path = strip_deleted_suffix(&exe_raw);
    let cmdline_bytes = fs::read(pid_dir.join("cmdline")).unwrap_or_default();
    let argv = parse_proc_cmdline(&cmdline_bytes);

    Some(ProcessInfo {
        pid,
        exe_path,
        argv,
    })
}

/// Parses Linux `/proc/<pid>/stat` and returns `true` when the process state is zombie (`Z`)
/// or dead (`X`/`x`). Handles arbitrary spaces and parentheses inside the `comm` field by
/// locating the last `')'`.
pub fn is_zombie_or_dead_stat(stat_raw: &str) -> bool {
    let Some(close_idx) = stat_raw.rfind(')') else {
        return false;
    };
    let rest = stat_raw[close_idx + 1..].trim_start();
    matches!(rest.chars().next(), Some('Z' | 'X' | 'x'))
}

/// Parses a NUL-separated Linux `/proc/<pid>/cmdline` buffer into exact `argv` entries.
///
/// Preserves spaces, Unicode/Cyrillic, and interior empty arguments, while ignoring the single
/// trailing NUL terminator written by the kernel.
pub fn parse_proc_cmdline(buf: &[u8]) -> Vec<String> {
    if buf.is_empty() {
        return Vec::new();
    }
    let trimmed = buf.strip_suffix(&[0]).unwrap_or(buf);
    if trimmed.is_empty() {
        return Vec::new();
    }
    trimmed
        .split(|&b| b == 0)
        .map(|slice| String::from_utf8_lossy(slice).into_owned())
        .collect()
}

/// Strips Linux's `" (deleted)"` suffix appended by the kernel to `/proc/<pid>/exe` when the
/// underlying executable has been unlinked/upgraded while running.
pub fn strip_deleted_suffix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(stripped) = s.strip_suffix(" (deleted)") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

/// Finds all running processes under `proc_root` whose `argv` contains `--user-data-dir=<abs_path>`.
pub fn find_profile_dir_holders_in(
    proc_root: &Path,
    user_data_dir: &Path,
) -> io::Result<Vec<ProcessInfo>> {
    let target_dir = canonicalize_or_abs(user_data_dir);
    let processes = list_processes_in(proc_root)?;
    Ok(processes
        .into_iter()
        .filter(|proc_info| {
            extract_arg_value(&proc_info.argv, "--user-data-dir")
                .is_some_and(|val| canonicalize_or_abs(Path::new(val)) == target_dir)
        })
        .collect())
}

fn matches_launch_owner(
    proc_info: &ProcessInfo,
    expected_bin: &Path,
    port_str: &str,
    expected_dir: &Path,
) -> bool {
    canonicalize_or_abs(&proc_info.exe_path) == expected_bin
        && extract_arg_value(&proc_info.argv, "--remote-debugging-port") == Some(port_str)
        && extract_arg_value(&proc_info.argv, "--user-data-dir")
            .is_some_and(|val| canonicalize_or_abs(Path::new(val)) == expected_dir)
}

/// Verifies exact ownership of a Chromium launch inside `proc_root`, preferring `preferred_pid`
/// (when provided and matching as a main process without `--type=`) before scanning all processes.
pub fn verify_launch_owner_in_preferring_pid(
    proc_root: &Path,
    binary_path: &Path,
    debug_port: u16,
    user_data_dir: &Path,
    preferred_pid: Option<u32>,
) -> io::Result<Option<ProcessInfo>> {
    let expected_bin = canonicalize_or_abs(binary_path);
    let expected_dir = canonicalize_or_abs(user_data_dir);
    let port_str = debug_port.to_string();

    if let Some(pid) = preferred_pid.filter(|&p| p > 0) {
        if let Some(proc_info) = inspect_process_in(proc_root, pid) {
            if matches_launch_owner(&proc_info, &expected_bin, &port_str, &expected_dir)
                && extract_arg_value(&proc_info.argv, "--type").is_none()
            {
                return Ok(Some(proc_info));
            }
        }
    }

    let processes = list_processes_in(proc_root)?;
    let mut fallback_match: Option<ProcessInfo> = None;

    for proc_info in processes {
        if !matches_launch_owner(&proc_info, &expected_bin, &port_str, &expected_dir) {
            continue;
        }

        let is_sub_process = extract_arg_value(&proc_info.argv, "--type").is_some();
        if !is_sub_process {
            return Ok(Some(proc_info));
        }
        if fallback_match.is_none() {
            fallback_match = Some(proc_info);
        }
    }

    Ok(fallback_match)
}

/// Verifies exact ownership of a Chromium launch inside `proc_root` by matching:
/// `(canonical exe_path, --remote-debugging-port=<debug_port>, --user-data-dir=<canonical abs_path>)`.
/// Prefers the main browser process (no `--type=` switch) when multiple processes match.
pub fn verify_launch_owner_in(
    proc_root: &Path,
    binary_path: &Path,
    debug_port: u16,
    user_data_dir: &Path,
) -> io::Result<Option<ProcessInfo>> {
    verify_launch_owner_in_preferring_pid(proc_root, binary_path, debug_port, user_data_dir, None)
}

/// Finds all running Linux processes whose `argv` holds `--user-data-dir=<abs_path>`.
#[cfg(target_os = "linux")]
pub fn find_profile_dir_holders(user_data_dir: &Path) -> io::Result<Vec<ProcessInfo>> {
    find_profile_dir_holders_in(Path::new(PROC_ROOT), user_data_dir)
}

/// Verifies exact ownership of a Linux Chromium launch via `/proc`, preferring `preferred_pid`.
#[cfg(target_os = "linux")]
pub fn verify_launch_owner_preferring_pid(
    binary_path: &Path,
    debug_port: u16,
    user_data_dir: &Path,
    preferred_pid: Option<u32>,
) -> io::Result<Option<ProcessInfo>> {
    verify_launch_owner_in_preferring_pid(
        Path::new(PROC_ROOT),
        binary_path,
        debug_port,
        user_data_dir,
        preferred_pid,
    )
}

/// Verifies exact ownership of a Linux Chromium launch via `/proc`.
#[cfg(target_os = "linux")]
pub fn verify_launch_owner(
    binary_path: &Path,
    debug_port: u16,
    user_data_dir: &Path,
) -> io::Result<Option<ProcessInfo>> {
    verify_launch_owner_preferring_pid(binary_path, debug_port, user_data_dir, None)
}

/// Re-export `send_sigkill` for symmetry with `process_macos`.
pub fn kill_verified_pid(pid: u32) -> io::Result<()> {
    send_sigkill(pid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn parse_proc_cmdline_handles_spaces_cyrillic_empty_args_and_trailing_nul() {
        let raw = b"/opt/antidebot/runtimes/chrome\0--user-data-dir=/data/profiles/\xD0\xBF\xD1\x80\xD0\xBE\xD1\x84\xD0\xB8\xD0\xBB\xD1\x8C 1\0\0--remote-debugging-port=9444\0";
        let argv = parse_proc_cmdline(raw);
        assert_eq!(argv.len(), 4);
        assert_eq!(argv[0], "/opt/antidebot/runtimes/chrome");
        assert_eq!(argv[1], "--user-data-dir=/data/profiles/профиль 1");
        assert_eq!(argv[2], "");
        assert_eq!(argv[3], "--remote-debugging-port=9444");

        assert!(parse_proc_cmdline(b"").is_empty());
        assert!(parse_proc_cmdline(b"\0").is_empty());
    }

    #[test]
    fn strip_deleted_suffix_cleans_unlinked_exe_paths() {
        assert_eq!(
            strip_deleted_suffix(Path::new("/opt/chrome/chrome (deleted)")),
            PathBuf::from("/opt/chrome/chrome")
        );
        assert_eq!(
            strip_deleted_suffix(Path::new("/opt/chrome/chrome")),
            PathBuf::from("/opt/chrome/chrome")
        );
    }

    #[test]
    fn mock_proc_finds_holders_and_prefers_main_browser_over_renderer() {
        let base = std::env::temp_dir().join(format!(
            "antidebot-proc-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let proc_root = base.join("proc");
        let bin = base.join("chrome");
        let profile_dir = base.join("profiles").join("p_alpha");
        fs::create_dir_all(&proc_root).unwrap();
        fs::create_dir_all(&profile_dir).unwrap();
        fs::write(&bin, b"#!/bin/sh\n").unwrap();

        // Non-numeric entry should be ignored
        fs::create_dir_all(proc_root.join("self")).unwrap();

        // PID 101: renderer subprocess (has --type=renderer)
        let p101 = proc_root.join("101");
        fs::create_dir_all(&p101).unwrap();
        symlink(&bin, p101.join("exe")).unwrap();
        let cmd101 = format!(
            "{}\0--type=renderer\0--user-data-dir={}\0--remote-debugging-port=9500\0",
            bin.display(),
            profile_dir.display()
        );
        fs::write(p101.join("cmdline"), cmd101.as_bytes()).unwrap();

        // PID 102: main browser process (no --type=)
        let p102 = proc_root.join("102");
        fs::create_dir_all(&p102).unwrap();
        symlink(&bin, p102.join("exe")).unwrap();
        let cmd102 = format!(
            "{}\0--user-data-dir={}\0--remote-debugging-port=9500\0",
            bin.display(),
            profile_dir.display()
        );
        fs::write(p102.join("cmdline"), cmd102.as_bytes()).unwrap();

        let holders = find_profile_dir_holders_in(&proc_root, &profile_dir).unwrap();
        assert_eq!(holders.len(), 2);

        let owner = verify_launch_owner_in(&proc_root, &bin, 9500, &profile_dir)
            .unwrap()
            .expect("main owner");
        assert_eq!(owner.pid, 102);

        // PID 105: second main-looking process (e.g. pre-exec fork); preferred_pid=105 must win when valid
        let p105 = proc_root.join("105");
        fs::create_dir_all(&p105).unwrap();
        symlink(&bin, p105.join("exe")).unwrap();
        fs::write(p105.join("cmdline"), cmd102.as_bytes()).unwrap();
        let preferred = verify_launch_owner_in_preferring_pid(
            &proc_root,
            &bin,
            9500,
            &profile_dir,
            Some(105),
        )
        .unwrap()
        .expect("preferred owner");
        assert_eq!(preferred.pid, 105);
        // Non-existent preferred PID falls back cleanly to scanning
        let fallback = verify_launch_owner_in_preferring_pid(
            &proc_root,
            &bin,
            9500,
            &profile_dir,
            Some(9999),
        )
        .unwrap()
        .expect("fallback owner");
        assert!(fallback.pid == 102 || fallback.pid == 105);

        let wrong_port = verify_launch_owner_in(&proc_root, &bin, 9501, &profile_dir).unwrap();
        assert!(wrong_port.is_none());

        // PID 103: zombie process (<defunct>) with state 'Z' must NEVER be treated as alive.
        let p103 = proc_root.join("103");
        fs::create_dir_all(&p103).unwrap();
        symlink(&bin, p103.join("exe")).unwrap();
        fs::write(p103.join("cmdline"), cmd102.as_bytes()).unwrap();
        fs::write(
            p103.join("stat"),
            b"103 (chrome (main)) Z 28 103 28 0 -1 4194304 0 0 0 0\n",
        )
        .unwrap();
        assert!(inspect_process_in(&proc_root, 103).is_none());
        assert!(is_zombie_or_dead_stat("103 (chrome (main)) Z 28 103"));
        assert!(is_zombie_or_dead_stat("104 (chrome) X 1 104"));
        assert!(!is_zombie_or_dead_stat("102 (chrome (main)) S 28 102"));

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_live_proc_inspects_current_process() {
        let my_pid = std::process::id();
        let my_exe = std::env::current_exe().expect("current_exe");
        let info = inspect_process(my_pid).expect("inspect current process via /proc");
        assert_eq!(info.pid, my_pid);
        assert_eq!(
            canonicalize_or_abs(&info.exe_path),
            canonicalize_or_abs(&my_exe)
        );
        assert!(!info.argv.is_empty());
    }
}
