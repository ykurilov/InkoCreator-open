import { keepPreviousData, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { Banner, Button, Chip, EmptyState, SearchField, Select, Skeleton, Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow } from "@ykurilov/ds-react";
import type { AdminUser, ListUsersResponse } from "@shared/api/admin";
import { accessFilterSchema, USERS_LIST_LIMIT, userSortSchema, type AccessFilter, type UsersFilter, type UserSort } from "@shared/api/admin-reports";
import { ApiRequestError } from "@/lib/api";
import { adminKeys, getUser, listUsers, usersCsvUrl, usersSearch } from "./admin-api";
import { QueryLoadError } from "./admin-ui";
import { CreateClientDialog } from "./CreateClientDialog";
import { creditRateText } from "./markup";
import { currencySymbol, displayCredits } from "@shared/credit-display";
import { clientStatus, formatCredits, formatDate, formatDay, formatExpiringSummary } from "./format";
import { useKeySets } from "./queries";
import { UserDetails } from "./UserDetails";

const SEARCH_DELAY_MS = 250;
const ACCESS_OPTIONS: { value: AccessFilter; label: string }[] = [
  { value: "active", label: "Активен" },
  { value: "expired", label: "Доступ истёк" },
  { value: "invited", label: "Без пароля" },
  { value: "blocked", label: "Заблокирован" },
];
const SORTS: { value: UserSort; label: string }[] = [
  { value: "created_desc", label: "Сначала новые" },
  { value: "created_asc", label: "Сначала старые" },
  { value: "seen_desc", label: "По последнему входу" },
  { value: "balance_desc", label: "Больше всех кредитов" },
  { value: "balance_asc", label: "Меньше всех кредитов" },
  { value: "email_asc", label: "По почте (А–Я)" },
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Filters = Omit<UsersFilter, "query">;

function parseSearchState(searchStr: string): { query: string; filters: Filters; page: number } {
  const params = new URLSearchParams(searchStr);
  const query = params.get("query")?.trim() ?? "";
  const access = accessFilterSchema.safeParse(params.get("access") ?? "").data;
  const rawRole = params.get("role");
  const role = rawRole === "admin" || rawRole === "user" ? rawRole : undefined;
  const rawKeySet = params.get("keySetId");
  const keySetId = rawKeySet === "none" || (rawKeySet && UUID_RE.test(rawKeySet)) ? rawKeySet : undefined;
  const sort = userSortSchema.safeParse(params.get("sort") ?? "").data ?? "created_desc";
  const rawPage = Number(params.get("page"));
  const rawOffset = Number(params.get("offset"));
  const page = Number.isInteger(rawPage) && rawPage >= 1
    ? rawPage
    : Number.isInteger(rawOffset) && rawOffset >= 0
      ? Math.floor(rawOffset / USERS_LIST_LIMIT) + 1
      : 1;
  return { query, filters: { access, role, keySetId, sort }, page };
}

function findCachedUser(queryClient: QueryClient, userId: string): AdminUser | undefined {
  const direct = queryClient.getQueryData<AdminUser>(adminKeys.user(userId));
  if (direct) return direct;
  const lists = queryClient.getQueriesData<ListUsersResponse>({ queryKey: ["admin", "users"] });
  for (const [, data] of lists) {
    const match = data?.users.find((u) => u.id === userId);
    if (match) return match;
  }
  return undefined;
}

function usersCountText(total: number, shown: number, offset: number, limit: number, updating: boolean): string {
  const base =
    (total > limit || offset > 0) && shown > 0
      ? `Показаны ${formatCredits(offset + 1)}–${formatCredits(offset + shown)} из ${formatCredits(total)}`
      : `Найдено: ${formatCredits(total)}`;
  return updating ? `${base} · Обновляем…` : base;
}

function useDebounced(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function UserDetailsLoader({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const userQuery = useQuery({
    queryKey: adminKeys.user(userId),
    queryFn: () => getUser(userId),
    initialData: () => findCachedUser(queryClient, userId),
    initialDataUpdatedAt: 0,
  });

  if (userQuery.isPending) {
    return <Skeleton label="Загружаем клиента" />;
  }

  const errorStatus = userQuery.error instanceof ApiRequestError ? userQuery.error.status : null;
  const fatalError = errorStatus === 404 || errorStatus === 401 || errorStatus === 403;

  if (userQuery.error && (!userQuery.data || fatalError)) {
    if (errorStatus === 404) {
      return (
        <EmptyState
          title="Клиент не найден"
          description="Возможно, ссылка устарела или такого клиента нет"
          actions={<Link href="/admin" className="text-sm font-medium text-[var(--yk-accent)] no-underline hover:underline">← Все клиенты</Link>}
        />
      );
    }
    return (
      <QueryLoadError
        title="Клиент не загрузился"
        message={userQuery.error.message}
        loading={userQuery.isFetching}
        onRetry={() => void userQuery.refetch()}
      />
    );
  }

  if (!userQuery.data) return null;
  return (
    <>
      {userQuery.error && (
        <Banner tone="danger" title="Не удалось обновить данные клиента" data-testid="admin-user-refresh-error">
          {userQuery.error.message}{" "}
          <Button variant="link" size="sm" loading={userQuery.isFetching} onClick={() => void userQuery.refetch()}>
            Повторить
          </Button>
        </Banner>
      )}
      <UserDetails key={userQuery.data.id} user={userQuery.data} />
    </>
  );
}

export function AdminClients({ userId }: { userId?: string } = {}) {
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const searchString = useSearch();
  const initial = parseSearchState(searchString);
  const [search, setSearch] = useState(initial.query);
  const query = useDebounced(search.trim(), SEARCH_DELAY_MS);
  const [filters, setFilters] = useState<Filters>(initial.filters);
  const [page, setPage] = useState(initial.page);
  const [creating, setCreating] = useState(false);
  const lastWrittenSearch = useRef<string | null>(null);

  useEffect(() => {
    if (userId) return;
    const normalized = searchString ? `?${searchString}` : "";
    if (lastWrittenSearch.current === normalized) {
      lastWrittenSearch.current = null;
      return;
    }
    const parsed = parseSearchState(searchString);
    setSearch(parsed.query);
    setFilters(parsed.filters);
    setPage(parsed.page);
  }, [searchString, userId]);

  const filter: UsersFilter = { ...filters, query };
  const offset = (page - 1) * USERS_LIST_LIMIT;

  useEffect(() => {
    if (userId) return;
    if (typeof window === "undefined" || window.location.pathname !== "/admin") return;
    const nextSearch = usersSearch(filter, { page });
    if (window.location.search !== nextSearch) {
      lastWrittenSearch.current = nextSearch;
      window.history.replaceState(null, "", `/admin${nextSearch}`);
    }
  }, [userId, filter.query, filter.access, filter.role, filter.keySetId, filter.sort, page]);

  const keySets = useKeySets();
  const usersQuery = useQuery({
    queryKey: adminKeys.users(filter, offset),
    queryFn: () => listUsers(filter, offset),
    placeholderData: keepPreviousData,
    enabled: !userId,
  });
  const users = usersQuery.data?.users ?? [];
  const totalPages = usersQuery.data
    ? Math.max(1, Math.ceil(usersQuery.data.total / Math.max(1, usersQuery.data.limit)))
    : 1;
  const shownOffset = usersQuery.data?.offset ?? 0;
  const shownLimit = Math.max(1, usersQuery.data?.limit ?? USERS_LIST_LIMIT);
  const offsetMismatch = Boolean(
    usersQuery.data && !usersQuery.isPlaceholderData && usersQuery.data.offset !== offset,
  );
  const shownPage = Math.floor(shownOffset / shownLimit) + 1;
  const displayedPage = offsetMismatch ? shownPage : page;
  const liveKeySets = (keySets.data ?? []).filter((s) => !s.archived);

  useEffect(() => {
    if (userId || !usersQuery.data || usersQuery.isPlaceholderData) return;
    if (page > totalPages) setPage(totalPages);
  }, [userId, usersQuery.data, usersQuery.isPlaceholderData, page, totalPages]);

  const keySetLabel = (id: string | null): { text: string; muted: boolean } => {
    if (!id) return { text: "Нет набора", muted: true };
    if (keySets.isPending) return { text: "…", muted: true };
    if (keySets.isError) return { text: "Не загрузились", muted: true };
    const found = keySets.data?.find((s) => s.id === id);
    return found ? { text: found.name, muted: false } : { text: "Набор удалён", muted: true };
  };

  const setFilter = <K extends keyof Filters>(key: K, value: Filters[K] | "") => {
    setFilters((cur) => ({ ...cur, [key]: value === "" ? undefined : value }));
    setPage(1);
  };

  const hasActiveFilters = Boolean(
    search.trim() || filters.access || filters.keySetId || filters.role || (filters.sort && filters.sort !== "created_desc"),
  );
  const filtered = Boolean(query || filters.access || filters.keySetId || filters.role);

  const resetFilters = () => {
    setSearch("");
    setFilters({ sort: "created_desc" });
    setPage(1);
  };

  const now = new Date();

  const createDialog = (
    <CreateClientDialog
      open={creating}
      onClose={() => setCreating(false)}
      onCreated={(user) => {
        queryClient.setQueryData(adminKeys.user(user.id), user);
        setSearch("");
        setPage(1);
      }}
    />
  );

  if (userId) {
    return (
      <>
        {createDialog}
        <div>
          <Link
            href="/admin"
            className="inline-flex items-center gap-1 text-sm font-medium text-[var(--yk-accent)] no-underline hover:underline"
            data-testid="admin-clients-back"
          >
            ← Все клиенты
          </Link>
        </div>
        <UserDetailsLoader userId={userId} />
      </>
    );
  }

  const handleRowClick = (e: MouseEvent<HTMLTableRowElement>, id: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if ((e.target as HTMLElement).closest("a,button,input,select,textarea")) return;
    navigate(`/admin/users/${id}`);
  };

  return (
    <>
      {createDialog}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-xl font-semibold">Клиенты</h1>
        <Button variant="primary" onClick={() => setCreating(true)} data-testid="admin-new-client">Новый клиент</Button>
      </div>

      <SearchField
        aria-label="Поиск по почте и имени"
        placeholder="Поиск по почте и имени"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(1);
        }}
        onClear={() => {
          setSearch("");
          setPage(1);
        }}
        kbd={null}
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 [&>*]:min-w-0" data-testid="admin-user-filters">
        <Select
          label="Доступ"
          value={filters.access ?? ""}
          onChange={(e) => setFilter("access", accessFilterSchema.safeParse(e.target.value).data ?? "")}
        >
          <option value="">Все</option>
          {ACCESS_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </Select>

        <Select
          label="Набор MCP"
          value={filters.keySetId ?? ""}
          onChange={(e) => setFilter("keySetId", e.target.value === "none" || UUID_RE.test(e.target.value) ? e.target.value : "")}
        >
          <option value="">Все</option>
          <option value="none">Без набора</option>
          {liveKeySets.map((set) => (
            <option key={set.id} value={set.id}>{set.name}</option>
          ))}
        </Select>

        <Select
          label="Порядок"
          value={filters.sort ?? "created_desc"}
          onChange={(e) => setFilter("sort", userSortSchema.safeParse(e.target.value).data ?? "created_desc")}
        >
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>{s.label}</option>
          ))}
        </Select>

        <div className="flex items-end">
          {hasActiveFilters && (
            <Button type="button" variant="outline" size="sm" onClick={resetFilters}>
              Сбросить фильтры
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-sm text-[var(--yk-muted)]" data-testid="admin-users-count" aria-live="polite">
          {usersQuery.data
            ? usersCountText(
                usersQuery.data.total,
                usersQuery.data.users.length,
                shownOffset,
                usersQuery.data.limit,
                usersQuery.isPlaceholderData,
              )
            : "\u00a0"}
        </p>
        <Button variant="outline" size="sm" href={usersCsvUrl({ ...filters, query: search.trim() })} download data-testid="admin-users-csv">Скачать CSV</Button>
      </div>

      {usersQuery.error && (
        <QueryLoadError
          title="Список не загрузился"
          message={usersQuery.error.message}
          loading={usersQuery.isFetching}
          onRetry={() => void usersQuery.refetch()}
        />
      )}

      <div className={`min-w-0 transition-opacity ${usersQuery.isPlaceholderData ? "opacity-60" : ""}`}>
        {usersQuery.isPending ? (
          <Skeleton label="Загружаем клиентов" />
        ) : !usersQuery.data ? null : users.length === 0 ? (
          <EmptyState
            title={page > 1 && usersQuery.data.total > 0 ? "На этой странице никого нет" : filtered ? "Никого не нашли" : "Клиентов пока нет"}
            description={page > 1 && usersQuery.data.total > 0 ? "Вернитесь на первую страницу списка" : filtered ? "Измените поиск или фильтры" : "Нажмите «Новый клиент», чтобы завести первого"}
            actions={
              page > 1 && usersQuery.data.total > 0 ? (
                <Button type="button" variant="outline" size="sm" onClick={() => setPage(1)}>На первую страницу</Button>
              ) : hasActiveFilters ? (
                <Button type="button" variant="outline" size="sm" onClick={resetFilters}>Сбросить фильтры</Button>
              ) : undefined
            }
          />
        ) : (
          <Table aria-label="Клиенты">
            <TableHead>
              <TableRow>
                <TableHeaderCell>Клиент</TableHeaderCell>
                <TableHeaderCell className="hidden md:table-cell">Статус</TableHeaderCell>
                <TableHeaderCell className="hidden lg:table-cell">Набор MCP</TableHeaderCell>
                <TableHeaderCell className="hidden lg:table-cell">Валюта</TableHeaderCell>
                <TableHeaderCell numeric>Баланс</TableHeaderCell>
                <TableHeaderCell className="hidden md:table-cell">Доступ до</TableHeaderCell>
                <TableHeaderCell className="hidden xl:table-cell">Последний вход</TableHeaderCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {users.map((user) => {
                const status = clientStatus(user, now);
                const setView = keySetLabel(user.keySetId);
                const expiring = formatExpiringSummary(user.expiring.amount, user.expiring.expiresAt);
                const lastSeen = user.lastSeenAt ? formatDay(user.lastSeenAt) : "Не заходил";
                return (
                  <TableRow
                    key={user.id}
                    onClick={(e) => handleRowClick(e, user.id)}
                    data-testid="admin-user-row"
                    style={{ cursor: "pointer" }}
                  >
                    <TableCell strong>
                      <Link
                        href={`/admin/users/${user.id}`}
                        className="inline-block break-words text-left font-medium text-[var(--yk-accent)] no-underline hover:underline"
                      >
                        {user.email}
                      </Link>
                      {user.name && <span className="block break-words text-xs font-normal opacity-70">{user.name}</span>}
                      {user.role === "admin" && <span className="block text-xs font-normal opacity-70">Админ</span>}
                      <span className="mt-1 block md:hidden"><Chip tone={status.tone}>{status.label}</Chip></span>
                      <span className="mt-1 block text-xs font-normal opacity-70 lg:hidden">
                        {setView.text} · {user.creditCurrency ? displayCredits(user.balance, user) : "Кредиты"} · доступ {user.accessUntil ? `до ${formatDate(user.accessUntil)}` : "бессрочно"} · вход: {lastSeen}
                      </span>
                      <span className="hidden text-xs font-normal opacity-70 lg:block xl:hidden">
                        Последний вход: {lastSeen}
                      </span>
                    </TableCell>
                    <TableCell className="hidden md:table-cell"><Chip tone={status.tone}>{status.label}</Chip></TableCell>
                    <TableCell className="hidden lg:table-cell">
                      {setView.muted ? <span className="opacity-70">{setView.text}</span> : setView.text}
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      {user.creditCurrency ? `${creditRateText(user.creditScale)} кр. за 1 ${currencySymbol(user.creditCurrency)}` : "Кредиты"}
                    </TableCell>
                    <TableCell numeric>
                      {formatCredits(user.balance)}
                      {expiring && (
                        <span className="ml-auto block max-w-[11rem] whitespace-normal text-xs font-normal opacity-70">
                          {expiring}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="hidden md:table-cell">{user.accessUntil ? formatDate(user.accessUntil) : "Бессрочно"}</TableCell>
                    <TableCell className="hidden xl:table-cell">
                      <span className={user.lastSeenAt ? undefined : "opacity-70"}>{lastSeen}</span>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>

      {usersQuery.data && (usersQuery.data.total > usersQuery.data.limit || page > 1) && (
        <nav className="flex flex-wrap items-center justify-between gap-2 pt-1" aria-label="Страницы списка клиентов" data-testid="admin-users-pagination">
          <span className="text-sm text-[var(--yk-muted)] tabular-nums">
            Страница {formatCredits(displayedPage)} из {formatCredits(totalPages)}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={usersQuery.isPlaceholderData || displayedPage <= 1}
              onClick={() => setPage(Math.max(1, displayedPage - 1))}
            >
              ← Назад
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={usersQuery.isPlaceholderData || displayedPage >= totalPages}
              onClick={() => {
                const next = Math.min(totalPages, displayedPage + 1);
                if (next === page) void usersQuery.refetch();
                else setPage(next);
              }}
            >
              Вперёд →
            </Button>
          </div>
        </nav>
      )}
    </>
  );
}
