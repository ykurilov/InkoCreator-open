import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownIcon, FilmStripIcon, HeartIcon, ImageSquareIcon } from "@phosphor-icons/react";
import { Button, EmptyState, Icon, type IconComponent } from "@ykurilov/ds-react";
import { BACKGROUND_LABEL, BACKGROUND_MODEL_ID, COLOR_MODEL_ID, CROP_LABEL, CROP_MODEL_ID, LAYERS_LABEL, LAYERS_MODEL_ID, PROCESS_LABEL } from "@shared/api/edit-kinds";
import type { FeedItem, FeedTab } from "@shared/api/feed";
import { CHARACTER_SHEET_LABEL, CHARACTER_SHEET_MODEL_ID } from "@shared/character-sheet-label";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { FeedCard, cardHeightOf } from "./FeedCard";
import { columnWidthOf, layoutMasonry } from "./masonry";
import { useSendingFeed } from "./sending-store";
import { useFeedTab, useLoadMoreSentinel } from "./useFeed";
import { useFeedView } from "./useFeedView";
import { refreshImageQueue } from "./useImageTurn";
import { baseColumnsFor, columnsForSize, groupByDate, type DateGroup } from "./view";
import "./feed.css";

type FeedBox = { width: number; gap: number };
let lastBox: FeedBox | null = null;

const BUILTIN_LABELS: Record<string, string> = {
  [CHARACTER_SHEET_MODEL_ID]: CHARACTER_SHEET_LABEL,
  [CROP_MODEL_ID]: CROP_LABEL,
  [COLOR_MODEL_ID]: PROCESS_LABEL,
  [LAYERS_MODEL_ID]: LAYERS_LABEL,
  [BACKGROUND_MODEL_ID]: BACKGROUND_LABEL,
};

const EMPTY_META: Record<FeedTab, { title: string; description: string; icon: IconComponent; toPrompt: boolean; create?: { kind: "image" | "video"; label: string } }> = {
  all: { title: "Здесь пока ничего нет", description: "Запустите генерацию в панели снизу.", icon: ImageSquareIcon, toPrompt: true },
  images: { title: "Изображений пока нет", description: "Запустите генерацию в панели снизу.", icon: ImageSquareIcon, toPrompt: true, create: { kind: "image", label: "Создать изображение" } },
  videos: { title: "Видео пока нет", description: "Запустите генерацию в панели снизу.", icon: FilmStripIcon, toPrompt: true, create: { kind: "video", label: "Создать видео" } },
  favorites: { title: "В избранном пока ничего нет", description: "Нажмите сердечко на понравившейся картинке.", icon: HeartIcon, toPrompt: false },
};

