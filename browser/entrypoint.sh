#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUM="${ANTIDEBOT_DISPLAY:-:99}"
export DISPLAY="${DISPLAY_NUM}"
SCREEN_RES="${ANTIDEBOT_XVFB_SCREEN:-1920x1080x24}"

# Ensure /data and /tmp/.X11-unix are writable by non-root user `antidebot`
if [ "$(id -u)" = "0" ]; then
    mkdir -p /data /tmp/.X11-unix
    chmod 1777 /tmp/.X11-unix
    chown -R antidebot:antidebot /data
    exec gosu antidebot "$0" "$@"
fi

# Clean any stale Xvfb lock for this display inside the container
DISP_ID="${DISPLAY_NUM#:}"
rm -f "/tmp/.X${DISP_ID}-lock" "/tmp/.X11-unix/X${DISP_ID}"

# Start virtual X11 framebuffer (headed Chromium without --headless=new)
Xvfb "${DISPLAY_NUM}" -screen 0 "${SCREEN_RES}" -ac +extension GLX +render -noreset &
XVFB_PID=$!

# Wait until Xvfb UNIX socket is ready (up to 10s)
SOCKET_PATH="/tmp/.X11-unix/X${DISP_ID}"
READY=0
for _ in $(seq 1 100); do
    if [ -S "${SOCKET_PATH}" ]; then
        READY=1
        break
    fi
    if ! kill -0 "${XVFB_PID}" 2>/dev/null; then
        echo "[entrypoint] Xvfb exited prematurely" >&2
        exit 1
    fi
    sleep 0.1
done

if [ "${READY}" != "1" ]; then
    echo "[entrypoint] Timed out waiting for Xvfb socket ${SOCKET_PATH}" >&2
    kill "${XVFB_PID}" 2>/dev/null || true
    exit 1
fi

# Configure Openbox so main Chromium windows fill the full virtual display (no WM borders/black margins)
# while OAuth/dialog popups keep normal window decorations and sizing.
OPENBOX_DIR="${HOME}/.config/openbox"
OPENBOX_RC="${OPENBOX_DIR}/rc.xml"
mkdir -p "${OPENBOX_DIR}"
if [ -f /etc/xdg/openbox/rc.xml ]; then
    python3 - "${OPENBOX_RC}" <<'PY'
import pathlib, sys
src = pathlib.Path("/etc/xdg/openbox/rc.xml").read_text(encoding="utf-8")
rule = """
  <application type="normal" role="browser">
    <decor>no</decor>
    <position force="yes">
      <x>0</x>
      <y>0</y>
    </position>
    <maximized>yes</maximized>
  </application>
"""
marker = "</applications>"
if marker in src:
    out = src.replace(marker, rule + marker, 1)
else:
    out = src
pathlib.Path(sys.argv[1]).write_text(out, encoding="utf-8")
PY
fi

# Start lightweight window manager for managing Chromium windows and OAuth popups
OPENBOX_PID=""
if [ -f "${OPENBOX_RC}" ]; then
    openbox --config-file "${OPENBOX_RC}" >/dev/null 2>&1 &
else
    openbox >/dev/null 2>&1 &
fi
OPENBOX_PID=$!

VNC_PID=""
NOVNC_PID=""
if [ "${ENABLE_VNC:-0}" = "1" ]; then
    echo "[entrypoint] Starting localhost-only x11vnc (127.0.0.1:5900) and noVNC (0.0.0.0:6080)"
    x11vnc -display "${DISPLAY_NUM}" -localhost -nopw -forever -shared -rfbport 5900 -quiet &
    VNC_PID=$!
    websockify --web=/usr/share/novnc/ 0.0.0.0:6080 127.0.0.1:5900 >/dev/null 2>&1 &
    NOVNC_PID=$!
fi

cleanup() {
    echo "[entrypoint] Stopping services..."
    [ -n "${NOVNC_PID}" ] && kill "${NOVNC_PID}" 2>/dev/null || true
    [ -n "${VNC_PID}" ] && kill "${VNC_PID}" 2>/dev/null || true
    [ -n "${OPENBOX_PID}" ] && kill "${OPENBOX_PID}" 2>/dev/null || true
    kill "${XVFB_PID}" 2>/dev/null || true
}
trap cleanup EXIT

# Start antidebot-browser and forward signals cleanly
SERVER_BIN="${ANTIDEBOT_BIN:-/usr/local/bin/antidebot-browser}"
"${SERVER_BIN}" &
SERVER_PID=$!

forward_term() {
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
}
trap forward_term TERM INT

wait "${SERVER_PID}"
