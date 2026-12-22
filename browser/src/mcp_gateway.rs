//! Streamable HTTP MCP reverse proxy, single-flight OAuth token refresh,
//! and SSRF-hardened proxied media fetcher/uploader (`POST /api/profiles/{id}/mcp/fetch-media`,
//! `POST /api/profiles/{id}/mcp/upload-media`).

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::body::{Body, BodyDataStream, Bytes};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use futures_util::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::OwnedMutexGuard;
use url::{Host, Url};

use crate::api_browser::BrowserState;
use crate::mcp_oauth::{resolve_mcp_user_agent, McpApiError, McpPolicy, OAuthTokenResponse};
use crate::mcp_proxy::{
    build_proxied_client, build_proxied_streaming_client, map_reqwest_proxy_error,
    require_profile_proxy, MEDIA_BROWSER_USER_AGENT,
};
use crate::models::ProxySpec;
use crate::proxy::ip::parse_ipv4_lenient;
use crate::store::McpConnectionRecord;

const REFRESH_LEAD_SECS: i64 = 60;
const REFRESH_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REFRESH_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const UPLOAD_REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
const UPLOAD_BODY_PREVIEW_MAX_BYTES: usize = 2048;
/// Maximum buffered POST body size for MCP JSON-RPC requests (enables 1-shot 401 refresh retry).
pub const MCP_POST_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_MEDIA_REDIRECTS: usize = 5;

/// Strict outbound request header allowlist for `POST` / `GET` / `DELETE /api/profiles/{id}/mcp`.
///
/// Only these headers (plus `Last-Event-ID` on `GET`, our injected OAuth `Authorization`,
/// and our neutral `User-Agent`) are ever sent upstream. All client/proxy headers such as
/// `X-Forwarded-*`, `X-Real-IP`, `Forwarded`, `Via`, `Cookie`, `Origin`, `Referer`, and the
/// incoming gateway `Authorization` are strictly stripped.
const FORWARD_REQUEST_HEADERS_COMMON: &[&str] = &[
    "content-type",
    "accept",
    "mcp-session-id",
    "mcp-protocol-version",
];

const FORWARD_REQUEST_HEADERS_GET_ONLY: &[&str] = &["last-event-id"];

const FORWARD_RESPONSE_HEADERS: &[&str] = &[
    "mcp-session-id",
    "content-type",
    "mcp-protocol-version",
    "cache-control",
    "retry-after",
    "last-event-id",
];

/// Request body for `POST /api/profiles/{id}/mcp/fetch-media`.
#[derive(Debug, Clone, Deserialize)]
pub struct FetchMediaRequest {
    pub url: String,
    #[serde(default)]
    pub use_oauth: bool,
}

/// JSON response returned by `POST /api/profiles/{id}/mcp/upload-media` on upstream `2xx`.
#[derive(Debug, Clone, Serialize)]
pub struct UploadMediaResponse {
    pub ok: bool,
    pub status: u16,
    pub bytes_uploaded: u64,
    pub etag: Option<String>,
    pub content_type: Option<String>,
    pub body_preview: Option<String>,
}

// ============================================================================
// Single-Flight OAuth Token Refresh
// ============================================================================

fn effective_connection_user_agent(conn: &McpConnectionRecord, policy: &McpPolicy) -> String {
    resolve_mcp_user_agent(
        conn.user_agent.as_deref(),
        None,
        Some(&policy.oauth_client_name),
    )
}

