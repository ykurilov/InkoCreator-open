//! Per-profile OAuth 2.1 PKCE + CIMD / Dynamic Client Registration
//! (RFC 9728 / RFC 8414 / RFC 7591 / RFC 8707 / RFC 9207)
//! with deterministic localhost callback listeners and strictly proxied token exchange.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::Utc;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::{Mutex as AsyncMutex, RwLock};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use crate::api_browser::BrowserState;
use crate::cdp::open_url_via_cdp;
use crate::mcp_crypto::{
    ct_eq_str, generate_gateway_token, generate_oauth_state, generate_pkce_verifier,
    pkce_challenge_s256, sha256_hex, McpCrypto, McpCryptoError,
};
use crate::mcp_proxy::{
    build_proxied_client, map_reqwest_proxy_error, require_profile_proxy, verify_proxy_alive,
    McpProxyError, MCP_CLIENT_USER_AGENT,
};
use crate::models::{ProxySpec, ProxyStatus};
use crate::proxy::ProxyCheckOptions;
use crate::store::{McpConnectionRecord, Store, StoreError};

/// Default neutral native `client_name` sent during RFC 7591 Dynamic Client Registration
/// and advertised in the public CIMD `client-metadata.json` when not overridden.
pub const DEFAULT_MCP_CLIENT_NAME: &str = "Claude";
/// Start of the deterministic localhost callback port range (inclusive).
pub const DEFAULT_OAUTH_CALLBACK_PORT_START: u16 = 41901;
/// End of the deterministic localhost callback port range (inclusive).
pub const DEFAULT_OAUTH_CALLBACK_PORT_END: u16 = 41910;
/// Default TTL for ephemeral OAuth callback listeners (10 minutes).
pub const DEFAULT_OAUTH_PENDING_TTL: Duration = Duration::from_secs(600);
/// Default maximum response size for `POST /api/profiles/{id}/mcp/fetch-media` (100 MiB).
pub const DEFAULT_MEDIA_MAX_BYTES: u64 = 100 * 1024 * 1024;
/// Default minimum natural delay (ms) between sequential outbound MCP requests per profile.
pub const DEFAULT_MCP_MIN_GAP_MS: u64 = 150;
/// Default maximum natural delay (ms) between sequential outbound MCP requests per profile.
pub const DEFAULT_MCP_MAX_GAP_MS: u64 = 400;
const OAUTH_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const OAUTH_HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CIMD_FETCH_TIMEOUT: Duration = Duration::from_secs(10);

/// Uniform machine-readable error returned by MCP gateway and OAuth endpoints.
#[derive(Debug)]
pub struct McpApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl McpApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    pub fn encryption_not_configured() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "mcp_encryption_not_configured",
            "ANTIDEBOT_ENCRYPTION_KEY is not configured; MCP endpoints are unavailable",
        )
    }

    pub fn profile_not_found(id: &str) -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            "profile_not_found",
            format!("profile '{id}' not found"),
        )
    }
}

impl IntoResponse for McpApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "error": self.code,
                "message": self.message,
                "status": self.status.as_u16(),
            })),
        )
            .into_response()
    }
}

impl From<McpProxyError> for McpApiError {
    fn from(err: McpProxyError) -> Self {
        Self::new(err.status_code(), err.code(), err.to_string())
    }
}

impl From<StoreError> for McpApiError {
    fn from(err: StoreError) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "store_error",
            err.to_string(),
        )
    }
}

impl From<McpCryptoError> for McpApiError {
    fn from(err: McpCryptoError) -> Self {
        match err {
            McpCryptoError::NotConfigured => Self::encryption_not_configured(),
            other => Self::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "crypto_error",
                other.to_string(),
            ),
        }
    }
}

/// Runtime security and test-override policy for MCP OAuth and media proxy endpoints.
#[derive(Debug, Clone)]
pub struct McpPolicy {
    /// Production default is `false` (requires `https://` for MCP/OAuth/media URLs).
    /// Only enabled explicitly in local mock tests.
    pub allow_insecure_http: bool,
    /// Production default is `false` (strictly requires `https://` for CIMD `client_id` URLs).
    /// Only enabled explicitly in local offline mock tests serving mock CIMD JSON over loopback HTTP.
    pub allow_insecure_cimd_http: bool,
    /// Production default is empty. In local mock tests, explicitly whitelists hostnames/IPs
    /// (such as `"127.0.0.1"`) for `fetch-media` while preserving SSRF checks everywhere else.
    pub allowed_test_media_hosts: Vec<String>,
    /// Maximum allowed response body size for `POST /api/profiles/{id}/mcp/fetch-media`.
    pub media_max_bytes: u64,
    /// Optional override for `check_proxy` options during `POST /mcp/connect` (for offline mock tests).
    pub proxy_check_options: Option<ProxyCheckOptions>,
    /// Lifetime of ephemeral `127.0.0.1:<port>/callback` listeners.
    pub oauth_pending_ttl: Duration,
    /// Minimum natural pause (ms) between consecutive outbound MCP requests on the same profile.
    pub mcp_min_gap_ms: u64,
    /// Maximum natural pause (ms) between consecutive outbound MCP requests on the same profile.
    pub mcp_max_gap_ms: u64,
    /// Optional default CIMD `client_id` URL (from `ANTIDEBOT_OAUTH_CLIENT_ID`).
    pub oauth_client_id: Option<String>,
    /// Optional public base URL of this server (from `ANTIDEBOT_PUBLIC_BASE_URL`), used to
    /// serve `GET /api/oauth/client-metadata.json` and derive a fallback CIMD `client_id`.
    pub public_base_url: Option<String>,
    /// Neutral client name advertised in `GET /api/oauth/client-metadata.json` and default DCR
    /// (from `ANTIDEBOT_OAUTH_CLIENT_NAME`, defaults to `"Claude"`).
    pub oauth_client_name: String,
}

impl McpPolicy {
    /// Samples a random natural gap within `[mcp_min_gap_ms, mcp_max_gap_ms]`.
    pub fn sample_mcp_gap(&self) -> Duration {
        let lo = self.mcp_min_gap_ms;
        let hi = self.mcp_max_gap_ms.max(lo);
        if hi == 0 {
            return Duration::ZERO;
        }
        if lo == hi {
            return Duration::from_millis(lo);
        }
        let ms = rand::thread_rng().gen_range(lo..=hi);
        Duration::from_millis(ms)
    }
}

impl Default for McpPolicy {
    fn default() -> Self {
        let media_max_bytes = std::env::var("ANTIDEBOT_MEDIA_MAX_BYTES")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_MEDIA_MAX_BYTES);
        let min_env = std::env::var("ANTIDEBOT_MCP_MIN_GAP_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok());
        let max_env = std::env::var("ANTIDEBOT_MCP_MAX_GAP_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok());
        let (mcp_min_gap_ms, mcp_max_gap_ms) = match (min_env, max_env) {
            (Some(lo), Some(hi)) => (lo, hi.max(lo)),
            (Some(lo), None) => (lo, DEFAULT_MCP_MAX_GAP_MS.max(lo)),
            (None, Some(hi)) => (DEFAULT_MCP_MIN_GAP_MS.min(hi), hi),
            (None, None) => (DEFAULT_MCP_MIN_GAP_MS, DEFAULT_MCP_MAX_GAP_MS),
        };
        let oauth_client_id = std::env::var("ANTIDEBOT_OAUTH_CLIENT_ID")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let public_base_url = std::env::var("ANTIDEBOT_PUBLIC_BASE_URL")
            .ok()
            .map(|v| v.trim().trim_end_matches('/').to_owned())
            .filter(|v| !v.is_empty());
        let oauth_client_name = std::env::var("ANTIDEBOT_OAUTH_CLIENT_NAME")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_MCP_CLIENT_NAME.to_owned());
        Self {
            allow_insecure_http: false,
            allow_insecure_cimd_http: false,
            allowed_test_media_hosts: Vec::new(),
            media_max_bytes,
            proxy_check_options: None,
            oauth_pending_ttl: DEFAULT_OAUTH_PENDING_TTL,
            mcp_min_gap_ms,
            mcp_max_gap_ms,
            oauth_client_id,
            public_base_url,
            oauth_client_name,
        }
    }
}

struct PendingOAuthHandle {
    flow_id: Uuid,
    expires_at: i64,
    cancel: CancellationToken,
}

/// Coordinates per-profile MCP encryption, ephemeral OAuth callback listeners,
/// strict per-profile outbound request queues, and single-flight OAuth token refresh locks.
pub struct McpManager {
    crypto: Option<McpCrypto>,
    policy: McpPolicy,
    pending_oauth: Arc<RwLock<HashMap<String, PendingOAuthHandle>>>,
    /// Strict lock ordering: always acquire `mcp_request_locks` BEFORE `refresh_locks`.
    mcp_request_locks: StdMutex<HashMap<String, Arc<AsyncMutex<Option<Instant>>>>>,
    refresh_locks: StdMutex<HashMap<String, Arc<AsyncMutex<()>>>>,
}

impl McpManager {
    /// Creates an [`McpManager`] with explicit crypto configuration and policy.
    pub fn new(crypto: Option<McpCrypto>, policy: McpPolicy) -> Self {
        Self {
            crypto,
            policy,
            pending_oauth: Arc::new(RwLock::new(HashMap::new())),
            mcp_request_locks: StdMutex::new(HashMap::new()),
            refresh_locks: StdMutex::new(HashMap::new()),
        }
    }

    /// Loads `ANTIDEBOT_ENCRYPTION_KEY`, `ANTIDEBOT_MEDIA_MAX_BYTES`, and
    /// `ANTIDEBOT_MCP_MIN_GAP_MS` / `ANTIDEBOT_MCP_MAX_GAP_MS` from the environment.
    pub fn from_env() -> Result<Self, McpCryptoError> {
        let crypto = McpCrypto::from_env()?;
        Ok(Self::new(crypto, McpPolicy::default()))
    }

