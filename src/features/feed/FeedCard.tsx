import { memo, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import {
  ArrowLineLeftIcon, ArrowLineRightIcon, ArrowsClockwiseIcon, ClockCounterClockwiseIcon, ClockIcon, FilmStripIcon,
  HeartIcon, ImageIcon, ImageSquareIcon, PlayIcon, SlidersHorizontalIcon, TrashIcon, WarningCircleIcon,
} from "@phosphor-icons/react";
import { Icon, MonoNum, Steps, useToast } from "@ykurilov/ds-react";
import { thumbHashToDataURL } from "thumbhash";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { isBackgroundRemoval, isImageEdit } from "@shared/api/edit-kinds";
import type { FeedItem, FeedTab } from "@shared/api/feed";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/payloads";
import { EXPIRED_CREDITS_NO_REFUND } from "@shared/failures";
import { preloadViewerCode } from "@/app/section-pages";
import { tip } from "@/app/TipLayer";
import { addResultAsFrame, addResultAsReference, RESULT_DRAG_TYPE } from "@/features/references";
import { prefetchWorkDetails } from "@/features/viewer/prefetch";
import { formatClock } from "@/lib/clock";
import { useIntentHandlers } from "@/lib/useIntent";
import { videoRetentionNotice } from "@/lib/video-retention";
import { useSavingPreview } from "./saving-previews";
import { isSendingItem } from "./sending-store";
import { cardSrcSet } from "./srcset";
import { toggleFavorite } from "./toggleFavorite";
import { useDeleteResult } from "./useDeleteResult";
import { useImageTurn } from "./useImageTurn";

const STATUS_CARD_MIN_HEIGHT = 160, EXPECTED_MS = 45_000, VIDEO_EXPECTED_MS = 120_000, STEPS = 4, HOVER_DEVICE = "(hover: hover) and (pointer: fine)";
const ratioOf = (item: FeedItem, square: boolean) => (square ? "1 / 1" : `${item.width} / ${item.height}`);
const scaleLabel = (value: string | number) => (typeof value === "number" ? `×${value}` : value);
const viewerHref = (item: FeedItem, tab: FeedTab) => `/r/${item.id}${tab === "all" ? "" : `?tab=${tab}`}`;

export function cardHeightOf(item: FeedItem, square: boolean, columnWidth: number): number {
  if (square) return columnWidth;
  const height = item.width > 0 && item.height > 0 ? (columnWidth * item.height) / item.width : columnWidth;
  return item.status === "ready" ? height : Math.max(STATUS_CARD_MIN_HEIGHT, height);
}

const ticker = (() => {
  let now = Date.now(), timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!timer) { now = Date.now(); timer = setInterval(() => { now = Date.now(); listeners.forEach((l) => l()); }, 1000); }
      return () => { listeners.delete(listener); if (listeners.size === 0 && timer) { clearInterval(timer); timer = null; } };
    },
    now: () => now,
  };
})();
const useFeedNow = () => useSyncExternalStore(ticker.subscribe, ticker.now, ticker.now);

const EXPIRED_REFUND_RE = /срок\s+(?:их\s+)?партии|не\s+вернул(?:ись|ась)|не\s+возвращаются/i;

export function hasExpiredRefundNotice(message: string | null | undefined): boolean {
  if (!message) return false;
  return message.includes(EXPIRED_CREDITS_NO_REFUND) || EXPIRED_REFUND_RE.test(message);
}

function PendingMark({ isVideo }: { isVideo: boolean }) {
  return (
    <span className="pending__mark">
      <Icon icon={isVideo ? FilmStripIcon : ImageIcon} size={22} label={isVideo ? "Видео" : "Изображение"} />
      <svg className="pending__ring" viewBox="0 0 54 54" aria-hidden="true">
        <rect x="1" y="1" width="52" height="52" rx="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" pathLength="100" strokeDasharray="22 78">
          <animate attributeName="stroke-dashoffset" from="100" to="0" dur="1.8s" repeatCount="indefinite" />
        </rect>
      </svg>
    </span>
  );
}

function PendingCard({ item, tab, square }: { item: FeedItem; tab: FeedTab; square: boolean }) {
  const now = useFeedNow();
  const elapsed = Math.max(0, now - new Date(item.createdAt).getTime());
  const isVideo = item.kind === "video";
  const expectedMs = isVideo ? VIDEO_EXPECTED_MS : EXPECTED_MS;
  const done = Math.min(STEPS - 1, Math.floor((elapsed / expectedMs) * STEPS));
  const removingBg = isBackgroundRemoval(item);
  const saving = isImageEdit(item);
  const preview = useSavingPreview(item.id);
  return (
    <Link href={viewerHref(item, tab)} className="result-card" aria-label={`Открыть: ${item.prompt}`}>
      <div className={`card-media card-media--pending${saving && preview ? " card-media--saving" : ""}`} style={{ aspectRatio: ratioOf(item, square) }} data-testid="card-pending">
        {saving && preview && <img className="card-media__saving" src={preview} alt="" data-testid="card-saving-preview" />}
        <div className="pending" role="status" aria-label={removingBg ? "Убираю фон…" : saving ? "Идёт сохранение" : "Идёт генерация"}>
          <PendingMark isVideo={isVideo} />
          <span className="pending__time">
            <span className="pending__label">{removingBg ? "Убираю фон…" : saving ? "Сохраняю…" : "Создаётся"}</span>
            <MonoNum data-testid="pending-elapsed">{formatClock(elapsed)}</MonoNum>
          </span>
          {!saving && <Steps total={STEPS} done={done} tone="live" label="Ход генерации" className="pending__steps" />}
        </div>
      </div>
    </Link>
  );
}

