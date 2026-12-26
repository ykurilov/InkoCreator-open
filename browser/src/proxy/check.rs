//! Multi-attempt proxy health checker without direct-IP egress correlation,
//! IP rotation tracking, relay failure telemetry attribution, SOCKS5 UDP probing,
//! proxy-host redaction, and HTTPS GeoIP enrichment.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tokio::net::UdpSocket;

use crate::models::{
    ProxyCheckAttempt, ProxyCheckResult, ProxyFailureReason, ProxyScheme, ProxySpec, ProxyStatus,
};
use crate::proxy::geoip::{geoip_cache_key, lookup_exit_geoip, GeoIpCache, GeoIpEndpoints};
use crate::proxy::ip::{canonical_ip, same_ip};
use crate::proxy::relay::{ProxyRelayHandle, RelayFailureSnapshot};
use crate::proxy::socks5::open_socks5_udp_associate;
use crate::proxy::spec::proxy_identity_key;

/// Parsed egress IP check response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EgressInfo {
    pub ip: String,
    pub country: Option<String>,
    pub region: Option<String>,
    pub city: Option<String>,
    pub org: Option<String>,
}

/// Configuration for `check_proxy` (defaults match production; overridable for local tests).
#[derive(Debug, Clone)]
pub struct ProxyCheckOptions {
    pub attempt_count: usize,
    pub timeout: Duration,
    pub egress_urls: Vec<String>,
    pub geoip_endpoints: GeoIpEndpoints,
    pub skip_geoip: bool,
    /// Optional direct baseline override for tests only (`None` in production — never issues
    /// a simultaneous direct non-proxied request to the egress server).
    pub direct_override: Option<Option<String>>,
    /// Optional UDP probe target for SOCKS5 UDP health checks (defaults to `1.1.1.1:53`).
    pub udp_probe_target: Option<SocketAddr>,
    /// Test-only opt-in allowing loopback egress targets inside integration tests (always `false` in production).
    #[doc(hidden)]
    pub allow_loopback_targets_for_test: bool,
}

impl Default for ProxyCheckOptions {
    fn default() -> Self {
        Self {
            attempt_count: 3,
            timeout: Duration::from_secs(12),
            egress_urls: vec![
                "https://ipinfo.io/json".to_string(),
                "https://api64.ipify.org?format=json".to_string(),
            ],
            geoip_endpoints: GeoIpEndpoints::default(),
            skip_geoip: false,
            direct_override: None,
            udp_probe_target: None,
            allow_loopback_targets_for_test: false,
        }
    }
}

/// Replaces occurrences of `proxy_host` (case-insensitive) in diagnostic strings with `<proxy>`
/// so proxy addresses never leak through DNS/connection error messages.
pub fn redact_proxy_host_in_check(check: &mut ProxyCheckResult, proxy_host: &str) {
    let host = proxy_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']');
    if host.is_empty() {
        return;
    }
    check.diagnostic_message = replace_case_insensitive(&check.diagnostic_message, host, "<proxy>");
    for attempt in &mut check.attempts {
        if let Some(ref detail) = attempt.error_detail {
            attempt.error_detail = Some(replace_case_insensitive(detail, host, "<proxy>"));
        }
    }
}

fn replace_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() || haystack.len() < needle.len() {
        return haystack.to_owned();
    }
    let lower_hay = haystack.to_ascii_lowercase();
    let lower_needle = needle.to_ascii_lowercase();
    if !lower_hay.contains(&lower_needle) {
        return haystack.to_owned();
    }
    let mut out = String::with_capacity(haystack.len());
    let mut start = 0usize;
    while let Some(pos) = lower_hay[start..].find(&lower_needle) {
        let abs = start + pos;
        out.push_str(&haystack[start..abs]);
        out.push_str(replacement);
        start = abs + lower_needle.len();
    }
    out.push_str(&haystack[start..]);
    out
}

/// Parses an egress response body in JSON (`ip`/`query` + optional metadata) or plain-text IP form.
pub fn parse_egress_body(body: &str) -> Option<EgressInfo> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with('{') {
        let val: serde_json::Value = serde_json::from_str(trimmed).ok()?;
        let obj = val.as_object()?;
        let raw_ip = obj
            .get("ip")
            .or_else(|| obj.get("query"))
            .and_then(|v| v.as_str())?;
        let ip = canonical_ip(raw_ip)?;

        let pick = |keys: &[&str]| -> Option<String> {
            for k in keys {
                if let Some(s) = obj.get(*k).and_then(|v| v.as_str()) {
                    let t = s.trim();
                    if !t.is_empty() {
                        return Some(t.to_string());
                    }
                }
            }
            None
        };

        return Some(EgressInfo {
            ip,
            country: pick(&["country", "countryCode", "country_code"]),
            region: pick(&["region", "regionName"]),
            city: pick(&["city"]),
            org: pick(&["org", "isp"]),
        });
    }

    let first_line = trimmed.lines().find(|l| !l.trim().is_empty())?;
    let ip = canonical_ip(first_line)?;
    Some(EgressInfo {
        ip,
        country: None,
        region: None,
        city: None,
        org: None,
    })
}

