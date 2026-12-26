import { CaretDownIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useSearch } from "wouter";
import { Banner, Button, Chip, Dialog, EmptyState, Icon, Select, Skeleton, Switch, Textarea, TextField } from "@ykurilov/ds-react";
import type { AdminKeySet, CreateKeySetBody, KeyCheckResponse, KeySetResponse, UpdateKeySetBody } from "@shared/api/key-sets";
import { checkKeySet, createAntidebotProfile, createKeySet, deleteKeySet, updateKeySet } from "./admin-api";
import { ErrorBanner, ProxyFields, QueryLoadError, useAdminRefresh, type ProxyProtocol } from "./admin-ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { KeySetBoundUsersTable } from "./KeySetBoundUsersTable";
import { McpKeySetSection } from "./McpKeySetSection";
import {
  createKeySetExpansionState,
  expandKeySet,
  formatProxyLocation,
  mcpConnectionView,
  sortKeySetsByPriority,
  syncKeySetExpansion,
  toggleKeySetExpanded,
} from "./mcp-status";
import { useKeySetsResponse } from "./queries";

const providerLabels = { elevenlabs: "ElevenLabs" } as const;

type AntidebotStatus = { configured: boolean; vncAvailable: boolean };
type SavedNotice = { kind: "mcp_proxy_warning"; name: string; message: string };

export function AdminKeySets() {
  const keySetsQuery = useKeySetsResponse();
  const search = useSearch();
  const targetSetId = new URLSearchParams(search).get("set");
  const [editing, setEditing] = useState<AdminKeySet | "new" | null>(null);
  const [notice, setNotice] = useState<SavedNotice | null>(null);

  const sets = keySetsQuery.data?.keySets ?? [];
  const antidebot: AntidebotStatus = keySetsQuery.data?.antidebot ?? { configured: false, vncAvailable: false };
  const live = sortKeySetsByPriority(sets.filter((s) => !s.archived));
  const archived = sets.filter((s) => s.archived);
  const targetInArchived = Boolean(targetSetId && archived.some((s) => s.id === targetSetId));

  const [expansion, setExpansion] = useState(() =>
    syncKeySetExpansion(createKeySetExpansionState(), sets, targetSetId),
  );

  useEffect(() => {
    setExpansion((cur) => syncKeySetExpansion(cur, sets, targetSetId));
  }, [sets, targetSetId]);

  const handleToggle = (id: string) => setExpansion((cur) => toggleKeySetExpanded(cur, id));
  const handleCreated = (id: string) => setExpansion((cur) => expandKeySet(cur, id));

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-xl font-semibold">Наборы MCP</h1>
        <Button variant="primary" onClick={() => setEditing("new")} data-testid="admin-new-key-set">Новый набор</Button>
      </div>
      <p className="m-0 max-w-[60ch] text-sm text-[var(--yk-muted)]">
        Набор — это MCP-подключение ElevenLabs, на котором работают генерации клиентов. Клиенту привязывается один набор. Токены хранятся зашифрованными и обратно не показываются.
      </p>

      {notice?.kind === "mcp_proxy_warning" && (
        <Banner tone="danger" title={`Набор «${notice.name}» создан, но прокси не прошёл проверку`} data-testid="admin-mcp-proxy-warning">
          <div className="flex flex-col gap-2">
            <span>{notice.message}. Укажите другой прокси на Шаге 1 в карточке набора.</span>
            <div><Button variant="link" size="sm" onClick={() => setNotice(null)}>Понятно</Button></div>
          </div>
        </Banner>
      )}

      {keySetsQuery.isPending ? (
        <Skeleton label="Загружаем наборы" />
      ) : keySetsQuery.error ? (
        <QueryLoadError title="Наборы не загрузились" message={keySetsQuery.error.message} loading={keySetsQuery.isFetching} onRetry={() => void keySetsQuery.refetch()} />
      ) : live.length === 0 ? (
        <EmptyState title="Наборов пока нет" description="Создайте набор с подключением ElevenLabs через онлайн-браузер и MCP, затем привяжите к нему клиентов" />
      ) : (
        <div className="flex flex-col gap-2">
          {live.map((set) => (
            <KeySetCard
              key={set.id}
              keySet={set}
              antidebot={antidebot}
              expanded={expansion.expandedIds.has(set.id)}
              highlighted={set.id === targetSetId}
              onToggle={() => handleToggle(set.id)}
              onEdit={() => setEditing(set)}
            />
          ))}
        </div>
      )}

      {archived.length > 0 && (
        <details open={targetInArchived || undefined} className="rounded-lg border border-[var(--yk-border)] p-3" aria-label="Архив наборов">
          <summary className="cursor-pointer select-none text-sm font-semibold">
            В архиве ({archived.length})
          </summary>
          <div className="mt-3 flex flex-col gap-2">
            <p className="m-0 text-sm text-[var(--yk-muted)]">
              Удалены, но их начатые генерации ещё доводятся. Менять и привязывать к ним клиентов нельзя.
            </p>
            {archived.map((set) => (
              <KeySetCard
                key={set.id}
                keySet={set}
                antidebot={antidebot}
                expanded={expansion.expandedIds.has(set.id)}
                highlighted={set.id === targetSetId}
                onToggle={() => handleToggle(set.id)}
                onEdit={() => undefined}
              />
            ))}
          </div>
        </details>
      )}

      {editing && (
        <KeySetDialog
          keySet={editing === "new" ? null : editing}
          antidebot={antidebot}
          onClose={() => setEditing(null)}
          onSaved={setNotice}
          onCreated={handleCreated}
        />
      )}
    </>
  );
}

