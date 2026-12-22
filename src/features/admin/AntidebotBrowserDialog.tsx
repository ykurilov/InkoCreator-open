import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { Banner, Button, Chip } from "@ykurilov/ds-react";
import { formatRemainingCountdown, type McpConnectionView } from "./mcp-status";

export type BrowserActionLoading = "signup" | "connect" | "stop" | null;
const PASTE_FALLBACK_MSG = "Браузер не дал доступ к буферу обмена — вставьте текст в поле ниже и отправьте его в окно.";

export function AntidebotBrowserDialog({
  open, keySetName, vncPath, vncAvailable, connection, polling = false, remainingSeconds = null,
  actionLoading, error, pollError = null, pollNotice = null, statusNotice = null,
  onOpenSignup, onConnectMcp, onStopBrowser, onClose,
}: {
  open: boolean; keySetName: string; vncPath: string; vncAvailable: boolean; connection: McpConnectionView;
  polling?: boolean; remainingSeconds?: number | null;
  actionLoading: BrowserActionLoading; error: string | null;
  pollError?: string | null; pollNotice?: string | null; statusNotice?: string | null;
  onOpenSignup(): void; onConnectMcp(): void; onStopBrowser(): void; onClose(): void;
}) {
  const topChromeRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [chromeHeight, setChromeHeight] = useState(56);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [manualPasteOpen, setManualPasteOpen] = useState(false);
  const [manualPasteText, setManualPasteText] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setPasteError(null);
      setManualPasteOpen(false);
      setManualPasteText("");
      setMoreOpen(false);
      return;
    }
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (moreOpen) setMoreOpen(false);
      else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => { document.body.style.overflow = prev; window.removeEventListener("keydown", onKeyDown); };
  }, [open, moreOpen, onClose]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!moreMenuRef.current?.contains(e.target as Node)) setMoreOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [moreOpen]);

  const effectiveNotice =
    pollNotice ??
    statusNotice ??
    (polling && remainingSeconds !== null ? `Ждём подтверждения в браузере (осталось ${formatRemainingCountdown(remainingSeconds)})` : null);

  useLayoutEffect(() => {
    const el = open ? topChromeRef.current : null;
    if (!el) return;
    const measure = () => {
      const next = Math.ceil(el.getBoundingClientRect().height) + 2;
      setChromeHeight((prev) => (Math.abs(prev - next) <= 1 ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, error, pollError, effectiveNotice, pasteError, manualPasteOpen, keySetName]);

  if (!open) return null;

  const busy = actionLoading !== null;
  const safeVncPath = vncPath.startsWith("/api/admin/antidebot/vnc/") ? vncPath : null;
  const showConnectButton = connection.kind !== "connected" && !polling;

  const pasteAntidebotText = (text: string) => {
    if (!text) return;
    iframeRef.current?.contentWindow?.postMessage({ type: "anko-vnc-paste", text }, window.location.origin);
    iframeRef.current?.focus();
  };

  const handlePaste = async () => {
    setPasteError(null);
    if (!navigator.clipboard?.readText) {
      setManualPasteOpen(true);
      setPasteError(PASTE_FALLBACK_MSG);
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      pasteAntidebotText(text);
    } catch {
      setManualPasteOpen(true);
      setPasteError(PASTE_FALLBACK_MSG);
    }
  };

  const handleManualPasteSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!manualPasteText) return;
    pasteAntidebotText(manualPasteText);
    setManualPasteText("");
    setPasteError(null);
  };

  const distinctPollError = pollError && pollError !== error ? pollError : null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-1 sm:p-2" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Онлайн-браузер: ${keySetName}`}
        data-testid="antidebot-browser-dialog"
        style={{ width: `min(98vw, calc((96vh - ${chromeHeight}px) * 16 / 9), 1920px)` }}
        className="flex max-h-[96vh] flex-col overflow-hidden rounded-xl border border-[var(--yk-border)] bg-[var(--yk-surface)] text-[var(--yk-ink)] shadow-2xl"
      >
        <div ref={topChromeRef} className="flex shrink-0 flex-col">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--yk-border)] px-3 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="m-0 truncate text-sm font-semibold">Онлайн-браузер · {keySetName}</h2>
              <Chip tone={connection.tone} data-testid="antidebot-browser-mcp-status">{connection.label}</Chip>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {showConnectButton && (
                <Button variant="primary" size="sm" loading={actionLoading === "connect"} disabled={busy && actionLoading !== "connect"} onClick={onConnectMcp}>
                  Подключить MCP
                </Button>
              )}
              {vncAvailable && safeVncPath && (
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="antidebot-browser-paste"
                  title="Вставить из буфера обмена в активное поле"
                  onClick={() => void handlePaste()}
                >
                  Вставить
                </Button>
              )}
              <div ref={moreMenuRef} className="relative">
                <Button
                  variant="outline"
                  size="sm"
                  aria-expanded={moreOpen}
                  aria-haspopup="menu"
                  data-testid="antidebot-browser-more"
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  Ещё
                </Button>
                {moreOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 z-20 mt-1 flex min-w-[210px] flex-col gap-1 rounded-lg border border-[var(--yk-border)] bg-[var(--yk-surface)] p-1.5 shadow-lg"
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      loading={actionLoading === "signup"}
                      disabled={busy && actionLoading !== "signup"}
                      onClick={() => { setMoreOpen(false); onOpenSignup(); }}
                    >
                      Регистрация ElevenLabs
                    </Button>
                    {vncAvailable && safeVncPath && (
                      <Button
                        variant="outline"
                        size="sm"
                        href={safeVncPath}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => setMoreOpen(false)}
                      >
                        Открыть в новой вкладке
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <Button variant="danger" size="sm" loading={actionLoading === "stop"} disabled={busy && actionLoading !== "stop"} onClick={onStopBrowser}>
                Закрыть браузер
              </Button>
              <Button variant="outline" size="sm" onClick={onClose}>Свернуть</Button>
            </div>
          </header>

          {(error || distinctPollError || effectiveNotice || pasteError || manualPasteOpen) && (
            <div className="flex flex-col gap-2 border-b border-[var(--yk-border)] px-3 py-2">
              {error && <Banner tone="danger">{error}</Banner>}
              {distinctPollError && <Banner tone="danger" data-testid="antidebot-browser-poll-error">{distinctPollError}</Banner>}
              {pasteError && <Banner tone="danger" data-testid="antidebot-browser-paste-error">{pasteError}</Banner>}
              {manualPasteOpen && vncAvailable && safeVncPath && (
                <form className="flex flex-wrap items-center gap-2" onSubmit={handleManualPasteSubmit} data-testid="antidebot-browser-manual-paste-form">
                  <input
                    type="text"
                    value={manualPasteText}
                    onChange={(e) => setManualPasteText(e.target.value)}
                    placeholder="Вставьте текст сюда и отправьте в браузер"
                    aria-label="Текст для вставки в браузер"
                    autoComplete="off"
                    className="min-w-[200px] flex-1 rounded-md border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-2.5 py-1.5 text-sm text-[var(--yk-ink)]"
                    data-testid="antidebot-browser-manual-paste-input"
                  />
                  <Button type="submit" variant="primary" size="sm" disabled={!manualPasteText}>Отправить в браузер</Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => { setManualPasteOpen(false); setManualPasteText(""); setPasteError(null); }}>
                    Скрыть
                  </Button>
                </form>
              )}
              {effectiveNotice && <Banner role="status" data-testid="antidebot-browser-status-notice">{effectiveNotice}</Banner>}
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-auto flex-col bg-[var(--yk-bg)]">
          {!vncAvailable ? (
            <div className="p-4">
              <Banner tone="danger" title="Просмотр экрана браузера не настроен" data-testid="antidebot-vnc-unavailable">
                На сервере не задана переменная ANTIDEBOT_VNC_URL. Укажите её в настройках сервера, чтобы видеть экран браузера прямо в админке.
              </Banner>
            </div>
          ) : !safeVncPath ? (
            <div className="p-4">
              <Banner tone="danger" title="Некорректный адрес экрана браузера">Сервер вернул небезопасный путь для экрана онлайн-браузера.</Banner>
            </div>
          ) : (
            <iframe ref={iframeRef} src={safeVncPath} title={`Онлайн-браузер ${keySetName}`} className="aspect-video min-h-0 w-full flex-auto border-0 bg-black" data-testid="antidebot-browser-iframe" />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