/// Runs an honest multi-attempt health check through our own loopback relay.
///
/// Always tears down the temporary relay handle before returning and redacts `proxy.host`
/// from diagnostic messages.
pub async fn check_proxy(
    proxy: &ProxySpec,
    options: &ProxyCheckOptions,
    geo_cache: Option<&GeoIpCache>,
) -> ProxyCheckResult {
    let relay = match ProxyRelayHandle::start_with_timeout_and_loopback_opt(
        proxy.clone(),
        0,
        options.timeout,
        options.allow_loopback_targets_for_test,
    )
    .await
    {
        Ok(handle) => handle,
        Err(err) => {
            let reason = ProxyFailureReason::ConnectionFailed;
            let mut res = ProxyCheckResult {
                status: ProxyStatus::Failed,
                failure_reason: Some(reason),
                diagnostic_message: format!("{}: {err}", reason.user_message_ru()),
                exit_ip: None,
                direct_ip: None,
                rotating: false,
                latency_ms: None,
                geo: None,
                attempts: Vec::new(),
                checked_at: Utc::now().timestamp_millis(),
                udp_supported: None,
            };
            redact_proxy_host_in_check(&mut res, &proxy.host);
            return res;
        }
    };

    let mut result = run_check_with_relay(proxy, &relay, options, geo_cache).await;
    relay.close();
    redact_proxy_host_in_check(&mut result, &proxy.host);
    result
}

/// Validates that `buf` is a SOCKS5 UDP reply (`RSV == 0`, `FRAG == 0`) containing a DNS response
/// matching transaction ID `0x1234` with the `QR` response bit set (`(flags & 0x80) != 0`),
/// preventing raw echo servers from falsely passing the UDP probe.
fn is_valid_socks5_dns_reply(buf: &[u8]) -> bool {
    if buf.len() < 4 || buf[0] != 0 || buf[1] != 0 || buf[2] != 0 {
        return false;
    }
    let header_len = match buf[3] {
        0x01 => 4 + 4 + 2,
        0x04 => 4 + 16 + 2,
        0x03 => {
            if buf.len() < 5 {
                return false;
            }
            4 + 1 + buf[4] as usize + 2
        }
        _ => return false,
    };
    if buf.len() < header_len + 12 {
        return false;
    }
    let dns = &buf[header_len..];
    dns[0] == 0x12 && dns[1] == 0x34 && (dns[2] & 0x80) != 0
}

/// Probes real SOCKS5 UDP forwarding by sending a minimal DNS A query for `one.one.one.one`
/// over the negotiated UDP ASSOCIATE channel (up to 2 attempts) and verifying a valid DNS response
/// (`RSV == 0`, `FRAG == 0`, txid `0x1234`, `QR == 1`) arrives.
pub async fn probe_socks5_udp(proxy: &ProxySpec, target: SocketAddr, timeout: Duration) -> bool {
    let Ok((_ctrl_tcp, upstream_udp_addr)) = open_socks5_udp_associate(proxy, timeout).await else {
        return false;
    };
    let bind_addr = if upstream_udp_addr.is_ipv6() {
        SocketAddr::from((Ipv6Addr::UNSPECIFIED, 0))
    } else {
        SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))
    };
    let Ok(sock) = UdpSocket::bind(bind_addr).await else {
        return false;
    };
    if sock.connect(upstream_udp_addr).await.is_err() {
        return false;
    }

    // Minimal DNS standard query: A record for one.one.one.one (txid 0x1234)
    const DNS_QUERY_ONE: &[u8] = &[
        0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x03, b'o', b'n', b'e', 0x03, b'o', b'n', b'e', 0x03, b'o', b'n', b'e', 0x03, b'o', b'n',
        b'e', 0x00, 0x00, 0x01, 0x00, 0x01,
    ];

    let mut packet = Vec::with_capacity(22 + DNS_QUERY_ONE.len());
    packet.extend_from_slice(&[0x00, 0x00, 0x00]); // RSV(2) + FRAG(1)
    match target.ip() {
        IpAddr::V4(v4) => {
            packet.push(0x01);
            packet.extend_from_slice(&v4.octets());
        }
        IpAddr::V6(v6) => {
            packet.push(0x04);
            packet.extend_from_slice(&v6.octets());
        }
    }
    packet.extend_from_slice(&target.port().to_be_bytes());
    packet.extend_from_slice(DNS_QUERY_ONE);

    let per_attempt = (timeout / 2).max(Duration::from_millis(150));
    let mut recv_buf = [0u8; 2048];
    for _attempt in 0..2 {
        if tokio::time::timeout(per_attempt, sock.send(&packet))
            .await
            .is_err()
        {
            continue;
        }
        if let Ok(Ok(n)) = tokio::time::timeout(per_attempt, sock.recv(&mut recv_buf)).await {
            if is_valid_socks5_dns_reply(&recv_buf[..n]) {
                return true;
            }
        }
    }
    false
}

