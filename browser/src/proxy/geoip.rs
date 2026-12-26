//! Parallel HTTPS-only GeoIP resolution (MaxMind GeoJS priority vs ipinfo + IPv6 fallback)
//! with thread-safe 60-second caching keyed by `(proxy_identity_key, exit_ip)` (never caching `None`).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::models::GeoIpInfo;
use crate::proxy::ip::canonical_ip;

/// Default TTL for cached GeoIP lookups (60 seconds).
pub const DEFAULT_GEOIP_CACHE_TTL: Duration = Duration::from_secs(60);

/// Configurable GeoIP endpoints and per-source timeouts (supports local test mocks).
#[derive(Debug, Clone)]
pub struct GeoIpEndpoints {
    pub primary_url: String,
    pub primary_timeout: Duration,
    pub secondary_url: String,
    pub secondary_timeout: Duration,
    pub ipv6_fallback_url: String,
    pub ipv6_fallback_timeout: Duration,
}

impl Default for GeoIpEndpoints {
    fn default() -> Self {
        Self {
            primary_url: "https://get.geojs.io/v1/ip/geo.json".to_string(),
            primary_timeout: Duration::from_secs(4),
            secondary_url: "https://ipinfo.io/json".to_string(),
            secondary_timeout: Duration::from_secs(10),
            ipv6_fallback_url: "https://v6.ipinfo.io/json".to_string(),
            ipv6_fallback_timeout: Duration::from_secs(10),
        }
    }
}

/// Builds a `GeoIpCache` key combining proxy identity and the measured `exit_ip`
/// so an IP rotation within the 60s TTL never returns stale GeoIP for the previous IP.
pub fn geoip_cache_key(proxy_key: &str, exit_ip: Option<&str>) -> String {
    match exit_ip.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ip) => format!("{proxy_key}|{ip}"),
        None => proxy_key.to_owned(),
    }
}

/// Thread-safe TTL cache keyed by `proxy_identity_key|exit_ip`.
/// Negative results (`None`) are never cached.
#[derive(Debug)]
pub struct GeoIpCache {
    ttl: Duration,
    entries: Mutex<HashMap<String, (Instant, GeoIpInfo)>>,
}

impl Default for GeoIpCache {
    fn default() -> Self {
        Self::new()
    }
}

impl GeoIpCache {
    /// Creates a cache with the default 60-second TTL.
    pub fn new() -> Self {
        Self::with_ttl(DEFAULT_GEOIP_CACHE_TTL)
    }

    /// Creates a cache with a custom TTL.
    pub fn with_ttl(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Returns a cached `GeoIpInfo` if present and not expired.
    pub fn get(&self, key: &str) -> Option<GeoIpInfo> {
        let mut guard = self.entries.lock().ok()?;
        if let Some((inserted_at, info)) = guard.get(key) {
            if inserted_at.elapsed() < self.ttl {
                return Some(info.clone());
            }
            guard.remove(key);
        }
        None
    }

    /// Inserts a valid `GeoIpInfo` into the cache.
    pub fn insert(&self, key: String, info: GeoIpInfo) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.insert(key, (Instant::now(), info));
        }
    }

    /// Clears all cached entries.
    pub fn clear(&self) {
        if let Ok(mut guard) = self.entries.lock() {
            guard.clear();
        }
    }
}

