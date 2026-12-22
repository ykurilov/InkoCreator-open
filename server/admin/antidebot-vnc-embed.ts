// Минимальный встроенный VNC-экран Antidebot с нативной невидимой вставкой через X11-буфер + Ctrl+V.

export function renderAntidebotVncEmbedHtml(wsPath: string): string {
  const wsPathJson = JSON.stringify(wsPath);
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Онлайн-браузер Antidebot</title>
  <style>
    html,body,#screen{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000}
    #screen canvas{outline:none}
    #status{position:fixed;top:12px;left:50%;transform:translateX(-50%);padding:6px 12px;border-radius:999px;background:rgba(15,15,18,.85);color:#e5e7eb;font:500 13px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;pointer-events:none;user-select:none;z-index:10;display:none}
    #status[data-visible="1"]{display:block}
  </style>
</head>
<body>
  <div id="screen"></div><div id="status" role="status" aria-live="polite"></div>
  <script type="module">
    import RFB from "./core/rfb.js";
    const screenEl = document.getElementById("screen");
    const statusEl = document.getElementById("status");
    const wsUrl = (window.location.protocol === "https:" ? "wss:" : "ws:") + "//" + window.location.host + ${wsPathJson};
    const isMac = /Mac|iPhone|iPad|iPod/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || "");
    const XK_SHIFT_L = 0xffe1, XK_CONTROL_L = 0xffe3;
    const XK_V = 0x0076;
    const PASTE_CLIPBOARD_SYNC_MS = 50, PASTE_CLIPBOARD_CLEAR_MS = 600, MAX_FAILED_CONNECT_ATTEMPTS = 3;
    const SESSION_EXPIRED_MESSAGE = "Сессия истекла — обновите страницу админки";
    const MODIFIER_KEYSYMS = [0xffe1, 0xffe2, 0xffe3, 0xffe4, 0xffe7, 0xffe8, 0xffe9, 0xffea, 0xffeb, 0xffec];
    const MAC_SHORTCUT_KEYSYMS = { KeyA: 0x0061, KeyC: 0x0063, KeyX: 0x0078, KeyZ: 0x007a };

    let rfb = null, reconnectTimer = null, reconnectDelayMs = 1000, failedConnectAttempts = 0, unloading = false;
    let pasteFallbackTimer = null, pasteSendTimer = null, pasteClearTimer = null, pasteSeq = 0, suppressNextKeyUpCode = null;

    const clearTimer = (t) => { if (t !== null) window.clearTimeout(t); return null; };
    const clearRemoteClipboard = (client) => { if (!client) return; try { client.clipboardPasteFrom(""); } catch {} };
    const releaseModifiers = (client) => { for (const ks of MODIFIER_KEYSYMS) client.sendKey(ks, null, false); };
    const clearPasteTimers = () => { pasteSendTimer = clearTimer(pasteSendTimer); pasteClearTimer = clearTimer(pasteClearTimer); };

    function setStatus(message) {
      if (!statusEl) return;
      statusEl.textContent = message || "";
      if (message) statusEl.setAttribute("data-visible", "1"); else statusEl.removeAttribute("data-visible");
    }

    function pasteText(text) {
      if (!rfb || typeof text !== "string" || !text.length) return;
      const client = rfb, seq = ++pasteSeq;
      clearPasteTimers();
      releaseModifiers(client);
      client.clipboardPasteFrom(text);
      pasteSendTimer = window.setTimeout(() => {
        pasteSendTimer = null;
        if (rfb !== client || pasteSeq !== seq) return;
        releaseModifiers(client);
        client.sendKey(XK_CONTROL_L, "ControlLeft", true);
        client.sendKey(XK_V, "KeyV", true);
        client.sendKey(XK_V, "KeyV", false);
        client.sendKey(XK_CONTROL_L, "ControlLeft", false);
        client.focus();
        pasteClearTimer = window.setTimeout(() => {
          pasteClearTimer = null;
          if (rfb !== client || pasteSeq !== seq) return;
          client.clipboardPasteFrom("");
        }, PASTE_CLIPBOARD_CLEAR_MS);
      }, PASTE_CLIPBOARD_SYNC_MS);
    }

    function connect() {
      if (unloading || !screenEl) return;
      reconnectTimer = clearTimer(reconnectTimer);
      setStatus("Подключение к браузеру…");
      const client = new RFB(screenEl, wsUrl);
      client.scaleViewport = true;
      client.resizeSession = false;
      client.clipViewport = false;
      client.background = "#000000";
      let connectedThisAttempt = false;

      client.addEventListener("connect", () => {
        connectedThisAttempt = true; failedConnectAttempts = 0; reconnectDelayMs = 1000;
        clearRemoteClipboard(client); setStatus(""); client.focus();
      });
      client.addEventListener("securityfailure", () => {
        failedConnectAttempts = MAX_FAILED_CONNECT_ATTEMPTS; setStatus(SESSION_EXPIRED_MESSAGE);
      });
      client.addEventListener("disconnect", () => {
        if (rfb === client) { rfb = null; clearPasteTimers(); }
        if (unloading) return;
        if (!connectedThisAttempt && ++failedConnectAttempts >= MAX_FAILED_CONNECT_ATTEMPTS) { setStatus(SESSION_EXPIRED_MESSAGE); return; }
        setStatus("Переподключение…");
        const delay = reconnectDelayMs;
        reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 5000);
        reconnectTimer = window.setTimeout(connect, delay);
      });
      client.addEventListener("clipboard", (ev) => {
        const text = ev && ev.detail && ev.detail.text;
        if (typeof text === "string" && text.length && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {});
        }
      });
      rfb = client;
    }

    window.addEventListener("keydown", (event) => {
      if (!rfb) return;
      const primaryMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!primaryMod || event.altKey) return;
      if (event.code === "KeyV") {
        event.stopImmediatePropagation();
        suppressNextKeyUpCode = "KeyV";
        pasteFallbackTimer = clearTimer(pasteFallbackTimer);
        pasteFallbackTimer = window.setTimeout(() => {
          pasteFallbackTimer = null;
          if (navigator.clipboard && navigator.clipboard.readText) {
            navigator.clipboard.readText().then((t) => { if (t) pasteText(t); }).catch(() => {});
          }
        }, 60);
        return;
      }
      if (isMac && Object.prototype.hasOwnProperty.call(MAC_SHORTCUT_KEYSYMS, event.code)) {
        event.preventDefault(); event.stopImmediatePropagation(); suppressNextKeyUpCode = event.code;
        const ks = MAC_SHORTCUT_KEYSYMS[event.code], withShift = event.shiftKey && event.code === "KeyZ";
        releaseModifiers(rfb);
        rfb.sendKey(XK_CONTROL_L, "ControlLeft", true);
        if (withShift) rfb.sendKey(XK_SHIFT_L, "ShiftLeft", true);
        rfb.sendKey(ks, event.code, true);
        rfb.sendKey(ks, event.code, false);
        if (withShift) rfb.sendKey(XK_SHIFT_L, "ShiftLeft", false);
        rfb.sendKey(XK_CONTROL_L, "ControlLeft", false);
      }
    }, true);

    window.addEventListener("keyup", (event) => {
      if (suppressNextKeyUpCode && event.code === suppressNextKeyUpCode) {
        suppressNextKeyUpCode = null; event.stopImmediatePropagation(); event.preventDefault();
      }
    }, true);

    window.addEventListener("paste", (event) => {
      pasteFallbackTimer = clearTimer(pasteFallbackTimer);
      event.preventDefault(); event.stopImmediatePropagation();
      const text = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
      if (text) pasteText(text);
    }, true);

    window.addEventListener("message", (event) => {
      if (event.origin !== window.location.origin) return;
      const d = event.data;
      if (d && typeof d === "object" && d.type === "anko-vnc-paste" && typeof d.text === "string" && d.text.length) pasteText(d.text);
    });

    function teardown() {
      if (unloading) return;
      unloading = true;
      reconnectTimer = clearTimer(reconnectTimer);
      pasteFallbackTimer = clearTimer(pasteFallbackTimer);
      clearPasteTimers();
      if (rfb) {
        const active = rfb; rfb = null;
        clearRemoteClipboard(active);
        try { active.disconnect(); } catch {}
      }
    }
    window.addEventListener("beforeunload", teardown);
    window.addEventListener("pagehide", teardown);
    connect();
  </script>
</body>
</html>
`;
}
