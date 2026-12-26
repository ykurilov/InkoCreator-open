//! Local loopback proxy relay (`127.0.0.1:<port>`) supporting HTTP, HTTPS (rustls),
//! and native SOCKS5 (RFC 1928/1929 TCP `CONNECT` + `UDP ASSOCIATE` for HTTP/3 QUIC and WebRTC)
//! upstreams with SSRF protection, structured failure telemetry, and instant kill-switch.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use chrono::Utc;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::task::JoinHandle;
use tokio_rustls::TlsConnector;
use tokio_util::sync::CancellationToken;

use crate::models::{ProxyFailureReason, ProxyScheme, ProxySpec};
use crate::proxy::ip::{parse_ipv4_lenient, strip_brackets};
use crate::proxy::socks5::{
    connect_tcp_classified, open_socks5_tunnel, open_socks5_udp_associate, Socks5Error,
};

/// Maximum allowed HTTP header block size (64 KiB) from client or upstream.
pub const MAX_HEAD_BYTES: usize = 64 * 1024;

/// Default timeout for upstream TCP/TLS/SOCKS5 connect and proxy handshake.
pub const DEFAULT_UPSTREAM_TIMEOUT: Duration = Duration::from_secs(10);

/// Structured telemetry snapshot for the most recent upstream failure observed by the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayFailureSnapshot {
    pub reason: ProxyFailureReason,
    pub http_status: Option<u16>,
    pub detail: String,
    pub at_ms: i64,
}

/// Errors returned when starting the loopback relay listener.
#[derive(Debug, thiserror::Error)]
pub enum RelayStartError {
    #[error("failed to bind loopback relay on 127.0.0.1:{port}: {source}")]
    BindFailed {
        port: u16,
        #[source]
        source: io::Error,
    },

    #[error("failed to initialize rustls client config: {0}")]
    TlsConfig(String),
}

/// Running loopback proxy relay handle.
///
/// Dropping or calling `close()` / `shutdown()` cancels the internal `CancellationToken`,
/// immediately tearing down the accept loop and all active bidirectional TCP/UDP tunnels.
pub struct ProxyRelayHandle {
    port: u16,
    scheme: ProxyScheme,
    cancel: CancellationToken,
    last_failure: Arc<Mutex<Option<RelayFailureSnapshot>>>,
    _accept_task: JoinHandle<()>,
}

impl ProxyRelayHandle {
    /// Starts a loopback relay on `127.0.0.1:<bind_port>` (`0` for an ephemeral port).
    pub async fn start(proxy: ProxySpec, bind_port: u16) -> Result<Self, RelayStartError> {
        Self::start_with_timeout(proxy, bind_port, DEFAULT_UPSTREAM_TIMEOUT).await
    }

    /// Starts a loopback relay with a custom upstream connect/handshake timeout.
    pub async fn start_with_timeout(
        proxy: ProxySpec,
        bind_port: u16,
        upstream_timeout: Duration,
    ) -> Result<Self, RelayStartError> {
        Self::start_inner(proxy, bind_port, upstream_timeout, false).await
    }

    /// Internal constructor allowing integration tests (like `mcp_gateway_e2e`) to reach
    /// mock loopback egress servers through `check_proxy` while keeping SSRF blocking
    /// unconditionally active for all production relays.
    pub(crate) async fn start_with_timeout_and_loopback_opt(
        proxy: ProxySpec,
        bind_port: u16,
        upstream_timeout: Duration,
        allow_loopback_targets_for_test: bool,
    ) -> Result<Self, RelayStartError> {
        Self::start_inner(
            proxy,
            bind_port,
            upstream_timeout,
            allow_loopback_targets_for_test,
        )
        .await
    }

    async fn start_inner(
        proxy: ProxySpec,
        bind_port: u16,
        upstream_timeout: Duration,
        allow_loopback_targets_for_test: bool,
    ) -> Result<Self, RelayStartError> {
        let scheme = proxy.scheme;
        let tls_connector = if scheme == ProxyScheme::Https {
            Some(Arc::new(build_default_tls_connector()?))
        } else {
            None
        };
        let bind_addr = SocketAddr::from(([127, 0, 0, 1], bind_port));
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|source| RelayStartError::BindFailed {
                port: bind_port,
                source,
            })?;
        let actual_port = listener
            .local_addr()
            .map_err(|source| RelayStartError::BindFailed {
                port: bind_port,
                source,
            })?
            .port();

        let cancel = CancellationToken::new();
        let last_failure = Arc::new(Mutex::new(None));

        let ctx = Arc::new(RelayContext {
            proxy,
            upstream_timeout,
            tls_connector,
            cancel: cancel.clone(),
            last_failure: last_failure.clone(),
            allow_loopback_targets_for_test,
        });