/// Returns `(mcp_url, access_token, user_agent)` for `profile_id`.
///
/// Uses a per-profile async mutex (`single-flight`) so concurrent requests observing an
/// expired token or upstream `401` issue at most **one** `grant_type=refresh_token` request
/// strictly through the profile's ISP proxy.
pub async fn ensure_fresh_access_token(
    state: &BrowserState,
    profile_id: &str,
    proxy: &ProxySpec,
    force_refresh: bool,
    stale_token: Option<&str>,
) -> Result<(String, String, String), McpApiError> {
    let crypto = state.mcp.require_crypto()?;
    let now = Utc::now().timestamp();

    // Fast path when token is valid and not within the 60s proactive refresh window.
    if !force_refresh {
        let conn = state
            .store
            .get_mcp_connection(profile_id)?
            .ok_or_else(|| {
                McpApiError::new(
                    StatusCode::CONFLICT,
                    "mcp_not_connected",
                    "MCP connection is not configured for this profile",
                )
            })?;
        if conn.status != "connected" {
            return Err(McpApiError::new(
                StatusCode::CONFLICT,
                "mcp_not_connected",
                format!("MCP connection is in status '{}', expected 'connected'", conn.status),
            ));
        }
        let access_enc = conn.access_token_enc.as_deref().ok_or_else(|| {
            McpApiError::new(
                StatusCode::CONFLICT,
                "mcp_not_connected",
                "MCP connection has no access token",
            )
        })?;
        let still_fresh = conn
            .access_token_expires_at
            .map(|exp| exp > now + REFRESH_LEAD_SECS)
            .unwrap_or(true);
        if still_fresh {
            let token = crypto.decrypt(access_enc)?;
            let user_agent = effective_connection_user_agent(&conn, state.mcp.policy());
            return Ok((conn.mcp_url, token, user_agent));
        }
    }

    // Slow path: serialize refresh per profile via single-flight mutex.
    let lock = state.mcp.refresh_lock_for(profile_id);
    let _guard = lock.lock().await;

    let conn = state
        .store
        .get_mcp_connection(profile_id)?
        .ok_or_else(|| {
            McpApiError::new(
                StatusCode::CONFLICT,
                "mcp_not_connected",
                "MCP connection is not configured for this profile",
            )
        })?;

    if conn.status != "connected" {
        return Err(McpApiError::new(
            StatusCode::CONFLICT,
            "mcp_not_connected",
            format!("MCP connection is in status '{}', expected 'connected'", conn.status),
        ));
    }

    let current_access_enc = conn.access_token_enc.as_deref().ok_or_else(|| {
        McpApiError::new(
            StatusCode::CONFLICT,
            "mcp_not_connected",
            "MCP connection has no access token",
        )
    })?;
    let current_access = crypto.decrypt(current_access_enc)?;
    let user_agent = effective_connection_user_agent(&conn, state.mcp.policy());

    // Re-check after acquiring the mutex: a sibling task may have already refreshed!
    let now_after_lock = Utc::now().timestamp();
    let already_refreshed = if force_refresh {
        stale_token.is_some_and(|old| old != current_access)
    } else {
        conn.access_token_expires_at
            .map(|exp| exp > now_after_lock + REFRESH_LEAD_SECS)
            .unwrap_or(true)
    };
    if already_refreshed {
        return Ok((conn.mcp_url, current_access, user_agent));
    }

    let refresh_enc = conn.refresh_token_enc.as_deref().ok_or_else(|| {
        let msg = "access token expired and no refresh_token is available";
        let _ = state
            .store
            .update_mcp_status(profile_id, "error", Some(msg));
        McpApiError::new(StatusCode::UNAUTHORIZED, "oauth_refresh_failed", msg)
    })?;
    let token_endpoint = conn.token_endpoint.as_deref().ok_or_else(|| {
        let msg = "missing OAuth token_endpoint for refresh";
        let _ = state
            .store
            .update_mcp_status(profile_id, "error", Some(msg));
        McpApiError::new(StatusCode::BAD_GATEWAY, "oauth_refresh_failed", msg)
    })?;
    let client_id = conn.client_id.as_deref().ok_or_else(|| {
        let msg = "missing OAuth client_id for refresh";
        let _ = state
            .store
            .update_mcp_status(profile_id, "error", Some(msg));
        McpApiError::new(StatusCode::BAD_GATEWAY, "oauth_refresh_failed", msg)
    })?;

    let refresh_token = crypto.decrypt(refresh_enc)?;
    let client_secret = match conn.client_secret_enc.as_deref() {
        Some(enc) => Some(crypto.decrypt(enc)?),
        None => None,
    };

    let client = build_proxied_client(
        proxy,
        REFRESH_CONNECT_TIMEOUT,
        REFRESH_REQUEST_TIMEOUT,
        reqwest::redirect::Policy::none(),
        &user_agent,
    )?;

    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh_token),
        ("client_id", client_id),
    ];
    if let Some(ref secret) = client_secret {
        if !secret.is_empty() {
            form.push(("client_secret", secret));
        }
    }
    let refresh_resource = conn
        .resource_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&conn.mcp_url);
    form.push(("resource", refresh_resource));

    let resp = client
        .post(token_endpoint)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&form)
        .send()
        .await
        .map_err(map_reqwest_proxy_error)?;

    if !resp.status().is_success() {
        let upstream_code = resp.status().as_u16();
        let msg = format!("OAuth refresh failed with HTTP {upstream_code}");
        let _ = state
            .store
            .update_mcp_status(profile_id, "error", Some(&msg));
        let status = if matches!(upstream_code, 400 | 401 | 403) {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::BAD_GATEWAY
        };
        return Err(McpApiError::new(status, "oauth_refresh_failed", msg));
    }

    let parsed: OAuthTokenResponse = resp.json().await.map_err(|_| {
        let msg = "OAuth refresh returned invalid JSON";
        let _ = state
            .store
            .update_mcp_status(profile_id, "error", Some(msg));
        McpApiError::new(StatusCode::BAD_GATEWAY, "oauth_refresh_failed", msg)
    })?;

    if parsed.access_token.trim().is_empty() {
        let msg = "OAuth refresh returned empty access_token";
        let _ = state
            .store
            .update_mcp_status(profile_id, "error", Some(msg));
        return Err(McpApiError::new(
            StatusCode::BAD_GATEWAY,
            "oauth_refresh_failed",
            msg,
        ));
    }

    let new_access_enc = crypto.encrypt(&parsed.access_token)?;
    let new_refresh_enc = match parsed.refresh_token.as_deref().filter(|s| !s.is_empty()) {
        Some(rt) => Some(crypto.encrypt(rt)?),
        None => None,
    };
    let new_expires_at = parsed
        .expires_in
        .map(|secs| Utc::now().timestamp() + secs.max(0));

    state.store.update_mcp_tokens(
        profile_id,
        &new_access_enc,
        new_refresh_enc.as_deref(),
        new_expires_at,
        None,
        None,
        "connected",
        None,
    )?;

    Ok((conn.mcp_url, parsed.access_token, user_agent))
}