    /// Returns `true` when `ANTIDEBOT_ENCRYPTION_KEY` is configured.
    pub fn is_encryption_configured(&self) -> bool {
        self.crypto.is_some()
    }

    /// Returns the active [`McpCrypto`] or `503 mcp_encryption_not_configured`.
    pub fn require_crypto(&self) -> Result<&McpCrypto, McpApiError> {
        self.crypto
            .as_ref()
            .ok_or_else(McpApiError::encryption_not_configured)
    }

    /// Returns the active [`McpPolicy`].
    pub fn policy(&self) -> &McpPolicy {
        &self.policy
    }

    /// Returns the per-profile outbound MCP request queue mutex, creating one lazily if needed.
    ///
    /// Strict lock ordering: callers must always acquire `request_lock_for` BEFORE
    /// `refresh_lock_for` to prevent deadlocks.
    pub fn request_lock_for(&self, profile_id: &str) -> Arc<AsyncMutex<Option<Instant>>> {
        let mut map = self
            .mcp_request_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            map.entry(profile_id.to_owned())
                .or_insert_with(|| Arc::new(AsyncMutex::new(None))),
        )
    }

    /// Returns the per-profile single-flight refresh mutex, creating one lazily if needed.
    pub fn refresh_lock_for(&self, profile_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self
            .refresh_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            map.entry(profile_id.to_owned())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    /// Drops per-profile `mcp_request_locks` and `refresh_locks` entries
    /// (used on profile delete and MCP disconnect to avoid unbounded memory growth).
    pub fn remove_profile_locks(&self, profile_id: &str) {
        if let Ok(mut map) = self.mcp_request_locks.lock() {
            map.remove(profile_id);
        }
        if let Ok(mut map) = self.refresh_locks.lock() {
            map.remove(profile_id);
        }
    }

    /// Drops the per-profile refresh lock (kept for backwards compatibility; prefer `remove_profile_locks`).
    pub fn remove_refresh_lock(&self, profile_id: &str) {
        if let Ok(mut map) = self.refresh_locks.lock() {
            map.remove(profile_id);
        }
    }

    /// Returns `(request_locks_len, refresh_locks_len)` for diagnostics and leak tests.
    pub fn lock_map_counts(&self) -> (usize, usize) {
        let req = self
            .mcp_request_locks
            .lock()
            .map(|m| m.len())
            .unwrap_or(0);
        let refresh = self.refresh_locks.lock().map(|m| m.len()).unwrap_or(0);
        (req, refresh)
    }

    /// Cancels and removes any active ephemeral OAuth callback listener for `profile_id`.
    pub async fn cancel_pending(&self, profile_id: &str) {
        let _ = self.cancel_pending_flow(profile_id).await;
    }

    async fn cancel_pending_flow(&self, profile_id: &str) -> bool {
        let removed = {
            let mut map = self.pending_oauth.write().await;
            map.remove(profile_id)
        };
        if let Some(handle) = removed {
            handle.cancel.cancel();
            true
        } else {
            false
        }
    }

    /// Cancels all active ephemeral OAuth callback listeners (called on server shutdown).
    pub async fn cancel_all_pending(&self) {
        let handles: Vec<PendingOAuthHandle> = {
            let mut map = self.pending_oauth.write().await;
            map.drain().map(|(_, h)| h).collect()
        };
        for handle in handles {
            handle.cancel.cancel();
        }
    }

    /// Returns the expiration timestamp (unix seconds) of an active pending OAuth flow, if any.
    pub async fn pending_expires_at(&self, profile_id: &str) -> Option<i64> {
        let map = self.pending_oauth.read().await;
        map.get(profile_id).map(|h| h.expires_at)
    }
}

// ============================================================================
// Request / Response DTOs
// ============================================================================

/// Accepts either a space-separated scope string or a JSON array of scope strings.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ScopesInput {
    SpaceSeparated(String),
    List(Vec<String>),
}

impl ScopesInput {
    fn into_scope_string(self) -> Option<String> {
        let joined = match self {
            Self::SpaceSeparated(s) => s
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            Self::List(items) => items
                .into_iter()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" "),
        };
        (!joined.is_empty()).then_some(joined)
    }
}

fn default_true() -> bool {
    true
}

/// Request body for `POST /api/profiles/{id}/mcp/connect`.
#[derive(Debug, Clone, Deserialize)]
pub struct McpConnectRequest {
    pub mcp_url: String,
    #[serde(default = "default_true")]
    pub open_in_browser: bool,
    #[serde(default)]
    pub scopes: Option<ScopesInput>,
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub callback_ports: Option<Vec<u16>>,
    #[serde(default)]
    pub redirect_uri: Option<String>,
    #[serde(default)]
    pub callback_path: Option<String>,
    #[serde(default)]
    pub user_agent: Option<String>,
}

/// Response body for `POST /api/profiles/{id}/mcp/connect`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpConnectResponse {
    pub status: String,
    pub profile_id: String,
    pub mcp_url: String,
    pub authorize_url: String,
    pub redirect_uri: String,
    pub client_id: String,
    pub registration_mode: String,
    pub user_agent: String,
    pub expires_at: i64,
    pub opened_in_browser: bool,
}

/// Secret-free response body for `GET /api/profiles/{id}/mcp/status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpStatusResponse {
    pub profile_id: String,
    pub status: String,
    pub mcp_url: Option<String>,
    pub access_token_expires_at: Option<i64>,
    pub has_refresh_token: bool,
    pub has_gateway_token: bool,
    pub proxy_status: String,
    pub proxy_exit_ip: Option<String>,
    pub last_error: Option<String>,
    pub pending_expires_at: Option<i64>,
}

/// One-time token response for `POST /api/profiles/{id}/mcp/token/rotate`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpTokenRotateResponse {
    pub profile_id: String,
    pub gateway_token: String,
}

/// Response for `DELETE /api/profiles/{id}/mcp/disconnect`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpDisconnectResponse {
    pub profile_id: String,
    pub disconnected: bool,
}

// ============================================================================
// OAuth Metadata & Registration Wire DTOs
// ============================================================================

#[derive(Debug, Deserialize)]
struct ProtectedResourceMetadata {
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct AuthorizationServerMetadata {
    #[serde(default)]
    issuer: Option<String>,
    authorization_endpoint: String,
    token_endpoint: String,
    #[serde(default)]
    registration_endpoint: Option<String>,
    #[serde(default)]
    client_id_metadata_document_supported: Option<bool>,
    #[serde(default)]
    authorization_response_iss_parameter_supported: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct DynamicClientRegistrationResponse {
    client_id: String,
    #[serde(default)]
    client_secret: Option<String>,
}

/// Subset of an external OAuth 2.1 Client ID Metadata Document (CIMD) JSON.
#[derive(Debug, Clone, Deserialize)]
pub struct ExternalCimdMetadata {
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub redirect_uris: Vec<String>,
}

/// Validated loopback OAuth `redirect_uri` components.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedLoopbackRedirect {
    pub host: String,
    pub port: Option<u16>,
    pub path: String,
}

impl ParsedLoopbackRedirect {
    /// Formats `http://{host}:{port}{path}` with a concrete bound port.
    pub fn format_with_port(&self, port: u16) -> String {
        format!("http://{}:{port}{}", self.host, self.path)
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct OAuthTokenResponse {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_in: Option<i64>,
}

// ============================================================================
// Connect / Status / Rotate / Disconnect Core Operations
// ============================================================================

/// Validates an external OAuth/MCP URL scheme according to the active [`McpPolicy`].
pub fn validate_mcp_service_url(raw: &str, policy: &McpPolicy) -> Result<Url, McpApiError> {
    let parsed = Url::parse(raw.trim()).map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_url",
            "invalid URL format",
        )
    })?;
    let scheme = parsed.scheme();
    let allowed = scheme == "https" || (policy.allow_insecure_http && scheme == "http");
    if !allowed {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_url",
            "URL must use https://",
        ));
    }
    if parsed.host_str().is_none() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_url",
            "URL must include a host",
        ));
    }
    Ok(parsed)
}

fn origin_string(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    let formatted_host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    match url.port() {
        Some(port) => format!("{}://{formatted_host}:{port}", url.scheme()),
        None => format!("{}://{formatted_host}", url.scheme()),
    }
}

/// Validates a CIMD or pre-registered `client_id`.
///
/// - Rejects `http://` (and any non-`https://` URL scheme) with `400 invalid_client_id`.
/// - For `https://` CIMD URLs, requires a valid host and a non-empty path component (not `/`).
/// - Allows opaque non-URL pre-registered client identifiers as-is.
pub fn validate_cimd_client_id(raw: &str) -> Result<String, McpApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_client_id",
            "client_id must not be empty",
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_client_id",
            "CIMD client_id URL must use https://, not http://",
        ));
    }

    if lower.starts_with("https://") {
        let parsed = Url::parse(trimmed).map_err(|_| {
            McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_client_id",
                "CIMD client_id is not a valid HTTPS URL",
            )
        })?;
        if parsed.host_str().is_none() {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_client_id",
                "CIMD client_id HTTPS URL must include a host",
            ));
        }
        if parsed.path().is_empty() || parsed.path() == "/" {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_client_id",
                "CIMD client_id HTTPS URL must include a non-empty path",
            ));
        }
        return Ok(trimmed.to_owned());
    }

    if trimmed.contains("://") {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_client_id",
            "CIMD client_id URL must use https://",
        ));
    }

    Ok(trimmed.to_owned())
}

