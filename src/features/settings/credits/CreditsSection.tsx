import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Skeleton } from "@ykurilov/ds-react";
import type { CreditHistoryPageDto } from "@shared/api/credits";
import { Credits, expiringNote, formatCredits, useCreditScale } from "@/app/BalanceChip";
import { api } from "@/lib/api";
import { useExpiringCredits, useSpendable } from "@/lib/wallet";
import "./credits.css";

const PAGE_SIZE = 20;
const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
export const creditHistoryKey = ["credit-history"] as const;

export function CreditsSection() {
  const balance = useSpendable();
  const note = expiringNote(useExpiringCredits(), useCreditScale());
  return (
    <section className="settings__section credits-section" aria-label="Кредиты" data-testid="settings-credits">
      <div className="credits-section__balance">
        <span className="credits-section__label">Баланс</span>
        <Credits value={balance} size={18} />
        {note && <span className="credits-section__note">{note}</span>}
      </div>
      <CreditHistory />
    </section>
  );
}

function CreditHistory() {
  const scale = useCreditScale();
  const history = useInfiniteQuery({
    queryKey: creditHistoryKey,
    queryFn: ({ pageParam }) => api<CreditHistoryPageDto>(`/api/credits/history?limit=${PAGE_SIZE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const items = history.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="credits-section__history" data-testid="credit-history">
      <h2 className="settings__title">История кредитов</h2>
      {history.isPending && <Skeleton label="Загружаем историю" />}
      {history.isError && items.length === 0 && (
        <div className="credits-section__problem" role="alert">
          <span>Не получилось загрузить историю.</span>
          <Button variant="outline" size="sm" loading={history.isFetching} onClick={() => void history.refetch()}>Повторить</Button>
        </div>
      )}
      {history.isSuccess && items.length === 0 && <p className="settings__hint">Пока здесь пусто. Начисления, траты и возвраты кредитов появятся тут.</p>}
      {items.length > 0 && (
        <ul className="credit-history">
          {items.map((item) => (
            <li key={item.id} className="credit-history__row" data-testid="credit-history-row">
              <span className="credit-history__title">{item.title}</span>
              <span className={`credit-history__amount${item.amount > 0 ? " credit-history__amount--plus" : ""}`}>{(item.amount > 0 ? "+" : "") + formatCredits(item.amount, scale)}</span>
              <span className="credit-history__note">{dateFormat.format(new Date(item.createdAt))}{item.note ? ` · ${item.note}` : ""}</span>
            </li>
          ))}
        </ul>
      )}
      {history.isFetchNextPageError && <p className="credits-section__error" role="alert">Не получилось подгрузить ещё. Попробуйте снова.</p>}
      {history.hasNextPage && <div><Button variant="outline" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>Показать ещё</Button></div>}
    </div>
  );
}