// ============================================================================
// Streamable HTTP MCP Proxy (POST / GET / DELETE /api/profiles/{id}/mcp)
// ============================================================================

/// RAII guard for per-profile outbound MCP request serialization (`mcp_request_locks`).
///
/// Updates the profile's `last_finished` timestamp when dropped or finished explicitly,
/// ensuring clean release on normal completion, streaming EOF, errors, or client disconnect.
struct McpRequestLockGuard {
    guard: Option<OwnedMutexGuard<Option<Instant>>>,
    touched_upstream: bool,
}

impl McpRequestLockGuard {
    fn new(guard: OwnedMutexGuard<Option<Instant>>) -> Self {
        Self {
            guard: Some(guard),
            touched_upstream: false,
        }
    }

    fn last_finished(&self) -> Option<Instant> {
        self.guard.as_ref().and_then(|g| **g)
    }

    fn mark_upstream_touched(&mut self) {
        self.touched_upstream = true;
    }

    fn finish_now(&mut self) {
        if let Some(mut guard) = self.guard.take() {
            if self.touched_upstream {
                *guard = Some(Instant::now());
            }
        }
    }
}

impl Drop for McpRequestLockGuard {
    fn drop(&mut self) {
        self.finish_now();
    }
}

/// Proxies a Streamable HTTP MCP request (`POST`, `GET`, or `DELETE`) to the profile's
/// upstream `mcp_url` strictly through the profile's ISP proxy, injecting a fresh OAuth
/// Bearer token, enforcing strict per-profile outbound serialization with a natural gap,
/// and streaming SSE responses without buffering.
///
/// Lock ordering: always acquires `mcp_request_locks` BEFORE `refresh_locks` (never reversed).
/// - `POST` / `DELETE` hold the per-profile request lock until the upstream response completes
///   (including short `POST` SSE streams via `GuardedMcpStream`), then record `last_finished`.
/// - Long-lived `GET` SSE channels release the per-profile request lock immediately after
///   the upstream connection headers are established so they never block subsequent `POST /mcp`.
pub async fn proxy_mcp_request(
    state: &BrowserState,
    profile_id: &str,
    method: Method,
    req_headers: HeaderMap,
    body_bytes: Option<Bytes>,
) -> Result<Response, McpApiError> {
    let _ = state.mcp.require_crypto()?;

    let profile = state
        .store
        .get_profile(profile_id)?
        .ok_or_else(|| McpApiError::profile_not_found(profile_id))?;

    let proxy = require_profile_proxy(&profile)?;

    // Acquire per-profile request queue lock FIRST (strict ordering: request_lock -> refresh_lock).
    let req_lock = state.mcp.request_lock_for(profile_id);
    let mut lock_guard = McpRequestLockGuard::new(req_lock.lock_owned().await);

    // Enforce natural randomized pause since the previous outbound request on this profile.
    if let Some(last_finished) = lock_guard.last_finished() {
        let gap = state.mcp.policy().sample_mcp_gap();
        if !gap.is_zero() {
            let elapsed = last_finished.elapsed();
            if elapsed < gap {
                tokio::time::sleep(gap - elapsed).await;
            }
        }
    }

    let (mcp_url, access_token, user_agent) =
        ensure_fresh_access_token(state, profile_id, &proxy, false, None).await?;

    let client = build_proxied_streaming_client(
        &proxy,
        STREAM_CONNECT_TIMEOUT,
        reqwest::redirect::Policy::none(),
        &user_agent,
    )?;

    lock_guard.mark_upstream_touched();

    let upstream = send_mcp_upstream(
        &client,
        &method,
        &mcp_url,
        &req_headers,
        body_bytes.as_ref(),
        &access_token,
    )
    .await?;

    // On upstream 401, perform one single-flight refresh and retry the request.
    let final_resp = if upstream.status() == reqwest::StatusCode::UNAUTHORIZED {
        let (_, refreshed_token, _) = ensure_fresh_access_token(
            state,
            profile_id,
            &proxy,
            true,
            Some(&access_token),
        )
        .await?;
        send_mcp_upstream(
            &client,
            &method,
            &mcp_url,
            &req_headers,
            body_bytes.as_ref(),
            &refreshed_token,
        )
        .await?
    } else {
        upstream
    };

    let (status, headers, is_sse) = extract_mcp_response_head(&final_resp);

    // Long-lived GET SSE channels release the request lock right after handshake so
    // an open server-events stream never blocks concurrent POST/DELETE requests.
    if method == Method::GET {
        lock_guard.finish_now();
        return Ok(build_streaming_mcp_response(status, headers, final_resp, None));
    }

    // Short POST/DELETE SSE responses stream without buffering while holding the lock
    // until EOF or client disconnect (Drop).
    if is_sse {
        return Ok(build_streaming_mcp_response(
            status,
            headers,
            final_resp,
            Some(lock_guard),
        ));
    }

    // Non-SSE POST/DELETE responses (e.g., application/json, 202/204): read body fully
    // before updating `last_finished` and releasing the per-profile lock.
    let body = final_resp
        .bytes()
        .await
        .map_err(map_reqwest_proxy_error)?;
    lock_guard.finish_now();

    Ok((status, headers, Body::from(body)).into_response())
}