        let accept_cancel = cancel.clone();
        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = accept_cancel.cancelled() => break,
                    accept_res = listener.accept() => {
                        match accept_res {
                            Ok((stream, peer)) => {
                                if !peer.ip().is_loopback() {
                                    tracing::warn!(%peer, "relay rejected non-loopback client connection");
                                    continue;
                                }
                                let _ = stream.set_nodelay(true);
                                let conn_ctx = ctx.clone();
                                tokio::spawn(async move {
                                    handle_client_connection(stream, conn_ctx).await;
                                });
                            }
                            Err(err) => {
                                tracing::debug!("relay accept error: {err}");
                                if accept_cancel.is_cancelled() {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        });

        Ok(Self {
            port: actual_port,
            scheme,
            cancel,
            last_failure,
            _accept_task: accept_task,
        })
    }

    /// Returns the bound loopback port on `127.0.0.1`.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Returns the local HTTP proxy URL (`http://127.0.0.1:<port>`) for internal `reqwest` clients.
    pub fn local_proxy_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Browser `--proxy-server=` URL: native `socks5://` for SOCKS5 upstreams (enables UDP
    /// ASSOCIATE for HTTP/3 QUIC and WebRTC), `http://` for HTTP/HTTPS upstreams.
    pub fn browser_proxy_url(&self) -> String {
        match self.scheme {
            ProxyScheme::Socks5 => format!("socks5://127.0.0.1:{}", self.port),
            ProxyScheme::Http | ProxyScheme::Https => format!("http://127.0.0.1:{}", self.port),
        }
    }

    /// Returns `true` when the relay protocol supports SOCKS5 `UDP ASSOCIATE`.
    pub fn supports_udp(&self) -> bool {
        self.scheme == ProxyScheme::Socks5
    }

    /// Returns and clears the most recent upstream failure snapshot.
    pub fn take_last_failure(&self) -> Option<RelayFailureSnapshot> {
        self.last_failure
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
    }

    /// Clones the most recent upstream failure snapshot without clearing it.
    pub fn last_failure(&self) -> Option<RelayFailureSnapshot> {
        self.last_failure
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// Immediately cancels all active relay tunnels and stops accepting new connections.
    pub fn shutdown(&self) {
        self.cancel.cancel();
    }

    /// Consumes the handle and immediately terminates all active tunnels and the listener.
    pub fn close(self) {
        self.shutdown();
    }
}

impl Drop for ProxyRelayHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

struct RelayContext {
    proxy: ProxySpec,
    upstream_timeout: Duration,
    tls_connector: Option<Arc<TlsConnector>>,
    cancel: CancellationToken,
    last_failure: Arc<Mutex<Option<RelayFailureSnapshot>>>,
    allow_loopback_targets_for_test: bool,
}

impl RelayContext {
    fn record_failure(
        &self,
        reason: ProxyFailureReason,
        http_status: Option<u16>,
        detail: impl Into<String>,
    ) {
        if let Ok(mut guard) = self.last_failure.lock() {
            *guard = Some(RelayFailureSnapshot {
                reason,
                http_status,
                detail: detail.into(),
                at_ms: Utc::now().timestamp_millis(),
            });
        }
    }

    fn proxy_auth_header_value(&self) -> Option<String> {
        if !self.proxy.has_auth() {
            return None;
        }
        let creds = format!("{}:{}", self.proxy.username, self.proxy.password.expose());
        Some(format!("Basic {}", BASE64_STANDARD.encode(creds.as_bytes())))
    }
}

fn build_default_tls_connector() -> Result<TlsConnector, RelayStartError> {
    let mut root_store = RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| RelayStartError::TlsConfig(e.to_string()))?
        .with_root_certificates(root_store)
        .with_no_client_auth();

    Ok(TlsConnector::from(Arc::new(config)))
}

#[derive(Debug)]
struct ParsedHttpRequest {
    method: String,
    target: String,
    version: String,
    headers: Vec<(String, String)>,
}

async fn fail_client<W: AsyncWrite + Unpin>(
    writer: &mut W,
    ctx: &RelayContext,
    reason: ProxyFailureReason,
    upstream_status: Option<u16>,
    detail: impl Into<String>,
    resp_status: u16,
    resp_reason: &str,
) {
    ctx.record_failure(reason, upstream_status, detail);
    let _ = write_error_response(writer, resp_status, resp_reason).await;
}

async fn write_head_and_rest<W: AsyncWrite + Unpin, C: AsyncWrite + Unpin>(
    upstream: &mut W,
    client: &mut C,
    head: &[u8],
    rest: &[u8],
    ctx: &RelayContext,
    label: &str,
) -> bool {
    let res = tokio::select! {
        _ = ctx.cancel.cancelled() => return false,
        r = tokio::time::timeout(ctx.upstream_timeout, async {
            upstream.write_all(head).await?;
            if !rest.is_empty() {
                upstream.write_all(rest).await?;
            }
            Ok::<(), io::Error>(())
        }) => r,
    };
    match res {
        Ok(Ok(())) => true,
        Ok(Err(err)) => {
            fail_client(
                client,
                ctx,
                ProxyFailureReason::ConnectionFailed,
                None,
                format!("failed {label}: {err}"),
                502,
                "Bad Gateway",
            )
            .await;
            false
        }
        Err(_) => {
            fail_client(
                client,
                ctx,
                ProxyFailureReason::Timeout,
                None,
                format!("timed out {label}"),
                504,
                "Gateway Timeout",
            )
            .await;
            false
        }
    }
}

async fn read_upstream_head<R: AsyncRead + Unpin>(
    upstream: &mut R,
    ctx: &RelayContext,
    label: &str,
) -> Result<(Vec<u8>, Vec<u8>), Option<(ProxyFailureReason, String, u16, &'static str)>> {
    let res = tokio::select! {
        _ = ctx.cancel.cancelled() => return Err(None),
        r = tokio::time::timeout(
            ctx.upstream_timeout,
            read_http_head(upstream, MAX_HEAD_BYTES, &ctx.cancel),
        ) => r,
    };
    match res {
        Ok(Ok(Some(pair))) => Ok(pair),
        Ok(Ok(None)) => Err(Some((
            ProxyFailureReason::ConnectionFailed,
            format!("upstream closed before {label}"),
            502,
            "Bad Gateway",
        ))),
        Ok(Err(err)) => Err(Some((
            ProxyFailureReason::ConnectionFailed,
            format!("failed reading {label}: {err}"),
            502,
            "Bad Gateway",
        ))),
        Err(_) => Err(Some((
            ProxyFailureReason::Timeout,
            format!("upstream timed out on {label}"),
            504,
            "Gateway Timeout",
        ))),
    }
}

async fn handle_client_connection(mut client: TcpStream, ctx: Arc<RelayContext>) {
    if ctx.proxy.scheme == ProxyScheme::Socks5 {
        let mut first = [0u8; 1];
        let peeked = tokio::select! {
            _ = ctx.cancel.cancelled() => return,
            res = client.peek(&mut first) => res,
        };
        match peeked {
            Ok(0) | Err(_) => return,
            Ok(_) if first[0] == 0x05 => {
                handle_local_socks5_client(client, ctx).await;
                return;
            }
            Ok(_) => {}
        }
    }

    let head_result = read_http_head(&mut client, MAX_HEAD_BYTES, &ctx.cancel).await;
    let (head_bytes, rest) = match head_result {
        Ok(Some(pair)) => pair,
        Ok(None) => return,
        Err(_) => {
            let _ = write_error_response(&mut client, 400, "Bad Request").await;
            return;
        }
    };

    let req = match parse_http_request(&head_bytes) {
        Some(r) => r,
        None => {
            let _ = write_error_response(&mut client, 400, "Bad Request").await;
            return;
        }
    };

    if !ctx.allow_loopback_targets_for_test {
        let target_host = if req.method.eq_ignore_ascii_case("CONNECT") {
            parse_authority_host_port(&req.target, 443).map(|(h, _)| h)
        } else {
            extract_http_target(&req).map(|(h, _, _)| h)
        };
        if target_host.as_deref().is_some_and(is_forbidden_relay_target) {
            tracing::warn!(
                target = ?target_host,
                "relay blocked SSRF target toward loopback/private/link-local/CGNAT/multicast/metadata"
            );
            let _ = write_error_response(&mut client, 403, "Forbidden").await;
            return;
        }
    }

    match ctx.proxy.scheme {
        ProxyScheme::Http => handle_http_or_https_proxy(client, req, rest, ctx, false).await,
        ProxyScheme::Https => handle_http_or_https_proxy(client, req, rest, ctx, true).await,
        ProxyScheme::Socks5 => handle_socks5_proxy(client, req, rest, ctx).await,
    }
}

async fn read_exact_cancel<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut [u8],
    cancel: &CancellationToken,
) -> io::Result<()> {
    tokio::select! {
        _ = cancel.cancelled() => Err(io::Error::new(io::ErrorKind::Interrupted, "relay cancelled")),
        res = reader.read_exact(buf) => res.map(|_| ()),
    }
}

async fn write_socks5_reply(
    client: &mut TcpStream,
    rep: u8,
    bind_addr: SocketAddr,
) -> io::Result<()> {
    let mut reply = Vec::with_capacity(22);
    reply.extend_from_slice(&[0x05, rep, 0x00]);
    match bind_addr {
        SocketAddr::V4(v4) => {
            reply.push(0x01);
            reply.extend_from_slice(&v4.ip().octets());
            reply.extend_from_slice(&v4.port().to_be_bytes());
        }
        SocketAddr::V6(v6) => {
            reply.push(0x04);
            reply.extend_from_slice(&v6.ip().octets());
            reply.extend_from_slice(&v6.port().to_be_bytes());
        }
    }
    client.write_all(&reply).await?;
    client.flush().await
}

fn socks5_error_to_rep(err: &Socks5Error) -> u8 {
    match err {
        Socks5Error::ReplyError { code, .. } => *code,
        Socks5Error::ConnectionRefused(_) => 0x05,
        Socks5Error::NetworkUnreachable(_) => 0x03,
        Socks5Error::DnsFailed(_) => 0x04,
        Socks5Error::Timeout => 0x06,
        _ => 0x01,
    }
}

/// Parses a SOCKS5 UDP datagram header (RFC 1928 section 7), rejecting non-zero `RSV` or `FRAG`.
/// Returns `(dst_host, dst_port)` on success.
fn parse_socks5_udp_dst(packet: &[u8]) -> Option<(String, u16)> {
    if packet.len() < 4 || packet[0] != 0x00 || packet[1] != 0x00 || packet[2] != 0x00 {
        return None;
    }
    match packet[3] {
        0x01 => {
            if packet.len() < 10 {
                return None;
            }
            let ip = Ipv4Addr::new(packet[4], packet[5], packet[6], packet[7]);
            let port = u16::from_be_bytes([packet[8], packet[9]]);
            Some((ip.to_string(), port))
        }
        0x03 => {
            if packet.len() < 5 {
                return None;
            }
            let len = packet[4] as usize;
            if len == 0 || packet.len() < 5 + len + 2 {
                return None;
            }
            let domain = std::str::from_utf8(&packet[5..5 + len]).ok()?;
            let port = u16::from_be_bytes([packet[5 + len], packet[6 + len]]);
            Some((domain.to_owned(), port))
        }
        0x04 => {
            if packet.len() < 22 {
                return None;
            }
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&packet[4..20]);
            let ip = Ipv6Addr::from(octets);
            let port = u16::from_be_bytes([packet[20], packet[21]]);
            Some((ip.to_string(), port))
        }
        _ => None,
    }
}

