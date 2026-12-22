//! Axum HTTP handlers for profiles, proxy checks, and browser lifecycle.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path as AxumPath, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use std::time::Duration;
use url::Url;

use crate::api_browser::models::{
    BrowserHealthResponse, CreateProfileRequest, OpenUrlRequest, OpenUrlResponse, ProfileResponse,
    StartProfileRequest,
};
use crate::api_browser::BrowserState;
use crate::cdp::open_url_via_cdp;
use crate::fingerprint::generate_fingerprint;
use crate::launcher::{host_logical_cores, CloseOutcome, LaunchOptions, LaunchOutcome, LauncherError};
use crate::mcp_gateway::{
    fetch_proxied_media, proxy_mcp_request, upload_proxied_media, FetchMediaRequest,
    MCP_POST_MAX_BYTES,
};
use crate::mcp_oauth::{
    build_oauth_client_metadata, disconnect_mcp, get_mcp_status, rotate_mcp_gateway_token,
    start_mcp_oauth_connect, McpApiError, McpConnectRequest, McpConnectResponse,
    McpDisconnectResponse, McpStatusResponse, McpTokenRotateResponse,
};
use crate::models::{PlatformOs, ProfileCreateInput, ProfileUpdateInput, ProxyCheckResult, ProxyStatus};
use crate::profile_id::{generate_profile_id, validate_profile_id};
use crate::proxy::{check_proxy, ProxyCheckOptions};
use crate::runtime::{discover_runtimes, PATCHED_CHROMIUM_VERSION};
use crate::store::{ProfileListFilter, StoreError};

/// Uniform JSON error response for the HTTP API.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, msg)
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, msg)
    }

    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, msg)
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, msg)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "error": self.message,
                "status": self.status.as_u16(),
            })),
        )
            .into_response()
    }
}

impl From<StoreError> for ApiError {
    fn from(err: StoreError) -> Self {
        match err {
            StoreError::NotFound(m) => ApiError::not_found(m),
            StoreError::AlreadyExists(m) => ApiError::conflict(format!("profile already exists: {m}")),
            StoreError::ProfileBusy(m) => ApiError::conflict(format!("profile is busy: {m}")),
            StoreError::InvalidInput(m) => ApiError::bad_request(m),
            StoreError::ProfileId(e) => ApiError::bad_request(e.to_string()),
            other => ApiError::internal(other.to_string()),
        }
    }
}

impl From<LauncherError> for ApiError {
    fn from(err: LauncherError) -> Self {
        match err {
            LauncherError::ProfileNotFound(id) => ApiError::not_found(format!("profile '{id}' not found")),
            LauncherError::NotRunning(id) => ApiError::conflict(format!("profile '{id}' is not running")),
            LauncherError::ProxyQuarantined { profile_id, reason } => ApiError::new(
                StatusCode::BAD_GATEWAY,
                format!("proxy quarantined for '{profile_id}': {reason}"),
            ),
            LauncherError::ModeConflict { .. } => ApiError::conflict(err.to_string()),
            other => ApiError::internal(other.to_string()),
        }
    }
}

/// Discovers the primary Chromium runtime formatted for `/api/health`.
pub fn detect_primary_runtime_label(state: &BrowserState) -> Option<String> {
    discover_runtimes(&state.data_dir, None)
        .into_iter()
        .next()
        .map(|r| format!("{} ({})", r.name, r.version))
}

/// `GET /api/health` (unauthenticated health probe, browser-only edition).
pub async fn health(State(state): State<Arc<BrowserState>>) -> Json<BrowserHealthResponse> {
    let active_profiles = state.launcher.runtime_views().await.len();
    let runtime = detect_primary_runtime_label(&state);

    Json(BrowserHealthResponse {
        status: "ok".to_owned(),
        edition: "browser".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        active_profiles,
        runtime,
    })
}

/// `GET /api/oauth/client-metadata.json` (unauthenticated OAuth 2.1 CIMD metadata document).
pub async fn oauth_client_metadata(
    State(state): State<Arc<BrowserState>>,
) -> Result<Response, McpApiError> {
    let doc = build_oauth_client_metadata(state.mcp.policy())?;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=300"),
    );
    Ok((StatusCode::OK, headers, Json(doc)).into_response())
}

/// `GET /api/profiles`
pub async fn list_profiles(
    State(state): State<Arc<BrowserState>>,
) -> Result<Json<Vec<ProfileResponse>>, ApiError> {
    let profiles = state.store.list_profiles(&ProfileListFilter::default())?;
    let views = state.launcher.runtime_views().await;
    let out = profiles
        .into_iter()
        .map(|p| {
            let rv = views.iter().find(|v| v.profile_id == p.id).cloned();
            ProfileResponse::from_profile(p, rv)
        })
        .collect();
    Ok(Json(out))
}