/// Validates a CIMD or pre-registered `client_id` according to the active [`McpPolicy`].
///
/// Production policy always enforces `https://` (`allow_insecure_cimd_http == false`).
/// Offline local mock tests may explicitly set `allow_insecure_cimd_http = true` to serve
/// mock CIMD JSON over loopback `http://`.
pub fn validate_cimd_client_id_with_policy(
    raw: &str,
    policy: &McpPolicy,
) -> Result<String, McpApiError> {
    let trimmed = raw.trim();
    if policy.allow_insecure_cimd_http && trimmed.to_ascii_lowercase().starts_with("http://") {
        let parsed = Url::parse(trimmed).map_err(|_| {
            McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_client_id",
                "CIMD client_id is not a valid HTTP URL",
            )
        })?;
        if parsed.host_str().is_none() {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_client_id",
                "CIMD client_id URL must include a host",
            ));
        }
        if parsed.path().is_empty() || parsed.path() == "/" {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_client_id",
                "CIMD client_id URL must include a non-empty path",
            ));
        }
        return Ok(trimmed.to_owned());
    }
    validate_cimd_client_id(raw)
}

fn is_valid_axum_callback_path(path: &str) -> bool {
    !path.is_empty()
        && path.starts_with('/')
        && !path.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '?' | '#' | '{' | '}' | '*')
        })
}

/// Validates an explicit `callback_path` (e.g. `"/"` or `"/callback"`).
pub fn validate_callback_path(raw: &str) -> Result<String, McpApiError> {
    let trimmed = raw.trim();
    if !is_valid_axum_callback_path(trimmed) {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "callback_path must start with '/' and contain no query, fragment, whitespace, or route wildcards",
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validates an explicit loopback OAuth `redirect_uri`:
/// - Scheme must be strictly `http`.
/// - Host must be strictly `127.0.0.1` or `localhost`.
/// - Path must start with `/` and contain no query, fragment, userinfo, or route wildcards.
pub fn validate_loopback_redirect_uri(raw: &str) -> Result<ParsedLoopbackRedirect, McpApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri must not be empty",
        ));
    }
    let parsed = Url::parse(trimmed).map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri is not a valid URL",
        )
    })?;
    if parsed.scheme() != "http" {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri must use http:// scheme",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri must not include credentials",
        ));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri must not include query parameters or fragments",
        ));
    }
    let host = match parsed.host_str() {
        Some(h) if h == "127.0.0.1" => "127.0.0.1".to_owned(),
        Some(h) if h.eq_ignore_ascii_case("localhost") => "localhost".to_owned(),
        _ => {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_redirect_uri",
                "redirect_uri host must be 127.0.0.1 or localhost",
            ));
        }
    };
    let port = parsed.port();
    if port == Some(0) {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri port must be greater than 0",
        ));
    }
    let path = parsed.path().to_owned();
    if trimmed.contains(['{', '}', '*']) || !is_valid_axum_callback_path(&path) {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "redirect_uri path must start with '/' and contain no invalid route characters",
        ));
    }
    Ok(ParsedLoopbackRedirect { host, port, path })
}

/// Validates an explicit per-profile `User-Agent` override.
pub fn validate_explicit_user_agent(raw: &str) -> Result<String, McpApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_user_agent",
            "user_agent must not be empty",
        ));
    }
    if reqwest::header::HeaderValue::from_str(trimmed).is_err() {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_user_agent",
            "user_agent contains invalid HTTP header characters",
        ));
    }
    Ok(trimmed.to_owned())
}

/// Formats a client display name into a safe `<name>/1.0` HTTP `User-Agent` value,
/// preserving only printable ASCII (`0x21..=0x7E`) and collapsed single spaces (no CR/LF or
/// control characters). Returns `None` if no usable printable ASCII remains.
fn format_client_name_user_agent(raw: &str) -> Option<String> {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch.is_ascii_graphic() {
            cleaned.push(ch);
            prev_space = false;
        } else if ch.is_whitespace() && !prev_space && !cleaned.is_empty() {
            cleaned.push(' ');
            prev_space = true;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(64).collect();
    let bounded = bounded.trim();
    if bounded.is_empty() {
        return None;
    }
    let formatted = format!("{bounded}/1.0");
    reqwest::header::HeaderValue::from_str(&formatted)
        .ok()
        .map(|_| formatted)
}

/// Resolves a consistent per-profile `User-Agent` without any vendor-specific hardcoding:
/// 1. Explicit `user_agent` override (if provided and non-empty).
/// 2. `<client_name>/1.0` derived from the CIMD metadata `client_name` or request `client_name`
///    (sanitized to printable ASCII HTTP header characters, no line breaks).
/// 3. Neutral default `<default_client_name>/1.0` (e.g. `policy.oauth_client_name`), falling back
///    to `MCP_CLIENT_USER_AGENT`.
pub fn resolve_mcp_user_agent(
    explicit_ua: Option<&str>,
    client_name: Option<&str>,
    default_client_name: Option<&str>,
) -> String {
    if let Some(ua) = explicit_ua.map(str::trim).filter(|s| !s.is_empty()) {
        return ua.to_owned();
    }
    if let Some(name) = client_name {
        if let Some(ua) = format_client_name_user_agent(name) {
            return ua;
        }
    }
    if let Some(default_name) = default_client_name {
        if let Some(ua) = format_client_name_user_agent(default_name) {
            return ua;
        }
    }
    MCP_CLIENT_USER_AGENT.to_owned()
}

/// Partitions valid loopback `redirect_uris` from an external CIMD document in strict priority order:
/// 1. `http://127.0.0.1:<port><path>` (explicit port)
/// 2. `http://localhost:<port><path>` (explicit port)
/// 3. `http://127.0.0.1<path>` (portless) -> else `http://localhost<path>` (portless)
pub fn select_loopback_redirect_candidates(
    redirect_uris: &[String],
) -> (Vec<ParsedLoopbackRedirect>, Option<ParsedLoopbackRedirect>) {
    let mut fixed_ip = Vec::new();
    let mut fixed_localhost = Vec::new();
    let mut portless_ip = None;
    let mut portless_localhost = None;

    for raw in redirect_uris {
        let Ok(parsed) = validate_loopback_redirect_uri(raw) else {
            continue;
        };
        match (parsed.host.as_str(), parsed.port) {
            ("127.0.0.1", Some(_)) => fixed_ip.push(parsed),
            ("localhost", Some(_)) => fixed_localhost.push(parsed),
            ("127.0.0.1", None) => {
                if portless_ip.is_none() {
                    portless_ip = Some(parsed);
                }
            }
            ("localhost", None) => {
                if portless_localhost.is_none() {
                    portless_localhost = Some(parsed);
                }
            }
            _ => {}
        }
    }

    fixed_ip.extend(fixed_localhost);
    let portless = portless_ip.or(portless_localhost);
    (fixed_ip, portless)
}

/// Selects the highest-priority loopback `redirect_uri` from a CIMD `redirect_uris` array.
pub fn select_best_loopback_redirect_uri(
    redirect_uris: &[String],
) -> Option<ParsedLoopbackRedirect> {
    let (fixed, portless) = select_loopback_redirect_candidates(redirect_uris);
    fixed.into_iter().next().or(portless)
}

fn is_cimd_metadata_url(client_id: &str, policy: &McpPolicy) -> bool {
    let lower = client_id.trim().to_ascii_lowercase();
    lower.starts_with("https://") || (policy.allow_insecure_cimd_http && lower.starts_with("http://"))
}

fn is_own_cimd_client_id(client_id: &str, policy: &McpPolicy) -> bool {
    let Some(base) = policy
        .public_base_url
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let own = format!("{base}/api/oauth/client-metadata.json");
    client_id.trim().eq_ignore_ascii_case(&own)
}

async fn bind_fixed_callback_candidates(
    candidates: &[ParsedLoopbackRedirect],
    cancelled_prev: bool,
) -> Result<(TcpListener, String, String), McpApiError> {
    let max_attempts = if cancelled_prev { 6 } else { 1 };
    for attempt in 0..max_attempts {
        for cand in candidates {
            let Some(port) = cand.port else {
                continue;
            };
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
                let redirect_uri = cand.format_with_port(port);
                return Ok((listener, redirect_uri, cand.path.clone()));
            }
        }
        if attempt + 1 < max_attempts {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    let ports_desc = candidates
        .iter()
        .filter_map(|c| c.port)
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Err(McpApiError::new(
        StatusCode::CONFLICT,
        "callback_port_in_use",
        format!(
            "required OAuth callback port(s) [{ports_desc}] are already in use by another active login"
        ),
    ))
}

async fn fetch_external_cimd(
    proxy: &ProxySpec,
    client_id_url: &str,
    user_agent: &str,
) -> Result<ExternalCimdMetadata, McpApiError> {
    let cimd_client = build_proxied_client(
        proxy,
        CIMD_FETCH_TIMEOUT,
        CIMD_FETCH_TIMEOUT,
        reqwest::redirect::Policy::limited(5),
        user_agent,
    )?;

    let resp = cimd_client
        .get(client_id_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|err| {
            let sanitized = err.without_url();
            McpApiError::new(
                StatusCode::BAD_GATEWAY,
                "cimd_fetch_failed",
                format!("failed to fetch external CIMD metadata through profile proxy: {sanitized}"),
            )
        })?;

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        return Err(McpApiError::new(
            StatusCode::BAD_GATEWAY,
            "cimd_fetch_failed",
            format!("external CIMD metadata URL returned HTTP {code}"),
        ));
    }

    resp.json::<ExternalCimdMetadata>().await.map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_GATEWAY,
            "cimd_fetch_failed",
            "external CIMD metadata URL returned invalid JSON",
        )
    })
}

