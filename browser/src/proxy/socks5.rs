//! Strict SOCKS5 client (RFC 1928 + RFC 1929), supporting both TCP `CONNECT`
//! and `UDP ASSOCIATE` with NAT `BND.ADDR` substitution and SSRF protection.
//!
//! Security invariants:
//! - When `proxy.username` is non-empty, ONLY method `0x02` (username/password) is offered —
//!   never `0x00` (NO AUTH), preventing silent auth/geolocation downgrade.
//! - Domain names ALWAYS use `ATYP = 0x03` (DOMAINNAME) so DNS resolves strictly on the proxy.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::models::{ProxyFailureReason, ProxySpec};
use crate::proxy::ip::strip_brackets;
use crate::proxy::relay::{is_forbidden_relay_target, is_loopback_host};

/// Typed errors returned during a SOCKS5 handshake, connect, or UDP associate.
#[derive(Debug, thiserror::Error)]
pub enum Socks5Error {
    #[error("invalid SOCKS5 username length: {0} bytes (must be 1..=255)")]
    InvalidUsernameLength(usize),

    #[error("invalid SOCKS5 password length: {0} bytes (must be 0..=255)")]
    InvalidPasswordLength(usize),

    #[error("invalid SOCKS5 target host length: {0} bytes (must be 1..=255)")]
    InvalidTargetHostLength(usize),

    #[error("SOCKS5 connection or handshake timed out")]
    Timeout,

    #[error("failed to resolve SOCKS5 proxy host: {0}")]
    DnsFailed(String),

    #[error("SOCKS5 proxy refused connection: {0}")]
    ConnectionRefused(String),

    #[error("SOCKS5 proxy network unreachable: {0}")]
    NetworkUnreachable(String),