async fn run_check_with_relay(
    proxy: &ProxySpec,
    relay: &ProxyRelayHandle,
    options: &ProxyCheckOptions,
    geo_cache: Option<&GeoIpCache>,
) -> ProxyCheckResult {
    let attempt_count = options.attempt_count.max(1);

    let proxied_client = match reqwest::Client::builder()
        .proxy(
            reqwest::Proxy::all(relay.local_proxy_url())
                .expect("loopback relay URL must be valid"),
        )
        .pool_max_idle_per_host(0)
        .timeout(options.timeout)
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            let reason = ProxyFailureReason::ConnectionFailed;
            return ProxyCheckResult {
                status: ProxyStatus::Failed,
                failure_reason: Some(reason),
                diagnostic_message: format!("{}: {err}", reason.user_message_ru()),
                exit_ip: None,
                direct_ip: None,
                rotating: false,
                latency_ms: None,
                geo: None,
                attempts: Vec::new(),
                checked_at: Utc::now().timestamp_millis(),
                udp_supported: None,
            };
        }
    };

    // Never issue a simultaneous direct (non-proxied) request from the host IP to the same
    // egress check server: correlating server IP and proxy IP defeats proxy privacy.
    let direct_ip = options
        .direct_override
        .as_ref()
        .and_then(|ov| ov.as_deref())
        .and_then(canonical_ip);

    let mut attempts = Vec::with_capacity(attempt_count);
    for _ in 0..attempt_count {
        let attempt =
            run_proxied_attempt(&proxied_client, relay, &options.egress_urls, options.timeout)
                .await;
        attempts.push(attempt);
    }

    let mut result = classify_attempts(direct_ip, attempts);

    if matches!(result.status, ProxyStatus::Working | ProxyStatus::Unstable) {
        if !options.skip_geoip {
            let base_key = proxy_identity_key(proxy);
            let cache_key = geoip_cache_key(&base_key, result.exit_ip.as_deref());
            result.geo = lookup_exit_geoip(
                Some(&relay.local_proxy_url()),
                Some(&cache_key),
                geo_cache,
                &options.geoip_endpoints,
            )
            .await;
        }
        if proxy.scheme == ProxyScheme::Socks5 {
            let udp_timeout = options.timeout.min(Duration::from_secs(2));
            let probe_target = options
                .udp_probe_target
                .unwrap_or_else(|| SocketAddr::from(([1, 1, 1, 1], 53)));
            result.udp_supported = Some(probe_socks5_udp(proxy, probe_target, udp_timeout).await);
        }
    }

    result
}