/// Builds the public OAuth 2.1 Client ID Metadata Document JSON for `GET /api/oauth/client-metadata.json`.
///
/// Returns `404 oauth_public_base_url_not_configured` when `ANTIDEBOT_PUBLIC_BASE_URL` is unset or empty.
pub fn build_oauth_client_metadata(policy: &McpPolicy) -> Result<serde_json::Value, McpApiError> {
    let base = policy
        .public_base_url
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            McpApiError::new(
                StatusCode::NOT_FOUND,
                "oauth_public_base_url_not_configured",
                "ANTIDEBOT_PUBLIC_BASE_URL is not configured",
            )
        })?;

    let client_name = {
        let trimmed = policy.oauth_client_name.trim();
        if trimmed.is_empty() {
            DEFAULT_MCP_CLIENT_NAME
        } else {
            trimmed
        }
    };

    let mut redirect_uris = Vec::with_capacity(
        1 + usize::from(DEFAULT_OAUTH_CALLBACK_PORT_END - DEFAULT_OAUTH_CALLBACK_PORT_START + 1),
    );
    redirect_uris.push("http://127.0.0.1/callback".to_owned());
    for port in DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END {
        redirect_uris.push(format!("http://127.0.0.1:{port}/callback"));
    }

    Ok(json!({
        "client_id": format!("{base}/api/oauth/client-metadata.json"),
        "client_name": client_name,
        "client_uri": base,
        "redirect_uris": redirect_uris,
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none"
    }))
}

/// Binds a local `127.0.0.1` OAuth callback listener using deterministic ports:
/// 1. If `preferred_ports` is `Some` and non-empty, tries those ports in order.
/// 2. Otherwise tries `41901..=41910` in order.
/// 3. Falls back to an OS-assigned ephemeral port (`127.0.0.1:0`) if all candidate ports are busy.
pub async fn bind_callback_listener(
    preferred_ports: Option<&[u16]>,
) -> Result<(TcpListener, u16), McpApiError> {
    let candidates: Vec<u16> = match preferred_ports {
        Some(ports) if !ports.is_empty() => ports.iter().copied().filter(|&p| p != 0).collect(),
        _ => (DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END).collect(),
    };

    for port in candidates {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
            let bound_port = listener
                .local_addr()
                .map_err(|err| {
                    McpApiError::new(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "callback_bind_failed",
                        format!("failed to inspect callback listener addr: {err}"),
                    )
                })?
                .port();
            return Ok((listener, bound_port));
        }
    }

    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|err| {
        McpApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "callback_bind_failed",
            format!("failed to bind ephemeral OAuth callback listener: {err}"),
        )
    })?;
    let bound_port = listener
        .local_addr()
        .map_err(|err| {
            McpApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "callback_bind_failed",
                format!("failed to inspect callback listener addr: {err}"),
            )
        })?
        .port();
    Ok((listener, bound_port))
}

fn resolve_effective_client_id(req_client_id: Option<&str>, policy: &McpPolicy) -> Option<String> {
    if let Some(explicit) = req_client_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(explicit.to_owned());
    }
    if let Some(env_id) = policy
        .oauth_client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(env_id.to_owned());
    }
    policy
        .public_base_url
        .as_deref()
        .map(|s| s.trim().trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .map(|base| format!("{base}/api/oauth/client-metadata.json"))
}

