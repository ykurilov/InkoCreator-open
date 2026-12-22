import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckIcon, ClockCounterClockwiseIcon, FilmStripIcon, HeartIcon, ImageIcon, ImagesIcon,
  MusicNotesIcon, PlayIcon, TrashIcon, UploadSimpleIcon, UserFocusIcon, XIcon, type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { Button, Dialog, Icon, Sheet } from "@ykurilov/ds-react";
import type { FeedCounts, FeedItem, FeedTab } from "@shared/api/feed";
import type { Reference, UploadedReference, UploadedReferencesPage } from "@shared/api/references";
import { promptBar, usePromptBar } from "@/features/prompt-bar/store";
import { useBackClosesSheet } from "@/features/prompt-bar/sheet-gestures";
import { useFeedTab, useLoadMoreSentinel, useRefreshTab } from "@/features/feed/useFeed";
import { api } from "@/lib/api";
import { formatClock } from "@/lib/clock";
import { useMenuNavigation } from "@/lib/useDismiss";
import { useIsMobile } from "@/lib/useIsMobile";
import { addResultAsFrame, setReferenceAsFrame } from "./frames";
import { addResultAsReference, resultAsReference } from "./from-result";
import { removeUploaded, restoreUploaded, uploadedKey } from "./remove-uploaded";
import { promptReferenceOf } from "./uploads";
import { groupByDay, pickBlock, togglePick, type WorkSlots } from "./works";
import "./works.css";

export function ResponsiveModal({ mobile, title, onClose, children }: { mobile: boolean; title: string; onClose: () => void; children: ReactNode }) {
  return mobile ? <Sheet open onClose={onClose} title={title}>{children}</Sheet> : <Dialog open onClose={onClose} title={title}>{children}</Dialog>;
}

export function AddMenu({
  anchor, label = "Добавить референс", videos, onComputer, onWorks, onUploaded, onSheet, onClose,
}: {
  anchor: HTMLElement; label?: string; videos: boolean;
  onComputer: () => void; onWorks: () => void; onUploaded: () => void; onSheet?: () => void; onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const mobile = useIsMobile();
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });

  useLayoutEffect(() => {
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const bottom = window.innerHeight - box.top + 8;
      const width = menuRef.current?.offsetWidth ?? 0;
      setStyle(mobile ? { left: 16, right: 16, bottom } : { left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)), bottom });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, mobile]);

  const placed = style.visibility !== "hidden";
  useEffect(() => { if (placed) menuRef.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus(); }, [placed]);

  useMenuNavigation(menuRef, anchor, onClose);

  const item = (icon: PhosphorIcon, title: string, caption: string, onSelect: () => void, testId: string) => (
    <button type="button" role="menuitem" className="add-menu__item" aria-label={`${title} — ${caption}`} onClick={onSelect} data-testid={testId}>
      <span className="add-menu__icon"><Icon icon={icon} size={18} /></span>
      <span className="add-menu__text"><b>{title}</b><span>{caption}</span></span>
    </button>
  );

  return (
    <div ref={menuRef} className="add-menu" role="menu" aria-label={label} style={style} data-testid="add-menu">
      {item(UploadSimpleIcon, "С компьютера", videos ? "Картинка или видео" : "Картинка", onComputer, "add-menu-computer")}
      {item(ImagesIcon, "Из моих работ", "То, что уже создано здесь", onWorks, "add-menu-works")}
      {item(ClockCounterClockwiseIcon, "Из загруженных", "То, что вы уже добавляли", onUploaded, "add-menu-uploaded")}
      {onSheet && item(UserFocusIcon, "Создать карту персонажа", "Из ваших фото: лица и один в рост", onSheet, "add-menu-sheet")}
    </div>
  );
}