async fn handle_local_socks5_client(mut client: TcpStream, ctx: Arc<RelayContext>) {
    // 1. Method negotiation: only NO AUTH (0x00) on loopback.
    let mut greeting = [0u8; 2];
    if read_exact_cancel(&mut client, &mut greeting, &ctx.cancel)
        .await
        .is_err()
        || greeting[0] != 0x05
    {
        return;
    }
    let nmethods = greeting[1] as usize;
    let mut methods = vec![0u8; nmethods];
    if read_exact_cancel(&mut client, &mut methods, &ctx.cancel)
        .await
        .is_err()
    {
        return;
    }
    if !methods.contains(&0x00) {
        let _ = client.write_all(&[0x05, 0xFF]).await;
        return;
    }
    if client.write_all(&[0x05, 0x00]).await.is_err() {
        return;
    }

    // 2. Request header: VER | CMD | RSV | ATYP | DST.ADDR | DST.PORT
    let mut req_head = [0u8; 4];
    if read_exact_cancel(&mut client, &mut req_head, &ctx.cancel)
        .await
        .is_err()
    {
        return;
    }
    if req_head[0] != 0x05 || req_head[2] != 0x00 {
        let _ =
            write_socks5_reply(&mut client, 0x01, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        return;
    }
    let cmd = req_head[1];
    let (target_host, target_port) = match req_head[3] {
        0x01 => {
            let mut raw = [0u8; 6];
            if read_exact_cancel(&mut client, &mut raw, &ctx.cancel)
                .await
                .is_err()
            {
                return;
            }
            let ip = Ipv4Addr::new(raw[0], raw[1], raw[2], raw[3]);
            (ip.to_string(), u16::from_be_bytes([raw[4], raw[5]]))
        }
        0x03 => {
            let mut len = [0u8; 1];
            if read_exact_cancel(&mut client, &mut len, &ctx.cancel)
                .await
                .is_err()
            {
                return;
            }
            let mut body = vec![0u8; len[0] as usize + 2];
            if read_exact_cancel(&mut client, &mut body, &ctx.cancel)
                .await
                .is_err()
            {
                return;
            }
            let Ok(domain) = std::str::from_utf8(&body[..body.len() - 2]) else {
                let _ = write_socks5_reply(&mut client, 0x01, SocketAddr::from(([0, 0, 0, 0], 0)))
                    .await;
                return;
            };
            let port = u16::from_be_bytes([body[body.len() - 2], body[body.len() - 1]]);
            (domain.to_owned(), port)
        }
        0x04 => {
            let mut raw = [0u8; 18];
            if read_exact_cancel(&mut client, &mut raw, &ctx.cancel)
                .await
                .is_err()
            {
                return;
            }
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&raw[..16]);
            let ip = Ipv6Addr::from(octets);
            (ip.to_string(), u16::from_be_bytes([raw[16], raw[17]]))
        }
        _ => {
            let _ =
                write_socks5_reply(&mut client, 0x08, SocketAddr::from(([0, 0, 0, 0], 0))).await;
            return;
        }
    };

    match cmd {
        0x01 => {
            if !ctx.allow_loopback_targets_for_test && is_forbidden_relay_target(&target_host) {
                tracing::warn!(target = %target_host, "SOCKS5 relay blocked SSRF CONNECT target");
                let _ =
                    write_socks5_reply(&mut client, 0x02, SocketAddr::from(([0, 0, 0, 0], 0)))
                        .await;
                return;
            }
            let upstream = tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                _ = wait_for_client_eof(&client) => return,
                res = open_socks5_tunnel(&ctx.proxy, &target_host, target_port, ctx.upstream_timeout) => match res {
                    Ok(s) => s,
                    Err(err) => {
                        ctx.record_failure(err.to_failure_reason(), None, err.to_string());
                        let _ = write_socks5_reply(&mut client, socks5_error_to_rep(&err), SocketAddr::from(([0, 0, 0, 0], 0))).await;
                        return;
                    }
                }
            };
            if write_socks5_reply(&mut client, 0x00, SocketAddr::from(([127, 0, 0, 1], 0)))
                .await
                .is_err()
            {
                return;
            }
            tunnel_bidirectional(client, upstream, ctx.cancel.clone()).await;
        }
        0x03 => {
            handle_local_socks5_udp_associate(client, target_port, ctx).await;
        }
        _ => {
            let _ =
                write_socks5_reply(&mut client, 0x07, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        }
    }
}