/// Resolves exit GeoIP information through an optional local proxy relay.
///
/// Racing strategy:
/// - Primary (GeoJS / MaxMind, 4s timeout) and Secondary (ipinfo.io over HTTPS, 10s timeout) run in parallel.
/// - If Primary succeeds within its timeout, Primary wins (MaxMind priority).
/// - If Primary fails or times out, Secondary's result is used immediately if ready, or awaited.
/// - If both fail, IPv6 fallback (`v6.ipinfo.io`, 10s timeout) is attempted.
/// - Valid results are cached under `cache_key` for 60s; `None` is never cached.
pub async fn lookup_exit_geoip(
    local_proxy_url: Option<&str>,
    cache_key: Option<&str>,
    cache: Option<&GeoIpCache>,
    endpoints: &GeoIpEndpoints,
) -> Option<GeoIpInfo> {
    if let (Some(key), Some(c)) = (cache_key, cache) {
        if let Some(hit) = c.get(key) {
            return Some(hit);
        }
    }

    let mut builder = reqwest::Client::builder().pool_max_idle_per_host(0);
    builder = match local_proxy_url {
        Some(proxy_url) => {
            let proxy = reqwest::Proxy::all(proxy_url).ok()?;
            builder.proxy(proxy)
        }
        None => builder.no_proxy(),
    };
    let client = builder.build().ok()?;

    let primary_fut = fetch_geojs(&client, &endpoints.primary_url, endpoints.primary_timeout);
    let secondary_fut = fetch_ipinfo(
        &client,
        &endpoints.secondary_url,
        endpoints.secondary_timeout,
        "ipinfo",
    );
    tokio::pin!(primary_fut);
    tokio::pin!(secondary_fut);

    let mut secondary_done: Option<Option<GeoIpInfo>> = None;
    let mut resolved = loop {
        tokio::select! {
            p = &mut primary_fut => {
                if let Some(info) = p {
                    break Some(info);
                }
                if let Some(s) = secondary_done {
                    break s;
                }
                break secondary_fut.await;
            }
            s = &mut secondary_fut, if secondary_done.is_none() => {
                secondary_done = Some(s);
            }
        }
    };

    if resolved.is_none() && !endpoints.ipv6_fallback_url.is_empty() {
        resolved = fetch_ipinfo(
            &client,
            &endpoints.ipv6_fallback_url,
            endpoints.ipv6_fallback_timeout,
            "v6.ipinfo",
        )
        .await;
    }

    if let (Some(info), Some(key), Some(c)) = (&resolved, cache_key, cache) {
        c.insert(key.to_string(), info.clone());
    }

    resolved
}

fn is_allowed_geoip_url(url: &str, allow_test_http: bool) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("https://") {
        return true;
    }
    allow_test_http && trimmed.starts_with("http://")
}

