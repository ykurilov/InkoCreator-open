//! Chromium profile launch/stop orchestrator adapted for Linux x64 (`Xvfb` + `aliasmode-chromium`)
//! while keeping full cross-platform compatibility with macOS for local tests.
//!
//! Key invariants:
//! - Per-profile async serialization (`profile_locks`)
//! - Pure testable command builder (`build_chromium_command_spec_for_os`) enforcing:
//!   - `DISPLAY=:99` (or `ANTIDEBOT_DISPLAY`) on Linux, NO `--headless=new` by default!
//!   - `--password-store=basic` on Linux (NO `--use-mock-keychain`, which is macOS-only)
//!   - Google session protection (`GOOGLE_API_KEY=no`, removes `GOOGLE_DEFAULT_CLIENT_ID`/`SECRET`,
//!     `--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials`)
//!   - WebRTC IP leak protection (`--force-webrtc-ip-handling-policy=disable_non_proxied_udp` with proxy)
//!   - Loopback proxy relay (`127.0.0.1:<relay_port>`), NEVER passing proxy passwords in argv
//!   - Native sandbox preserved by default (opt-in `ANTIDEBOT_NO_SANDBOX=1` only if container lacks `SYS_ADMIN`)
//! - Graceful CDP `Browser.close` -> verified `SIGKILL` fallback -> background cache cleanup

use std::collections::{HashMap, HashSet};
use std::io;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use rand::Rng;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, watch, Mutex as AsyncMutex, RwLock};
use tokio_util::sync::CancellationToken;

use crate::apostate_profile::build_linux_apostate_profile_b64;
use crate::cdp::{
    capture_fingerprint_via_cdp, fetch_cdp_version, graceful_browser_close,
    spawn_geolocation_watcher, spawn_window_fit_watcher, wait_for_cdp_ready, CdpError,
};
use crate::fingerprint::{
    compute_persona_digest, compute_window_size, evaluate_attestation, generate_stealth_extension,
    geolocation_for_timezone,
};
use crate::locale;
use crate::models::{
    FingerprintVerdict, GeoIpInfo, GeolocationConfig, LaunchRecord, ObservedFingerprint,
    PlatformOs, Profile, ProfileLifecycleState, ProfileRuntimeView, ProfileUpdateInput,
    ProxyCheckResult, ProxySpec, ProxyStatus, RuntimeInfo, WebRtcPolicy,
};
use crate::prefs::{
    clean_post_stop_caches, clear_stale_profile_state, has_restorable_session,
    prepare_profile_preferences,
};
use crate::process::{
    canonicalize_or_abs, find_profile_dir_holders, send_sigkill, verify_launch_owner,
    verify_launch_owner_preferring_pid, ProcessInfo,
};
use crate::profile_id::{resolve_profile_dir, ProfileIdError};
use crate::proxy::{
    geoip_cache_key, lookup_exit_geoip, proxy_identity_key, GeoIpCache, GeoIpEndpoints,
    ProxyRelayHandle, RelayStartError,
};
use crate::runtime::{
    compute_file_sha256, extract_chromium_major, resolve_active_runtime, RuntimeError,
};
use crate::store::{Store, StoreError};

/// Debug port range reserved for per-profile Chromium CDP endpoints (never port `0`!).
pub const DEBUG_PORT_MIN: u16 = 9333;
pub const DEBUG_PORT_MAX: u16 = 9999;

/// Default Xvfb display on Linux containers when neither `ANTIDEBOT_DISPLAY` nor `DISPLAY` is set.
pub const DEFAULT_LINUX_DISPLAY: &str = ":99";

const CDP_READY_TIMEOUT: Duration = Duration::from_secs(60);
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(12);
const TEARDOWN_KILL_TIMEOUT: Duration = Duration::from_secs(4);
const GEOIP_LAUNCH_TIMEOUT: Duration = Duration::from_secs(5);
const GEOIP_FRESHNESS_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const DISK_CACHE_SIZE_BYTES: u64 = 20_971_520; // 20 MiB
const EXISTING_CDP_PROBE_TIMEOUT: Duration = Duration::from_millis(600);

const SHUTTING_DOWN_MESSAGE: &str = "Server is shutting down";
const PROXY_CHANGED_DURING_LAUNCH_MESSAGE: &str =
    "Profile proxy changed during launch; retry starting the profile";
const OWNER_STATE_UNKNOWN_MESSAGE: &str =
    "Unable to verify whether profile browser is already running; retry";
const RELAY_RESTORE_FAILED_MESSAGE: &str =
    "Failed to re-bind local proxy relay; restart profile";
pub const GEOIP_FALLBACK_WARNING: &str =
    "Exit GeoIP lookup failed during launch; browser opened with existing timezone";

const LAUNCH_ACTIVE_PROXY_KEY: &str = "antidebot_active_proxy";

/// Errors returned by [`Launcher`] operations.
#[derive(Debug, Error)]
pub enum LauncherError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("profile id error: {0}")]
    ProfileId(#[from] ProfileIdError),
    #[error("runtime error: {0}")]
    Runtime(#[from] RuntimeError),
    #[error("proxy relay error: {0}")]
    Relay(#[from] RelayStartError),
    #[error("CDP error: {0}")]
    Cdp(#[from] CdpError),
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("profile '{0}' not found")]
    ProfileNotFound(String),
    #[error("profile '{0}' is in trash and cannot be launched")]
    ProfileTrashed(String),
    #[error("profile '{profile_id}' has a quarantined proxy error: {reason}")]
    ProxyQuarantined { profile_id: String, reason: String },
    #[error("no free CDP debug port available in {DEBUG_PORT_MIN}..={DEBUG_PORT_MAX}")]
    NoFreeDebugPort,
    #[error("profile '{profile_id}' is already running with headless={running_headless} (requested headless={requested_headless})")]
    ModeConflict {
        profile_id: String,
        running_headless: bool,
        requested_headless: bool,
    },
    #[error("failed to launch profile: {0}")]
    LaunchFailed(String),
    #[error("failed to stop profile: {0}")]
    StopFailed(String),
    #[error("profile '{0}' is not currently running")]
    NotRunning(String),
}

/// Options controlling how a profile is started.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LaunchOptions {
    /// Always defaults to `false` (headed on Xvfb `:99` on Linux). Never pass `--headless=new`
    /// unless explicitly requested here.
    #[serde(default)]
    pub headless: bool,
    #[serde(default)]
    pub automation_client: bool,
    #[serde(default)]
    pub sync_geoip: bool,
}

/// Outcome returned by [`Launcher::start_profile`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaunchOutcome {
    pub runtime: ProfileRuntimeView,
    pub already_open: bool,
    pub owned_by_connection: bool,
    pub keep_open: bool,
    #[serde(default)]
    pub warning: Option<String>,
}

/// Outcome returned by [`Launcher::stop_profile`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloseOutcome {
    pub closed: bool,
    pub kept_open: bool,
    pub keep_open: bool,
}

/// Pure, inspectable specification of the Chromium process command line and environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChromiumCommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env_set: Vec<(String, String)>,
    pub env_remove: Vec<String>,
}

/// OS-level launch environment parameters for pure command construction & testing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsLaunchTarget {
    pub is_linux: bool,
    pub is_macos: bool,
    pub display: Option<String>,
    pub allow_no_sandbox: bool,
    /// Opt-in (`ANTIDEBOT_WEBRTC_SPOOF_IP=1`): passes `--fingerprint-webrtc-ip=<exit_ip>`.
    /// Disabled by default because synthetic `typ host` ICE candidates still compute their
    /// RFC 5245 `foundation` hash from the real container bridge IP (`10.100.x.x`), which
    /// CreepJS can reverse-lookup. Pure `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`
    /// prevents all WebRTC IP leaks cleanly across CreepJS, BrowserLeaks, BrowserScan, and IPHey.
    pub spoof_webrtc_ip: bool,
}

impl OsLaunchTarget {
    /// Reads the live host OS, `ANTIDEBOT_DISPLAY`/`DISPLAY`, `ANTIDEBOT_NO_SANDBOX`,
    /// and `ANTIDEBOT_WEBRTC_SPOOF_IP`.
    pub fn current_host() -> Self {
        let is_linux = cfg!(target_os = "linux");
        let is_macos = cfg!(target_os = "macos");
        let display = if is_linux {
            let resolved = std::env::var("ANTIDEBOT_DISPLAY")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| std::env::var("DISPLAY").ok().filter(|s| !s.trim().is_empty()))
                .unwrap_or_else(|| DEFAULT_LINUX_DISPLAY.to_owned());
            Some(resolved)
        } else {
            None
        };
        let allow_no_sandbox = std::env::var("ANTIDEBOT_NO_SANDBOX")
            .ok()
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        let spoof_webrtc_ip = std::env::var("ANTIDEBOT_WEBRTC_SPOOF_IP")
            .ok()
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);
        Self {
            is_linux,
            is_macos,
            display,
            allow_no_sandbox,
            spoof_webrtc_ip,
        }
    }
}

fn is_loopback_proxy_host(host: &str) -> bool {
    let trimmed = host.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    unbracketed.eq_ignore_ascii_case("localhost")
        || unbracketed == "127.0.0.1"
        || unbracketed == "::1"
}

pub fn geoip_fallback_warning(geoip_attempted: bool, geoip_succeeded: bool) -> Option<String> {
    if geoip_attempted && !geoip_succeeded {
        Some(GEOIP_FALLBACK_WARNING.to_owned())
    } else {
        None
    }
}

fn is_geoip_check_stale(check: Option<&ProxyCheckResult>, now_ms: i64) -> bool {
    match check {
        Some(c) if c.checked_at > 0 => now_ms.saturating_sub(c.checked_at) > GEOIP_FRESHNESS_TTL_MS,
        _ => true,
    }
}

pub fn should_auto_sync_geoip(profile: &Profile, options: &LaunchOptions) -> bool {
    should_auto_sync_geoip_at(profile, options, Utc::now().timestamp_millis())
}

fn should_auto_sync_geoip_at(profile: &Profile, options: &LaunchOptions, now_ms: i64) -> bool {
    let Some(ref proxy) = profile.proxy else {
        return false;
    };
    if options.sync_geoip {
        return true;
    }
    if is_loopback_proxy_host(&proxy.host) {
        return false;
    }
    if profile.last_proxy_check.as_ref().is_some_and(|c| c.rotating) {
        return true;
    }

    let has_exit_ip = profile
        .last_proxy_check
        .as_ref()
        .and_then(|c| c.exit_ip.as_deref())
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_exit_ip {
        return true;
    }

    if is_geoip_check_stale(profile.last_proxy_check.as_ref(), now_ms) {
        return true;
    }

    let has_geo_timezone = profile
        .last_proxy_check
        .as_ref()
        .and_then(|c| c.geo.as_ref())
        .and_then(|g| g.timezone.as_deref())
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());

    !profile.fingerprint.timezone_manual && !has_geo_timezone
}

/// Browser-facing loopback relay configuration passed to [`build_chromium_command_spec_for_os`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RelayBrowserSpec<'a> {
    pub proxy_url: &'a str,
    pub supports_udp: bool,
}

/// Returns `true` only when the relay uses native SOCKS5 AND a previous proxy check explicitly
/// confirmed working UDP forwarding (`udp_supported == Some(true)`).
pub fn effective_relay_supports_udp(
    relay_supports_udp: bool,
    last_check: Option<&ProxyCheckResult>,
) -> bool {
    relay_supports_udp && matches!(last_check.and_then(|c| c.udp_supported), Some(true))
}