const TABS: { value: FeedTab; label: string; icon?: PhosphorIcon; count?: keyof FeedCounts }[] = [
  { value: "all", label: "Всё", count: "all" },
  { value: "images", label: "Картинки", icon: ImageIcon, count: "images" },
  { value: "videos", label: "Видео", icon: FilmStripIcon, count: "videos" },
  { value: "favorites", label: "Избранное", icon: HeartIcon },
];
const FRAME_TABS = TABS.filter((o) => o.value === "images" || o.value === "favorites");
const SLOT_OBJECT = { first: "первый кадр", last: "последний кадр" } as const;
const countsKey = ["feed", "counts"] as const;
const workLabel = (item: FeedItem) => `${item.kind === "video" ? "Видео" : "Картинка"}: ${item.prompt.slice(0, 80)}`;
const uploadedLabel = (item: UploadedReference) =>
  item.kind === "audio"
    ? `Аудио${item.durationMs != null ? ` ${formatClock(item.durationMs)}` : ""}`
    : `${item.characterSheet ? "Карта персонажа" : item.kind === "video" ? "Видео" : "Картинка"} ${item.width}×${item.height}`;

function PickCell({
  item, label, number, on, block, removing = false, onClick,
}: {
  item: { thumbUrl: string | null; kind: "image" | "video" | "audio"; durationMs?: number | null; characterSheet?: boolean };
  label: string; number: number; on: boolean; block: string | null; removing?: boolean; onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`works__cell${on ? " works__cell--on" : ""}${block ? " works__cell--off" : ""}${removing ? " works__cell--removing" : ""}`}
      aria-pressed={on}
      aria-disabled={block ? true : undefined}
      aria-label={label}
      data-tip={block ?? undefined}
      data-testid="works-cell"
      onClick={onClick}
    >
      {item.thumbUrl && <img src={item.thumbUrl} alt="" loading="lazy" className="works__img" />}
      {item.kind === "audio" && <Icon icon={MusicNotesIcon} size={22} className="works__audio" />}
      {item.kind !== "image" && (
        <span className="works__video" data-testid="video-badge">
          <Icon icon={PlayIcon} size={9} weight="fill" />
          {item.durationMs != null ? formatClock(item.durationMs) : ""}
        </span>
      )}
      {item.characterSheet && <span className="works__sheet" data-testid="sheet-badge">Карта</span>}
      <span className="works__number" data-testid="works-number">{removing ? on && <Icon icon={CheckIcon} size={13} /> : number || ""}</span>
    </button>
  );
}

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <p className="works__empty" role="alert" data-testid="works-failed">
      Не получилось загрузить. <Button variant="secondary" size="sm" onClick={onRetry}>Повторить</Button>
    </p>
  );
}

function PickFooter({
  hint, picked, frame, adding = false, onClose, onAdd,
}: { hint: string | null; picked: { id: string; thumbUrl: string | null }[]; frame: "first" | "last" | null; adding?: boolean; onClose: () => void; onAdd: () => void }) {
  return (
    <div className="works__foot">
      {hint ? (
        <p className="works__hint" role="status" data-testid="works-hint">{hint}</p>
      ) : picked.length > 0 ? (
        <span className="works__chosen">
          {picked.slice(0, 4).map((i) => <span key={i.id} className="works__chosen-thumb">{i.thumbUrl && <img src={i.thumbUrl} alt="" className="works__img" />}</span>)}
          Выбрано {picked.length}
        </span>
      ) : null}
      <Button variant="outline" className="works__cancel" disabled={adding} onClick={onClose}>Отмена</Button>
      <Button variant="primary" disabled={picked.length === 0} loading={adding} onClick={onAdd}>
        {frame ? "Поставить в кадр" : picked.length > 0 ? `Добавить ${picked.length}` : "Добавить"}
      </Button>
    </div>
  );
}