async fn send_mcp_upstream(
    client: &reqwest::Client,
    method: &Method,
    mcp_url: &str,
    req_headers: &HeaderMap,
    body_bytes: Option<&Bytes>,
    access_token: &str,
) -> Result<reqwest::Response, McpApiError> {
    let reqwest_method = reqwest::Method::from_bytes(method.as_str().as_bytes()).map_err(|_| {
        McpApiError::new(
            StatusCode::METHOD_NOT_ALLOWED,
            "method_not_allowed",
            "unsupported HTTP method",
        )
    })?;

    let mut builder = client
        .request(reqwest_method, mcp_url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {access_token}"));

    for name in FORWARD_REQUEST_HEADERS_COMMON {
        if let Some(val) = req_headers.get(*name) {
            if let (Ok(req_name), Ok(req_val)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                reqwest::header::HeaderValue::from_bytes(val.as_bytes()),
            ) {
                builder = builder.header(req_name, req_val);
            }
        }
    }

    if *method == Method::GET {
        for name in FORWARD_REQUEST_HEADERS_GET_ONLY {
            if let Some(val) = req_headers.get(*name) {
                if let (Ok(req_name), Ok(req_val)) = (
                    reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                    reqwest::header::HeaderValue::from_bytes(val.as_bytes()),
                ) {
                    builder = builder.header(req_name, req_val);
                }
            }
        }
    }

    if let Some(bytes) = body_bytes {
        builder = builder.body(bytes.clone());
    }

    builder.send().await.map_err(|e| map_reqwest_proxy_error(e).into())
}

fn extract_mcp_response_head(upstream: &reqwest::Response) -> (StatusCode, HeaderMap, bool) {
    let status = StatusCode::from_u16(upstream.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);

    let mut headers = HeaderMap::new();
    for name in FORWARD_RESPONSE_HEADERS {
        if let Some(val) = upstream.headers().get(*name) {
            if let (Ok(hn), Ok(hv)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_bytes(val.as_bytes()),
            ) {
                headers.insert(hn, hv);
            }
        }
    }

    let is_sse = upstream
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/event-stream"));

    if is_sse {
        headers.insert(
            HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }

    (status, headers, is_sse)
}

fn build_streaming_mcp_response(
    status: StatusCode,
    headers: HeaderMap,
    upstream: reqwest::Response,
    lock_guard: Option<McpRequestLockGuard>,
) -> Response {
    let stream = GuardedMcpStream {
        inner: Box::pin(upstream.bytes_stream()),
        lock_guard,
    };
    (status, headers, Body::from_stream(stream)).into_response()
}

struct GuardedMcpStream {
    inner: Pin<Box<dyn Stream<Item = Result<Bytes, reqwest::Error>> + Send>>,
    lock_guard: Option<McpRequestLockGuard>,
}

impl GuardedMcpStream {
    fn release_lock(&mut self) {
        if let Some(mut guard) = self.lock_guard.take() {
            guard.finish_now();
        }
    }
}

impl Stream for GuardedMcpStream {
    type Item = Result<Bytes, io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => Poll::Ready(Some(Ok(chunk))),
            Poll::Ready(Some(Err(err))) => {
                this.release_lock();
                Poll::Ready(Some(Err(io::Error::other(err.without_url().to_string()))))
            }
            Poll::Ready(None) => {
                this.release_lock();
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for GuardedMcpStream {
    fn drop(&mut self) {
        self.release_lock();
    }
}

// ============================================================================
// SSRF-Hardened Proxied Media Fetcher (POST /api/profiles/{id}/mcp/fetch-media)
// ============================================================================

/// Validates a URL for `fetch-media` against SSRF rules:
/// - Strictly `https://` in production (`allow_insecure_http == false`).
/// - Rejects `localhost`, `*.localhost`, `*.local`, `*.internal`, `metadata`.
/// - Rejects loopback, private, link-local, CGNAT, unspecified (`0.0.0.0/8`, `::`),
///   benchmark, reserved, multicast, and IPv4-mapped IPv6 addresses (including lenient
///   decimal/octal/hex IPv4 encodings).
pub fn validate_media_url(raw: &str, policy: &McpPolicy) -> Result<Url, McpApiError> {
    let parsed = Url::parse(raw.trim()).map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_url",
            "invalid media URL format",
        )
    })?;

    let scheme = parsed.scheme();
    if scheme != "https" {
        if !(policy.allow_insecure_http && scheme == "http") {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "ssrf_blocked",
                "only https:// URLs are allowed for media proxy",
            ));
        }
    }

    let Some(host) = parsed.host() else {
        return Err(McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_url",
            "media URL must contain a host",
        ));
    };

    let host_str = parsed.host_str().unwrap_or("");
    let host_unbracketed = host_str
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host_str);

    if policy
        .allowed_test_media_hosts
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(host_unbracketed))
    {
        return Ok(parsed);
    }

    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ipv4(v4) {
                return Err(ssrf_blocked_error("IPv4 target address is not allowed"));
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ipv6(v6) {
                return Err(ssrf_blocked_error("IPv6 target address is not allowed"));
            }
        }
        Host::Domain(domain) => {
            let norm = domain.trim().trim_end_matches('.').to_ascii_lowercase();
            if norm.is_empty()
                || norm == "localhost"
                || norm.ends_with(".localhost")
                || norm.ends_with(".local")
                || norm.ends_with(".internal")
                || norm == "metadata"
            {
                return Err(ssrf_blocked_error(
                    "local or internal hostname is not allowed",
                ));
            }
            if let Ok(ip) = norm.parse::<IpAddr>() {
                let blocked = match ip {
                    IpAddr::V4(v4) => is_blocked_ipv4(v4),
                    IpAddr::V6(v6) => is_blocked_ipv6(v6),
                };
                if blocked {
                    return Err(ssrf_blocked_error("IP target address is not allowed"));
                }
            }
            if let Some(v4) = parse_ipv4_lenient(&norm) {
                if is_blocked_ipv4(v4) {
                    return Err(ssrf_blocked_error(
                        "numeric IPv4 target address is not allowed",
                    ));
                }
            }
        }
    }

    Ok(parsed)
}

