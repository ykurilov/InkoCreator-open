//! Comprehensive offline E2E & security tests for the per-profile OAuth MCP gateway.
//!
//! Strictly uses local mock HTTP proxy + local mock OAuth/MCP server — zero internet calls,
//! zero real accounts, zero Chromium processes required.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use antidebot_browser::api_browser::{build_browser_router, BrowserState};
use antidebot_browser::launcher::Launcher;
use antidebot_browser::mcp_crypto::{pkce_challenge_s256, McpCrypto};
use antidebot_browser::mcp_oauth::{
    McpManager, McpPolicy, DEFAULT_OAUTH_CALLBACK_PORT_END, DEFAULT_OAUTH_CALLBACK_PORT_START,
};
use antidebot_browser::mcp_proxy::{MCP_CLIENT_USER_AGENT, MEDIA_BROWSER_USER_AGENT};
use antidebot_browser::models::{ProfileUpdateInput, RedactedString};
use antidebot_browser::proxy::ProxyCheckOptions;
use antidebot_browser::store::Store;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Form, Json, Router};
use chrono::Utc;
use futures_util::future::join_all;
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const MASTER_TOKEN: &str = "master-test-token-999";
const TEST_ENC_KEY_HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// ============================================================================
// Local Mock HTTP Forward Proxy (tracks every proxied request & injects header)
// ============================================================================

struct MockProxyStats {
    requests: Mutex<Vec<String>>,
    total_count: AtomicUsize,
}

impl MockProxyStats {
    fn new() -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            total_count: AtomicUsize::new(0),
        }
    }

    fn count(&self) -> usize {
        self.total_count.load(Ordering::SeqCst)
    }

    fn recorded(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

/// Spawns a real HTTP forward proxy on `127.0.0.1:0` that:
/// - Logs and counts every request passing through it.
/// - Rewrites optional host alias (e.g. `public-cdn.example`) to `upstream_override` for SSRF redirect tests.
/// - Injects `X-Via-Mock-Proxy: 1` so the mock upstream can prove 100% of requests went via proxy.
async fn spawn_mock_http_proxy(
    alias_host: Option<(String, SocketAddr)>,
) -> (SocketAddr, Arc<MockProxyStats>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stats = Arc::new(MockProxyStats::new());
    let stats_bg = Arc::clone(&stats);

    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                break;
            };
            let stats_conn = Arc::clone(&stats_bg);
            let alias = alias_host.clone();
            tokio::spawn(async move {
                let _ = handle_mock_proxy_conn(socket, stats_conn, alias).await;
            });
        }
    });

    (addr, stats)
}

async fn handle_mock_proxy_conn(
    socket: TcpStream,
    stats: Arc<MockProxyStats>,
    alias_host: Option<(String, SocketAddr)>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(socket);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.trim().split_whitespace().collect();
    if parts.len() < 3 {
        return Ok(());
    }
    let method = parts[0].to_owned();
    let target = parts[1].to_owned();
    let version = parts[2].to_owned();

    let mut header_lines = Vec::new();
    let mut content_length: usize = 0;
    let mut is_chunked = false;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
            if k.eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
            if k.eq_ignore_ascii_case("proxy-connection")
                || k.eq_ignore_ascii_case("proxy-authorization")
            {
                continue;
            }
        }
        header_lines.push(trimmed.to_owned());
    }

    stats.total_count.fetch_add(1, Ordering::SeqCst);
    stats
        .requests
        .lock()
        .unwrap()
        .push(format!("{method} {target}"));

    if method.eq_ignore_ascii_case("CONNECT") {
        // Offline test harness guard: never open real external network connections during mock tests.
        let host_part = target.split(':').next().unwrap_or("");
        let is_local = host_part == "127.0.0.1"
            || host_part.eq_ignore_ascii_case("localhost")
            || alias_host
                .as_ref()
                .is_some_and(|(alias, _)| host_part.eq_ignore_ascii_case(alias));
        if !is_local {
            let mut client = reader.into_inner();
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                .await;
            let _ = client.shutdown().await;
            return Ok(());
        }
        let mut upstream = TcpStream::connect(&target).await?;
        let mut client = reader.into_inner();
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        return Ok(());
    }

    let parsed = Url::parse(&target).map_err(|e| std::io::Error::other(e.to_string()))?;
    let host = parsed.host_str().unwrap_or("127.0.0.1");
    let port = parsed.port_or_known_default().unwrap_or(80);

    let connect_addr = if let Some((ref alias, target_addr)) = alias_host {
        if host.eq_ignore_ascii_case(alias) {
            target_addr.to_string()
        } else {
            format!("{host}:{port}")
        }
    } else {
        format!("{host}:{port}")
    };

    let mut path_and_query = parsed.path().to_owned();
    if let Some(q) = parsed.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }

    let mut upstream = TcpStream::connect(&connect_addr).await?;
    let mut out = format!("{method} {path_and_query} {version}\r\n");
    for h in &header_lines {
        if h.to_ascii_lowercase().starts_with("connection:") {
            continue;
        }
        out.push_str(h);
        out.push_str("\r\n");
    }
    out.push_str("Connection: close\r\n");
    out.push_str("X-Via-Mock-Proxy: 1\r\n\r\n");

    upstream.write_all(out.as_bytes()).await?;
    if is_chunked {
        loop {
            let mut size_line = String::new();
            let n = reader.read_line(&mut size_line).await?;
            if n == 0 {
                // Client aborted mid-stream; close upstream cleanly without hanging.
                let _ = upstream.shutdown().await;
                return Ok(());
            }
            upstream.write_all(size_line.as_bytes()).await?;
            let size_hex = size_line.split(';').next().unwrap_or("").trim();
            let chunk_size = usize::from_str_radix(size_hex, 16).unwrap_or(0);
            if chunk_size == 0 {
                // Forward trailing CRLF / trailers until empty line.
                loop {
                    let mut trailer = String::new();
                    let tn = reader.read_line(&mut trailer).await?;
                    if tn == 0 {
                        break;
                    }
                    upstream.write_all(trailer.as_bytes()).await?;
                    if trailer == "\r\n" || trailer == "\n" {
                        break;
                    }
                }
                break;
            }
            let mut chunk_buf = vec![0u8; chunk_size + 2];
            if reader.read_exact(&mut chunk_buf).await.is_err() {
                let _ = upstream.shutdown().await;
                return Ok(());
            }
            upstream.write_all(&chunk_buf).await?;
        }
    } else if content_length > 0 {
        let mut limited = (&mut reader).take(content_length as u64);
        tokio::io::copy(&mut limited, &mut upstream).await?;
    }
    upstream.flush().await?;

    let mut client = reader.into_inner();
    let _ = tokio::io::copy(&mut upstream, &mut client).await;
    let _ = client.shutdown().await;
    Ok(())
}

// ============================================================================
// Local Mock OAuth 2.0 + Streamable HTTP MCP + Media Server
// ============================================================================

struct RegisteredClient {
    client_id: String,
    client_name: String,
    redirect_uri: String,
}

#[derive(Clone, Debug)]
struct RecordedUpload {
    endpoint: String,
    method: String,
    headers: Vec<(String, String)>,
    body_len: usize,
    body_sample: Vec<u8>,
}

struct MockOAuthMcpState {
    base_url: String,
    direct_requests_without_proxy: AtomicUsize,
    total_requests: AtomicUsize,
    dcr_counter: AtomicUsize,
    refresh_counter: AtomicUsize,
    refresh_delay: Duration,
    mcp_post_delay: Duration,
    mcp_post_in_flight: AtomicUsize,
    max_mcp_post_in_flight: AtomicUsize,
    mcp_post_timings: Mutex<Vec<(Instant, Instant)>>,
    recorded_headers: Mutex<Vec<(String, Vec<(String, String)>)>>,
    recorded_uploads: Mutex<Vec<RecordedUpload>>,
    sse_close_notify: Arc<tokio::sync::Notify>,
    clients: Mutex<Vec<RegisteredClient>>,
    valid_access_tokens: Mutex<HashMap<String, String>>, // access_token -> client_id
    valid_refresh_tokens: Mutex<HashMap<String, String>>, // refresh_token -> client_id
    expected_code_challenge: Mutex<Option<String>>,
}

impl MockOAuthMcpState {
    fn new(base_url: String, refresh_delay: Duration, mcp_post_delay: Duration) -> Self {
        Self {
            base_url,
            direct_requests_without_proxy: AtomicUsize::new(0),
            total_requests: AtomicUsize::new(0),
            dcr_counter: AtomicUsize::new(0),
            refresh_counter: AtomicUsize::new(0),
            refresh_delay,
            mcp_post_delay,
            mcp_post_in_flight: AtomicUsize::new(0),
            max_mcp_post_in_flight: AtomicUsize::new(0),
            mcp_post_timings: Mutex::new(Vec::new()),
            recorded_headers: Mutex::new(Vec::new()),
            recorded_uploads: Mutex::new(Vec::new()),
            sse_close_notify: Arc::new(tokio::sync::Notify::new()),
            clients: Mutex::new(Vec::new()),
            valid_access_tokens: Mutex::new(HashMap::new()),
            valid_refresh_tokens: Mutex::new(HashMap::new()),
            expected_code_challenge: Mutex::new(None),
        }
    }

    fn record_hit(&self, endpoint: &str, headers: &HeaderMap) {
        self.total_requests.fetch_add(1, Ordering::SeqCst);
        let via_proxy = headers
            .get("x-via-mock-proxy")
            .and_then(|v| v.to_str().ok())
            == Some("1");
        if !via_proxy {
            self.direct_requests_without_proxy
                .fetch_add(1, Ordering::SeqCst);
        }
        let pairs: Vec<(String, String)> = headers
            .iter()
            .filter_map(|(k, v)| {
                let name = k.as_str().to_ascii_lowercase();
                if name == "x-via-mock-proxy" {
                    return None;
                }
                Some((name, v.to_str().unwrap_or("").to_owned()))
            })
            .collect();
        self.recorded_headers
            .lock()
            .unwrap()
            .push((endpoint.to_owned(), pairs));
    }

    fn is_valid_bearer(&self, headers: &HeaderMap) -> bool {
        let Some(token) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
        else {
            return false;
        };
        self.valid_access_tokens.lock().unwrap().contains_key(token)
    }
}

async fn spawn_mock_oauth_mcp_server(
    refresh_delay: Duration,
) -> (SocketAddr, Arc<MockOAuthMcpState>) {
    spawn_mock_oauth_mcp_server_with_delays(refresh_delay, Duration::ZERO).await
}