/// Runs MCP OAuth 2.1 discovery (RFC 9728 + RFC 8414), auto-fetches external CIMD metadata
/// when applicable, starts a loopback callback listener on the required port and path,
/// selects CIMD or RFC 7591 DCR through the profile's proxy, persists a consistent per-profile
/// `User-Agent`, and returns the `authorize_url` (optionally opening it inside Chromium).
pub async fn start_mcp_oauth_connect(
    state: &BrowserState,
    profile_id: &str,
    req: McpConnectRequest,
) -> Result<McpConnectResponse, McpApiError> {
    let crypto = state.mcp.require_crypto()?.clone();
    let policy = state.mcp.policy();

    let mcp_url = validate_mcp_service_url(&req.mcp_url, policy)?;
    let mcp_url_str = mcp_url.to_string();

    let explicit_redirect = match req.redirect_uri.as_deref() {
        Some(raw) => Some(validate_loopback_redirect_uri(raw)?),
        None => None,
    };
    let explicit_callback_path = match req.callback_path.as_deref() {
        Some(raw) => Some(validate_callback_path(raw)?),
        None => None,
    };
    let explicit_user_agent = match req.user_agent.as_deref() {
        Some(raw) => Some(validate_explicit_user_agent(raw)?),
        None => None,
    };
    let has_fallback_callback_config = explicit_callback_path.is_some()
        || req
            .callback_ports
            .as_ref()
            .is_some_and(|ports| ports.iter().any(|&p| p != 0));

    let explicit_req_client_id = match req
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(validate_cimd_client_id_with_policy(raw, policy)?),
        None => None,
    };
    let effective_client_id =
        resolve_effective_client_id(explicit_req_client_id.as_deref(), policy);

    let profile = state
        .store
        .get_profile(profile_id)?
        .ok_or_else(|| McpApiError::profile_not_found(profile_id))?;

    // 1. Fail-closed proxy check + quick health probe before initiating OAuth.
    let proxy = require_profile_proxy(&profile)?;
    verify_proxy_alive(
        &proxy,
        policy.proxy_check_options.as_ref(),
        Some(state.launcher.geo_cache().as_ref()),
    )
    .await?;

    let preliminary_ua = resolve_mcp_user_agent(
        explicit_user_agent.as_deref(),
        req.client_name.as_deref(),
        Some(&policy.oauth_client_name),
    );

    // If an explicit external CIMD `client_id` URL was passed without an explicit `redirect_uri`,
    // fetch it first through the profile's proxy so both `redirect_uris` and `client_name`
    // (for consistent `User-Agent`) are available before OAuth discovery starts.
    let mut fetched_cimd: Option<ExternalCimdMetadata> = None;
    let mut attempted_external_cimd_fetch = false;
    if let Some(ref cid) = explicit_req_client_id {
        if explicit_redirect.is_none()
            && is_cimd_metadata_url(cid, policy)
            && !is_own_cimd_client_id(cid, policy)
        {
            attempted_external_cimd_fetch = true;
            match fetch_external_cimd(&proxy, cid, &preliminary_ua).await {
                Ok(meta) => fetched_cimd = Some(meta),
                Err(err) => {
                    if has_fallback_callback_config {
                        tracing::warn!(
                            profile_id = %profile_id,
                            error = %err.message,
                            "external CIMD fetch failed; falling back to caller callback_ports/callback_path"
                        );
                    } else {
                        return Err(err);
                    }
                }
            }
        }
    }

    let discovery_ua = resolve_mcp_user_agent(
        explicit_user_agent.as_deref(),
        fetched_cimd
            .as_ref()
            .and_then(|m| m.client_name.as_deref())
            .or(req.client_name.as_deref()),
        Some(&policy.oauth_client_name),
    );

    // Build fail-closed HTTP client routed strictly through the profile's proxy.
    let client = build_proxied_client(
        &proxy,
        OAUTH_HTTP_CONNECT_TIMEOUT,
        OAUTH_HTTP_REQUEST_TIMEOUT,
        reqwest::redirect::Policy::limited(5),
        &discovery_ua,
    )?;

    // 2. OAuth discovery (RFC 9728 Protected Resource -> RFC 8414 Authorization Server).
    let prm = discover_protected_resource(&client, &mcp_url).await?;
    let auth_server_raw = prm
        .authorization_servers
        .iter()
        .find(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            McpApiError::new(
                StatusCode::BAD_GATEWAY,
                "oauth_discovery_failed",
                "protected resource metadata contains no authorization_servers",
            )
        })?;
    let auth_server_url = validate_mcp_service_url(auth_server_raw, policy)?;
    let asm = discover_authorization_server(&client, &auth_server_url).await?;

    let authorization_endpoint = validate_mcp_service_url(&asm.authorization_endpoint, policy)?;
    let token_endpoint = validate_mcp_service_url(&asm.token_endpoint, policy)?;

    // Decide CIMD / public client vs DCR before touching any pending callback listener.
    let cimd_supported = asm.client_id_metadata_document_supported == Some(true);
    let has_registration_endpoint = asm
        .registration_endpoint
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());

    enum RegistrationPlan {
        Cimd { client_id: String },
        Dcr { registration_endpoint: Url },
    }

    let registration_plan = if let Some(ref cid) = effective_client_id {
        if explicit_req_client_id.is_some() || cimd_supported || !has_registration_endpoint {
            let validated = validate_cimd_client_id_with_policy(cid, policy)?;
            RegistrationPlan::Cimd {
                client_id: validated,
            }
        } else {
            let reg_raw = asm.registration_endpoint.as_deref().unwrap_or("");
            let reg_url = validate_mcp_service_url(reg_raw, policy)?;
            RegistrationPlan::Dcr {
                registration_endpoint: reg_url,
            }
        }
    } else if has_registration_endpoint {
        let reg_raw = asm.registration_endpoint.as_deref().unwrap_or("");
        let reg_url = validate_mcp_service_url(reg_raw, policy)?;
        RegistrationPlan::Dcr {
            registration_endpoint: reg_url,
        }
    } else {
        return Err(McpApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "oauth_client_id_required",
            "OAuth authorization server does not provide registration_endpoint and supports CIMD; \
             pass client_id in POST /mcp/connect or set ANTIDEBOT_OAUTH_CLIENT_ID / ANTIDEBOT_PUBLIC_BASE_URL",
        ));
    };

    // If CIMD came from env (`ANTIDEBOT_OAUTH_CLIENT_ID`) rather than `req.client_id`,
    // fetch the external CIMD metadata now that we confirmed CIMD mode is selected.
    if let RegistrationPlan::Cimd { ref client_id } = registration_plan {
        if explicit_redirect.is_none()
            && !attempted_external_cimd_fetch
            && is_cimd_metadata_url(client_id, policy)
            && !is_own_cimd_client_id(client_id, policy)
        {
            match fetch_external_cimd(&proxy, client_id, &discovery_ua).await {
                Ok(meta) => fetched_cimd = Some(meta),
                Err(err) => {
                    if has_fallback_callback_config {
                        tracing::warn!(
                            profile_id = %profile_id,
                            error = %err.message,
                            "external CIMD fetch failed; falling back to caller callback_ports/callback_path"
                        );
                    } else {
                        return Err(err);
                    }
                }
            }
        }
    }

    let resolved_user_agent = resolve_mcp_user_agent(
        explicit_user_agent.as_deref(),
        fetched_cimd
            .as_ref()
            .and_then(|m| m.client_name.as_deref())
            .or(req.client_name.as_deref()),
        Some(&policy.oauth_client_name),
    );

    enum CallbackBindPlan {
        Fixed(Vec<ParsedLoopbackRedirect>),
        Dynamic { host: String, path: String },
    }

    let callback_bind_plan = if let Some(parsed) = explicit_redirect {
        if parsed.port.is_some() {
            CallbackBindPlan::Fixed(vec![parsed])
        } else {
            CallbackBindPlan::Dynamic {
                host: parsed.host,
                path: parsed.path,
            }
        }
    } else if let Some(ref cimd_meta) = fetched_cimd {
        let (fixed_candidates, portless_candidate) =
            select_loopback_redirect_candidates(&cimd_meta.redirect_uris);
        if !fixed_candidates.is_empty() {
            CallbackBindPlan::Fixed(fixed_candidates)
        } else if let Some(portless) = portless_candidate {
            CallbackBindPlan::Dynamic {
                host: portless.host,
                path: portless.path,
            }
        } else if has_fallback_callback_config {
            CallbackBindPlan::Dynamic {
                host: "127.0.0.1".to_owned(),
                path: explicit_callback_path
                    .clone()
                    .unwrap_or_else(|| "/callback".to_owned()),
            }
        } else {
            return Err(McpApiError::new(
                StatusCode::BAD_GATEWAY,
                "cimd_fetch_failed",
                "external CIMD metadata contains no loopback redirect_uris",
            ));
        }
    } else {
        CallbackBindPlan::Dynamic {
            host: "127.0.0.1".to_owned(),
            path: explicit_callback_path
                .clone()
                .unwrap_or_else(|| "/callback".to_owned()),
        }
    };

    // RFC 8707 resource parameter: Protected Resource metadata `resource` or fallback to `mcp_url`.
    let resource_url = prm
        .resource
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| mcp_url_str.clone());

    // Only request explicit `req.scopes` or `protected_resource.scopes_supported`; never inflate
    // with unrelated scopes advertised by the authorization server.
    let resolved_scopes = req
        .scopes
        .and_then(ScopesInput::into_scope_string)
        .or_else(|| {
            let joined = prm
                .scopes_supported
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            (!joined.is_empty()).then_some(joined)
        });

    let expected_issuer = asm
        .issuer
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let iss_parameter_supported = asm.authorization_response_iss_parameter_supported == Some(true);

    // 3. Cancel any previous pending callback listener and bind the required loopback listener.
    let cancelled_prev = state.mcp.cancel_pending_flow(profile_id).await;
    let (listener, redirect_uri, callback_path) = match callback_bind_plan {
        CallbackBindPlan::Fixed(candidates) => {
            bind_fixed_callback_candidates(&candidates, cancelled_prev).await?
        }
        CallbackBindPlan::Dynamic { host, path } => {
            let (listener, local_port) =
                bind_callback_listener(req.callback_ports.as_deref()).await?;
            let uri = format!("http://{host}:{local_port}{path}");
            (listener, uri, path)
        }
    };

    // 4. Execute chosen registration strategy (CIMD public client vs RFC 7591 DCR).
    let (client_id, client_secret, registration_mode, stored_registration_endpoint) =
        match registration_plan {
            RegistrationPlan::Cimd { client_id } => (client_id, None, "cimd".to_owned(), None),
            RegistrationPlan::Dcr {
                registration_endpoint,
            } => {
                let client_name = req
                    .client_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| policy.oauth_client_name.clone());

                let dcr_client = if resolved_user_agent == discovery_ua {
                    client.clone()
                } else {
                    build_proxied_client(
                        &proxy,
                        OAUTH_HTTP_CONNECT_TIMEOUT,
                        OAUTH_HTTP_REQUEST_TIMEOUT,
                        reqwest::redirect::Policy::limited(5),
                        &resolved_user_agent,
                    )?
                };

                let dcr = register_oauth_client(
                    &dcr_client,
                    &registration_endpoint,
                    &client_name,
                    &redirect_uri,
                )
                .await?;
                (
                    dcr.client_id,
                    dcr.client_secret,
                    "dcr".to_owned(),
                    Some(registration_endpoint.to_string()),
                )
            }
        };

    let client_secret_enc = match client_secret.as_deref() {
        Some(secret) if !secret.is_empty() => Some(crypto.encrypt(secret)?),
        _ => None,
    };

    // 5. Generate PKCE S256 verifier/challenge and cryptographic state.
    let code_verifier = generate_pkce_verifier();
    let code_challenge = pkce_challenge_s256(&code_verifier);
    let oauth_state = generate_oauth_state();

    // 6. Build authorize_url.
    let mut auth_url = authorization_endpoint.clone();
    {
        let mut pairs = auth_url.query_pairs_mut();
        pairs.append_pair("response_type", "code");
        pairs.append_pair("client_id", &client_id);
        pairs.append_pair("redirect_uri", &redirect_uri);
        pairs.append_pair("code_challenge", &code_challenge);
        pairs.append_pair("code_challenge_method", "S256");
        pairs.append_pair("state", &oauth_state);
        pairs.append_pair("resource", &resource_url);
        if let Some(ref scope) = resolved_scopes {
            pairs.append_pair("scope", scope);
        }
    }
    let authorize_url = auth_url.to_string();

    // 7. Persist pending connection in SQLite (preserving an existing gateway_token if present).
    let existing = state.store.get_mcp_connection(profile_id)?;
    let now = Utc::now().timestamp();
    let ttl = policy.oauth_pending_ttl;
    let expires_at = now + ttl.as_secs() as i64;

    let record = McpConnectionRecord {
        profile_id: profile_id.to_owned(),
        mcp_url: mcp_url_str.clone(),
        status: "pending".to_owned(),
        issuer: expected_issuer
            .clone()
            .or_else(|| Some(auth_server_url.to_string())),
        authorization_endpoint: Some(authorization_endpoint.to_string()),
        token_endpoint: Some(token_endpoint.to_string()),
        registration_endpoint: stored_registration_endpoint,
        resource_url: Some(resource_url.clone()),
        scopes: resolved_scopes,
        client_id: Some(client_id.clone()),
        client_secret_enc: client_secret_enc.clone(),
        access_token_enc: None,
        refresh_token_enc: None,
        access_token_expires_at: None,
        gateway_token_enc: existing.as_ref().and_then(|e| e.gateway_token_enc.clone()),
        gateway_token_sha256: existing
            .as_ref()
            .and_then(|e| e.gateway_token_sha256.clone()),
        last_error: None,
        updated_at: now,
        user_agent: Some(resolved_user_agent.clone()),
    };
    state.store.upsert_mcp_connection(&record)?;

    // Register & spawn localhost callback server mounted at exact `callback_path`.
    let flow_id = Uuid::new_v4();
    let cancel = CancellationToken::new();
    {
        let mut map = state.mcp.pending_oauth.write().await;
        map.insert(
            profile_id.to_owned(),
            PendingOAuthHandle {
                flow_id,
                expires_at,
                cancel: cancel.clone(),
            },
        );
    }

    let cb_state = Arc::new(CallbackServerState {
        flow_id,
        profile_id: profile_id.to_owned(),
        expected_state: oauth_state,
        expected_issuer,
        iss_parameter_supported,
        code_verifier,
        redirect_uri: redirect_uri.clone(),
        token_endpoint: token_endpoint.to_string(),
        client_id: client_id.clone(),
        client_secret,
        resource_url: Some(resource_url),
        user_agent: resolved_user_agent.clone(),
        expires_at,
        store: Arc::clone(&state.store),
        crypto,
        pending_oauth: Arc::clone(&state.mcp.pending_oauth),
        cancel: cancel.clone(),
        handled: AtomicBool::new(false),
    });

    spawn_callback_listener(listener, callback_path, cb_state, ttl);

    // 8. Optionally open authorize_url in running Chromium without automation code.
    let opened_in_browser = if req.open_in_browser {
        if let Some(rv) = state.launcher.runtime_view(profile_id).await {
            if let Some(debug_port) = rv.debug_port {
                open_url_via_cdp(debug_port, &authorize_url, true, Duration::from_secs(10))
                    .await
                    .is_ok()
            } else {
                false
            }
        } else {
            false
        }
    } else {
        false
    };

    Ok(McpConnectResponse {
        status: "pending".to_owned(),
        profile_id: profile_id.to_owned(),
        mcp_url: mcp_url_str,
        authorize_url,
        redirect_uri,
        client_id,
        registration_mode,
        user_agent: resolved_user_agent,
        expires_at,
        opened_in_browser,
    })
}

