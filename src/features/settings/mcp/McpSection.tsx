import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { Banner, Button, Chip, Dialog, SegmentedControl, Skeleton } from "@ykurilov/ds-react";
import type { McpTokenCreated, McpTokenStatus } from "@shared/api/mcp-token";
import { api } from "@/lib/api";
import { buildMcpSnippet, MCP_CLIENTS, type McpClientId } from "./snippets";
import "./mcp.css";

export const mcpTokenKey = ["mcp-token"] as const;

const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const CLIENT_OPTIONS = MCP_CLIENTS.map((item) => ({
  value: item.id,
  label: item.label,
}));

function formatTimestamp(iso: string | null): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  return dateFormat.format(parsed);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for restricted clipboard contexts.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "0";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function useCopyFeedback() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const copy = async (text: string) => {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 2000);
  };

  const reset = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(false);
  };

  return { copied, copy, reset };
}

export function McpSection() {
  const queryClient = useQueryClient();
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [client, setClient] = useState<McpClientId>("claude");
  const [confirmAction, setConfirmAction] = useState<"rotate" | "revoke" | null>(null);

  const tokenCopy = useCopyFeedback();
  const urlCopy = useCopyFeedback();
  const snippetCopy = useCopyFeedback();

  const statusQuery = useQuery({
    queryKey: mcpTokenKey,
    queryFn: ({ signal }) => api<McpTokenStatus>("/api/mcp-token", { signal }),
  });

  const issueMutation = useMutation({
    mutationFn: () => api<McpTokenCreated>("/api/mcp-token", { method: "POST" }),
    onSuccess: (created) => {
      setFreshToken(created.token);
      setConfirmAction(null);
      queryClient.setQueryData<McpTokenStatus>(mcpTokenKey, {
        hasToken: true,
        prefix: created.prefix,
        createdAt: created.createdAt,
        lastUsedAt: null,
        mcpUrl: created.mcpUrl,
      });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: () => api<void>("/api/mcp-token", { method: "DELETE" }),
    onSuccess: () => {
      setFreshToken(null);
      setConfirmAction(null);
      queryClient.setQueryData<McpTokenStatus>(mcpTokenKey, (prev) => ({
        hasToken: false,
        prefix: null,
        createdAt: null,
        lastUsedAt: null,
        mcpUrl: prev?.mcpUrl ?? `${window.location.origin}/mcp`,
      }));
    },
  });

  const status = statusQuery.data;
  const activeClient = MCP_CLIENTS.find((item) => item.id === client) ?? MCP_CLIENTS[0]!;
  const snippet = status ? buildMcpSnippet(client, { mcpUrl: status.mcpUrl, token: freshToken }) : "";
  const actionError = issueMutation.error ?? revokeMutation.error;

  return (
    <section className="settings__section mcp-section" aria-labelledby="settings-mcp-title" data-testid="settings-mcp">
      <div className="mcp-section__intro">
        <h2 id="settings-mcp-title" className="settings__title">Подключить ИИ-агента (MCP)</h2>
        <p className="settings__hint">
          Подключите Claude Code, Codex, Cursor или Antigravity к своему аккаунту — агент сможет смотреть каталог и баланс, создавать картинки и видео с референсами, собирать карты персонажей и искать ваши работы.
        </p>
      </div>

      <div className="settings__group" data-testid="settings-mcp-key">
        <div className="settings__group-text">
          <h3 className="settings__title">Личный ключ</h3>
        </div>

        {statusQuery.isPending && <Skeleton label="Загружаем статус ключа" />}

        {statusQuery.isError && !status && (
          <div className="mcp-section__problem" role="alert">
            <span>Не получилось загрузить данные ключа.</span>
            <Button variant="outline" size="sm" loading={statusQuery.isFetching} onClick={() => void statusQuery.refetch()}>
              Повторить
            </Button>
          </div>
        )}

        {actionError && !confirmAction && <Banner tone="danger">{actionError.message}</Banner>}

        {freshToken && (
          <div className="mcp-fresh" data-testid="mcp-fresh-token">
            <div className="mcp-fresh__head">
              <p className="mcp-fresh__title">Сохраните ключ сейчас</p>
              <p className="settings__hint">
                После обновления страницы полный ключ больше не покажется — мы не храним его в открытом виде.
              </p>
            </div>
            <code className="mcp-fresh__token" data-testid="mcp-fresh-token-value">{freshToken}</code>
            <div className="mcp-fresh__actions">
              <Button
                variant="primary"
                size="sm"
                icon={tokenCopy.copied ? CheckIcon : CopyIcon}
                onClick={() => void tokenCopy.copy(freshToken)}
              >
                {tokenCopy.copied ? "Скопировано" : "Копировать ключ"}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setFreshToken(null)}>
                Скрыть
              </Button>
            </div>
          </div>
        )}

        {status && !status.hasToken && (
          <>
            <p className="settings__hint">Ключ ещё не создан. Создайте его, чтобы подключить агента.</p>
            <div className="mcp-key__actions">
              <Button
                variant="primary"
                loading={issueMutation.isPending}
                onClick={() => {
                  if (issueMutation.isPending) return;
                  revokeMutation.reset();
                  issueMutation.mutate();
                }}
                data-testid="mcp-create-token"
              >
                Создать ключ
              </Button>
            </div>
          </>
        )}

        {status && status.hasToken && (
          <>
            <div className="mcp-key__status">
              <Chip tone="success">Ключ активен</Chip>
              <code className="mcp-key__prefix" data-testid="mcp-token-prefix">
                {status.prefix ? `${status.prefix}••••` : "••••"}
              </code>
            </div>
            <p className="mcp-key__meta">
              <span>Создан: {formatTimestamp(status.createdAt)}</span>
              <span>
                Последний запрос: {status.lastUsedAt ? formatTimestamp(status.lastUsedAt) : "Ещё не использовался"}
              </span>
            </p>
            <div className="mcp-key__actions">
              <Button
                variant="outline"
                onClick={() => {
                  issueMutation.reset();
                  revokeMutation.reset();
                  setConfirmAction("rotate");
                }}
                data-testid="mcp-rotate-token"
              >
                Перевыпустить ключ
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  issueMutation.reset();
                  revokeMutation.reset();
                  setConfirmAction("revoke");
                }}
                data-testid="mcp-revoke-token"
              >
                Отозвать ключ
              </Button>
            </div>
          </>
        )}
      </div>

      {status && (
        <div className="settings__group" data-testid="settings-mcp-guide">
          <div className="settings__group-text">
            <h3 className="settings__title">Как подключить</h3>
          </div>

          <div className="mcp-url">
            <div className="mcp-url__info">
              <span className="mcp-url__label">Адрес сервера</span>
              <code className="mcp-url__value" data-testid="mcp-server-url">{status.mcpUrl}</code>
            </div>
            <Button
              variant="outline"
              size="sm"
              icon={urlCopy.copied ? CheckIcon : CopyIcon}
              onClick={() => void urlCopy.copy(status.mcpUrl)}
            >
              {urlCopy.copied ? "Скопировано" : "Копировать адрес"}
            </Button>
          </div>

          <div className="mcp-picker-wrap">
            <SegmentedControl
              aria-label="Выбор клиента ИИ-агента"
              options={CLIENT_OPTIONS}
              value={client}
              onValueChange={(value) => {
                snippetCopy.reset();
                setClient(value as McpClientId);
              }}
              data-testid="mcp-client-picker"
            />
          </div>

          <div className="mcp-snippet-box">
            <div className="mcp-snippet-bar">
              <span className="mcp-snippet-bar__label">{activeClient.label}</span>
              <Button
                variant="outline"
                size="sm"
                icon={snippetCopy.copied ? CheckIcon : CopyIcon}
                onClick={() => void snippetCopy.copy(snippet)}
                data-testid="mcp-copy-snippet"
              >
                {snippetCopy.copied ? "Скопировано" : "Копировать"}
              </Button>
            </div>
            <pre className="mcp-snippet" data-testid="mcp-snippet">
              <code>{snippet}</code>
            </pre>
            <p className="settings__hint">{activeClient.caption}</p>
            {!freshToken && (
              <p className="settings__hint">
                {status.hasToken
                  ? "Подставьте ваш сохранённый ключ (или перевыпустите новый выше)."
                  : "Создайте ключ выше — он сразу подставится в настройку вместо заглушки."}
              </p>
            )}
          </div>
        </div>
      )}

      <div className="settings__group" data-testid="settings-mcp-capabilities">
        <div className="settings__group-text">
          <h3 className="settings__title">Что умеет агент и безопасность</h3>
        </div>
        <ul className="mcp-capabilities__list">
          <li>Смотреть доступные модели и цены в кредитах</li>
          <li>Проверять баланс вашего аккаунта</li>
          <li>Загружать изображения и фото как референсы</li>
          <li>Создавать картинки и видео, а также собирать карты персонажей</li>
          <li>Искать и открывать ваши готовые работы</li>
        </ul>
        <p className="settings__hint">
          Агент не может удалять ваши работы и менять настройки аккаунта. Все генерации списываются с вашего баланса. Если заблокировать доступ к студии или отозвать ключ — агент перестанет работать мгновенно.
        </p>
      </div>

      <Dialog
        open={confirmAction === "rotate"}
        onClose={() => {
          if (issueMutation.isPending) return;
          issueMutation.reset();
          setConfirmAction(null);
        }}
        title="Перевыпустить ключ?"
        eyebrow="Личный ключ"
        actions={
          <>
            <Button
              variant="outline"
              onClick={() => {
                if (issueMutation.isPending) return;
                issueMutation.reset();
                setConfirmAction(null);
              }}
              disabled={issueMutation.isPending}
            >
              Отмена
            </Button>
            <Button
              variant="danger"
              loading={issueMutation.isPending}
              onClick={() => {
                if (issueMutation.isPending) return;
                issueMutation.mutate();
              }}
              data-testid="mcp-confirm-rotate"
            >
              Создать новый
            </Button>
          </>
        }
      >
        <p className="mcp-dialog__text">
          Старый ключ сразу перестанет работать у всех подключённых агентов. Создать новый?
        </p>
        {issueMutation.error && <Banner tone="danger">{issueMutation.error.message}</Banner>}
      </Dialog>

      <Dialog
        open={confirmAction === "revoke"}
        onClose={() => {
          if (revokeMutation.isPending) return;
          revokeMutation.reset();
          setConfirmAction(null);
        }}
        title="Отозвать ключ?"
        eyebrow="Личный ключ"
        actions={
          <>
            <Button
              variant="outline"
              onClick={() => {
                if (revokeMutation.isPending) return;
                revokeMutation.reset();
                setConfirmAction(null);
              }}
              disabled={revokeMutation.isPending}
            >
              Отмена
            </Button>
            <Button
              variant="danger"
              loading={revokeMutation.isPending}
              onClick={() => {
                if (revokeMutation.isPending) return;
                revokeMutation.mutate();
              }}
              data-testid="mcp-confirm-revoke"
            >
              Отозвать ключ
            </Button>
          </>
        }
      >
        <p className="mcp-dialog__text">
          Все подключённые агенты сразу потеряют доступ к вашему аккаунту. Отозвать ключ?
        </p>
        {revokeMutation.error && <Banner tone="danger">{revokeMutation.error.message}</Banner>}
      </Dialog>
    </section>
  );
}
