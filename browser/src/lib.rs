//! `antidebot-browser` — pure-Rust antidetect Chromium browser core and browser-only HTTP server.
//!
//! Contains strictly the browser lifecycle, profile store, proxy relay, fingerprint generation,
//! patched Chromium 159 launcher, minimal lifecycle CDP (`Browser.close`, `window_fit`, `/json/version`),
//! and profile management HTTP API (`api_browser`), without any automation or human-simulation code.

pub mod api_browser;
pub mod apostate_profile;
pub mod cdp;
pub mod fingerprint;
pub mod launcher;
pub mod locale;
pub mod mcp_crypto;
pub mod mcp_gateway;
pub mod mcp_oauth;
pub mod mcp_proxy;
pub mod models;
pub mod prefs;
pub mod process;
pub mod process_linux;
pub mod process_macos;
pub mod profile_id;
pub mod proxy;
pub mod runtime;
pub mod store;