async fn spawn_mock_oauth_mcp_server_with_delays(
    refresh_delay: Duration,
    mcp_post_delay: Duration,
) -> (SocketAddr, Arc<MockOAuthMcpState>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let state = Arc::new(MockOAuthMcpState::new(base_url, refresh_delay, mcp_post_delay));

    let app = Router::new()
        .route("/ip", get(mock_ip))
        .route(
            "/.well-known/oauth-protected-resource/v1/mcp",
            get(mock_protected_resource),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(mock_auth_server_meta),
        )
        .route("/register", post(mock_dcr_register))
        .route("/token", post(mock_token_endpoint))
        .route(
            "/v1/mcp",
            post(mock_mcp_post).get(mock_mcp_get).delete(mock_mcp_delete),
        )
        .route("/media/img.png", get(mock_media_public))
        .route("/media/auth.png", get(mock_media_auth))
        .route("/media/big", get(mock_media_big))
        .route("/media/big-chunked", get(mock_media_big_chunked))
        .route(
            "/storage/upload",
            put(mock_storage_upload)
                .post(mock_storage_upload)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/storage/upload-oauth",
            put(mock_storage_upload_oauth)
                .post(mock_storage_upload_oauth)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/storage/upload-expired",
            put(mock_storage_upload_expired)
                .post(mock_storage_upload_expired)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/redirect-loopback", get(mock_redirect_loopback))
        .route("/redirect-private", get(mock_redirect_private))
        .with_state(Arc::clone(&state));

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    (addr, state)
}

async fn mock_ip(State(st): State<Arc<MockOAuthMcpState>>, headers: HeaderMap) -> Json<Value> {
    st.record_hit("ip", &headers);
    Json(json!({ "ip": "203.0.113.77" }))
}

async fn mock_protected_resource(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Json<Value> {
    st.record_hit("discovery_prm", &headers);
    Json(json!({
        "resource": format!("{}/v1/mcp", st.base_url),
        "authorization_servers": [st.base_url],
        "scopes_supported": ["mcp:read", "mcp:write"]
    }))
}

async fn mock_auth_server_meta(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Json<Value> {
    st.record_hit("discovery_asm", &headers);
    Json(json!({
        "issuer": st.base_url,
        "authorization_endpoint": format!("{}/authorize", st.base_url),
        "token_endpoint": format!("{}/token", st.base_url),
        "registration_endpoint": format!("{}/register", st.base_url),
        "scopes_supported": ["mcp:read", "mcp:write"]
    }))
}

#[derive(Deserialize)]
struct DcrBody {
    client_name: String,
    redirect_uris: Vec<String>,
}

async fn mock_dcr_register(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
    Json(body): Json<DcrBody>,
) -> (StatusCode, Json<Value>) {
    st.record_hit("dcr", &headers);
    let idx = st.dcr_counter.fetch_add(1, Ordering::SeqCst) + 1;
    let client_id = format!("dcr-client-{idx}");
    st.clients.lock().unwrap().push(RegisteredClient {
        client_id: client_id.clone(),
        client_name: body.client_name,
        redirect_uri: body.redirect_uris.first().cloned().unwrap_or_default(),
    });
    (
        StatusCode::CREATED,
        Json(json!({
            "client_id": client_id,
            "token_endpoint_auth_method": "none"
        })),
    )
}

#[derive(Deserialize)]
struct TokenForm {
    grant_type: String,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    code_verifier: Option<String>,
    #[serde(default)]
    redirect_uri: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
}

async fn mock_token_endpoint(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
    Form(form): Form<TokenForm>,
) -> Response {
    st.record_hit("token", &headers);
    let client_id = form.client_id.clone().unwrap_or_default();

    match form.grant_type.as_str() {
        "authorization_code" => {
            if form.code.as_deref() != Some("mock-auth-code-123") {
                return (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid_grant" })))
                    .into_response();
            }
            let verifier = form.code_verifier.as_deref().unwrap_or("");
            if let Some(expected_challenge) = st.expected_code_challenge.lock().unwrap().clone() {
                if pkce_challenge_s256(verifier) != expected_challenge {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "invalid_pkce" })),
                    )
                        .into_response();
                }
            }
            let known = st
                .clients
                .lock()
                .unwrap()
                .iter()
                .any(|c| c.client_id == client_id && Some(c.redirect_uri.as_str()) == form.redirect_uri.as_deref());
            if !known {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "unknown_client" })),
                )
                    .into_response();
            }

            let access = format!("mock-access-{}-{}", client_id, Uuid::new_v4().simple());
            let refresh = format!("mock-refresh-{}-{}", client_id, Uuid::new_v4().simple());
            st.valid_access_tokens
                .lock()
                .unwrap()
                .insert(access.clone(), client_id.clone());
            st.valid_refresh_tokens
                .lock()
                .unwrap()
                .insert(refresh.clone(), client_id);

            (
                StatusCode::OK,
                Json(json!({
                    "access_token": access,
                    "refresh_token": refresh,
                    "token_type": "Bearer",
                    "expires_in": 3600
                })),
            )
                .into_response()
        }
        "refresh_token" => {
            st.refresh_counter.fetch_add(1, Ordering::SeqCst);
            if !st.refresh_delay.is_zero() {
                tokio::time::sleep(st.refresh_delay).await;
            }
            let rt = form.refresh_token.unwrap_or_default();
            let valid_owner = st.valid_refresh_tokens.lock().unwrap().get(&rt).cloned();
            if valid_owner.as_deref() != Some(client_id.as_str()) {
                return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "invalid_grant" })))
                    .into_response();
            }
            let new_access = format!("mock-access-refreshed-{}", Uuid::new_v4().simple());
            let new_refresh = format!("mock-refresh-rotated-{}", Uuid::new_v4().simple());
            st.valid_access_tokens
                .lock()
                .unwrap()
                .insert(new_access.clone(), client_id.clone());
            st.valid_refresh_tokens
                .lock()
                .unwrap()
                .insert(new_refresh.clone(), client_id);

            (
                StatusCode::OK,
                Json(json!({
                    "access_token": new_access,
                    "refresh_token": new_refresh,
                    "token_type": "Bearer",
                    "expires_in": 3600
                })),
            )
                .into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "unsupported_grant_type" })),
        )
            .into_response(),
    }
}

async fn mock_mcp_post(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    st.record_hit("mcp_post", &headers);
    if !st.is_valid_bearer(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }

    let current = st.mcp_post_in_flight.fetch_add(1, Ordering::SeqCst) + 1;
    st.max_mcp_post_in_flight
        .fetch_max(current, Ordering::SeqCst);
    let started_at = Instant::now();
    if !st.mcp_post_delay.is_zero() {
        tokio::time::sleep(st.mcp_post_delay).await;
    }
    let finished_at = Instant::now();
    st.mcp_post_timings
        .lock()
        .unwrap()
        .push((started_at, finished_at));
    st.mcp_post_in_flight.fetch_sub(1, Ordering::SeqCst);

    let session_id = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("sess-initial-1")
        .to_owned();

    let wants_sse = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("text/event-stream"));

    if wants_sse {
        let chunks: Vec<Result<Bytes, std::io::Error>> = vec![
            Ok(Bytes::from("event: message\ndata: {\"step\":1}\n\n")),
            Ok(Bytes::from("event: message\ndata: {\"step\":2}\n\n")),
        ];
        let stream = futures_util::stream::iter(chunks);
        let mut resp_headers = HeaderMap::new();
        resp_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream"),
        );
        resp_headers.insert(
            HeaderName::from_static("mcp-session-id"),
            HeaderValue::from_str(&session_id).unwrap(),
        );
        return (StatusCode::OK, resp_headers, Body::from_stream(stream)).into_response();
    }

    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        HeaderName::from_static("mcp-session-id"),
        HeaderValue::from_str(&session_id).unwrap(),
    );
    (
        StatusCode::OK,
        resp_headers,
        Json(json!({
            "jsonrpc": "2.0",
            "id": parsed.get("id").cloned().unwrap_or(json!(1)),
            "result": { "ok": true, "echo_method": parsed.get("method").cloned().unwrap_or(Value::Null) }
        })),
    )
        .into_response()
}

async fn mock_mcp_get(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("mcp_get", &headers);
    if !st.is_valid_bearer(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }
    let session_id = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("sess-get-1")
        .to_owned();

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream"),
    );
    resp_headers.insert(
        HeaderName::from_static("mcp-session-id"),
        HeaderValue::from_str(&session_id).unwrap(),
    );

    if session_id == "sess-hold-open" {
        let notify = Arc::clone(&st.sse_close_notify);
        let stream = futures_util::stream::unfold(0u8, move |step| {
            let notify = Arc::clone(&notify);
            async move {
                match step {
                    0 => Some((Ok::<Bytes, std::io::Error>(Bytes::from("id: 1\ndata: {\"open\":true}\n\n")), 1)),
                    1 => {
                        notify.notified().await;
                        Some((Ok(Bytes::from("id: 2\ndata: {\"closed\":true}\n\n")), 2))
                    }
                    _ => None,
                }
            }
        });
        return (StatusCode::OK, resp_headers, Body::from_stream(stream)).into_response();
    }

    let chunks: Vec<Result<Bytes, std::io::Error>> = vec![
        Ok(Bytes::from("id: 1\ndata: {\"ping\":true}\n\n")),
        Ok(Bytes::from("id: 2\ndata: {\"done\":true}\n\n")),
    ];
    let stream = futures_util::stream::iter(chunks);
    (StatusCode::OK, resp_headers, Body::from_stream(stream)).into_response()
}

async fn mock_mcp_delete(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("mcp_delete", &headers);
    if !st.is_valid_bearer(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
    }
    let session_id = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let mut resp_headers = HeaderMap::new();
    if !session_id.is_empty() {
        resp_headers.insert(
            HeaderName::from_static("mcp-session-id"),
            HeaderValue::from_str(&session_id).unwrap(),
        );
    }
    (StatusCode::OK, resp_headers, Json(json!({ "closed": true }))).into_response()
}

async fn mock_media_public(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("media_public", &headers);
    let png_magic: &'static [u8] = b"\x89PNG\r\n\x1a\nmock-image-bytes";
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "image/png")],
        png_magic,
    )
        .into_response()
}

async fn mock_media_auth(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("media_auth", &headers);
    if !st.is_valid_bearer(&headers) {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "audio/mpeg")],
        b"ID3mock-audio-bytes".as_slice(),
    )
        .into_response()
}

async fn mock_media_big(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("media_big", &headers);
    let data = vec![b'A'; 2048];
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        data,
    )
        .into_response()
}

async fn mock_media_big_chunked(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("media_big_chunked", &headers);
    let chunks: Vec<Result<Bytes, std::io::Error>> = (0..4)
        .map(|_| Ok(Bytes::from(vec![b'B'; 512])))
        .collect();
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        Body::from_stream(futures_util::stream::iter(chunks)),
    )
        .into_response()
}

async fn mock_redirect_loopback(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("redirect_loopback", &headers);
    (
        StatusCode::FOUND,
        [(header::LOCATION, "http://127.0.0.1:9999/secret")],
        "",
    )
        .into_response()
}

async fn mock_redirect_private(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
) -> Response {
    st.record_hit("redirect_private", &headers);
    (
        StatusCode::FOUND,
        [(header::LOCATION, "https://10.0.0.1/admin")],
        "",
    )
        .into_response()
}

fn collect_upload_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter_map(|(k, v)| {
            let name = k.as_str().to_ascii_lowercase();
            if name == "x-via-mock-proxy" {
                return None;
            }
            Some((name, v.to_str().unwrap_or("").to_owned()))
        })
        .collect()
}

async fn mock_storage_upload(
    State(st): State<Arc<MockOAuthMcpState>>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.record_hit("storage_upload", &headers);
    let Ok(collected) = body.collect().await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let bytes = collected.to_bytes();
    let sample_len = bytes.len().min(64 * 1024);
    st.recorded_uploads.lock().unwrap().push(RecordedUpload {
        endpoint: "storage_upload".to_owned(),
        method: method.as_str().to_owned(),
        headers: collect_upload_headers(&headers),
        body_len: bytes.len(),
        body_sample: bytes[..sample_len].to_vec(),
    });
    (
        StatusCode::OK,
        [
            (header::ETAG, "\"mock-etag-abcdef\""),
            (header::CONTENT_TYPE, "application/json"),
        ],
        json!({ "uploaded": true, "bytes": bytes.len() }).to_string(),
    )
        .into_response()
}

async fn mock_storage_upload_oauth(
    State(st): State<Arc<MockOAuthMcpState>>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.record_hit("storage_upload_oauth", &headers);
    if !st.is_valid_bearer(&headers) {
        return (StatusCode::UNAUTHORIZED, "missing or invalid oauth bearer").into_response();
    }
    let Ok(collected) = body.collect().await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let bytes = collected.to_bytes();
    let sample_len = bytes.len().min(64 * 1024);
    st.recorded_uploads.lock().unwrap().push(RecordedUpload {
        endpoint: "storage_upload_oauth".to_owned(),
        method: method.as_str().to_owned(),
        headers: collect_upload_headers(&headers),
        body_len: bytes.len(),
        body_sample: bytes[..sample_len].to_vec(),
    });
    (
        StatusCode::CREATED,
        [(header::ETAG, "\"oauth-etag-1\"")],
        "",
    )
        .into_response()
}

async fn mock_storage_upload_expired(
    State(st): State<Arc<MockOAuthMcpState>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.record_hit("storage_upload_expired", &headers);
    let _ = body.collect().await;
    let mut err_xml = String::from(
        "<Error><Code>AccessDenied</Code><Message>Request has expired</Message><Detail>",
    );
    err_xml.push_str(&"X".repeat(3000));
    err_xml.push_str("</Detail></Error>");
    (
        StatusCode::FORBIDDEN,
        [(header::CONTENT_TYPE, "application/xml")],
        err_xml,
    )
        .into_response()
}

// ============================================================================
// Test Harness Helpers
// ============================================================================

struct TestHarness {
    app: Router,
    state: Arc<BrowserState>,
    dir: PathBuf,
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn build_harness(crypto: Option<McpCrypto>, policy: McpPolicy) -> TestHarness {
    let dir = std::env::temp_dir().join(format!("antidebot-mcp-test-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Arc::new(Store::open_in_memory().unwrap());
    let launcher = Arc::new(Launcher::new(Arc::clone(&store), dir.clone()));
    let mcp = Arc::new(McpManager::new(crypto, policy));
    let state = Arc::new(BrowserState {
        store,
        launcher,
        data_dir: dir.clone(),
        api_token: RedactedString::new(MASTER_TOKEN),
        mcp,
    });
    let app = build_browser_router(Arc::clone(&state));
    TestHarness { app, state, dir }
}

fn offline_proxy_check_opts(mock_server_url: &str) -> ProxyCheckOptions {
    ProxyCheckOptions {
        attempt_count: 1,
        timeout: Duration::from_secs(5),
        egress_urls: vec![format!("{mock_server_url}/ip")],
        skip_geoip: true,
        direct_override: Some(Some("198.51.100.1".to_owned())),
        allow_loopback_targets_for_test: true,
        ..ProxyCheckOptions::default()
    }
}

async fn send_json(
    app: &Router,
    method: Method,
    uri: &str,
    bearer: &str,
    body: Option<Value>,
) -> (StatusCode, HeaderMap, Bytes) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::AUTHORIZATION, format!("Bearer {bearer}"));
    let body = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let resp = app.clone().oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, headers, bytes)
}

async fn create_profile(app: &Router, id: &str, proxy: Option<&str>) {
    let mut payload = json!({
        "id": id,
        "name": format!("Profile {id}"),
        "platform_os": "linux"
    });
    if let Some(p) = proxy {
        payload["proxy"] = json!(p);
    }
    let (status, _, bytes) =
        send_json(app, Method::POST, "/api/profiles", MASTER_TOKEN, Some(payload)).await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create_profile failed: {}",
        String::from_utf8_lossy(&bytes)
    );
}

