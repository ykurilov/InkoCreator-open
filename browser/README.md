# antidebot-browser (`v0.3.0`)

Standalone pure-Rust antidetect Chromium browser server (`browser` edition).

Bundles isolated profile management (SQLite WAL with transparent AES-256-GCM encryption of `proxy_json` when `ANTIDEBOT_ENCRYPTION_KEY` is set), deterministic fingerprint generation, loopback SOCKS5/HTTP proxy relay with native RFC 1928 **SOCKS5 `UDP ASSOCIATE`**, **DNS/DoH/QUIC isolation**, **relay SSRF filtering**, HTTPS-only GeoIP caching (6h TTL per `exit_ip`, no direct-IP probe), persistent CDP geolocation watcher with loopback CDP URL validation, patched **AliasMode Chromium 159** (`159.0.8154.113`, verified by two-layer SHA-256), virtual X11 display (`Xvfb` + `Openbox` + `noVNC`), and a fail-closed per-profile OAuth 2.1 MCP gateway (`CIMD` / `DCR`, Streamable HTTP + SSE, `fetch-media`, `upload-media`).

This edition contains **no browser automation code** (`/run` and `/jobs` do not exist and return `404`).

---

## System Requirements & Architecture

- **CPU architecture:** `linux/amd64` (`x86_64`) is required for the Docker runtime because the pinned upstream **AliasMode Chromium 159** binary (`v159.0.8154.113-aliasmode.1`) is built for `linux-x64`.
- **Container ports:**
  - `3000/tcp` — HTTP API (`ANTIDEBOT_BIND=0.0.0.0:3000`)
  - `6080/tcp` — noVNC web interface (`websockify` proxying localhost-only `x11vnc` on `127.0.0.1:5900` when `ENABLE_VNC=1`)
- **Security:** Always publish ports on `127.0.0.1` or an internal Docker network only, and protect noVNC (`6080`) behind reverse-proxy authentication + TLS if exposed outside localhost.

---

## Docker Build & Compose Integration

### Build

```bash
docker build -t antidebot-browser:0.3.0 .
```

### Recommended `docker-compose.yml` Service Definition

```yaml
services:
  antidebot-browser:
    build:
      context: ./browser
      dockerfile: Dockerfile
    platform: linux/amd64
    init: true
    shm_size: "2gb"
    cap_add:
      - SYS_ADMIN
    security_opt:
      - seccomp:unconfined
    mem_limit: 4g
    pids_limit: 1024
    ports:
      - "127.0.0.1:3540:3000"
      - "127.0.0.1:3541:6080"
    volumes:
      - ./data:/data
    env_file:
      - .env
    restart: unless-stopped
```

> If your host forbids `cap_add: [SYS_ADMIN]`, set `ANTIDEBOT_NO_SANDBOX=1` in `.env` (adds Chromium `--no-sandbox` fallback).

### Health Check

```bash
curl -fsS http://127.0.0.1:3540/api/health
```

Expected response:

```json
{
  "status": "ok",
  "edition": "browser",
  "version": "0.3.0",
  "active_profiles": 0,
  "runtime": "AliasMode Chromium 159 (C++ antidetect) (159.0.8154.113)"
}
```

### Обновление до новой версии

```bash
git fetch --tags && git pull --ff-only origin main && docker compose up -d --build
```

---

## Environment Variables

See `.env.example` for defaults and comments:

| Variable | Default | Description |
|---|---|---|
| `ANTIDEBOT_API_TOKEN` | _(required)_ | Master Bearer token for all `/api/*` endpoints except `/api/health` and `/api/oauth/client-metadata.json`. |
| `ANTIDEBOT_ENCRYPTION_KEY` | _(optional)_ | 32-byte AES-256-GCM key (64 hex chars or 32-byte base64) for MCP OAuth token storage and transparent encryption of `proxy_json` in SQLite. Without it, non-MCP routes work (proxies remain plaintext) and MCP routes return `503 mcp_encryption_not_configured`. |
| `ANTIDEBOT_BIND` | `0.0.0.0:3000` | HTTP server listen address inside the container. |
| `ANTIDEBOT_DATA_DIR` | `/data` | Persistent directory for SQLite database and browser profiles. |
| `ANTIDEBOT_DEFAULT_PLATFORM` | `linux` | Default persona OS (`linux`, `windows`, `macos`). |
| `ANTIDEBOT_NO_SANDBOX` | `0` | Set to `1` only if container lacks `SYS_ADMIN`. |
| `ANTIDEBOT_DISPLAY` | `:99` | Virtual Xvfb display number. |
| `ANTIDEBOT_XVFB_SCREEN` | `1920x1080x24` | Virtual Xvfb screen geometry. |
| `ENABLE_VNC` | `1` | Starts localhost `x11vnc` (`127.0.0.1:5900`) and `noVNC` (`0.0.0.0:6080`). |
| `ANTIDEBOT_PUBLIC_BASE_URL` | _(optional)_ | Public HTTPS origin of this server; enables `GET /api/oauth/client-metadata.json` and fallback CIMD `client_id`. |
| `ANTIDEBOT_OAUTH_CLIENT_ID` | _(optional)_ | Default OAuth 2.1 CIMD metadata URL (or pre-registered client ID) when omitted in `POST /mcp/connect`. |
| `ANTIDEBOT_OAUTH_CLIENT_NAME` | `Claude` | Neutral `client_name` for CIMD metadata and default DCR. |
| `ANTIDEBOT_MCP_MIN_GAP_MS` | `150` | Minimum randomized pause (ms) between serialized MCP requests on the same profile (`0` disables). |
| `ANTIDEBOT_MCP_MAX_GAP_MS` | `400` | Maximum randomized pause (ms) between serialized MCP requests on the same profile. |
| `ANTIDEBOT_MEDIA_MAX_BYTES` | `104857600` | Max payload size in bytes (`100 MiB`) for `fetch-media` and streaming `upload-media`. |
| `RUST_LOG` | `info,antidebot_browser=info` | Tracing log filter. |