/// Builds the Chromium command spec for the current host OS.
#[allow(clippy::too_many_arguments)]
pub fn build_chromium_command_spec(
    runtime: &RuntimeInfo,
    profile: &Profile,
    user_data_dir: &Path,
    debug_port: u16,
    relay_browser: Option<RelayBrowserSpec<'_>>,
    extension_dirs: &[PathBuf],
    headless: bool,
    has_session: bool,
    exit_ip: Option<&str>,
    host_cores: u32,
) -> ChromiumCommandSpec {
    build_chromium_command_spec_for_os(
        runtime,
        profile,
        user_data_dir,
        debug_port,
        relay_browser,
        extension_dirs,
        headless,
        has_session,
        exit_ip,
        host_cores,
        &OsLaunchTarget::current_host(),
    )
}

/// Pure, OS-parameterized command builder so Linux/Xvfb flags can be thoroughly unit-tested
/// even when running `cargo test` on macOS.
#[allow(clippy::too_many_arguments)]
pub fn build_chromium_command_spec_for_os(
    runtime: &RuntimeInfo,
    profile: &Profile,
    user_data_dir: &Path,
    debug_port: u16,
    relay_browser: Option<RelayBrowserSpec<'_>>,
    extension_dirs: &[PathBuf],
    headless: bool,
    has_session: bool,
    exit_ip: Option<&str>,
    host_cores: u32,
    os_target: &OsLaunchTarget,
) -> ChromiumCommandSpec {
    let effective_locale = locale::normalize_chromium_locale(&profile.fingerprint.locale);
    let locale_utf8 = locale_to_utf8_env(&effective_locale);
    let mut env_set = vec![
        ("GOOGLE_API_KEY".to_owned(), "no".to_owned()),
        ("TZ".to_owned(), profile.fingerprint.timezone.clone()),
        ("LANG".to_owned(), locale_utf8.clone()),
        ("LC_ALL".to_owned(), locale_utf8),
    ];

    if os_target.is_linux {
        let display = os_target
            .display
            .clone()
            .unwrap_or_else(|| DEFAULT_LINUX_DISPLAY.to_owned());
        env_set.push(("DISPLAY".to_owned(), display));
    }

    let env_remove = vec![
        "GOOGLE_DEFAULT_CLIENT_ID".to_owned(),
        "GOOGLE_DEFAULT_CLIENT_SECRET".to_owned(),
    ];

    let effective_webrtc = effective_webrtc_policy(profile);
    let (win_w, win_h) = if os_target.is_linux {
        (
            profile.fingerprint.screen_width.max(800),
            profile.fingerprint.screen_height.max(600),
        )
    } else {
        compute_window_size(
            profile.fingerprint.screen_width,
            profile.fingerprint.screen_height,
        )
    };

    let mut args = vec![
        format!("--user-data-dir={}", user_data_dir.display()),
        format!("--remote-debugging-port={debug_port}"),
        "--remote-debugging-address=127.0.0.1".to_owned(),
    ];

    if headless && !runtime.capabilities.supports_native_fingerprint_flags {
        args.push("--disable-blink-features=AutomationControlled".to_owned());
    }

    args.push("--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials".to_owned());

    if os_target.is_macos {
        args.push("--use-mock-keychain".to_owned());
    } else if os_target.is_linux {
        args.push("--password-store=basic".to_owned());
    }

    if os_target.allow_no_sandbox {
        tracing::warn!(
            profile_id = %profile.id,
            "ANTIDEBOT_NO_SANDBOX=1 enabled; passing --no-sandbox (prefer Docker cap_add: SYS_ADMIN instead)"
        );
        args.push("--no-sandbox".to_owned());
    }

    args.extend([
        "--no-first-run".to_owned(),
        "--no-default-browser-check".to_owned(),
        "--disable-background-mode".to_owned(),
        "--disable-renderer-backgrounding".to_owned(),
        format!("--disk-cache-size={DISK_CACHE_SIZE_BYTES}"),
        format!("--window-size={win_w},{win_h}"),
        "--window-position=0,0".to_owned(),
        format!("--lang={effective_locale}"),
        format!(
            "--force-webrtc-ip-handling-policy={}",
            effective_webrtc.as_chromium_flag_value()
        ),
    ]);

    if os_target.is_linux && !headless {
        args.push("--start-maximized".to_owned());
    }

    if let Some(relay_spec) = relay_browser {
        args.push(format!("--proxy-server={}", relay_spec.proxy_url));
        // Prevent any external domain DNS resolution outside the proxy relay while still allowing
        // loopback 127.0.0.1 for local OAuth MCP callbacks (`mcp_oauth.rs`: 127.0.0.1:<port>).
        // Intentionally DO NOT pass `--proxy-bypass-list=<-loopback>` so Chromium keeps its
        // standard loopback bypass for 127.0.0.1/localhost OAuth callbacks while SSRF filtering
        // inside `relay.rs` blocks any proxied attempt to reach local/private/metadata targets.
        args.push("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1".to_owned());
        if !relay_spec.supports_udp {
            args.push("--disable-quic".to_owned());
        }
    }

    if has_session {
        args.push("--restore-last-session".to_owned());
    }

    if !extension_dirs.is_empty() && runtime.capabilities.supports_load_extension {
        let joined = extension_dirs
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(",");
        args.push(format!("--load-extension={joined}"));
        args.push(format!("--disable-extensions-except={joined}"));
    }

    if headless {
        args.push("--headless=new".to_owned());
    }

    if runtime.capabilities.supports_native_fingerprint_flags {
        let clamped_cores = profile
            .fingerprint
            .hardware_concurrency
            .clamp(1, host_cores.max(1));

        if os_target.is_linux && profile.fingerprint.platform_os == PlatformOs::Linux {
            // On Linux, aliasmode-chromium 159's built-in composer restricts `fonts.enumeration_allowlist`
            // to 9 families, causing Pixelscan `/s/api/co` to fail `osFontsStatus` (`Masking detected`).
            // Passing an authored schema v3 `--apostate-profile` without a `fonts` section preserves
            // native Ubuntu Desktop font enumeration alongside the full composed Linux GPU/WebGPU/GL
            // surface and per-seed `--fingerprint-noise`.
            let chromium_major = extract_chromium_major(&runtime.version).unwrap_or(159);
            let b64 = build_linux_apostate_profile_b64(
                profile,
                &effective_locale,
                chromium_major,
                clamped_cores,
            );
            args.push(format!("--apostate-profile={b64}"));
        } else {
            args.push(format!("--fingerprint={}", profile.fingerprint.seed));
            args.push(format!(
                "--fingerprint-platform={}",
                profile.fingerprint.platform_os.as_str()
            ));
            args.push(format!(
                "--fingerprint-screen-width={}",
                profile.fingerprint.screen_width
            ));
            args.push(format!(
                "--fingerprint-screen-height={}",
                profile.fingerprint.screen_height
            ));
            args.push(format!(
                "--fingerprint-timezone={}",
                profile.fingerprint.timezone
            ));
            args.push(format!("--fingerprint-locale={effective_locale}"));
            args.push(format!(
                "--fingerprint-hardware-concurrency={clamped_cores}"
            ));
        }

        args.push("--fingerprint-noise".to_owned());

        if os_target.spoof_webrtc_ip && runtime.capabilities.supports_native_webrtc_ip {
            if let Some(ip) = exit_ip.map(str::trim).filter(|s| !s.is_empty()) {
                args.push(format!("--fingerprint-webrtc-ip={ip}"));
            }
        }
        if runtime.capabilities.supports_native_window_label && !profile.name.trim().is_empty() {
            args.push(format!("--aliasmode-window-label={}", profile.name.trim()));
        }
    }

    ChromiumCommandSpec {
        program: PathBuf::from(&runtime.executable_path),
        args,
        env_set,
        env_remove,
    }
}

struct RunningProfileHandle {
    profile_id: String,
    pid: u32,
    debug_port: u16,
    relay_port: Option<u16>,
    ws_url: String,
    started_at: i64,
    binary_path: PathBuf,
    user_data_dir: PathBuf,
    persona_digest: String,
    headless: bool,
    keep_open: bool,
    relay_restore_failed: bool,
    child: Option<Child>,
    relay: Option<ProxyRelayHandle>,
    cancel_token: CancellationToken,
    window_fit_task: Option<tokio::task::JoinHandle<()>>,
    geo_watcher_task: Option<tokio::task::JoinHandle<()>>,
    exit_watcher_task: Option<tokio::task::JoinHandle<()>>,
}

impl RunningProfileHandle {
    fn shutdown_aux_tasks(&mut self, abort_exit_watcher: bool) {
        self.cancel_token.cancel();
        if let Some(task) = self.window_fit_task.take() {
            task.abort();
        }
        if let Some(task) = self.geo_watcher_task.take() {
            task.abort();
        }
        if let Some(task) = self.exit_watcher_task.take() {
            if abort_exit_watcher {
                task.abort();
            }
        }
        if let Some(relay) = self.relay.take() {
            relay.close();
        }
    }

    fn to_view(&self, current_persona_digest: Option<&str>) -> ProfileRuntimeView {
        let needs_restart = self.relay_restore_failed
            || current_persona_digest
                .map(|d| d != self.persona_digest)
                .unwrap_or(false);
        ProfileRuntimeView {
            profile_id: self.profile_id.clone(),
            state: ProfileLifecycleState::Running,
            pid: Some(self.pid),
            debug_port: Some(self.debug_port),
            relay_port: self.relay_port,
            needs_restart,
            keep_open: self.keep_open,
            started_at: Some(self.started_at),
            error: self
                .relay_restore_failed
                .then(|| RELAY_RESTORE_FAILED_MESSAGE.to_owned()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OwnerCheck {
    Alive,
    Dead,
    Unknown,
}

struct CacheClearBarrier {
    generation: u64,
    done: watch::Receiver<bool>,
}

struct StartingGuard {
    profiles: Arc<StdMutex<HashMap<String, usize>>>,
    profile_id: String,
}

impl StartingGuard {
    fn enter(profiles: &Arc<StdMutex<HashMap<String, usize>>>, profile_id: &str) -> Self {
        if let Ok(mut map) = profiles.lock() {
            *map.entry(profile_id.to_owned()).or_insert(0) += 1;
        }
        Self {
            profiles: profiles.clone(),
            profile_id: profile_id.to_owned(),
        }
    }
}

impl Drop for StartingGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.profiles.lock() {
            if let Some(count) = map.get_mut(&self.profile_id) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    map.remove(&self.profile_id);
                }
            }
        }
    }
}

/// Central orchestrator for Chromium profile lifecycles, loopback proxy relays, CDP attestation,
/// and survivor reconciliation.
pub struct Launcher {
    store: Arc<Store>,
    data_dir: PathBuf,
    geo_cache: Arc<GeoIpCache>,
    running: Arc<RwLock<HashMap<String, RunningProfileHandle>>>,
    reserved_ports: Arc<StdMutex<HashSet<u16>>>,
    profile_locks: Arc<StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>>,
    cache_clears: Arc<StdMutex<HashMap<String, CacheClearBarrier>>>,
    cache_clear_generation: Arc<AtomicU64>,
    starting_profiles: Arc<StdMutex<HashMap<String, usize>>>,
    shutting_down: Arc<AtomicBool>,
    status_tx: broadcast::Sender<ProfileRuntimeView>,
}

