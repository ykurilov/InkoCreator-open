import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Banner, Button, Chip } from "@ykurilov/ds-react";
import type { AdminKeySet, AntidebotBrowserStartBody, AntidebotProfileBody } from "@shared/api/key-sets";
import { ApiRequestError } from "@/lib/api";
import {
  adminKeys, checkAntidebotProxy, connectAntidebotMcp, createAntidebotProfile, disconnectAntidebotMcp,
  finalizeAntidebotMcp, getAntidebotMcpStatus, startAntidebotBrowser, stopAntidebotBrowser,
} from "./admin-api";
import { ErrorBanner, ProxyFields, StepBox, useAdminRefresh, type ProxyProtocol } from "./admin-ui";
import { AntidebotBrowserDialog, type BrowserActionLoading } from "./AntidebotBrowserDialog";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatDate } from "./format";
import {
  MCP_PENDING_TTL_MS, formatProxyLocation, formatRemainingCountdown, humanizeMcpError,
  mcpConnectionView, mcpPendingDeadline, patchKeySetInCache, pollMcpStep,
} from "./mcp-status";

const ELEVENLABS_SIGNUP_URL = "https://elevenlabs.io/app/sign-up";
const ELEVENLABS_APP_URL = "https://elevenlabs.io/app";
const DEFAULT_VNC_PATH = "/api/admin/antidebot/vnc/";
const STATUS_POLL_MS = 2_000;

type Notice = { tone: "neutral" | "danger"; message: string; action?: "open-browser" };

const pendingKeyOf = (set: AdminKeySet) =>
  set.elevenlabsMcpLastStatus === "pending" ? (set.elevenlabsMcpCheckedAt ?? set.updatedAt) : null;