function CloseBtn({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return <Button variant="ghost" size="sm" icon={XIcon} aria-label="Закрыть" className="works__close" disabled={disabled} onClick={onClick} />;
}

function DayGrid<T extends { id: string }>({
  groups, empty, failed, onRetry, sentinel, renderItem,
}: {
  groups: { label: string; items: T[] }[]; empty: boolean; failed: boolean; onRetry: () => void;
  sentinel: RefObject<HTMLDivElement | null>; renderItem: (item: T) => ReactNode;
}) {
  return (
    <div className="works__grid">
      {empty && <p className="works__empty">Здесь пока ничего нет</p>}
      {groups.map((group) => (
        <section key={group.label} className="works__day" aria-label={group.label}>
          <h3 className="works__day-title">{group.label}</h3>
          <div className="works__cells">{group.items.map(renderItem)}</div>
        </section>
      ))}
      {failed && <LoadFailed onRetry={onRetry} />}
      <div ref={sentinel} />
    </div>
  );
}

function subtitleFor(frame: "first" | "last" | null, total: number, pickFor?: PickFor) {
  if (frame) return `Выберите картинку — встанет в ${SLOT_OBJECT[frame]}`;
  return total > 0 ? `Выберите до ${total} — ${pickFor?.into ?? "встанут в референсы"}` : (pickFor?.full ?? "Референсов уже столько, сколько берёт модель");
}

export type WorksTarget = { slots: WorkSlots; videoBlock: string | null; audioBlock?: string | null } | { frame: "first" | "last" };
export type PickedImage = Pick<Reference, "id" | "thumbUrl" | "width" | "height"> & { characterSheet?: boolean };
export type PickFor = { onPick: (items: PickedImage[]) => void; into: string; full: string };

export function WorksPicker({ onClose: closeWindow, pickFor, ...target }: WorksTarget & { onClose: () => void; pickFor?: PickFor }) {
  const frame = "frame" in target ? target.frame : null;
  const imagesOnly = frame !== null || pickFor !== undefined;
  const { slots, videoBlock } = "frame" in target ? { slots: { image: 1, video: 0 }, videoBlock: null } : target;
  const mobile = useIsMobile();
  const [adding, setAdding] = useState(false);
  const onClose = useBackClosesSheet(mobile, closeWindow, adding);
  const [tab, setTab] = useState<FeedTab>(imagesOnly ? "images" : "all");
  const [picked, setPicked] = useState<FeedItem[]>([]);
  const [hint, setHint] = useState<string | null>(null);
  const feed = useFeedTab(tab);
  const refreshTab = useRefreshTab();
  const counts = useQuery({ queryKey: countsKey, queryFn: () => api<FeedCounts>("/api/feed/counts"), staleTime: 0 });
  const sentinel = useLoadMoreSentinel(feed.loadMore, feed.hasMore, feed.items.length);

  const ready = feed.items.filter((i) => i.status === "ready" && (!imagesOnly || i.kind === "image"));
  const groups = groupByDay(ready, new Date());
  const total = slots.image + (videoBlock ? 0 : slots.video);
  const blockOf = (item: FeedItem) => (frame ? null : pickBlock(item, picked, slots, videoBlock));
  const close = () => { if (!adding) onClose(); };

  const choose = (item: FeedItem) => {
    if (frame) { setHint(null); setPicked((cur) => (cur[0]?.id === item.id ? [] : [item])); return; }
    const block = blockOf(item);
    setHint(block);
    if (!block) setPicked((cur) => togglePick(cur, item));
  };

  const add = async () => {
    setAdding(true);
    if (frame && picked[0]) {
      try { await addResultAsFrame(picked[0].id, frame, "image"); onClose(); }
      catch (err) { setHint(err instanceof Error ? err.message : "Не удалось поставить кадр"); setAdding(false); }
      return;
    }
    let added = 0;
    const refs: PickedImage[] = [];
    try {
      for (const item of picked) {
        if (pickFor) refs.push(await resultAsReference(item.id)); else await addResultAsReference(item.id);
        added += 1;
      }
    } catch (err) {
      if (pickFor && refs.length > 0) pickFor.onPick(refs);
      setHint(err instanceof Error ? err.message : "Не удалось добавить работу");
      setPicked(picked.slice(added));
      setAdding(false);
      return;
    }
    pickFor?.onPick(refs);
    onClose();
  };

  return (
    <ResponsiveModal mobile={mobile} title="Мои работы" onClose={close}>
      <div className="works" data-testid="works-picker">
        <CloseBtn disabled={adding} onClick={close} />
        <p className="works__sub">{subtitleFor(frame, total, pickFor)}</p>
        <div className="works__tabs" role="tablist" aria-label="Какие работы">
          {(imagesOnly ? FRAME_TABS : TABS).map((opt) => {
            const count = opt.count ? counts.data?.[opt.count] : undefined;
            return (
              <button key={opt.value} type="button" role="tab" aria-selected={tab === opt.value} className="works__tab"
                onClick={() => { setTab(opt.value); refreshTab(opt.value); }}>
                {opt.icon && <Icon icon={opt.icon} size={16} />}
                {opt.label}
                {count !== undefined && <> <i>{count}</i></>}
              </button>
            );
          })}
        </div>
        {videoBlock && <p className="works__note" data-testid="works-note">{videoBlock}</p>}
        <DayGrid
          groups={groups}
          empty={feed.loaded && !feed.hasMore && ready.length === 0}
          failed={feed.failed || feed.loadMoreFailed}
          onRetry={feed.failed ? feed.retry : feed.loadMore}
          sentinel={sentinel}
          renderItem={(item) => {
            const number = picked.findIndex((p) => p.id === item.id) + 1;
            return <PickCell key={item.id} item={item} label={workLabel(item)} number={frame ? 0 : number} on={number > 0} block={number > 0 ? null : blockOf(item)} onClick={() => choose(item)} />;
          }}
        />
        <PickFooter hint={hint} picked={picked} frame={frame} adding={adding} onClose={close} onAdd={() => void add()} />
      </div>
    </ResponsiveModal>
  );
}

export function UploadedPicker({ onClose: closeWindow, pickFor, ...target }: WorksTarget & { onClose: () => void; pickFor?: PickFor }) {
  const frame = "frame" in target ? target.frame : null;
  const imagesOnly = frame !== null || pickFor !== undefined;
  const { slots, videoBlock, audioBlock } = "frame" in target ? { slots: { image: 1, video: 0 }, videoBlock: null, audioBlock: undefined } : target;
  const mobile = useIsMobile();
  const onClose = useBackClosesSheet(mobile, closeWindow);
  const { references } = usePromptBar();
  const inPanel = new Set(pickFor ? [] : references.map((r) => r.id));
  const client = useQueryClient();
  const [picked, setPicked] = useState<UploadedReference[]>([]);
  const [hint, setHint] = useState<string | null>(null);
  const [marked, setMarked] = useState<UploadedReference[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [removal, setRemoval] = useState<{ count: number; removed: Promise<string[]>[]; failed: Promise<string[]>[] } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const removing = marked !== null;

  const query = useInfiniteQuery({
    queryKey: uploadedKey,
    queryFn: ({ pageParam }) => api<UploadedReferencesPage>(`/api/references${pageParam ? `?cursor=${pageParam}` : ""}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 0,
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  const loaded = query.data?.pages.flatMap((p) => p.items) ?? [];
  const items = loaded.filter((i) => !imagesOnly || i.kind === "image");
  const loadMore = () => { if (hasNextPage && !isFetchingNextPage) void fetchNextPage(); };
  const sentinel = useLoadMoreSentinel(loadMore, hasNextPage, loaded.length);

  const groups = groupByDay(items, new Date());
  const total = slots.image + (videoBlock ? 0 : slots.video) + (audioBlock === null ? (slots.audio ?? 0) : 0);
  const blockOf = (item: UploadedReference) => (frame ? null : inPanel.has(item.id) ? "Уже в референсах" : pickBlock(item, picked, slots, videoBlock, audioBlock));
  const subtitle = removing
    ? "Отметьте лишнее — оно пропадёт только из этого списка, прошлые генерации его сохранят"
    : subtitleFor(frame, total, pickFor);

  const stopRemoving = () => { setMarked(null); setConfirming(false); };
  const remove = (list: UploadedReference[]) => {
    stopRemoving();
    const res = removeUploaded(client, list.map((i) => i.id));
    const removed = res.then((r) => r.removed);
    setRemoval((cur) => ({ count: (cur?.count ?? 0) + list.length, removed: [...(cur?.removed ?? []), removed], failed: cur?.failed ?? [] }));
    void res.then(({ error }) => {
      if (!error) return;
      setRemoval((cur) => (cur?.removed.includes(removed) ? { ...cur, failed: [...cur.failed, removed] } : cur));
      setHint(error instanceof Error ? error.message : "Не получилось удалить");
    });
  };

  const undoRemoval = async () => {
    if (!removal || restoring) return;
    setRestoring(true);
    try {
      await restoreUploaded(client, (await Promise.all(removal.removed)).flat());
      setRemoval((cur) => {
        const rest = cur?.removed.filter((p) => !removal.removed.includes(p)) ?? [];
        const failed = cur?.failed.filter((p) => rest.includes(p)) ?? [];
        return rest.length > 0 ? { count: cur!.count - removal.count, removed: rest, failed } : null;
      });
    } catch (err) {
      setHint(err instanceof Error ? err.message : "Не получилось вернуть");
    } finally { setRestoring(false); }
  };

  const choose = (item: UploadedReference) => {
    if (marked) { setConfirming(false); return setMarked(togglePick(marked, item)); }
    if (frame) { setHint(null); return setPicked((cur) => (cur[0]?.id === item.id ? [] : [item])); }
    const block = blockOf(item);
    setHint(block);
    if (!block) setPicked((cur) => togglePick(cur, item));
  };

  const add = () => {
    if (frame && picked[0]) {
      try { setReferenceAsFrame(picked[0], frame); } catch (err) { return setHint(err instanceof Error ? err.message : "Не удалось поставить кадр"); }
      return onClose();
    }
    if (pickFor) pickFor.onPick(picked);
    else for (const item of picked) promptBar.addReference(promptReferenceOf(item));
    onClose();
  };

  return (
    <ResponsiveModal mobile={mobile} title="Загруженные" onClose={onClose}>
      <div className="works" data-testid="uploaded-picker">
        <CloseBtn onClick={onClose} />
        <div className="works__head">
          <p className="works__sub">{subtitle}</p>
          {!removing && !pickFor && items.length > 0 && (
            <Button variant="secondary" size="sm" icon={TrashIcon} onClick={() => { setPicked([]); setHint(null); setMarked([]); }} data-testid="uploaded-start-removing">
              Убрать лишние
            </Button>
          )}
        </div>
        {removal && (
          <div className="works__done" role="status" data-testid="uploaded-removed">
            <span>{removal.failed.length > 0 ? "Удаление прервалось, часть могла не удалиться" : `Удалено из загруженных: ${removal.count}`}</span>
            <Button variant="secondary" size="sm" disabled={restoring} onClick={() => void undoRemoval()}>Вернуть</Button>
          </div>
        )}
        {!removing && videoBlock && items.some((i) => i.kind === "video") && <p className="works__note" data-testid="works-note">{videoBlock}</p>}
        {!removing && audioBlock && items.some((i) => i.kind === "audio") && <p className="works__note" data-testid="works-note-audio">{audioBlock}</p>}
        <DayGrid
          groups={groups}
          empty={Boolean(query.data) && !hasNextPage && items.length === 0}
          failed={(query.isError && !query.data) || query.isFetchNextPageError}
          onRetry={query.isFetchNextPageError ? loadMore : () => void query.refetch()}
          sentinel={sentinel}
          renderItem={(item) => {
            if (marked) return <PickCell key={item.id} item={item} label={uploadedLabel(item)} number={0} on={marked.some((m) => m.id === item.id)} block={null} removing onClick={() => choose(item)} />;
            const number = picked.findIndex((p) => p.id === item.id) + 1;
            return (
              <div key={item.id} className="works__item">
                <PickCell item={item} label={uploadedLabel(item)} number={frame ? 0 : number} on={number > 0} block={number > 0 ? null : blockOf(item)} onClick={() => choose(item)} />
              </div>
            );
          }}
        />
        {marked ? (
          <div className="works__foot" data-testid="uploaded-removing">
            {confirming ? (
              <>
                <p className="works__confirm" role="status">Удалить {marked.length} из загруженных? В прошлых генерациях они останутся</p>
                <Button variant="outline" className="works__cancel" onClick={() => setConfirming(false)}>Нет</Button>
                <Button variant="danger" onClick={() => remove(marked)}>Да, удалить</Button>
              </>
            ) : (
              <>
                <span className="works__marked">{marked.length > 0 ? `Отмечено ${marked.length}` : "Ничего не отмечено"}</span>
                <Button variant="outline" className="works__cancel" onClick={stopRemoving}>Отмена</Button>
                <Button variant="danger" icon={TrashIcon} disabled={marked.length === 0} onClick={() => setConfirming(true)}>
                  {marked.length > 0 ? `Удалить ${marked.length}` : "Удалить"}
                </Button>
              </>
            )}
          </div>
        ) : (
          <PickFooter hint={hint} picked={picked} frame={frame} onClose={onClose} onAdd={add} />
        )}
      </div>
    </ResponsiveModal>
  );
}