impl Launcher {
    pub fn new(store: Arc<Store>, data_dir: PathBuf) -> Self {
        let (status_tx, _) = broadcast::channel(256);
        Self {
            store,
            data_dir,
            geo_cache: Arc::new(GeoIpCache::new()),
            running: Arc::new(RwLock::new(HashMap::new())),
            reserved_ports: Arc::new(StdMutex::new(HashSet::new())),
            profile_locks: Arc::new(StdMutex::new(HashMap::new())),
            cache_clears: Arc::new(StdMutex::new(HashMap::new())),
            cache_clear_generation: Arc::new(AtomicU64::new(0)),
            starting_profiles: Arc::new(StdMutex::new(HashMap::new())),
            shutting_down: Arc::new(AtomicBool::new(false)),
            status_tx,
        }
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn profiles_root(&self) -> PathBuf {
        self.data_dir.join("profiles")
    }

    pub fn geo_cache(&self) -> &Arc<GeoIpCache> {
        &self.geo_cache
    }

    pub fn subscribe_status(&self) -> broadcast::Receiver<ProfileRuntimeView> {
        self.status_tx.subscribe()
    }

    /// Starts a profile (or attaches to an already-running instance).
    pub async fn start_profile(
        &self,
        profile_id: &str,
        options: LaunchOptions,
    ) -> Result<LaunchOutcome, LauncherError> {
        let _starting = StartingGuard::enter(&self.starting_profiles, profile_id);
        let lock = self.get_profile_lock(profile_id);
        let _guard = lock.lock().await;

        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(LauncherError::LaunchFailed(
                SHUTTING_DOWN_MESSAGE.to_owned(),
            ));
        }

        let mut profile = self
            .store
            .get_profile(profile_id)?
            .ok_or_else(|| LauncherError::ProfileNotFound(profile_id.to_owned()))?;

        if profile.trashed_at > 0 {
            return Err(LauncherError::ProfileTrashed(profile_id.to_owned()));
        }
        if let Some(ref reason) = profile.proxy_error {
            return Err(LauncherError::ProxyQuarantined {
                profile_id: profile_id.to_owned(),
                reason: reason.clone(),
            });
        }

        if let Some(existing_outcome) = self.check_existing_running(&profile, options).await? {
            return Ok(existing_outcome);
        }

        if let Some(adopted) = self.adopt_recorded_survivor(&profile, options).await? {
            return Ok(adopted);
        }

        self.wait_for_cache_clear(profile_id).await;

        let profiles_root = self.profiles_root();
        std::fs::create_dir_all(&profiles_root)?;
        let user_data_dir = resolve_profile_dir(&profiles_root, profile_id)?;
        std::fs::create_dir_all(&user_data_dir)?;
        let user_data_dir = canonicalize_or_abs(&user_data_dir);

        reap_orphan_holders(&user_data_dir).await;

        let data_dir_str = self.data_dir.to_string_lossy().into_owned();
        let settings = self.store.get_settings(&data_dir_str)?;
        let runtime = resolve_active_runtime(&self.data_dir, &settings)?;

        let debug_port = self.allocate_debug_port()?;
        let has_session = has_restorable_session(&user_data_dir);
        let host_cores = host_logical_cores();
        let builtin_ext_dir = user_data_dir.join("_antidebot_stealth");

        let (relay, launched_proxy, launch_warning, effective_headless, spec) = {
            let mut prepared = None;
            for prepare_attempt in 0..2 {
                let (relay, launched_proxy, exit_ip, launch_warning) = match self
                    .start_relay_and_sync_geoip(profile_id, &mut profile, &options)
                    .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        self.release_debug_port(debug_port);
                        return Err(err);
                    }
                };
                let effective_headless = if profile.keep_open {
                    false
                } else {
                    options.headless
                };
                let relay_proxy_url = relay.as_ref().map(ProxyRelayHandle::browser_proxy_url);
                let relay_supports_udp = effective_relay_supports_udp(
                    relay.as_ref().is_some_and(ProxyRelayHandle::supports_udp),
                    profile.last_proxy_check.as_ref(),
                );
                let relay_browser = relay_proxy_url.as_deref().map(|proxy_url| RelayBrowserSpec {
                    proxy_url,
                    supports_udp: relay_supports_udp,
                });

                let effective_webrtc = effective_webrtc_policy(&profile);
                let block_geolocation =
                    relay.is_some() && profile.fingerprint.geolocation.is_none();

                if let Err(err) = prepare_profile_preferences(
                    &user_data_dir,
                    effective_webrtc,
                    &profile.fingerprint.languages,
                    true,
                    relay.is_some(),
                    block_geolocation,
                ) {
                    if let Some(r) = relay {
                        r.close();
                    }
                    self.release_debug_port(debug_port);
                    return Err(LauncherError::Io(err));
                }

                // Built-in MV3 WebRTC privacy shield (and JS noise ONLY on unpatched runtimes).
                if let Err(err) = generate_stealth_extension(
                    &builtin_ext_dir,
                    &profile.fingerprint,
                    effective_webrtc,
                    runtime.capabilities.supports_native_fingerprint_flags,
                ) {
                    if let Some(r) = relay {
                        r.close();
                    }
                    self.release_debug_port(debug_port);
                    return Err(LauncherError::Io(err));
                }

                let extension_dirs =
                    resolve_extension_dirs(&self.store, &profile.extensions, &builtin_ext_dir);

                let spec = build_chromium_command_spec(
                    &runtime,
                    &profile,
                    &user_data_dir,
                    debug_port,
                    relay_browser,
                    &extension_dirs,
                    effective_headless,
                    has_session,
                    exit_ip.as_deref(),
                    host_cores,
                );

                // Re-read fresh profile from Store right before spawning Chromium so concurrent
                // proxy, fingerprint, or metadata edits during GeoIP/prep never launch stale config.
                let fresh = match self.store.get_profile(profile_id) {
                    Ok(Some(p)) => p,
                    Ok(None) => {
                        if let Some(r) = relay {
                            r.close();
                        }
                        self.release_debug_port(debug_port);
                        return Err(LauncherError::ProfileNotFound(profile_id.to_owned()));
                    }
                    Err(err) => {
                        if let Some(r) = relay {
                            r.close();
                        }
                        self.release_debug_port(debug_port);
                        return Err(LauncherError::Store(err));
                    }
                };
                if fresh.trashed_at > 0 {
                    if let Some(r) = relay {
                        r.close();
                    }
                    self.release_debug_port(debug_port);
                    return Err(LauncherError::ProfileTrashed(profile_id.to_owned()));
                }
                if let Some(ref reason) = fresh.proxy_error {
                    if let Some(r) = relay {
                        r.close();
                    }
                    self.release_debug_port(debug_port);
                    return Err(LauncherError::ProxyQuarantined {
                        profile_id: profile_id.to_owned(),
                        reason: reason.clone(),
                    });
                }

                let proxy_changed = fresh.proxy.as_ref().map(proxy_identity_key)
                    != launched_proxy.as_ref().map(proxy_identity_key);
                let fp_or_webrtc_changed = fresh.fingerprint != profile.fingerprint
                    || fresh.webrtc_policy != profile.webrtc_policy;
                if proxy_changed || fp_or_webrtc_changed {
                    if let Some(r) = relay {
                        r.close();
                    }
                    if prepare_attempt > 0 {
                        self.release_debug_port(debug_port);
                        return Err(LauncherError::LaunchFailed(
                            PROXY_CHANGED_DURING_LAUNCH_MESSAGE.to_owned(),
                        ));
                    }
                    profile = fresh;
                    continue;
                }

                let meta_changed = fresh.name != profile.name
                    || fresh.keep_open != profile.keep_open
                    || fresh.extensions != profile.extensions;
                profile = fresh;
                let (effective_headless, spec) = if meta_changed {
                    let effective_headless = if profile.keep_open {
                        false
                    } else {
                        options.headless
                    };
                    let extension_dirs = resolve_extension_dirs(
                        &self.store,
                        &profile.extensions,
                        &builtin_ext_dir,
                    );
                    let spec = build_chromium_command_spec(
                        &runtime,
                        &profile,
                        &user_data_dir,
                        debug_port,
                        relay_browser,
                        &extension_dirs,
                        effective_headless,
                        has_session,
                        exit_ip.as_deref(),
                        host_cores,
                    );
                    (effective_headless, spec)
                } else {
                    (effective_headless, spec)
                };

                prepared = Some((relay, launched_proxy, launch_warning, effective_headless, spec));
                break;
            }
            match prepared {
                Some(v) => v,
                None => {
                    self.release_debug_port(debug_port);
                    return Err(LauncherError::LaunchFailed(
                        PROXY_CHANGED_DURING_LAUNCH_MESSAGE.to_owned(),
                    ));
                }
            }
        };
        let relay_port = relay.as_ref().map(ProxyRelayHandle::port);

        let binary_sha256 = runtime
            .sha256
            .clone()
            .or_else(|| compute_file_sha256(&spec.program).ok())
            .unwrap_or_default();
        let persona_digest = current_persona_digest(&profile);
        let persona_json = launch_persona_json(&profile.fingerprint, launched_proxy.as_ref());
        let started_at = Utc::now().timestamp_millis();

        let provisional = LaunchRecord {
            profile_id: profile_id.to_owned(),
            pid: 0,
            debug_port,
            relay_port,
            ws_url: String::new(),
            started_at,
            binary_path: spec.program.to_string_lossy().into_owned(),
            binary_sha256: binary_sha256.clone(),
            user_data_dir: user_data_dir.to_string_lossy().into_owned(),
            persona_digest: persona_digest.clone(),
            persona_json: persona_json.clone(),
            headless: effective_headless,
        };
        if let Err(err) = self.store.upsert_launch(&provisional) {
            self.release_debug_port(debug_port);
            if let Some(r) = relay {
                r.close();
            }
            return Err(LauncherError::Store(err));
        }

        self.broadcast_status(ProfileRuntimeView {
            profile_id: profile_id.to_owned(),
            state: ProfileLifecycleState::Starting,
            pid: None,
            debug_port: Some(debug_port),
            relay_port,
            needs_restart: false,
            keep_open: profile.keep_open,
            started_at: Some(started_at),
            error: None,
        });

        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for key in &spec.env_remove {
            cmd.env_remove(key);
        }
        for (k, v) in &spec.env_set {
            cmd.env(k, v);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let _ = self.store.delete_launch(profile_id);
                self.release_debug_port(debug_port);
                if let Some(r) = relay {
                    r.close();
                }
                self.broadcast_error(profile_id, profile.keep_open, format!("spawn failed: {err}"));
                return Err(LauncherError::LaunchFailed(format!(
                    "failed to spawn Chromium '{}': {err}",
                    spec.program.display()
                )));
            }
        };

        let pid = child.id().unwrap_or(0);

        let cdp_res = wait_for_cdp_ready(debug_port, CDP_READY_TIMEOUT, || {
            matches!(child.try_wait(), Ok(None))
        })
        .await;

        let cdp_info = match cdp_res {
            Ok(info) => info,
            Err(err) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                let _ = self.store.delete_launch(profile_id);
                self.release_debug_port(debug_port);
                if let Some(r) = relay {
                    r.close();
                }
                self.broadcast_error(profile_id, profile.keep_open, err.to_string());
                return Err(LauncherError::Cdp(err));
            }
        };

        let final_record = LaunchRecord {
            pid,
            ws_url: cdp_info.web_socket_debugger_url.clone(),
            ..provisional
        };
        let _ = self.store.upsert_launch(&final_record);
        let _ = self.store.touch_last_open(profile_id);

        let cancel_token = CancellationToken::new();

        let window_fit_task = if !effective_headless {
            Some(spawn_window_fit_watcher(
                debug_port,
                profile.fingerprint.screen_width,
                profile.fingerprint.screen_height,
                cancel_token.clone(),
            ))
        } else {
            None
        };

        let geo_watcher_task = profile.fingerprint.geolocation.as_ref().map(|geo| {
            spawn_geolocation_watcher(
                debug_port,
                geo.latitude,
                geo.longitude,
                geo.accuracy,
                cancel_token.clone(),
            )
        });

        let exit_watcher_task = Some(self.spawn_external_exit_watcher(
            profile_id.to_owned(),
            started_at,
            debug_port,
            spec.program.clone(),
            user_data_dir.clone(),
            cancel_token.clone(),
        ));

        let handle = RunningProfileHandle {
            profile_id: profile_id.to_owned(),
            pid,
            debug_port,
            relay_port,
            ws_url: cdp_info.web_socket_debugger_url,
            started_at,
            binary_path: spec.program,
            user_data_dir,
            persona_digest: persona_digest.clone(),
            headless: effective_headless,
            keep_open: profile.keep_open,
            relay_restore_failed: false,
            child: Some(child),
            relay,
            cancel_token,
            window_fit_task,
            geo_watcher_task,
            exit_watcher_task,
        };

        let view = handle.to_view(Some(&persona_digest));
        {
            let mut map = self.running.write().await;
            map.insert(profile_id.to_owned(), handle);
        }
        self.broadcast_status(view.clone());

        Ok(LaunchOutcome {
            runtime: view,
            already_open: false,
            owned_by_connection: options.automation_client && !profile.keep_open,
            keep_open: profile.keep_open,
            warning: launch_warning,
        })
    }

    /// Stops a running profile cleanly via CDP `Browser.close`, falling back to verified `SIGKILL`.
    pub async fn stop_profile(
        &self,
        profile_id: &str,
        from_automation: bool,
    ) -> Result<CloseOutcome, LauncherError> {
        let lock = self.get_profile_lock(profile_id);
        let _guard = lock.lock().await;

        let profile_opt = self.store.get_profile(profile_id)?;
        let keep_open = profile_opt.as_ref().is_some_and(|p| p.keep_open);

        if from_automation && keep_open {
            return Ok(CloseOutcome {
                closed: false,
                kept_open: true,
                keep_open: true,
            });
        }

        let handle_opt = {
            let mut map = self.running.write().await;
            map.remove(profile_id)
        };
        let launch_opt = self.store.get_launch(profile_id)?;

        let (debug_port, binary_path, user_data_dir, mut handle_opt) =
            if let Some(handle) = handle_opt {
                (
                    handle.debug_port,
                    handle.binary_path.clone(),
                    handle.user_data_dir.clone(),
                    Some(handle),
                )
            } else if let Some(launch) = launch_opt {
                (
                    launch.debug_port,
                    PathBuf::from(launch.binary_path),
                    PathBuf::from(launch.user_data_dir),
                    None,
                )
            } else {
                return Ok(CloseOutcome {
                    closed: false,
                    kept_open: false,
                    keep_open,
                });
            };

        let _ = graceful_browser_close(debug_port, Duration::from_secs(3)).await;

        let graceful_deadline = Instant::now() + GRACEFUL_STOP_TIMEOUT;
        let mut exited_cleanly = false;
        while Instant::now() < graceful_deadline {
            if let Some(ref mut h) = handle_opt {
                if let Some(ref mut child) = h.child {
                    if matches!(child.try_wait(), Ok(Some(_)))
                        && !has_live_owner(&binary_path, debug_port, &user_data_dir)
                    {
                        exited_cleanly = true;
                        break;
                    }
                }
            }

            match fetch_cdp_version(debug_port, Duration::from_millis(400)).await {
                Ok(_) | Err(CdpError::Timeout(_)) => {}
                Err(_) => {
                    if !has_live_owner(&binary_path, debug_port, &user_data_dir) {
                        exited_cleanly = true;
                        break;
                    }
                }
            }

            tokio::time::sleep(Duration::from_millis(150)).await;
        }

        if !exited_cleanly {
            if let Ok(Some(owner)) = verify_launch_owner(&binary_path, debug_port, &user_data_dir) {
                let _ = send_sigkill(owner.pid);
            }
            if let Ok(holders) = find_profile_dir_holders(&user_data_dir) {
                for proc_info in holders {
                    let _ = send_sigkill(proc_info.pid);
                }
            }

            let kill_deadline = Instant::now() + TEARDOWN_KILL_TIMEOUT;
            while Instant::now() < kill_deadline {
                if let Some(ref mut h) = handle_opt {
                    if let Some(ref mut child) = h.child {
                        let _ = child.try_wait();
                    }
                }
                if !has_live_owner(&binary_path, debug_port, &user_data_dir) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }

        let final_check = if exited_cleanly {
            OwnerCheck::Dead
        } else {
            check_live_owner(&binary_path, debug_port, &user_data_dir)
        };
        if final_check != OwnerCheck::Dead {
            let msg = format!("browser for profile '{profile_id}' failed to exit cleanly");
            if let Some(handle) = handle_opt.take() {
                self.running
                    .write()
                    .await
                    .insert(profile_id.to_owned(), handle);
            }
            return Err(LauncherError::StopFailed(msg));
        }

        if let Some(ref mut h) = handle_opt {
            if let Some(ref mut child) = h.child {
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            }
            h.shutdown_aux_tasks(true);
        }

        if !exited_cleanly {
            let dir_for_locks = user_data_dir.clone();
            let _ = tokio::task::spawn_blocking(move || clear_stale_profile_state(&dir_for_locks))
                .await;
        }

        let _ = self.store.delete_launch(profile_id);
        self.release_debug_port(debug_port);
        self.spawn_post_stop_cache_clear(profile_id.to_owned(), user_data_dir);

        self.broadcast_status(ProfileRuntimeView {
            profile_id: profile_id.to_owned(),
            state: ProfileLifecycleState::Stopped,
            pid: None,
            debug_port: None,
            relay_port: None,
            needs_restart: false,
            keep_open,
            started_at: None,
            error: None,
        });

        Ok(CloseOutcome {
            closed: true,
            kept_open: false,
            keep_open,
        })
    }

    /// Captures a live 23-field fingerprint inside an isolated Secure Context background tab.
    pub async fn capture_and_attest_fingerprint(
        &self,
        profile_id: &str,
    ) -> Result<(ObservedFingerprint, FingerprintVerdict), LauncherError> {
        let debug_port = self
            .resolve_running_debug_port(profile_id)
            .await
            .ok_or_else(|| LauncherError::NotRunning(profile_id.to_owned()))?;

        let observed = capture_fingerprint_via_cdp(debug_port, Duration::from_secs(20)).await?;
        let profile = self
            .store
            .get_profile(profile_id)?
            .ok_or_else(|| LauncherError::ProfileNotFound(profile_id.to_owned()))?;

        let expected = profile.fp_expected.clone().unwrap_or_else(|| observed.clone());
        let verdict = evaluate_attestation(&expected, &observed);

        self.store.save_fingerprint_attestation(
            profile_id,
            Some(&expected),
            Some(&observed),
            Some(&verdict),
        )?;

        Ok((observed, verdict))
    }

    pub async fn reconcile_survivors(&self) -> Result<Vec<ProfileRuntimeView>, LauncherError> {
        let launches = self.store.list_launches()?;
        let mut recovered = Vec::new();

        for listed in launches {
            let lock = self.get_profile_lock(&listed.profile_id);
            let _guard = lock.lock().await;

            if self.running.read().await.contains_key(&listed.profile_id) {
                continue;
            }
            let Some(launch) = self.store.get_launch(&listed.profile_id)? else {
                continue;
            };

            match verify_launch_owner_blocking(&launch).await {
                Ok(Some(proc_info)) => {
                    let profile_opt = self.store.get_profile(&launch.profile_id)?;
                    let view = self.adopt_survivor(launch, proc_info, profile_opt).await;
                    recovered.push(view);
                }
                Ok(None) => {
                    let _ = self.store.delete_launch(&launch.profile_id);
                    self.release_debug_port(launch.debug_port);
                }
                Err(err) => {
                    tracing::warn!(
                        profile_id = %launch.profile_id,
                        debug_port = launch.debug_port,
                        error = %err,
                        "OS process scan failed during survivor reconciliation; quarantining port"
                    );
                    self.reserve_explicit_port(launch.debug_port);
                }
            }
        }

        Ok(recovered)
    }

    pub async fn stop_all_graceful(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);

        let starting: Vec<String> = self
            .starting_profiles
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        for id in starting {
            let lock = self.get_profile_lock(&id);
            let _wait = lock.lock().await;
        }

        let mut ids: HashSet<String> = {
            let map = self.running.read().await;
            map.keys().cloned().collect()
        };
        if let Ok(launches) = self.store.list_launches() {
            for l in launches {
                ids.insert(l.profile_id);
            }
        }

        let stops = ids.iter().map(|id| async move {
            if let Err(err) = self.stop_profile(id, false).await {
                tracing::warn!(profile_id = %id, error = %err, "error stopping profile during shutdown");
            }
        });
        futures_util::future::join_all(stops).await;
    }

    pub async fn runtime_views(&self) -> Vec<ProfileRuntimeView> {
        let map = self.running.read().await;
        map.iter()
            .map(|(id, handle)| self.view_with_current_profile(id, handle))
            .collect()
    }

    pub async fn runtime_view(&self, profile_id: &str) -> Option<ProfileRuntimeView> {
        let map = self.running.read().await;
        let handle = map.get(profile_id)?;
        Some(self.view_with_current_profile(profile_id, handle))
    }

    pub async fn is_profile_busy(&self, profile_id: &str) -> bool {
        if self
            .starting_profiles
            .lock()
            .is_ok_and(|map| map.contains_key(profile_id))
        {
            return true;
        }
        if self.running.read().await.contains_key(profile_id) {
            return true;
        }
        if self.store.get_launch(profile_id).ok().flatten().is_some() {
            return true;
        }
        if let Ok(clears) = self.cache_clears.lock() {
            if let Some(barrier) = clears.get(profile_id) {
                if !*barrier.done.borrow() {
                    return true;
                }
            }
        }
        false
    }

    pub async fn wait_for_cache_clear(&self, profile_id: &str) {
        let rx_opt = self
            .cache_clears
            .lock()
            .ok()
            .and_then(|map| map.get(profile_id).map(|barrier| barrier.done.clone()));
        if let Some(mut rx) = rx_opt {
            while !*rx.borrow() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }

    pub async fn ws_url(&self, profile_id: &str) -> Option<String> {
        let map = self.running.read().await;
        map.get(profile_id).map(|h| h.ws_url.clone())
    }

    pub async fn debug_port(&self, profile_id: &str) -> Option<u16> {
        self.resolve_running_debug_port(profile_id).await
    }

    pub fn get_profile_lock(&self, profile_id: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self.profile_locks.lock().expect("profile_locks mutex");
        locks
            .entry(profile_id.to_owned())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// Removes the per-profile lock entry when a profile is permanently purged.
    pub fn remove_profile_lock(&self, profile_id: &str) {
        if let Ok(mut locks) = self.profile_locks.lock() {
            locks.remove(profile_id);
        }
    }

    /// Checks whether a tracked profile's main browser process has already exited (e.g. `SIGKILL`
    /// or crash) and immediately triggers full teardown (zombie reap, orphan kill, relay shutdown,
    /// `Singleton*` cleanup, SQLite `launches` removal) so callers do not wait for the next watcher tick.
    /// Returns `true` if a dead instance was cleaned up.
    pub async fn reconcile_if_dead(&self, profile_id: &str) -> bool {
        let meta = {
            let mut map = self.running.write().await;
            let Some(handle) = map.get_mut(profile_id) else {
                return false;
            };
            let child_exited = handle
                .child
                .as_mut()
                .and_then(|c| c.try_wait().ok().map(|status| status.is_some()));
            (
                handle.started_at,
                handle.debug_port,
                handle.binary_path.clone(),
                handle.user_data_dir.clone(),
                child_exited,
            )
        };
        let (started_at, debug_port, bin, dir, child_exited) = meta;

        let is_dead = match child_exited {
            Some(true) => true,
            Some(false) => false,
            None => {
                if fetch_cdp_version(debug_port, EXISTING_CDP_PROBE_TIMEOUT)
                    .await
                    .is_ok()
                {
                    false
                } else {
                    tokio::task::spawn_blocking(move || verify_launch_owner(&bin, debug_port, &dir))
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .is_none()
                }
            }
        };

        if is_dead {
            return self
                .handle_external_exit(profile_id, started_at, debug_port)
                .await;
        }
        false
    }

    // ========================================================================
    // Internal Helpers
    // ========================================================================

    async fn resolve_running_debug_port(&self, profile_id: &str) -> Option<u16> {
        if let Some(port) = self.running.read().await.get(profile_id).map(|h| h.debug_port) {
            return Some(port);
        }
        self.store
            .get_launch(profile_id)
            .ok()
            .flatten()
            .map(|l| l.debug_port)
    }

    async fn check_existing_running(
        &self,
        profile: &Profile,
        options: LaunchOptions,
    ) -> Result<Option<LaunchOutcome>, LauncherError> {
        let (started_at, debug_port, binary_path, user_data_dir, child_state) = {
            let mut map = self.running.write().await;
            let Some(handle) = map.get_mut(&profile.id) else {
                return Ok(None);
            };
            let child_state = handle
                .child
                .as_mut()
                .and_then(|c| c.try_wait().ok().map(|status| status.is_some()));
            (
                handle.started_at,
                handle.debug_port,
                handle.binary_path.clone(),
                handle.user_data_dir.clone(),
                child_state,
            )
        };

        let liveness = match child_state {
            Some(true) => OwnerCheck::Dead,
            Some(false) => OwnerCheck::Alive,
            None => {
                if fetch_cdp_version(debug_port, EXISTING_CDP_PROBE_TIMEOUT)
                    .await
                    .is_ok()
                {
                    OwnerCheck::Alive
                } else {
                    tokio::task::spawn_blocking(move || {
                        check_live_owner(&binary_path, debug_port, &user_data_dir)
                    })
                    .await
                    .unwrap_or(OwnerCheck::Unknown)
                }
            }
        };

        let mut map = self.running.write().await;
        let Some(handle) = map
            .get_mut(&profile.id)
            .filter(|h| h.started_at == started_at && h.debug_port == debug_port)
        else {
            return Ok(None);
        };

        match liveness {
            OwnerCheck::Alive => {
                handle.keep_open = profile.keep_open;
                let current_digest = current_persona_digest(profile);
                let view = handle.to_view(Some(&current_digest));

                if profile.keep_open {
                    return Ok(Some(LaunchOutcome {
                        runtime: view,
                        already_open: true,
                        owned_by_connection: false,
                        keep_open: true,
                        warning: None,
                    }));
                }

                if handle.headless != options.headless {
                    return Err(LauncherError::ModeConflict {
                        profile_id: profile.id.clone(),
                        running_headless: handle.headless,
                        requested_headless: options.headless,
                    });
                }

                Ok(Some(LaunchOutcome {
                    runtime: view,
                    already_open: true,
                    owned_by_connection: false,
                    keep_open: false,
                    warning: None,
                }))
            }
            OwnerCheck::Unknown => Err(LauncherError::LaunchFailed(
                OWNER_STATE_UNKNOWN_MESSAGE.to_owned(),
            )),
            OwnerCheck::Dead => {
                let Some(mut dead) = map.remove(&profile.id) else {
                    return Ok(None);
                };
                drop(map);
                if let Some(ref mut child) = dead.child {
                    let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                }
                dead.shutdown_aux_tasks(true);
                reap_orphan_holders(&dead.user_data_dir).await;
                let dir_for_locks = dead.user_data_dir.clone();
                let _ =
                    tokio::task::spawn_blocking(move || clear_stale_profile_state(&dir_for_locks))
                        .await;
                let _ = self.store.delete_launch(&profile.id);
                self.release_debug_port(dead.debug_port);
                Ok(None)
            }
        }
    }

    async fn adopt_recorded_survivor(
        &self,
        profile: &Profile,
        options: LaunchOptions,
    ) -> Result<Option<LaunchOutcome>, LauncherError> {
        let Some(launch) = self.store.get_launch(&profile.id)? else {
            return Ok(None);
        };

        match verify_launch_owner_blocking(&launch).await {
            Ok(Some(proc_info)) => {
                let launch_headless = launch.headless;
                let view = self
                    .adopt_survivor(launch, proc_info, Some(profile.clone()))
                    .await;
                if !profile.keep_open && launch_headless != options.headless {
                    return Err(LauncherError::ModeConflict {
                        profile_id: profile.id.clone(),
                        running_headless: launch_headless,
                        requested_headless: options.headless,
                    });
                }
                Ok(Some(LaunchOutcome {
                    runtime: view,
                    already_open: true,
                    owned_by_connection: false,
                    keep_open: profile.keep_open,
                    warning: None,
                }))
            }
            Ok(None) => {
                let _ = self.store.delete_launch(&profile.id);
                self.release_debug_port(launch.debug_port);
                Ok(None)
            }
            Err(_) => Err(LauncherError::LaunchFailed(
                OWNER_STATE_UNKNOWN_MESSAGE.to_owned(),
            )),
        }
    }

    async fn adopt_survivor(
        &self,
        launch: LaunchRecord,
        proc_info: ProcessInfo,
        profile_opt: Option<Profile>,
    ) -> ProfileRuntimeView {
        let bin_path = PathBuf::from(&launch.binary_path);
        let data_dir = PathBuf::from(&launch.user_data_dir);
        let keep_open = profile_opt.as_ref().is_some_and(|p| p.keep_open);

        let active_proxy = launch_active_proxy(&launch.persona_json)
            .unwrap_or_else(|| profile_opt.as_ref().and_then(|p| p.proxy.clone()));

        let mut relay_restore_failed = false;
        let relay = match (launch.relay_port, active_proxy) {
            (None, _) => None,
            (Some(rp), Some(proxy_spec)) => match ProxyRelayHandle::start(proxy_spec, rp).await {
                Ok(r) => Some(r),
                Err(_) => {
                    relay_restore_failed = true;
                    None
                }
            },
            (Some(_), None) => {
                relay_restore_failed = true;
                None
            }
        };

        let ws_url = fetch_cdp_version(launch.debug_port, Duration::from_secs(2))
            .await
            .map(|v| v.web_socket_debugger_url)
            .unwrap_or_else(|_| launch.ws_url.clone());

        let updated_launch = LaunchRecord {
            pid: proc_info.pid,
            ws_url: ws_url.clone(),
            ..launch.clone()
        };
        let _ = self.store.upsert_launch(&updated_launch);

        let cancel_token = CancellationToken::new();
        let window_fit_task = if !launch.headless {
            profile_opt.as_ref().map(|prof| {
                spawn_window_fit_watcher(
                    launch.debug_port,
                    prof.fingerprint.screen_width,
                    prof.fingerprint.screen_height,
                    cancel_token.clone(),
                )
            })
        } else {
            None
        };
        let geo_watcher_task = profile_opt
            .as_ref()
            .and_then(|prof| prof.fingerprint.geolocation.as_ref())
            .map(|geo| {
                spawn_geolocation_watcher(
                    launch.debug_port,
                    geo.latitude,
                    geo.longitude,
                    geo.accuracy,
                    cancel_token.clone(),
                )
            });

        self.reserve_explicit_port(launch.debug_port);

        let current_digest = profile_opt.as_ref().map(current_persona_digest);
        let exit_watcher_task = Some(self.spawn_external_exit_watcher(
            launch.profile_id.clone(),
            launch.started_at,
            launch.debug_port,
            bin_path.clone(),
            data_dir.clone(),
            cancel_token.clone(),
        ));

        let handle = RunningProfileHandle {
            profile_id: launch.profile_id.clone(),
            pid: proc_info.pid,
            debug_port: launch.debug_port,
            relay_port: launch.relay_port,
            ws_url,
            started_at: launch.started_at,
            binary_path: bin_path,
            user_data_dir: data_dir,
            persona_digest: launch.persona_digest.clone(),
            headless: launch.headless,
            keep_open,
            relay_restore_failed,
            child: None,
            relay,
            cancel_token,
            window_fit_task,
            geo_watcher_task,
            exit_watcher_task,
        };

        let view = handle.to_view(current_digest.as_deref());
        {
            let mut map = self.running.write().await;
            map.insert(launch.profile_id.clone(), handle);
        }
        self.broadcast_status(view.clone());
        view
    }

    async fn start_relay_and_sync_geoip(
        &self,
        profile_id: &str,
        profile: &mut Profile,
        options: &LaunchOptions,
    ) -> Result<(Option<ProxyRelayHandle>, Option<ProxySpec>, Option<String>, Option<String>), LauncherError>
    {
        for attempt in 0..2 {
            // Always refresh latest profile before binding relay.
            let latest = self
                .store
                .get_profile(profile_id)?
                .ok_or_else(|| LauncherError::ProfileNotFound(profile_id.to_owned()))?;
            if latest.trashed_at > 0 {
                return Err(LauncherError::ProfileTrashed(profile_id.to_owned()));
            }
            if let Some(ref reason) = latest.proxy_error {
                return Err(LauncherError::ProxyQuarantined {
                    profile_id: profile_id.to_owned(),
                    reason: reason.clone(),
                });
            }
            *profile = latest;

            let initial_proxy = profile.proxy.clone();
            let initial_proxy_key = initial_proxy.as_ref().map(proxy_identity_key);
            let relay = match initial_proxy {
                Some(ref proxy_spec) => Some(ProxyRelayHandle::start(proxy_spec.clone(), 0).await?),
                None => None,
            };

            let saved_exit_ip: Option<String> = profile
                .last_proxy_check
                .as_ref()
                .and_then(|c| c.exit_ip.clone())
                .filter(|ip| !ip.trim().is_empty());

            if !should_auto_sync_geoip(profile, options) {
                let fresh = match self.store.get_profile(profile_id) {
                    Ok(Some(p)) => p,
                    Ok(None) => {
                        if let Some(r) = relay {
                            r.close();
                        }
                        return Err(LauncherError::ProfileNotFound(profile_id.to_owned()));
                    }
                    Err(err) => {
                        if let Some(r) = relay {
                            r.close();
                        }
                        return Err(LauncherError::Store(err));
                    }
                };
                if fresh.proxy.as_ref().map(proxy_identity_key) != initial_proxy_key {
                    if let Some(r) = relay {
                        r.close();
                    }
                    if attempt > 0 {
                        return Err(LauncherError::LaunchFailed(
                            PROXY_CHANGED_DURING_LAUNCH_MESSAGE.to_owned(),
                        ));
                    }
                    *profile = fresh;
                    continue;
                }
                *profile = fresh;
                return Ok((relay, initial_proxy, saved_exit_ip, None));
            }
            let (Some(launch_proxy), Some(relay_handle)) = (initial_proxy, relay.as_ref()) else {
                return Ok((relay, None, saved_exit_ip, None));
            };

            let base_key = proxy_identity_key(&launch_proxy);
            let is_rotating = profile.last_proxy_check.as_ref().is_some_and(|c| c.rotating);
            let cache_key = geoip_cache_key(&base_key, saved_exit_ip.as_deref());
            let geo_cache_opt: Option<&GeoIpCache> = if is_rotating {
                None
            } else {
                Some(&self.geo_cache)
            };
            let local_url = relay_handle.local_proxy_url();
            let geo_opt = tokio::time::timeout(
                GEOIP_LAUNCH_TIMEOUT,
                lookup_exit_geoip(
                    Some(&local_url),
                    Some(&cache_key),
                    geo_cache_opt,
                    &GeoIpEndpoints::default(),
                ),
            )
            .await
            .ok()
            .flatten();

            let fresh = match self.store.get_profile(profile_id) {
                Ok(Some(p)) => p,
                Ok(None) => {
                    if let Some(r) = relay {
                        r.close();
                    }
                    return Err(LauncherError::ProfileNotFound(profile_id.to_owned()));
                }
                Err(err) => {
                    if let Some(r) = relay {
                        r.close();
                    }
                    return Err(LauncherError::Store(err));
                }
            };

            if fresh.proxy.as_ref().map(proxy_identity_key).as_deref() != Some(base_key.as_str()) {
                if let Some(r) = relay {
                    r.close();
                }
                if attempt > 0 {
                    return Err(LauncherError::LaunchFailed(
                        PROXY_CHANGED_DURING_LAUNCH_MESSAGE.to_owned(),
                    ));
                }
                *profile = fresh;
                continue;
            }
            *profile = fresh;

            let Some(geo) = geo_opt else {
                tracing::warn!(
                    profile_id,
                    "Auto-GeoIP lookup failed or timed out during launch; continuing with existing timezone"
                );
                return Ok((
                    relay,
                    Some(launch_proxy),
                    saved_exit_ip,
                    geoip_fallback_warning(true, false),
                ));
            };

            let exit_ip = geo.ip.clone();
            self.apply_launch_geoip(profile_id, profile, &launch_proxy, geo, options.sync_geoip);
            return Ok((
                relay,
                Some(launch_proxy),
                Some(exit_ip),
                geoip_fallback_warning(true, true),
            ));
        }

        Err(LauncherError::LaunchFailed(
            PROXY_CHANGED_DURING_LAUNCH_MESSAGE.to_owned(),
        ))
    }

    fn sync_profile_fingerprint_from_geo(
        &self,
        profile_id: &str,
        profile: &mut Profile,
        geo: &GeoIpInfo,
    ) {
        let mut updated_fp = profile.fingerprint.clone();
        let mut changed = false;

        if !updated_fp.timezone_manual {
            let Some(tz) = geo
                .timezone
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return;
            };
            let new_locale =
                locale::locale_for_country_or_tz(geo.country_code.as_deref(), Some(tz));
            let new_languages = locale::languages_for_locale(&new_locale);
            if updated_fp.timezone != tz
                || updated_fp.locale != new_locale
                || updated_fp.languages != new_languages
            {
                updated_fp.timezone = tz.to_owned();
                updated_fp.locale = new_locale;
                updated_fp.languages = new_languages;
                changed = true;
            }

            let geo_is_manual = updated_fp.geolocation.as_ref().is_some_and(|g| g.manual);
            if !geo_is_manual {
                if let Some((latitude, longitude)) = geo
                    .latitude
                    .zip(geo.longitude)
                    .or_else(|| locale::approx_coordinates_for_timezone(tz))
                {
                    let next_geo = Some(GeolocationConfig {
                        latitude,
                        longitude,
                        accuracy: 100.0,
                        manual: false,
                    });
                    if updated_fp.geolocation != next_geo {
                        updated_fp.geolocation = next_geo;
                        changed = true;
                    }
                }
            }
        } else if !updated_fp.geolocation.as_ref().is_some_and(|g| g.manual) {
            // Manual timezone: NEVER pull proxy country coordinates; keep auto-geolocation
            // aligned with the manually selected timezone.
            if let Some(next_geo) =
                geolocation_for_timezone(updated_fp.seed, &updated_fp.timezone)
            {
                let next_geo = Some(next_geo);
                if updated_fp.geolocation != next_geo {
                    updated_fp.geolocation = next_geo;
                    changed = true;
                }
            }
        }

        if changed {
            if let Ok(updated) = self.store.update_profile(
                profile_id,
                ProfileUpdateInput {
                    fingerprint: Some(updated_fp),
                    ..ProfileUpdateInput::default()
                },
            ) {
                *profile = updated;
            }
        }
    }

    fn apply_launch_geoip(
        &self,
        profile_id: &str,
        profile: &mut Profile,
        launch_proxy: &ProxySpec,
        mut geo: GeoIpInfo,
        explicit_sync: bool,
    ) {
        let locale_missing = geo
            .locale
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty();
        if locale_missing {
            geo.locale = Some(locale::locale_for_country_or_tz(
                geo.country_code.as_deref(),
                geo.timezone.as_deref(),
            ));
        }

        self.sync_profile_fingerprint_from_geo(profile_id, profile, &geo);

        let previous = profile.last_proxy_check.as_ref();
        let rotating = previous.is_some_and(|c| c.rotating);
        let incomplete = match previous {
            None => true,
            Some(existing) => {
                let has_ip = existing
                    .exit_ip
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
                let has_tz = existing
                    .geo
                    .as_ref()
                    .and_then(|g| g.timezone.as_deref())
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty());
                !has_ip || !has_tz
            }
        };
        let stale = is_geoip_check_stale(previous, Utc::now().timestamp_millis());
        if !(explicit_sync || rotating || incomplete || stale) {
            return;
        }

        let check = ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message: "Resolved automatically on launch".to_owned(),
            exit_ip: Some(geo.ip.clone()),
            direct_ip: None,
            rotating,
            latency_ms: previous.and_then(|c| c.latency_ms),
            geo: Some(geo),
            attempts: Vec::new(),
            checked_at: Utc::now().timestamp_millis(),
            udp_supported: previous.and_then(|c| c.udp_supported),
        };
        if let Ok(true) =
            self.store
                .save_proxy_check_if_matching(profile_id, launch_proxy, &check)
        {
            if let Ok(Some(updated)) = self.store.get_profile(profile_id) {
                *profile = updated;
            }
        }
    }

    fn view_with_current_profile(
        &self,
        profile_id: &str,
        handle: &RunningProfileHandle,
    ) -> ProfileRuntimeView {
        let profile = self.store.get_profile(profile_id).ok().flatten();
        let current_digest = profile.as_ref().map(current_persona_digest);
        let mut view = handle.to_view(current_digest.as_deref());
        if let Some(p) = profile {
            view.keep_open = p.keep_open;
        }
        view
    }

    fn allocate_debug_port(&self) -> Result<u16, LauncherError> {
        let mut reserved = self.reserved_ports.lock().expect("reserved_ports mutex");
        if let Ok(launches) = self.store.list_launches() {
            for l in launches {
                reserved.insert(l.debug_port);
            }
        }

        let span = (DEBUG_PORT_MAX - DEBUG_PORT_MIN + 1) as usize;
        let start_offset = rand::thread_rng().gen_range(0..span);

        for i in 0..span {
            let port = DEBUG_PORT_MIN + ((start_offset + i) % span) as u16;
            if reserved.contains(&port) {
                continue;
            }
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
                drop(listener);
                reserved.insert(port);
                return Ok(port);
            }
        }

        Err(LauncherError::NoFreeDebugPort)
    }

    fn reserve_explicit_port(&self, port: u16) {
        if let Ok(mut reserved) = self.reserved_ports.lock() {
            reserved.insert(port);
        }
    }

    fn release_debug_port(&self, port: u16) {
        if let Ok(mut reserved) = self.reserved_ports.lock() {
            reserved.remove(&port);
        }
    }

    fn spawn_post_stop_cache_clear(&self, profile_id: String, user_data_dir: PathBuf) {
        let generation = self.cache_clear_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = watch::channel(false);
        let previous = self.cache_clears.lock().ok().and_then(|mut map| {
            map.insert(
                profile_id.clone(),
                CacheClearBarrier {
                    generation,
                    done: rx,
                },
            )
            .map(|barrier| barrier.done)
        });
        let clears_ref = self.cache_clears.clone();
        tokio::spawn(async move {
            if let Some(mut prev) = previous {
                while !*prev.borrow() {
                    if prev.changed().await.is_err() {
                        break;
                    }
                }
            }
            let _ =
                tokio::task::spawn_blocking(move || clean_post_stop_caches(&user_data_dir)).await;
            let _ = tx.send(true);
            finish_cache_clear(&clears_ref, &profile_id, generation);
        });
    }

    fn clone_internal(&self) -> Self {
        Self {
            store: self.store.clone(),
            data_dir: self.data_dir.clone(),
            geo_cache: self.geo_cache.clone(),
            running: self.running.clone(),
            reserved_ports: self.reserved_ports.clone(),
            profile_locks: self.profile_locks.clone(),
            cache_clears: self.cache_clears.clone(),
            cache_clear_generation: self.cache_clear_generation.clone(),
            starting_profiles: self.starting_profiles.clone(),
            shutting_down: self.shutting_down.clone(),
            status_tx: self.status_tx.clone(),
        }
    }

    fn spawn_external_exit_watcher(
        &self,
        profile_id: String,
        started_at: i64,
        debug_port: u16,
        binary_path: PathBuf,
        user_data_dir: PathBuf,
        cancel: CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        const POLL_INTERVAL: Duration = Duration::from_secs(2);
        let launcher = self.clone_internal();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(POLL_INTERVAL) => {}
                }
                if cancel.is_cancelled() {
                    break;
                }

                // 1. Direct child check via `try_wait()`: immediately detects crash / `SIGKILL`
                //    AND reaps the main browser process so it never lingers as `<defunct>` zombie,
                //    even if orphaned renderer/GPU subprocesses are still alive.
                let child_exited = {
                    let mut map = launcher.running.write().await;
                    match map.get_mut(&profile_id) {
                        Some(h) if h.started_at == started_at && h.debug_port == debug_port => h
                            .child
                            .as_mut()
                            .and_then(|c| c.try_wait().ok().map(|status| status.is_some())),
                        _ => break,
                    }
                };

                let is_dead = if child_exited == Some(true) {
                    true
                } else if child_exited == Some(false) {
                    false
                } else {
                    // Adopted survivor (no Child handle): verify main browser owner directly.
                    let bin = binary_path.clone();
                    let dir = user_data_dir.clone();
                    let owner_alive = tokio::task::spawn_blocking(move || {
                        verify_launch_owner(&bin, debug_port, &dir)
                    })
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .is_some();
                    if owner_alive {
                        false
                    } else {
                        fetch_cdp_version(debug_port, Duration::from_millis(500))
                            .await
                            .is_err()
                    }
                };

                if is_dead {
                    if !cancel.is_cancelled() {
                        launcher
                            .handle_external_exit(&profile_id, started_at, debug_port)
                            .await;
                    }
                    break;
                }
            }
        })
    }

    async fn handle_external_exit(
        &self,
        profile_id: &str,
        expected_started_at: i64,
        expected_debug_port: u16,
    ) -> bool {
        let lock = self.get_profile_lock(profile_id);
        let _guard = lock.lock().await;

        let mut handle = {
            let mut map = self.running.write().await;
            let matches_launch = map.get(profile_id).is_some_and(|h| {
                h.started_at == expected_started_at && h.debug_port == expected_debug_port
            });
            if !matches_launch {
                return false;
            }
            match map.remove(profile_id) {
                Some(h) => h,
                None => return false,
            }
        };

        if let Some(ref mut child) = handle.child {
            match child.try_wait() {
                Ok(Some(_)) => {}
                _ => {
                    let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                }
            }
        }
        handle.shutdown_aux_tasks(false);

        // Kill any surviving renderer/GPU/utility orphan subprocesses holding this profile dir
        // and remove dangling `SingletonLock` / `SingletonSocket` / `SingletonCookie` artifacts.
        reap_orphan_holders(&handle.user_data_dir).await;
        let dir_for_locks = handle.user_data_dir.clone();
        let _ =
            tokio::task::spawn_blocking(move || clear_stale_profile_state(&dir_for_locks)).await;

        let _ = self.store.delete_launch(profile_id);
        self.release_debug_port(handle.debug_port);
        self.spawn_post_stop_cache_clear(profile_id.to_owned(), handle.user_data_dir);

        let keep_open = self
            .store
            .get_profile(profile_id)
            .ok()
            .flatten()
            .map(|p| p.keep_open)
            .unwrap_or(handle.keep_open);

        self.broadcast_status(ProfileRuntimeView {
            profile_id: profile_id.to_owned(),
            state: ProfileLifecycleState::Stopped,
            pid: None,
            debug_port: None,
            relay_port: None,
            needs_restart: false,
            keep_open,
            started_at: None,
            error: None,
        });

        true
    }

    fn broadcast_status(&self, view: ProfileRuntimeView) {
        let _ = self.status_tx.send(view);
    }

    fn broadcast_error(&self, profile_id: &str, keep_open: bool, error: String) {
        self.broadcast_status(ProfileRuntimeView {
            profile_id: profile_id.to_owned(),
            state: ProfileLifecycleState::Error,
            pid: None,
            debug_port: None,
            relay_port: None,
            needs_restart: false,
            keep_open,
            started_at: None,
            error: Some(error),
        });
    }
}