/// Builds the secret-free status view for `GET /api/profiles/{id}/mcp/status`.
pub async fn get_mcp_status(
    state: &BrowserState,
    profile_id: &str,
) -> Result<McpStatusResponse, McpApiError> {
    let _ = state.mcp.require_crypto()?;

    let profile = state
        .store
        .get_profile(profile_id)?
        .ok_or_else(|| McpApiError::profile_not_found(profile_id))?;

    let (proxy_status, proxy_exit_ip) = if profile.proxy.is_none() {
        ("missing".to_owned(), None)
    } else if profile
        .proxy_error
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
    {
        (
            "quarantined".to_owned(),
            profile.last_proxy_check.as_ref().and_then(|c| c.exit_ip.clone()),
        )
    } else {
        let status_label = match profile.last_proxy_check.as_ref().map(|c| c.status) {
            Some(ProxyStatus::Working) => "working",
            Some(ProxyStatus::Unstable) => "unstable",
            Some(ProxyStatus::Failed) => "failed",
            Some(ProxyStatus::Unavailable) => "unavailable",
            None => "configured",
        };
        (
            status_label.to_owned(),
            profile.last_proxy_check.as_ref().and_then(|c| c.exit_ip.clone()),
        )
    };

    let conn = state.store.get_mcp_connection(profile_id)?;
    let pending_expires_at = state.mcp.pending_expires_at(profile_id).await;

    let Some(conn) = conn else {
        return Ok(McpStatusResponse {
            profile_id: profile_id.to_owned(),
            status: "disconnected".to_owned(),
            mcp_url: None,
            access_token_expires_at: None,
            has_refresh_token: false,
            has_gateway_token: false,
            proxy_status,
            proxy_exit_ip,
            last_error: None,
            pending_expires_at: None,
        });
    };

    let effective_status = if proxy_status == "quarantined" {
        "quarantined".to_owned()
    } else {
        conn.status
    };

    let last_error = if proxy_status == "quarantined" && conn.last_error.is_none() {
        profile.proxy_error
    } else {
        conn.last_error
    };

    Ok(McpStatusResponse {
        profile_id: profile_id.to_owned(),
        status: effective_status,
        mcp_url: Some(conn.mcp_url),
        access_token_expires_at: conn.access_token_expires_at,
        has_refresh_token: conn.refresh_token_enc.is_some(),
        has_gateway_token: conn.gateway_token_enc.is_some()
            && conn.gateway_token_sha256.is_some(),
        proxy_status,
        proxy_exit_ip,
        last_error,
        pending_expires_at,
    })
}

/// Rotates the per-profile `gateway_token` (`adb_mcp_<48 hex>`) and returns it once.
///
/// Requires an existing `mcp_connections` row (created by `POST /mcp/connect`); otherwise
/// returns `409 Conflict` (`mcp_not_configured`).
pub async fn rotate_mcp_gateway_token(
    state: &BrowserState,
    profile_id: &str,
) -> Result<McpTokenRotateResponse, McpApiError> {
    let crypto = state.mcp.require_crypto()?;

    if state.store.get_profile(profile_id)?.is_none() {
        return Err(McpApiError::profile_not_found(profile_id));
    }

    if state.store.get_mcp_connection(profile_id)?.is_none() {
        return Err(McpApiError::new(
            StatusCode::CONFLICT,
            "mcp_not_configured",
            "MCP connection is not configured for this profile; call POST /mcp/connect first",
        ));
    }

    let token = generate_gateway_token();
    let enc = crypto.encrypt(&token)?;
    let hash = sha256_hex(&token);

    state
        .store
        .update_mcp_gateway_token(profile_id, &enc, &hash)?;

    Ok(McpTokenRotateResponse {
        profile_id: profile_id.to_owned(),
        gateway_token: token,
    })
}

/// Cancels any active OAuth callback listener and wipes all stored OAuth/DCR/gateway credentials
/// for `profile_id`.
pub async fn disconnect_mcp(
    state: &BrowserState,
    profile_id: &str,
) -> Result<McpDisconnectResponse, McpApiError> {
    let _ = state.mcp.require_crypto()?;

    if state.store.get_profile(profile_id)?.is_none() {
        return Err(McpApiError::profile_not_found(profile_id));
    }

    state.mcp.cancel_pending(profile_id).await;
    state.mcp.remove_profile_locks(profile_id);
    let _ = state.store.delete_mcp_connection(profile_id)?;

    Ok(McpDisconnectResponse {
        profile_id: profile_id.to_owned(),
        disconnected: true,
    })
}

// ============================================================================
// Discovery & Registration HTTP Helpers (100% through profile proxy)
// ============================================================================

async fn discover_protected_resource(
    client: &reqwest::Client,
    mcp_url: &Url,
) -> Result<ProtectedResourceMetadata, McpApiError> {
    let origin = origin_string(mcp_url);
    let path = mcp_url.path().trim_end_matches('/');

    let mut candidates = Vec::new();
    if !path.is_empty() {
        candidates.push(format!("{origin}/.well-known/oauth-protected-resource{path}"));
    }
    candidates.push(format!("{origin}/.well-known/oauth-protected-resource"));

    let mut last_status = None;
    for candidate in candidates {
        let resp = client
            .get(&candidate)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(map_reqwest_proxy_error)?;

        if resp.status().is_success() {
            if let Ok(meta) = resp.json::<ProtectedResourceMetadata>().await {
                if !meta.authorization_servers.is_empty() {
                    return Ok(meta);
                }
            }
        } else {
            last_status = Some(resp.status().as_u16());
        }
    }

    Err(McpApiError::new(
        StatusCode::BAD_GATEWAY,
        "oauth_discovery_failed",
        format!(
            "failed to discover OAuth protected resource metadata (last status: {:?})",
            last_status
        ),
    ))
}

async fn discover_authorization_server(
    client: &reqwest::Client,
    auth_server_url: &Url,
) -> Result<AuthorizationServerMetadata, McpApiError> {
    let origin = origin_string(auth_server_url);
    let path = auth_server_url.path().trim_end_matches('/');

    let mut candidates = Vec::new();
    if !path.is_empty() {
        candidates.push(format!("{origin}/.well-known/oauth-authorization-server{path}"));
    }
    candidates.push(format!("{origin}/.well-known/oauth-authorization-server"));
    if !path.is_empty() {
        candidates.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    candidates.push(format!("{origin}/.well-known/openid-configuration"));

    let mut last_status = None;
    for candidate in candidates {
        let resp = client
            .get(&candidate)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(map_reqwest_proxy_error)?;

        if resp.status().is_success() {
            if let Ok(meta) = resp.json::<AuthorizationServerMetadata>().await {
                return Ok(meta);
            }
        } else {
            last_status = Some(resp.status().as_u16());
        }
    }

    Err(McpApiError::new(
        StatusCode::BAD_GATEWAY,
        "oauth_discovery_failed",
        format!(
            "failed to discover OAuth authorization server metadata (last status: {:?})",
            last_status
        ),
    ))
}

async fn register_oauth_client(
    client: &reqwest::Client,
    registration_endpoint: &Url,
    client_name: &str,
    redirect_uri: &str,
) -> Result<DynamicClientRegistrationResponse, McpApiError> {
    let payload = json!({
        "client_name": client_name,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none"
    });

    let resp = client
        .post(registration_endpoint.as_str())
        .header(reqwest::header::ACCEPT, "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(map_reqwest_proxy_error)?;

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        return Err(McpApiError::new(
            StatusCode::BAD_GATEWAY,
            "oauth_registration_failed",
            format!("dynamic client registration failed with HTTP {code}"),
        ));
    }

    let dcr: DynamicClientRegistrationResponse = resp.json().await.map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_GATEWAY,
            "oauth_registration_failed",
            "invalid JSON returned by dynamic client registration endpoint",
        )
    })?;

    if dcr.client_id.trim().is_empty() {
        return Err(McpApiError::new(
            StatusCode::BAD_GATEWAY,
            "oauth_registration_failed",
            "dynamic client registration returned empty client_id",
        ));
    }

    Ok(dcr)
}

// ============================================================================
// Ephemeral Localhost OAuth Callback Listener
// ============================================================================

struct CallbackServerState {
    flow_id: Uuid,
    profile_id: String,
    expected_state: String,
    expected_issuer: Option<String>,
    iss_parameter_supported: bool,
    code_verifier: String,
    redirect_uri: String,
    token_endpoint: String,
    client_id: String,
    client_secret: Option<String>,
    resource_url: Option<String>,
    user_agent: String,
    expires_at: i64,
    store: Arc<Store>,
    crypto: McpCrypto,
    pending_oauth: Arc<RwLock<HashMap<String, PendingOAuthHandle>>>,
    cancel: CancellationToken,
    handled: AtomicBool,
}

#[derive(Debug, Deserialize)]
struct CallbackQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    iss: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

fn spawn_callback_listener(
    listener: TcpListener,
    callback_path: String,
    cb_state: Arc<CallbackServerState>,
    ttl: Duration,
) {
    let cancel = cb_state.cancel.clone();
    let timeout_state = Arc::clone(&cb_state);
    let timeout_cancel = cancel.clone();

    // TTL watchdog: tears down the listener if authorization doesn't complete in time.
    tokio::spawn(async move {
        tokio::select! {
            _ = timeout_cancel.cancelled() => {}
            _ = tokio::time::sleep(ttl) => {
                let removed_same = {
                    let mut map = timeout_state.pending_oauth.write().await;
                    if map.get(&timeout_state.profile_id).is_some_and(|h| h.flow_id == timeout_state.flow_id) {
                        map.remove(&timeout_state.profile_id);
                        true
                    } else {
                        false
                    }
                };
                if removed_same {
                    if let Ok(Some(conn)) = timeout_state.store.get_mcp_connection(&timeout_state.profile_id) {
                        if conn.status == "pending" {
                            let _ = timeout_state.store.update_mcp_status(
                                &timeout_state.profile_id,
                                "error",
                                Some("OAuth authorization timed out"),
                            );
                        }
                    }
                }
                timeout_cancel.cancel();
            }
        }
    });

    let app = Router::new()
        .route(&callback_path, get(handle_oauth_callback))
        .with_state(cb_state);

    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                cancel.cancelled().await;
            })
            .await;
    });
}