fn ssrf_blocked_error(detail: &str) -> McpApiError {
    McpApiError::new(StatusCode::BAD_REQUEST, "ssrf_blocked", detail)
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 0 // 0.0.0.0/8 (unspecified / "this network")
        || ip.is_loopback() // 127.0.0.0/8
        || ip.is_private() // 10/8, 172.16/12, 192.168/16
        || ip.is_link_local() // 169.254.0.0/16 (cloud metadata)
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // 100.64.0.0/10 CGNAT
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // 198.18.0.0/15 benchmark
        || ip.is_multicast() // 224.0.0.0/4
        || o[0] >= 240 // 240.0.0.0/4 reserved & broadcast
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    ip.is_loopback() // ::1
        || ip.is_unspecified() // ::
        || ip.is_multicast() // ff00::/8
        || (s[0] & 0xfe00) == 0xfc00 // fc00::/7 unique local
        || (s[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        || ip.to_ipv4_mapped().is_some_and(is_blocked_ipv4)
        || ip.to_ipv4().is_some_and(is_blocked_ipv4)
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Fetches a remote media asset strictly through the profile's ISP proxy with per-hop SSRF
/// validation (up to 5 redirects), optional OAuth Bearer injection (same-origin only), and
/// hard byte-limit enforcement.
pub async fn fetch_proxied_media(
    state: &BrowserState,
    profile_id: &str,
    req: FetchMediaRequest,
) -> Result<Response, McpApiError> {
    let _ = state.mcp.require_crypto()?;
    let policy = state.mcp.policy();

    let profile = state
        .store
        .get_profile(profile_id)?
        .ok_or_else(|| McpApiError::profile_not_found(profile_id))?;

    let proxy = require_profile_proxy(&profile)?;
    let initial_url = validate_media_url(&req.url, policy)?;

    let mut oauth_token = if req.use_oauth {
        let (_, token, _) =
            ensure_fresh_access_token(state, profile_id, &proxy, false, None).await?;
        Some(token)
    } else {
        None
    };

    let client = build_proxied_streaming_client(
        &proxy,
        STREAM_CONNECT_TIMEOUT,
        reqwest::redirect::Policy::none(),
        MEDIA_BROWSER_USER_AGENT,
    )?;

    let mut current_url = initial_url.clone();
    let mut retried_401 = false;

    let upstream = loop {
        let mut hop = 0usize;
        let final_resp = loop {
            validate_media_url(current_url.as_str(), policy)?;

            let mut builder = client.get(current_url.as_str());
            if let Some(ref token) = oauth_token {
                if same_origin(&initial_url, &current_url) {
                    builder = builder.header(
                        reqwest::header::AUTHORIZATION,
                        format!("Bearer {token}"),
                    );
                }
            }

            let resp = builder.send().await.map_err(map_reqwest_proxy_error)?;

            if resp.status() == reqwest::StatusCode::UNAUTHORIZED
                && req.use_oauth
                && hop == 0
                && !retried_401
            {
                retried_401 = true;
                let stale = oauth_token.as_deref();
                let (_, refreshed, _) =
                    ensure_fresh_access_token(state, profile_id, &proxy, true, stale).await?;
                oauth_token = Some(refreshed);
                break None;
            }

            if matches!(
                resp.status().as_u16(),
                301 | 302 | 303 | 307 | 308
            ) {
                if hop >= MAX_MEDIA_REDIRECTS {
                    return Err(McpApiError::new(
                        StatusCode::BAD_REQUEST,
                        "too_many_redirects",
                        format!("exceeded maximum of {MAX_MEDIA_REDIRECTS} redirects"),
                    ));
                }
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| {
                        McpApiError::new(
                            StatusCode::BAD_GATEWAY,
                            "invalid_redirect",
                            "upstream redirect missing Location header",
                        )
                    })?;
                current_url = current_url.join(loc).map_err(|_| {
                    McpApiError::new(
                        StatusCode::BAD_REQUEST,
                        "invalid_url",
                        "invalid redirect Location URL",
                    )
                })?;
                // Validate redirect target immediately before following!
                validate_media_url(current_url.as_str(), policy)?;
                hop += 1;
                continue;
            }

            break Some(resp);
        };

        if let Some(resp) = final_resp {
            break resp;
        }
    };

    let max_bytes = policy.media_max_bytes;
    if let Some(cl) = upstream.content_length() {
        if cl > max_bytes {
            return Err(McpApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "media_too_large",
                format!("media Content-Length {cl} exceeds limit of {max_bytes} bytes"),
            ));
        }
    }

    let status = StatusCode::from_u16(upstream.status().as_u16())
        .unwrap_or(StatusCode::BAD_GATEWAY);

    let mut headers = HeaderMap::new();
    if let Some(ct) = upstream.headers().get(reqwest::header::CONTENT_TYPE) {
        if let Ok(hv) = HeaderValue::from_bytes(ct.as_bytes()) {
            headers.insert(header::CONTENT_TYPE, hv);
        }
    }
    if let Some(cl) = upstream.headers().get(reqwest::header::CONTENT_LENGTH) {
        if let Ok(hv) = HeaderValue::from_bytes(cl.as_bytes()) {
            headers.insert(header::CONTENT_LENGTH, hv);
        }
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    // Peek up to 64 KiB (or max_bytes + 1 when limit is smaller) before sending response headers
    // so chunked oversized responses still return a clean HTTP 413 when caught early.
    let peek_cap = (64 * 1024u64).min(max_bytes.saturating_add(1));
    let mut raw_stream = upstream.bytes_stream();
    let mut prefix: Vec<Bytes> = Vec::new();
    let mut seen: u64 = 0;

    while seen < peek_cap {
        match raw_stream.next().await {
            Some(Ok(chunk)) => {
                seen = seen.saturating_add(chunk.len() as u64);
                if seen > max_bytes {
                    return Err(McpApiError::new(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "media_too_large",
                        format!("media stream exceeded limit of {max_bytes} bytes"),
                    ));
                }
                if !chunk.is_empty() {
                    prefix.push(chunk);
                }
            }
            Some(Err(err)) => {
                return Err(map_reqwest_proxy_error(err).into());
            }
            None => break,
        }
    }

    let body_stream = LimitedMediaStream {
        prefix: prefix.into_iter(),
        inner: raw_stream,
        seen,
        max_bytes,
    };

    Ok((status, headers, Body::from_stream(body_stream)).into_response())
}

struct LimitedMediaStream<S> {
    prefix: std::vec::IntoIter<Bytes>,
    inner: S,
    seen: u64,
    max_bytes: u64,
}

impl<S> Stream for LimitedMediaStream<S>
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    type Item = Result<Bytes, io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if let Some(chunk) = this.prefix.next() {
            return Poll::Ready(Some(Ok(chunk)));
        }

        match Pin::new(&mut this.inner).poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                this.seen = this.seen.saturating_add(chunk.len() as u64);
                if this.seen > this.max_bytes {
                    return Poll::Ready(Some(Err(io::Error::other(
                        "media stream exceeded configured size limit",
                    ))));
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(io::Error::other(
                err.without_url().to_string(),
            )))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

// ============================================================================
// SSRF-Hardened Streaming Media Uploader (POST /api/profiles/{id}/mcp/upload-media)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedUploadParams {
    url: String,
    method: reqwest::Method,
    use_oauth: bool,
}

fn parse_upload_media_params(
    raw_query: Option<&str>,
    req_headers: &HeaderMap,
) -> Result<ParsedUploadParams, McpApiError> {
    let mut query_url: Option<String> = None;
    let mut raw_method: Option<String> = None;
    let mut use_oauth = false;

    if let Some(q) = raw_query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            match k.as_ref() {
                "url" => {
                    let trimmed = v.trim();
                    if !trimmed.is_empty() {
                        query_url = Some(trimmed.to_owned());
                    }
                }
                "method" => {
                    raw_method = Some(v.into_owned());
                }
                "use_oauth" => {
                    let trimmed = v.trim();
                    if trimmed.eq_ignore_ascii_case("true") || trimmed == "1" {
                        use_oauth = true;
                    } else if trimmed.eq_ignore_ascii_case("false") || trimmed == "0" || trimmed.is_empty() {
                        use_oauth = false;
                    } else {
                        return Err(McpApiError::new(
                            StatusCode::BAD_REQUEST,
                            "invalid_query",
                            "use_oauth must be a boolean (true or false)",
                        ));
                    }
                }
                _ => {}
            }
        }
    }

    let url = match query_url {
        Some(u) => u,
        None => match req_headers.get("x-target-url") {
            Some(hv) => {
                let s = hv.to_str().map_err(|_| {
                    McpApiError::new(
                        StatusCode::BAD_REQUEST,
                        "invalid_url",
                        "X-Target-Url header must be valid UTF-8",
                    )
                })?;
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    return Err(McpApiError::new(
                        StatusCode::BAD_REQUEST,
                        "invalid_url",
                        "target URL is required via query param 'url' or header 'X-Target-Url'",
                    ));
                }
                trimmed.to_owned()
            }
            None => {
                return Err(McpApiError::new(
                    StatusCode::BAD_REQUEST,
                    "invalid_url",
                    "target URL is required via query param 'url' or header 'X-Target-Url'",
                ));
            }
        },
    };

    let method = match raw_method.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => reqwest::Method::PUT,
        Some(m) if m.eq_ignore_ascii_case("PUT") => reqwest::Method::PUT,
        Some(m) if m.eq_ignore_ascii_case("POST") => reqwest::Method::POST,
        Some(other) => {
            return Err(McpApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_method",
                format!("unsupported upload method '{other}': only PUT and POST are allowed"),
            ));
        }
    };

    Ok(ParsedUploadParams {
        url,
        method,
        use_oauth,
    })
}