async fn complete_oauth_flow(
    app: &Router,
    mock_srv: &MockOAuthMcpState,
    profile_id: &str,
    mcp_url: &str,
) -> Value {
    let (status, _, bytes) = send_json(
        app,
        Method::POST,
        &format!("/api/profiles/{profile_id}/mcp/connect"),
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "open_in_browser": true
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "connect failed: {}",
        String::from_utf8_lossy(&bytes)
    );
    let connect_json: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(connect_json["status"], "pending");
    assert_eq!(connect_json["opened_in_browser"], false);

    let authorize_url = Url::parse(connect_json["authorize_url"].as_str().unwrap()).unwrap();
    let query_map: HashMap<String, String> = authorize_url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let state_param = query_map.get("state").expect("state in authorize_url");
    let challenge = query_map
        .get("code_challenge")
        .expect("code_challenge in authorize_url");
    assert_eq!(
        query_map.get("code_challenge_method").map(String::as_str),
        Some("S256")
    );
    *mock_srv.expected_code_challenge.lock().unwrap() = Some(challenge.clone());

    let redirect_uri = connect_json["redirect_uri"].as_str().unwrap();
    assert!(redirect_uri.starts_with("http://127.0.0.1:"));

    // Simulate Chromium redirecting to local ephemeral callback server.
    let cb_client = reqwest::Client::builder().no_proxy().build().unwrap();
    let cb_resp = cb_client
        .get(format!(
            "{redirect_uri}?code=mock-auth-code-123&state={state_param}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(cb_resp.status(), reqwest::StatusCode::OK);
    let html = cb_resp.text().await.unwrap();
    assert!(html.contains("Готово! MCP подключён"));

    connect_json
}

// ============================================================================
// Tests (covering all 8 sections of the test specification)
// ============================================================================

#[tokio::test]
async fn unconfigured_encryption_key_returns_503_on_mcp_while_core_routes_work() {
    let h = build_harness(None, McpPolicy::default());

    // Core endpoints still work normally
    let resp = h
        .app
        .clone()
        .oneshot(Request::builder().uri("/api/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let health: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(health["version"], env!("CARGO_PKG_VERSION"));

    create_profile(&h.app, "p-no-key", None).await;

    for (method, path, body) in [
        (Method::GET, "/api/profiles/p-no-key/mcp/status", None),
        (
            Method::POST,
            "/api/profiles/p-no-key/mcp/connect",
            Some(json!({"mcp_url": "https://example.com/mcp"})),
        ),
        (Method::POST, "/api/profiles/p-no-key/mcp/token/rotate", None),
        (Method::DELETE, "/api/profiles/p-no-key/mcp/disconnect", None),
        (Method::POST, "/api/profiles/p-no-key/mcp", Some(json!({}))),
        (
            Method::POST,
            "/api/profiles/p-no-key/mcp/fetch-media",
            Some(json!({"url": "https://example.com/a.png"})),
        ),
        (
            Method::POST,
            "/api/profiles/p-no-key/mcp/upload-media?url=https%3A%2F%2Fexample.com%2Fup.png",
            None,
        ),
    ] {
        let (status, _, bytes) = send_json(&h.app, method, path, MASTER_TOKEN, body).await;
        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "expected 503 for {path}, got {status}: {}",
            String::from_utf8_lossy(&bytes)
        );
        let err: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(err["error"], "mcp_encryption_not_configured");
    }
}

#[tokio::test]
async fn full_e2e_oauth_mcp_via_mock_proxy_stopped_chromium_and_distinct_dcr_clients() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, proxy_stats) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto), policy);

    let proxy_url = format!("http://proxyuser:secret_proxy_pw@{proxy_addr}");
    create_profile(&h.app, "prof-a", Some(&proxy_url)).await;
    create_profile(&h.app, "prof-b", Some(&proxy_url)).await;

    let mcp_url = format!("http://{mock_addr}/v1/mcp");

    // 1. Connect Profile A & Profile B without ever starting Chromium
    complete_oauth_flow(&h.app, &mock_srv, "prof-a", &mcp_url).await;
    complete_oauth_flow(&h.app, &mock_srv, "prof-b", &mcp_url).await;

    // 2. Verify two distinct DCR client_ids were registered
    let conn_a = h.state.store.get_mcp_connection("prof-a").unwrap().unwrap();
    let conn_b = h.state.store.get_mcp_connection("prof-b").unwrap().unwrap();
    assert_ne!(
        conn_a.client_id, conn_b.client_id,
        "each profile must register its own DCR client_id"
    );
    assert!(conn_a.access_token_enc.as_deref().unwrap().starts_with("v1:"));
    assert!(conn_a.refresh_token_enc.as_deref().unwrap().starts_with("v1:"));

    // 3. Rotate gateway_token for Profile A
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/prof-a/mcp/token/rotate",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rot: Value = serde_json::from_slice(&bytes).unwrap();
    let gw_token_a = rot["gateway_token"].as_str().unwrap().to_owned();
    assert!(gw_token_a.starts_with("adb_mcp_"));

    // 4. Status endpoint returns no secrets (works with gateway_token and stopped Chromium)
    let (status, _, bytes) = send_json(
        &h.app,
        Method::GET,
        "/api/profiles/prof-a/mcp/status",
        &gw_token_a,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let raw_status = String::from_utf8_lossy(&bytes);
    assert!(!raw_status.contains("mock-access"));
    assert!(!raw_status.contains("mock-refresh"));
    assert!(!raw_status.contains("adb_mcp_"));
    assert!(!raw_status.contains("secret_proxy_pw"));
    let st_json: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(st_json["status"], "connected");
    assert_eq!(st_json["has_refresh_token"], true);
    assert_eq!(st_json["has_gateway_token"], true);

    // 5. POST /mcp JSON-RPC with Mcp-Session-Id propagation
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/profiles/prof-a/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("mcp-session-id", "sess-client-77")
        .body(Body::from(
            json!({"jsonrpc":"2.0","id":7,"method":"tools/list"}).to_string(),
        ))
        .unwrap();
    let resp = h.app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get("mcp-session-id").unwrap(),
        "sess-client-77"
    );
    let mcp_res: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(mcp_res["id"], 7);
    assert_eq!(mcp_res["result"]["echo_method"], "tools/list");

    // 6. GET /mcp (SSE) & POST /mcp (SSE)
    let get_sse = Request::builder()
        .method(Method::GET)
        .uri("/api/profiles/prof-a/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
        .header(header::ACCEPT, "text/event-stream")
        .header("mcp-session-id", "sess-sse-42")
        .body(Body::empty())
        .unwrap();
    let resp = h.app.clone().oneshot(get_sse).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("x-accel-buffering").unwrap(), "no");
    assert_eq!(resp.headers().get(header::CACHE_CONTROL).unwrap(), "no-cache");
    assert_eq!(resp.headers().get("mcp-session-id").unwrap(), "sess-sse-42");
    let sse_text = String::from_utf8(
        resp.into_body().collect().await.unwrap().to_bytes().to_vec(),
    )
    .unwrap();
    assert!(sse_text.contains("{\"ping\":true}"));
    assert!(sse_text.contains("{\"done\":true}"));

    let post_sse = Request::builder()
        .method(Method::POST)
        .uri("/api/profiles/prof-a/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
        .header(header::ACCEPT, "text/event-stream")
        .header(header::CONTENT_TYPE, "application/json")
        .header("mcp-session-id", "sess-post-sse")
        .body(Body::from(r#"{"jsonrpc":"2.0","id":8,"method":"tools/call"}"#))
        .unwrap();
    let resp = h.app.clone().oneshot(post_sse).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(resp.headers().get("x-accel-buffering").unwrap(), "no");
    assert_eq!(resp.headers().get("mcp-session-id").unwrap(), "sess-post-sse");
    let post_sse_text = String::from_utf8(
        resp.into_body().collect().await.unwrap().to_bytes().to_vec(),
    )
    .unwrap();
    assert!(post_sse_text.contains("{\"step\":1}"));
    assert!(post_sse_text.contains("{\"step\":2}"));

    // 7. DELETE /mcp
    let del_req = Request::builder()
        .method(Method::DELETE)
        .uri("/api/profiles/prof-a/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
        .header("mcp-session-id", "sess-client-77")
        .body(Body::empty())
        .unwrap();
    let resp = h.app.clone().oneshot(del_req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get("mcp-session-id").unwrap(),
        "sess-client-77"
    );

    // 8. POST /mcp/fetch-media (both public and use_oauth=true)
    let (status, headers, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/prof-a/mcp/fetch-media",
        &gw_token_a,
        Some(json!({
            "url": format!("http://{mock_addr}/media/img.png"),
            "use_oauth": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get(header::CONTENT_TYPE).unwrap(), "image/png");
    assert_eq!(&bytes[..], b"\x89PNG\r\n\x1a\nmock-image-bytes");

    let (status, headers, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/prof-a/mcp/fetch-media",
        &gw_token_a,
        Some(json!({
            "url": format!("http://{mock_addr}/media/auth.png"),
            "use_oauth": true
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get(header::CONTENT_TYPE).unwrap(), "audio/mpeg");
    assert_eq!(&bytes[..], b"ID3mock-audio-bytes");

    // 9. Verify 100% of upstream requests passed through the mock HTTP proxy (0 direct leaks!)
    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0,
        "ZERO direct requests allowed to reach upstream MCP/OAuth server!"
    );
    assert!(
        proxy_stats.count() >= 10,
        "expected all discovery, DCR, token, MCP, and media calls to pass through proxy, got {:?}",
        proxy_stats.recorded()
    );

    // 10. Disconnect Profile A and confirm gateway_token is revoked
    let (status, _, _) = send_json(
        &h.app,
        Method::DELETE,
        "/api/profiles/prof-a/mcp/disconnect",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(h.state.store.get_mcp_connection("prof-a").unwrap().is_none());

    let (status, _, _) = send_json(
        &h.app,
        Method::GET,
        "/api/profiles/prof-a/mcp/status",
        &gw_token_a,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 11. Deleting Profile B cascades mcp_connections
    let (status, _, _) = send_json(
        &h.app,
        Method::DELETE,
        "/api/profiles/prof-b",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(h.state.store.get_mcp_connection("prof-b").unwrap().is_none());
}

#[tokio::test]
async fn fail_closed_when_proxy_missing_quarantined_or_dead() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, _) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto), policy);
    let mcp_url = format!("http://{mock_addr}/v1/mcp");

    // 1. Missing proxy -> 409 proxy_required
    create_profile(&h.app, "no-proxy", None).await;
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/no-proxy/mcp/connect",
        MASTER_TOKEN,
        Some(json!({ "mcp_url": mcp_url })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
        "proxy_required"
    );

    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/no-proxy/mcp",
        MASTER_TOKEN,
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
        "proxy_required"
    );

    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/no-proxy/mcp/fetch-media",
        MASTER_TOKEN,
        Some(json!({ "url": format!("http://{mock_addr}/media/img.png") })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
        "proxy_required"
    );

    // 2. Quarantined proxy -> 409 proxy_quarantined + status="quarantined"
    create_profile(&h.app, "quar-prof", Some(&format!("http://{proxy_addr}"))).await;
    complete_oauth_flow(&h.app, &mock_srv, "quar-prof", &mcp_url).await;
    let hits_before = mock_srv.total_requests.load(Ordering::SeqCst);

    h.state
        .store
        .update_profile(
            "quar-prof",
            ProfileUpdateInput {
                proxy_error: Some("Proxy auth failed (HTTP 407)".to_owned()),
                ..ProfileUpdateInput::default()
            },
        )
        .unwrap();

    let (status, _, bytes) = send_json(
        &h.app,
        Method::GET,
        "/api/profiles/quar-prof/mcp/status",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let st: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(st["status"], "quarantined");
    assert_eq!(st["proxy_status"], "quarantined");

    for (path, body) in [
        (
            "/api/profiles/quar-prof/mcp/connect",
            json!({ "mcp_url": mcp_url }),
        ),
        ("/api/profiles/quar-prof/mcp", json!({"jsonrpc": "2.0"})),
        (
            "/api/profiles/quar-prof/mcp/fetch-media",
            json!({ "url": format!("http://{mock_addr}/media/img.png") }),
        ),
    ] {
        let (status, _, bytes) =
            send_json(&h.app, Method::POST, path, MASTER_TOKEN, Some(body)).await;
        assert_eq!(status, StatusCode::CONFLICT, "expected 409 on {path}");
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
            "proxy_quarantined"
        );
    }

    // 3. Dead proxy (unbound port) -> 503 proxy_unavailable, 0 direct hits on mock MCP!
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);

    create_profile(
        &h.app,
        "dead-proxy",
        Some(&format!("http://127.0.0.1:{dead_port}")),
    )
    .await;
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/dead-proxy/mcp/connect",
        MASTER_TOKEN,
        Some(json!({ "mcp_url": mcp_url })),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
        "proxy_unavailable"
    );

    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/dead-proxy/mcp/fetch-media",
        MASTER_TOKEN,
        Some(json!({ "url": format!("http://{mock_addr}/media/img.png") })),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
        "proxy_unavailable"
    );

    assert_eq!(
        mock_srv.total_requests.load(Ordering::SeqCst),
        hits_before,
        "mock MCP server must receive 0 direct requests when proxy is missing, quarantined, or dead!"
    );
}

#[tokio::test]
async fn concurrent_single_flight_refresh_executes_only_once_for_five_parallel_calls() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::from_millis(80)).await;
    let (proxy_addr, _) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        mcp_min_gap_ms: 0,
        mcp_max_gap_ms: 0,
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto.clone()), policy);

    create_profile(&h.app, "sf-prof", Some(&format!("http://{proxy_addr}"))).await;
    let mcp_url = format!("http://{mock_addr}/v1/mcp");
    complete_oauth_flow(&h.app, &mock_srv, "sf-prof", &mcp_url).await;

    // Force stored access_token to be expired and invalid on upstream
    let stale_enc = crypto.encrypt("expired-stale-token").unwrap();
    h.state
        .store
        .update_mcp_tokens(
            "sf-prof",
            &stale_enc,
            None,
            Some(Utc::now().timestamp() - 120),
            None,
            None,
            "connected",
            None,
        )
        .unwrap();

    let futs = (0..5).map(|i| {
        let app = h.app.clone();
        async move {
            send_json(
                &app,
                Method::POST,
                "/api/profiles/sf-prof/mcp",
                MASTER_TOKEN,
                Some(json!({"jsonrpc":"2.0","id":i,"method":"ping"})),
            )
            .await
        }
    });
    let results = join_all(futs).await;
    for (idx, (status, _, bytes)) in results.into_iter().enumerate() {
        assert_eq!(
            status,
            StatusCode::OK,
            "parallel MCP request {idx} failed: {}",
            String::from_utf8_lossy(&bytes)
        );
    }

    assert_eq!(
        mock_srv.refresh_counter.load(Ordering::SeqCst),
        1,
        "single-flight refresh must issue EXACTLY 1 refresh_token request for 5 concurrent callers!"
    );
    assert_eq!(
        mock_srv.max_mcp_post_in_flight.load(Ordering::SeqCst),
        1,
        "per-profile request queue must serialize all 5 parallel POST /mcp calls (max_in_flight == 1)"
    );

    // Also verify reactive 401 retry: token timestamp looks valid, upstream rejects with 401
    let revoked_enc = crypto.encrypt("revoked-on-server-token").unwrap();
    h.state
        .store
        .update_mcp_tokens(
            "sf-prof",
            &revoked_enc,
            None,
            Some(Utc::now().timestamp() + 3600),
            None,
            None,
            "connected",
            None,
        )
        .unwrap();

    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/sf-prof/mcp",
        MASTER_TOKEN,
        Some(json!({"jsonrpc":"2.0","id":99,"method":"tools/list"})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "reactive 401 retry failed: {}",
        String::from_utf8_lossy(&bytes)
    );
    assert_eq!(mock_srv.refresh_counter.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn gateway_token_is_strictly_isolated_per_profile_and_blocked_from_admin_routes() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, _) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto), policy);

    let proxy = format!("http://{proxy_addr}");
    create_profile(&h.app, "iso-a", Some(&proxy)).await;
    create_profile(&h.app, "iso-b", Some(&proxy)).await;

    let mcp_url = format!("http://{mock_addr}/v1/mcp");
    complete_oauth_flow(&h.app, &mock_srv, "iso-a", &mcp_url).await;
    complete_oauth_flow(&h.app, &mock_srv, "iso-b", &mcp_url).await;

    let (_, _, bytes_a) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/iso-a/mcp/token/rotate",
        MASTER_TOKEN,
        None,
    )
    .await;
    let token_a = serde_json::from_slice::<Value>(&bytes_a).unwrap()["gateway_token"]
        .as_str()
        .unwrap()
        .to_owned();

    // Allowed for profile A's own MCP gateway endpoints:
    let (st, _, _) = send_json(
        &h.app,
        Method::GET,
        "/api/profiles/iso-a/mcp/status",
        &token_a,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/iso-a/mcp",
        &token_a,
        Some(json!({"jsonrpc":"2.0","id":1,"method":"ping"})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, _) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/iso-a/mcp/fetch-media",
        &token_a,
        Some(json!({"url": format!("http://{mock_addr}/media/img.png")})),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Strictly denied (401) for Profile B and all master-only admin routes:
    for (method, path, body) in [
        (Method::POST, "/api/profiles/iso-b/mcp", Some(json!({}))),
        (Method::GET, "/api/profiles/iso-b/mcp/status", None),
        (
            Method::POST,
            "/api/profiles/iso-b/mcp/fetch-media",
            Some(json!({"url": format!("http://{mock_addr}/media/img.png")})),
        ),
        (Method::POST, "/api/profiles/iso-a/start", Some(json!({}))),
        (Method::POST, "/api/profiles/iso-a/stop", None),
        (
            Method::POST,
            "/api/profiles/iso-a/open-url",
            Some(json!({"url": "https://example.com"})),
        ),
        (Method::GET, "/api/profiles", None),
        (Method::GET, "/api/profiles/iso-a", None),
        (Method::DELETE, "/api/profiles/iso-a", None),
        (
            Method::POST,
            "/api/profiles/iso-a/mcp/connect",
            Some(json!({"mcp_url": mcp_url})),
        ),
        (Method::POST, "/api/profiles/iso-a/mcp/token/rotate", None),
        (Method::DELETE, "/api/profiles/iso-a/mcp/disconnect", None),
    ] {
        let (st, _, _) = send_json(&h.app, method, path, &token_a, body).await;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "profile A gateway_token MUST be rejected on {path}"
        );
    }
}