fn resolve_extension_dirs(
    store: &Store,
    profile_ext_ids: &[String],
    builtin_ext_dir: &Path,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if builtin_ext_dir.join("manifest.json").is_file() {
        dirs.push(canonicalize_or_abs(builtin_ext_dir));
    }
    if !profile_ext_ids.is_empty() {
        if let Ok(all_exts) = store.list_extensions() {
            for id in profile_ext_ids {
                if let Some(ext) = all_exts.iter().find(|e| e.id == *id) {
                    let p = PathBuf::from(&ext.load_dir);
                    if p.join("manifest.json").is_file() {
                        dirs.push(canonicalize_or_abs(&p));
                    }
                }
            }
        }
    }
    dirs
}

fn effective_webrtc_policy(profile: &Profile) -> WebRtcPolicy {
    if profile.proxy.is_some() {
        WebRtcPolicy::DisableNonProxiedUdp
    } else {
        profile.webrtc_policy
    }
}

fn locale_to_utf8_env(locale_tag: &str) -> String {
    let trimmed = locale_tag.trim();
    if trimmed.is_empty() {
        return "en_US.UTF-8".to_owned();
    }
    if trimmed.contains(".UTF-8") || trimmed.contains(".utf8") {
        return trimmed.replace('-', "_");
    }
    let normalized = trimmed.replace('-', "_");
    if normalized.contains('_') {
        format!("{normalized}.UTF-8")
    } else {
        let full = locale::locale_for_country(&normalized.to_uppercase()).unwrap_or("en-US");
        format!("{}.UTF-8", full.replace('-', "_"))
    }
}

