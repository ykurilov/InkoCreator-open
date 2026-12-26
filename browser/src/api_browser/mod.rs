//! Browser-only Axum HTTP router, constant-time Bearer auth middleware, and shared server bootstrap.

pub mod handlers;
pub mod models;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, Path as AxumPath, Request, State};
use axum::http::{header, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::json;
use subtle::ConstantTimeEq;
use tower_http::limit::RequestBodyLimitLayer;

use crate::launcher::Launcher;
use crate::mcp_crypto::{ct_eq_str, sha256_hex, McpCrypto};
use crate::mcp_oauth::McpManager;
use crate::models::RedactedString;
use crate::runtime::discover_runtimes;
use crate::store::Store;

/// Default HTTP request body size limit (16 MiB) for standard API endpoints.
/// Streaming media upload (`POST /api/profiles/{id}/mcp/upload-media`) bypasses this limit
/// and enforces `ANTIDEBOT_MEDIA_MAX_BYTES` directly while streaming.
pub const DEFAULT_HTTP_BODY_LIMIT_BYTES: usize = 16 * 1024 * 1024;

/// Shared application state for browser lifecycle, profile management, and MCP OAuth gateway endpoints.
pub struct BrowserState {
    pub store: Arc<Store>,
    pub launcher: Arc<Launcher>,
    pub data_dir: PathBuf,
    /// Secret Bearer token wrapped in [`RedactedString`] so it can never be logged.
    pub api_token: RedactedString,
    /// Per-profile MCP OAuth / encryption / single-flight refresh manager.
    pub mcp: Arc<McpManager>,
}

/// Builds the stateless sub-router for profile and MCP administration endpoints that require
/// the master `ANTIDEBOT_API_TOKEN`.
///
/// Callers must wrap the resulting router with [`require_bearer_auth`].
pub fn shared_profile_routes(state: Arc<BrowserState>) -> Router {
    Router::new()
        .route(
            "/api/profiles",
            get(handlers::list_profiles).post(handlers::create_profile),
        )
        .route("/api/profiles/{id}", get(handlers::get_profile))
        .route(
            "/api/profiles/{id}/check-proxy",
            post(handlers::check_profile_proxy),
        )
        .route("/api/profiles/{id}/start", post(handlers::start_profile))
        .route(
            "/api/profiles/{id}/open-url",
            post(handlers::open_profile_url),
        )
        .route(
            "/api/profiles/{id}/mcp/connect",
            post(handlers::mcp_connect),
        )
        .route(
            "/api/profiles/{id}/mcp/token/rotate",
            post(handlers::mcp_token_rotate),
        )
        .route(
            "/api/profiles/{id}/mcp/disconnect",
            delete(handlers::mcp_disconnect),
        )
        .with_state(state)
}

/// Builds the sub-router for per-profile MCP gateway endpoints that accept EITHER the master
/// `ANTIDEBOT_API_TOKEN` OR that exact profile's `gateway_token` (`adb_mcp_...`).
///
/// Already wrapped with [`require_master_or_gateway_auth`].
/// Standard MCP routes enforce the 16 MiB body limit; `upload-media` disables the default
/// body limit and enforces `ANTIDEBOT_MEDIA_MAX_BYTES` while streaming.
pub fn shared_mcp_gateway_routes(state: Arc<BrowserState>) -> Router {
    let auth_state = Arc::clone(&state);

    let standard_mcp = Router::new()
        .route("/api/profiles/{id}/mcp/status", get(handlers::mcp_status))
        .route(
            "/api/profiles/{id}/mcp",
            post(handlers::mcp_proxy_post)
                .get(handlers::mcp_proxy_get)
                .delete(handlers::mcp_proxy_delete),
        )
        .route(
            "/api/profiles/{id}/mcp/fetch-media",
            post(handlers::mcp_fetch_media),
        )
        .with_state(Arc::clone(&state))
        .route_layer(RequestBodyLimitLayer::new(DEFAULT_HTTP_BODY_LIMIT_BYTES));

    let upload_mcp = Router::new()
        .route(
            "/api/profiles/{id}/mcp/upload-media",
            post(handlers::mcp_upload_media).layer(DefaultBodyLimit::disable()),
        )
        .with_state(state);

    standard_mcp
        .merge(upload_mcp)
        .route_layer(middleware::from_fn_with_state(
            auth_state,
            require_master_or_gateway_auth,
        ))
}

/// Builds the unauthenticated public sub-router (currently
/// `GET /api/oauth/client-metadata.json` for OAuth 2.1 CIMD).
pub fn shared_public_routes(state: Arc<BrowserState>) -> Router {
    Router::new()
        .route(
            "/api/oauth/client-metadata.json",
            get(handlers::oauth_client_metadata),
        )
        .with_state(state)
}

/// Builds the browser-only HTTP router (no automation, no `/run`, no `/jobs`).
///
/// Bearer authentication is enforced on all `/api/*` endpoints except `GET /api/health`
/// and `GET /api/oauth/client-metadata.json`.
pub fn build_browser_router(state: Arc<BrowserState>) -> Router {
    let token = state.api_token.clone();

    let lifecycle_routes = Router::new()
        .route("/api/profiles/{id}", delete(handlers::delete_profile))
        .route("/api/profiles/{id}/stop", post(handlers::stop_profile))
        .with_state(Arc::clone(&state));

    let master_protected = shared_profile_routes(Arc::clone(&state))
        .merge(lifecycle_routes)
        .route_layer(middleware::from_fn_with_state(token, require_bearer_auth));

    let mcp_gateway = shared_mcp_gateway_routes(Arc::clone(&state));
    let public_routes = shared_public_routes(Arc::clone(&state));

    let standard_routes = Router::new()
        .route("/api/health", get(handlers::health))
        .with_state(state)
        .merge(public_routes)
        .merge(master_protected)
        .route_layer(RequestBodyLimitLayer::new(DEFAULT_HTTP_BODY_LIMIT_BYTES));

    standard_routes.merge(mcp_gateway)
}

/// Constant-time Bearer auth middleware accepting EITHER the master `ANTIDEBOT_API_TOKEN`
/// OR the target profile's own `gateway_token` (verified via constant-time SHA-256).
///
/// A `gateway_token` issued for profile A is strictly rejected for profile B.
pub async fn require_master_or_gateway_auth(
    State(state): State<Arc<BrowserState>>,
    AxumPath(profile_id): AxumPath<String>,
    req: Request,
    next: Next,
) -> Response {
    let expected_master = state.api_token.expose();
    if expected_master.is_empty() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "ANTIDEBOT_API_TOKEN is not configured" })),
        )
            .into_response();
    }

    let provided = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(token) = provided else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized: valid Bearer token required" })),
        )
            .into_response();
    };

    if ct_eq_str(token, expected_master) {
        return next.run(req).await;
    }

    if let Ok(Some(conn)) = state.store.get_mcp_connection(&profile_id) {
        if let Some(expected_hash) = conn.gateway_token_sha256.as_deref() {
            let provided_hash = sha256_hex(token);
            if ct_eq_str(&provided_hash, expected_hash) {
                return next.run(req).await;
            }
        }
    }

    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "unauthorized: valid Bearer token required" })),
    )
        .into_response()
}