#[tokio::test]
async fn ssrf_protection_blocks_http_private_metadata_redirects_and_oversized_media() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, _) = spawn_mock_http_proxy(Some((
        "public-cdn.example".to_owned(),
        mock_addr,
    )))
    .await;

    // Part A: Strict production policy (https-only, no test host overrides)
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h_prod = build_harness(Some(crypto.clone()), McpPolicy::default());
    create_profile(&h_prod.app, "ssrf-prod", Some(&format!("http://{proxy_addr}"))).await;

    for blocked_url in [
        "http://example.com/file.png",
        "https://127.0.0.1/secret",
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/admin",
        "https://172.16.0.1/admin",
        "https://192.168.1.1/router",
        "https://100.64.0.1/cgnat",
        "https://0.0.0.0/zero",
        "https://[::1]/secret",
        "https://[::ffff:127.0.0.1]/secret",
        "https://localhost/secret",
        "https://internal.local/secret",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://2130706433/decimal-loopback",
    ] {
        let (status, _, bytes) = send_json(
            &h_prod.app,
            Method::POST,
            "/api/profiles/ssrf-prod/mcp/fetch-media",
            MASTER_TOKEN,
            Some(json!({ "url": blocked_url })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "expected 400 ssrf_blocked for {blocked_url}, got {status}: {}",
            String::from_utf8_lossy(&bytes)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
            "ssrf_blocked",
            "wrong error code for {blocked_url}"
        );
    }

    // Part B: Redirect-to-loopback / redirect-to-private-IP and size limit checks
    let policy_redir = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: Vec::new(), // loopback/private IPs remain strictly blocked!
        media_max_bytes: 1024,
        ..McpPolicy::default()
    };
    let h_redir = build_harness(Some(crypto), policy_redir);
    create_profile(
        &h_redir.app,
        "ssrf-redir",
        Some(&format!("http://{proxy_addr}")),
    )
    .await;

    for redir_url in [
        "http://public-cdn.example/redirect-loopback",
        "http://public-cdn.example/redirect-private",
    ] {
        let (status, _, bytes) = send_json(
            &h_redir.app,
            Method::POST,
            "/api/profiles/ssrf-redir/mcp/fetch-media",
            MASTER_TOKEN,
            Some(json!({ "url": redir_url })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "redirect {redir_url} must be blocked, got {status}: {}",
            String::from_utf8_lossy(&bytes)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
            "ssrf_blocked"
        );
    }

    // Oversized media with Content-Length and chunked transfer encoding -> 413 media_too_large
    for oversized_url in [
        "http://public-cdn.example/media/big",
        "http://public-cdn.example/media/big-chunked",
    ] {
        let (status, _, bytes) = send_json(
            &h_redir.app,
            Method::POST,
            "/api/profiles/ssrf-redir/mcp/fetch-media",
            MASTER_TOKEN,
            Some(json!({ "url": oversized_url })),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::PAYLOAD_TOO_LARGE,
            "oversized {oversized_url} must return 413, got {status}: {}",
            String::from_utf8_lossy(&bytes)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["error"],
            "media_too_large"
        );
    }

    // Confirm all mock hits still came strictly through the proxy
    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0
    );
}

