import { useMemo, useState, type FormEvent } from "react";
import { ArrowSquareOutIcon, LinkBreakIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, EmptyState, Icon, SearchField, SegmentedControl, Skeleton, TextField, useToast } from "@ykurilov/ds-react";
import { Link } from "wouter";
import { SHARE_PATH_PREFIX, shareTokenOf, type AdminShare, type AdminShareList } from "@shared/api/shares";
import { QueryLoadError } from "@/features/admin/admin-ui";
import { ConfirmDialog } from "@/features/admin/ConfirmDialog";
import { CopyButton } from "@/features/admin/CopyButton";
import { formatDate } from "@/features/admin/format";
import { api, ApiRequestError } from "@/lib/api";
import "./share.css";

const adminSharesKey = ["admin", "shares"] as const;
const BAD_LINK = "Вставьте ссылку вида https://<адрес студии>/w/… или 22-символьный токен";

const KIND_OPTIONS = [
  { value: "all", label: "Все" },
  { value: "image", label: "Картинки" },
  { value: "video", label: "Видео" },
] as const;

type ShareKindFilter = "all" | "image" | "video";

type ConfirmTarget =
  | { kind: "known"; share: AdminShare; fromForm: boolean; foreignHost: string | null }
  | { kind: "unknown"; token: string; url: string; fromForm: boolean; foreignHost: string | null };

function foreignHostOf(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (typeof window !== "undefined" && parsed.host && parsed.host !== window.location.host) {
      return parsed.host;
    }
  } catch {
    return null;
  }
  return null;
}