    #[error("SOCKS5 proxy closed connection unexpectedly during {0}")]
    UnexpectedEof(&'static str),

    #[error("SOCKS5 protocol error: {0}")]
    ProtocolError(String),

    #[error("SOCKS5 proxy rejected authentication method (selected 0x{0:02x})")]
    AuthMethodRejected(u8),

    #[error("SOCKS5 username/password authentication failed (status 0x{0:02x})")]
    AuthFailed(u8),

    #[error("SOCKS5 CONNECT failed with REP 0x{code:02x} ({message})")]
    ReplyError { code: u8, message: &'static str },

    #[error("SOCKS5 I/O error: {0}")]
    Io(#[from] io::Error),
}

impl Socks5Error {
    /// Maps a SOCKS5 error to a canonical `ProxyFailureReason`.
    pub fn to_failure_reason(&self) -> ProxyFailureReason {
        match self {
            Self::Timeout => ProxyFailureReason::Timeout,
            Self::DnsFailed(_) => ProxyFailureReason::DnsFailed,
            Self::ConnectionRefused(_) => ProxyFailureReason::ConnectionRefused,
            Self::NetworkUnreachable(_) => ProxyFailureReason::NetworkUnreachable,
            Self::AuthMethodRejected(_)
            | Self::AuthFailed(_)
            | Self::InvalidUsernameLength(_)
            | Self::InvalidPasswordLength(_) => ProxyFailureReason::AuthenticationFailed,
            Self::ReplyError { code, .. } => match *code {
                0x02 => ProxyFailureReason::ForbiddenByProxy,
                0x03 => ProxyFailureReason::NetworkUnreachable,
                0x04 => ProxyFailureReason::DnsFailed,
                0x05 => ProxyFailureReason::ConnectionRefused,
                0x06 => ProxyFailureReason::Timeout,
                _ => ProxyFailureReason::ConnectionFailed,
            },
            Self::Io(err) => classify_io_error(err),
            Self::UnexpectedEof(_)
            | Self::ProtocolError(_)
            | Self::InvalidTargetHostLength(_) => ProxyFailureReason::ConnectionFailed,
        }
    }
}

/// Classifies a low-level `std::io::Error` into a `ProxyFailureReason`.
pub(crate) fn classify_io_error(err: &io::Error) -> ProxyFailureReason {
    match err.kind() {
        io::ErrorKind::TimedOut => return ProxyFailureReason::Timeout,
        io::ErrorKind::ConnectionRefused => return ProxyFailureReason::ConnectionRefused,
        _ => {}
    }

    if let Some(code) = err.raw_os_error() {
        if code == libc::ECONNREFUSED {
            return ProxyFailureReason::ConnectionRefused;
        }
        if code == libc::EHOSTUNREACH || code == libc::ENETUNREACH {
            return ProxyFailureReason::NetworkUnreachable;
        }
        if code == libc::ETIMEDOUT {
            return ProxyFailureReason::Timeout;
        }
    }

    let msg = err.to_string().to_ascii_lowercase();
    if msg.contains("failed to lookup")
        || msg.contains("nodename nor servname")
        || msg.contains("name or service not known")
        || msg.contains("temporary failure in name resolution")
    {
        return ProxyFailureReason::DnsFailed;
    }

    ProxyFailureReason::ConnectionFailed
}

/// Connects to an upstream TCP host:port with distinct DNS / Refused / Unreachable classification.
pub(crate) async fn connect_tcp_classified(
    host: &str,
    port: u16,
) -> Result<TcpStream, (ProxyFailureReason, String)> {
    let clean_host = strip_brackets(host);

    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        let addr = SocketAddr::new(ip, port);
        let stream = TcpStream::connect(addr)
            .await
            .map_err(|e| (classify_io_error(&e), e.to_string()))?;
        let _ = stream.set_nodelay(true);
        return Ok(stream);
    }

    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((clean_host, port))
        .await
        .map_err(|e| (ProxyFailureReason::DnsFailed, e.to_string()))?
        .collect();

    if addrs.is_empty() {
        return Err((
            ProxyFailureReason::DnsFailed,
            format!("no addresses resolved for {clean_host}"),
        ));
    }

    let mut last_err: Option<io::Error> = None;
    for addr in addrs {
        match TcpStream::connect(addr).await {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                return Ok(stream);
            }
            Err(e) => last_err = Some(e),
        }
    }

    let err = last_err.unwrap_or_else(|| io::Error::other("connection failed"));
    Err((classify_io_error(&err), err.to_string()))
}

async fn connect_and_auth_socks5(proxy: &ProxySpec) -> Result<TcpStream, Socks5Error> {
    let has_user = !proxy.username.is_empty();
    if !has_user && !proxy.password.is_empty() {
        return Err(Socks5Error::InvalidUsernameLength(0));
    }
    if has_user {
        let ulen = proxy.username.len();
        let plen = proxy.password.expose().len();
        if ulen == 0 || ulen > 255 {
            return Err(Socks5Error::InvalidUsernameLength(ulen));
        }
        if plen > 255 {
            return Err(Socks5Error::InvalidPasswordLength(plen));
        }
    }

    let mut stream = connect_tcp_classified(&proxy.host, proxy.port)
        .await
        .map_err(|(reason, detail)| match reason {
            ProxyFailureReason::DnsFailed => Socks5Error::DnsFailed(detail),
            ProxyFailureReason::ConnectionRefused => Socks5Error::ConnectionRefused(detail),
            ProxyFailureReason::NetworkUnreachable => Socks5Error::NetworkUnreachable(detail),
            ProxyFailureReason::Timeout => Socks5Error::Timeout,
            _ => Socks5Error::Io(io::Error::other(detail)),
        })?;

    // Step 1: RFC 1928 Greeting.
    // CRITICAL INVARIANT: Offer ONLY 0x02 when username is present (never downgrade to 0x00).
    let expected_method: u8 = if has_user { 0x02 } else { 0x00 };
    stream.write_all(&[0x05, 0x01, expected_method]).await?;

    let mut method_reply = [0u8; 2];
    read_exact_or_eof(&mut stream, &mut method_reply, "method negotiation").await?;
    if method_reply[0] != 0x05 {
        return Err(Socks5Error::ProtocolError(format!(
            "invalid SOCKS version 0x{:02x}",
            method_reply[0]
        )));
    }
    if method_reply[1] != expected_method {
        return Err(Socks5Error::AuthMethodRejected(method_reply[1]));
    }

    // Step 2: RFC 1929 Username/Password subnegotiation.
    if expected_method == 0x02 {
        let user_bytes = proxy.username.as_bytes();
        let pass_bytes = proxy.password.expose().as_bytes();
        let mut auth_req = Vec::with_capacity(3 + user_bytes.len() + pass_bytes.len());
        auth_req.push(0x01); // subnegotiation version
        auth_req.push(user_bytes.len() as u8);
        auth_req.extend_from_slice(user_bytes);
        auth_req.push(pass_bytes.len() as u8);
        auth_req.extend_from_slice(pass_bytes);
        stream.write_all(&auth_req).await?;

        let mut auth_reply = [0u8; 2];
        read_exact_or_eof(&mut stream, &mut auth_reply, "RFC 1929 authentication").await?;
        if auth_reply[0] != 0x01 {
            return Err(Socks5Error::ProtocolError(format!(
                "invalid RFC 1929 auth version 0x{:02x}",
                auth_reply[0]
            )));
        }
        if auth_reply[1] != 0x00 {
            return Err(Socks5Error::AuthFailed(auth_reply[1]));
        }
    }

    Ok(stream)
}

/// Opens a SOCKS5 TCP tunnel to `(target_host, target_port)` through `proxy`.
pub async fn open_socks5_tunnel(
    proxy: &ProxySpec,
    target_host: &str,
    target_port: u16,
    timeout: Duration,
) -> Result<TcpStream, Socks5Error> {
    let clean_target = strip_brackets(target_host);
    if clean_target.is_empty() {
        return Err(Socks5Error::InvalidTargetHostLength(0));
    }

    // Validate domain length before initiating a network connection.
    let target_ip = clean_target.parse::<IpAddr>().ok();
    if target_ip.is_none() && clean_target.len() > 255 {
        return Err(Socks5Error::InvalidTargetHostLength(clean_target.len()));
    }

    tokio::time::timeout(timeout, async {
        let mut stream = connect_and_auth_socks5(proxy).await?;

        // Step 3: RFC 1928 CONNECT request.
        // CRITICAL INVARIANT: Domain names ALWAYS use ATYP = 0x03 (never resolve DNS locally).
        let mut connect_req = Vec::with_capacity(7 + clean_target.len());
        connect_req.extend_from_slice(&[0x05, 0x01, 0x00]); // VER=5, CMD=CONNECT, RSV=0
        match target_ip {
            Some(IpAddr::V4(v4)) => {
                connect_req.push(0x01);
                connect_req.extend_from_slice(&v4.octets());
            }
            Some(IpAddr::V6(v6)) => {
                connect_req.push(0x04);
                connect_req.extend_from_slice(&v6.octets());
            }
            None => {
                connect_req.push(0x03);
                connect_req.push(clean_target.len() as u8);
                connect_req.extend_from_slice(clean_target.as_bytes());
            }
        }
        connect_req.extend_from_slice(&target_port.to_be_bytes());
        stream.write_all(&connect_req).await?;

        // Step 4: Read CONNECT response `[VER, REP, RSV, ATYP]` + `BND.ADDR` + `BND.PORT`.
        let mut head = [0u8; 4];
        read_exact_or_eof(&mut stream, &mut head, "CONNECT reply header").await?;
        if head[0] != 0x05 {
            return Err(Socks5Error::ProtocolError(format!(
                "invalid SOCKS5 reply version 0x{:02x}",
                head[0]
            )));
        }

        let rep = head[1];
        if rep != 0x00 {
            return Err(Socks5Error::ReplyError {
                code: rep,
                message: socks5_reply_message(rep),
            });
        }

        match head[3] {
            0x01 => {
                let mut rest = [0u8; 6];
                read_exact_or_eof(&mut stream, &mut rest, "CONNECT IPv4 bind address").await?;
            }
            0x04 => {
                let mut rest = [0u8; 18];
                read_exact_or_eof(&mut stream, &mut rest, "CONNECT IPv6 bind address").await?;
            }
            0x03 => {
                let mut len_buf = [0u8; 1];
                read_exact_or_eof(&mut stream, &mut len_buf, "CONNECT domain bind length").await?;
                let mut rest = vec![0u8; len_buf[0] as usize + 2];
                read_exact_or_eof(&mut stream, &mut rest, "CONNECT domain bind address").await?;
            }
            other => {
                return Err(Socks5Error::ProtocolError(format!(
                    "unsupported SOCKS5 reply ATYP 0x{other:02x}"
                )));
            }
        }

        Ok(stream)
    })
    .await
    .map_err(|_| Socks5Error::Timeout)?
}

/// Opens a SOCKS5 `UDP ASSOCIATE` (RFC 1928 CMD = `0x03`) control channel to `proxy`
/// and returns `(control_tcp_stream, resolved_upstream_udp_relay_addr)`.
pub async fn open_socks5_udp_associate(
    proxy: &ProxySpec,
    timeout: Duration,
) -> Result<(TcpStream, SocketAddr), Socks5Error> {
    tokio::time::timeout(timeout, async {
        let mut stream = connect_and_auth_socks5(proxy).await?;

        // RFC 1928 UDP ASSOCIATE for 0.0.0.0:0.
        stream
            .write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await?;

        let mut head = [0u8; 4];
        read_exact_or_eof(&mut stream, &mut head, "UDP ASSOCIATE reply header").await?;
        if head[0] != 0x05 {
            return Err(Socks5Error::ProtocolError(format!(
                "invalid SOCKS5 reply version 0x{:02x}",
                head[0]
            )));
        }
        if head[1] != 0x00 {
            return Err(Socks5Error::ReplyError {
                code: head[1],
                message: socks5_reply_message(head[1]),
            });
        }

        let (bnd_ip, bnd_port) = match head[3] {
            0x01 => {
                let mut raw = [0u8; 6];
                read_exact_or_eof(&mut stream, &mut raw, "UDP ASSOCIATE IPv4 bind address").await?;
                let ip = IpAddr::V4(Ipv4Addr::new(raw[0], raw[1], raw[2], raw[3]));
                let port = u16::from_be_bytes([raw[4], raw[5]]);
                (ip, port)
            }
            0x04 => {
                let mut raw = [0u8; 18];
                read_exact_or_eof(&mut stream, &mut raw, "UDP ASSOCIATE IPv6 bind address").await?;
                let mut octets = [0u8; 16];
                octets.copy_from_slice(&raw[..16]);
                let ip = IpAddr::V6(Ipv6Addr::from(octets));
                let port = u16::from_be_bytes([raw[16], raw[17]]);
                (ip, port)
            }
            0x03 => {
                let mut len = [0u8; 1];
                read_exact_or_eof(&mut stream, &mut len, "UDP ASSOCIATE domain bind length")
                    .await?;
                let mut body = vec![0u8; len[0] as usize + 2];
                read_exact_or_eof(&mut stream, &mut body, "UDP ASSOCIATE domain bind address")
                    .await?;
                let port = u16::from_be_bytes([body[body.len() - 2], body[body.len() - 1]]);
                let domain = std::str::from_utf8(&body[..body.len() - 2]).map_err(|_| {
                    Socks5Error::ProtocolError(
                        "invalid UTF-8 in UDP ASSOCIATE bind domain".to_owned(),
                    )
                })?;
                let ip = if let Ok(parsed) = strip_brackets(domain).parse::<IpAddr>() {
                    parsed
                } else if !is_loopback_host(&proxy.host) {
                    return Err(Socks5Error::ProtocolError(
                        "remote SOCKS5 UDP ASSOCIATE returned domain BND.ADDR (refusing local DNS resolution)"
                            .to_owned(),
                    ));
                } else {
                    tokio::net::lookup_host((domain, port))
                        .await
                        .map_err(|e| Socks5Error::DnsFailed(e.to_string()))?
                        .next()
                        .map(|a| a.ip())
                        .ok_or_else(|| {
                            Socks5Error::DnsFailed(format!("no addresses resolved for {domain}"))
                        })?
                };
                (ip, port)
            }
            other => {
                return Err(Socks5Error::ProtocolError(format!(
                    "unsupported SOCKS5 reply ATYP 0x{other:02x}"
                )));
            }
        };

        if bnd_port == 0 {
            return Err(Socks5Error::ProtocolError(
                "upstream UDP ASSOCIATE returned port 0".to_owned(),
            ));
        }

        // If upstream returned unspecified (0.0.0.0 / ::) OR a remote proxy returned a
        // private/loopback/link-local BND.ADDR (common behind NAT SOCKS5 servers), substitute
        // the established TCP peer IP, while still validating the resulting IP against SSRF.
        let effective_ip =
            resolve_udp_associate_effective_ip(&proxy.host, bnd_ip, stream.peer_addr()?.ip())?;

        Ok((stream, SocketAddr::new(effective_ip, bnd_port)))
    })
    .await
    .map_err(|_| Socks5Error::Timeout)?
}

fn resolve_udp_associate_effective_ip(
    proxy_host: &str,
    bnd_ip: IpAddr,
    peer_ip: IpAddr,
) -> Result<IpAddr, Socks5Error> {
    let remote_proxy = !is_loopback_host(proxy_host);
    let effective_ip = if bnd_ip.is_unspecified()
        || (remote_proxy && is_forbidden_relay_target(&bnd_ip.to_string()))
    {
        peer_ip
    } else {
        bnd_ip
    };

    if remote_proxy && is_forbidden_relay_target(&effective_ip.to_string()) {
        return Err(Socks5Error::ProtocolError(format!(
            "upstream SOCKS5 UDP ASSOCIATE returned forbidden BND.ADDR ({effective_ip})"
        )));
    }

    Ok(effective_ip)
}

async fn read_exact_or_eof(
    stream: &mut TcpStream,
    buf: &mut [u8],
    stage: &'static str,
) -> Result<(), Socks5Error> {
    match stream.read_exact(buf).await {
        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => {
            Err(Socks5Error::UnexpectedEof(stage))
        }
        Err(err) => Err(Socks5Error::Io(err)),
    }
}

fn socks5_reply_message(code: u8) -> &'static str {
    match code {
        0x00 => "succeeded",
        0x01 => "general SOCKS server failure",
        0x02 => "connection not allowed by ruleset",
        0x03 => "network unreachable",
        0x04 => "host unreachable",
        0x05 => "connection refused",
        0x06 => "TTL expired",
        0x07 => "command not supported",
        0x08 => "address type not supported",
        _ => "unassigned SOCKS5 error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProxyScheme, RedactedString};
    use tokio::net::TcpListener;

    fn make_socks5_spec(port: u16, user: &str, pass: &str) -> ProxySpec {
        ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "127.0.0.1".to_string(),
            port,
            username: user.to_string(),
            password: RedactedString::new(pass),
        }
    }