pub fn host_logical_cores() -> u32 {
    std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(8)
}

fn current_persona_digest(profile: &Profile) -> String {
    compute_persona_digest(
        &profile.fingerprint,
        profile.proxy.as_ref(),
        profile.webrtc_policy,
        &profile.extensions,
    )
}

fn launch_persona_json(fingerprint: &impl Serialize, active_proxy: Option<&ProxySpec>) -> String {
    let mut value = serde_json::to_value(fingerprint)
        .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()));
    if let serde_json::Value::Object(ref mut map) = value {
        map.insert(
            LAUNCH_ACTIVE_PROXY_KEY.to_owned(),
            serde_json::to_value(active_proxy).unwrap_or(serde_json::Value::Null),
        );
    }
    value.to_string()
}

fn launch_active_proxy(persona_json: &str) -> Option<Option<ProxySpec>> {
    let value: serde_json::Value = serde_json::from_str(persona_json).ok()?;
    let raw = value.as_object()?.get(LAUNCH_ACTIVE_PROXY_KEY)?;
    serde_json::from_value(raw.clone()).ok()
}

fn finish_cache_clear(
    clears: &StdMutex<HashMap<String, CacheClearBarrier>>,
    profile_id: &str,
    generation: u64,
) {
    if let Ok(mut map) = clears.lock() {
        if map
            .get(profile_id)
            .is_some_and(|barrier| barrier.generation == generation)
        {
            map.remove(profile_id);
        }
    }
}

