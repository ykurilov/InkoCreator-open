//! Fail-closed ISP-proxy HTTP transport for the per-profile MCP OAuth gateway.
//!
//! Guarantees:
//! - Every outbound OAuth, DCR, token refresh, MCP Streamable HTTP, and media fetch request
//!   is routed exclusively through the profile's configured proxy (`socks5h://` for SOCKS5 so DNS
//!   resolves remotely on the proxy, never on the host).
//! - Environment/system proxies (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`) are
//!   explicitly disabled before attaching the profile's proxy.
//! - Missing proxy -> `409 Conflict` (`proxy_required`).
//! - Quarantined proxy (`proxy_error` set) -> `409 Conflict` (`proxy_quarantined`).
//! - Unreachable/failed proxy -> `503 Service Unavailable` (`proxy_unavailable`), NEVER falling
//!   back to direct host egress.

use std::time::Duration;

use axum::http::StatusCode;
use thiserror::Error;

use crate::models::{Profile, ProxyScheme, ProxySpec, ProxyStatus};
use crate::proxy::geoip::GeoIpCache;
use crate::proxy::{check_proxy, ProxyCheckOptions};

/// Neutral native MCP client `User-Agent` used for OAuth discovery, DCR, token exchange,
/// token refresh, and Streamable HTTP MCP requests (zero proxy/antidebot/reqwest fingerprint).
pub const MCP_CLIENT_USER_AGENT: &str = "Claude/1.0";

/// Standard Linux Chrome `User-Agent` used for proxied media fetches (`POST /mcp/fetch-media`).
pub const MEDIA_BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

/// Errors produced when validating or using a profile's mandatory proxy transport.
#[derive(Debug, Error)]
pub enum McpProxyError {
    #[error("profile has no proxy configured")]
    ProxyRequired,
    #[error("profile proxy is quarantined: {0}")]
    ProxyQuarantined(String),
    #[error("profile proxy is unavailable: {0}")]
    ProxyUnavailable(String),
}

impl McpProxyError {
    /// Machine-readable error code returned in JSON responses.
    pub fn code(&self) -> &'static str {
        match self {
            Self::ProxyRequired => "proxy_required",
            Self::ProxyQuarantined(_) => "proxy_quarantined",
            Self::ProxyUnavailable(_) => "proxy_unavailable",
        }
    }

    /// HTTP status code matching the fail-closed contract.
    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::ProxyRequired | Self::ProxyQuarantined(_) => StatusCode::CONFLICT,
            Self::ProxyUnavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

/// Validates that a profile has a configured, non-quarantined proxy and returns it.
pub fn require_profile_proxy(profile: &Profile) -> Result<ProxySpec, McpProxyError> {
    let proxy = profile.proxy.clone().ok_or(McpProxyError::ProxyRequired)?;
    if let Some(ref err) = profile.proxy_error {
        let trimmed = err.trim();
        if !trimmed.is_empty() {
            return Err(McpProxyError::ProxyQuarantined(trimmed.to_owned()));
        }
    }
    Ok(proxy)
}

/// Formats the scheme+host+port URL for `reqwest::Proxy::all`, strictly using `socks5h://`
/// for SOCKS5 proxies so DNS queries resolve remotely on the proxy (zero host DNS leak).
///
/// Credentials are NEVER embedded in the returned URL string; they are attached via
/// `reqwest::Proxy::basic_auth`.
pub fn reqwest_proxy_endpoint_url(spec: &ProxySpec) -> String {
    let scheme = match spec.scheme {
        ProxyScheme::Http => "http",
        ProxyScheme::Https => "https",
        ProxyScheme::Socks5 => "socks5h",
    };
    format!("{scheme}://{}", spec.host_port())
}

/// Builds a `reqwest::Proxy` strictly bound to `spec` with credentials attached safely.
fn build_reqwest_proxy(spec: &ProxySpec) -> Result<reqwest::Proxy, McpProxyError> {
    let endpoint = reqwest_proxy_endpoint_url(spec);
    let mut proxy = reqwest::Proxy::all(&endpoint)
        .map_err(|_| McpProxyError::ProxyUnavailable("invalid proxy endpoint configuration".to_owned()))?;
    if spec.has_auth() {
        proxy = proxy.basic_auth(&spec.username, spec.password.expose());
    }
    Ok(proxy)
}