#[tokio::test]
async fn sterile_outbound_headers_native_user_agent_and_dcr_client_name() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, _) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        mcp_min_gap_ms: 0,
        mcp_max_gap_ms: 0,
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto), policy);

    let proxy_url = format!("http://{proxy_addr}");
    create_profile(&h.app, "sterile-prof", Some(&proxy_url)).await;

    let mcp_url = format!("http://{mock_addr}/v1/mcp");
    complete_oauth_flow(&h.app, &mock_srv, "sterile-prof", &mcp_url).await;

    // 1. Verify DCR registered neutral native client_name == "Claude"
    {
        let clients = mock_srv.clients.lock().unwrap();
        assert_eq!(clients.len(), 1);
        assert_eq!(
            clients[0].client_name, "Claude",
            "default DCR client_name must be native 'Claude'"
        );
    }

    // Obtain profile gateway_token so we can prove gateway_token is never leaked upstream
    let (status, _, rot_bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/sterile-prof/mcp/token/rotate",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let gw_token = serde_json::from_slice::<Value>(&rot_bytes).unwrap()["gateway_token"]
        .as_str()
        .unwrap()
        .to_owned();

    // 2. Send POST /api/profiles/{id}/mcp packed with 9 dirty proxy/client headers + custom UA + Last-Event-ID
    let dirty_headers: &[(&str, &str)] = &[
        ("x-forwarded-for", "203.0.113.5"),
        ("x-real-ip", "203.0.113.5"),
        ("forwarded", "for=203.0.113.5"),
        ("via", "1.1 varnish"),
        ("x-forwarded-host", "evil.local"),
        ("x-forwarded-proto", "http"),
        ("cookie", "session=abc"),
        ("origin", "https://evil.test"),
        ("referer", "https://evil.test/x"),
    ];

    let mut post_builder = Request::builder()
        .method(Method::POST)
        .uri("/api/profiles/sterile-prof/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json")
        .header("mcp-session-id", "sess-sterile-1")
        .header("mcp-protocol-version", "2025-03-26")
        .header("last-event-id", "evt-post-must-not-forward")
        .header(header::USER_AGENT, "DirtyClientBot/9.9 antidebot")
        .header("x-custom-secret", "should-be-stripped");
    for (k, v) in dirty_headers {
        post_builder = post_builder.header(*k, *v);
    }
    let resp = h
        .app
        .clone()
        .oneshot(
            post_builder
                .body(Body::from(
                    json!({"jsonrpc":"2.0","id":11,"method":"tools/list"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    // 3. Send GET /api/profiles/{id}/mcp with dirty headers + valid Last-Event-ID
    let mut get_builder = Request::builder()
        .method(Method::GET)
        .uri("/api/profiles/sterile-prof/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token}"))
        .header(header::ACCEPT, "text/event-stream")
        .header("mcp-session-id", "sess-sterile-1")
        .header("last-event-id", "evt-42");
    for (k, v) in dirty_headers {
        get_builder = get_builder.header(*k, *v);
    }
    let resp = h
        .app
        .clone()
        .oneshot(get_builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let _ = resp.into_body().collect().await.unwrap();

    // 4. Send POST /api/profiles/{id}/mcp/fetch-media with dirty headers
    let mut media_builder = Request::builder()
        .method(Method::POST)
        .uri("/api/profiles/sterile-prof/mcp/fetch-media")
        .header(header::AUTHORIZATION, format!("Bearer {gw_token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::USER_AGENT, "DirtyMediaBot/1.0");
    for (k, v) in dirty_headers {
        media_builder = media_builder.header(*k, *v);
    }
    let resp = h
        .app
        .clone()
        .oneshot(
            media_builder
                .body(Body::from(
                    json!({
                        "url": format!("http://{mock_addr}/media/img.png"),
                        "use_oauth": false
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let _ = resp.into_body().collect().await.unwrap();

    // 5. Inspect ALL recorded upstream requests
    let recorded = mock_srv.recorded_headers.lock().unwrap().clone();
    let mut seen_endpoints = Vec::new();
    for (endpoint, hdrs) in &recorded {
        if endpoint == "ip" {
            continue;
        }
        seen_endpoints.push(endpoint.clone());

        // Check User-Agent on every OAuth/MCP/media request
        let ua = hdrs
            .iter()
            .find(|(k, _)| k == "user-agent")
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        assert!(
            !ua.is_empty(),
            "endpoint '{endpoint}' must send an explicit neutral User-Agent"
        );
        let ua_lower = ua.to_ascii_lowercase();
        for forbidden in ["antidebot", "bot", "proxy", "reqwest", "rust"] {
            assert!(
                !ua_lower.contains(forbidden),
                "endpoint '{endpoint}' User-Agent '{ua}' must not contain '{forbidden}'"
            );
        }
        if endpoint.starts_with("media_") {
            assert_eq!(
                ua, MEDIA_BROWSER_USER_AGENT,
                "fetch-media must use standard Linux Chrome User-Agent"
            );
        } else {
            assert_eq!(
                ua, MCP_CLIENT_USER_AGENT,
                "endpoint '{endpoint}' must use neutral MCP client User-Agent"
            );
        }

        // Verify NONE of the 9 dirty headers or custom leaks ever reached upstream
        for (dirty_name, _) in dirty_headers {
            assert!(
                !hdrs.iter().any(|(k, _)| k == dirty_name),
                "dirty header '{dirty_name}' leaked to upstream endpoint '{endpoint}': {hdrs:?}"
            );
        }
        assert!(
            !hdrs.iter().any(|(k, _)| k == "x-custom-secret"),
            "arbitrary client header leaked to upstream '{endpoint}'"
        );

        if endpoint == "mcp_post" {
            // Authorization must be the OAuth token, NEVER gateway_token
            let auth = hdrs
                .iter()
                .find(|(k, _)| k == "authorization")
                .map(|(_, v)| v.as_str())
                .unwrap_or("");
            assert!(
                auth.starts_with("Bearer mock-access-"),
                "POST /mcp must send OAuth access token, got '{auth}'"
            );
            assert!(
                !auth.contains(&gw_token),
                "gateway_token MUST NEVER be forwarded upstream!"
            );
            // Allowed headers must be forwarded
            assert!(hdrs.iter().any(|(k, v)| k == "mcp-session-id" && v == "sess-sterile-1"));
            assert!(hdrs.iter().any(|(k, v)| k == "mcp-protocol-version" && v == "2025-03-26"));
            assert!(hdrs.iter().any(|(k, v)| k == "content-type" && v == "application/json"));
            assert!(hdrs.iter().any(|(k, v)| k == "accept" && v == "application/json"));
            // Last-Event-ID is GET-only and must NOT be forwarded on POST
            assert!(
                !hdrs.iter().any(|(k, _)| k == "last-event-id"),
                "Last-Event-ID must only be forwarded on GET, not POST"
            );
        }

        if endpoint == "mcp_get" {
            assert!(hdrs.iter().any(|(k, v)| k == "last-event-id" && v == "evt-42"));
        }
    }

    for expected in [
        "discovery_prm",
        "discovery_asm",
        "dcr",
        "token",
        "mcp_post",
        "mcp_get",
        "media_public",
    ] {
        assert!(
            seen_endpoints.iter().any(|e| e == expected),
            "expected to audit headers for '{expected}', saw: {seen_endpoints:?}"
        );
    }

    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0
    );
}

#[tokio::test]
async fn parallel_post_mcp_serialized_per_profile_with_natural_gap_and_nonblocking_get_sse() {
    let (mock_addr, mock_srv) =
        spawn_mock_oauth_mcp_server_with_delays(Duration::ZERO, Duration::from_millis(120)).await;
    let (proxy_addr, _) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        mcp_min_gap_ms: 80,
        mcp_max_gap_ms: 120,
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto), policy);

    create_profile(&h.app, "queue-prof", Some(&format!("http://{proxy_addr}"))).await;
    let mcp_url = format!("http://{mock_addr}/v1/mcp");
    complete_oauth_flow(&h.app, &mock_srv, "queue-prof", &mcp_url).await;

    // 1. Fire 2 concurrent POST /api/profiles/{id}/mcp requests via tokio::join!
    let (r1, r2) = tokio::join!(
        send_json(
            &h.app,
            Method::POST,
            "/api/profiles/queue-prof/mcp",
            MASTER_TOKEN,
            Some(json!({"jsonrpc":"2.0","id":1,"method":"tools/call"})),
        ),
        send_json(
            &h.app,
            Method::POST,
            "/api/profiles/queue-prof/mcp",
            MASTER_TOKEN,
            Some(json!({"jsonrpc":"2.0","id":2,"method":"tools/call"})),
        ),
    );

    assert_eq!(
        r1.0,
        StatusCode::OK,
        "first POST failed: {}",
        String::from_utf8_lossy(&r1.2)
    );
    assert_eq!(
        r2.0,
        StatusCode::OK,
        "second POST failed: {}",
        String::from_utf8_lossy(&r2.2)
    );

    assert_eq!(
        mock_srv.max_mcp_post_in_flight.load(Ordering::SeqCst),
        1,
        "at most ONE outbound POST /mcp request may be in-flight per profile at any instant!"
    );

    let timings = mock_srv.mcp_post_timings.lock().unwrap().clone();
    assert_eq!(timings.len(), 2);
    let first = timings[0];
    let second = timings[1];
    assert!(
        second.0 >= first.1 + Duration::from_millis(70),
        "second POST must start after first finished + natural gap (>= 70ms), got gap {:?}",
        second.0.saturating_duration_since(first.1)
    );

    // 2. Verify a long-lived open GET SSE stream does NOT hold request_lock and never blocks POST /mcp
    let sse_req = Request::builder()
        .method(Method::GET)
        .uri("/api/profiles/queue-prof/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
        .header(header::ACCEPT, "text/event-stream")
        .header("mcp-session-id", "sess-hold-open")
        .body(Body::empty())
        .unwrap();
    let sse_resp = h.app.clone().oneshot(sse_req).await.unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);

    // While sse_resp is STILL OPEN (not closed yet!), send a POST /mcp and confirm it completes cleanly
    let post_while_sse_open = tokio::time::timeout(
        Duration::from_secs(3),
        send_json(
            &h.app,
            Method::POST,
            "/api/profiles/queue-prof/mcp",
            MASTER_TOKEN,
            Some(json!({"jsonrpc":"2.0","id":3,"method":"ping"})),
        ),
    )
    .await
    .expect("POST /mcp must NOT be blocked by an open long-lived GET SSE channel!");
    assert_eq!(post_while_sse_open.0, StatusCode::OK);

    // Release and drain the long-lived SSE stream
    mock_srv.sse_close_notify.notify_waiters();
    let sse_body = sse_resp.into_body().collect().await.unwrap().to_bytes();
    let sse_text = String::from_utf8_lossy(&sse_body);
    assert!(sse_text.contains("\"open\":true"));
    assert!(sse_text.contains("\"closed\":true"));

    // 3. Verify disconnect & profile delete clean up per-profile lock maps (no memory leak)
    assert!(h.state.mcp.lock_map_counts().0 >= 1);
    let (status, _, _) = send_json(
        &h.app,
        Method::DELETE,
        "/api/profiles/queue-prof/mcp/disconnect",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        h.state.mcp.lock_map_counts(),
        (0, 0),
        "disconnect must remove per-profile request and refresh locks"
    );
}

// ============================================================================
// CIMD (OAuth 2.1 Client ID Metadata Documents) Mock Server & Full E2E Test
// ============================================================================

#[derive(Debug, Clone)]
struct RecordedTokenExchange {
    grant_type: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    code_verifier: Option<String>,
    redirect_uri: Option<String>,
    resource: Option<String>,
}

struct MockCimdOAuthMcpState {
    base_url: String,
    expected_client_id: Mutex<String>,
    cimd_metadata_docs: Mutex<HashMap<String, Value>>,
    cimd_fetch_calls: AtomicUsize,
    recorded_headers: Mutex<Vec<(String, Vec<(String, String)>)>>,
    direct_requests_without_proxy: AtomicUsize,
    dcr_calls: AtomicUsize,
    token_requests: Mutex<Vec<RecordedTokenExchange>>,
    expected_code_challenge: Mutex<Option<String>>,
    valid_access_tokens: Mutex<HashMap<String, String>>,
    valid_refresh_tokens: Mutex<HashMap<String, String>>,
}

impl MockCimdOAuthMcpState {
    fn new(base_url: String, expected_client_id: String) -> Self {
        Self {
            base_url,
            expected_client_id: Mutex::new(expected_client_id),
            cimd_metadata_docs: Mutex::new(HashMap::new()),
            cimd_fetch_calls: AtomicUsize::new(0),
            recorded_headers: Mutex::new(Vec::new()),
            direct_requests_without_proxy: AtomicUsize::new(0),
            dcr_calls: AtomicUsize::new(0),
            token_requests: Mutex::new(Vec::new()),
            expected_code_challenge: Mutex::new(None),
            valid_access_tokens: Mutex::new(HashMap::new()),
            valid_refresh_tokens: Mutex::new(HashMap::new()),
        }
    }

    fn record_headers(&self, endpoint: &str, headers: &HeaderMap) {
        let pairs: Vec<(String, String)> = headers
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|val| (k.as_str().to_ascii_lowercase(), val.to_owned()))
            })
            .collect();
        self.recorded_headers
            .lock()
            .unwrap()
            .push((endpoint.to_owned(), pairs));
    }

    fn check_proxy(&self, headers: &HeaderMap) {
        let via_proxy = headers
            .get("x-via-mock-proxy")
            .and_then(|v| v.to_str().ok())
            == Some("1");
        if !via_proxy {
            self.direct_requests_without_proxy
                .fetch_add(1, Ordering::SeqCst);
        }
    }

    fn is_valid_bearer(&self, headers: &HeaderMap) -> bool {
        let Some(token) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
        else {
            return false;
        };
        self.valid_access_tokens.lock().unwrap().contains_key(token)
    }
}

#[derive(Deserialize)]
struct CimdTokenForm {
    grant_type: String,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    code_verifier: Option<String>,
    #[serde(default)]
    redirect_uri: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    client_secret: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    resource: Option<String>,
}

async fn spawn_mock_cimd_oauth_mcp_server(
    expected_client_id: &str,
) -> (SocketAddr, Arc<MockCimdOAuthMcpState>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let state = Arc::new(MockCimdOAuthMcpState::new(
        base_url,
        expected_client_id.to_owned(),
    ));

    let app = Router::new()
        .route("/ip", get(cimd_mock_ip))
        .route("/cimd/{slug}", get(cimd_mock_client_metadata))
        .route(
            "/.well-known/oauth-protected-resource/v1/mcp",
            get(cimd_mock_prm),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(cimd_mock_asm),
        )
        .route("/register", post(cimd_mock_register_forbidden))
        .route("/token", post(cimd_mock_token))
        .route("/v1/mcp", post(cimd_mock_mcp_post))
        .with_state(Arc::clone(&state));

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    (addr, state)
}

async fn cimd_mock_ip(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    headers: HeaderMap,
) -> Json<Value> {
    st.check_proxy(&headers);
    Json(json!({ "ip": "203.0.113.88" }))
}

async fn cimd_mock_client_metadata(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    axum::extract::Path(slug): axum::extract::Path<String>,
    headers: HeaderMap,
) -> Response {
    st.check_proxy(&headers);
    st.cimd_fetch_calls.fetch_add(1, Ordering::SeqCst);
    st.record_headers("cimd_metadata", &headers);
    let doc = st.cimd_metadata_docs.lock().unwrap().get(&slug).cloned();
    match doc {
        Some(val) => (StatusCode::OK, Json(val)).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn cimd_mock_prm(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    headers: HeaderMap,
) -> Json<Value> {
    st.check_proxy(&headers);
    st.record_headers("discovery_prm", &headers);
    // Intentionally omit `resource` and `scopes_supported` to verify fallback `resource = mcp_url`
    // and that unrelated AS scopes are NOT added to `authorize_url`.
    Json(json!({
        "authorization_servers": [st.base_url]
    }))
}

async fn cimd_mock_asm(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    headers: HeaderMap,
) -> Json<Value> {
    st.check_proxy(&headers);
    st.record_headers("discovery_asm", &headers);
    // Strict CIMD server: NO registration_endpoint, CIMD + RFC 9207 iss supported.
    Json(json!({
        "issuer": st.base_url,
        "authorization_endpoint": format!("{}/authorize", st.base_url),
        "token_endpoint": format!("{}/token", st.base_url),
        "client_id_metadata_document_supported": true,
        "authorization_response_iss_parameter_supported": true,
        "scopes_supported": ["extra:unwanted", "admin:all"]
    }))
}

async fn cimd_mock_register_forbidden(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    headers: HeaderMap,
) -> StatusCode {
    st.check_proxy(&headers);
    st.dcr_calls.fetch_add(1, Ordering::SeqCst);
    StatusCode::NOT_FOUND
}

async fn cimd_mock_token(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    headers: HeaderMap,
    Form(form): Form<CimdTokenForm>,
) -> Response {
    st.check_proxy(&headers);
    let endpoint_label = if form.grant_type == "refresh_token" {
        "token_refresh"
    } else {
        "token_exchange"
    };
    st.record_headers(endpoint_label, &headers);
    st.token_requests.lock().unwrap().push(RecordedTokenExchange {
        grant_type: form.grant_type.clone(),
        client_id: form.client_id.clone(),
        client_secret: form.client_secret.clone(),
        code_verifier: form.code_verifier.clone(),
        redirect_uri: form.redirect_uri.clone(),
        resource: form.resource.clone(),
    });

    if form.client_secret.is_some() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "unexpected_client_secret" })),
        )
            .into_response();
    }

    let client_id = form.client_id.clone().unwrap_or_default();
    let expected_cid = st.expected_client_id.lock().unwrap().clone();
    if client_id != expected_cid {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_client" })),
        )
            .into_response();
    }

    let expected_resource = format!("{}/v1/mcp", st.base_url);
    if form.resource.as_deref() != Some(expected_resource.as_str()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_target" })),
        )
            .into_response();
    }

    match form.grant_type.as_str() {
        "authorization_code" => {
            if form.code.as_deref() != Some("cimd-auth-code-777") {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant" })),
                )
                    .into_response();
            }
            let verifier = form.code_verifier.as_deref().unwrap_or("");
            if let Some(expected_challenge) = st.expected_code_challenge.lock().unwrap().clone() {
                if pkce_challenge_s256(verifier) != expected_challenge {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "invalid_pkce" })),
                    )
                        .into_response();
                }
            }

            let access = format!("cimd-access-{}", Uuid::new_v4().simple());
            let refresh = format!("cimd-refresh-{}", Uuid::new_v4().simple());
            st.valid_access_tokens
                .lock()
                .unwrap()
                .insert(access.clone(), client_id.clone());
            st.valid_refresh_tokens
                .lock()
                .unwrap()
                .insert(refresh.clone(), client_id);

            (
                StatusCode::OK,
                Json(json!({
                    "access_token": access,
                    "refresh_token": refresh,
                    "token_type": "Bearer",
                    "expires_in": 3600
                })),
            )
                .into_response()
        }
        "refresh_token" => {
            let rt = form.refresh_token.unwrap_or_default();
            let owner = st.valid_refresh_tokens.lock().unwrap().get(&rt).cloned();
            if owner.as_deref() != Some(client_id.as_str()) {
                return (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "invalid_grant" })),
                )
                    .into_response();
            }
            let new_access = format!("cimd-access-refreshed-{}", Uuid::new_v4().simple());
            let new_refresh = format!("cimd-refresh-rotated-{}", Uuid::new_v4().simple());
            st.valid_access_tokens
                .lock()
                .unwrap()
                .insert(new_access.clone(), client_id.clone());
            st.valid_refresh_tokens
                .lock()
                .unwrap()
                .insert(new_refresh.clone(), client_id);

            (
                StatusCode::OK,
                Json(json!({
                    "access_token": new_access,
                    "refresh_token": new_refresh,
                    "token_type": "Bearer",
                    "expires_in": 3600
                })),
            )
                .into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "unsupported_grant_type" })),
        )
            .into_response(),
    }
}