fn classify_owner_check(
    owner: io::Result<Option<ProcessInfo>>,
    holders: impl FnOnce() -> io::Result<Vec<ProcessInfo>>,
) -> OwnerCheck {
    if let Ok(Some(_)) = owner {
        return OwnerCheck::Alive;
    }
    match holders() {
        Ok(list) if !list.is_empty() => OwnerCheck::Alive,
        Ok(_) if owner.is_ok() => OwnerCheck::Dead,
        _ => OwnerCheck::Unknown,
    }
}

fn check_live_owner(binary_path: &Path, debug_port: u16, user_data_dir: &Path) -> OwnerCheck {
    classify_owner_check(
        verify_launch_owner(binary_path, debug_port, user_data_dir),
        || find_profile_dir_holders(user_data_dir),
    )
}

fn has_live_owner(binary_path: &Path, debug_port: u16, user_data_dir: &Path) -> bool {
    check_live_owner(binary_path, debug_port, user_data_dir) != OwnerCheck::Dead
}

async fn verify_launch_owner_blocking(launch: &LaunchRecord) -> io::Result<Option<ProcessInfo>> {
    let bin_path = PathBuf::from(&launch.binary_path);
    let data_dir = PathBuf::from(&launch.user_data_dir);
    let debug_port = launch.debug_port;
    let recorded_pid = (launch.pid > 0).then_some(launch.pid);
    tokio::task::spawn_blocking(move || {
        verify_launch_owner_preferring_pid(&bin_path, debug_port, &data_dir, recorded_pid)
    })
    .await
    .unwrap_or_else(|err| Err(io::Error::other(err.to_string())))
}