async fn run_proxied_attempt(
    client: &reqwest::Client,
    relay: &ProxyRelayHandle,
    egress_urls: &[String],
    timeout: Duration,
) -> ProxyCheckAttempt {
    if egress_urls.is_empty() {
        return ProxyCheckAttempt {
            ok: false,
            exit_ip: None,
            latency_ms: None,
            failure_reason: Some(ProxyFailureReason::CheckUnavailable),
            http_status: None,
            error_detail: Some("no egress URLs configured".to_string()),
        };
    }

    let mut last_failure = ProxyCheckAttempt {
        ok: false,
        exit_ip: None,
        latency_ms: None,
        failure_reason: Some(ProxyFailureReason::CheckUnavailable),
        http_status: None,
        error_detail: Some("egress check failed".to_string()),
    };

    for url in egress_urls {
        let _ = relay.take_last_failure();
        let started = Instant::now();

        let send_res = tokio::time::timeout(
            timeout,
            client.get(url).header("Connection", "close").send(),
        )
        .await;

        let latency = started.elapsed().as_millis() as u64;

        match send_res {
            Ok(Ok(resp)) => {
                let status = resp.status().as_u16();
                let relay_snap = relay.take_last_failure();

                if resp.status().is_success() {
                    let body_res = tokio::time::timeout(timeout, resp.text()).await;
                    match body_res {
                        Ok(Ok(body)) => {
                            if let Some(info) = parse_egress_body(&body) {
                                return ProxyCheckAttempt {
                                    ok: true,
                                    exit_ip: Some(info.ip),
                                    latency_ms: Some(latency),
                                    failure_reason: None,
                                    http_status: Some(status),
                                    error_detail: None,
                                };
                            }
                            last_failure = ProxyCheckAttempt {
                                ok: false,
                                exit_ip: None,
                                latency_ms: Some(latency),
                                failure_reason: Some(ProxyFailureReason::CheckUnavailable),
                                http_status: Some(status),
                                error_detail: Some(
                                    "egress endpoint returned unparseable body".to_string(),
                                ),
                            };
                            continue;
                        }
                        Ok(Err(err)) => {
                            let (reason, http_status, detail) = attribute_transport_error(
                                &err,
                                relay.take_last_failure().or(relay_snap),
                            );
                            last_failure = ProxyCheckAttempt {
                                ok: false,
                                exit_ip: None,
                                latency_ms: Some(latency),
                                failure_reason: Some(reason),
                                http_status,
                                error_detail: Some(detail),
                            };
                            if is_definitive_proxy_error(reason) {
                                return last_failure;
                            }
                            continue;
                        }
                        Err(_) => {
                            last_failure = ProxyCheckAttempt {
                                ok: false,
                                exit_ip: None,
                                latency_ms: Some(latency),
                                failure_reason: Some(ProxyFailureReason::Timeout),
                                http_status: Some(status),
                                error_detail: Some(
                                    "timed out reading egress response body".to_string(),
                                ),
                            };
                            continue;
                        }
                    }
                }

                if let Some(snap) = relay_snap {
                    let attempt = ProxyCheckAttempt {
                        ok: false,
                        exit_ip: None,
                        latency_ms: Some(latency),
                        failure_reason: Some(snap.reason),
                        http_status: snap.http_status.or(Some(status)),
                        error_detail: Some(snap.detail),
                    };
                    if is_definitive_proxy_error(snap.reason) {
                        return attempt;
                    }
                    last_failure = attempt;
                    continue;
                }

                let reason = match status {
                    407 => ProxyFailureReason::AuthenticationFailed,
                    402 => ProxyFailureReason::PaymentRequired,
                    403 => ProxyFailureReason::ForbiddenByProxy,
                    504 => ProxyFailureReason::Timeout,
                    _ => ProxyFailureReason::CheckUnavailable,
                };
                last_failure = ProxyCheckAttempt {
                    ok: false,
                    exit_ip: None,
                    latency_ms: Some(latency),
                    failure_reason: Some(reason),
                    http_status: Some(status),
                    error_detail: Some(format!("HTTP {status} from {url}")),
                };
                if is_definitive_proxy_error(reason) {
                    return last_failure;
                }
            }
            Ok(Err(err)) => {
                let snap = relay.take_last_failure();
                let (reason, http_status, detail) = attribute_transport_error(&err, snap);
                last_failure = ProxyCheckAttempt {
                    ok: false,
                    exit_ip: None,
                    latency_ms: Some(latency),
                    failure_reason: Some(reason),
                    http_status,
                    error_detail: Some(detail),
                };
                if is_definitive_proxy_error(reason) {
                    return last_failure;
                }
            }
            Err(_) => {
                let snap = relay.take_last_failure();
                let (reason, http_status, detail) = match snap {
                    Some(s) => (s.reason, s.http_status, s.detail),
                    None => (
                        ProxyFailureReason::Timeout,
                        None,
                        format!("request timed out after {}ms", timeout.as_millis()),
                    ),
                };
                last_failure = ProxyCheckAttempt {
                    ok: false,
                    exit_ip: None,
                    latency_ms: Some(latency),
                    failure_reason: Some(reason),
                    http_status,
                    error_detail: Some(detail),
                };
                if is_definitive_proxy_error(reason) {
                    return last_failure;
                }
            }
        }
    }

    last_failure
}

fn attribute_transport_error(
    err: &reqwest::Error,
    relay_snap: Option<RelayFailureSnapshot>,
) -> (ProxyFailureReason, Option<u16>, String) {
    if let Some(snap) = relay_snap {
        return (snap.reason, snap.http_status, snap.detail);
    }

    if err.is_timeout() {
        return (ProxyFailureReason::Timeout, None, err.to_string());
    }

    let msg = err.to_string().to_ascii_lowercase();
    if msg.contains("407") || msg.contains("proxy authentication") {
        return (
            ProxyFailureReason::AuthenticationFailed,
            Some(407),
            err.to_string(),
        );
    }
    if msg.contains("402") || msg.contains("payment required") {
        return (
            ProxyFailureReason::PaymentRequired,
            Some(402),
            err.to_string(),
        );
    }
    if msg.contains("403") {
        return (
            ProxyFailureReason::ForbiddenByProxy,
            Some(403),
            err.to_string(),
        );
    }
    if msg.contains("tls") || msg.contains("certificate") || msg.contains("handshake") {
        return (ProxyFailureReason::TlsError, None, err.to_string());
    }
    if msg.contains("dns") || msg.contains("resolve") {
        return (ProxyFailureReason::DnsFailed, None, err.to_string());
    }
    if msg.contains("connection refused") {
        return (ProxyFailureReason::ConnectionRefused, None, err.to_string());
    }

    (ProxyFailureReason::ConnectionFailed, None, err.to_string())
}