---

## HTTP API Endpoints

All endpoints except `GET /api/health` and `GET /api/oauth/client-metadata.json` require `Authorization: Bearer <token>`.

### Public

| Method & Path | Description |
|---|---|
| `GET /api/health` | Server health, `"edition": "browser"`, `"version": "0.3.0"`, active profile count, detected Chromium runtime. |
| `GET /api/oauth/client-metadata.json` | OAuth 2.1 CIMD Client ID Metadata Document (`200 OK` when `ANTIDEBOT_PUBLIC_BASE_URL` is configured, else `404 oauth_public_base_url_not_configured`). |

### Profiles & Browser Lifecycle (Master Token)

| Method & Path | Description |
|---|---|
| `GET /api/profiles` | List profiles and live runtime status (proxy passwords are never returned). |
| `POST /api/profiles` | Create a profile (`name`, optional `id`, `proxy`, `platform_os`, `timezone`, `locale`, `webrtc_policy`, `keep_open`, `group_name`, `tags`, `notes`). |
| `GET /api/profiles/{id}` | Get profile details and live runtime status. |
| `DELETE /api/profiles/{id}` | Stop browser, cancel pending MCP auth, and purge profile from SQLite and disk. |
| `POST /api/profiles/{id}/check-proxy` | Verify profile proxy (3 attempts via loopback relay, `probe_socks5_udp` → `udp_supported`, HTTPS GeoIP with 6h TTL per `exit_ip`, `direct_ip: null`) and update fatal-only quarantine status. |
| `POST /api/profiles/{id}/start` | Launch Chromium for the profile (`{"headless": false, "sync_geoip": false, "open_url": null}`). |
| `POST /api/profiles/{id}/stop` | Gracefully close browser (`Browser.close`, fallback `SIGKILL`) and stop proxy relay. |
| `POST /api/profiles/{id}/open-url` | Open an `http://`/`https://` URL in a running profile (`{"url": "...", "new_tab": true}`). |

### Per-Profile OAuth 2.1 MCP Gateway & Media Transfer

All MCP traffic is fail-closed through the profile's configured proxy (`socks5h://` for SOCKS5) and works even while Chromium is stopped. Outgoing requests strip client/proxy headers (`X-Forwarded-*`, `Origin`, `Referer`, `Cookie`, etc.) and serialize `POST`/`DELETE /mcp` per profile.

| Method & Path | Auth | Description |
|---|---|---|
| `POST /api/profiles/{id}/mcp/connect` | Master | Run OAuth 2.1 discovery + CIMD (with automatic external CIMD fetch & loopback `redirect_uri` selection) or DCR through the profile proxy, start loopback callback listener (10 min TTL), and return `authorize_url`, `redirect_uri`, `client_id`, `registration_mode`, `user_agent`. |
| `GET /api/profiles/{id}/mcp/status` | Master or profile `gateway_token` | Return MCP connection & proxy status without secrets. |
| `POST /api/profiles/{id}/mcp/token/rotate` | Master | Issue or rotate per-profile `gateway_token` (`adb_mcp_...`, returned once). |
| `DELETE /api/profiles/{id}/mcp/disconnect` | Master | Cancel pending OAuth listener and delete stored OAuth/DCR/gateway credentials. |
| `POST` / `GET` / `DELETE /api/profiles/{id}/mcp` | Master or profile `gateway_token` | Streamable HTTP MCP gateway with single-flight OAuth token refresh and SSE streaming (`X-Accel-Buffering: no`). |
| `POST /api/profiles/{id}/mcp/fetch-media` | Master or profile `gateway_token` | SSRF-protected media download strictly through profile proxy (`{"url": "https://...", "use_oauth": false}`, max `ANTIDEBOT_MEDIA_MAX_BYTES`). |
| `POST /api/profiles/{id}/mcp/upload-media` | Master or profile `gateway_token` | SSRF-protected streaming raw binary upload (`PUT`/`POST`) to public HTTPS URLs (e.g., presigned S3/GCS/R2 URLs) strictly through profile proxy. Accepts target URL via query `url` or header `X-Target-Url`, optional `method=PUT|POST` and `use_oauth=true|false`. Enforces `ANTIDEBOT_MEDIA_MAX_BYTES` (`100 MiB` default) without buffering the full body in RAM. |

> **Reverse proxy note for `upload-media`:** If placing Nginx in front of port `3000`, disable request buffering (`proxy_request_buffering off; proxy_buffering off;`) and raise `client_max_body_size` (e.g. `110m`) and timeouts (`600s`) for `^/api/profiles/[^/]+/mcp/upload-media$`.

---

## Local Development & Verification

```bash
cargo test --locked
cargo build --release --locked --bin antidebot-browser
```

---

## License & Third-Party Notices

The `antidebot-browser` Rust source code is licensed under the MIT License.
The Docker image bundles **AliasMode Chromium 159** (`GPL-3.0`) and Ubuntu 24.04 system packages. See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for full attribution and upstream source links.