export function McpKeySetSection({ keySet, antidebot }: { keySet: AdminKeySet; antidebot: { configured: boolean; vncAvailable: boolean } }) {
  const queryClient = useQueryClient();
  const refreshAll = useAdminRefresh();

  const [proxyText, setProxyText] = useState("");
  const [protocol, setProtocol] = useState<ProxyProtocol>("auto");
  const [editingProxy, setEditingProxy] = useState(false);
  const [showProxyError, setShowProxyError] = useState(false);
  const [proxyNotice, setProxyNotice] = useState<Notice | null>(null);

  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserMinimized, setBrowserMinimized] = useState(false);
  const [vncPath, setVncPath] = useState(DEFAULT_VNC_PATH);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [browserActionLoading, setBrowserActionLoading] = useState<BrowserActionLoading>(null);

  const initialDeadline = mcpPendingDeadline(keySet);
  const [polling, setPolling] = useState(() => initialDeadline !== null);
  const [pollNowMs, setPollNowMs] = useState(() => Date.now());
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollBrowserOpenNotice, setPollBrowserOpenNotice] = useState<string | null>(null);
  const [mcpNotice, setMcpNotice] = useState<Notice | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [expanded, setExpanded] = useState(() => mcpConnectionView(keySet, initialDeadline !== null).kind !== "connected");

  const pollDeadlineRef = useRef<number | null>(initialDeadline);
  const pendingAttemptRef = useRef<boolean>(initialDeadline !== null);
  const suppressedPendingKeyRef = useRef<string | null>(null);
  const pendingKey = pendingKeyOf(keySet);
  const pendingKeyRef = useRef<string | null>(pendingKey);
  pendingKeyRef.current = pendingKey;

  const stopPolling = (suppressKey: string | null = null) => {
    pendingAttemptRef.current = false;
    pollDeadlineRef.current = null;
    suppressedPendingKeyRef.current = suppressKey;
    setPolling(false);
  };

  const hasProfile = Boolean(keySet.elevenlabsMcpProfileId);
  const proxyLocation = formatProxyLocation(keySet.elevenlabsMcpProxyExitIp, keySet.elevenlabsMcpProxyCountry);
  const connection = mcpConnectionView(keySet, polling);
  const errorText = humanizeMcpError(keySet.elevenlabsMcpLastError);

  useEffect(() => {
    if (!polling) return;
    setPollNowMs(Date.now());
    const id = window.setInterval(() => setPollNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [polling]);

  useEffect(() => {
    if (polling || keySet.archived || keySet.elevenlabsMcpLastStatus !== "pending") return;
    if (suppressedPendingKeyRef.current && suppressedPendingKeyRef.current === pendingKey) return;
    const deadline = mcpPendingDeadline(keySet);
    if (deadline === null) return;
    pollDeadlineRef.current = deadline;
    pendingAttemptRef.current = true;
    setPollError(null);
    setPolling(true);
  }, [polling, keySet, pendingKey]);

  useEffect(() => {
    if (!polling || keySet.archived) return;
    let cancelled = false;
    let timerId: number | undefined;
    let controller: AbortController | null = null;
    const deadline = pollDeadlineRef.current ?? mcpPendingDeadline(keySet) ?? Date.now() + MCP_PENDING_TTL_MS;
    pollDeadlineRef.current = deadline;

    async function tick() {
      if (Date.now() >= deadline) {
        stopPolling(pendingKeyRef.current);
        const timeoutMsg = "Время ожидания вышло — проверьте статус или повторите подключение MCP.";
        setPollError(timeoutMsg);
        setMcpNotice({ tone: "danger", message: timeoutMsg });
        return;
      }
      controller = new AbortController();
      try {
        const outcome = await pollMcpStep({
          getStatus: () => getAntidebotMcpStatus(keySet.id, { signal: controller!.signal }),
          finalize: () => finalizeAntidebotMcp(keySet.id, {}, { signal: controller!.signal }),
          pendingAttempt: pendingAttemptRef.current,
        });
        if (cancelled) return;
        patchKeySetInCache(queryClient, outcome.keySet);
        pendingKeyRef.current = pendingKeyOf(outcome.keySet);
        if (outcome.kind !== "continue") {
          stopPolling(outcome.kind === "connected" ? null : pendingKeyRef.current);
          if (outcome.kind === "connected") {
            setBrowserError(null);
            setPollError(null);
            setMcpNotice({ tone: "neutral", message: outcome.browserStopped ? "MCP подключён, браузер закрыт" : "MCP подключён" });
            if (outcome.browserStopped) {
              setBrowserOpen(false);
              setBrowserMinimized(false);
              setPollBrowserOpenNotice(null);
            } else {
              setPollBrowserOpenNotice("Подключено, браузер остался открыт.");
            }
          } else if (outcome.kind === "error") {
            setPollError(outcome.message);
            setMcpNotice({ tone: "danger", message: outcome.message });
          }
          void queryClient.invalidateQueries({ queryKey: adminKeys.all });
          return;
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) {
          stopPolling(pendingKeyRef.current);
          setPollError(error.message);
          setMcpNotice({ tone: "danger", message: error.message });
          return;
        }
      }
      if (!cancelled) timerId = window.setTimeout(() => void tick(), STATUS_POLL_MS);
    }

    timerId = window.setTimeout(() => void tick(), STATUS_POLL_MS);
    return () => { cancelled = true; if (timerId !== undefined) window.clearTimeout(timerId); controller?.abort(); };
  }, [polling, keySet.id, keySet.archived, queryClient]);

  const saveProfile = useMutation({
    mutationFn: async (vars: { body: AntidebotProfileBody; wasReplacing: boolean }) => ({
      res: await createAntidebotProfile(keySet.id, vars.body),
      wasReplacing: vars.wasReplacing,
    }),
    onMutate: () => setProxyNotice(null),
    onSuccess: ({ res, wasReplacing }) => {
      setProxyText(""); setEditingProxy(false); setShowProxyError(false); stopPolling(null);
      setPollError(null);
      setPollBrowserOpenNotice(null);
      const loc = formatProxyLocation(res.exitIp, res.country);
      if (wasReplacing) {
        setProxyNotice({
          tone: "neutral",
          message: loc
            ? `Новый прокси работает (${loc}). Чтобы генерации снова пошли, откройте браузер и подтвердите вход в ElevenLabs.`
            : "Новый прокси работает. Чтобы генерации снова пошли, откройте браузер и подтвердите вход в ElevenLabs.",
          action: "open-browser",
        });
      } else {
        setProxyNotice({ tone: "neutral", message: loc ? `Профиль готов, прокси работает (${loc})` : "Профиль готов, прокси работает" });
      }
      patchKeySetInCache(queryClient, res.keySet);
      void refreshAll();
    },
  });

  const checkProxy = useMutation({
    mutationFn: () => checkAntidebotProxy(keySet.id),
    onMutate: () => setProxyNotice(null),
    onSuccess: (res) => {
      const loc = formatProxyLocation(res.exitIp, res.country);
      setProxyNotice(res.ok
        ? { tone: "neutral", message: loc ? `Прокси работает (${loc})` : "Прокси работает" }
        : { tone: "danger", message: humanizeMcpError(res.error) ?? "Прокси не прошёл проверку" });
      patchKeySetInCache(queryClient, res.keySet);
      void refreshAll();
    },
  });

  const startBrowser = useMutation({
    mutationFn: (body: AntidebotBrowserStartBody) => startAntidebotBrowser(keySet.id, body),
    onMutate: () => { setBrowserError(null); setPollBrowserOpenNotice(null); },
    onSuccess: (res) => {
      setVncPath(res.vncPath || DEFAULT_VNC_PATH);
      setBrowserOpen(true);
      setBrowserMinimized(false);
    },
    onError: (err) => setBrowserError(err.message),
  });

  const stopBrowser = useMutation({
    mutationFn: () => stopAntidebotBrowser(keySet.id),
    onMutate: () => { setBrowserError(null); setBrowserActionLoading("stop"); },
    onSuccess: () => {
      stopPolling(pendingKeyRef.current);
      setBrowserOpen(false);
      setBrowserMinimized(false);
      setPollBrowserOpenNotice(null);
    },
    onError: (err) => setBrowserError(err.message),
    onSettled: () => setBrowserActionLoading(null),
  });

  const connectMcp = useMutation({
    mutationFn: async () => {
      const canTryFinalize =
        !keySet.elevenlabsMcpConnected &&
        (keySet.elevenlabsMcpLastStatus === "error" || keySet.elevenlabsMcpLastStatus === "pending");
      if (canTryFinalize) {
        try {
          const finalized = await finalizeAntidebotMcp(keySet.id);
          if (finalized.status === "connected" && finalized.keySet.elevenlabsMcpConnected) {
            return { kind: "finalized" as const, res: finalized };
          }
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
        }
      }
      return { kind: "connect" as const, res: await connectAntidebotMcp(keySet.id) };
    },
    onMutate: () => {
      setMcpNotice(null);
      setBrowserError(null);
      setPollError(null);
      setPollBrowserOpenNotice(null);
      setBrowserActionLoading("connect");
    },
    onSuccess: (result) => {
      if (result.kind === "finalized") {
        const { res } = result;
        stopPolling(null);
        patchKeySetInCache(queryClient, res.keySet);
        pendingKeyRef.current = pendingKeyOf(res.keySet);
        setBrowserError(null);
        setPollError(null);
        setMcpNotice({
          tone: "neutral",
          message: res.browserStopped ? "MCP подключён, браузер закрыт" : "MCP подключён",
        });
        if (res.browserStopped) {
          setBrowserOpen(false);
          setBrowserMinimized(false);
          setPollBrowserOpenNotice(null);
        } else if (browserOpen) {
          setPollBrowserOpenNotice("Подключено, браузер остался открыт.");
        }
        void refreshAll();
        return;
      }
      const { res } = result;
      patchKeySetInCache(queryClient, res.keySet);
      pendingKeyRef.current = pendingKeyOf(res.keySet);
      setVncPath(res.vncPath || DEFAULT_VNC_PATH);
      setBrowserOpen(true);
      setBrowserMinimized(false);
      suppressedPendingKeyRef.current = null;
      const now = Date.now();
      const expiresMs = res.expiresAt ? Date.parse(res.expiresAt) : Number.NaN;
      const fallback = now + MCP_PENDING_TTL_MS;
      pollDeadlineRef.current = Number.isFinite(expiresMs) && expiresMs > now ? Math.min(expiresMs, fallback) : fallback;
      setPollNowMs(now);
      pendingAttemptRef.current = true;
      setPolling(true);
      void refreshAll();
    },
    onError: (err) => {
      setBrowserError(err.message);
      setPollError(err.message);
      setMcpNotice({ tone: "danger", message: err.message });
    },
    onSettled: () => setBrowserActionLoading(null),
  });

  const disconnectMcp = useMutation({
    mutationFn: () => disconnectAntidebotMcp(keySet.id),
    onMutate: () => { setMcpNotice(null); setPollError(null); setPollBrowserOpenNotice(null); },
    onSuccess: (res) => {
      stopPolling(null); setConfirmingDisconnect(false);
      setMcpNotice({ tone: "neutral", message: "MCP отключён" });
      patchKeySetInCache(queryClient, res.keySet);
      void refreshAll();
    },
    onError: (err) => {
      const rejectedBeforeClear = err instanceof ApiRequestError && (err.status === 409 || err.status === 404 || err.status === 503);
      if (!rejectedBeforeClear) {
        stopPolling(null);
        setMcpNotice({
          tone: "danger",
          message: `Локально подключение могло уже отключиться, но шлюз браузера вернул ошибку: ${err.message}`,
        });
      }
      void refreshAll();
    },
  });

  const handleProxySubmit = (event: FormEvent) => {
    event.preventDefault();
    if (saveProfile.isPending) return;
    if (!proxyText.trim()) return setShowProxyError(true);
    setShowProxyError(false);
    saveProfile.mutate({ body: { proxy: proxyText.trim(), protocol }, wasReplacing: hasProfile });
  };

  const handleOpenBrowser = (options?: { openUrl?: string; forceOpenUrl?: boolean }) => {
    const targetUrl = options?.openUrl ?? (keySet.elevenlabsMcpConnectedAt || keySet.elevenlabsMcpConnected ? ELEVENLABS_APP_URL : ELEVENLABS_SIGNUP_URL);
    const isSignup = options?.forceOpenUrl === true && options.openUrl === ELEVENLABS_SIGNUP_URL;
    if (isSignup) setBrowserActionLoading("signup");
    startBrowser.mutate(options?.forceOpenUrl ? { openUrl: targetUrl, forceOpenUrl: true } : { openUrl: targetUrl }, {
      onSettled: () => { if (isSignup) setBrowserActionLoading(null); },
    });
  };

  const disabledReason = !antidebot.configured;
  const showProxyForm = !keySet.archived && (!hasProfile || editingProxy);
  const canDisconnect = !keySet.archived && hasProfile && (keySet.elevenlabsMcpConnected || polling || keySet.elevenlabsMcpLastStatus === "pending");
  const showSteps = connection.kind !== "connected" || expanded;

  const remainingSeconds =
    polling && pollDeadlineRef.current !== null
      ? Math.max(0, Math.ceil((pollDeadlineRef.current - pollNowMs) / 1_000))
      : null;

  const dialogPollNotice = polling
    ? `Ждём подтверждения в браузере (осталось ${formatRemainingCountdown(remainingSeconds ?? 0)})`
    : pollBrowserOpenNotice ?? (mcpNotice?.tone === "neutral" ? mcpNotice.message : null);

  const connectionDesc: Record<typeof connection.kind, string> = {
    connected: `Подключение активно${keySet.elevenlabsMcpConnectedAt ? ` с ${formatDate(keySet.elevenlabsMcpConnectedAt)}` : ""}. Все запросы ElevenLabs идут через защищённый шлюз.`,
    pending: "Подтвердите доступ в открывшемся окне браузера. Как только подтверждение завершится, статус обновится сам и браузер закроется.",
    quarantined: "Прокси профиля временно заблокирован или недоступен. Проверьте или замените прокси на Шаге 1, затем нажмите «Восстановить подключение».",
    broken: keySet.elevenlabsMcpLastStatus === "pending"
      ? "Время ожидания подтверждения в браузере вышло. Нажмите «Восстановить подключение» и подтвердите вход заново."
      : "Связь с аккаунтом ElevenLabs прервалась. Нажмите «Восстановить подключение» и подтвердите вход в браузере.",
    idle: "После входа в ElevenLabs нажмите «Подключить MCP» и подтвердите доступ в браузере.",
  };

  const lastCheckedLabel = keySet.elevenlabsMcpCheckedAt
    ? `проверено ${formatDate(keySet.elevenlabsMcpCheckedAt)}`
    : keySet.elevenlabsMcpConnectedAt
      ? `подключён ${formatDate(keySet.elevenlabsMcpConnectedAt)}`
      : null;

  return (
    <div className="flex flex-col gap-3" data-testid="mcp-setup-section">
      {!antidebot.configured && !keySet.archived && (
        <Banner tone="danger" title="Онлайн-браузер не настроен на сервере" data-testid="mcp-not-configured">
          Задайте переменные окружения ANTIDEBOT_BASE_URL и ANTIDEBOT_API_TOKEN на сервере, чтобы создавать профили с прокси и подключать ElevenLabs через MCP.
        </Banner>
      )}

      {!showSteps ? (
        <div className="flex flex-col gap-2 rounded border border-[var(--yk-border)] bg-[var(--yk-surface-2)] p-3" data-testid="mcp-compact-bar">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Chip tone={connection.tone} data-testid="mcp-connection-status">{connection.label}</Chip>
              {proxyLocation && <span className="text-[var(--yk-ink)]">{proxyLocation}</span>}
              {lastCheckedLabel && <span className="text-xs text-[var(--yk-muted)]">· {lastCheckedLabel}</span>}
            </div>
            {!keySet.archived && (
              <div className="flex flex-wrap items-center gap-1.5">
                {browserMinimized && !browserOpen ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => { setBrowserOpen(true); setBrowserMinimized(false); }}
                    data-testid="mcp-return-browser-btn"
                  >
                    Вернуться в браузер
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={startBrowser.isPending && browserActionLoading !== "signup"}
                    disabled={disabledReason || !hasProfile}
                    onClick={() => handleOpenBrowser()}
                  >
                    Браузер
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => setExpanded(true)} data-testid="mcp-toggle-setup">
                  Настроить прокси / MCP
                </Button>
              </div>
            )}
          </div>
          {browserError && !browserOpen && <Banner tone="danger">{browserError}</Banner>}
          {mcpNotice && <Banner tone={mcpNotice.tone} role={mcpNotice.tone === "neutral" ? "status" : undefined} data-testid="mcp-connect-notice">{mcpNotice.message}</Banner>}
        </div>
      ) : (
        <>
          {connection.kind === "connected" && (
            <div className="flex justify-end">
              <Button variant="link" size="sm" onClick={() => setExpanded(false)} data-testid="mcp-toggle-setup">
                Свернуть настройки прокси / MCP
              </Button>
            </div>
          )}

          <StepBox
            title="Шаг 1. Профиль и прокси"
            testId="mcp-step-proxy"
            badge={hasProfile ? (
              <Chip tone={connection.kind === "quarantined" ? "danger" : "success"} data-testid="mcp-proxy-badge">
                {proxyLocation ? `Прокси · ${proxyLocation}` : "Профиль создан"}
              </Chip>
            ) : <Chip tone="neutral">Не настроен</Chip>}
          >
            {hasProfile && (
              <div className="flex flex-col gap-2">
                <p className="m-0 text-sm text-[var(--yk-muted)]" data-testid="mcp-proxy-info">
                  {proxyLocation ? `Выходной адрес: ${proxyLocation}` : "Профиль онлайн-браузера создан."}
                  {keySet.elevenlabsMcpCheckedAt && ` · проверен ${formatDate(keySet.elevenlabsMcpCheckedAt)}`}
                </p>
                {!keySet.archived && (
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" loading={checkProxy.isPending} disabled={disabledReason} onClick={() => checkProxy.mutate()}>Проверить прокси</Button>
                    <Button variant="outline" size="sm" disabled={disabledReason} onClick={() => { setEditingProxy((v) => !v); setShowProxyError(false); saveProfile.reset(); }}>
                      {editingProxy ? "Скрыть форму прокси" : "Заменить прокси"}
                    </Button>
                  </div>
                )}
              </div>
            )}
            {showProxyForm && (
              <form className="flex flex-col gap-2.5" onSubmit={handleProxySubmit} noValidate data-testid="mcp-proxy-form">
                {hasProfile && (
                  <Banner tone="danger" title="Текущее подключение MCP отключится" data-testid="mcp-proxy-replace-warning">
                    Замена прокси создаст новый профиль браузера и отключит текущее подключение MCP (затронуто клиентов: {keySet.users}). После проверки прокси нужно заново войти в ElevenLabs.
                  </Banner>
                )}
                <ProxyFields
                  grid
                  hint="Форматы: ip:порт:логин:пароль, socks5://... или http://..."
                  proxy={proxyText}
                  onProxy={setProxyText}
                  protocol={protocol}
                  onProtocol={setProtocol}
                  disabled={disabledReason || saveProfile.isPending}
                  error={showProxyError && !proxyText.trim() ? "Укажите прокси" : undefined}
                />
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" variant={hasProfile ? "danger" : "primary"} size="sm" loading={saveProfile.isPending} disabled={disabledReason}>
                    {hasProfile ? "Заменить прокси и отключить MCP" : "Создать профиль и проверить прокси"}
                  </Button>
                </div>
              </form>
            )}
            <ErrorBanner error={saveProfile.error} />
            <ErrorBanner error={checkProxy.error} />
            {proxyNotice && (
              <Banner tone={proxyNotice.tone} role={proxyNotice.tone === "neutral" ? "status" : undefined} data-testid="mcp-proxy-notice">
                <div className="flex flex-col gap-2">
                  <span>{proxyNotice.message}</span>
                  {proxyNotice.action === "open-browser" && !keySet.archived && hasProfile && (
                    <div>
                      <Button
                        variant="outline"
                        size="sm"
                        loading={startBrowser.isPending && browserActionLoading !== "signup"}
                        disabled={disabledReason}
                        onClick={() => handleOpenBrowser()}
                      >
                        Открыть браузер
                      </Button>
                    </div>
                  )}
                </div>
              </Banner>
            )}
          </StepBox>

          <StepBox title="Шаг 2. Онлайн-браузер (регистрация и вход в ElevenLabs)" testId="mcp-step-browser">
            <p className="m-0 text-sm text-[var(--yk-muted)]">Откройте браузер, чтобы зарегистрировать новый аккаунт ElevenLabs или войти в существующий прямо через прокси этого набора.</p>
            {!antidebot.vncAvailable && !keySet.archived && (
              <Banner tone="danger" title="Экран браузера не настроен" data-testid="mcp-vnc-warning">
                На сервере не задана переменная ANTIDEBOT_VNC_URL — встроенный просмотр браузера пока недоступен.
              </Banner>
            )}
            {!keySet.archived && (
              <div className="flex flex-wrap gap-2">
                {browserMinimized && !browserOpen && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => { setBrowserOpen(true); setBrowserMinimized(false); }}
                    data-testid="mcp-return-browser-btn"
                  >
                    Вернуться в браузер
                  </Button>
                )}
                <Button variant="outline" size="sm" loading={startBrowser.isPending && browserActionLoading !== "signup"} disabled={disabledReason || !hasProfile} onClick={() => handleOpenBrowser()}>
                  Открыть браузер
                </Button>
              </div>
            )}
            {!hasProfile && !keySet.archived && <p className="m-0 text-xs text-[var(--yk-muted)]">Сначала завершите Шаг 1 — создайте профиль с прокси.</p>}
            {browserError && !browserOpen && <Banner tone="danger">{browserError}</Banner>}
          </StepBox>

          <StepBox title="Шаг 3. Подключение и восстановление MCP" testId="mcp-step-connect" badge={<Chip tone={connection.tone} data-testid="mcp-connection-status">{connection.label}</Chip>}>
            <p className="m-0 text-sm text-[var(--yk-muted)]">{connectionDesc[connection.kind]}</p>
            {errorText && <Banner tone="danger" title="Причина сбоя" data-testid="mcp-last-error">{errorText}</Banner>}
            {!keySet.archived && (
              <div className="flex flex-wrap gap-2">
                <Button variant={connection.kind === "connected" ? "outline" : "primary"} size="sm" loading={connectMcp.isPending} disabled={disabledReason || !hasProfile} onClick={() => connectMcp.mutate()} data-testid="mcp-connect-btn">
                  {connection.isRecovery ? "Восстановить подключение" : "Подключить MCP"}
                </Button>
                {canDisconnect && (
                  <Button variant="outline" size="sm" loading={disconnectMcp.isPending && !confirmingDisconnect} disabled={disabledReason} onClick={() => setConfirmingDisconnect(true)} data-testid="mcp-disconnect-btn">
                    Отключить MCP
                  </Button>
                )}
              </div>
            )}
            {mcpNotice && <Banner tone={mcpNotice.tone} role={mcpNotice.tone === "neutral" ? "status" : undefined} data-testid="mcp-connect-notice">{mcpNotice.message}</Banner>}
          </StepBox>
        </>
      )}

      <AntidebotBrowserDialog
        open={browserOpen}
        keySetName={keySet.name}
        vncPath={vncPath}
        vncAvailable={antidebot.vncAvailable}
        connection={connection}
        polling={polling}
        remainingSeconds={remainingSeconds}
        actionLoading={browserActionLoading}
        error={browserError}
        pollError={pollError}
        pollNotice={dialogPollNotice}
        onOpenSignup={() => handleOpenBrowser({ openUrl: ELEVENLABS_SIGNUP_URL, forceOpenUrl: true })}
        onConnectMcp={() => connectMcp.mutate()}
        onStopBrowser={() => stopBrowser.mutate()}
        onClose={() => { setBrowserOpen(false); setBrowserMinimized(true); }}
      />

      <ConfirmDialog open={confirmingDisconnect} title="Отключить MCP?" eyebrow="Отключение MCP" confirmLabel="Отключить" tone="danger" loading={disconnectMcp.isPending}
        onClose={() => { setConfirmingDisconnect(false); disconnectMcp.reset(); }} onConfirm={() => disconnectMcp.mutate()}>
        <div className="flex flex-col gap-2">
          <p className="m-0">Клиенты этого набора не смогут запускать генерации в ElevenLabs, пока вы не подключите MCP снова. Профиль с прокси при этом сохранится.</p>
          <ErrorBanner error={disconnectMcp.error} />
        </div>
      </ConfirmDialog>
    </div>
  );
}