function KeySetCard({
  keySet, antidebot, expanded, highlighted, onToggle, onEdit,
}: {
  keySet: AdminKeySet;
  antidebot: AntidebotStatus;
  expanded: boolean;
  highlighted: boolean;
  onToggle(): void;
  onEdit(): void;
}) {
  const refresh = useAdminRefresh();
  const cardRef = useRef<HTMLElement | null>(null);
  const panelId = useId();
  const checkSignature = `${keySet.updatedAt}|${keySet.elevenlabsMcpProfileId ?? ""}|${keySet.elevenlabsMcpLastStatus ?? ""}`;
  const [checkState, setCheckState] = useState<{ signature: string; result: KeyCheckResponse } | null>(null);
  const [confirming, setConfirming] = useState<"disable" | "delete" | null>(null);
  const [hasOpened, setHasOpened] = useState(expanded);
  if (expanded && !hasOpened) setHasOpened(true);
  const mcpState = mcpConnectionView(keySet, false);

  useEffect(() => {
    if (!highlighted) return;
    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlighted]);

  const check = useMutation({
    mutationFn: () => checkKeySet(keySet.id),
    onMutate: () => setCheckState(null),
    onSuccess: (result) => {
      setCheckState({ signature: checkSignature, result });
      refresh();
    },
  });
  const toggle = useMutation({ mutationFn: (enabled: boolean) => updateKeySet(keySet.id, { enabled }), onSuccess: () => { setConfirming(null); refresh(); } });
  const remove = useMutation({ mutationFn: () => deleteKeySet(keySet.id), onSuccess: () => { setConfirming(null); refresh(); } });

  const checkResult = checkState?.signature === checkSignature ? checkState.result : null;
  const maxUsers = keySet.elevenlabsMcpMaxUsers;
  const proxyLocation = formatProxyLocation(keySet.elevenlabsMcpProxyExitIp, keySet.elevenlabsMcpProxyCountry);

  const statusNode = keySet.archived ? (
    <Chip tone="neutral">В архиве</Chip>
  ) : (
    <span className="flex flex-wrap items-center gap-1.5">
      <Chip tone={mcpState.tone}>{mcpState.label}</Chip>
      {!keySet.enabled && <Chip tone="danger">Выключен</Chip>}
    </span>
  );

  return (
    <section
      ref={cardRef}
      data-testid="admin-key-set"
      className={`overflow-hidden rounded-[var(--yk-radius-lg)] border bg-[var(--yk-surface)] ${
        highlighted
          ? "border-[var(--yk-accent)] ring-2 ring-[var(--yk-accent)] ring-offset-2 ring-offset-[var(--yk-bg)]"
          : "border-[var(--yk-border)]"
      }`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={onToggle}
        data-testid="admin-key-set-toggle"
        className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-x-3 gap-y-2 border-0 bg-transparent px-4 py-3 text-left transition-colors hover:bg-[var(--yk-surface-2)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--yk-accent)]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <Icon
            icon={CaretDownIcon}
            size={16}
            className={`shrink-0 text-[var(--yk-muted)] transition-transform duration-150 ${expanded ? "rotate-0" : "-rotate-90"}`}
          />
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span className="break-words text-sm font-semibold text-[var(--yk-text)]">{keySet.name}</span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-normal text-[var(--yk-muted)]">
              {proxyLocation && (
                <>
                  <span className="font-mono">{proxyLocation}</span>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <span className="tabular-nums">
                {maxUsers === null ? `Мест занято: ${keySet.users} · без лимита` : `Мест: ${keySet.users} из ${maxUsers}`}
              </span>
            </span>
          </span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center gap-1.5">{statusNode}</span>
      </button>

      {hasOpened && (
        <div
          id={panelId}
          hidden={!expanded}
          aria-hidden={!expanded}
          className={expanded ? "flex flex-col gap-3 border-t border-[var(--yk-border)] px-4 pb-4 pt-3.5" : "hidden"}
          data-testid="admin-key-set-body"
        >
          {keySet.note && <p className="m-0 whitespace-pre-wrap break-words text-sm">{keySet.note}</p>}

          {keySet.keyUnreadable && !keySet.archived && (
            <Banner tone="danger" title="Токен не читается" data-testid="admin-key-unreadable">
              Сохранённый токен набора не удалось расшифровать. Нажмите «Восстановить подключение» ниже.
            </Banner>
          )}

          <McpKeySetSection keySet={keySet} antidebot={antidebot} />
          <KeySetBoundUsersTable keySet={keySet} />

          {!keySet.archived && (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={onEdit}>Править</Button>
              <Button variant="outline" size="sm" loading={check.isPending} onClick={() => check.mutate()}>Проверить подключение</Button>
              <Button
                variant="outline"
                size="sm"
                loading={toggle.isPending && !confirming}
                onClick={() => (keySet.enabled && keySet.users > 0 ? setConfirming("disable") : toggle.mutate(!keySet.enabled))}
              >
                {keySet.enabled ? "Выключить" : "Включить"}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setConfirming("delete")}>Удалить</Button>
            </div>
          )}

          <ErrorBanner error={check.error} />
          {!confirming && <ErrorBanner error={toggle.error} />}
          {checkResult && (checkResult.ok ? (
            <Banner role="status">Подключение работает</Banner>
          ) : (
            <Banner tone="danger" title="С подключением проблема">
              <ul className="m-0 pl-4">
                {checkResult.problems.map((p) => <li key={p.provider}>{providerLabels[p.provider]}: {p.message}</li>)}
              </ul>
            </Banner>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={confirming === "disable"}
        title="Выключить набор?"
        eyebrow="Выключение"
        confirmLabel="Выключить"
        tone="danger"
        loading={toggle.isPending}
        onClose={() => { setConfirming(null); toggle.reset(); }}
        onConfirm={() => toggle.mutate(false)}
      >
        <p className="m-0">У набора клиентов: {keySet.users}. Пока он выключен, они не смогут запускать новые генерации. Уже начатые доведутся. Включить набор можно в любой момент.</p>
        <ErrorBanner error={toggle.error} />
      </ConfirmDialog>

      <Dialog
        open={confirming === "delete"}
        onClose={() => { setConfirming(null); remove.reset(); }}
        title="Удалить набор?"
        eyebrow="Удаление"
        actions={
          keySet.users > 0 ? (
            <Button variant="outline" onClick={() => { setConfirming(null); remove.reset(); }}>Понятно</Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => { setConfirming(null); remove.reset(); }}>Отмена</Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>Удалить</Button>
            </>
          )
        }
      >
        <div className="flex flex-col gap-2 text-sm">
          {keySet.users > 0 ? (
            <p className="m-0">
              К набору привязаны клиенты ({keySet.users}). Сначала отвяжите клиентов в карточке набора выше — после этого набор можно будет удалить.
            </p>
          ) : (
            <p className="m-0">
              Если по набору не было генераций, он удалится совсем. Если были, уйдёт в архив: новые запуски закроются, а начатые доведутся его подключением.
            </p>
          )}
          <ErrorBanner error={remove.error} />
        </div>
      </Dialog>
    </section>
  );
}

type McpMaxUsersOption = "1" | "2" | "unlimited";

type FormState = {
  name: string; note: string; enabled: boolean; mcpMaxUsers: McpMaxUsersOption;
  initialProxy: string; initialProxyProtocol: ProxyProtocol;
};

function KeySetDialog({ keySet, antidebot, onClose, onSaved, onCreated }: {
  keySet: AdminKeySet | null;
  antidebot: AntidebotStatus;
  onClose(): void;
  onSaved(notice: SavedNotice | null): void;
  onCreated(id: string): void;
}) {
  const refresh = useAdminRefresh();
  const [form, setForm] = useState<FormState>({
    name: keySet?.name ?? "", note: keySet?.note ?? "", enabled: keySet?.enabled ?? true,
    mcpMaxUsers: keySet ? (keySet.elevenlabsMcpMaxUsers === null ? "unlimited" : keySet.elevenlabsMcpMaxUsers === 1 ? "1" : "2") : "2",
    initialProxy: "", initialProxyProtocol: "auto",
  });
  const [showErrors, setShowErrors] = useState(false);
  const patch = (changes: Partial<FormState>) => setForm((cur) => ({ ...cur, ...changes }));

  const save = useMutation({
    mutationFn: async (): Promise<{ response: KeySetResponse; proxyWarning?: string }> => {
      const payload: UpdateKeySetBody = {
        name: form.name.trim(),
        note: form.note,
        enabled: form.enabled,
        ...(form.mcpMaxUsers !== "unlimited" ? { elevenlabsMcpMaxUsers: form.mcpMaxUsers === "1" ? 1 : 2 } : {}),
      };
      if (keySet) return { response: await updateKeySet(keySet.id, payload) };
      const created = await createKeySet(payload as CreateKeySetBody);
      if (form.initialProxy.trim() && antidebot.configured) {
        try {
          const profileRes = await createAntidebotProfile(created.keySet.id, { proxy: form.initialProxy.trim(), protocol: form.initialProxyProtocol });
          return { response: { ...created, keySet: profileRes.keySet } };
        } catch (error) {
          return { response: created, proxyWarning: error instanceof Error ? error.message : "Не удалось проверить прокси" };
        }
      }
      return { response: created };
    },
    onSuccess: ({ response, proxyWarning }) => {
      if (!keySet) onCreated(response.keySet.id);
      refresh();
      if (proxyWarning) onSaved({ kind: "mcp_proxy_warning", name: response.keySet.name, message: proxyWarning });
      else onSaved(null);
      onClose();
    },
  });

  const nameMissing = !form.name.trim();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    setShowErrors(true);
    if (!nameMissing) save.mutate();
  };

  return (
    <Dialog open onClose={onClose} title={keySet ? "Правка набора" : "Новый набор MCP"} actions={
      <>
        <Button variant="outline" onClick={onClose}>Отмена</Button>
        <Button variant="primary" type="submit" form="key-set-form" loading={save.isPending}>{keySet ? "Сохранить" : "Создать"}</Button>
      </>
    }>
      <form id="key-set-form" className="flex flex-col gap-4" onSubmit={submit} noValidate data-testid="admin-key-set-form">
        <TextField label="Название" value={form.name} onChange={(e) => patch({ name: e.target.value })} error={showErrors && nameMissing ? "Нужно название" : undefined} data-autofocus />
        <Textarea label="Заметка" hint="Необязательно: для чего набор. Клиенту не видна" value={form.note} onChange={(e) => patch({ note: e.target.value })} maxLength={2000} />
        <Switch checked={form.enabled} onCheckedChange={(enabled) => patch({ enabled })}>Набор включён</Switch>

        <fieldset className="m-0 flex flex-col gap-3 rounded border border-[var(--yk-border)] p-3" data-testid="key-set-mcp-fields">
          <legend className="px-1 text-sm font-semibold">Онлайн-браузер и MCP</legend>
          {!antidebot.configured && (
            <Banner tone="neutral" title="Онлайн-браузер ещё не настроен" data-testid="key-set-antidebot-hint">
              Задайте переменные ANTIDEBOT_BASE_URL и ANTIDEBOT_API_TOKEN на сервере. Набор можно создать уже сейчас, а прокси и браузер подключить позже.
            </Banner>
          )}
          <Select label="Лимит мест" hint="Сколько клиентов можно привязать к этому набору MCP (для пары запросы идут по очереди)"
            value={form.mcpMaxUsers} onChange={(e) => patch({ mcpMaxUsers: e.target.value === "1" ? "1" : e.target.value === "unlimited" ? "unlimited" : "2" })}>
            {keySet?.elevenlabsMcpMaxUsers === null && <option value="unlimited">Без лимита</option>}
            <option value="2">2 места (по умолчанию)</option>
            <option value="1">1 место</option>
          </Select>
          {!keySet && (
            <ProxyFields
              label="Прокси (необязательно)"
              hint="Формат: ip:порт:логин:пароль, socks5://... или http://... Можно пропустить и задать на Шаге 1 в карточке набора"
              protocolLabel="Протокол прокси"
              proxy={form.initialProxy}
              onProxy={(initialProxy) => patch({ initialProxy })}
              protocol={form.initialProxyProtocol}
              onProtocol={(initialProxyProtocol) => patch({ initialProxyProtocol })}
              disabled={!antidebot.configured}
              showProtocol={form.initialProxy.trim() !== ""}
            />
          )}
        </fieldset>

        <p className="m-0 text-xs text-[var(--yk-muted)]" data-testid="key-set-mcp-models-note">
          Клиентам открыты все поддерживаемые модели картинок и видео ElevenLabs.
        </p>

        {save.error && <Banner tone="danger" title="Не удалось сохранить">{save.error.message}</Banner>}
      </form>
    </Dialog>
  );
}