function SendingCard({ item, square }: { item: FeedItem; square: boolean }) {
  return (
    <div className="result-card" aria-label="Отправляем запуск">
      <div className="card-media card-media--pending" style={{ aspectRatio: ratioOf(item, square) }} data-testid="card-sending">
        <div className="pending" role="status" aria-label="Отправляем">
          <PendingMark isVideo={item.kind === "video"} />
          <span className="pending__time"><span className="pending__label">Отправляем</span></span>
          <Steps total={STEPS} done={0} tone="live" label="Ход генерации" className="pending__steps" />
        </div>
      </div>
    </div>
  );
}

function useOpenIntent(item: FeedItem) {
  const client = useQueryClient();
  return useIntentHandlers(() => { preloadViewerCode(); return prefetchWorkDetails(client, item).cancel; });
}

function FailedCard({ item, tab, square }: { item: FeedItem; tab: FeedTab; square: boolean }) {
  const remove = useDeleteResult();
  const openIntent = useOpenIntent(item);
  const removingBg = isBackgroundRemoval(item);
  const edit = isImageEdit(item) && !removingBg;
  const showRefund = !hasExpiredRefundNotice(item.failure?.message);
  return (
    <div className="feed-card">
      <Link href={viewerHref(item, tab)} className="result-card" aria-label={`Открыть: ${item.prompt}`} {...openIntent}>
        <div className="card-media card-media--failed" style={{ aspectRatio: ratioOf(item, square) }} data-testid="card-failed">
          <div className="failed">
            <Icon icon={WarningCircleIcon} size={28} />
            <p className="failed__reason">{item.failure?.message ?? (item.kind === "video" ? "Не удалось получить видео" : "Не удалось получить изображение")}</p>
            {edit ? (
              <span className="failed__next" aria-hidden="true"><Icon icon={SlidersHorizontalIcon} size={14} />Вернуться к правке</span>
            ) : (
              <>
                {showRefund && <span className="failed__refund">Кредиты вернулись</span>}
                {!removingBg && !(item.kind === "image" && item.brushEdit) && (
                  <span className="failed__next" aria-hidden="true"><Icon icon={ArrowsClockwiseIcon} size={14} />Повторить</span>
                )}
              </>
            )}
          </div>
        </div>
      </Link>
      <button type="button" className="feed-card__action feed-card__delete" onClick={() => remove(item)} {...tip("Удалить")} data-testid="card-delete">
        <Icon icon={TrashIcon} size={16} />
      </button>
    </div>
  );
}

export function placeholderOf(thumbhash: string | null): string | undefined {
  if (!thumbhash) return undefined;
  try { return thumbHashToDataURL(Uint8Array.from(atob(thumbhash), (c) => c.charCodeAt(0))); } catch { return undefined; }
}

const releaseClip = (video: HTMLVideoElement | null) =>
  video ? () => { video.pause(); video.removeAttribute("src"); video.load(); } : undefined;

function HoverClip({ src }: { src: string }) {
  const [playing, setPlaying] = useState(false);
  return (
    <video ref={releaseClip} className={`card-media__clip${playing ? " is-playing" : ""}`} src={src} muted loop playsInline preload="none" autoPlay aria-hidden="true" onPlaying={() => setPlaying(true)} />
  );
}