fn parse_optional_content_length(req_headers: &HeaderMap) -> Result<Option<u64>, McpApiError> {
    let Some(val) = req_headers.get(header::CONTENT_LENGTH) else {
        return Ok(None);
    };
    let s = val.to_str().map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_content_length",
            "Content-Length header must be valid ASCII digits",
        )
    })?;
    let parsed = s.trim().parse::<u64>().map_err(|_| {
        McpApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_content_length",
            "Content-Length header must be a valid non-negative integer",
        )
    })?;
    Ok(Some(parsed))
}

fn truncate_utf8_bytes(bytes: &[u8], max_bytes: usize) -> String {
    let slice = if bytes.len() <= max_bytes {
        bytes
    } else {
        &bytes[..max_bytes]
    };
    match std::str::from_utf8(slice) {
        Ok(s) => s.to_owned(),
        Err(err) => {
            if err.error_len().is_none() {
                std::str::from_utf8(&slice[..err.valid_up_to()])
                    .unwrap_or("")
                    .to_owned()
            } else {
                let lossy = String::from_utf8_lossy(slice);
                let mut end = lossy.len().min(max_bytes);
                while end > 0 && !lossy.is_char_boundary(end) {
                    end -= 1;
                }
                lossy[..end].to_owned()
            }
        }
    }
}