/// Constant-time Bearer token authentication middleware shared by browser-only and full editions.
pub async fn require_bearer_auth(
    State(api_token): State<RedactedString>,
    req: Request,
    next: Next,
) -> Response {
    let expected = api_token.expose().as_bytes();
    if expected.is_empty() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "ANTIDEBOT_API_TOKEN is not configured" })),
        )
            .into_response();
    }

    let provided = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim);

    let authorized = match provided {
        Some(token) => {
            let tb = token.as_bytes();
            tb.len() == expected.len() && bool::from(tb.ct_eq(expected))
        }
        None => false,
    };

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized: valid Bearer token required" })),
        )
            .into_response();
    }

    next.run(req).await
}

/// Initializes `tracing-subscriber` with `RUST_LOG` or the provided default filter.
pub fn init_tracing(default_filter: &str) {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(default_filter)),
        )
        .init();
}

/// Parses environment variables, opens the SQLite store, reconciles surviving Chromium processes,
/// logs detected runtimes, and returns the listen address and [`BrowserState`].
pub async fn bootstrap_browser_state() -> (SocketAddr, Arc<BrowserState>) {
    let api_token_raw = std::env::var("ANTIDEBOT_API_TOKEN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let Some(token_value) = api_token_raw else {
        tracing::error!("ANTIDEBOT_API_TOKEN environment variable is required and must be non-empty");
        std::process::exit(1);
    };
    let api_token = RedactedString::new(token_value);

    let bind_raw = std::env::var("ANTIDEBOT_BIND").unwrap_or_else(|_| "0.0.0.0:3000".to_owned());
    let addr: SocketAddr = bind_raw.parse().unwrap_or_else(|err| {
        tracing::error!(bind = %bind_raw, error = %err, "invalid ANTIDEBOT_BIND address");
        std::process::exit(1);
    });

    let data_dir = std::env::var("ANTIDEBOT_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            if cfg!(target_os = "linux") {
                PathBuf::from("/data")
            } else {
                PathBuf::from("./data")
            }
        });

    if let Err(err) = std::fs::create_dir_all(&data_dir) {
        tracing::error!(dir = %data_dir.display(), error = %err, "failed to create data directory");
        std::process::exit(1);
    }

    let store_crypto = match McpCrypto::from_env() {
        Ok(c) => c,
        Err(err) => {
            tracing::error!(error = %err, "invalid ANTIDEBOT_ENCRYPTION_KEY format");
            std::process::exit(1);
        }
    };

    let db_path = data_dir.join("antidebot.sqlite");
    let store = match Store::open_with_crypto(&db_path, store_crypto.clone()) {
        Ok(s) => Arc::new(s),
        Err(err) => {
            tracing::error!(db = %db_path.display(), error = %err, "failed to open SQLite store");
            std::process::exit(1);
        }
    };
    if store_crypto.is_some() {
        tracing::info!("SQLite proxy_json transparent AES-256-GCM encryption enabled");
    }

    let launcher = Arc::new(Launcher::new(Arc::clone(&store), data_dir.clone()));

    match launcher.reconcile_survivors().await {
        Ok(recovered) if !recovered.is_empty() => {
            tracing::info!(
                count = recovered.len(),
                "reconciled surviving Chromium instances"
            );
        }
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(error = %err, "survivor reconciliation encountered an error");
        }
    }

    let runtimes = discover_runtimes(&data_dir, None);
    if let Some(primary) = runtimes.first() {
        tracing::info!(
            runtime_id = %primary.id,
            name = %primary.name,
            version = %primary.version,
            kind = ?primary.kind,
            path = %primary.executable_path,
            "detected primary Chromium runtime"
        );
    } else {
        tracing::warn!(
            "no Chromium runtime detected yet; bake aliasmode-chromium in /opt/antidebot/runtimes or set ANTIDEBOT_CHROMIUM_BIN"
        );
    }

    let mcp = match McpManager::from_env() {
        Ok(mgr) => {
            if mgr.is_encryption_configured() {
                tracing::info!("MCP gateway AES-256-GCM encryption configured");
            } else {
                tracing::warn!(
                    "ANTIDEBOT_ENCRYPTION_KEY is not set; core browser API works normally, MCP endpoints will return 503 mcp_encryption_not_configured"
                );
            }
            Arc::new(mgr)
        }
        Err(err) => {
            tracing::error!(error = %err, "invalid ANTIDEBOT_ENCRYPTION_KEY format");
            std::process::exit(1);
        }
    };

    let state = Arc::new(BrowserState {
        store,
        launcher,
        data_dir,
        api_token,
        mcp,
    });

    (addr, state)
}