function ReadyCard({ item, modelName, tab, square, sizes }: { item: FeedItem; modelName: string; tab: FeedTab; square: boolean; sizes: string }) {
  const toast = useToast(), remove = useDeleteResult(), client = useQueryClient(), openIntent = useOpenIntent(item);
  const [hovering, setHovering] = useState(false), [loaded, setLoaded] = useState(false);
  const placeholder = useMemo(() => placeholderOf(item.thumbhash), [item.thumbhash]);
  const imgRef = useRef<HTMLImageElement>(null), mediaRef = useRef<HTMLDivElement>(null);
  const image = useImageTurn(item.thumbUrl, mediaRef);
  useLayoutEffect(() => { if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) { setLoaded(true); image.done(true); } }, [image.turn]);

  const failed = (fallback: string) => (error: unknown) => toast.show({ message: error instanceof Error ? error.message : fallback });
  const transparent = item.kind === "image" && item.transparent === true;
  const videoExpired = item.kind === "video" && item.fileExpired;
  const videoRetention = item.kind === "video" && !videoExpired ? videoRetentionNotice(item.videoExpiresAt) : null;

  return (
    <div className="feed-card" onPointerEnter={(e: PointerEvent) => setHovering(e.pointerType === "mouse" && window.matchMedia(HOVER_DEVICE).matches)} onPointerLeave={() => setHovering(false)}>
      <Link href={viewerHref(item, tab)} className="result-card" aria-label={`Открыть: ${item.prompt}`} data-testid="card-ready" {...openIntent}
        onDragStart={item.kind === "image" ? (e) => e.dataTransfer.setData(RESULT_DRAG_TYPE, item.id) : undefined}>
        <div ref={mediaRef} className={`card-media${transparent ? " transparent-bg" : ""}`}
          style={{ aspectRatio: ratioOf(item, square), backgroundImage: placeholder && !transparent ? `url(${placeholder})` : undefined }}
          data-transparent={transparent || undefined}>
          {item.thumbUrl && (
            <img ref={imgRef} className={`card-media__img${loaded ? " is-loaded" : ""}`} src={image.turn ? item.thumbUrl : undefined}
              srcSet={image.turn ? cardSrcSet(item) : undefined} sizes={sizes} width={item.width} height={item.height} alt={item.prompt}
              decoding="async" onLoad={() => { setLoaded(true); image.done(true); }} onError={() => image.done(false)} />
          )}
          {hovering && item.kind === "video" && !videoExpired && item.clipUrl && <HoverClip src={item.clipUrl} />}
          {videoExpired ? (
            <span className="card-badge card-badge--corner card-badge--expired" {...tip(VIDEO_EXPIRED_MESSAGE)} data-testid="card-video-expired">
              <Icon icon={ClockCounterClockwiseIcon} size={12} label="Видеофайл удалён" /><span>Файл удалён</span>
            </span>
          ) : item.kind === "video" && item.durationMs !== null && (
            <span className="card-badge card-badge--corner" data-testid="card-duration">
              <Icon icon={PlayIcon} size={12} label="Видео" /><MonoNum>{formatClock(item.durationMs)}</MonoNum>
            </span>
          )}
          {videoRetention?.urgent && (
            <span className="card-badge card-badge--expiry" {...tip(videoRetention.text)} data-testid="card-video-expiry">
              <Icon icon={ClockIcon} size={12} label="Срок хранения" /><span>{videoRetention.shortText}</span>
            </span>
          )}
          {item.kind === "image" && item.upscale && (
            <span className="card-badge card-badge--corner" data-testid="card-upscale"><MonoNum>{scaleLabel(item.upscale.level ?? item.upscale.factor)}</MonoNum></span>
          )}
          <div className="card-media__hover">
            <span className="card-media__model">{modelName}</span>
            {videoRetention && <span className="card-media__expiry">· {videoRetention.shortText}</span>}
          </div>
        </div>
      </Link>
      <button type="button" className={`feed-card__action feed-card__favorite${item.isFavorite ? " is-liked" : ""}`} aria-pressed={item.isFavorite}
        onClick={() => toggleFavorite(client, item, !item.isFavorite).catch(failed("Не получилось изменить избранное"))}
        {...tip(item.isFavorite ? "Убрать из избранного" : "В избранное")} data-testid="card-favorite">
        <Icon icon={HeartIcon} size={16} weight={item.isFavorite ? "fill" : "regular"} />
      </button>
      {item.kind === "image" && (
        <div className="feed-card__actions">
          <button type="button" className="feed-card__action" onClick={() => addResultAsReference(item.id).catch(failed("Не получилось добавить референс"))} {...tip("Как референс")}>
            <Icon icon={ImageSquareIcon} size={16} />
          </button>
          <button type="button" className="feed-card__action" onClick={() => addResultAsFrame(item.id, "first", "image").catch(failed("Не получилось добавить кадр"))} {...tip("Как первый кадр")}>
            <Icon icon={ArrowLineLeftIcon} size={16} />
          </button>
          <button type="button" className="feed-card__action" onClick={() => addResultAsFrame(item.id, "last", "image").catch(failed("Не получилось добавить кадр"))} {...tip("Как последний кадр")}>
            <Icon icon={ArrowLineRightIcon} size={16} />
          </button>
        </div>
      )}
      <button type="button" className="feed-card__action feed-card__delete" onClick={() => remove(item)} {...tip("Удалить")} data-testid="card-delete">
        <Icon icon={TrashIcon} size={16} />
      </button>
    </div>
  );
}

export const FeedCard = memo(function FeedCard({ item, modelName, tab = "all", square = false, sizes = "25vw" }: {
  item: FeedItem; modelName?: string; tab?: FeedTab; square?: boolean; sizes?: string;
}) {
  if (isSendingItem(item)) return <SendingCard item={item} square={square} />;
  if (item.status === "pending") return <PendingCard item={item} tab={tab} square={square} />;
  if (item.status === "failed") return <FailedCard item={item} tab={tab} square={square} />;
  return <ReadyCard item={item} modelName={modelName ?? item.modelId} tab={tab} square={square} sizes={sizes} />;
});