async fn handle_local_socks5_udp_associate(
    mut client: TcpStream,
    requested_client_port: u16,
    ctx: Arc<RelayContext>,
) {
    let (mut upstream_tcp, upstream_udp_addr) = tokio::select! {
        _ = ctx.cancel.cancelled() => return,
        _ = wait_for_client_eof(&client) => return,
        res = open_socks5_udp_associate(&ctx.proxy, ctx.upstream_timeout) => match res {
            Ok(pair) => pair,
            Err(err) => {
                if !matches!(err, Socks5Error::ReplyError { code: 0x07, .. }) {
                    ctx.record_failure(err.to_failure_reason(), None, err.to_string());
                }
                tracing::debug!(error = %err, "upstream SOCKS5 UDP ASSOCIATE rejected/failed; returning REP=0x07");
                let _ = write_socks5_reply(&mut client, 0x07, SocketAddr::from(([0, 0, 0, 0], 0))).await;
                return;
            }
        }
    };

    if !is_loopback_host(&ctx.proxy.host)
        && is_forbidden_relay_target(&upstream_udp_addr.ip().to_string())
    {
        tracing::warn!(addr = %upstream_udp_addr, "SOCKS5 UDP relay blocked forbidden upstream BND.ADDR");
        let _ =
            write_socks5_reply(&mut client, 0x02, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        return;
    }

    let Ok(client_udp) = UdpSocket::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await else {
        let _ =
            write_socks5_reply(&mut client, 0x01, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        return;
    };
    let Ok(client_udp_addr) = client_udp.local_addr() else {
        let _ =
            write_socks5_reply(&mut client, 0x01, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        return;
    };

    let upstream_bind = if upstream_udp_addr.is_ipv6() {
        SocketAddr::from((Ipv6Addr::UNSPECIFIED, 0))
    } else {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))
    };
    let Ok(upstream_udp) = UdpSocket::bind(upstream_bind).await else {
        let _ =
            write_socks5_reply(&mut client, 0x01, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        return;
    };
    if upstream_udp.connect(upstream_udp_addr).await.is_err() {
        let _ =
            write_socks5_reply(&mut client, 0x01, SocketAddr::from(([0, 0, 0, 0], 0))).await;
        return;
    }

    if write_socks5_reply(&mut client, 0x00, client_udp_addr)
        .await
        .is_err()
    {
        return;
    }

    let mut client_peer: Option<SocketAddr> = (requested_client_port != 0)
        .then(|| SocketAddr::from(([127, 0, 0, 1], requested_client_port)));
    let mut client_buf = vec![0u8; 65_535];
    let mut upstream_buf = vec![0u8; 65_535];
    let mut client_tcp_buf = [0u8; 16];
    let mut upstream_tcp_buf = [0u8; 16];

    loop {
        tokio::select! {
            _ = ctx.cancel.cancelled() => break,
            res = client.read(&mut client_tcp_buf) => {
                if matches!(res, Ok(0) | Err(_)) { break; }
            }
            res = upstream_tcp.read(&mut upstream_tcp_buf) => {
                if matches!(res, Ok(0) | Err(_)) { break; }
            }
            res = client_udp.recv_from(&mut client_buf) => {
                let (n, src) = match res {
                    Ok(pair) => pair,
                    Err(ref err) if is_transient_udp_error(err) => continue,
                    Err(_) => break,
                };
                if !src.ip().is_loopback() {
                    continue;
                }
                if let Some(expected) = client_peer {
                    if src != expected {
                        continue;
                    }
                }
                let packet = &client_buf[..n];
                let Some((dst_host, _dst_port)) = parse_socks5_udp_dst(packet) else {
                    continue;
                };
                if !ctx.allow_loopback_targets_for_test && is_forbidden_relay_target(&dst_host) {
                    tracing::warn!(target = %dst_host, "SOCKS5 UDP relay blocked SSRF datagram target");
                    continue;
                }
                if client_peer.is_none() {
                    client_peer = Some(src);
                }
                let _ = upstream_udp.send(packet).await;
            }
            res = upstream_udp.recv(&mut upstream_buf) => {
                let n = match res {
                    Ok(n) => n,
                    Err(ref err) if is_transient_udp_error(err) => continue,
                    Err(_) => break,
                };
                let packet = &upstream_buf[..n];
                if !is_valid_socks5_udp_packet_header(packet) {
                    continue;
                }
                if let Some(peer) = client_peer {
                    let _ = client_udp.send_to(packet, peer).await;
                }
            }
        }
    }
}

async fn handle_http_or_https_proxy(
    mut client: TcpStream,
    req: ParsedHttpRequest,
    rest: Vec<u8>,
    ctx: Arc<RelayContext>,
    use_tls: bool,
) {
    let upstream_tcp = tokio::select! {
        _ = ctx.cancel.cancelled() => return,
        _ = wait_for_client_eof(&client) => return,
        res = tokio::time::timeout(
            ctx.upstream_timeout,
            connect_tcp_classified(&ctx.proxy.host, ctx.proxy.port),
        ) => {
            match res {
                Ok(Ok(stream)) => stream,
                Ok(Err((reason, detail))) => {
                    fail_client(&mut client, &ctx, reason, None, detail, 502, "Bad Gateway").await;
                    return;
                }
                Err(_) => {
                    fail_client(
                        &mut client,
                        &ctx,
                        ProxyFailureReason::Timeout,
                        None,
                        "upstream proxy TCP connect timed out",
                        504,
                        "Gateway Timeout",
                    )
                    .await;
                    return;
                }
            }
        }
    };

    if !use_tls {
        handle_http_upstream(client, upstream_tcp, req, rest, ctx).await;
        return;
    }

    let Some(connector) = ctx.tls_connector.as_ref() else {
        fail_client(
            &mut client,
            &ctx,
            ProxyFailureReason::TlsError,
            None,
            "TLS connector not initialized",
            502,
            "Bad Gateway",
        )
        .await;
        return;
    };

    let host_clean = strip_brackets(&ctx.proxy.host).to_owned();
    let server_name = match ServerName::try_from(host_clean) {
        Ok(name) => name,
        Err(err) => {
            fail_client(
                &mut client,
                &ctx,
                ProxyFailureReason::TlsError,
                None,
                format!("invalid TLS server name: {err}"),
                502,
                "Bad Gateway",
            )
            .await;
            return;
        }
    };

    let tls_stream = tokio::select! {
        _ = ctx.cancel.cancelled() => return,
        _ = wait_for_client_eof(&client) => return,
        res = tokio::time::timeout(
            ctx.upstream_timeout,
            connector.connect(server_name, upstream_tcp),
        ) => {
            match res {
                Ok(Ok(s)) => s,
                Ok(Err(err)) => {
                    fail_client(
                        &mut client,
                        &ctx,
                        ProxyFailureReason::TlsError,
                        None,
                        format!("HTTPS proxy TLS handshake failed: {err}"),
                        502,
                        "Bad Gateway",
                    )
                    .await;
                    return;
                }
                Err(_) => {
                    fail_client(
                        &mut client,
                        &ctx,
                        ProxyFailureReason::Timeout,
                        None,
                        "HTTPS proxy TLS handshake timed out",
                        504,
                        "Gateway Timeout",
                    )
                    .await;
                    return;
                }
            }
        }
    };

    handle_http_upstream(client, tls_stream, req, rest, ctx).await;
}

async fn handle_http_upstream<U>(
    mut client: TcpStream,
    mut upstream: U,
    req: ParsedHttpRequest,
    rest: Vec<u8>,
    ctx: Arc<RelayContext>,
) where
    U: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let auth_header = ctx.proxy_auth_header_value();

    if req.method.eq_ignore_ascii_case("CONNECT") {
        let mut connect_buf = format!(
            "CONNECT {} HTTP/1.1\r\nHost: {}\r\n",
            req.target, req.target
        );
        if let Some(auth) = auth_header {
            connect_buf.push_str("Proxy-Authorization: ");
            connect_buf.push_str(&auth);
            connect_buf.push_str("\r\n");
        }
        connect_buf.push_str("\r\n");

        if !write_head_and_rest(
            &mut upstream,
            &mut client,
            connect_buf.as_bytes(),
            &[],
            &ctx,
            "writing CONNECT to upstream",
        )
        .await
        {
            return;
        }

        let head_res = tokio::select! {
            _ = wait_for_client_eof(&client) => return,
            res = read_upstream_head(&mut upstream, &ctx, "CONNECT response") => res,
        };
        let (resp_head, extra) = match head_res {
            Ok(pair) => pair,
            Err(Some((r, d, sc, sr))) => {
                fail_client(&mut client, &ctx, r, None, d, sc, sr).await;
                return;
            }
            Err(None) => return,
        };

        let Some(status) = parse_http_status_code(&resp_head) else {
            fail_client(
                &mut client,
                &ctx,
                ProxyFailureReason::ConnectionFailed,
                None,
                "malformed HTTP status line from upstream proxy on CONNECT",
                502,
                "Bad Gateway",
            )
            .await;
            return;
        };

        match status {
            200..=299 => {
                if client
                    .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                    .await
                    .is_err()
                {
                    return;
                }
                if !extra.is_empty() && client.write_all(&extra).await.is_err() {
                    return;
                }
                if !rest.is_empty() && upstream.write_all(&rest).await.is_err() {
                    return;
                }
                tunnel_bidirectional(client, upstream, ctx.cancel.clone()).await;
            }
            407 => {
                // CRITICAL: NEVER forward 407 to Chromium (prevents native auth popup).
                fail_client(
                    &mut client,
                    &ctx,
                    ProxyFailureReason::AuthenticationFailed,
                    Some(407),
                    "upstream proxy returned HTTP 407 Proxy Authentication Required on CONNECT",
                    502,
                    "Bad Gateway",
                )
                .await;
            }
            402 => {
                fail_client(
                    &mut client,
                    &ctx,
                    ProxyFailureReason::PaymentRequired,
                    Some(402),
                    "upstream proxy returned HTTP 402 Payment Required on CONNECT",
                    402,
                    "Payment Required",
                )
                .await;
            }
            403 => {
                fail_client(
                    &mut client,
                    &ctx,
                    ProxyFailureReason::ForbiddenByProxy,
                    Some(403),
                    "upstream proxy returned HTTP 403 Forbidden on CONNECT",
                    403,
                    "Forbidden",
                )
                .await;
            }
            code => {
                fail_client(
                    &mut client,
                    &ctx,
                    ProxyFailureReason::ConnectionFailed,
                    Some(code),
                    format!("upstream proxy rejected CONNECT with HTTP {code}"),
                    502,
                    "Bad Gateway",
                )
                .await;
            }
        }
        return;
    }

    // Plain HTTP request through HTTP/HTTPS upstream proxy.
    let mut out = format!("{} {} {}\r\n", req.method, req.target, req.version);
    append_filtered_headers(&mut out, &req.headers);
    if let Some(auth) = auth_header {
        out.push_str("Proxy-Authorization: ");
        out.push_str(&auth);
        out.push_str("\r\n");
    }
    out.push_str("Connection: close\r\nProxy-Connection: close\r\n\r\n");

    let (mut client_r, mut client_w) = tokio::io::split(client);
    let (mut up_r, mut up_w) = tokio::io::split(upstream);

    if !write_head_and_rest(
        &mut up_w,
        &mut client_w,
        out.as_bytes(),
        &rest,
        &ctx,
        "sending HTTP request to upstream proxy",
    )
    .await
    {
        return;
    }

    let stop_c2u = ctx.cancel.child_token();
    let c2u_cancel = stop_c2u.clone();
    let c2u_task = tokio::spawn(async move {
        tokio::select! {
            _ = c2u_cancel.cancelled() => {}
            _ = tokio::io::copy(&mut client_r, &mut up_w) => {}
        }
    });

    let (resp_head, extra) = match read_upstream_head(&mut up_r, &ctx, "HTTP response").await {
        Ok(pair) => pair,
        Err(err) => {
            stop_c2u.cancel();
            c2u_task.abort();
            if let Some((r, d, sc, sr)) = err {
                fail_client(&mut client_w, &ctx, r, None, d, sc, sr).await;
            }
            return;
        }
    };

    if let Some(status) = parse_http_status_code(&resp_head) {
        if status == 407 {
            stop_c2u.cancel();
            c2u_task.abort();
            // CRITICAL: NEVER forward 407 to Chromium.
            fail_client(
                &mut client_w,
                &ctx,
                ProxyFailureReason::AuthenticationFailed,
                Some(407),
                "upstream proxy returned HTTP 407 Proxy Authentication Required",
                502,
                "Bad Gateway",
            )
            .await;
            return;
        }
        if status == 402 {
            ctx.record_failure(
                ProxyFailureReason::PaymentRequired,
                Some(402),
                "upstream proxy returned HTTP 402 Payment Required",
            );
        }
    }

    if client_w.write_all(&resp_head).await.is_ok()
        && (extra.is_empty() || client_w.write_all(&extra).await.is_ok())
    {
        tokio::select! {
            _ = ctx.cancel.cancelled() => {}
            _ = tokio::io::copy(&mut up_r, &mut client_w) => {}
        }
    }

    stop_c2u.cancel();
    let _ = client_w.shutdown().await;
    c2u_task.abort();
}

async fn handle_socks5_proxy(
    mut client: TcpStream,
    req: ParsedHttpRequest,
    rest: Vec<u8>,
    ctx: Arc<RelayContext>,
) {
    let is_connect = req.method.eq_ignore_ascii_case("CONNECT");
    let (target_host, target_port, origin_target) = if is_connect {
        let Some((h, p)) = parse_authority_host_port(&req.target, 443) else {
            let _ = write_error_response(&mut client, 400, "Bad Request").await;
            return;
        };
        (h, p, None)
    } else {
        let Some((h, p, o)) = extract_http_target(&req) else {
            let _ = write_error_response(&mut client, 400, "Bad Request").await;
            return;
        };
        (h, p, Some(o))
    };

    let mut upstream = tokio::select! {
        _ = ctx.cancel.cancelled() => return,
        _ = wait_for_client_eof(&client) => return,
        res = open_socks5_tunnel(&ctx.proxy, &target_host, target_port, ctx.upstream_timeout) => {
            match res {
                Ok(stream) => stream,
                Err(err) => {
                    fail_client(
                        &mut client,
                        &ctx,
                        err.to_failure_reason(),
                        None,
                        err.to_string(),
                        502,
                        "Bad Gateway",
                    )
                    .await;
                    return;
                }
            }
        }
    };

    if is_connect {
        if client
            .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
            .await
            .is_err()
        {
            return;
        }
        if !rest.is_empty() && upstream.write_all(&rest).await.is_err() {
            return;
        }
    } else {
        let mut out = format!("{} {} {}\r\n", req.method, origin_target.unwrap(), req.version);
        if !append_filtered_headers(&mut out, &req.headers) {
            let formatted_host = if target_host.contains(':') {
                format!("[{target_host}]")
            } else {
                target_host
            };
            if target_port == 80 {
                out.push_str(&format!("Host: {formatted_host}\r\n"));
            } else {
                out.push_str(&format!("Host: {formatted_host}:{target_port}\r\n"));
            }
        }
        out.push_str("Connection: close\r\n\r\n");

        if !write_head_and_rest(
            &mut upstream,
            &mut client,
            out.as_bytes(),
            &rest,
            &ctx,
            "sending HTTP request over SOCKS5 tunnel",
        )
        .await
        {
            return;
        }
    }

    tunnel_bidirectional(client, upstream, ctx.cancel.clone()).await;
}

fn append_filtered_headers(out: &mut String, headers: &[(String, String)]) -> bool {
    let mut has_host = false;
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("proxy-authorization")
            || name.eq_ignore_ascii_case("connection")
            || name.eq_ignore_ascii_case("proxy-connection")
        {
            continue;
        }
        if name.eq_ignore_ascii_case("host") {
            has_host = true;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(value);
        out.push_str("\r\n");
    }
    has_host
}

async fn tunnel_bidirectional<A, B>(mut a: A, mut b: B, cancel: CancellationToken)
where
    A: AsyncRead + AsyncWrite + Unpin,
    B: AsyncRead + AsyncWrite + Unpin,
{
    tokio::select! {
        _ = cancel.cancelled() => {}
        _ = tokio::io::copy_bidirectional(&mut a, &mut b) => {}
    }
}

/// Completes when the client closes its write half (EOF) without consuming any pipelined bytes.
async fn wait_for_client_eof(stream: &TcpStream) {
    let mut byte = [0u8; 1];
    match stream.peek(&mut byte).await {
        Ok(0) | Err(_) => {}
        Ok(_) => std::future::pending::<()>().await,
    }
}

async fn write_error_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    status: u16,
    reason: &str,
) -> io::Result<()> {
    let body =
        format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    writer.write_all(body.as_bytes()).await?;
    writer.flush().await
}