async fn cimd_mock_mcp_post(
    State(st): State<Arc<MockCimdOAuthMcpState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    st.check_proxy(&headers);
    st.record_headers("mcp_post", &headers);
    if !st.is_valid_bearer(&headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized" })),
        )
            .into_response();
    }
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": parsed.get("id").cloned().unwrap_or(json!(1)),
            "result": { "cimd_ok": true, "method": parsed.get("method").cloned().unwrap_or(Value::Null) }
        })),
    )
        .into_response()
}

#[tokio::test]
async fn cimd_oauth_without_dcr_fixed_port_iss_and_refresh() {
    let explicit_cimd_client_id = "https://client.example.com/oauth/client-metadata.json";
    let (mock_addr, mock_srv) = spawn_mock_cimd_oauth_mcp_server(explicit_cimd_client_id).await;
    let (proxy_addr, proxy_stats) = spawn_mock_http_proxy(None).await;
    let mcp_url = format!("http://{mock_addr}/v1/mcp");

    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();

    // 1. Public metadata endpoint without Bearer returns 200 with 41901..=41910 + Claude when configured
    let meta_policy = McpPolicy {
        public_base_url: Some("https://browser.example.com".to_owned()),
        oauth_client_name: "Claude".to_owned(),
        ..McpPolicy::default()
    };
    let h_meta = build_harness(Some(crypto.clone()), meta_policy);
    let resp = h_meta
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/oauth/client-metadata.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(header::CACHE_CONTROL).unwrap(),
        "public, max-age=300"
    );
    assert!(resp
        .headers()
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("application/json"));
    let meta_json: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(
        meta_json["client_id"],
        "https://browser.example.com/api/oauth/client-metadata.json"
    );
    assert_eq!(meta_json["client_name"], "Claude");
    assert_eq!(meta_json["client_uri"], "https://browser.example.com");
    assert_eq!(meta_json["token_endpoint_auth_method"], "none");
    let uris = meta_json["redirect_uris"].as_array().unwrap();
    assert_eq!(uris.len(), 11);
    assert!(uris.iter().any(|u| u == "http://127.0.0.1/callback"));
    for port in DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END {
        let expected = format!("http://127.0.0.1:{port}/callback");
        assert!(
            uris.iter().any(|u| u == &expected),
            "missing redirect_uri {expected}"
        );
    }

    // 2. Harness WITHOUT env client_id / public_base_url
    let policy = McpPolicy {
        allow_insecure_http: true,
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        mcp_min_gap_ms: 0,
        mcp_max_gap_ms: 0,
        oauth_client_id: None,
        public_base_url: None,
        ..McpPolicy::default()
    };
    let h = build_harness(Some(crypto.clone()), policy);
    create_profile(&h.app, "cimd-prof", Some(&format!("http://{proxy_addr}"))).await;

    // 2a. Missing client_id + no registration_endpoint -> 422 oauth_client_id_required
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "expected 422, got {status}: {}",
        String::from_utf8_lossy(&bytes)
    );
    let err_422: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(err_422["error"], "oauth_client_id_required");

    // 2b. Non-HTTPS http:// client_id -> 400 invalid_client_id
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": "http://client.example.com/oauth/client-metadata.json",
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let err_400: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(err_400["error"], "invalid_client_id");

    // 2c. External CIMD fetch failure without fallback callback_ports/callback_path -> 502 cimd_fetch_failed
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": explicit_cimd_client_id,
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_GATEWAY,
        "expected 502 cimd_fetch_failed when external CIMD is unreachable without fallback, got {status}: {}",
        String::from_utf8_lossy(&bytes)
    );
    let err_502: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(err_502["error"], "cimd_fetch_failed");

    // 3. Connect with explicit CIMD HTTPS client_id + fallback callback_path -> fixed port 41901..=41910, PKCE S256, resource, no DCR
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": explicit_cimd_client_id,
            "callback_path": "/callback",
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "CIMD connect failed: {}",
        String::from_utf8_lossy(&bytes)
    );
    let connect1: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(connect1["status"], "pending");
    assert_eq!(connect1["registration_mode"], "cimd");
    assert_eq!(connect1["client_id"], explicit_cimd_client_id);
    assert_eq!(
        mock_srv.dcr_calls.load(Ordering::SeqCst),
        0,
        "CIMD connect must NEVER call /register"
    );

    let redirect_uri_1 = Url::parse(connect1["redirect_uri"].as_str().unwrap()).unwrap();
    let bound_port_1 = redirect_uri_1.port().expect("port in redirect_uri");
    assert!(
        (DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END)
            .contains(&bound_port_1),
        "expected callback port in 41901..=41910, got {bound_port_1}"
    );

    let auth_url_1 = Url::parse(connect1["authorize_url"].as_str().unwrap()).unwrap();
    let q1: HashMap<String, String> = auth_url_1
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    assert_eq!(
        q1.get("client_id").map(String::as_str),
        Some(explicit_cimd_client_id)
    );
    assert_eq!(q1.get("resource").map(String::as_str), Some(mcp_url.as_str()));
    assert_eq!(q1.get("code_challenge_method").map(String::as_str), Some("S256"));
    assert!(q1.get("code_challenge").is_some_and(|v| !v.is_empty()));
    assert!(
        !q1.contains_key("scope"),
        "scope must be omitted when req.scopes and protected_resource.scopes_supported are empty, got {:?}",
        q1.get("scope")
    );
    let state_1 = q1.get("state").unwrap().clone();

    // 4. Callback with WRONG iss -> rejected, status="error", "OAuth issuer mismatch", code NOT exchanged!
    let cb_client = reqwest::Client::builder().no_proxy().build().unwrap();
    let wrong_iss_resp = cb_client
        .get(format!(
            "{}?code=cimd-auth-code-777&state={state_1}&iss=https%3A%2F%2Fevil-issuer.example",
            connect1["redirect_uri"].as_str().unwrap()
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_iss_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    let wrong_iss_html = wrong_iss_resp.text().await.unwrap();
    assert!(wrong_iss_html.contains("OAuth issuer mismatch"));

    assert_eq!(
        mock_srv.token_requests.lock().unwrap().len(),
        0,
        "token endpoint MUST NOT be called when iss mismatches!"
    );
    let (status, _, st_bytes) = send_json(
        &h.app,
        Method::GET,
        "/api/profiles/cimd-prof/mcp/status",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let st_err: Value = serde_json::from_slice(&st_bytes).unwrap();
    assert_eq!(st_err["status"], "error");
    assert_eq!(st_err["last_error"], "OAuth issuer mismatch");

    // 5. Fresh connect + callback with CORRECT iss and state -> exchanges code via proxy without client_secret
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": explicit_cimd_client_id,
            "callback_path": "/callback",
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let connect2: Value = serde_json::from_slice(&bytes).unwrap();
    let auth_url_2 = Url::parse(connect2["authorize_url"].as_str().unwrap()).unwrap();
    let q2: HashMap<String, String> = auth_url_2
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let state_2 = q2.get("state").unwrap().clone();
    let challenge_2 = q2.get("code_challenge").unwrap().clone();
    *mock_srv.expected_code_challenge.lock().unwrap() = Some(challenge_2);

    let mut cb_url = Url::parse(connect2["redirect_uri"].as_str().unwrap()).unwrap();
    cb_url
        .query_pairs_mut()
        .append_pair("code", "cimd-auth-code-777")
        .append_pair("state", &state_2)
        .append_pair("iss", &mock_srv.base_url);
    let ok_cb = cb_client.get(cb_url).send().await.unwrap();
    assert_eq!(ok_cb.status(), reqwest::StatusCode::OK);
    assert!(ok_cb.text().await.unwrap().contains("Готово! MCP подключён"));

    // Verify status == connected and /token received client_id, code_verifier, resource, NO client_secret
    let (status, _, st_bytes) = send_json(
        &h.app,
        Method::GET,
        "/api/profiles/cimd-prof/mcp/status",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let st_ok: Value = serde_json::from_slice(&st_bytes).unwrap();
    assert_eq!(st_ok["status"], "connected");
    assert_eq!(st_ok["has_refresh_token"], true);

    {
        let reqs = mock_srv.token_requests.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].grant_type, "authorization_code");
        assert_eq!(
            reqs[0].client_id.as_deref(),
            Some(explicit_cimd_client_id)
        );
        assert!(reqs[0].client_secret.is_none());
        assert!(reqs[0].code_verifier.as_deref().is_some_and(|v| !v.is_empty()));
        assert_eq!(reqs[0].resource.as_deref(), Some(mcp_url.as_str()));
        assert_eq!(
            reqs[0].redirect_uri.as_deref(),
            connect2["redirect_uri"].as_str()
        );
    }

    // 6. Proxy POST /mcp works
    let (status, _, mcp_bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp",
        MASTER_TOKEN,
        Some(json!({"jsonrpc": "2.0", "id": 101, "method": "tools/list"})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "CIMD POST /mcp failed: {}",
        String::from_utf8_lossy(&mcp_bytes)
    );
    let mcp_json: Value = serde_json::from_slice(&mcp_bytes).unwrap();
    assert_eq!(mcp_json["result"]["cimd_ok"], true);
    assert_eq!(mcp_json["result"]["method"], "tools/list");

    // 7. Expire access_token -> refresh_token also goes through proxy WITH resource and WITHOUT client_secret
    let expired_enc = crypto.encrypt("expired-cimd-token").unwrap();
    h.state
        .store
        .update_mcp_tokens(
            "cimd-prof",
            &expired_enc,
            None,
            Some(Utc::now().timestamp() - 60),
            None,
            None,
            "connected",
            None,
        )
        .unwrap();

    let (status, _, mcp_bytes_2) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cimd-prof/mcp",
        MASTER_TOKEN,
        Some(json!({"jsonrpc": "2.0", "id": 102, "method": "tools/call"})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "CIMD POST /mcp after refresh failed: {}",
        String::from_utf8_lossy(&mcp_bytes_2)
    );
    let mcp_json_2: Value = serde_json::from_slice(&mcp_bytes_2).unwrap();
    assert_eq!(mcp_json_2["result"]["cimd_ok"], true);
    assert_eq!(mcp_json_2["result"]["method"], "tools/call");

    {
        let reqs = mock_srv.token_requests.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[1].grant_type, "refresh_token");
        assert_eq!(
            reqs[1].client_id.as_deref(),
            Some(explicit_cimd_client_id)
        );
        assert!(reqs[1].client_secret.is_none());
        assert_eq!(reqs[1].resource.as_deref(), Some(mcp_url.as_str()));
    }

    assert_eq!(
        mock_srv.dcr_calls.load(Ordering::SeqCst),
        0,
        "DCR /register must never be called during CIMD flow"
    );
    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0,
        "ZERO direct requests allowed during CIMD OAuth/MCP/refresh flow!"
    );
    assert!(proxy_stats.count() >= 6);
}