async fn reap_orphan_holders(user_data_dir: &Path) {
    let Ok(holders) = find_profile_dir_holders(user_data_dir) else {
        return;
    };
    if holders.is_empty() {
        return;
    }
    for proc_info in &holders {
        let _ = send_sigkill(proc_info.pid);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        match find_profile_dir_holders(user_data_dir) {
            Ok(remaining) if remaining.is_empty() => break,
            _ => tokio::time::sleep(Duration::from_millis(80)).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use crate::models::{
        PlatformOs, ProfileCreateInput, ProxyScheme, RedactedString, RuntimeCapabilities,
        RuntimeKind,
    };

    #[test]
    fn linux_xvfb_command_spec_enforces_stealth_and_google_session_invariants() {
        let store = Store::open_in_memory().unwrap();
        let profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_linux_bot_01".to_owned()),
                    name: "Linux Bot 01".to_owned(),
                    proxy: Some(ProxySpec {
                        scheme: ProxyScheme::Socks5,
                        host: "proxy.example.net".to_owned(),
                        port: 1080,
                        username: "secret_user".to_owned(),
                        password: RedactedString::new("super_secret_password_999"),
                    }),
                    platform_os: Some(PlatformOs::Linux),
                    webrtc_policy: Some(WebRtcPolicy::DefaultPublicInterfaceOnly),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();

        let patched_rt = RuntimeInfo {
            id: "opt-patched-chromium-159.0.8154.113".to_owned(),
            name: "AliasMode Chromium 159".to_owned(),
            version: "Chromium 159.0.8154.113".to_owned(),
            kind: RuntimeKind::PatchedChromium,
            executable_path: "/opt/antidebot/runtimes/patched-chromium-159.0.8154.113/chrome"
                .to_owned(),
            sha256: None,
            capabilities: RuntimeCapabilities {
                supports_load_extension: true,
                supports_native_fingerprint_flags: true,
                supports_native_webrtc_ip: true,
                supports_native_window_label: true,
                supports_keep_alive: true,
            },
            managed: true,
            installed: true,
        };

        let linux_target = OsLaunchTarget {
            is_linux: true,
            is_macos: false,
            display: Some(":99".to_owned()),
            allow_no_sandbox: false,
            spoof_webrtc_ip: false,
        };

        let spec = build_chromium_command_spec_for_os(
            &patched_rt,
            &profile,
            Path::new("/data/profiles/p_linux_bot_01"),
            9444,
            Some(RelayBrowserSpec {
                proxy_url: "socks5://127.0.0.1:43210",
                supports_udp: false,
            }),
            &[],
            false,
            false,
            Some("198.51.100.42"),
            8,
            &linux_target,
        );

        // Linux Xvfb + password store invariants
        assert!(spec.env_set.contains(&("DISPLAY".to_owned(), ":99".to_owned())));
        assert!(spec.env_set.contains(&("GOOGLE_API_KEY".to_owned(), "no".to_owned())));
        assert!(spec.env_remove.contains(&"GOOGLE_DEFAULT_CLIENT_ID".to_owned()));
        assert!(spec.env_remove.contains(&"GOOGLE_DEFAULT_CLIENT_SECRET".to_owned()));

        assert!(spec.args.contains(&"--password-store=basic".to_owned()));
        assert!(!spec.args.contains(&"--use-mock-keychain".to_owned()));
        assert!(!spec.args.contains(&"--headless=new".to_owned()));
        assert!(!spec.args.contains(&"--no-sandbox".to_owned()));
        assert!(!spec.args.contains(&"--enable-automation".to_owned()));
        assert!(!spec.args.contains(&"--disable-blink-features=AutomationControlled".to_owned()));

        // Linux Xvfb opens full-screen 1920x1080 without desktop 65% shrink
        assert!(spec.args.contains(&"--window-size=1920,1080".to_owned()));
        assert!(spec.args.contains(&"--window-position=0,0".to_owned()));
        assert!(spec.args.contains(&"--start-maximized".to_owned()));

        // Security, DNS/QUIC isolation & OAuth loopback preservation
        assert!(spec.args.contains(
            &"--disable-features=DeviceBoundSessions,EnableBoundSessionCredentials".to_owned()
        ));
        assert!(spec
            .args
            .contains(&"--force-webrtc-ip-handling-policy=disable_non_proxied_udp".to_owned()));
        assert!(spec
            .args
            .contains(&"--proxy-server=socks5://127.0.0.1:43210".to_owned()));
        assert!(spec
            .args
            .contains(&"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1".to_owned()));
        assert!(spec.args.contains(&"--disable-quic".to_owned()));
        // CRITICAL: must NOT force loopback through relay so OAuth MCP 127.0.0.1 callbacks work
        assert!(!spec
            .args
            .iter()
            .any(|a| a.starts_with("--proxy-bypass-list=")));

        // When SOCKS5 UDP is confirmed (supports_udp: true), --disable-quic must be omitted
        let spec_udp = build_chromium_command_spec_for_os(
            &patched_rt,
            &profile,
            Path::new("/data/profiles/p_linux_bot_01"),
            9444,
            Some(RelayBrowserSpec {
                proxy_url: "socks5://127.0.0.1:43210",
                supports_udp: true,
            }),
            &[],
            false,
            false,
            Some("198.51.100.42"),
            8,
            &linux_target,
        );
        assert!(spec_udp
            .args
            .contains(&"--proxy-server=socks5://127.0.0.1:43210".to_owned()));
        assert!(spec_udp
            .args
            .contains(&"--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1".to_owned()));
        assert!(!spec_udp.args.contains(&"--disable-quic".to_owned()));
        assert!(!effective_relay_supports_udp(true, None));
        let mut chk = ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message: "OK".to_owned(),
            exit_ip: Some("198.51.100.42".to_owned()),
            direct_ip: None,
            rotating: false,
            latency_ms: Some(50),
            geo: None,
            attempts: Vec::new(),
            checked_at: 1,
            udp_supported: Some(false),
        };
        assert!(!effective_relay_supports_udp(true, Some(&chk)));
        chk.udp_supported = Some(true);
        assert!(effective_relay_supports_udp(true, Some(&chk)));
        assert!(!effective_relay_supports_udp(false, Some(&chk)));

        // Patched Chromium C++ fingerprint flags: Linux persona uses schema v3 --apostate-profile
        // (omitting the 9-font allowlist cap) and never combines it with conflicting --fingerprint=SEED.
        let apostate_arg = spec
            .args
            .iter()
            .find(|a| a.starts_with("--apostate-profile="))
            .expect("Linux profile must pass --apostate-profile=<base64>");
        let encoded = apostate_arg.strip_prefix("--apostate-profile=").unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("--apostate-profile payload must be valid base64");
        let parsed: serde_json::Value =
            serde_json::from_slice(&decoded).expect("--apostate-profile must decode to valid JSON");
        assert!(parsed.get("fonts").is_none());
        assert_eq!(parsed["platform"]["name"], "Linux");
        assert_eq!(parsed["screen"]["width"], 1920);
        assert_eq!(parsed["screen"]["height"], 1080);
        assert_eq!(parsed["screen"]["avail_width"], 1920);
        assert_eq!(parsed["screen"]["avail_height"], 1080);
        assert_eq!(parsed["screen"]["avail_left"], 0);
        assert_eq!(parsed["screen"]["avail_top"], 0);
        assert!(!spec.args.iter().any(|a| a.starts_with("--fingerprint=")));
        assert!(!spec
            .args
            .iter()
            .any(|a| a.starts_with("--fingerprint-platform=")));
        // --fingerprint-webrtc-ip is OFF by default so CreepJS cannot reverse-lookup container IP
        assert!(!spec
            .args
            .iter()
            .any(|a| a.starts_with("--fingerprint-webrtc-ip=")));
        assert!(spec.args.contains(&"--fingerprint-noise".to_owned()));

        // Non-Linux personas (e.g. macOS host) keep standard --fingerprint=* composer flags
        let mac_profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_mac_bot_01".to_owned()),
                    name: "Mac Bot 01".to_owned(),
                    platform_os: Some(PlatformOs::MacOs),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();
        let mac_target = OsLaunchTarget {
            is_linux: false,
            is_macos: true,
            display: None,
            allow_no_sandbox: false,
            spoof_webrtc_ip: false,
        };
        let mac_spec = build_chromium_command_spec_for_os(
            &patched_rt,
            &mac_profile,
            Path::new("/data/profiles/p_mac_bot_01"),
            9445,
            None,
            &[],
            false,
            false,
            None,
            8,
            &mac_target,
        );
        assert!(mac_spec.args.contains(&"--fingerprint-platform=macos".to_owned()));
        assert!(!mac_spec.args.contains(&"--start-maximized".to_owned()));
        let (mac_w, mac_h) = compute_window_size(
            mac_profile.fingerprint.screen_width,
            mac_profile.fingerprint.screen_height,
        );
        assert!(mac_spec
            .args
            .contains(&format!("--window-size={mac_w},{mac_h}")));
        assert!(!mac_spec
            .args
            .iter()
            .any(|a| a.starts_with("--apostate-profile=")));

        // Opt-in ANTIDEBOT_WEBRTC_SPOOF_IP=1 passes --fingerprint-webrtc-ip
        let mut spoof_target = linux_target.clone();
        spoof_target.spoof_webrtc_ip = true;
        let spec_spoof = build_chromium_command_spec_for_os(
            &patched_rt,
            &profile,
            Path::new("/data/profiles/p_linux_bot_01"),
            9444,
            Some(RelayBrowserSpec {
                proxy_url: "socks5://127.0.0.1:43210",
                supports_udp: false,
            }),
            &[],
            false,
            false,
            Some("198.51.100.42"),
            8,
            &spoof_target,
        );
        assert!(spec_spoof
            .args
            .contains(&"--fingerprint-webrtc-ip=198.51.100.42".to_owned()));

        // Zero credential leakage
        for arg in &spec.args {
            assert!(!arg.contains("secret_user"));
            assert!(!arg.contains("super_secret_password_999"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reconcile_if_dead_reaps_sigkilled_child_clears_singleton_and_closes_relay() {
        use std::os::unix::fs::symlink;

        let base = std::env::temp_dir().join(format!(
            "antidebot-reap-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let user_data_dir = base.join("profiles").join("p_reap");
        std::fs::create_dir_all(&user_data_dir).unwrap();
        let lock_path = user_data_dir.join("SingletonLock");
        symlink("host-999999", &lock_path).unwrap();

        let store = Arc::new(Store::open_in_memory().unwrap());
        let profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_reap".to_owned()),
                    name: "Reap Test".to_owned(),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();
        let launcher = Launcher::new(Arc::clone(&store), base.clone());

        // Start a real loopback relay so we can verify its listener closes on external exit.
        let relay = ProxyRelayHandle::start(
            ProxySpec {
                scheme: ProxyScheme::Http,
                host: "127.0.0.1".to_owned(),
                port: 1,
                username: String::new(),
                password: RedactedString::new(""),
            },
            0,
        )
        .await
        .expect("start relay");
        let relay_port = relay.port();

        // Spawn a real subprocess and SIGKILL it to simulate an abrupt browser crash.
        let child = Command::new("/bin/sleep").arg("60").spawn().expect("spawn sleep");
        let pid = child.id().expect("sleep pid");
        let debug_port = launcher.allocate_debug_port().unwrap();
        let started_at = Utc::now().timestamp_millis();

        store
            .upsert_launch(&LaunchRecord {
                profile_id: profile.id.clone(),
                pid,
                debug_port,
                relay_port: Some(relay_port),
                ws_url: String::new(),
                started_at,
                binary_path: "/bin/sleep".to_owned(),
                binary_sha256: String::new(),
                user_data_dir: user_data_dir.to_string_lossy().into_owned(),
                persona_digest: "d".to_owned(),
                persona_json: "{}".to_owned(),
                headless: false,
            })
            .unwrap();

        let handle = RunningProfileHandle {
            profile_id: profile.id.clone(),
            pid,
            debug_port,
            relay_port: Some(relay_port),
            ws_url: String::new(),
            started_at,
            binary_path: PathBuf::from("/bin/sleep"),
            user_data_dir: user_data_dir.clone(),
            persona_digest: "d".to_owned(),
            headless: false,
            keep_open: false,
            relay_restore_failed: false,
            child: Some(child),
            relay: Some(relay),
            cancel_token: CancellationToken::new(),
            window_fit_task: None,
            geo_watcher_task: None,
            exit_watcher_task: None,
        };
        launcher.running.write().await.insert(profile.id.clone(), handle);

        // Alive before kill.
        assert!(!launcher.reconcile_if_dead(&profile.id).await);

        // Abrupt SIGKILL.
        let _ = send_sigkill(pid);
        let mut cleaned = false;
        for _ in 0..30 {
            if launcher.reconcile_if_dead(&profile.id).await {
                cleaned = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(cleaned, "reconcile_if_dead must detect SIGKILLed child and tear down");
        assert!(launcher.runtime_view(&profile.id).await.is_none());
        assert!(store.get_launch(&profile.id).unwrap().is_none());
        assert!(
            std::fs::symlink_metadata(&lock_path).is_err(),
            "stale SingletonLock must be removed on crash cleanup"
        );
        // Relay listener must be closed promptly so port can be re-bound or refuses connections.
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            tokio::net::TcpStream::connect(("127.0.0.1", relay_port))
                .await
                .is_err(),
            "relay port must no longer accept connections after external exit"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn geoip_freshness_ttl_triggers_resync_after_6_hours() {
        let store = Store::open_in_memory().unwrap();
        let mut profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_geo_ttl".to_owned()),
                    name: "Geo TTL".to_owned(),
                    proxy: Some(ProxySpec {
                        scheme: ProxyScheme::Socks5,
                        host: "proxy.example.net".to_owned(),
                        port: 1080,
                        username: "u".to_owned(),
                        password: RedactedString::new("p"),
                    }),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();
        let now_ms = 1_800_000_000_000i64;
        let fresh_check = ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message: "OK".to_owned(),
            exit_ip: Some("198.51.100.10".to_owned()),
            direct_ip: None,
            rotating: false,
            latency_ms: Some(50),
            geo: Some(GeoIpInfo {
                ip: "198.51.100.10".to_owned(),
                country_code: Some("DE".to_owned()),
                country_name: Some("Germany".to_owned()),
                region: None,
                city: Some("Berlin".to_owned()),
                timezone: Some("Europe/Berlin".to_owned()),
                locale: Some("de-DE".to_owned()),
                isp: None,
                latitude: Some(52.52),
                longitude: Some(13.405),
                source: "geojs".to_owned(),
            }),
            attempts: Vec::new(),
            checked_at: now_ms - (5 * 60 * 60 * 1000), // 5h old -> fresh
            udp_supported: Some(true),
        };
        profile.last_proxy_check = Some(fresh_check.clone());
        let opts = LaunchOptions::default();
        assert!(
            !should_auto_sync_geoip_at(&profile, &opts, now_ms),
            "5h-old GeoIP check must be considered fresh"
        );

        let mut stale_check = fresh_check;
        stale_check.checked_at = now_ms - (6 * 60 * 60 * 1000 + 1); // > 6h -> stale
        profile.last_proxy_check = Some(stale_check);
        assert!(
            should_auto_sync_geoip_at(&profile, &opts, now_ms),
            ">6h-old GeoIP check must trigger auto-resync"
        );
    }

    #[test]
    fn sync_profile_fingerprint_from_geo_preserves_manual_timezone_coordinates() {
        let base = std::env::temp_dir().join(format!(
            "antidebot-manual-tz-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut fp = crate::fingerprint::generate_fingerprint(
            "p_manual_tz",
            PlatformOs::Linux,
            159,
            8,
            Some("America/New_York"),
            Some("en-US"),
        );
        fp.timezone_manual = true;
        let expected_ny_geo = fp.geolocation.clone().expect("NY geo");
        let mut profile = store
            .create_profile(
                ProfileCreateInput {
                    id: Some("p_manual_tz".to_owned()),
                    name: "Manual TZ".to_owned(),
                    fingerprint: Some(fp),
                    ..ProfileCreateInput::default()
                },
                159,
                8,
            )
            .unwrap();
        let launcher = Launcher::new(Arc::clone(&store), base);

        let berlin_geo = GeoIpInfo {
            ip: "198.51.100.7".to_owned(),
            country_code: Some("DE".to_owned()),
            country_name: Some("Germany".to_owned()),
            region: None,
            city: Some("Berlin".to_owned()),
            timezone: Some("Europe/Berlin".to_owned()),
            locale: Some("de-DE".to_owned()),
            isp: None,
            latitude: Some(52.52),
            longitude: Some(13.405),
            source: "geojs".to_owned(),
        };

        launcher.sync_profile_fingerprint_from_geo(&profile.id.clone(), &mut profile, &berlin_geo);
        assert_eq!(profile.fingerprint.timezone, "America/New_York");
        assert_eq!(profile.fingerprint.locale, "en-US");
        assert_eq!(
            profile.fingerprint.geolocation,
            Some(expected_ny_geo),
            "timezone_manual=true must NOT pull proxy country (Berlin) coordinates"
        );
    }
}
