import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ClockCounterClockwiseIcon, ClockIcon, CopyIcon, HeartIcon, type Icon as IconComponent } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Icon, MonoLabel, MonoNum, useToast } from "@ykurilov/ds-react";
import { Link } from "wouter";
import { isCrop } from "@shared/api/crop";
import type { FeedItem, VideoFeedItem } from "@shared/api/feed";
import type { GenerationDetails, GenerationReference } from "@shared/api/generations";
import { isBackgroundRemoval, isColorEdit, isImageEdit, isLayersEdit } from "@shared/api/image-edit";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/payloads";
import { AUTO_ASPECT, aspectLabel, type PublicCatalog } from "@shared/catalog-core";
import { CHARACTER_SHEET_LABEL, isCharacterSheet } from "@shared/character-sheet-label";
import { legacyColorRows } from "@shared/photo-edit/legacy-color";
import type { EditRecipe } from "@shared/photo-edit/recipe";
import type { PublicVideoCatalog } from "@shared/video-types";
import { Credits } from "@/app/BalanceChip";
import { tip } from "@/app/TipLayer";
import { placeholderOf } from "@/features/feed/FeedCard";
import { useSavingPreview } from "@/features/feed/saving-previews";
import { PromptText } from "@/features/prompt-bar/PromptText";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { videoRetentionNotice } from "@/lib/video-retention";
import { copyPrompt } from "./actions";
import { editLabelOf, recipeRows } from "./editor/details";
import { useGenerationDetails } from "./queries";
import { SaveResultButton } from "./SaveResultButton";
import { refreshIfVideoExpired } from "./video-expiry";

const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
export const formatDate = (iso: string) => dateFormat.format(new Date(iso));
export const errorText = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);
export type Catalog = PublicCatalog & { video?: PublicVideoCatalog };
export const useCatalog = () =>
  useQuery({ queryKey: queryKeys.catalog, queryFn: async () => (await fetchBootstrap()).catalog, staleTime: Infinity }).data as Catalog | undefined;

const HeartFillIcon = forwardRef<SVGSVGElement, Parameters<typeof HeartIcon>[0]>((props, ref) => <HeartIcon ref={ref} {...props} weight="fill" />);
HeartFillIcon.displayName = "HeartFillIcon";
export const favoriteIcon = (isFavorite: boolean): IconComponent => (isFavorite ? (HeartFillIcon as IconComponent) : HeartIcon);

export function FavoriteButton({ isFavorite, disabled, onClick }: { isFavorite: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <Button
      variant="ghost"
      icon={favoriteIcon(isFavorite)}
      {...tip(isFavorite ? "Убрать из избранного" : "В избранное")}
      aria-pressed={isFavorite}
      className={isFavorite ? "is-liked" : undefined}
      disabled={disabled}
      onClick={onClick}
      data-testid="viewer-favorite"
    />
  );
}

const formatSeconds = (ms: number) => `${Math.round(ms / 1000)} с`;
const DetailRow = ({ label, children }: { label: string; children: ReactNode }) => <div className="detail-row"><dt>{label}</dt><dd>{children}</dd></div>;

function DetailsFailedRow({ generationId }: { generationId: string }) {
  const { data, isError, isFetching, refetch } = useGenerationDetails(generationId);
  if (data || !isError) return null;
  return (
    <DetailRow label="Подробности">
      Не загрузились <Button variant="secondary" size="sm" loading={isFetching} onClick={() => void refetch()}>Повторить</Button>
    </DetailRow>
  );
}

function RefThumbList({ refs, alt, testId }: { refs: GenerationReference[]; alt: string; testId?: string }) {
  return (
    <div className="info-block__refs" data-testid={testId}>
      {refs.map((ref) => <span key={ref.id} className="ref-thumb ref-thumb--static">{ref.thumbUrl && <img src={ref.thumbUrl} alt={alt} className="ref-thumb__img" />}</span>)}
    </div>
  );
}

function WorkThumb({ work, label }: { work: FeedItem; label: string }) {
  return <Link href={`/r/${work.id}`} className="ref-thumb work-thumb" {...tip(label)}>{work.thumbUrl && <img src={work.thumbUrl} alt="" className="ref-thumb__img" />}</Link>;
}