async fn read_http_head<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
    cancel: &CancellationToken,
) -> io::Result<Option<(Vec<u8>, Vec<u8>)>> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 4096];

    loop {
        let n = tokio::select! {
            _ = cancel.cancelled() => {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "relay cancelled"));
            }
            res = reader.read(&mut tmp) => res?,
        };

        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF before end of HTTP headers",
            ));
        }

        buf.extend_from_slice(&tmp[..n]);

        if let Some(pos) = find_header_end(&buf) {
            let head_end = pos + 4;
            if head_end > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "HTTP header exceeds MAX_HEAD_BYTES",
                ));
            }
            let rest = buf.split_off(head_end);
            return Ok(Some((buf, rest)));
        }

        if buf.len() > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP header exceeds MAX_HEAD_BYTES",
            ));
        }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_http_request(head: &[u8]) -> Option<ParsedHttpRequest> {
    let text = std::str::from_utf8(head).ok()?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let version = parts.next()?.to_string();
    if parts.next().is_some() {
        return None;
    }

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        headers.push((name.trim().to_string(), value.trim().to_string()));
    }

    Some(ParsedHttpRequest {
        method,
        target,
        version,
        headers,
    })
}

fn parse_http_status_code(head: &[u8]) -> Option<u16> {
    let first_line_end = head
        .windows(2)
        .position(|w| w == b"\r\n")
        .unwrap_or(head.len());
    let first_line = std::str::from_utf8(&head[..first_line_end]).ok()?;
    let mut parts = first_line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

fn parse_authority_host_port(authority: &str, default_port: u16) -> Option<(String, u16)> {
    let s = authority.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(after_open) = s.strip_prefix('[') {
        let (host, after_close) = after_open.split_once(']')?;
        if host.is_empty() {
            return None;
        }
        let port = if let Some(port_str) = after_close.strip_prefix(':') {
            port_str.parse::<u16>().ok()?
        } else if after_close.is_empty() {
            default_port
        } else {
            return None;
        };
        return Some((host.to_string(), port));
    }

    match s.rsplit_once(':') {
        Some((host, port_str)) if !host.contains(':') => {
            let port = port_str.parse::<u16>().ok()?;
            if host.is_empty() || port == 0 {
                return None;
            }
            Some((host.to_string(), port))
        }
        Some(_) => None,
        None => Some((s.to_string(), default_port)),
    }
}

fn is_transient_udp_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::WouldBlock
            | io::ErrorKind::Interrupted
    ) || err.raw_os_error() == Some(10054)
}