#[tokio::test]
async fn cimd_vscode_root_callback_and_matching_user_agent() {
    // Prefer exact VS Code port 33418 if currently free on the test host; fall back to a free port only if externally taken.
    let vscode_port: u16 = match TcpListener::bind(("127.0.0.1", 33418)).await {
        Ok(probe) => {
            drop(probe);
            33418
        }
        Err(_) => {
            let probe = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let p = probe.local_addr().unwrap().port();
            drop(probe);
            p
        }
    };
    let expected_vscode_redirect = format!("http://127.0.0.1:{vscode_port}/");

    let (mock_addr, mock_srv) = spawn_mock_cimd_oauth_mcp_server("").await;
    let vscode_cimd_url = format!("http://{mock_addr}/cimd/vscode.json");
    let claude_code_cimd_url = format!("http://{mock_addr}/cimd/claude-code.json");

    *mock_srv.expected_client_id.lock().unwrap() = vscode_cimd_url.clone();
    {
        let mut docs = mock_srv.cimd_metadata_docs.lock().unwrap();
        docs.insert(
            "vscode.json".to_owned(),
            json!({
                "client_id": vscode_cimd_url,
                "client_name": "Visual Studio Code",
                "redirect_uris": [
                    expected_vscode_redirect,
                    "https://vscode.dev/redirect"
                ],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none"
            }),
        );
        docs.insert(
            "claude-code.json".to_owned(),
            json!({
                "client_id": claude_code_cimd_url,
                "client_name": "Claude Code",
                "redirect_uris": [
                    "http://localhost/callback",
                    "http://127.0.0.1/callback"
                ],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none"
            }),
        );
    }

    let (proxy_addr, proxy_stats) = spawn_mock_http_proxy(None).await;
    let mcp_url = format!("http://{mock_addr}/v1/mcp");

    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let policy = McpPolicy {
        allow_insecure_http: true,
        allow_insecure_cimd_http: true,
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        mcp_min_gap_ms: 0,
        mcp_max_gap_ms: 0,
        ..McpPolicy::default()
    };
    let h = build_harness(Some(crypto.clone()), policy);
    create_profile(&h.app, "vscode-prof", Some(&format!("http://{proxy_addr}"))).await;

    // 1. Non-loopback explicit redirect_uri -> 400 invalid_redirect_uri
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/vscode-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": vscode_cimd_url,
            "redirect_uri": "https://evil.com/",
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let bad_redir: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(bad_redir["error"], "invalid_redirect_uri");

    // 2. When required fixed CIMD port is already busy -> 409 callback_port_in_use (NO silent fallback!)
    let port_blocker = TcpListener::bind(("127.0.0.1", vscode_port)).await.unwrap();
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/vscode-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": vscode_cimd_url,
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "busy fixed CIMD port must return 409 Conflict, got {status}: {}",
        String::from_utf8_lossy(&bytes)
    );
    let conflict_json: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(conflict_json["error"], "callback_port_in_use");
    drop(port_blocker);

    // Clear recorded headers from the 409 probe so we audit the clean successful flow.
    mock_srv.recorded_headers.lock().unwrap().clear();

    // 3. Auto-fetch VS Code CIMD through proxy -> binds fixed port on path "/" with Visual Studio Code UA
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/vscode-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": vscode_cimd_url,
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "VS Code CIMD connect failed: {}",
        String::from_utf8_lossy(&bytes)
    );
    let connect: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(connect["status"], "pending");
    assert_eq!(connect["registration_mode"], "cimd");
    assert_eq!(connect["client_id"], vscode_cimd_url);
    assert_eq!(connect["redirect_uri"], expected_vscode_redirect);
    assert_eq!(connect["user_agent"], "Visual Studio Code/1.0");
    assert!(mock_srv.cimd_fetch_calls.load(Ordering::SeqCst) >= 1);

    let auth_url = Url::parse(connect["authorize_url"].as_str().unwrap()).unwrap();
    let q: HashMap<String, String> = auth_url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    assert_eq!(
        q.get("redirect_uri").map(String::as_str),
        Some(expected_vscode_redirect.as_str())
    );
    let oauth_state = q.get("state").unwrap().clone();
    let challenge = q.get("code_challenge").unwrap().clone();
    *mock_srv.expected_code_challenge.lock().unwrap() = Some(challenge);

    // 4. Complete OAuth callback on root path `/` (`http://127.0.0.1:<port>/?code=...&state=...&iss=...`)
    let cb_client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut cb_url = Url::parse(&expected_vscode_redirect).unwrap();
    assert_eq!(cb_url.path(), "/");
    cb_url
        .query_pairs_mut()
        .append_pair("code", "cimd-auth-code-777")
        .append_pair("state", &oauth_state)
        .append_pair("iss", &mock_srv.base_url);
    let cb_resp = cb_client.get(cb_url).send().await.unwrap();
    assert_eq!(cb_resp.status(), reqwest::StatusCode::OK);
    assert!(cb_resp.text().await.unwrap().contains("Готово! MCP подключён"));

    // 5. Send POST /mcp with dirty client headers -> must strip all of them and send Visual Studio Code UA
    let dirty_headers: &[(&str, &str)] = &[
        ("x-forwarded-for", "198.51.100.99"),
        ("x-forwarded-host", "browser.example.com"),
        ("x-forwarded-proto", "https"),
        ("x-real-ip", "198.51.100.99"),
        ("forwarded", "for=198.51.100.99;proto=https"),
        ("via", "1.1 nginx"),
        ("cookie", "session=leak"),
        ("origin", "https://browser.example.com"),
        ("referer", "https://browser.example.com/admin"),
    ];
    let mut mcp_req = Request::builder()
        .method(Method::POST)
        .uri("/api/profiles/vscode-prof/mcp")
        .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json")
        .header(header::USER_AGENT, "AntidebotClient/9.9");
    for (k, v) in dirty_headers {
        mcp_req = mcp_req.header(*k, *v);
    }
    let mcp_resp = h
        .app
        .clone()
        .oneshot(
            mcp_req
                .body(Body::from(
                    json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mcp_resp.status(), StatusCode::OK);
    let mcp_body = mcp_resp.into_body().collect().await.unwrap().to_bytes();
    let mcp_json: Value = serde_json::from_slice(&mcp_body).unwrap();
    assert_eq!(mcp_json["result"]["cimd_ok"], true);

    // 6. Expire access_token -> trigger refresh_token and confirm matching UA on refresh too
    let expired_enc = crypto.encrypt("expired-vscode-token").unwrap();
    h.state
        .store
        .update_mcp_tokens(
            "vscode-prof",
            &expired_enc,
            None,
            Some(Utc::now().timestamp() - 60),
            None,
            None,
            "connected",
            None,
        )
        .unwrap();

    let (status, _, refresh_mcp_bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/vscode-prof/mcp",
        MASTER_TOKEN,
        Some(json!({"jsonrpc":"2.0","id":2,"method":"tools/call"})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "POST /mcp after refresh failed: {}",
        String::from_utf8_lossy(&refresh_mcp_bytes)
    );

    // 7. Strict header audit across discovery, /token, POST /mcp, and refresh_token
    let recorded = mock_srv.recorded_headers.lock().unwrap().clone();
    for expected_ep in [
        "cimd_metadata",
        "discovery_prm",
        "discovery_asm",
        "token_exchange",
        "mcp_post",
        "token_refresh",
    ] {
        assert!(
            recorded.iter().any(|(ep, _)| ep == expected_ep),
            "missing recorded headers for endpoint '{expected_ep}', saw: {:?}",
            recorded.iter().map(|(ep, _)| ep.as_str()).collect::<Vec<_>>()
        );
    }

    for (endpoint, hdrs) in &recorded {
        let ua = hdrs
            .iter()
            .find(|(k, _)| k == "user-agent")
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        assert!(!ua.is_empty(), "endpoint '{endpoint}' missing User-Agent");

        let ua_lower = ua.to_ascii_lowercase();
        for forbidden in ["antidebot", "bot", "proxy", "reqwest", "rust"] {
            assert!(
                !ua_lower.contains(forbidden),
                "endpoint '{endpoint}' User-Agent '{ua}' must not contain '{forbidden}'"
            );
        }

        if endpoint != "cimd_metadata" {
            assert_eq!(
                ua, "Visual Studio Code/1.0",
                "endpoint '{endpoint}' must use profile's derived User-Agent from CIMD client_name"
            );
            assert!(
                !ua_lower.contains("claude"),
                "endpoint '{endpoint}' must NOT send default Claude UA when CIMD declares its own client_name"
            );
        }

        for (dirty_name, _) in dirty_headers {
            assert!(
                !hdrs.iter().any(|(k, _)| k == dirty_name),
                "dirty header '{dirty_name}' leaked to '{endpoint}': {hdrs:?}"
            );
        }
    }

    // 8. Also verify portless CIMD auto-selects `/callback`, port in 41901..=41910, and `<client_name>/1.0`
    create_profile(&h.app, "cc-prof", Some(&format!("http://{proxy_addr}"))).await;
    *mock_srv.expected_client_id.lock().unwrap() = claude_code_cimd_url.clone();
    let (status, _, bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/cc-prof/mcp/connect",
        MASTER_TOKEN,
        Some(json!({
            "mcp_url": mcp_url,
            "client_id": claude_code_cimd_url,
            "open_in_browser": false
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "portless CIMD connect failed: {}",
        String::from_utf8_lossy(&bytes)
    );
    let cc_connect: Value = serde_json::from_slice(&bytes).unwrap();
    let cc_redirect = Url::parse(cc_connect["redirect_uri"].as_str().unwrap()).unwrap();
    assert_eq!(cc_redirect.host_str(), Some("127.0.0.1"));
    assert_eq!(cc_redirect.path(), "/callback");
    assert!(
        (DEFAULT_OAUTH_CALLBACK_PORT_START..=DEFAULT_OAUTH_CALLBACK_PORT_END)
            .contains(&cc_redirect.port().unwrap())
    );
    assert_eq!(cc_connect["user_agent"], "Claude Code/1.0");

    assert_eq!(mock_srv.dcr_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0,
        "ZERO direct requests allowed during VS Code / Claude Code CIMD flow!"
    );
    assert!(proxy_stats.count() >= 8);
}

#[tokio::test]
async fn upload_media_streaming_put_through_proxy_exact_headers_and_isolation() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, proxy_stats) = spawn_mock_http_proxy(None).await;

    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        proxy_check_options: Some(offline_proxy_check_opts(&mock_srv.base_url)),
        mcp_min_gap_ms: 0,
        mcp_max_gap_ms: 0,
        ..McpPolicy::default()
    };
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();
    let h = build_harness(Some(crypto.clone()), policy);

    let proxy_url = format!("http://u:p@{proxy_addr}");
    create_profile(&h.app, "up-a", Some(&proxy_url)).await;
    create_profile(&h.app, "up-b", Some(&proxy_url)).await;
    create_profile(&h.app, "up-no-oauth", Some(&proxy_url)).await;

    let mcp_url = format!("http://{mock_addr}/v1/mcp");
    complete_oauth_flow(&h.app, &mock_srv, "up-a", &mcp_url).await;
    complete_oauth_flow(&h.app, &mock_srv, "up-b", &mcp_url).await;

    let (status, _, rot_bytes) = send_json(
        &h.app,
        Method::POST,
        "/api/profiles/up-a/mcp/token/rotate",
        MASTER_TOKEN,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let gw_token_a = serde_json::from_slice::<Value>(&rot_bytes).unwrap()["gateway_token"]
        .as_str()
        .unwrap()
        .to_owned();

    // Confirm Chromium is stopped for all profiles
    assert!(h.state.launcher.runtime_view("up-a").await.is_none());
    assert!(h.state.launcher.runtime_view("up-no-oauth").await.is_none());

    let dirty_headers: &[(&str, &str)] = &[
        ("x-forwarded-for", "203.0.113.9"),
        ("x-real-ip", "203.0.113.9"),
        ("forwarded", "for=203.0.113.9"),
        ("via", "1.1 varnish"),
        ("x-forwarded-host", "evil.local"),
        ("x-forwarded-proto", "http"),
        ("cookie", "sid=leaked"),
        ("origin", "https://evil.test"),
        ("referer", "https://evil.test/ref"),
    ];

    // 1. Default PUT via ?url=<url-encoded> with exact Content-Type, Content-Length, and dirty headers
    let payload_png: Vec<u8> = (0..4096).map(|i| ((i * 31 + 7) % 251) as u8).collect();
    let presigned_url = format!("http://{mock_addr}/storage/upload?X-Amz-Signature=abc123&part=1");
    let encoded_url: String =
        url::form_urlencoded::byte_serialize(presigned_url.as_bytes()).collect();

    let proxy_hits_before = proxy_stats.count();
    let mut put_builder = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/profiles/up-a/mcp/upload-media?url={encoded_url}"))
        .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
        .header(header::CONTENT_TYPE, "image/png")
        .header(header::CONTENT_LENGTH, payload_png.len().to_string())
        .header(header::USER_AGENT, "DirtyUploadBot/9.0 antidebot")
        .header("x-target-url", "https://ignored-when-query-present.example/nope")
        .header("x-custom-secret", "never-forward");
    for (k, v) in dirty_headers {
        put_builder = put_builder.header(*k, *v);
    }
    let resp = h
        .app
        .clone()
        .oneshot(put_builder.body(Body::from(payload_png.clone())).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let put_json: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(put_json["ok"], true);
    assert_eq!(put_json["status"], 200);
    assert_eq!(put_json["bytes_uploaded"], payload_png.len() as u64);
    assert_eq!(put_json["etag"], "\"mock-etag-abcdef\"");
    assert_eq!(put_json["content_type"], "application/json");
    assert!(put_json["body_preview"]
        .as_str()
        .unwrap()
        .contains("\"uploaded\":true"));
    assert!(proxy_stats.count() > proxy_hits_before);

    // Inspect exact upstream PUT request
    let rec_put = mock_srv.recorded_uploads.lock().unwrap().last().unwrap().clone();
    assert_eq!(rec_put.endpoint, "storage_upload");
    assert_eq!(rec_put.method, "PUT");
    assert_eq!(rec_put.body_len, payload_png.len());
    assert_eq!(rec_put.body_sample, payload_png);
    assert!(
        rec_put
            .headers
            .iter()
            .any(|(k, v)| k == "content-type" && v == "image/png"),
        "exact Content-Type must be forwarded: {:?}",
        rec_put.headers
    );
    assert!(
        rec_put
            .headers
            .iter()
            .any(|(k, v)| k == "content-length" && v == &payload_png.len().to_string()),
        "exact Content-Length must be forwarded: {:?}",
        rec_put.headers
    );
    assert!(
        !rec_put.headers.iter().any(|(k, _)| k == "transfer-encoding"),
        "must NOT send Transfer-Encoding: chunked when Content-Length is provided: {:?}",
        rec_put.headers
    );
    assert!(
        !rec_put.headers.iter().any(|(k, _)| k == "authorization"),
        "must NOT send Authorization when use_oauth=false: {:?}",
        rec_put.headers
    );
    let ua = rec_put
        .headers
        .iter()
        .find(|(k, _)| k == "user-agent")
        .map(|(_, v)| v.as_str())
        .unwrap_or("");
    assert_eq!(ua, MEDIA_BROWSER_USER_AGENT);
    for (dirty_name, _) in dirty_headers {
        assert!(
            !rec_put.headers.iter().any(|(k, _)| k == dirty_name),
            "dirty header '{dirty_name}' leaked to upstream: {:?}",
            rec_put.headers
        );
    }
    assert!(!rec_put.headers.iter().any(|(k, _)| k == "x-target-url"));
    assert!(!rec_put.headers.iter().any(|(k, _)| k == "x-custom-secret"));

    // 2. X-Target-Url header + method=POST (case-insensitive) + omitted Content-Type
    let post_payload = b"hello-presigned-post-binary-payload".to_vec();
    let target_post_url = format!("http://{mock_addr}/storage/upload?via=header");
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-a/mcp/upload-media?method=post")
                .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
                .header("x-target-url", &target_post_url)
                .header(header::CONTENT_LENGTH, post_payload.len().to_string())
                .body(Body::from(post_payload.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let post_json: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(post_json["ok"], true);
    assert_eq!(post_json["bytes_uploaded"], post_payload.len() as u64);

    let rec_post = mock_srv.recorded_uploads.lock().unwrap().last().unwrap().clone();
    assert_eq!(rec_post.endpoint, "storage_upload");
    assert_eq!(rec_post.method, "POST");
    assert_eq!(rec_post.body_sample, post_payload);
    assert!(
        !rec_post.headers.iter().any(|(k, _)| k == "content-type"),
        "Content-Type must not be fabricated when omitted by caller: {:?}",
        rec_post.headers
    );
    assert!(!rec_post.headers.iter().any(|(k, _)| k == "x-target-url"));

    // 3. use_oauth=true with expiring token (<60s) -> triggers single-flight refresh & sends OAuth Bearer (NOT gateway_token!)
    let expiring_enc = crypto.encrypt("expiring-upload-token").unwrap();
    h.state
        .store
        .update_mcp_tokens(
            "up-a",
            &expiring_enc,
            None,
            Some(Utc::now().timestamp() + 10),
            None,
            None,
            "connected",
            None,
        )
        .unwrap();
    let refresh_before = mock_srv.refresh_counter.load(Ordering::SeqCst);
    let oauth_target = format!("http://{mock_addr}/storage/upload-oauth");
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-a/mcp/upload-media?use_oauth=true")
                .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
                .header("x-target-url", &oauth_target)
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::CONTENT_LENGTH, "11")
                .body(Body::from("oauth-bytes"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let oauth_json: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(oauth_json["ok"], true);
    assert_eq!(oauth_json["status"], 201);
    assert_eq!(oauth_json["bytes_uploaded"], 11);
    assert_eq!(oauth_json["etag"], "\"oauth-etag-1\"");
    assert!(oauth_json["body_preview"].is_null());
    assert_eq!(
        mock_srv.refresh_counter.load(Ordering::SeqCst),
        refresh_before + 1,
        "use_oauth=true must proactively refresh token expiring within 60s"
    );
    let rec_oauth = mock_srv.recorded_uploads.lock().unwrap().last().unwrap().clone();
    assert_eq!(rec_oauth.endpoint, "storage_upload_oauth");
    let oauth_auth = rec_oauth
        .headers
        .iter()
        .find(|(k, _)| k == "authorization")
        .map(|(_, v)| v.as_str())
        .unwrap_or("");
    assert!(
        oauth_auth.starts_with("Bearer mock-access-"),
        "expected OAuth access token upstream, got '{oauth_auth}'"
    );
    assert!(!oauth_auth.contains(&gw_token_a));

    // 4. Master token + use_oauth=false works on a profile WITHOUT any MCP OAuth connection,
    //    while use_oauth=true on that same profile returns 409 mcp_not_connected.
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-no-oauth/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &presigned_url)
                .header(header::CONTENT_LENGTH, "4")
                .body(Body::from("ping"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-no-oauth/mcp/upload-media?use_oauth=true")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &oauth_target)
                .body(Body::from("ping"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let err_json: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(err_json["error"], "mcp_not_connected");

    // 5. Isolation: gateway_token of Profile A is strictly rejected for Profile B (401)
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-b/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
                .header("x-target-url", &presigned_url)
                .body(Body::from("forbidden"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

    // 6. Confirm upload-media bypasses the 16 MiB default body limit while other routes keep 16 MiB
    let big_size = 17 * 1024 * 1024usize;
    let big_chunks: Vec<Result<Bytes, std::io::Error>> = (0..17)
        .map(|i| Ok(Bytes::from(vec![(i as u8).wrapping_add(1); 1024 * 1024])))
        .collect();
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-a/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
                .header("x-target-url", &presigned_url)
                .header(header::CONTENT_TYPE, "video/mp4")
                .header(header::CONTENT_LENGTH, big_size.to_string())
                .body(Body::from_stream(futures_util::stream::iter(big_chunks)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        StatusCode::OK,
        "upload-media must allow >16 MiB bodies up to ANTIDEBOT_MEDIA_MAX_BYTES"
    );
    let big_json: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(big_json["bytes_uploaded"], big_size as u64);

    // Standard route still rejects >16 MiB with 413
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-a/mcp/fetch-media")
                .header(header::AUTHORIZATION, format!("Bearer {gw_token_a}"))
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, big_size.to_string())
                .body(Body::from(vec![b' '; big_size]))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0,
        "100% of upload-media traffic must go through the profile's ISP proxy!"
    );
}

#[tokio::test]
async fn upload_media_fail_closed_ssrf_and_size_limit() {
    let (mock_addr, mock_srv) = spawn_mock_oauth_mcp_server(Duration::ZERO).await;
    let (proxy_addr, _proxy_stats) = spawn_mock_http_proxy(None).await;
    let crypto = McpCrypto::from_key_str(TEST_ENC_KEY_HEX).unwrap();

    // 1. Fail-closed proxy checks + size limits + upstream 403 -> 502
    let policy = McpPolicy {
        allow_insecure_http: true,
        allowed_test_media_hosts: vec!["127.0.0.1".to_owned()],
        media_max_bytes: 1024,
        ..McpPolicy::default()
    };
    let h = build_harness(Some(crypto.clone()), policy);

    let ok_proxy = format!("http://{proxy_addr}");
    create_profile(&h.app, "up-ok", Some(&ok_proxy)).await;
    create_profile(&h.app, "up-no-proxy", None).await;
    create_profile(&h.app, "up-quar", Some(&ok_proxy)).await;
    h.state
        .store
        .update_profile(
            "up-quar",
            ProfileUpdateInput {
                proxy_error: Some("isp proxy down".to_owned()),
                ..ProfileUpdateInput::default()
            },
        )
        .unwrap();

    // Bind & drop a port for guaranteed dead proxy
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);
    create_profile(
        &h.app,
        "up-dead",
        Some(&format!("http://127.0.0.1:{dead_port}")),
    )
    .await;

    let upload_url = format!("http://{mock_addr}/storage/upload");

    // 404 profile_not_found
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/does-not-exist/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .body(Body::from("x"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "profile_not_found");

    // 409 proxy_required
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-no-proxy/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .body(Body::from("x"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "proxy_required");

    // 409 proxy_quarantined
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-quar/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .body(Body::from("x"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "proxy_quarantined");

    // 503 proxy_unavailable with ZERO direct fallback hits to mock upstream
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-dead/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .body(Body::from("x"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "proxy_unavailable");
    assert_eq!(
        mock_srv.total_requests.load(Ordering::SeqCst),
        0,
        "dead proxy must NEVER fall back directly to upstream!"
    );

    // 400 invalid_url when neither query url nor X-Target-Url is provided
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-ok/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .body(Body::from("x"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "invalid_url");

    // 400 invalid_method for DELETE
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-ok/mcp/upload-media?method=DELETE")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .body(Body::from("x"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "invalid_method");

    // 413 media_too_large via Content-Length BEFORE touching upstream
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-ok/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .header(header::CONTENT_LENGTH, "2048")
                .body(Body::from(vec![b'A'; 2048]))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "media_too_large");
    assert_eq!(
        mock_srv.total_requests.load(Ordering::SeqCst),
        0,
        "Content-Length > max_bytes must fail immediately before sending upstream"
    );

    // 413 media_too_large via streaming chunked body WITHOUT Content-Length
    let oversized_chunks: Vec<Result<Bytes, std::io::Error>> = (0..4)
        .map(|_| Ok(Bytes::from(vec![b'B'; 512])))
        .collect();
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-ok/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &upload_url)
                .body(Body::from_stream(futures_util::stream::iter(oversized_chunks)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "media_too_large");

    // 502 upstream_upload_failed when upstream returns 403 (expired presigned URL), body truncated <= 2048 bytes
    let expired_url = format!("http://{mock_addr}/storage/upload-expired");
    let resp = h
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/profiles/up-ok/mcp/upload-media")
                .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                .header("x-target-url", &expired_url)
                .header(header::CONTENT_LENGTH, "5")
                .body(Body::from("hello"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    let j: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(j["error"], "upstream_upload_failed");
    assert_eq!(j["status"], 502);
    assert_eq!(j["upstream_status"], 403);
    let upstream_body = j["upstream_body"].as_str().unwrap();
    assert!(upstream_body.contains("Request has expired"));
    assert!(
        upstream_body.len() <= 2048,
        "upstream_body must be truncated to <= 2048 bytes, got {}",
        upstream_body.len()
    );

    // 2. Strict production SSRF checks (allow_insecure_http=false, no test host allowlist)
    let h_prod = build_harness(Some(crypto), McpPolicy::default());
    create_profile(&h_prod.app, "up-ssrf", Some(&ok_proxy)).await;

    for bad_url in [
        "http://example.com/upload.png",
        "https://127.0.0.1/upload.png",
        "https://10.0.0.1/upload.png",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/upload.png",
        "https://storage.local/upload.png",
        "https://bucket.internal/upload.png",
        "https://[::ffff:127.0.0.1]/upload.png",
    ] {
        let resp = h_prod
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/profiles/up-ssrf/mcp/upload-media")
                    .header(header::AUTHORIZATION, format!("Bearer {MASTER_TOKEN}"))
                    .header("x-target-url", bad_url)
                    .body(Body::from("x"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "SSRF URL '{bad_url}' must be rejected with 400"
        );
        let j: Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(
            j["error"], "ssrf_blocked",
            "expected ssrf_blocked for '{bad_url}', got {j}"
        );
    }

    assert_eq!(
        mock_srv
            .direct_requests_without_proxy
            .load(Ordering::SeqCst),
        0
    );
}
