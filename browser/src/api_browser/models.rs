//! Request and response DTOs for the browser-only `antidebot-browser` HTTP API.

use serde::{Deserialize, Serialize};

use crate::models::{
    FingerprintConfig, PlatformOs, Profile, ProfileRuntimeView, ProxyCheckResult, ProxySpec,
    ProxySummary, WebRtcPolicy,
};
use crate::proxy::parse_proxy;

/// Flexible proxy input accepted by `POST /api/profiles`: either a raw URL/legacy string
/// (e.g., `"socks5://user:pass@host:1080"` or `"host:port:user:pass"`) or a structured `ProxySpec`.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ProxyInput {
    RawString(String),
    Spec(ProxySpec),
}

impl ProxyInput {
    pub fn into_spec(self) -> Result<ProxySpec, String> {
        match self {
            Self::RawString(raw) => parse_proxy(&raw, None).map_err(|e| e.to_string()),
            Self::Spec(spec) => Ok(spec),
        }
    }
}

/// Request body for `POST /api/profiles`.
#[derive(Debug, Clone, Deserialize)]
pub struct CreateProfileRequest {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub group_name: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub proxy: Option<ProxyInput>,
    #[serde(default)]
    pub platform_os: Option<PlatformOs>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub webrtc_policy: Option<WebRtcPolicy>,
    #[serde(default)]
    pub keep_open: bool,
}

/// Request body for `POST /api/profiles/{id}/start`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct StartProfileRequest {
    #[serde(default)]
    pub headless: bool,
    #[serde(default)]
    pub sync_geoip: bool,
    #[serde(default)]
    pub open_url: Option<String>,
}

fn default_new_tab() -> bool {
    true
}

/// Request body for `POST /api/profiles/{id}/open-url`.
#[derive(Debug, Clone, Deserialize)]
pub struct OpenUrlRequest {
    pub url: String,
    #[serde(default = "default_new_tab")]
    pub new_tab: bool,
}

/// Response body for `POST /api/profiles/{id}/open-url`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenUrlResponse {
    pub profile_id: String,
    pub url: String,
    pub target_id: String,
}

/// Safe public profile view that NEVER exposes proxy passwords.
#[derive(Debug, Clone, Serialize)]
pub struct ProfileResponse {
    pub id: String,
    pub name: String,
    pub group_name: String,
    pub tags: Vec<String>,
    pub notes: String,
    pub proxy: Option<ProxySummary>,
    pub proxy_error: Option<String>,
    pub last_proxy_check: Option<ProxyCheckResult>,
    pub fingerprint: FingerprintConfig,
    pub webrtc_policy: WebRtcPolicy,
    pub keep_open: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_open_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<ProfileRuntimeView>,
}

impl ProfileResponse {
    pub fn from_profile(p: Profile, runtime: Option<ProfileRuntimeView>) -> Self {
        Self {
            id: p.id,
            name: p.name,
            group_name: p.group_name,
            tags: p.tags,
            notes: p.notes,
            proxy: p.proxy.as_ref().map(ProxySpec::to_safe_summary),
            proxy_error: p.proxy_error,
            last_proxy_check: p.last_proxy_check,
            fingerprint: p.fingerprint,
            webrtc_policy: p.webrtc_policy,
            keep_open: p.keep_open,
            created_at: p.created_at,
            updated_at: p.updated_at,
            last_open_at: p.last_open_at,
            runtime,
        }
    }
}

/// Response for `GET /api/health` in the browser-only edition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserHealthResponse {
    pub status: String,
    pub edition: String,
    pub version: String,
    pub active_profiles: usize,
    pub runtime: Option<String>,
}