fn is_valid_socks5_udp_packet_header(packet: &[u8]) -> bool {
    packet.len() >= 10 && packet[0] == 0 && packet[1] == 0 && packet[2] == 0
}

fn is_forbidden_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64; // 100.64.0.0/10 (RFC 6598)
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || is_cgnat
        || v4.is_multicast()
        || v4.is_unspecified()
        || v4.is_broadcast()
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    let trimmed = strip_brackets(host.trim()).trim_end_matches('.');
    if trimmed.eq_ignore_ascii_case("localhost")
        || trimmed.to_ascii_lowercase().ends_with(".localhost")
    {
        return true;
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => v4.is_loopback(),
            IpAddr::V6(v6) => {
                v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
            }
        };
    }
    parse_ipv4_lenient(trimmed).is_some_and(|v4| v4.is_loopback())
}

/// Full SSRF target filter blocking loopback, RFC 1918 private, link-local (`169.254.169.254`),
/// CGNAT (`100.64.0.0/10`), multicast, unspecified/broadcast, `.local`, `.internal`, `localhost`,
/// and IPv4-mapped IPv6 equivalents.
pub fn is_forbidden_relay_target(host: &str) -> bool {
    let trimmed = strip_brackets(host.trim()).trim_end_matches('.');
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower == "metadata.goog"
    {
        return true;
    }
    if let Ok(v6) = trimmed.parse::<Ipv6Addr>() {
        let is_link_local = (v6.segments()[0] & 0xffc0) == 0xfe80;
        let is_unique_local = (v6.segments()[0] & 0xfe00) == 0xfc00;
        let mapped_forbidden = v6.to_ipv4_mapped().is_some_and(is_forbidden_ipv4);
        return v6.is_loopback()
            || v6.is_unspecified()
            || v6.is_multicast()
            || is_link_local
            || is_unique_local
            || mapped_forbidden;
    }
    if let Some(v4) = parse_ipv4_lenient(trimmed) {
        return is_forbidden_ipv4(v4);
    }
    false
}