export function AdminShares() {
  const client = useQueryClient();
  const toast = useToast();
  const shares = useQuery({
    queryKey: adminSharesKey,
    queryFn: async () => (await api<AdminShareList>("/api/admin/shares")).shares,
  });
  const [link, setLink] = useState("");
  const [linkError, setLinkError] = useState<string>();
  const [confirming, setConfirming] = useState<ConfirmTarget | null>(null);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<ShareKindFilter>("all");

  const remove = useMutation({
    mutationFn: (token: string) => api<null>(`/api/admin/shares/${token}`, { method: "DELETE" }),
    onSuccess: (_, token) => {
      client.setQueryData<AdminShare[]>(adminSharesKey, (list) => list?.filter((s) => s.token !== token));
      toast.show({ message: "Публикация снята" });
    },
  });

  const list = shares.data ?? [];

  const byLink = (event: FormEvent) => {
    event.preventDefault();
    const token = shareTokenOf(link);
    if (!token) return setLinkError(BAD_LINK);
    setLinkError(undefined);
    const foreignHost = foreignHostOf(link);
    const matched = list.find((s) => s.token === token);
    if (matched) {
      setConfirming({ kind: "known", share: matched, fromForm: true, foreignHost });
    } else {
      setConfirming({ kind: "unknown", token, url: `${SHARE_PATH_PREFIX}${token}`, fromForm: true, foreignHost });
    }
  };

  const confirmRemove = () => {
    if (!confirming || remove.isPending) return;
    const target = confirming;
    const token = target.kind === "known" ? target.share.token : target.token;
    remove.mutate(token, {
      onSuccess: () => {
        if (target.fromForm) setLink("");
        setConfirming(null);
      },
      onError: (err) => {
        const message = err instanceof ApiRequestError && err.status === 404 ? "Такой публикации нет или она уже снята" : err.message;
        if (target.fromForm) setLinkError(message);
        toast.show({ message });
        setConfirming(null);
      },
    });
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter((share) => {
      if (kindFilter !== "all" && share.kind !== kindFilter) return false;
      if (q && !share.authorEmail.toLowerCase().includes(q) && !share.token.toLowerCase().includes(q) && !share.url.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [list, kindFilter, search]);

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const host = typeof window !== "undefined" ? window.location.host : "";
  const hasFilter = search.trim() !== "" || kindFilter !== "all";

  return (
    <section className="flex max-w-3xl flex-col gap-5" aria-label="Публикации">
      <h1 className="m-0 text-xl font-semibold">Публичные ссылки</h1>

      <form className="share-admin__form" onSubmit={byLink} noValidate>
        <TextField
          label="Найти и снять по ссылке"
          placeholder="https://<адрес студии>/w/…"
          inputMode="url"
          value={link}
          error={linkError}
          onChange={(e) => {
            setLink(e.target.value);
            if (linkError) setLinkError(undefined);
          }}
          data-testid="admin-share-link"
        />
        <Button type="submit" variant="secondary" icon={MagnifyingGlassIcon}>
          Найти и снять
        </Button>
      </form>

      {shares.isPending ? (
        <Skeleton label="Загружаем публикации" />
      ) : shares.error ? (
        <QueryLoadError
          title="Публикации не загрузились"
          message={shares.error.message}
          loading={shares.isFetching}
          onRetry={() => void shares.refetch()}
        />
      ) : list.length === 0 ? (
        <EmptyState title="Публикаций нет" description="Здесь появятся работы, которыми люди поделились" />
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="min-w-[200px] flex-1">
              <SearchField
                aria-label="Поиск по почте автора или токену"
                placeholder="Поиск по почте автора или токену"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onClear={() => setSearch("")}
                size="sm"
                kbd={null}
              />
            </div>
            <SegmentedControl
              aria-label="Тип публикаций"
              options={KIND_OPTIONS}
              value={kindFilter}
              onValueChange={(v) => setKindFilter(v as ShareKindFilter)}
            />
          </div>

          {list.length === 100 && (
            <p className="m-0 text-xs text-[var(--yk-muted)]">Показаны последние 100 публикаций</p>
          )}

          {filtered.length === 0 ? (
            <EmptyState
              title="Ничего не найдено"
              description="Попробуйте изменить запрос или фильтр"
              actions={
                hasFilter ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearch("");
                      setKindFilter("all");
                    }}
                  >
                    Сбросить фильтры
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className="share-admin__list" aria-label="Последние публикации" data-testid="admin-shares">
              {filtered.map((share) => (
                <li key={share.token} className="share-admin__row">
                  <a href={share.url} target="_blank" rel="noopener" className="share-admin__thumb" aria-label="Открыть публикацию">
                    {share.thumbUrl && <img src={share.thumbUrl} alt="" loading="lazy" />}
                  </a>
                  <div className="share-admin__info">
                    <a href={share.url} target="_blank" rel="noopener" className="share-admin__url">
                      {share.url}
                    </a>
                    <span className="share-panel__note">
                      {share.kind === "video" ? "Видео" : "Картинка"} ·{" "}
                      {share.authorId ? (
                        <Link
                          href={`/admin/users/${share.authorId}`}
                          className="text-[var(--yk-text)] underline decoration-[var(--yk-border)] underline-offset-2 hover:decoration-current"
                        >
                          {share.authorEmail}
                        </Link>
                      ) : (
                        share.authorEmail
                      )}{" "}
                      · {formatDate(share.createdAt)}
                    </span>
                  </div>
                  <div className="share-admin__actions">
                    <CopyButton text={`${origin}${share.url}`} aria-label={`Копировать ссылку: ${share.url}`} />
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={LinkBreakIcon}
                      onClick={() => setConfirming({ kind: "known", share, fromForm: false, foreignHost: null })}
                      aria-label={`Снять: ${share.url}`}
                    >
                      Снять
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirming !== null}
        title="Снять публикацию?"
        confirmLabel="Снять публикацию"
        tone="danger"
        loading={remove.isPending}
        onClose={() => !remove.isPending && setConfirming(null)}
        onConfirm={confirmRemove}
      >
        {confirming?.kind === "known" ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-3 rounded-lg border border-[var(--yk-border)] bg-[var(--yk-surface-2)] p-2.5">
              <div className="share-admin__thumb">
                {confirming.share.thumbUrl && <img src={confirming.share.thumbUrl} alt="" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-xs text-[var(--yk-text)]">{confirming.share.url}</div>
                <div className="text-xs text-[var(--yk-muted)]">
                  {confirming.share.kind === "video" ? "Видео" : "Картинка"} · {confirming.share.authorEmail}
                </div>
                <div className="text-xs text-[var(--yk-muted)]">{formatDate(confirming.share.createdAt)}</div>
              </div>
            </div>
            {confirming.foreignHost && (
              <p className="m-0 text-xs text-[var(--yk-muted)]">
                Вы указали адрес с доменом {confirming.foreignHost}, но снятие сработает для ссылки этой студии ({host}
                {confirming.share.url}).
              </p>
            )}
            <p className="m-0">Ссылка перестанет открываться сразу. Работа у автора останется.</p>
          </div>
        ) : confirming?.kind === "unknown" ? (
          <div className="flex flex-col gap-2.5">
            <p className="m-0">
              Эта ссылка не попала в последние 100 загруженных публикаций. Проверьте её перед снятием:
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-3 py-2">
              <span className="font-mono text-xs text-[var(--yk-text)]">{confirming.url}</span>
              <a
                href={confirming.url}
                target="_blank"
                rel="noopener"
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--yk-accent-text,var(--yk-accent))] underline underline-offset-2"
              >
                Открыть для проверки
                <Icon icon={ArrowSquareOutIcon} size={14} />
              </a>
            </div>
            {confirming.foreignHost && (
              <p className="m-0 text-xs text-[var(--yk-muted)]">
                Вы указали домен {confirming.foreignHost} — будет снята ссылка именно этой студии ({host}
                {confirming.url}).
              </p>
            )}
            <p className="m-0">Ссылка перестанет открываться сразу. Работа у автора останется.</p>
          </div>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}
