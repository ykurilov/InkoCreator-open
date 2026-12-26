import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "wouter";
import {
  Banner, Button, Chip, Dialog, EmptyState, SearchField, Skeleton,
  Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow,
} from "@ykurilov/ds-react";
import type { AdminUser } from "@shared/api/admin";
import type { AdminKeySet, KeySetBoundUser, SplitCreditsResponse } from "@shared/api/key-sets";
import { ApiRequestError } from "@/lib/api";
import { adminKeys, listUsers, updateKeySet, updateUser } from "./admin-api";
import { ErrorBanner, QueryLoadError, useAdminRefresh } from "./admin-ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatCredits, formatDate, formatDay } from "./format";
import { patchKeySetInCache } from "./mcp-status";
import { useKeySets } from "./queries";
import { SplitCreditsDialog } from "./SplitCreditsDialog";

function boundUserAccessNote(user: KeySetBoundUser, nowMs: number): { label: string; tone: "danger" | "live" | "neutral" } | null {
  if (user.access === "blocked") return { label: "Заблокирован", tone: "danger" };
  if (user.accessUntil && new Date(user.accessUntil).getTime() <= nowMs) return { label: "Доступ истёк", tone: "live" };
  return user.access === "invited" ? { label: "Без пароля", tone: "neutral" } : null;
}

function SpentCell({ last30d, total }: { last30d: number; total: number }) {
  return (
    <TableCell numeric>
      <div>за 30 дн.: {formatCredits(last30d)}</div>
      <div className="text-xs font-normal text-[var(--yk-muted)]">всего: {formatCredits(total)}</div>
    </TableCell>
  );
}