fn extract_http_target(req: &ParsedHttpRequest) -> Option<(String, u16, String)> {
    if req.target.starts_with("http://") || req.target.starts_with("https://") {
        let parsed = url::Url::parse(&req.target).ok()?;
        let host = parsed.host_str()?.to_string();
        let default_port = if parsed.scheme() == "https" { 443 } else { 80 };
        let port = parsed.port().unwrap_or(default_port);
        let mut origin = parsed.path().to_string();
        if origin.is_empty() {
            origin.push('/');
        }
        if let Some(q) = parsed.query() {
            origin.push('?');
            origin.push_str(q);
        }
        return Some((host, port, origin));
    }

    let host_header = req
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.as_str())?;
    let (host, port) = parse_authority_host_port(host_header, 80)?;
    let origin = if req.target.is_empty() {
        "/".to_string()
    } else {
        req.target.clone()
    };
    Some((host, port, origin))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::RedactedString;

    fn local_spec(scheme: ProxyScheme, port: u16, user: &str, pass: &str) -> ProxySpec {
        ProxySpec {
            scheme,
            host: "127.0.0.1".into(),
            port,
            username: user.into(),
            password: RedactedString::new(pass),
        }
    }

    async fn read_head_str(stream: &mut TcpStream) -> String {
        let (mut buf, mut total) = (vec![0u8; 4096], Vec::new());
        while let Ok(n) = stream.read(&mut buf).await {
            if n == 0 {
                break;
            }
            total.extend_from_slice(&buf[..n]);
            if find_header_end(&total).is_some() {
                break;
            }
        }
        String::from_utf8_lossy(&total).into_owned()
    }

    async fn spawn_http_reply(reply: &'static [u8]) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let _ = read_http_head(&mut s, MAX_HEAD_BYTES, &CancellationToken::new()).await;
            let _ = s.write_all(reply).await;
        });
        port
    }

    async fn send_connect_and_read(relay: &ProxyRelayHandle, target: &str) -> (TcpStream, String) {
        let mut c = TcpStream::connect(("127.0.0.1", relay.port())).await.unwrap();
        c.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let resp = read_head_str(&mut c).await;
        (c, resp)
    }

    #[tokio::test]
    async fn http_connect_auth_407_402_403_plain_403_tls_and_kill_switch() {
        let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = up.local_addr().unwrap().port();
        let exp_auth = format!("Basic {}", BASE64_STANDARD.encode(b"alice:sec:ret"));
        let srv = tokio::spawn(async move {
            let (mut s, _) = up.accept().await.unwrap();
            let (head, _) = read_http_head(&mut s, MAX_HEAD_BYTES, &CancellationToken::new())
                .await
                .unwrap()
                .unwrap();
            let t = String::from_utf8_lossy(&head);
            assert!(
                t.starts_with("CONNECT example.com:443 HTTP/1.1\r\n")
                    && t.contains(&format!("Proxy-Authorization: {exp_auth}\r\n"))
            );
            s.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .await
                .unwrap();
            let mut m = [0u8; 5];
            s.read_exact(&mut m).await.unwrap();
            assert_eq!(&m, b"HELLO");
            s.write_all(b"WORLD").await.unwrap();
        });
        let relay =
            ProxyRelayHandle::start(local_spec(ProxyScheme::Http, up_port, "alice", "sec:ret"), 0)
                .await
                .unwrap();
        let (mut c, resp) = send_connect_and_read(&relay, "example.com:443").await;
        assert!(resp.starts_with("HTTP/1.1 200 "));
        c.write_all(b"HELLO").await.unwrap();
        let mut r = [0u8; 5];
        c.read_exact(&mut r).await.unwrap();
        assert_eq!(&r, b"WORLD");
        assert!(relay.last_failure().is_none());
        relay.close();
        srv.await.unwrap();

        for (reply, client_code, exp_reason, exp_status) in [
            (
                &b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"[..],
                502u16,
                ProxyFailureReason::AuthenticationFailed,
                407u16,
            ),
            (
                &b"HTTP/1.1 402 Payment Required\r\n\r\n"[..],
                402,
                ProxyFailureReason::PaymentRequired,
                402,
            ),
            (
                &b"HTTP/1.1 403 Forbidden\r\n\r\n"[..],
                403,
                ProxyFailureReason::ForbiddenByProxy,
                403,
            ),
        ] {
            let p = spawn_http_reply(reply).await;
            let rl = ProxyRelayHandle::start(local_spec(ProxyScheme::Http, p, "bad", "creds"), 0)
                .await
                .unwrap();
            let (_, resp) = send_connect_and_read(&rl, "example.com:443").await;
            assert!(resp.starts_with(&format!("HTTP/1.1 {client_code} ")));
            if exp_status == 407 {
                assert!(!resp.contains("407"));
            }
            let snap = rl.take_last_failure().unwrap();
            assert_eq!((snap.reason, snap.http_status), (exp_reason, Some(exp_status)));
            rl.close();
        }

        let p403 =
            spawn_http_reply(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
        let r403 = ProxyRelayHandle::start(local_spec(ProxyScheme::Http, p403, "", ""), 0)
            .await
            .unwrap();
        let mut c = TcpStream::connect(("127.0.0.1", r403.port())).await.unwrap();
        c.write_all(b"GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")
            .await
            .unwrap();
        assert!(read_head_str(&mut c).await.starts_with("HTTP/1.1 403 ") && r403.take_last_failure().is_none());
        r403.close();

        // HTTPS TLS error + kill-switch close
        let tls_up = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tls_port = tls_up.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = tls_up.accept().await.unwrap();
            let _ = s.read(&mut [0u8; 64]).await;
            let _ = s.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
        });
        let tls_rl = ProxyRelayHandle::start(local_spec(ProxyScheme::Https, tls_port, "", ""), 0)
            .await
            .unwrap();
        assert!(send_connect_and_read(&tls_rl, "example.com:443").await.1.starts_with("HTTP/1.1 502 "));
        assert_eq!(tls_rl.take_last_failure().unwrap().reason, ProxyFailureReason::TlsError);
        tls_rl.close();

        let hold = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hold_port = hold.local_addr().unwrap().port();
        let hold_task = tokio::spawn(async move {
            let (mut s, _) = hold.accept().await.unwrap();
            let _ = read_http_head(&mut s, MAX_HEAD_BYTES, &CancellationToken::new()).await;
            let _ = s.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await;
            let _ = s.read(&mut [0u8; 16]).await;
        });
        let rl = ProxyRelayHandle::start(local_spec(ProxyScheme::Http, hold_port, "", ""), 0)
            .await
            .unwrap();
        let (mut c, resp) = send_connect_and_read(&rl, "example.com:443").await;
        assert!(resp.starts_with("HTTP/1.1 200 "));
        let t0 = std::time::Instant::now();
        rl.close();
        let res = tokio::time::timeout(Duration::from_secs(2), c.read(&mut [0u8; 16]))
            .await
            .unwrap();
        assert!(matches!(res, Ok(0) | Err(_)) && t0.elapsed() < Duration::from_secs(1));
        let _ = tokio::time::timeout(Duration::from_secs(2), hold_task).await;
    }

    #[tokio::test]
    async fn blocks_all_ssrf_targets_immediately_with_403() {
        let remote_spec = ProxySpec {
            scheme: ProxyScheme::Http,
            host: "198.51.100.10".into(),
            port: 8080,
            username: "u".into(),
            password: RedactedString::new("p"),
        };
        let relay =
            ProxyRelayHandle::start_with_timeout(remote_spec, 0, Duration::from_secs(5))
                .await
                .unwrap();

        for connect_target in [
            "127.0.0.1:9333",
            "127.1.2.3:80",
            "10.0.0.1:80",
            "172.16.0.1:80",
            "192.168.1.1:80",
            "100.64.0.1:80",
            "100.127.255.254:80",
            "224.0.0.1:80",
            "169.254.169.254:80",
            "0.0.0.0:80",
            "[::1]:9333",
            "[::ffff:127.0.0.1]:80",
            "[::ffff:100.64.0.1]:80",
            "[fe80::1]:80",
            "[fc00::1]:80",
            "[ff02::1]:80",
            "localhost:8080",
            "sub.localhost:8080",
            "printer.local:80",
            "service.internal:80",
            "metadata.google.internal:80",
            "metadata.goog:80",
        ] {
            let (_, resp) = send_connect_and_read(&relay, connect_target).await;
            assert!(
                resp.starts_with("HTTP/1.1 403 "),
                "CONNECT {connect_target} must be blocked with 403, got: {resp}"
            );
        }

        for http_url in [
            "http://127.0.0.1:3000/api/health",
            "http://localhost:8080/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/status",
            "http://api.internal/secret",
            "http://device.local/config",
            "http://[::1]:9333/json/version",
        ] {
            let mut c = TcpStream::connect(("127.0.0.1", relay.port())).await.unwrap();
            c.write_all(format!("GET {http_url} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let resp = read_head_str(&mut c).await;
            assert!(
                resp.starts_with("HTTP/1.1 403 "),
                "GET {http_url} must be blocked with 403, got: {resp}"
            );
        }

        // Public IPs and domains must NOT be blocked by SSRF filter
        assert!(!is_forbidden_relay_target("1.1.1.1"));
        assert!(!is_forbidden_relay_target("198.51.100.42"));
        assert!(!is_forbidden_relay_target("example.com"));
        assert!(!is_forbidden_relay_target("100.128.0.1"));

        assert!(relay.last_failure().is_none());
        relay.close();
    }

    struct MockSocks5Server {
        port: u16,
        udp_received_count: Arc<std::sync::atomic::AtomicUsize>,
        active_udp_sessions: Arc<std::sync::atomic::AtomicUsize>,
        cancel: CancellationToken,
    }

    impl Drop for MockSocks5Server {
        fn drop(&mut self) {
            self.cancel.cancel();
        }
    }

    #[derive(Clone, Copy)]
    enum MockUdpMode {
        Echo { return_unspecified_ip: bool },
        RejectUnsupported,
        CloseImmediately,
    }

    async fn spawn_mock_socks5_upstream(
        expected_user: &'static str,
        expected_pass: &'static str,
        udp_mode: MockUdpMode,
    ) -> MockSocks5Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let udp_received_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let active_udp_sessions = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cancel = CancellationToken::new();

        let srv_cancel = cancel.clone();
        let srv_udp_cnt = udp_received_count.clone();
        let srv_active = active_udp_sessions.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = srv_cancel.cancelled() => break,
                    res = listener.accept() => {
                        let Ok((mut s, _)) = res else { break; };
                        let udp_cnt = srv_udp_cnt.clone();
                        let active = srv_active.clone();
                        let conn_cancel = srv_cancel.clone();
                        tokio::spawn(async move {
                            let mut g = [0u8; 2];
                            if s.read_exact(&mut g).await.is_err() || g[0] != 0x05 { return; }
                            let mut methods = vec![0u8; g[1] as usize];
                            if s.read_exact(&mut methods).await.is_err() { return; }
                            if !expected_user.is_empty() {
                                assert_eq!(methods, vec![0x02]);
                                if s.write_all(&[0x05, 0x02]).await.is_err() { return; }
                                let mut ah = [0u8; 2];
                                if s.read_exact(&mut ah).await.is_err() { return; }
                                let mut u = vec![0u8; ah[1] as usize];
                                if s.read_exact(&mut u).await.is_err() { return; }
                                let mut pl = [0u8; 1];
                                if s.read_exact(&mut pl).await.is_err() { return; }
                                let mut p = vec![0u8; pl[0] as usize];
                                if s.read_exact(&mut p).await.is_err() { return; }
                                let ok = u == expected_user.as_bytes() && p == expected_pass.as_bytes();
                                let _ = s.write_all(&[0x01, if ok { 0x00 } else { 0x01 }]).await;
                                if !ok { return; }
                            } else if s.write_all(&[0x05, 0x00]).await.is_err() {
                                return;
                            }

                            let mut rh = [0u8; 4];
                            if s.read_exact(&mut rh).await.is_err() { return; }
                            let target_desc = match rh[3] {
                                0x01 => {
                                    let mut raw = [0u8; 6];
                                    if s.read_exact(&mut raw).await.is_err() { return; }
                                    format!("ipv4:{}.{}.{}.{}:{}", raw[0], raw[1], raw[2], raw[3], u16::from_be_bytes([raw[4], raw[5]]))
                                }
                                0x03 => {
                                    let mut l = [0u8; 1];
                                    if s.read_exact(&mut l).await.is_err() { return; }
                                    let mut raw = vec![0u8; l[0] as usize + 2];
                                    if s.read_exact(&mut raw).await.is_err() { return; }
                                    let dom = String::from_utf8_lossy(&raw[..raw.len() - 2]);
                                    let port = u16::from_be_bytes([raw[raw.len() - 2], raw[raw.len() - 1]]);
                                    format!("domain:{dom}:{port}")
                                }
                                0x04 => {
                                    let mut raw = [0u8; 18];
                                    if s.read_exact(&mut raw).await.is_err() { return; }
                                    format!("ipv6:{}", u16::from_be_bytes([raw[16], raw[17]]))
                                }
                                _ => return,
                            };

                            match rh[1] {
                                0x01 => {
                                    let _ = s.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]).await;
                                    let _ = s.write_all(target_desc.as_bytes()).await;
                                    let mut buf = [0u8; 64];
                                    if let Ok(n) = s.read(&mut buf).await {
                                        if n > 0 {
                                            let _ = s.write_all(&buf[..n]).await;
                                        }
                                    }
                                }
                                0x03 => match udp_mode {
                                    MockUdpMode::RejectUnsupported => {
                                        let _ = s.write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                                    }
                                    MockUdpMode::CloseImmediately => {
                                        drop(s);
                                    }
                                    MockUdpMode::Echo { return_unspecified_ip } => {
                                        let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
                                        let udp_port = udp.local_addr().unwrap().port();
                                        let bnd_ip = if return_unspecified_ip { [0, 0, 0, 0] } else { [127, 0, 0, 1] };
                                        let mut rep = vec![0x05, 0x00, 0x00, 0x01];
                                        rep.extend_from_slice(&bnd_ip);
                                        rep.extend_from_slice(&udp_port.to_be_bytes());
                                        if s.write_all(&rep).await.is_err() { return; }

                                        active.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                        let mut tcp_buf = [0u8; 16];
                                        let mut udp_buf = vec![0u8; 4096];
                                        loop {
                                            tokio::select! {
                                                _ = conn_cancel.cancelled() => break,
                                                r = s.read(&mut tcp_buf) => {
                                                    if matches!(r, Ok(0) | Err(_)) { break; }
                                                }
                                                r = udp.recv_from(&mut udp_buf) => {
                                                    let Ok((n, from)) = r else { break; };
                                                    udp_cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                                    let _ = udp.send_to(&udp_buf[..n], from).await;
                                                }
                                            }
                                        }
                                        active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                                    }
                                },
                                _ => {
                                    let _ = s.write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]).await;
                                }
                            }
                        });
                    }
                }
            }
        });

        MockSocks5Server {
            port,
            udp_received_count,
            active_udp_sessions,
            cancel,
        }
    }

    fn build_socks5_udp_packet(
        frag: u8,
        atyp: u8,
        addr: &[u8],
        port: u16,
        payload: &[u8],
    ) -> Vec<u8> {
        let mut pkt = vec![0x00, 0x00, frag, atyp];
        pkt.extend_from_slice(addr);
        pkt.extend_from_slice(&port.to_be_bytes());
        pkt.extend_from_slice(payload);
        pkt
    }

    async fn socks5_client_handshake(stream: &mut TcpStream) {
        stream.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        let mut rep = [0u8; 2];
        stream.read_exact(&mut rep).await.unwrap();
        assert_eq!(rep, [0x05, 0x00]);
    }

    #[tokio::test]
    async fn socks5_relay_tcp_connect_ipv4_domain_and_auth() {
        let up =
            spawn_mock_socks5_upstream("alice", "s3cr3t", MockUdpMode::RejectUnsupported).await;
        let relay =
            ProxyRelayHandle::start(local_spec(ProxyScheme::Socks5, up.port, "alice", "s3cr3t"), 0)
                .await
                .unwrap();
        assert_eq!(
            relay.browser_proxy_url(),
            format!("socks5://127.0.0.1:{}", relay.port())
        );
        assert!(relay.supports_udp());

        let http_relay = ProxyRelayHandle::start(local_spec(ProxyScheme::Http, up.port, "", ""), 0)
            .await
            .unwrap();
        assert_eq!(
            http_relay.browser_proxy_url(),
            format!("http://127.0.0.1:{}", http_relay.port())
        );
        assert!(!http_relay.supports_udp());
        http_relay.close();

        // 1. CONNECT IPv4
        let mut c1 = TcpStream::connect(("127.0.0.1", relay.port())).await.unwrap();
        socks5_client_handshake(&mut c1).await;
        c1.write_all(&[0x05, 0x01, 0x00, 0x01, 93, 184, 216, 34, 0x01, 0xbb])
            .await
            .unwrap();
        let mut r1 = [0u8; 10];
        c1.read_exact(&mut r1).await.unwrap();
        assert_eq!(&r1[..2], &[0x05, 0x00]);
        let mut banner = [0u8; 22];
        c1.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"ipv4:93.184.216.34:443");
        c1.write_all(b"PING").await.unwrap();
        let mut echo = [0u8; 4];
        c1.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"PING");
        drop(c1);

        // 2. CONNECT DOMAINNAME (ATYP=0x03)
        let mut c2 = TcpStream::connect(("127.0.0.1", relay.port())).await.unwrap();
        socks5_client_handshake(&mut c2).await;
        let dom = b"quic.example.com";
        let mut req = vec![0x05, 0x01, 0x00, 0x03, dom.len() as u8];
        req.extend_from_slice(dom);
        req.extend_from_slice(&443u16.to_be_bytes());
        c2.write_all(&req).await.unwrap();
        let mut r2 = [0u8; 10];
        c2.read_exact(&mut r2).await.unwrap();
        assert_eq!(&r2[..2], &[0x05, 0x00]);
        let mut banner2 = [0u8; 27];
        c2.read_exact(&mut banner2).await.unwrap();
        assert_eq!(&banner2, b"domain:quic.example.com:443");

        relay.close();
    }

    #[tokio::test]
    async fn socks5_relay_udp_associate_roundtrip_fail_closed_ssrf_and_shutdown() {
        let up = spawn_mock_socks5_upstream(
            "udpuser",
            "udppass",
            MockUdpMode::Echo {
                return_unspecified_ip: true,
            },
        )
        .await;
        let relay = ProxyRelayHandle::start(
            local_spec(ProxyScheme::Socks5, up.port, "udpuser", "udppass"),
            0,
        )
        .await
        .unwrap();

        let mut ctrl = TcpStream::connect(("127.0.0.1", relay.port())).await.unwrap();
        socks5_client_handshake(&mut ctrl).await;
        ctrl.write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();

        let mut rep = [0u8; 10];
        ctrl.read_exact(&mut rep).await.unwrap();
        assert_eq!(&rep[..4], &[0x05, 0x00, 0x00, 0x01]);
        assert_eq!(&rep[4..8], &[127, 0, 0, 1]);
        let relay_udp_port = u16::from_be_bytes([rep[8], rep[9]]);
        assert_ne!(relay_udp_port, 0);

        let client_udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let pkt = build_socks5_udp_packet(0x00, 0x01, &[93, 184, 216, 34], 443, b"QUIC_INITIAL");
        client_udp
            .send_to(&pkt, ("127.0.0.1", relay_udp_port))
            .await
            .unwrap();

        let mut recv_buf = [0u8; 256];
        let (n, _) =
            tokio::time::timeout(Duration::from_secs(2), client_udp.recv_from(&mut recv_buf))
                .await
                .expect("UDP echo timed out")
                .unwrap();
        assert_eq!(&recv_buf[..n], pkt.as_slice());

        // Fragmented, stranger, and SSRF UDP datagrams must all be dropped.
        let frag_pkt = build_socks5_udp_packet(0x01, 0x01, &[93, 184, 216, 34], 443, b"FRAG");
        client_udp
            .send_to(&frag_pkt, ("127.0.0.1", relay_udp_port))
            .await
            .unwrap();
        let ssrf_pkt = build_socks5_udp_packet(0x00, 0x01, &[169, 254, 169, 254], 80, b"META");
        client_udp
            .send_to(&ssrf_pkt, ("127.0.0.1", relay_udp_port))
            .await
            .unwrap();
        let cgnat_pkt = build_socks5_udp_packet(0x00, 0x01, &[100, 64, 0, 1], 80, b"CGNAT");
        client_udp
            .send_to(&cgnat_pkt, ("127.0.0.1", relay_udp_port))
            .await
            .unwrap();
        let stranger = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        stranger
            .send_to(&pkt, ("127.0.0.1", relay_udp_port))
            .await
            .unwrap();

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            up.udp_received_count
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        // Dropping TCP control closes upstream UDP session cleanly
        drop(ctrl);
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while up
            .active_udp_sessions
            .load(std::sync::atomic::Ordering::SeqCst)
            > 0
            && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            up.active_udp_sessions
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        relay.close();

        // Fail-closed REP=0x07 when upstream rejects or drops UDP ASSOCIATE
        for mode in [MockUdpMode::RejectUnsupported, MockUdpMode::CloseImmediately] {
            let up = spawn_mock_socks5_upstream("", "", mode).await;
            let rl = ProxyRelayHandle::start(local_spec(ProxyScheme::Socks5, up.port, "", ""), 0)
                .await
                .unwrap();
            let mut c = TcpStream::connect(("127.0.0.1", rl.port())).await.unwrap();
            socks5_client_handshake(&mut c).await;
            c.write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            let mut rep = [0u8; 10];
            c.read_exact(&mut rep).await.unwrap();
            assert_eq!(rep[1], 0x07);
            rl.close();
        }
    }
}
