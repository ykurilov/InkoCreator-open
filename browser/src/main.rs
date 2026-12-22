//! `antidebot-browser` binary entry point (browser-only edition without automation).
//!
//! Environment variables:
//! - `ANTIDEBOT_API_TOKEN` (required): Bearer token authorizing all `/api/*` routes except `/api/health`.
//! - `ANTIDEBOT_BIND` (default: `0.0.0.0:3000`): HTTP listen address.
//! - `ANTIDEBOT_DATA_DIR` (default: `/data` on Linux, `./data` elsewhere): Persistent SQLite & profiles dir.
//! - `ANTIDEBOT_DISPLAY` (default: `:99` on Linux): Xvfb display passed to Chromium.
//! - `ANTIDEBOT_DEFAULT_PLATFORM` (optional): Override default persona OS (`linux` | `windows` | `macos`).
//! - `ANTIDEBOT_CHROMIUM_BIN` (optional): Explicit path to Chromium binary.
//! - `ANTIDEBOT_NO_SANDBOX` (optional, `1`/`true`): Opt-in `--no-sandbox` fallback if container lacks `SYS_ADMIN`.
//! - `RUST_LOG` (default: `info,antidebot_browser=info`): Tracing filter.

use std::sync::Arc;

use antidebot_browser::api_browser::{
    bootstrap_browser_state, build_browser_router, init_tracing, run_http_server,
};

#[tokio::main]
async fn main() {
    init_tracing("info,antidebot_browser=info");

    let (addr, state) = bootstrap_browser_state().await;
    let launcher = Arc::clone(&state.launcher);
    let mcp = Arc::clone(&state.mcp);
    let app = build_browser_router(state);

    run_http_server("antidebot-browser", addr, app, launcher, mcp).await;
}