async fn fetch_json_obj(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Option<serde_json::Map<String, Value>> {
    if !is_allowed_geoip_url(url, cfg!(test)) {
        return None;
    }
    let resp = tokio::time::timeout(timeout, client.get(url).send())
        .await
        .ok()?
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    match tokio::time::timeout(timeout, resp.json::<Value>())
        .await
        .ok()?
        .ok()?
    {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn j_str(obj: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    let s = obj.get(key)?.as_str()?.trim();
    (!s.is_empty()).then(|| s.to_owned())
}

fn j_f64(obj: &serde_json::Map<String, Value>, key: &str) -> Option<f64> {
    match obj.get(key)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_geo_info(
    ip: String,
    country_code: Option<String>,
    country_name: Option<String>,
    region: Option<String>,
    city: Option<String>,
    timezone: Option<String>,
    isp: Option<String>,
    coords: (Option<f64>, Option<f64>),
    source: &str,
) -> GeoIpInfo {
    let country_code = country_code.map(|c| c.to_ascii_uppercase());
    let locale = country_code
        .as_deref()
        .and_then(fallback_locale_for_country)
        .map(str::to_owned);
    GeoIpInfo {
        ip,
        country_code,
        country_name,
        region,
        city,
        timezone,
        locale,
        isp,
        latitude: coords.0,
        longitude: coords.1,
        source: source.to_owned(),
    }
}

async fn fetch_geojs(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
) -> Option<GeoIpInfo> {
    let o = fetch_json_obj(client, url, timeout).await?;
    let ip = canonical_ip(o.get("ip")?.as_str()?)?;
    let cc = j_str(&o, "country_code");
    let tz = j_str(&o, "timezone");
    if cc.is_none() && tz.is_none() {
        return None;
    }
    Some(build_geo_info(
        ip,
        cc,
        j_str(&o, "country"),
        j_str(&o, "region"),
        j_str(&o, "city"),
        tz,
        j_str(&o, "organization_name").or_else(|| j_str(&o, "organization")),
        (j_f64(&o, "latitude"), j_f64(&o, "longitude")),
        "geojs",
    ))
}

async fn fetch_ipinfo(
    client: &reqwest::Client,
    url: &str,
    timeout: Duration,
    source: &str,
) -> Option<GeoIpInfo> {
    let o = fetch_json_obj(client, url, timeout).await?;
    let ip = canonical_ip(o.get("ip")?.as_str()?)?;
    let cc = j_str(&o, "country");
    let tz = j_str(&o, "timezone");
    if cc.is_none() && tz.is_none() {
        return None;
    }
    let coords = o
        .get("loc")
        .and_then(Value::as_str)
        .and_then(|s| s.split_once(','))
        .map(|(a, b)| (a.trim().parse().ok(), b.trim().parse().ok()))
        .unwrap_or((None, None));
    Some(build_geo_info(
        ip,
        cc,
        None,
        j_str(&o, "region"),
        j_str(&o, "city"),
        tz,
        j_str(&o, "org"),
        coords,
        source,
    ))
}

/// Offline ISO-3166-1 alpha-2 -> BCP-47 locale fallback mapping.
pub fn fallback_locale_for_country(iso2: &str) -> Option<&'static str> {
    let t = iso2.trim();
    crate::locale::locale_for_country(if t.eq_ignore_ascii_case("UK") { "GB" } else { t })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_http_json(
        body: &'static str,
        delay: Duration,
        status: &'static str,
    ) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                hits_clone.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        (format!("http://127.0.0.1:{port}/geo"), hits)
    }

    #[test]
    fn default_geoip_endpoints_are_https_only_and_exclude_ip_api() {
        let defaults = GeoIpEndpoints::default();
        for url in [
            &defaults.primary_url,
            &defaults.secondary_url,
            &defaults.ipv6_fallback_url,
        ] {
            assert!(
                url.starts_with("https://"),
                "GeoIP default endpoint must use HTTPS: {url}"
            );
            assert!(
                !url.contains("ip-api.com"),
                "insecure ip-api.com endpoint must be removed: {url}"
            );
        }
        assert!(is_allowed_geoip_url("https://get.geojs.io/v1/ip/geo.json", false));
        assert!(is_allowed_geoip_url("https://ipinfo.io/json", false));
        assert!(!is_allowed_geoip_url("http://ip-api.com/json/", false));
        assert_eq!(
            geoip_cache_key("socks5://p:1080", Some("198.51.100.7")),
            "socks5://p:1080|198.51.100.7"
        );
        assert_eq!(geoip_cache_key("socks5://p:1080", None), "socks5://p:1080");
    }

    #[tokio::test]
    async fn race_prefers_primary_maxmind_even_when_secondary_is_faster() {
        let (primary_url, _) = spawn_mock_http_json(
            r#"{"ip":"198.51.100.10","country_code":"DE","country":"Germany","city":"Frankfurt","timezone":"Europe/Berlin","latitude":"50.1109","longitude":"8.6821","organization_name":"Hetzner"}"#,
            Duration::from_millis(80),
            "200 OK",
        )
        .await;
        let (secondary_url, _) = spawn_mock_http_json(
            r#"{"ip":"198.51.100.10","country":"DE","city":"Munich","timezone":"Europe/Berlin","loc":"48.13,11.58","org":"Other"}"#,
            Duration::from_millis(10),
            "200 OK",
        )
        .await;

        let endpoints = GeoIpEndpoints {
            primary_url,
            primary_timeout: Duration::from_millis(500),
            secondary_url,
            secondary_timeout: Duration::from_secs(2),
            ipv6_fallback_url: String::new(),
            ipv6_fallback_timeout: Duration::from_secs(1),
        };

        let info = lookup_exit_geoip(None, None, None, &endpoints)
            .await
            .expect("geoip result");
        assert_eq!(info.source, "geojs");
        assert_eq!(info.city.as_deref(), Some("Frankfurt"));
        assert_eq!(info.country_code.as_deref(), Some("DE"));
        assert_eq!(info.locale.as_deref(), Some("de-DE"));
        assert_eq!(info.latitude, Some(50.1109));
    }

    #[tokio::test]
    async fn race_falls_back_to_https_ipinfo_when_primary_times_out() {
        let (primary_url, _) = spawn_mock_http_json(
            r#"{"ip":"198.51.100.10","country_code":"DE","timezone":"Europe/Berlin"}"#,
            Duration::from_millis(600),
            "200 OK",
        )
        .await;
        let (secondary_url, _) = spawn_mock_http_json(
            r#"{"ip":"198.51.100.10","country":"US","region":"California","city":"Los Angeles","timezone":"America/Los_Angeles","loc":"34.05,-118.24","org":"FastNet"}"#,
            Duration::from_millis(10),
            "200 OK",
        )
        .await;

        let endpoints = GeoIpEndpoints {
            primary_url,
            primary_timeout: Duration::from_millis(100),
            secondary_url,
            secondary_timeout: Duration::from_secs(2),
            ipv6_fallback_url: String::new(),
            ipv6_fallback_timeout: Duration::from_secs(1),
        };

        let info = lookup_exit_geoip(None, None, None, &endpoints)
            .await
            .expect("secondary fallback");
        assert_eq!(info.source, "ipinfo");
        assert_eq!(info.country_code.as_deref(), Some("US"));
        assert_eq!(info.city.as_deref(), Some("Los Angeles"));
        assert_eq!(info.locale.as_deref(), Some("en-US"));
        assert_eq!(info.latitude, Some(34.05));
        assert_eq!(info.longitude, Some(-118.24));
    }

    #[tokio::test]
    async fn uses_ipv6_fallback_and_cache_does_not_cache_none() {
        let (primary_url, primary_hits) =
            spawn_mock_http_json("error", Duration::ZERO, "500 Internal Server Error").await;
        let (secondary_url, _) =
            spawn_mock_http_json(r#"{"error":"rate_limit"}"#, Duration::ZERO, "200 OK").await;
        let (v6_url, v6_hits) = spawn_mock_http_json(
            r#"{"ip":"2001:0DB8::1","country":"NL","region":"North Holland","city":"Amsterdam","timezone":"Europe/Amsterdam","loc":"52.3676,4.9041","org":"AS12345 Example"}"#,
            Duration::ZERO,
            "200 OK",
        )
        .await;

        let cache = GeoIpCache::new();

        // First call with empty v6 fallback returns None and MUST NOT cache None.
        let failing_endpoints = GeoIpEndpoints {
            primary_url: primary_url.clone(),
            primary_timeout: Duration::from_millis(200),
            secondary_url: secondary_url.clone(),
            secondary_timeout: Duration::from_millis(200),
            ipv6_fallback_url: String::new(),
            ipv6_fallback_timeout: Duration::from_millis(200),
        };
        assert!(
            lookup_exit_geoip(None, Some("proxy-key"), Some(&cache), &failing_endpoints)
                .await
                .is_none()
        );
        assert_eq!(primary_hits.load(Ordering::SeqCst), 1);

        // Second call with working v6 fallback succeeds and caches result.
        let ok_endpoints = GeoIpEndpoints {
            primary_url,
            primary_timeout: Duration::from_millis(200),
            secondary_url,
            secondary_timeout: Duration::from_millis(200),
            ipv6_fallback_url: v6_url,
            ipv6_fallback_timeout: Duration::from_millis(500),
        };
        let info = lookup_exit_geoip(None, Some("proxy-key"), Some(&cache), &ok_endpoints)
            .await
            .expect("v6 fallback");
        assert_eq!(info.source, "v6.ipinfo");
        assert_eq!(info.ip, "2001:db8::1");
        assert_eq!(info.country_code.as_deref(), Some("NL"));
        assert_eq!(info.locale.as_deref(), Some("nl-NL"));
        assert_eq!(info.latitude, Some(52.3676));
        assert_eq!(info.longitude, Some(4.9041));
        assert_eq!(v6_hits.load(Ordering::SeqCst), 1);

        // Third call hits cache without issuing another network request.
        let cached = lookup_exit_geoip(None, Some("proxy-key"), Some(&cache), &ok_endpoints)
            .await
            .expect("cached result");
        assert_eq!(cached, info);
        assert_eq!(v6_hits.load(Ordering::SeqCst), 1);
    }
}