function VideoPlayer({ item }: { item: VideoFeedItem }) {
  const client = useQueryClient();
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLVideoElement>(null);
  const checkedRef = useRef(false);
  const ctrlRef = useRef<AbortController | null>(null);

  const handlePlaybackError = () => {
    setFailed(true);
    if (checkedRef.current) return;
    checkedRef.current = true;
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    void refreshIfVideoExpired(client, item, { signal: ctrl.signal });
  };

  useEffect(() => {
    const video = ref.current;
    if (video?.error) handlePlaybackError();
    return () => { video?.pause(); ctrlRef.current?.abort(); };
  }, []);

  if (failed) {
    return (
      <div className="viewer__failure viewer__failure--video" data-testid="viewer-video-failed">
        <p>Видео не проигралось в браузере.</p>
        <SaveResultButton item={item} look="text" />
      </div>
    );
  }
  return <video ref={ref} className="viewer__video" src={item.videoUrl ?? undefined} poster={item.previewUrl ?? undefined} controls autoPlay playsInline preload="auto" onError={handlePlaybackError} data-testid="viewer-video" />;
}

export function Frame({ item, frameRef, peek = false }: { item: FeedItem; frameRef?: RefObject<HTMLDivElement | null>; peek?: boolean }) {
  const placeholder = useMemo(() => placeholderOf(item.thumbhash), [item.thumbhash]);
  const [loaded, setLoaded] = useState(false);
  const [svgFailed, setSvgFailed] = useState(false);
  const svgUrl = item.kind === "image" && !svgFailed ? item.svgUrl : null;
  const transparent = item.kind === "image" && item.transparent === true;
  const savingPreview = useSavingPreview(item.id);
  return (
    <>
      <div className="viewer__backdrop" aria-hidden style={{ backgroundImage: placeholder ? `url(${placeholder})` : item.thumbUrl ? `url(${item.thumbUrl})` : undefined }} />
      <div
        ref={frameRef}
        className={`viewer__frame${transparent ? " transparent-bg" : ""}`}
        style={{ aspectRatio: `${item.width} / ${item.height}`, ["--frame-ratio" as string]: item.width / item.height, backgroundImage: placeholder && !transparent ? `url(${placeholder})` : undefined }}
        data-testid={peek ? undefined : "viewer-frame"}
        data-transparent={transparent || undefined}
      >
        {item.thumbUrl && !(transparent && loaded) && <img className="viewer__img" src={item.thumbUrl} alt="" width={item.width} height={item.height} />}
        {item.previewUrl && (
          <img className={`viewer__img viewer__img--full${loaded ? " is-loaded" : ""}`} src={svgUrl || item.previewUrl} alt={peek ? "" : item.prompt}
            width={item.width} height={item.height} decoding="async" onLoad={() => setLoaded(true)} onError={svgUrl ? () => setSvgFailed(true) : undefined}
            data-testid={peek ? undefined : "viewer-image"} />
        )}
        {!peek && item.kind === "video" && item.status === "ready" && !item.fileExpired && item.videoUrl && <VideoPlayer key={item.videoUrl} item={item} />}
        {!peek && item.kind === "video" && item.status === "ready" && item.fileExpired && (
          <p className="viewer__expired-banner" data-testid="viewer-video-expired"><Icon icon={ClockCounterClockwiseIcon} size={16} /><span>{VIDEO_EXPIRED_MESSAGE}</span></p>
        )}
        {item.status === "failed" && <p className="viewer__failure">{item.failure?.message}</p>}
        {item.status === "pending" && savingPreview && <img className="viewer__img viewer__img--saving" src={savingPreview} alt="" width={item.width} height={item.height} data-testid="viewer-saving-preview" />}
        {item.status === "pending" && (
          <p className={`viewer__failure${savingPreview ? " viewer__failure--saving" : ""}`} data-testid="viewer-pending">
            {isBackgroundRemoval(item) ? "Убираю фон…" : isImageEdit(item) ? "Сохраняю…" : item.kind === "video" ? "Видео создаётся" : "Изображение создаётся"}
          </p>
        )}
      </div>
    </>
  );
}

function FrameThumb({ label, frame }: { label: string; frame: GenerationReference }) {
  return (
    <figure className="frame-thumb">
      <span className="ref-thumb ref-thumb--static">{frame.thumbUrl && <img src={frame.thumbUrl} alt={label} className="ref-thumb__img" />}</span>
      <figcaption>{label}</figcaption>
    </figure>
  );
}

function OriginThumbs({ source, uploads, deleted, uploadTestId }: { source?: FeedItem | null; uploads: GenerationReference[]; deleted: boolean; uploadTestId: string }) {
  if (source) return <div className="info-block__refs"><WorkThumb work={source} label="Открыть исходную картинку" /></div>;
  if (uploads.length > 0) return <RefThumbList refs={uploads} alt="Исходное фото" testId={uploadTestId} />;
  return deleted ? <p className="info-block__muted">Исходная картинка удалена</p> : null;
}