fn is_definitive_proxy_error(reason: ProxyFailureReason) -> bool {
    matches!(
        reason,
        ProxyFailureReason::PaymentRequired
            | ProxyFailureReason::AuthenticationFailed
            | ProxyFailureReason::ForbiddenByProxy
            | ProxyFailureReason::TlsError
            | ProxyFailureReason::DnsFailed
            | ProxyFailureReason::ConnectionRefused
            | ProxyFailureReason::NetworkUnreachable
    )
}

fn classify_attempts(
    direct_ip: Option<String>,
    attempts: Vec<ProxyCheckAttempt>,
) -> ProxyCheckResult {
    let checked_at = Utc::now().timestamp_millis();

    let mut unique_ips: Vec<String> = Vec::new();
    let mut ok_latencies: Vec<u64> = Vec::new();
    let mut failed_reasons: Vec<ProxyFailureReason> = Vec::new();

    for attempt in &attempts {
        if attempt.ok {
            if let Some(ip) = &attempt.exit_ip {
                if !unique_ips.iter().any(|existing| same_ip(existing, ip)) {
                    unique_ips.push(ip.clone());
                }
            }
            if let Some(ms) = attempt.latency_ms {
                ok_latencies.push(ms);
            }
        } else if let Some(reason) = attempt.failure_reason {
            failed_reasons.push(reason);
        }
    }

    let ok_count = attempts.iter().filter(|a| a.ok).count();
    let avg_latency = if ok_latencies.is_empty() {
        None
    } else {
        Some(ok_latencies.iter().sum::<u64>() / ok_latencies.len() as u64)
    };
    let rotating = unique_ips.len() > 1;
    let first_exit_ip = unique_ips.first().cloned();

    // Priority 1: Bypass / real IP leak check (when direct_ip override is provided).
    if let Some(ref d_ip) = direct_ip {
        if let Some(leaked) = unique_ips.iter().find(|e_ip| same_ip(e_ip, d_ip)) {
            let reason = ProxyFailureReason::ProxyBypassed;
            return ProxyCheckResult {
                status: ProxyStatus::Failed,
                failure_reason: Some(reason),
                diagnostic_message: reason.user_message_ru().to_string(),
                exit_ip: Some(leaked.clone()),
                direct_ip,
                rotating,
                latency_ms: avg_latency,
                geo: None,
                attempts,
                checked_at,
                udp_supported: None,
            };
        }
    }

    // Priority 2: At least one successful attempt.
    if ok_count > 0 {
        let has_real_failure = failed_reasons
            .iter()
            .any(|r| *r != ProxyFailureReason::CheckUnavailable);

        if has_real_failure {
            let reason = ProxyFailureReason::Intermittent;
            let total = attempts.len();
            return ProxyCheckResult {
                status: ProxyStatus::Unstable,
                failure_reason: Some(reason),
                diagnostic_message: format!(
                    "{} ({ok_count} из {total} успешны)",
                    reason.user_message_ru()
                ),
                exit_ip: first_exit_ip,
                direct_ip,
                rotating,
                latency_ms: avg_latency,
                geo: None,
                attempts,
                checked_at,
                udp_supported: None,
            };
        }

        let diagnostic_message = if rotating {
            format!(
                "Прокси работает (ротация IP: {} уникальных адресов)",
                unique_ips.len()
            )
        } else {
            "Прокси работает исправно".to_string()
        };

        return ProxyCheckResult {
            status: ProxyStatus::Working,
            failure_reason: None,
            diagnostic_message,
            exit_ip: first_exit_ip,
            direct_ip,
            rotating,
            latency_ms: avg_latency,
            geo: None,
            attempts,
            checked_at,
            udp_supported: None,
        };
    }

    // Priority 3: All attempts failed — pick highest-priority objective proxy error first.
    let objective_priority = [
        ProxyFailureReason::PaymentRequired,
        ProxyFailureReason::AuthenticationFailed,
        ProxyFailureReason::ForbiddenByProxy,
        ProxyFailureReason::TlsError,
        ProxyFailureReason::DnsFailed,
        ProxyFailureReason::ConnectionRefused,
        ProxyFailureReason::NetworkUnreachable,
    ];

    for candidate in objective_priority {
        if failed_reasons.contains(&candidate) {
            return ProxyCheckResult {
                status: ProxyStatus::Failed,
                failure_reason: Some(candidate),
                diagnostic_message: candidate.user_message_ru().to_string(),
                exit_ip: None,
                direct_ip,
                rotating: false,
                latency_ms: None,
                geo: None,
                attempts,
                checked_at,
                udp_supported: None,
            };
        }
    }

    if !failed_reasons.is_empty()
        && failed_reasons
            .iter()
            .all(|r| *r == ProxyFailureReason::CheckUnavailable)
    {
        let reason = ProxyFailureReason::CheckUnavailable;
        return ProxyCheckResult {
            status: ProxyStatus::Unavailable,
            failure_reason: Some(reason),
            diagnostic_message: reason.user_message_ru().to_string(),
            exit_ip: None,
            direct_ip,
            rotating: false,
            latency_ms: None,
            geo: None,
            attempts,
            checked_at,
            udp_supported: None,
        };
    }

    if failed_reasons.contains(&ProxyFailureReason::Timeout) {
        let reason = ProxyFailureReason::Timeout;
        ProxyCheckResult {
            status: ProxyStatus::Failed,
            failure_reason: Some(reason),
            diagnostic_message: reason.user_message_ru().to_string(),
            exit_ip: None,
            direct_ip,
            rotating: false,
            latency_ms: None,
            geo: None,
            attempts,
            checked_at,
            udp_supported: None,
        }
    } else if !failed_reasons.is_empty() {
        let reason = ProxyFailureReason::ConnectionFailed;
        ProxyCheckResult {
            status: ProxyStatus::Failed,
            failure_reason: Some(reason),
            diagnostic_message: reason.user_message_ru().to_string(),
            exit_ip: None,
            direct_ip,
            rotating: false,
            latency_ms: None,
            geo: None,
            attempts,
            checked_at,
            udp_supported: None,
        }
    } else {
        let reason = ProxyFailureReason::CheckUnavailable;
        ProxyCheckResult {
            status: ProxyStatus::Unavailable,
            failure_reason: Some(reason),
            diagnostic_message: reason.user_message_ru().to_string(),
            exit_ip: None,
            direct_ip,
            rotating: false,
            latency_ms: None,
            geo: None,
            attempts,
            checked_at,
            udp_supported: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProxyScheme, RedactedString};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_http_proxy<F>(handler: F) -> u16
    where
        F: Fn(usize, String) -> (String, Duration) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let counter = Arc::new(AtomicUsize::new(0));
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let idx = counter.fetch_add(1, Ordering::SeqCst);
                let h = handler.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let (resp, delay) = h(idx, req);
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        port
    }

    fn http_json_response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn test_http_proxy(port: u16) -> ProxySpec {
        ProxySpec {
            scheme: ProxyScheme::Http,
            host: "127.0.0.1".to_string(),
            port,
            username: "user1".to_string(),
            password: RedactedString::new("pass1"),
        }
    }

    fn base_options(direct: Option<String>) -> ProxyCheckOptions {
        ProxyCheckOptions {
            attempt_count: 3,
            timeout: Duration::from_millis(500),
            egress_urls: vec!["http://egress.test.invalid/json".to_string()],
            geoip_endpoints: GeoIpEndpoints::default(),
            skip_geoip: true,
            direct_override: Some(direct),
            udp_probe_target: None,
            allow_loopback_targets_for_test: false,
        }
    }

    #[test]
    fn parse_egress_body_and_redact_proxy_host() {
        let j1 = parse_egress_body(
            r#"{"ip":"010.0.0.5","country":"DE","region":"Hesse","city":"Frankfurt","org":"AS123"}"#,
        )
        .unwrap();
        assert_eq!(j1.ip, "10.0.0.5");
        assert_eq!(j1.country.as_deref(), Some("DE"));
        assert_eq!(j1.city.as_deref(), Some("Frankfurt"));

        let j2 = parse_egress_body(r#"{"query":"::ffff:192.0.2.9"}"#).unwrap();
        assert_eq!(j2.ip, "192.0.2.9");

        let plain = parse_egress_body("  2001:0DB8::1 \n").unwrap();
        assert_eq!(plain.ip, "2001:db8::1");

        assert!(parse_egress_body("<html>error</html>").is_none());
        assert!(parse_egress_body("").is_none());

        let mut res = ProxyCheckResult {
            status: ProxyStatus::Failed,
            failure_reason: Some(ProxyFailureReason::DnsFailed),
            diagnostic_message: "DNS failed for SECRET-PROXY.example.net:1080".into(),
            exit_ip: None,
            direct_ip: None,
            rotating: false,
            latency_ms: None,
            geo: None,
            attempts: vec![ProxyCheckAttempt {
                ok: false,
                exit_ip: None,
                latency_ms: Some(10),
                failure_reason: Some(ProxyFailureReason::DnsFailed),
                http_status: None,
                error_detail: Some("lookup failed: secret-proxy.example.net".into()),
            }],
            checked_at: 0,
            udp_supported: None,
        };
        redact_proxy_host_in_check(&mut res, "secret-proxy.example.net");
        assert!(!res.diagnostic_message.to_ascii_lowercase().contains("secret-proxy"));
        assert!(res.diagnostic_message.contains("<proxy>"));
        assert_eq!(
            res.attempts[0].error_detail.as_deref(),
            Some("lookup failed: <proxy>")
        );
    }

    #[tokio::test]
    async fn check_proxy_working_geoip_rotation_bypass_and_no_direct_fetch() {
        let port = spawn_mock_http_proxy(|_, req| {
            if req.contains("/geo") {
                (
                    http_json_response(
                        "200 OK",
                        r#"{"ip":"198.51.100.7","country_code":"DE","country":"Germany","city":"Berlin","timezone":"Europe/Berlin"}"#,
                    ),
                    Duration::ZERO,
                )
            } else {
                (
                    http_json_response("200 OK", r#"{"ip":"198.51.100.7"}"#),
                    Duration::ZERO,
                )
            }
        })
        .await;

        let mut opts = base_options(Some("203.0.113.5".to_string()));
        opts.skip_geoip = false;
        opts.geoip_endpoints = GeoIpEndpoints {
            primary_url: "http://geo.test.invalid/geo".to_string(),
            primary_timeout: Duration::from_millis(400),
            secondary_url: String::new(),
            secondary_timeout: Duration::from_millis(400),
            ipv6_fallback_url: String::new(),
            ipv6_fallback_timeout: Duration::from_millis(400),
        };

        let cache = GeoIpCache::new();
        let res = check_proxy(&test_http_proxy(port), &opts, Some(&cache)).await;
        assert_eq!(res.status, ProxyStatus::Working);
        assert_eq!(res.failure_reason, None);
        assert_eq!(res.exit_ip.as_deref(), Some("198.51.100.7"));
        assert_eq!(res.direct_ip.as_deref(), Some("203.0.113.5"));
        assert!(!res.rotating);
        assert_eq!(res.udp_supported, None);
        assert_eq!(res.attempts.len(), 3);
        let geo = res.geo.expect("geoip populated via relay");
        assert_eq!(geo.country_code.as_deref(), Some("DE"));

        // Direct egress probe MUST NOT run when direct_override is None!
        let direct_hits = Arc::new(AtomicUsize::new(0));
        let dh = direct_hits.clone();
        let dp = spawn_mock_http_proxy(move |_, _| {
            dh.fetch_add(1, Ordering::SeqCst);
            (http_json_response("200 OK", r#"{"ip":"203.0.113.99"}"#), Duration::ZERO)
        })
        .await;
        let pp = spawn_mock_http_proxy(|_, _| {
            (http_json_response("200 OK", r#"{"ip":"198.51.100.77"}"#), Duration::ZERO)
        })
        .await;
        let no_direct_opts = ProxyCheckOptions {
            attempt_count: 2,
            timeout: Duration::from_secs(2),
            egress_urls: vec![format!("http://127.0.0.1:{dp}/ip")],
            geoip_endpoints: GeoIpEndpoints::default(),
            skip_geoip: true,
            direct_override: None,
            udp_probe_target: None,
            allow_loopback_targets_for_test: true,
        };
        let real = check_proxy(&test_http_proxy(pp), &no_direct_opts, None).await;
        assert_eq!(real.status, ProxyStatus::Working);
        assert_eq!(real.direct_ip, None);
        assert_eq!(real.exit_ip.as_deref(), Some("198.51.100.77"));
        assert_eq!(
            direct_hits.load(Ordering::SeqCst),
            0,
            "check_proxy must never send a direct non-proxied request"
        );
    }

    async fn spawn_mock_socks5_with_udp(udp_associate_ok: bool, udp_reply_mode: u8) -> u16 {
        // udp_reply_mode: 0 = blackhole, 1 = valid DNS response (QR=1), 2 = raw echo (QR=0)
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut greeting = [0u8; 3];
                    if s.read_exact(&mut greeting).await.is_err() {
                        return;
                    }
                    if s.write_all(&[0x05, 0x00]).await.is_err() {
                        return;
                    }
                    let mut req_head = [0u8; 4];
                    if s.read_exact(&mut req_head).await.is_err() {
                        return;
                    }
                    let skip = match req_head[3] {
                        0x01 => 6usize,
                        0x04 => 18,
                        0x03 => {
                            let mut l = [0u8; 1];
                            if s.read_exact(&mut l).await.is_err() {
                                return;
                            }
                            l[0] as usize + 2
                        }
                        _ => return,
                    };
                    if s.read_exact(&mut vec![0u8; skip]).await.is_err() {
                        return;
                    }
                    match req_head[1] {
                        0x01 => {
                            let _ = s
                                .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
                                .await;
                            let mut buf = [0u8; 1024];
                            let _ = s.read(&mut buf).await;
                            let resp =
                                http_json_response("200 OK", r#"{"ip":"198.51.100.88"}"#);
                            let _ = s.write_all(resp.as_bytes()).await;
                        }
                        0x03 => {
                            if udp_associate_ok {
                                let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
                                let udp_port = udp.local_addr().unwrap().port();
                                let p_bytes = udp_port.to_be_bytes();
                                let _ = s
                                    .write_all(&[
                                        0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, p_bytes[0],
                                        p_bytes[1],
                                    ])
                                    .await;
                                if udp_reply_mode > 0 {
                                    let mut buf = [0u8; 2048];
                                    for _ in 0..2 {
                                        if let Ok(Ok((n, src))) = tokio::time::timeout(
                                            Duration::from_secs(2),
                                            udp.recv_from(&mut buf),
                                        )
                                        .await
                                        {
                                            if udp_reply_mode == 1 && n >= 13 {
                                                buf[12] |= 0x80; // Set DNS QR=1 response bit
                                            }
                                            let _ = udp.send_to(&buf[..n], src).await;
                                        }
                                    }
                                } else {
                                    tokio::time::sleep(Duration::from_millis(600)).await;
                                }
                            } else {
                                let _ = s
                                    .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                                    .await;
                            }
                        }
                        _ => {
                            let _ = s
                                .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                                .await;
                        }
                    }
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn check_proxy_probes_socks5_udp_support_and_validates_dns_qr_bit() {
        let udp_ok_port = spawn_mock_socks5_with_udp(true, 1).await;
        let ok_spec = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "127.0.0.1".into(),
            port: udp_ok_port,
            username: String::new(),
            password: RedactedString::default(),
        };
        let res_ok = check_proxy(&ok_spec, &base_options(Some("203.0.113.5".into())), None).await;
        assert_eq!((res_ok.status, res_ok.udp_supported), (ProxyStatus::Working, Some(true)));

        // Raw echo (QR == 0) must NOT pass as valid DNS response
        let echo_port = spawn_mock_socks5_with_udp(true, 2).await;
        let echo_spec = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "127.0.0.1".into(),
            port: echo_port,
            username: String::new(),
            password: RedactedString::default(),
        };
        let res_echo = check_proxy(&echo_spec, &base_options(Some("203.0.113.5".into())), None).await;
        assert_eq!((res_echo.status, res_echo.udp_supported), (ProxyStatus::Working, Some(false)));

        // Blackholed UDP datagrams -> Some(false)
        let bh_port = spawn_mock_socks5_with_udp(true, 0).await;
        let bh_spec = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "127.0.0.1".into(),
            port: bh_port,
            username: String::new(),
            password: RedactedString::default(),
        };
        let res_bh = check_proxy(&bh_spec, &base_options(Some("203.0.113.5".into())), None).await;
        assert_eq!((res_bh.status, res_bh.udp_supported), (ProxyStatus::Working, Some(false)));

        // REP=0x07 -> Some(false)
        let tcp_port = spawn_mock_socks5_with_udp(false, 0).await;
        let tcp_spec = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "127.0.0.1".into(),
            port: tcp_port,
            username: String::new(),
            password: RedactedString::default(),
        };
        let res_tcp = check_proxy(&tcp_spec, &base_options(Some("203.0.113.5".into())), None).await;
        assert_eq!((res_tcp.status, res_tcp.udp_supported), (ProxyStatus::Working, Some(false)));
    }

    #[tokio::test]
    async fn geoip_cache_key_includes_exit_ip_so_rotation_invalidates_stale_country() {
        let seq = Arc::new(AtomicUsize::new(0));
        let s_bg = seq.clone();
        let port = spawn_mock_http_proxy(move |_, req| {
            let n = s_bg.load(Ordering::SeqCst);
            let b = if req.contains("/geo") {
                if n == 0 {
                    r#"{"ip":"198.51.100.1","country_code":"DE","country":"Germany","timezone":"Europe/Berlin"}"#
                } else {
                    r#"{"ip":"198.51.100.2","country_code":"NL","country":"Netherlands","timezone":"Europe/Amsterdam"}"#
                }
            } else if n == 0 {
                r#"{"ip":"198.51.100.1"}"#
            } else {
                r#"{"ip":"198.51.100.2"}"#
            };
            (http_json_response("200 OK", b), Duration::ZERO)
        })
        .await;
        let cache = GeoIpCache::new();
        let mut opts = base_options(Some("203.0.113.5".into()));
        opts.attempt_count = 1;
        opts.skip_geoip = false;
        opts.geoip_endpoints = GeoIpEndpoints {
            primary_url: "http://geo.test.invalid/geo".into(),
            primary_timeout: Duration::from_millis(400),
            secondary_url: String::new(),
            secondary_timeout: Duration::from_millis(400),
            ipv6_fallback_url: String::new(),
            ipv6_fallback_timeout: Duration::from_millis(400),
        };

        let r1 = check_proxy(&test_http_proxy(port), &opts, Some(&cache)).await;
        assert_eq!(r1.geo.as_ref().and_then(|g| g.country_code.as_deref()), Some("DE"));

        seq.store(1, Ordering::SeqCst);
        let r2 = check_proxy(&test_http_proxy(port), &opts, Some(&cache)).await;
        assert_eq!(r2.exit_ip.as_deref(), Some("198.51.100.2"));
        assert_eq!(r2.geo.as_ref().and_then(|g| g.country_code.as_deref()), Some("NL"));
    }
}