/// Builds a fail-closed `reqwest::Client` strictly routed through `spec` with a total request timeout
/// and explicit neutral `User-Agent`.
///
/// Disables all system/env proxies first (`no_proxy()`), then attaches the explicit profile proxy.
pub fn build_proxied_client(
    spec: &ProxySpec,
    connect_timeout: Duration,
    request_timeout: Duration,
    redirect_policy: reqwest::redirect::Policy,
    user_agent: &str,
) -> Result<reqwest::Client, McpProxyError> {
    let proxy = build_reqwest_proxy(spec)?;
    reqwest::Client::builder()
        .no_proxy()
        .proxy(proxy)
        .user_agent(user_agent)
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .redirect(redirect_policy)
        .build()
        .map_err(|_| McpProxyError::ProxyUnavailable("failed to initialize proxied HTTP client".to_owned()))
}

/// Builds a fail-closed streaming `reqwest::Client` strictly routed through `spec`
/// with an explicit neutral `User-Agent` (with `connect_timeout`, NO total request timeout so
/// SSE streams and large media downloads are not prematurely aborted).
pub fn build_proxied_streaming_client(
    spec: &ProxySpec,
    connect_timeout: Duration,
    redirect_policy: reqwest::redirect::Policy,
    user_agent: &str,
) -> Result<reqwest::Client, McpProxyError> {
    let proxy = build_reqwest_proxy(spec)?;
    reqwest::Client::builder()
        .no_proxy()
        .proxy(proxy)
        .user_agent(user_agent)
        .connect_timeout(connect_timeout)
        .redirect(redirect_policy)
        .build()
        .map_err(|_| {
            McpProxyError::ProxyUnavailable("failed to initialize streaming proxied client".to_owned())
        })
}

/// Converts a `reqwest::Error` from a proxied request into a sanitized `McpProxyError`
/// without leaking URLs, proxy credentials, or secrets.
pub fn map_reqwest_proxy_error(err: reqwest::Error) -> McpProxyError {
    let sanitized = err.without_url();
    if sanitized.is_timeout() {
        McpProxyError::ProxyUnavailable("upstream request through profile proxy timed out".to_owned())
    } else if sanitized.is_connect() {
        McpProxyError::ProxyUnavailable("failed to connect through profile proxy".to_owned())
    } else {
        McpProxyError::ProxyUnavailable(format!("proxy transport error: {sanitized}"))
    }
}

/// Performs a fast 1-attempt health check on `spec` via `check_proxy` before starting OAuth,
/// failing closed if the proxy cannot reach egress.
pub async fn verify_proxy_alive(
    spec: &ProxySpec,
    override_options: Option<&ProxyCheckOptions>,
    geo_cache: Option<&GeoIpCache>,
) -> Result<crate::models::ProxyCheckResult, McpProxyError> {
    let default_opts = ProxyCheckOptions {
        attempt_count: 1,
        timeout: Duration::from_secs(8),
        skip_geoip: true,
        ..ProxyCheckOptions::default()
    };
    let opts = override_options.unwrap_or(&default_opts);
    let result = check_proxy(spec, opts, geo_cache).await;
    if result.status == ProxyStatus::Failed {
        return Err(McpProxyError::ProxyUnavailable(result.diagnostic_message));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::RedactedString;

    #[test]
    fn socks5_proxy_always_uses_socks5h_for_remote_dns_without_credentials_in_url() {
        let spec = ProxySpec {
            scheme: ProxyScheme::Socks5,
            host: "203.0.113.55".to_owned(),
            port: 1080,
            username: "secret_user".to_owned(),
            password: RedactedString::new("secret_pass!@#"),
        };
        let url = reqwest_proxy_endpoint_url(&spec);
        assert_eq!(url, "socks5h://203.0.113.55:1080");
        assert!(!url.contains("secret_user"));
        assert!(!url.contains("secret_pass"));

        // Must build cleanly with reqwest socks feature enabled.
        let client = build_proxied_client(
            &spec,
            Duration::from_secs(5),
            Duration::from_secs(10),
            reqwest::redirect::Policy::none(),
            MCP_CLIENT_USER_AGENT,
        );
        assert!(client.is_ok());

        for ua in [MCP_CLIENT_USER_AGENT, MEDIA_BROWSER_USER_AGENT] {
            let lower = ua.to_ascii_lowercase();
            for forbidden in ["antidebot", "bot", "proxy", "reqwest", "rust"] {
                assert!(
                    !lower.contains(forbidden),
                    "User-Agent '{ua}' must not contain '{forbidden}'"
                );
            }
        }
    }
}