async fn read_body_preview(resp: reqwest::Response, max_bytes: usize) -> Option<String> {
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while buf.len() < max_bytes {
        match stream.next().await {
            Some(Ok(chunk)) => {
                if chunk.is_empty() {
                    continue;
                }
                let remaining = max_bytes - buf.len();
                let take = chunk.len().min(remaining);
                buf.extend_from_slice(&chunk[..take]);
                if buf.len() >= max_bytes {
                    break;
                }
            }
            Some(Err(_)) | None => break,
        }
    }
    if buf.is_empty() {
        None
    } else {
        Some(truncate_utf8_bytes(&buf, max_bytes))
    }
}

struct CountingUploadStream {
    inner: BodyDataStream,
    uploaded_bytes: Arc<AtomicU64>,
    limit_exceeded: Arc<AtomicBool>,
    max_bytes: u64,
}

impl Stream for CountingUploadStream {
    type Item = Result<Bytes, io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                let len = chunk.len() as u64;
                let prev = this.uploaded_bytes.load(Ordering::SeqCst);
                let next_total = prev.saturating_add(len);
                if next_total > this.max_bytes {
                    this.limit_exceeded.store(true, Ordering::SeqCst);
                    return Poll::Ready(Some(Err(io::Error::other("upload_media_too_large"))));
                }
                this.uploaded_bytes.store(next_total, Ordering::SeqCst);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(io::Error::other(err.to_string())))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

