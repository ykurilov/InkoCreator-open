//! Cross-platform native process inspection facade.
//!
//! Uses `/proc/<pid>/{exe,cmdline}` on Linux (`process_linux`) and `libSystem` /
//! `KERN_PROCARGS2` on macOS (`process_macos`) so `cargo test` and local runs work
//! identically on macOS/iMac and inside Linux Docker containers.

pub use crate::process_macos::{
    canonicalize_or_abs, extract_arg_value, send_sigkill, ProcessInfo,
};

#[cfg(target_os = "linux")]
pub use crate::process_linux::{
    find_profile_dir_holders, inspect_process, list_processes, verify_launch_owner,
    verify_launch_owner_preferring_pid,
};

#[cfg(target_os = "macos")]
pub use crate::process_macos::{
    find_profile_dir_holders, inspect_process, list_processes, verify_launch_owner,
    verify_launch_owner_preferring_pid,
};

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn list_processes() -> std::io::Result<Vec<ProcessInfo>> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "process inspection is only supported on Linux and macOS",
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn inspect_process(_pid: u32) -> Option<ProcessInfo> {
    None
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn find_profile_dir_holders(_user_data_dir: &std::path::Path) -> std::io::Result<Vec<ProcessInfo>> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "process inspection is only supported on Linux and macOS",
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn verify_launch_owner_preferring_pid(
    _binary_path: &std::path::Path,
    _debug_port: u16,
    _user_data_dir: &std::path::Path,
    _preferred_pid: Option<u32>,
) -> std::io::Result<Option<ProcessInfo>> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "process inspection is only supported on Linux and macOS",
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn verify_launch_owner(
    _binary_path: &std::path::Path,
    _debug_port: u16,
    _user_data_dir: &std::path::Path,
) -> std::io::Result<Option<ProcessInfo>> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "process inspection is only supported on Linux and macOS",
    ))
}