function useFeedBox(feed: HTMLDivElement | null): { box: FeedBox; measured: boolean } {
  const [box, setBox] = useState<FeedBox>(() => lastBox ?? { width: window.innerWidth, gap: 12 });
  const [measured, setMeasured] = useState(false);
  useLayoutEffect(() => {
    if (!feed) return undefined;
    const apply = (width: number) => {
      setMeasured(true);
      const gap = parseFloat(getComputedStyle(feed).getPropertyValue("--feed-gap")) || 0;
      if (lastBox?.width === width && lastBox.gap === gap) return setBox(lastBox);
      lastBox = { width, gap };
      setBox(lastBox);
    };
    const style = getComputedStyle(feed);
    apply(feed.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    const observer = new ResizeObserver(([entry]) => apply(entry!.contentRect.width));
    observer.observe(feed);
    return () => observer.disconnect();
  }, [feed]);
  return { box, measured };
}

function useCardSizes(columnWidth: number, measured: boolean): string {
  const widest = useRef(0);
  const width = Math.ceil(columnWidth);
  if (!measured) return `${width}px`;
  widest.current = Math.max(widest.current, width);
  return `${widest.current}px`;
}

function FeedGrid({ tab, items, columns, box, square, renderCard, keyOf }: {
  tab: FeedTab; items: FeedItem[]; columns: number; box: FeedBox; square: boolean; renderCard: (item: FeedItem) => ReactNode; keyOf: (id: string) => string;
}) {
  const layout = useMemo(() => layoutMasonry(items, { columns, width: box.width, gap: box.gap, heightOf: (item, w) => cardHeightOf(item, square, w) }), [items, columns, box, square]);
  const shape = `${tab}|${box.width}|${box.gap}|${columns}|${square}`;
  const lastShape = useRef(shape);
  const seen = useRef<{ tab: FeedTab; ids: Set<string>; appeared: Set<string> } | null>(null);
  const known = seen.current?.tab === tab ? seen.current : null;
  useEffect(() => {
    lastShape.current = shape;
    const current = seen.current?.tab === tab ? seen.current : { tab, ids: new Set<string>(), appeared: new Set<string>() };
    for (const item of items) {
      const key = keyOf(item.id);
      if (seen.current?.tab === tab && !current.ids.has(key)) current.appeared.add(key);
      current.ids.add(key);
    }
    seen.current = current;
  });
  useEffect(refreshImageQueue, [layout]);

  return (
    <div className={`feed-grid${lastShape.current !== shape ? " feed-grid--still" : ""}`} style={{ height: layout.height }}>
      {items.map((item) => {
        const cell = layout.cells.get(item.id)!;
        const key = keyOf(item.id);
        const appeared = known !== null && (!known.ids.has(key) || known.appeared.has(key));
        return (
          <div key={key} className={`feed-grid__cell${appeared ? " feed-grid__cell--new" : ""}`} data-result-id={item.id}
            style={{ width: cell.width, height: cell.height, transform: `translate(${cell.x}px, ${cell.y}px)` }}>
            {renderCard(item)}
          </div>
        );
      })}
    </div>
  );
}

export function Feed({ tab = "all", onCreate }: { tab?: FeedTab; onCreate?: (kind: "image" | "video") => void }) {
  const [feed, setFeed] = useState<HTMLDivElement | null>(null);
  const view = useFeedView();
  const { box, measured } = useFeedBox(feed);
  const columns = columnsForSize(baseColumnsFor(box.width), view.size);
  const sizes = useCardSizes(columnWidthOf(box.width, box.gap, columns), measured);
  const { items: savedItems, loaded, hasMore, loadingMore, loadMore, failed, loadMoreFailed, retry } = useFeedTab(tab);
  const { items, keyOf } = useSendingFeed(tab, savedItems);
  const sections = useMemo<DateGroup<FeedItem>[]>(() => (view.byDate ? groupByDate(items, new Date()) : [{ key: "all", title: "", items }]), [items, view.byDate]);
  const sentinel = useLoadMoreSentinel(loadMore, hasMore, savedItems.length);
  const { data: catalog } = useQuery({ queryKey: queryKeys.catalog, queryFn: async () => (await fetchBootstrap()).catalog, staleTime: Infinity });

  const modelName = (id: string) =>
    BUILTIN_LABELS[id] ??
    catalog?.models.find((m) => m.id === id)?.name ??
    catalog?.video.models.find((m) => m.id === id)?.name ??
    (catalog ? "Модель больше недоступна" : "");
  const square = view.layout === "square";

  if (failed) {
    return (
      <EmptyState className="feed-empty" title="Не получилось загрузить" description="Проверьте интернет и попробуйте ещё раз."
        actions={<Button variant="secondary" onClick={retry} data-testid="feed-retry">Повторить</Button>} />
    );
  }
  if (loaded && items.length === 0) {
    const meta = EMPTY_META[tab];
    return (
      <div className="feed-empty" data-testid="feed-empty">
        <span className="feed-empty__mark"><Icon icon={meta.icon} size={28} /></span>
        <EmptyState className="feed-empty__text" title={meta.title} description={meta.description}
          actions={meta.create && onCreate ? <Button variant="secondary" onClick={() => onCreate(meta.create!.kind)} data-testid="empty-create">{meta.create.label}</Button> : undefined} />
        {meta.toPrompt && <Icon icon={ArrowDownIcon} size={20} className="feed-empty__arrow" />}
      </div>
    );
  }

  const renderCard = (item: FeedItem) => (
    <FeedCard item={item} modelName={modelName(item.modelId)} tab={tab} square={square} sizes={sizes} />
  );
  const grid = (groupItems: FeedItem[]) => (
    <FeedGrid tab={tab} items={groupItems} columns={columns} box={box} square={square} renderCard={renderCard} keyOf={keyOf} />
  );

  return (
    <>
      <div className="feed" ref={setFeed} data-testid="feed" data-tab={tab} data-layout={view.layout} data-columns={columns}>
        {view.byDate
          ? sections.map((s) => (
            <section key={s.key} className="feed-day" aria-label={s.title} data-testid="feed-day">
              <h2 className="feed-day__title">{s.title}</h2>
              {grid(s.items)}
            </section>
          ))
          : grid(sections[0]?.items ?? [])}
      </div>
      {hasMore && loadMoreFailed && (
        <div className="feed-more-failed">
          <Button variant="secondary" onClick={loadMore} loading={loadingMore} data-testid="feed-load-more">Не загрузилось. Повторить</Button>
        </div>
      )}
      {hasMore && !loadMoreFailed && <div ref={sentinel} className="feed-sentinel" data-testid="feed-sentinel" aria-busy={loadingMore} />}
    </>
  );
}