function BasicMetaBlock({ item, extra }: { item: FeedItem; extra?: ReactNode }) {
  return (
    <section className="info-block">
      <dl className="details">
        <DetailRow label="Размер"><MonoNum>{item.width}×{item.height}</MonoNum></DetailRow>
        <DetailRow label="Создано">{formatDate(item.createdAt)}</DetailRow>
        <DetailsFailedRow generationId={item.generationId} />
        {extra}
      </dl>
    </section>
  );
}

const scaleLabel = (value: string | number) => (typeof value === "number" ? `×${value}` : value);

function UpscaleLinks({ item, details }: { item: FeedItem; details?: GenerationDetails }) {
  const upscale = details?.upscale ?? (item.kind === "image" ? item.upscale : undefined);
  const versions = details?.upscales ?? [];
  if (!upscale && versions.length === 0) return null;
  return (
    <>
      {upscale && (
        <section className="info-block" data-testid="viewer-upscale">
          <div className="info-block__head">
            <MonoLabel>{upscale.level ? `Увеличено до ${upscale.level}` : `Увеличено ×${upscale.factor}`}</MonoLabel>
          </div>
          <OriginThumbs source={details?.upscale?.source} uploads={details?.references ?? []} deleted={Boolean(details)} uploadTestId="viewer-upscale-upload" />
        </section>
      )}
      {versions.length > 0 && (
        <section className="info-block" data-testid="viewer-upscales">
          <div className="info-block__head"><MonoLabel>Увеличенные версии</MonoLabel></div>
          <div className="info-block__refs">
            {versions.map((v) => (
              <WorkThumb key={v.id} work={v} label={v.kind === "image" && v.upscale ? `Открыть увеличенную ${scaleLabel(v.upscale.level ?? v.upscale.factor)}` : "Открыть увеличенную"} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}

export function Details({ item, details, catalog }: { item: FeedItem; details?: GenerationDetails; catalog?: Catalog }) {
  const client = useQueryClient();
  const toast = useToast();
  const video = item.kind === "video" ? item : undefined;
  const videoRetention = video && video.status === "ready" && !video.fileExpired ? videoRetentionNotice(video.videoExpiresAt) : null;
  const model = video
    ? catalog?.video?.models.find((m) => m.id === item.modelId)
    : catalog?.models.find((m) => m.id === item.modelId);
  const imageModel = video ? undefined : catalog?.models.find((m) => m.id === item.modelId);
  const params = details?.params.kind === "video" ? undefined : details?.params;
  const quality = params?.quality && imageModel?.qualities.find((q) => q.id === params.quality)?.label;
  const format = params?.format?.toUpperCase();
  const frames = details?.frames;
  const copy = () => copyPrompt(client, item.generationId).then(
    () => toast.show({ message: "Промпт скопирован" }),
    () => toast.show({ message: "Не получилось скопировать — выделите текст и скопируйте вручную" }),
  );
  return (
    <div className="viewer__body">
      {videoRetention && (
        <p className={`viewer__retention${videoRetention.urgent ? " viewer__retention--urgent" : ""}`} data-urgent={videoRetention.urgent ? "true" : undefined} data-testid="viewer-video-retention">
          <Icon icon={ClockIcon} size={15} /><span>{videoRetention.text}</span>
        </p>
      )}
      {video && video.status === "ready" && video.fileExpired && (
        <p className="viewer__retention viewer__retention--expired" data-testid="viewer-video-expired-note">
          <Icon icon={ClockCounterClockwiseIcon} size={15} /><span>{VIDEO_EXPIRED_MESSAGE}</span>
        </p>
      )}
      <section className="info-block">
        <div className="info-block__head">
          <MonoLabel>Промпт</MonoLabel>
          <Button variant="ghost" size="sm" icon={CopyIcon} {...tip("Скопировать промпт")} onClick={copy} />
        </div>
        {(frames?.first || frames?.last) && (
          <div className="info-block__refs" data-testid="viewer-frames">
            {frames.first && <FrameThumb label="Первый кадр" frame={frames.first} />}
            {frames.last && <FrameThumb label="Последний кадр" frame={frames.last} />}
          </div>
        )}
        {details && details.references.length > 0 && <RefThumbList refs={details.references} alt="Референс" testId="viewer-references" />}
        <p className="info-block__prompt" data-testid="viewer-prompt"><PromptText prompt={details?.prompt ?? item.prompt} references={details?.references} /></p>
      </section>

      <UpscaleLinks item={item} details={details} />

      <section className="info-block">
        <div className="info-block__head"><MonoLabel>Параметры</MonoLabel></div>
        <dl className="details">
          <DetailRow label="Модель">{model?.name ?? (catalog && "Больше недоступна")}</DetailRow>
          {quality && <DetailRow label="Качество">{quality}</DetailRow>}
          {format && <DetailRow label="Формат">{format}</DetailRow>}
          {params?.background === "transparent" && <DetailRow label="Фон">Без фона</DetailRow>}
          {params?.webSearch && <DetailRow label="Поиск в интернете">Включён</DetailRow>}
          {video && <DetailRow label="Длительность"><MonoNum data-testid="viewer-duration">{video.durationMs === null ? "—" : formatSeconds(video.durationMs)}</MonoNum></DetailRow>}
          {video && <DetailRow label="Звук"><span data-testid="viewer-sound">{video.hasAudio === null ? "—" : video.hasAudio ? "Есть" : "Нет"}</span></DetailRow>}
          {details && !params?.upscale && <DetailRow label="Разрешение"><MonoNum>{details.params.resolution}</MonoNum></DetailRow>}
          {details && <DetailRow label="Пропорции"><MonoNum>{aspectLabel(details.params.aspect)}</MonoNum></DetailRow>}
          <DetailRow label="Размер">
            {item.status !== "ready" && details?.params.aspect === AUTO_ASPECT ? "Выберет модель" : <MonoNum>{item.width}×{item.height}</MonoNum>}
          </DetailRow>
          <DetailRow label="Создано">{formatDate(item.createdAt)}</DetailRow>
          <DetailsFailedRow generationId={item.generationId} />
          {details && item.status !== "failed" && (
            <DetailRow label="Стоимость">
              <span data-testid="viewer-cost">
                <Credits value={details.actualPrices?.[item.id] ?? (details.count === 1 ? details.priceTotal - details.refunded : Math.round(details.priceTotal / Math.max(1, details.count)))} />
              </span>
            </DetailRow>
          )}
        </dl>
      </section>
    </div>
  );
}

export function SheetDetails({ item, details }: { item: FeedItem; details?: GenerationDetails }) {
  return (
    <div className="viewer__body">
      <section className="info-block" data-testid="viewer-sheet">
        <div className="info-block__head"><MonoLabel>{CHARACTER_SHEET_LABEL}</MonoLabel></div>
        {details && details.references.length > 0 && <RefThumbList refs={details.references} alt="Фото карты" testId="viewer-references" />}
        <p className="info-block__prompt">Собрана из ваших фото без нейросети.</p>
      </section>
      <BasicMetaBlock item={item} />
    </div>
  );
}

export function ImageEditDetails({ item, details }: { item: FeedItem; details?: GenerationDetails }) {
  const colorEdit = isColorEdit(item), layersEdit = isLayersEdit(item), backgroundEdit = isBackgroundRemoval(item);
  const origin = backgroundEdit ? details?.background : layersEdit ? details?.layers : colorEdit ? details?.color : details?.crop;
  const image = details?.params && details.params.kind !== "video" ? details.params : undefined;
  const settings = image?.recipe ? recipeRows(image.recipe as EditRecipe) : legacyColorRows(image?.color);
  const label = editLabelOf(backgroundEdit ? "background" : layersEdit ? "layers" : colorEdit ? "color" : "crop");
  return (
    <div className="viewer__body">
      <section className="info-block" data-testid="viewer-crop-details">
        <div className="info-block__head"><MonoLabel>{label}</MonoLabel></div>
        <OriginThumbs source={origin?.source} uploads={details?.references ?? []} deleted={Boolean(origin)} uploadTestId="viewer-references" />
        {settings.length > 0 && (
          <dl className="details" data-testid="viewer-color-settings">
            {settings.map((row) => <DetailRow key={row.id} label={row.label}><MonoNum>{row.value}</MonoNum></DetailRow>)}
          </dl>
        )}
        {(!backgroundEdit || item.status === "ready") && (
          <p className="info-block__prompt">
            {backgroundEdit
              ? "Главный объект вырезан из исходной картинки нейросетью, фон прозрачный. Исходная осталась как была."
              : `${layersEdit ? "Собрано из слоёв исходной картинки" : colorEdit ? "Поправлено из исходной картинки" : "Вырезано из исходной картинки"} без нейросети, бесплатно. Исходная осталась как была.`}
          </p>
        )}
      </section>
      <UpscaleLinks item={item} details={details} />
      <BasicMetaBlock
        item={item}
        extra={backgroundEdit && details && <DetailRow label="Стоимость"><span data-testid="viewer-cost"><Credits value={details.priceTotal - details.refunded} /></span></DetailRow>}
      />
    </div>
  );
}

export function ResultDetails({ item, details, catalog }: { item: FeedItem; details?: GenerationDetails; catalog?: Catalog }) {
  if (isCharacterSheet(item)) return <SheetDetails item={item} details={details} />;
  if (isCrop(item) || isColorEdit(item) || isLayersEdit(item) || isBackgroundRemoval(item)) return <ImageEditDetails item={item} details={details} />;
  return <Details item={item} details={details} catalog={catalog} />;
}