/// Streams a raw binary upload (`PUT` or `POST`) strictly through the profile's ISP proxy
/// to a validated HTTPS target URL (e.g., S3/GCS/R2 presigned URL) without buffering the
/// payload in RAM.
///
/// Guarantees:
/// - Fail-closed proxy enforcement (`409 proxy_required` / `409 proxy_quarantined` / `503 proxy_unavailable`).
/// - SSRF validation (`validate_media_url`, `redirect::Policy::none()`).
/// - Hard byte limit (`ANTIDEBOT_MEDIA_MAX_BYTES`) checked both on incoming `Content-Length`
///   and live on the streamed byte counter (`413 media_too_large`).
/// - Sterile outbound headers: preserves incoming `Content-Type` verbatim (if present),
///   passes explicit `Content-Length` (if present), injects neutral `MEDIA_BROWSER_USER_AGENT`,
///   attaches OAuth Bearer token ONLY when `use_oauth=true`, and strips all client/proxy headers.
pub async fn upload_proxied_media(
    state: &BrowserState,
    profile_id: &str,
    raw_query: Option<&str>,
    req_headers: HeaderMap,
    body: Body,
) -> Result<Response, McpApiError> {
    let _ = state.mcp.require_crypto()?;
    let policy = state.mcp.policy();

    let profile = state
        .store
        .get_profile(profile_id)?
        .ok_or_else(|| McpApiError::profile_not_found(profile_id))?;

    let proxy = require_profile_proxy(&profile)?;
    let params = parse_upload_media_params(raw_query, &req_headers)?;
    let target_url = validate_media_url(&params.url, policy)?;

    let max_bytes = policy.media_max_bytes;
    let content_length = parse_optional_content_length(&req_headers)?;
    if let Some(cl) = content_length {
        if cl > max_bytes {
            return Err(McpApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "media_too_large",
                format!("upload Content-Length {cl} exceeds limit of {max_bytes} bytes"),
            ));
        }
    }

    let oauth_token = if params.use_oauth {
        let (_, token, _) =
            ensure_fresh_access_token(state, profile_id, &proxy, false, None).await?;
        Some(token)
    } else {
        None
    };

    let client = build_proxied_streaming_client(
        &proxy,
        STREAM_CONNECT_TIMEOUT,
        reqwest::redirect::Policy::none(),
        MEDIA_BROWSER_USER_AGENT,
    )?;

    let mut builder = client
        .request(params.method, target_url.as_str())
        .timeout(UPLOAD_REQUEST_TIMEOUT);

    if let Some(ct) = req_headers.get(header::CONTENT_TYPE) {
        if let Ok(hv) = reqwest::header::HeaderValue::from_bytes(ct.as_bytes()) {
            builder = builder.header(reqwest::header::CONTENT_TYPE, hv);
        }
    }

    if let Some(cl) = content_length {
        builder = builder.header(reqwest::header::CONTENT_LENGTH, cl.to_string());
    }

    if let Some(ref token) = oauth_token {
        builder = builder.header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {token}"),
        );
    }

    let uploaded_bytes = Arc::new(AtomicU64::new(0));
    let limit_exceeded = Arc::new(AtomicBool::new(false));
    let stream = CountingUploadStream {
        inner: body.into_data_stream(),
        uploaded_bytes: Arc::clone(&uploaded_bytes),
        limit_exceeded: Arc::clone(&limit_exceeded),
        max_bytes,
    };

    let resp = match builder.body(reqwest::Body::wrap_stream(stream)).send().await {
        Ok(resp) => {
            if limit_exceeded.load(Ordering::SeqCst) {
                return Err(McpApiError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "media_too_large",
                    format!("upload stream exceeded limit of {max_bytes} bytes"),
                ));
            }
            resp
        }
        Err(err) => {
            if limit_exceeded.load(Ordering::SeqCst) {
                return Err(McpApiError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "media_too_large",
                    format!("upload stream exceeded limit of {max_bytes} bytes"),
                ));
            }
            return Err(map_reqwest_proxy_error(err).into());
        }
    };

    let upstream_status = resp.status();
    let etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned());
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned());

    let preview = tokio::time::timeout(
        Duration::from_secs(30),
        read_body_preview(resp, UPLOAD_BODY_PREVIEW_MAX_BYTES),
    )
    .await
    .ok()
    .flatten();

    if upstream_status.is_success() {
        let payload = UploadMediaResponse {
            ok: true,
            status: upstream_status.as_u16(),
            bytes_uploaded: uploaded_bytes.load(Ordering::SeqCst),
            etag,
            content_type,
            body_preview: preview,
        };
        return Ok((StatusCode::OK, Json(payload)).into_response());
    }

    let code = upstream_status.as_u16();
    Ok((
        StatusCode::BAD_GATEWAY,
        Json(json!({
            "error": "upstream_upload_failed",
            "message": format!("upstream upload returned HTTP {code}"),
            "status": 502,
            "upstream_status": code,
            "upstream_body": preview.unwrap_or_default(),
        })),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_upload_params_url_priority_method_and_oauth() {
        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static("x-target-url"),
            HeaderValue::from_static("https://header.example.com/upload"),
        );

        // Query url takes priority over X-Target-Url; default method is PUT, use_oauth is false.
        let p = parse_upload_media_params(
            Some("url=https%3A%2F%2Fquery.example.com%2Fput%3Fsig%3Da%26b%3D1"),
            &headers,
        )
        .unwrap();
        assert_eq!(p.url, "https://query.example.com/put?sig=a&b=1");
        assert_eq!(p.method, reqwest::Method::PUT);
        assert!(!p.use_oauth);

        // Falls back to X-Target-Url when query url is omitted; lowercase method=post & use_oauth=true.
        let p2 = parse_upload_media_params(Some("method=post&use_oauth=true"), &headers).unwrap();
        assert_eq!(p2.url, "https://header.example.com/upload");
        assert_eq!(p2.method, reqwest::Method::POST);
        assert!(p2.use_oauth);

        // Missing both query url and X-Target-Url -> 400 invalid_url.
        let err = parse_upload_media_params(Some("method=PUT"), &HeaderMap::new()).unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(err.code, "invalid_url");

        // Unsupported method -> 400 invalid_method.
        let err = parse_upload_media_params(Some("method=DELETE"), &headers).unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert_eq!(err.code, "invalid_method");
    }

    #[test]
    fn truncate_utf8_bytes_respects_multibyte_boundaries() {
        let s = "Привет мир 🌍 ".repeat(200);
        let truncated = truncate_utf8_bytes(s.as_bytes(), UPLOAD_BODY_PREVIEW_MAX_BYTES);
        assert!(truncated.len() <= UPLOAD_BODY_PREVIEW_MAX_BYTES);
        assert!(s.starts_with(&truncated));
    }
}