/// Binds the TCP listener and serves the given Axum router with graceful Chromium & MCP shutdown.
pub async fn run_http_server(
    service_name: &str,
    addr: SocketAddr,
    app: Router,
    launcher: Arc<Launcher>,
    mcp: Arc<McpManager>,
) {
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(err) => {
            tracing::error!(addr = %addr, error = %err, "failed to bind TCP listener");
            std::process::exit(1);
        }
    };

    tracing::info!(addr = %addr, service = service_name, "HTTP server listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            tracing::info!("shutdown signal received; stopping running profiles and MCP listeners gracefully");
            mcp.cancel_all_pending().await;
            launcher.stop_all_graceful().await;
        })
        .await
        .unwrap_or_else(|err| {
            tracing::error!(error = %err, "HTTP server exited with error");
        });
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_oauth::McpPolicy;
    use axum::body::Body;
    use axum::http::Method;
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    use uuid::Uuid;

    fn test_browser_app() -> (Router, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "antidebot-browser-api-test-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let launcher = Arc::new(Launcher::new(Arc::clone(&store), dir.clone()));
        let state = Arc::new(BrowserState {
            store,
            launcher,
            data_dir: dir.clone(),
            api_token: RedactedString::new("browser-secret-token-42"),
            mcp: Arc::new(McpManager::new(None, McpPolicy::default())),
        });
        (build_browser_router(state), dir)
    }

    #[tokio::test]
    async fn browser_edition_exposes_profiles_and_omits_automation_routes() {
        let (app, dir) = test_browser_app();

        // 1. /api/health returns 200 without Authorization header and reports edition="browser"
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let health: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(health["edition"], "browser");
        assert_eq!(health["status"], "ok");

        // 1b. /api/oauth/client-metadata.json is mounted publicly without Bearer (404 when unconfigured)
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/oauth/client-metadata.json")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let meta_err: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(meta_err["error"], "oauth_public_base_url_not_configured");

        // 2. /api/profiles without token returns 401
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/profiles")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

        // 3. Automation endpoints do not exist in browser-only router (404 even with valid token)
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/profiles/test/run")
                    .header(header::AUTHORIZATION, "Bearer browser-secret-token-42")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"steps":[{"type":"snapshot"}]}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/jobs")
                    .header(header::AUTHORIZATION, "Bearer browser-secret-token-42")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        r#"{"profile_id":"test","steps":[{"type":"snapshot"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        // 4. Create, get, delete profile works & hides proxy credentials
        let create_body = json!({
            "name": "Browser Only Profile",
            "proxy": "socks5://proxy_user:super_secret_pw@198.51.100.10:1080",
            "platform_os": "linux"
        });
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/profiles")
                    .header(header::AUTHORIZATION, "Bearer browser-secret-token-42")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(create_body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let body_bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body_str = String::from_utf8_lossy(&body_bytes);
        assert!(!body_str.contains("super_secret_pw"));
        assert!(!body_str.contains("proxy_user"));

        let created: serde_json::Value = serde_json::from_slice(&body_bytes).unwrap();
        let pid = created["id"].as_str().unwrap().to_owned();

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/profiles/{pid}"))
                    .header(header::AUTHORIZATION, "Bearer browser-secret-token-42")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri(format!("/api/profiles/{pid}"))
                    .header(header::AUTHORIZATION, "Bearer browser-secret-token-42")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