/// `POST /api/profiles`
pub async fn create_profile(
    State(state): State<Arc<BrowserState>>,
    Json(req): Json<CreateProfileRequest>,
) -> Result<(StatusCode, Json<ProfileResponse>), ApiError> {
    let proxy = match req.proxy {
        Some(raw) => Some(raw.into_spec().map_err(ApiError::bad_request)?),
        None => None,
    };

    let id = match req.id {
        Some(ref raw) => {
            validate_profile_id(raw).map_err(|e| ApiError::bad_request(e.to_string()))?;
            raw.clone()
        }
        None => generate_profile_id(),
    };

    let platform_os = req.platform_os.unwrap_or_else(PlatformOs::from_env_or_host);
    let major = crate::runtime::extract_chromium_major(PATCHED_CHROMIUM_VERSION).unwrap_or(159);
    let host_cores = host_logical_cores();

    let mut fp = generate_fingerprint(
        &id,
        platform_os,
        major,
        host_cores,
        req.timezone.as_deref(),
        req.locale.as_deref(),
    );
    if req
        .timezone
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        fp.timezone_manual = true;
    }

    let profile = state.store.create_profile(
        ProfileCreateInput {
            id: Some(id),
            name: req.name,
            group_name: req.group_name,
            tags: req.tags,
            notes: req.notes,
            proxy,
            platform_os: Some(platform_os),
            fingerprint: Some(fp),
            webrtc_policy: req.webrtc_policy,
            keep_open: req.keep_open,
            ..ProfileCreateInput::default()
        },
        major,
        host_cores,
    )?;

    Ok((
        StatusCode::CREATED,
        Json(ProfileResponse::from_profile(profile, None)),
    ))
}

/// `GET /api/profiles/{id}`
pub async fn get_profile(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<ProfileResponse>, ApiError> {
    let profile = state
        .store
        .get_profile(&id)?
        .ok_or_else(|| ApiError::not_found(format!("profile '{id}' not found")))?;
    let rv = state.launcher.runtime_view(&id).await;
    Ok(Json(ProfileResponse::from_profile(profile, rv)))
}

/// Shared core logic for `DELETE /api/profiles/{id}`, reused by both browser-only and full servers.
pub async fn delete_profile_core(
    state: &BrowserState,
    id: &str,
) -> Result<serde_json::Value, ApiError> {
    if state.store.get_profile(id)?.is_none() {
        return Err(ApiError::not_found(format!("profile '{id}' not found")));
    }

    state.mcp.cancel_pending(id).await;
    state.mcp.remove_profile_locks(id);

    if state.launcher.runtime_view(id).await.is_some() {
        let _ = state.launcher.stop_profile(id, false).await;
    }
    state.launcher.wait_for_cache_clear(id).await;

    let profiles_root = state.launcher.profiles_root();
    let _ = state.store.trash_profile(id);
    state.store.purge_profile(id, &profiles_root, false)?;
    state.launcher.remove_profile_lock(id);

    Ok(json!({ "deleted": true, "profile_id": id }))
}

/// `DELETE /api/profiles/{id}`
pub async fn delete_profile(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let body = delete_profile_core(&state, &id).await?;
    Ok(Json(body))
}

/// `POST /api/profiles/{id}/check-proxy`
pub async fn check_profile_proxy(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<ProxyCheckResult>, ApiError> {
    let profile = state
        .store
        .get_profile(&id)?
        .ok_or_else(|| ApiError::not_found(format!("profile '{id}' not found")))?;
    let proxy = profile.proxy.ok_or_else(|| {
        ApiError::bad_request(format!("profile '{id}' does not have a proxy configured"))
    })?;

    let result = check_proxy(
        &proxy,
        &ProxyCheckOptions::default(),
        Some(state.launcher.geo_cache().as_ref()),
    )
    .await;

    let _ = state.store.save_proxy_check(&id, &result);

    // Apply or clear proxy quarantine based on verdict.
    let update = if result.status == ProxyStatus::Failed {
        ProfileUpdateInput {
            proxy_error: Some(result.diagnostic_message.clone()),
            ..ProfileUpdateInput::default()
        }
    } else {
        ProfileUpdateInput {
            clear_proxy_error: true,
            ..ProfileUpdateInput::default()
        }
    };
    let _ = state.store.update_profile(&id, update);

    Ok(Json(result))
}

fn validate_browser_open_url(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|_| ApiError::bad_request("url must be a valid http:// or https:// URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(ApiError::bad_request(
            "url must use http:// or https:// scheme with a valid host",
        ));
    }
    Ok(parsed.to_string())
}