fn html_page(status: StatusCode, title: &str, body: &str) -> Response {
    let page = format!(
        "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><title>{title}</title></head>\
         <body style=\"font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;\">\
         <h2>{title}</h2><p>{body}</p></body></html>"
    );
    (status, Html(page)).into_response()
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

async fn finish_pending_flow(state: &CallbackServerState) {
    {
        let mut map = state.pending_oauth.write().await;
        if map
            .get(&state.profile_id)
            .is_some_and(|h| h.flow_id == state.flow_id)
        {
            map.remove(&state.profile_id);
        }
    }
    let cancel = state.cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        cancel.cancel();
    });
}

async fn handle_oauth_callback(
    State(state): State<Arc<CallbackServerState>>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    if Utc::now().timestamp() > state.expires_at {
        let _ = state.store.update_mcp_status(
            &state.profile_id,
            "error",
            Some("OAuth callback expired"),
        );
        finish_pending_flow(&state).await;
        return html_page(
            StatusCode::BAD_REQUEST,
            "Время авторизации истекло",
            "Сессия OAuth истекла. Запустите подключение заново.",
        );
    }

    let provided_state = query.state.as_deref().unwrap_or("");
    if !ct_eq_str(provided_state, &state.expected_state) {
        return html_page(
            StatusCode::BAD_REQUEST,
            "Ошибка проверки state",
            "Неверный параметр state OAuth. Попробуйте запустить подключение заново.",
        );
    }

    if state.handled.swap(true, Ordering::SeqCst) {
        return html_page(
            StatusCode::OK,
            "Авторизация уже обработана",
            "Готово! MCP подключён. Эту вкладку и браузер можно закрыть.",
        );
    }

    // RFC 9207 issuer verification when `iss` is present in the authorization response.
    if let Some(ref provided_iss) = query.iss {
        if let Some(ref expected_iss) = state.expected_issuer {
            if provided_iss != expected_iss {
                let _ = state.store.update_mcp_status(
                    &state.profile_id,
                    "error",
                    Some("OAuth issuer mismatch"),
                );
                finish_pending_flow(&state).await;
                return html_page(
                    StatusCode::BAD_REQUEST,
                    "Ошибка проверки issuer",
                    "Несовпадение параметра iss (OAuth issuer mismatch). Запустите подключение заново.",
                );
            }
        }
    } else if state.iss_parameter_supported
        && state.expected_issuer.is_some()
        && query.error.is_none()
    {
        tracing::warn!(
            profile_id = %state.profile_id,
            "authorization server advertised authorization_response_iss_parameter_supported=true, but callback omitted iss"
        );
    }

    if let Some(ref err_code) = query.error {
        let detail = match query.error_description.as_deref() {
            Some(desc) if !desc.trim().is_empty() => format!("{err_code}: {desc}"),
            _ => err_code.clone(),
        };
        let _ = state
            .store
            .update_mcp_status(&state.profile_id, "error", Some(&detail));
        finish_pending_flow(&state).await;
        return html_page(
            StatusCode::BAD_REQUEST,
            "Ошибка OAuth-авторизации",
            &format!("Сервер вернул ошибку: {}", escape_html(&detail)),
        );
    }

    let Some(code) = query.code.as_deref().filter(|c| !c.trim().is_empty()) else {
        let _ = state.store.update_mcp_status(
            &state.profile_id,
            "error",
            Some("OAuth callback missing authorization code"),
        );
        finish_pending_flow(&state).await;
        return html_page(
            StatusCode::BAD_REQUEST,
            "Нет кода авторизации",
            "В ответе OAuth отсутствует параметр code.",
        );
    };

    // Re-load profile to enforce fail-closed proxy state right at token exchange time.
    let proxy: ProxySpec = match state.store.get_profile(&state.profile_id) {
        Ok(Some(profile)) => match require_profile_proxy(&profile) {
            Ok(p) => p,
            Err(err) => {
                let _ = state.store.update_mcp_status(
                    &state.profile_id,
                    "error",
                    Some(&err.to_string()),
                );
                finish_pending_flow(&state).await;
                return html_page(
                    StatusCode::CONFLICT,
                    "Прокси профиля недоступен",
                    &escape_html(&err.to_string()),
                );
            }
        },
        _ => {
            finish_pending_flow(&state).await;
            return html_page(
                StatusCode::NOT_FOUND,
                "Профиль не найден",
                "Профиль был удалён во время авторизации.",
            );
        }
    };

    let client = match build_proxied_client(
        &proxy,
        OAUTH_HTTP_CONNECT_TIMEOUT,
        OAUTH_HTTP_REQUEST_TIMEOUT,
        reqwest::redirect::Policy::none(),
        &state.user_agent,
    ) {
        Ok(c) => c,
        Err(err) => {
            let _ = state.store.update_mcp_status(
                &state.profile_id,
                "error",
                Some(&err.to_string()),
            );
            finish_pending_flow(&state).await;
            return html_page(
                StatusCode::SERVICE_UNAVAILABLE,
                "Ошибка прокси",
                &escape_html(&err.to_string()),
            );
        }
    };

    // Exchange authorization code + PKCE verifier strictly via the profile's ISP proxy.
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", &state.redirect_uri),
        ("client_id", &state.client_id),
        ("code_verifier", &state.code_verifier),
    ];
    if let Some(ref secret) = state.client_secret {
        if !secret.is_empty() {
            form.push(("client_secret", secret));
        }
    }
    if let Some(ref resource) = state.resource_url {
        form.push(("resource", resource));
    }

    let token_resp = match client
        .post(&state.token_endpoint)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&form)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            let mapped = map_reqwest_proxy_error(err);
            let _ = state.store.update_mcp_status(
                &state.profile_id,
                "error",
                Some(&mapped.to_string()),
            );
            finish_pending_flow(&state).await;
            return html_page(
                StatusCode::SERVICE_UNAVAILABLE,
                "Ошибка обмена кода через прокси",
                &escape_html(&mapped.to_string()),
            );
        }
    };

    if !token_resp.status().is_success() {
        let msg = format!("token exchange failed with HTTP {}", token_resp.status().as_u16());
        let _ = state
            .store
            .update_mcp_status(&state.profile_id, "error", Some(&msg));
        finish_pending_flow(&state).await;
        return html_page(
            StatusCode::BAD_GATEWAY,
            "Ошибка обмена кода на токены",
            &escape_html(&msg),
        );
    }

    let tokens: OAuthTokenResponse = match token_resp.json::<OAuthTokenResponse>().await {
        Ok(t) if !t.access_token.trim().is_empty() => t,
        _ => {
            let msg = "token endpoint returned invalid JSON or empty access_token";
            let _ = state
                .store
                .update_mcp_status(&state.profile_id, "error", Some(msg));
            finish_pending_flow(&state).await;
            return html_page(
                StatusCode::BAD_GATEWAY,
                "Некорректный ответ токенов",
                msg,
            );
        }
    };

    let access_enc = match state.crypto.encrypt(&tokens.access_token) {
        Ok(v) => v,
        Err(err) => {
            let _ = state.store.update_mcp_status(
                &state.profile_id,
                "error",
                Some(&err.to_string()),
            );
            finish_pending_flow(&state).await;
            return html_page(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Ошибка шифрования токенов",
                "Не удалось зашифровать OAuth-токены.",
            );
        }
    };

    let refresh_enc = match tokens.refresh_token.as_deref().filter(|s| !s.is_empty()) {
        Some(rt) => match state.crypto.encrypt(rt) {
            Ok(v) => Some(v),
            Err(err) => {
                let _ = state.store.update_mcp_status(
                    &state.profile_id,
                    "error",
                    Some(&err.to_string()),
                );
                finish_pending_flow(&state).await;
                return html_page(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Ошибка шифрования токенов",
                    "Не удалось зашифровать refresh_token.",
                );
            }
        },
        None => None,
    };

    let expires_at = tokens
        .expires_in
        .map(|secs| Utc::now().timestamp() + secs.max(0));

    // Issue an initial per-profile gateway_token if none exists yet.
    let existing = state.store.get_mcp_connection(&state.profile_id).ok().flatten();
    let (gw_enc, gw_hash) = if existing
        .as_ref()
        .is_some_and(|e| e.gateway_token_enc.is_some() && e.gateway_token_sha256.is_some())
    {
        (None, None)
    } else {
        let gw_token = generate_gateway_token();
        match state.crypto.encrypt(&gw_token) {
            Ok(enc) => (Some(enc), Some(sha256_hex(&gw_token))),
            Err(_) => (None, None),
        }
    };

    if let Err(err) = state.store.update_mcp_tokens(
        &state.profile_id,
        &access_enc,
        refresh_enc.as_deref(),
        expires_at,
        gw_enc.as_deref(),
        gw_hash.as_deref(),
        "connected",
        None,
    ) {
        let _ = state
            .store
            .update_mcp_status(&state.profile_id, "error", Some(&err.to_string()));
        finish_pending_flow(&state).await;
        return html_page(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Ошибка сохранения токенов",
            "Не удалось сохранить OAuth-токены в базу данных.",
        );
    }

    finish_pending_flow(&state).await;
    html_page(
        StatusCode::OK,
        "MCP подключён",
        "Готово! MCP подключён. Эту вкладку и браузер можно закрыть.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_cimd_client_id_enforces_https_and_path() {
        assert_eq!(
            validate_cimd_client_id("https://client.example.com/oauth/client-metadata.json")
                .unwrap(),
            "https://client.example.com/oauth/client-metadata.json"
        );
        assert_eq!(
            validate_cimd_client_id("  pre-registered-client-42  ").unwrap(),
            "pre-registered-client-42"
        );

        let err_http = validate_cimd_client_id("http://example.com/client.json").unwrap_err();
        assert_eq!(err_http.status, StatusCode::BAD_REQUEST);
        assert_eq!(err_http.code, "invalid_client_id");

        let err_root = validate_cimd_client_id("https://example.com").unwrap_err();
        assert_eq!(err_root.status, StatusCode::BAD_REQUEST);
        assert_eq!(err_root.code, "invalid_client_id");

        let err_slash = validate_cimd_client_id("https://example.com/").unwrap_err();
        assert_eq!(err_slash.status, StatusCode::BAD_REQUEST);
        assert_eq!(err_slash.code, "invalid_client_id");

        let err_scheme = validate_cimd_client_id("ftp://example.com/client.json").unwrap_err();
        assert_eq!(err_scheme.status, StatusCode::BAD_REQUEST);
        assert_eq!(err_scheme.code, "invalid_client_id");

        let err_empty = validate_cimd_client_id("   ").unwrap_err();
        assert_eq!(err_empty.status, StatusCode::BAD_REQUEST);
        assert_eq!(err_empty.code, "invalid_client_id");
    }

    #[test]
    fn build_oauth_client_metadata_validates_config_and_structure() {
        let mut policy = McpPolicy::default();
        policy.public_base_url = None;
        let err = build_oauth_client_metadata(&policy).unwrap_err();
        assert_eq!(err.status, StatusCode::NOT_FOUND);
        assert_eq!(err.code, "oauth_public_base_url_not_configured");

        policy.public_base_url = Some("https://browser.example.com/".to_owned());
        policy.oauth_client_name = "Claude".to_owned();
        let doc = build_oauth_client_metadata(&policy).unwrap();
        assert_eq!(
            doc["client_id"],
            "https://browser.example.com/api/oauth/client-metadata.json"
        );
        assert_eq!(doc["client_name"], "Claude");
        assert_eq!(doc["client_uri"], "https://browser.example.com");
        assert_eq!(doc["token_endpoint_auth_method"], "none");
        assert_eq!(doc["grant_types"], json!(["authorization_code", "refresh_token"]));
        assert_eq!(doc["response_types"], json!(["code"]));

        let uris = doc["redirect_uris"].as_array().unwrap();
        assert_eq!(uris.len(), 11);
        assert_eq!(uris[0], "http://127.0.0.1/callback");
        for (idx, port) in (DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END)
            .enumerate()
        {
            assert_eq!(uris[idx + 1], format!("http://127.0.0.1:{port}/callback"));
        }
    }

    #[tokio::test]
    async fn bind_callback_listener_uses_preferred_or_default_range_and_falls_back() {
        // 1. Default range 41901..=41910
        let (l1, p1) = bind_callback_listener(None).await.unwrap();
        assert!((DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END).contains(&p1));

        // 2. Explicit preferred ports skip busy port and bind next available
        let blocker = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let busy_port = blocker.local_addr().unwrap().port();
        let probe = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let free_port = probe.local_addr().unwrap().port();
        drop(probe);

        let (l2, p2) = bind_callback_listener(Some(&[busy_port, free_port]))
            .await
            .unwrap();
        assert_eq!(p2, free_port);

        // 3. When all preferred ports are busy, falls back to ephemeral port
        let (l3, p3) = bind_callback_listener(Some(&[busy_port, free_port]))
            .await
            .unwrap();
        assert_ne!(p3, busy_port);
        assert_ne!(p3, free_port);
        assert!(p3 > 0);

        drop((l1, l2, l3, blocker));
    }

    #[test]
    fn select_loopback_redirect_and_universal_user_agent_derivation() {
        // 1. Fixed 127.0.0.1:<port> with root path "/"
        let root_fixed_doc: ExternalCimdMetadata = serde_json::from_value(json!({
            "client_id": "https://client-a.example/oauth/client-metadata.json",
            "client_name": "Visual Studio Code",
            "redirect_uris": [
                "http://127.0.0.1:33418/",
                "https://client-a.example/redirect"
            ]
        }))
        .unwrap();
        let best_a = select_best_loopback_redirect_uri(&root_fixed_doc.redirect_uris).unwrap();
        assert_eq!(best_a.host, "127.0.0.1");
        assert_eq!(best_a.port, Some(33418));
        assert_eq!(best_a.path, "/");
        assert_eq!(best_a.format_with_port(33418), "http://127.0.0.1:33418/");
        assert_eq!(
            resolve_mcp_user_agent(None, root_fixed_doc.client_name.as_deref(), Some("Claude")),
            "Visual Studio Code/1.0"
        );

        // 2. Fixed 127.0.0.1:<port>/callback must win over localhost:<port>/callback listed earlier
        let custom_scheme_and_fixed_doc: ExternalCimdMetadata = serde_json::from_value(json!({
            "client_id": "https://client-b.example/oauth/mcp-client.json",
            "client_name": "Cursor",
            "redirect_uris": [
                "myapp://oauth/callback",
                "http://localhost:8787/callback",
                "http://127.0.0.1:8787/callback"
            ]
        }))
        .unwrap();
        let best_b =
            select_best_loopback_redirect_uri(&custom_scheme_and_fixed_doc.redirect_uris).unwrap();
        assert_eq!(best_b.host, "127.0.0.1");
        assert_eq!(best_b.port, Some(8787));
        assert_eq!(best_b.path, "/callback");
        assert_eq!(best_b.format_with_port(8787), "http://127.0.0.1:8787/callback");
        assert_eq!(
            resolve_mcp_user_agent(
                None,
                custom_scheme_and_fixed_doc.client_name.as_deref(),
                Some("Claude"),
            ),
            "Cursor/1.0"
        );

        // 3. Portless loopback -> 127.0.0.1 wins over localhost, port = None (uses callback_ports / 41901..=41910)
        let portless_doc: ExternalCimdMetadata = serde_json::from_value(json!({
            "client_id": "https://client-c.example/oauth/metadata",
            "client_name": "Claude Code",
            "redirect_uris": [
                "http://localhost/callback",
                "http://127.0.0.1/callback"
            ]
        }))
        .unwrap();
        let best_c = select_best_loopback_redirect_uri(&portless_doc.redirect_uris).unwrap();
        assert_eq!(best_c.host, "127.0.0.1");
        assert_eq!(best_c.port, None);
        assert_eq!(best_c.path, "/callback");
        assert_eq!(
            resolve_mcp_user_agent(None, portless_doc.client_name.as_deref(), Some("Claude")),
            "Claude Code/1.0"
        );

        // 4. Localhost-only fixed port preserves `localhost` in redirect_uri
        let localhost_only = select_best_loopback_redirect_uri(&[
            "https://app.example/redirect".to_owned(),
            "http://localhost:9123/oauth/cb".to_owned(),
        ])
        .unwrap();
        assert_eq!(localhost_only.host, "localhost");
        assert_eq!(localhost_only.port, Some(9123));
        assert_eq!(localhost_only.path, "/oauth/cb");
        assert_eq!(
            localhost_only.format_with_port(9123),
            "http://localhost:9123/oauth/cb"
        );

        // 5. Arbitrary client_name, ASCII sanitization, explicit override, and policy default fallback
        assert_eq!(
            resolve_mcp_user_agent(None, Some("Acme Studio"), Some("Claude")),
            "Acme Studio/1.0"
        );
        assert_eq!(
            resolve_mcp_user_agent(None, Some("  Acme\r\nStudio\t— β  "), Some("Claude")),
            "Acme Studio/1.0"
        );
        assert_eq!(
            resolve_mcp_user_agent(
                Some("CustomClient/3.0"),
                Some("Visual Studio Code"),
                Some("Claude"),
            ),
            "CustomClient/3.0"
        );
        assert_eq!(
            resolve_mcp_user_agent(None, Some("🚀"), Some("DesktopClient")),
            "DesktopClient/1.0"
        );
        assert_eq!(
            resolve_mcp_user_agent(None, None, Some("Claude")),
            "Claude/1.0"
        );
        assert_eq!(resolve_mcp_user_agent(None, None, None), MCP_CLIENT_USER_AGENT);
    }

    #[test]
    fn validate_loopback_redirect_uri_and_user_agent_reject_invalid_inputs() {
        let ok_root = validate_loopback_redirect_uri("http://127.0.0.1:33418/").unwrap();
        assert_eq!(ok_root.host, "127.0.0.1");
        assert_eq!(ok_root.port, Some(33418));
        assert_eq!(ok_root.path, "/");

        let ok_lh = validate_loopback_redirect_uri("http://localhost:8787/callback").unwrap();
        assert_eq!(ok_lh.host, "localhost");
        assert_eq!(ok_lh.port, Some(8787));
        assert_eq!(ok_lh.path, "/callback");

        let ok_portless = validate_loopback_redirect_uri("http://127.0.0.1/callback").unwrap();
        assert_eq!(ok_portless.port, None);
        assert_eq!(ok_portless.path, "/callback");

        for bad in [
            "",
            "   ",
            "https://evil.com/",
            "https://127.0.0.1:33418/",
            "http://evil.com:33418/callback",
            "http://127.0.0.2:33418/",
            "http://0.0.0.0:33418/",
            "http://[::1]:33418/",
            "http://127.0.0.1:0/callback",
            "http://127.0.0.1:33418/?foo=bar",
            "http://127.0.0.1:33418/#frag",
            "http://user:pass@127.0.0.1:33418/",
            "http://127.0.0.1:33418/{wildcard}",
        ] {
            let err = validate_loopback_redirect_uri(bad).unwrap_err();
            assert_eq!(
                err.status,
                StatusCode::BAD_REQUEST,
                "expected 400 for redirect_uri '{bad}'"
            );
            assert_eq!(
                err.code, "invalid_redirect_uri",
                "expected invalid_redirect_uri for '{bad}'"
            );
        }

        assert_eq!(
            validate_explicit_user_agent("  Visual Studio Code/1.100.0  ").unwrap(),
            "Visual Studio Code/1.100.0"
        );
        for bad_ua in ["", "   ", "Bad\r\nHeader: 1"] {
            let err = validate_explicit_user_agent(bad_ua).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert_eq!(err.code, "invalid_user_agent");
        }
    }
}