export function KeySetBoundUsersTable({ keySet }: { keySet: AdminKeySet }) {
  const queryClient = useQueryClient();
  const refresh = useAdminRefresh();
  const [splitting, setSplitting] = useState(false);
  const [binding, setBinding] = useState(false);
  const [unbindTarget, setUnbindTarget] = useState<KeySetBoundUser | null>(null);
  const [splitNotice, setSplitNotice] = useState<string | null>(null);

  const boundUsers = keySet.boundUsers;
  const maxUsers = keySet.elevenlabsMcpMaxUsers;
  const canSplit = !keySet.archived && boundUsers.length === 2;
  const canBindMore = !keySet.archived && (maxUsers === null || boundUsers.length < maxUsers);
  const nowMs = Date.now();
  const sum = (fn: (u: KeySetBoundUser) => number) => boundUsers.reduce((acc, u) => acc + fn(u), 0);

  const updateLimit = useMutation({
    mutationFn: (nextMaxUsers: 1 | 2) => updateKeySet(keySet.id, { elevenlabsMcpMaxUsers: nextMaxUsers }),
    onSuccess: (res) => {
      patchKeySetInCache(queryClient, res.keySet);
      refresh();
    },
  });

  const unbindMutation = useMutation({
    mutationFn: (userId: string) => updateUser(userId, { keySetId: null }),
    onSuccess: () => {
      setUnbindTarget(null);
      refresh();
    },
  });

  const handleSplitCompleted = (res: SplitCreditsResponse) => {
    setSplitNotice(res.grants.every((i) => i.repeated)
      ? "Это начисление уже было проведено раньше — повторно кредиты не начислены."
      : `Начислено поровну: ${res.grants.map((i) => `${i.email}: +${formatCredits(i.amount)} кр. (стало ${formatCredits(i.balance)} кр.)`).join(", ")}`);
  };

  return (
    <section className="flex flex-col gap-2.5 rounded border border-[var(--yk-border)] p-3" data-testid="mcp-bound-users">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="m-0 text-sm font-semibold">
            {maxUsers === null
              ? `Клиенты и места · занято ${boundUsers.length} (без лимита)`
              : `Клиенты и места · занято ${boundUsers.length} из ${maxUsers}`}
          </h3>
          <p className="m-0 text-xs text-[var(--yk-muted)]">
            {maxUsers === null
              ? "Лимит мест для этого набора не ограничен. Запросы клиентов идут по очереди через один прокси."
              : maxUsers === 2
                ? "Для пары клиентов запросы автоматически идут по очереди через один прокси."
                : "Сейчас открыто 1 место. Если разрешить второго клиента, запросы пары пойдут по очереди."}
          </p>
        </div>

        {!keySet.archived && (
          <div className="flex flex-wrap items-center gap-1.5">
            {canBindMore && (
              <Button variant="primary" size="sm" onClick={() => setBinding(true)} data-testid="mcp-bind-user-btn">
                + Привязать клиента
              </Button>
            )}
            {maxUsers === 1 ? (
              <Button
                variant="outline"
                size="sm"
                loading={updateLimit.isPending}
                onClick={() => updateLimit.mutate(2)}
                data-testid="mcp-allow-second-client"
              >
                Разрешить второго клиента
              </Button>
            ) : maxUsers === 2 ? (
              <Button
                variant="outline"
                size="sm"
                loading={updateLimit.isPending}
                disabled={boundUsers.length > 1}
                title={boundUsers.length > 1 ? "Сначала отвяжите одного клиента" : "Ограничить набор одним клиентом"}
                onClick={() => updateLimit.mutate(1)}
                data-testid="mcp-limit-one-client"
              >
                Лимит: 1 место
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="sm"
              disabled={!canSplit}
              onClick={() => { setSplitNotice(null); setSplitting(true); }}
              data-testid="mcp-split-credits-btn"
            >
              Начислить поровну
            </Button>
          </div>
        )}
      </div>

      <ErrorBanner error={updateLimit.error} />

      {!keySet.archived && maxUsers === 2 && boundUsers.length > 1 && (
        <p className="m-0 text-xs text-[var(--yk-muted)]">Чтобы вернуть лимит «1 место», сначала отвяжите одного клиента.</p>
      )}

      {!keySet.archived && !canSplit && (
        <p className="m-0 text-xs text-[var(--yk-muted)]">
          {maxUsers !== null && maxUsers < 2
            ? "Чтобы начислить кредиты поровну на двоих, нажмите «Разрешить второго клиента» и привяжите второго клиента."
            : "Кнопка «Начислить поровну» включится, когда к набору будут привязаны ровно 2 клиента."}
        </p>
      )}
      {splitNotice && <Banner role="status" data-testid="mcp-split-credits-notice">{splitNotice}</Banner>}

      {boundUsers.length === 0 ? (
        <p className="m-0 text-sm text-[var(--yk-muted)]">
          {maxUsers === null
            ? "К этому набору пока никто не привязан. Нажмите «+ Привязать клиента» выше."
            : `К этому набору пока никто не привязан. Нажмите «+ Привязать клиента» выше, чтобы занять до ${maxUsers} ${maxUsers === 1 ? "места" : "мест"}.`}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table aria-label="Привязанные клиенты набора">
            <TableHead>
              <TableRow>
                <TableHeaderCell>Клиент</TableHeaderCell>
                <TableHeaderCell numeric>Расход нынешних клиентов на наборе</TableHeaderCell>
                <TableHeaderCell numeric>Баланс клиентов</TableHeaderCell>
                <TableHeaderCell>Доступ до</TableHeaderCell>
                {!keySet.archived && <TableHeaderCell>Действие</TableHeaderCell>}
              </TableRow>
            </TableHead>
            <TableBody>
              {boundUsers.map((user) => {
                const accessBadge = boundUserAccessNote(user, nowMs);
                return (
                  <TableRow key={user.id} data-testid="mcp-bound-user-row">
                    <TableCell strong>
                      <Link href={`/admin/users/${user.id}`} className="break-words text-inherit underline-offset-2 hover:underline">
                        {user.email}
                      </Link>
                      {user.name && <span className="block break-words text-xs font-normal text-[var(--yk-muted)]">{user.name}</span>}
                    </TableCell>
                    <SpentCell last30d={user.spentLast30Days} total={user.spentTotal} />
                    <TableCell numeric>
                      <div>{formatCredits(user.balance)}</div>
                      {user.expiringBalance > 0 && (
                        <div className="text-xs font-normal text-[var(--yk-muted)]">
                          со сроком {formatCredits(user.expiringBalance)} · ближайшее {formatDay(user.expiringSettleAt)}
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <div>{user.accessUntil ? formatDate(user.accessUntil) : "Бессрочно"}</div>
                      {accessBadge && <div className="mt-1"><Chip tone={accessBadge.tone}>{accessBadge.label}</Chip></div>}
                    </TableCell>
                    {!keySet.archived && (
                      <TableCell>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => { unbindMutation.reset(); setUnbindTarget(user); }}
                          data-testid="mcp-unbind-user-btn"
                        >
                          Отвязать
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
              <TableRow data-testid="mcp-bound-users-total">
                <TableCell strong>Итого по этому MCP</TableCell>
                <SpentCell last30d={sum((u) => u.spentLast30Days)} total={sum((u) => u.spentTotal)} />
                <TableCell numeric>{formatCredits(sum((u) => u.balance))}</TableCell>
                <TableCell>—</TableCell>
                {!keySet.archived && <TableCell>—</TableCell>}
              </TableRow>
            </TableBody>
          </Table>
        </div>
      )}

      {binding && <BindClientDialog keySet={keySet} onClose={() => setBinding(false)} />}
      {splitting && <SplitCreditsDialog keySet={keySet} onClose={() => setSplitting(false)} onCompleted={handleSplitCompleted} />}

      <ConfirmDialog
        open={Boolean(unbindTarget)}
        title="Отвязать клиента?"
        eyebrow={unbindTarget?.email}
        confirmLabel="Отвязать"
        tone="danger"
        loading={unbindMutation.isPending}
        onClose={() => { setUnbindTarget(null); unbindMutation.reset(); }}
        onConfirm={() => { if (unbindTarget) unbindMutation.mutate(unbindTarget.id); }}
      >
        <div className="flex flex-col gap-2">
          <p className="m-0">
            Клиент потеряет возможность запускать генерации, пока вы не привяжете его к другому набору. Кошелёк и работы сохранятся.
          </p>
          <ErrorBanner error={unbindMutation.error} />
        </div>
      </ConfirmDialog>
    </section>
  );
}

const SEARCH_DELAY_MS = 250;

function useDebounced(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function BindClientDialog({ keySet, onClose }: { keySet: AdminKeySet; onClose(): void }) {
  const queryClient = useQueryClient();
  const refresh = useAdminRefresh();
  const [search, setSearch] = useState("");
  const trimmed = useDebounced(search.trim(), SEARCH_DELAY_MS);

  const unboundFilter = { keySetId: "none" as const, query: trimmed || undefined };
  const allFilter = { query: trimmed || undefined };
  const unboundQuery = useQuery({
    queryKey: adminKeys.users(unboundFilter),
    queryFn: () => listUsers(unboundFilter),
  });
  const usersQuery = useQuery({
    queryKey: adminKeys.users(allFilter),
    queryFn: () => listUsers(allFilter),
  });
  const keySetsQuery = useKeySets();
  const keySetNames = new Map((keySetsQuery.data ?? []).map((set) => [set.id, set.name]));

  const bindMutation = useMutation({
    mutationFn: (user: AdminUser) => updateUser(user.id, { keySetId: keySet.id }),
    onSuccess: () => {
      refresh();
      onClose();
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: adminKeys.keySets });
        void queryClient.invalidateQueries({ queryKey: adminKeys.all });
      }
    },
  });

  const unbound = (unboundQuery.data?.users ?? []).filter((u) => u.keySetId === null);
  const onOtherSets = (usersQuery.data?.users ?? []).filter((u) => u.keySetId !== null && u.keySetId !== keySet.id);
  const unboundTotal = unboundQuery.data?.total ?? 0;
  const unboundLoaded = unboundQuery.data?.users.length ?? 0;
  const allTotal = usersQuery.data?.total ?? 0;
  const allLoaded = usersQuery.data?.users.length ?? 0;
  const unboundTruncated = unboundTotal > unboundLoaded;
  const allTruncated = allTotal > allLoaded;
  const showSeparateAllTruncated =
    allTruncated && !(unboundTruncated && allTotal === unboundTotal && allLoaded === unboundLoaded);
  const truncationHint = (shown: number, total: number) =>
    `Показаны первые ${formatCredits(shown)} из ${formatCredits(total)} — введите почту или имя для поиска остальных`;

  const isPending = unboundQuery.isPending || usersQuery.isPending;
  const loadError = unboundQuery.error ?? usersQuery.error;
  const isFetching = unboundQuery.isFetching || usersQuery.isFetching;
  const retryLoad = () => {
    if (unboundQuery.error) void unboundQuery.refetch();
    if (usersQuery.error) void usersQuery.refetch();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Привязать клиента"
      eyebrow={keySet.name}
      actions={<Button variant="outline" onClick={onClose}>Закрыть</Button>}
    >
      <div className="flex flex-col gap-3" data-testid="mcp-bind-user-dialog">
        <SearchField
          aria-label="Поиск клиента по почте и имени"
          placeholder="Поиск по почте и имени"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onClear={() => setSearch("")}
          kbd={null}
          data-autofocus
        />

        <ErrorBanner error={bindMutation.error} />

        {isPending ? (
          <Skeleton label="Загружаем клиентов" />
        ) : loadError ? (
          <QueryLoadError
            title="Клиенты не загрузились"
            message={loadError.message}
            loading={isFetching}
            onRetry={retryLoad}
          />
        ) : unbound.length === 0 && onOtherSets.length === 0 ? (
          <EmptyState
            title={
              trimmed
                ? allTruncated
                  ? "На первой странице все совпадения уже в этом наборе — уточните почту или имя"
                  : "Никого не нашли"
                : unboundTotal === 0
                  ? "Свободных клиентов нет"
                  : "Клиенты не поместились на страницу"
            }
            description={
              trimmed
                ? allTruncated
                  ? truncationHint(allLoaded, allTotal)
                  : "Попробуйте другой запрос по почте или имени"
                : unboundTotal > 0
                  ? truncationHint(unboundLoaded, unboundTotal)
                  : allTruncated
                    ? truncationHint(allLoaded, allTotal)
                    : "Все подходящие клиенты уже привязаны к этому набору"
            }
          />
        ) : (
          <div className="flex max-h-[52vh] flex-col gap-3 overflow-y-auto pr-0.5">
            {unbound.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-semibold uppercase tracking-wide text-[var(--yk-muted)]">Без набора</div>
                {unbound.map((user) => (
                  <ClientCandidateRow
                    key={user.id}
                    user={user}
                    disabled={bindMutation.isPending}
                    loading={bindMutation.isPending && bindMutation.variables?.id === user.id}
                    onSelect={() => bindMutation.mutate(user)}
                  />
                ))}
                {unboundTruncated && (
                  <p className="m-0 text-xs text-[var(--yk-muted)]" data-testid="mcp-bind-unbound-truncated">
                    {truncationHint(unboundLoaded, unboundTotal)}
                  </p>
                )}
              </div>
            )}

            {onOtherSets.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-semibold uppercase tracking-wide text-[var(--yk-muted)]">На других наборах</div>
                {onOtherSets.map((user) => (
                  <ClientCandidateRow
                    key={user.id}
                    user={user}
                    currentSetName={user.keySetId ? keySetNames.get(user.keySetId) ?? "Другой набор" : undefined}
                    disabled={bindMutation.isPending}
                    loading={bindMutation.isPending && bindMutation.variables?.id === user.id}
                    onSelect={() => bindMutation.mutate(user)}
                  />
                ))}
              </div>
            )}

            {showSeparateAllTruncated && (
              <p className="m-0 text-xs text-[var(--yk-muted)]" data-testid="mcp-bind-all-truncated">
                {truncationHint(allLoaded, allTotal)}
              </p>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function ClientCandidateRow({
  user, currentSetName, disabled, loading, onSelect,
}: {
  user: AdminUser; currentSetName?: string; disabled: boolean; loading: boolean; onSelect(): void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onSelect}
      className="flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--yk-border)] bg-[var(--yk-surface)] px-3 py-2 text-left transition hover:bg-[var(--yk-surface-2)] disabled:opacity-60"
      data-testid="mcp-bind-user-option"
    >
      <div className="min-w-0 flex-1">
        <div className="break-words text-sm font-medium text-[var(--yk-ink)]">{user.email}</div>
        {user.name && <div className="break-words text-xs text-[var(--yk-muted)]">{user.name}</div>}
        {currentSetName && (
          <div className="mt-0.5 text-xs text-[var(--yk-muted)]">
            Сейчас: {currentSetName} · Перенесётся сюда; кошелёк останется у клиента
          </div>
        )}
      </div>
      <span className="shrink-0 text-xs font-medium text-[var(--yk-accent)]">
        {loading ? "Привязываем…" : currentSetName ? "Перенести" : "Привязать"}
      </span>
    </button>
  );
}