/// `POST /api/profiles/{id}/start`
pub async fn start_profile(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    body: Option<Json<StartProfileRequest>>,
) -> Result<Json<LaunchOutcome>, ApiError> {
    let req = body.map(|Json(b)| b).unwrap_or_default();
    let open_url = match req.open_url {
        Some(ref raw) => Some(validate_browser_open_url(raw)?),
        None => None,
    };

    let outcome = state
        .launcher
        .start_profile(
            &id,
            LaunchOptions {
                headless: req.headless,
                automation_client: false,
                sync_geoip: req.sync_geoip,
            },
        )
        .await?;

    if let Some(url) = open_url {
        if let Some(debug_port) = outcome.runtime.debug_port {
            open_url_via_cdp(debug_port, &url, true, Duration::from_secs(10))
                .await
                .map_err(|err| ApiError::internal(format!("failed to open url in browser: {err}")))?;
        }
    }

    Ok(Json(outcome))
}

/// `POST /api/profiles/{id}/open-url`
pub async fn open_profile_url(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<OpenUrlRequest>,
) -> Result<Json<OpenUrlResponse>, ApiError> {
    let url = validate_browser_open_url(&req.url)?;

    if state.store.get_profile(&id)?.is_none() {
        return Err(ApiError::not_found(format!("profile '{id}' not found")));
    }

    let rv = state
        .launcher
        .runtime_view(&id)
        .await
        .ok_or_else(|| ApiError::conflict(format!("profile '{id}' is not running")))?;

    let debug_port = rv
        .debug_port
        .ok_or_else(|| ApiError::conflict(format!("profile '{id}' has no active CDP debug port")))?;

    let target_id = open_url_via_cdp(debug_port, &url, req.new_tab, Duration::from_secs(10))
        .await
        .map_err(|err| ApiError::internal(format!("failed to open url in browser: {err}")))?;

    Ok(Json(OpenUrlResponse {
        profile_id: id,
        url,
        target_id,
    }))
}

// ============================================================================
// Per-Profile OAuth MCP Gateway Handlers
// ============================================================================

/// `POST /api/profiles/{id}/mcp/connect` (master token only)
pub async fn mcp_connect(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<McpConnectRequest>,
) -> Result<Json<McpConnectResponse>, McpApiError> {
    let res = start_mcp_oauth_connect(&state, &id, req).await?;
    Ok(Json(res))
}

/// `GET /api/profiles/{id}/mcp/status` (master token or profile gateway token)
pub async fn mcp_status(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<McpStatusResponse>, McpApiError> {
    let res = get_mcp_status(&state, &id).await?;
    Ok(Json(res))
}

/// `POST /api/profiles/{id}/mcp/token/rotate` (master token only)
pub async fn mcp_token_rotate(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<McpTokenRotateResponse>, McpApiError> {
    let res = rotate_mcp_gateway_token(&state, &id).await?;
    Ok(Json(res))
}

/// `DELETE /api/profiles/{id}/mcp/disconnect` (master token only)
pub async fn mcp_disconnect(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<McpDisconnectResponse>, McpApiError> {
    let res = disconnect_mcp(&state, &id).await?;
    Ok(Json(res))
}

/// `POST /api/profiles/{id}/mcp` (master token or profile gateway token)
pub async fn mcp_proxy_post(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, McpApiError> {
    let bytes = axum::body::to_bytes(body, MCP_POST_MAX_BYTES)
        .await
        .map_err(|_| {
            McpApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                format!("MCP POST body exceeded limit of {MCP_POST_MAX_BYTES} bytes"),
            )
        })?;
    proxy_mcp_request(&state, &id, Method::POST, headers, Some(bytes)).await
}

/// `GET /api/profiles/{id}/mcp` (master token or profile gateway token)
pub async fn mcp_proxy_get(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, McpApiError> {
    proxy_mcp_request(&state, &id, Method::GET, headers, None).await
}

/// `DELETE /api/profiles/{id}/mcp` (master token or profile gateway token)
pub async fn mcp_proxy_delete(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Response, McpApiError> {
    proxy_mcp_request(&state, &id, Method::DELETE, headers, None).await
}

/// `POST /api/profiles/{id}/mcp/fetch-media` (master token or profile gateway token)
pub async fn mcp_fetch_media(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<FetchMediaRequest>,
) -> Result<Response, McpApiError> {
    fetch_proxied_media(&state, &id, req).await
}

/// `POST /api/profiles/{id}/mcp/upload-media` (master token or profile gateway token)
pub async fn mcp_upload_media(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
    RawQuery(raw_query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, McpApiError> {
    upload_proxied_media(&state, &id, raw_query.as_deref(), headers, body).await
}

/// Shared core logic for `POST /api/profiles/{id}/stop`, reused by both browser-only and full servers.
pub async fn stop_profile_core(state: &BrowserState, id: &str) -> Result<CloseOutcome, ApiError> {
    let outcome = state.launcher.stop_profile(id, false).await?;
    Ok(outcome)
}

/// `POST /api/profiles/{id}/stop`
pub async fn stop_profile(
    State(state): State<Arc<BrowserState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<CloseOutcome>, ApiError> {
    let outcome = stop_profile_core(&state, &id).await?;
    Ok(Json(outcome))
}