    #[tokio::test]
    async fn socks5_auth_offers_only_method_0x02_and_sends_atyp_0x03_for_domains() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut greeting = [0u8; 3];
            sock.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [0x05, 0x01, 0x02]);
            sock.write_all(&[0x05, 0x02]).await.unwrap();

            let mut auth_head = [0u8; 2];
            sock.read_exact(&mut auth_head).await.unwrap();
            assert_eq!(auth_head[0], 0x01);
            let mut user = vec![0u8; auth_head[1] as usize];
            sock.read_exact(&mut user).await.unwrap();
            assert_eq!(user, b"alice");
            let mut plen = [0u8; 1];
            sock.read_exact(&mut plen).await.unwrap();
            let mut pass = vec![0u8; plen[0] as usize];
            sock.read_exact(&mut pass).await.unwrap();
            assert_eq!(pass, b"sec:ret");
            sock.write_all(&[0x01, 0x00]).await.unwrap();

            let mut req_head = [0u8; 4];
            sock.read_exact(&mut req_head).await.unwrap();
            assert_eq!(req_head, [0x05, 0x01, 0x00, 0x03]);
            let mut dlen = [0u8; 1];
            sock.read_exact(&mut dlen).await.unwrap();
            let mut domain = vec![0u8; dlen[0] as usize];
            sock.read_exact(&mut domain).await.unwrap();
            assert_eq!(domain, b"nonexistent.example.invalid");
            let mut dport = [0u8; 2];
            sock.read_exact(&mut dport).await.unwrap();
            assert_eq!(u16::from_be_bytes(dport), 443);

            sock.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x04, 0x38])
                .await
                .unwrap();

            let mut ping = [0u8; 4];
            sock.read_exact(&mut ping).await.unwrap();
            assert_eq!(&ping, b"PING");
            sock.write_all(b"PONG").await.unwrap();
        });

        let spec = make_socks5_spec(port, "alice", "sec:ret");
        let mut tunnel = open_socks5_tunnel(
            &spec,
            "nonexistent.example.invalid",
            443,
            Duration::from_secs(3),
        )
        .await
        .expect("socks5 tunnel");

        tunnel.write_all(b"PING").await.unwrap();
        let mut pong = [0u8; 4];
        tunnel.read_exact(&mut pong).await.unwrap();
        assert_eq!(&pong, b"PONG");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_maps_auth_failure_and_rep_codes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut g = [0u8; 3];
            sock.read_exact(&mut g).await.unwrap();
            sock.write_all(&[0x05, 0x02]).await.unwrap();
            let mut buf = [0u8; 64];
            let _ = sock.read(&mut buf).await;
            sock.write_all(&[0x01, 0x01]).await.unwrap();
        });
        let err = open_socks5_tunnel(
            &make_socks5_spec(port, "u", "wrong"),
            "example.com",
            443,
            Duration::from_secs(2),
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_failure_reason(), ProxyFailureReason::AuthenticationFailed);

        for (rep, expected) in [
            (0x02u8, ProxyFailureReason::ForbiddenByProxy),
            (0x03, ProxyFailureReason::NetworkUnreachable),
            (0x04, ProxyFailureReason::DnsFailed),
            (0x05, ProxyFailureReason::ConnectionRefused),
            (0x06, ProxyFailureReason::Timeout),
            (0x01, ProxyFailureReason::ConnectionFailed),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut g = [0u8; 3];
                sock.read_exact(&mut g).await.unwrap();
                assert_eq!(g, [0x05, 0x01, 0x00]);
                sock.write_all(&[0x05, 0x00]).await.unwrap();
                let mut buf = [0u8; 128];
                let _ = sock.read(&mut buf).await;
                sock.write_all(&[0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .unwrap();
            });
            let err = open_socks5_tunnel(
                &make_socks5_spec(port, "", ""),
                "example.com",
                443,
                Duration::from_secs(2),
            )
            .await
            .unwrap_err();
            assert_eq!(err.to_failure_reason(), expected, "REP 0x{rep:02x}");
        }
    }

    #[tokio::test]
    async fn socks5_fails_fast_on_eof() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            drop(sock);
        });

        let start = std::time::Instant::now();
        let err = open_socks5_tunnel(
            &make_socks5_spec(port, "", ""),
            "example.com",
            80,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(matches!(err, Socks5Error::UnexpectedEof(_) | Socks5Error::Io(_)));
    }

    #[test]
    fn udp_associate_substitutes_nat_bnd_addr_and_blocks_ssrf() {
        let public_peer: IpAddr = "198.51.100.42".parse().unwrap();
        let lan_bnd: IpAddr = "10.0.0.15".parse().unwrap();
        let loopback_bnd: IpAddr = "127.0.0.1".parse().unwrap();
        let link_local_bnd: IpAddr = "169.254.169.254".parse().unwrap();
        let cgnat_bnd: IpAddr = "100.64.0.5".parse().unwrap();

        // NAT remote SOCKS5 returning private/loopback/link-local/CGNAT BND.ADDR falls back to TCP peer IP
        for bnd in [lan_bnd, loopback_bnd, link_local_bnd, cgnat_bnd] {
            assert_eq!(
                resolve_udp_associate_effective_ip("proxy.example.com", bnd, public_peer).unwrap(),
                public_peer
            );
        }

        // If TCP peer IP itself is forbidden for a remote proxy host -> ProtocolError (SSRF blocked)
        let private_peer: IpAddr = "192.168.1.50".parse().unwrap();
        assert!(matches!(
            resolve_udp_associate_effective_ip("proxy.example.com", lan_bnd, private_peer),
            Err(Socks5Error::ProtocolError(_))
        ));
        assert!(matches!(
            resolve_udp_associate_effective_ip("proxy.example.com", loopback_bnd, loopback_bnd),
            Err(Socks5Error::ProtocolError(_))
        ));

        // Loopback proxy host still permits loopback BND.ADDR for local tests/relays
        assert_eq!(
            resolve_udp_associate_effective_ip("127.0.0.1", loopback_bnd, loopback_bnd).unwrap(),
            loopback_bnd
        );
    }
}
