import { Suspense, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUpIcon, AtIcon, CheckerboardIcon, CropIcon,
  FilmStripIcon, FrameCornersIcon, ImageIcon, SlidersHorizontalIcon, SquareIcon, type Icon as PhosphorIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Banner, Button, Icon, useToast } from "@ykurilov/ds-react";
import { Link } from "wouter";
import { AUTO_ASPECT, aspectLabel, autoResolutions, qualityResolutionIssue, type PublicCatalog, type PublicModel } from "@shared/catalog-core";
import type { ModelKind } from "@shared/model-sets";
import type { VideoModel } from "@shared/video-types";
import { Credits, formatCredits, useCreditScale } from "@/app/BalanceChip";
import { tip } from "@/app/TipLayer";
import { preloadSending } from "@/features/feed/sending-store";
import { LazyModelPickerBody, preloadModelPicker } from "@/features/model-sets/lazy";
import type { PickerModel } from "@/features/model-sets/ModelPicker";
import { bumpUsage } from "@/features/model-sets/saves";
import { ReferenceStrip, StripNotice, referenceLimit, useReferenceDrop, useUploading, VIDEO_ONLY_IN_VIDEO_MODE, type ReferenceStripOptions } from "@/features/references";
import { fetchBootstrap, queryKeys } from "@/lib/bootstrap";
import { useMediaQuery } from "@/lib/useIsMobile";
import { formatVideoRetentionDays } from "@/lib/video-retention";
import { useSpendable } from "@/lib/wallet";
import { ModelTrigger, ParamControl, Stepper } from "./controls";
import { launchGeneration, lowestPriceOf, priceTotalOf, promptIssueOf, runBlockerOf, settingUnavailable, variantPriceOf } from "./launch";
import { MobileSettings } from "./MobileSettings";
import { ModeSwitch } from "./ModeSwitch";
import { Picker } from "./Picker";
import { PromptEditor, type PromptEditorHandle } from "./PromptEditor";
import { promptBar, usePromptBar, type PromptReference, type PromptSettings, type PromptState, type StudioCatalog, type VideoSettings } from "./store";
import { audioReferenceIds, resolveVideoPlan, videoPricingOf, videoReferenceIds } from "./video-draft";
import { droppedReasons, frameIssueMessage, notSentCount, notSentNote, perVariant, videoModelOptions, videoParamGroups, type DroppedReasons, type ParamGroup } from "./video-options";
import "./prompt-bar.css";

const COMPACT_QUERY = "(max-width: 700px), (max-height: 500px)";

function autoCaption(model: PublicModel, resolution: string, referenceCount: number): string {
  const allowed = autoResolutions(model, referenceCount) as string[];
  return `Кадр по промпту и референсам${allowed.includes(resolution) ? "" : ` · только ${allowed.join(", ")}`}`;
}

type Controls = {
  cost: number | null; modelIcon: PhosphorIcon; modelName: string; modelId: string; modelKind: ModelKind;
  modelOptions: PickerModel[]; onModel: (modelId: string) => void; groups: ParamGroup[];
  count: { value: number; max: number; onChange: (count: number) => void };
  placeholder: string; promptRequired: boolean; settingsMessage: string | null; blocked: boolean;
  references: ReferenceStripOptions; frames: { model: VideoModel; notSent: DroppedReasons } | null;
  notSentCount: number; notice: { text: string; testId: string; alert?: boolean } | null; uploadsLabel: string;
};

function imageControls(state: PromptState, catalog: PublicCatalog): Controls | null {
  const model = catalog.models.find((m) => m.id === state.modelId) ?? catalog.models[0];
  if (!model) return null;
  const refLimit = referenceLimit(model, state.references.length);
  const set = (patch: Partial<PromptSettings>) => promptBar.setSettings(patch, catalog);
  const qualityLabel = model.qualities.find((q) => q.id === state.quality)?.label;
  const cost = priceTotalOf(state, catalog);
  const pricedOption = (value: string, label: string, patch: Partial<PromptSettings>, unavailable?: string | null) =>
    unavailable ? { value, label, unavailable } : { value, label, caption: perVariant(variantPriceOf(state, patch, catalog)) };

  const groups: ParamGroup[] = [
    ...(model.qualities.length > 0 && qualityLabel ? [{
      title: "Качество", icon: SlidersHorizontalIcon, width: 240, current: qualityLabel, value: state.quality,
      onChange: (quality: string) => set({ quality: quality as PromptSettings["quality"] }),
      options: model.qualities.map((q) => pricedOption(q.id, q.label, { quality: q.id }, settingUnavailable(state, { quality: q.id }, catalog))),
    }] : []),
    {
      title: "Разрешение", icon: FrameCornersIcon, width: 220, current: state.resolution, value: state.resolution,
      onChange: (resolution: string) => set({ resolution: resolution as PromptSettings["resolution"] }),
      options: model.resolutions.map((r) => pricedOption(r, r, { resolution: r }, qualityResolutionIssue(model, state.quality, r) ?? settingUnavailable(state, { resolution: r }, catalog))),
    },
    {
      title: "Пропорции", icon: CropIcon, width: 300, current: aspectLabel(state.aspect), shapes: true, value: state.aspect,
      onChange: (aspect: string) => set({ aspect }),
      options: [
        ...(autoResolutions(model, state.references.length).length > 0 ? [{ value: AUTO_ASPECT, label: aspectLabel(AUTO_ASPECT), caption: autoCaption(model, state.resolution, state.references.length) }] : []),
        ...model.aspects.map((a) => {
          const unavailable = settingUnavailable(state, { aspect: a }, catalog);
          return unavailable ? { value: a, label: a, unavailable } : { value: a, label: a };
        }),
      ],
    },
    ...(model.transparency ? [{
      title: "Фон", icon: state.background ? CheckerboardIcon : SquareIcon, iconOnly: true, width: 260,
      current: state.background ? "Без фона" : "С фоном", value: state.background ?? "opaque",
      onChange: (v: string) => set({ background: v === "transparent" ? "transparent" : undefined }),
      options: [
        { value: "opaque", label: "С фоном", caption: "Обычная картинка" },
        { value: "transparent", label: "Без фона", caption: "Прозрачный фон в PNG — для логотипов, наклеек, вырезанных предметов" },
      ],
    }] : []),
  ];

  return {
    cost, modelIcon: ImageIcon, modelName: model.name, modelId: model.id, modelKind: "image",
    modelOptions: catalog.models.map((m) => {
      const lowest = lowestPriceOf(m, catalog);
      return {
        id: m.id, name: m.name, note: m.note, icon: ImageIcon,
        meta: lowest === null ? undefined : <>от <Credits value={lowest} size={12} /></>,
      };
    }),
    onModel: (modelId) => set({ modelId }),
    groups,
    count: { value: state.count, max: model.maxCount, onChange: (count) => set({ count }) },
    placeholder: "Опишите изображение…",
    promptRequired: true,
    settingsMessage: cost === null ? "Такое сочетание параметров недоступно" : null,
    blocked: refLimit.excess > 0,
    references: { max: refLimit.max, canAdd: model.maxReferences > 0, slots: { image: Math.max(0, refLimit.max - state.references.length), video: 0 }, videoBlock: VIDEO_ONLY_IN_VIDEO_MODE },
    frames: null,
    notSentCount: 0,
    notice: refLimit.message ? { text: refLimit.message, testId: "reference-limit", alert: true } : null,
    uploadsLabel: "Загружаем референсы…",
  };
}

function videoReferenceSlots(model: VideoModel, references: PromptReference[]): Pick<ReferenceStripOptions, "slots" | "videoBlock" | "audioBlock"> {
  const videos = references.filter((r) => r.kind === "video").length;
  const audios = references.filter((r) => r.kind === "audio").length;
  const { videos: clips, audios: tracks } = model.limits;
  return {
    slots: { image: Math.max(0, model.limits.references - (references.length - videos - audios)), video: clips ? Math.max(0, clips.max - videos) : 0, audio: tracks ? Math.max(0, tracks.max - audios) : 0 },
    videoBlock: clips ? null : `${model.name} не берёт видео в референсы`,
    audioBlock: tracks ? null : `${model.name} не берёт аудио`,
  };
}

function videoControls(state: PromptState, catalog: StudioCatalog): Controls | null {
  if (!catalog.video || catalog.video.models.length === 0) return null;
  const videoCatalog = catalog as PublicCatalog & { video: NonNullable<StudioCatalog["video"]> };
  const resolved = resolveVideoPlan(state.video, videoCatalog);
  if (!resolved) return null;
  const { model, plan } = resolved;
  const change = (patch: Partial<VideoSettings>) => promptBar.setVideoSettings(patch, videoCatalog);
  const videoIds = videoReferenceIds(state.video.references);
  const dropped = droppedReasons(plan, model.name, videoIds, audioReferenceIds(state.video.references));
  const note = notSentNote(dropped);
  return {
    cost: plan.price.total, modelIcon: FilmStripIcon, modelName: model.name, modelId: model.id, modelKind: "video",
    modelOptions: videoModelOptions(videoCatalog.video.models, videoPricingOf(videoCatalog)).map((o) => ({
      id: o.value, name: o.label, note: typeof o.caption === "string" ? o.caption : "", meta: o.meta, icon: FilmStripIcon,
    })),
    onModel: (modelId) => change({ modelId }),
    groups: videoParamGroups(state.video, videoCatalog, plan, change),
    count: { value: state.video.count, max: 4, onChange: (count) => change({ count }) },
    placeholder: "Опишите движение, камеру и звук…",
    promptRequired: plan.promptRequired,
    settingsMessage: frameIssueMessage(plan, model.name, videoIds),
    blocked: false,
    references: { notSent: dropped.references, canAdd: model.limits.references > 0 || model.limits.videos !== null || model.limits.audios !== null, ...videoReferenceSlots(model, state.video.references) },
    frames: { model, notSent: dropped },
    notSentCount: notSentCount(dropped),
    notice: note ? { text: note, testId: "video-plan-note" } : null,
    uploadsLabel: "Загружаем кадры и референсы…",
  };
}

function RunMath({ count, cost }: { count: number; cost: number | null }) {
  const scale = useCreditScale();
  if (cost === null || !Number.isInteger(cost / count)) return null;
  return <span className="run-math" data-testid="run-variants">{count} × {formatCredits(cost / count, scale)} = <Credits value={cost} size={12} /></span>;
}

const prepareLaunchChunks = () => { preloadModelPicker(); preloadSending(); };

export function PromptBar() {
  const client = useQueryClient(), toast = useToast(), state = usePromptBar(), uploading = useUploading();
  const editorRef = useRef<PromptEditorHandle>(null), inFlight = useRef(false);
  const [sending, setSending] = useState(false);
  const mobile = useMediaQuery(COMPACT_QUERY);
  const { data: catalog } = useQuery({ queryKey: queryKeys.catalog, queryFn: async () => (await fetchBootstrap()).catalog, staleTime: Infinity });
  const { data: bootstrap } = useQuery({ queryKey: queryKeys.bootstrap, queryFn: fetchBootstrap, staleTime: Infinity });
  const videoRetentionDays = bootstrap?.videoRetentionDays ?? 0, balance = useSpendable();
  useLayoutEffect(() => { if (catalog) promptBar.setCatalog(catalog); }, [catalog]);

  const controls = catalog ? (state.mode === "video" ? videoControls(state, catalog) : imageControls(state, catalog)) : null;
  const drop = useReferenceDrop(controls?.references ?? { canAdd: false, videoBlock: null });
  if (!catalog) return null;

  const setMode = (mode: typeof state.mode) => promptBar.setMode(mode);
  if (!controls) {
    const adminKeysLink = bootstrap?.user.role === "admin" ? (
      <> <Link href="/settings/admin/keys" className="prompt-bar__admin-link" data-testid="generation-blocked-keys-link">Открыть ключи и наборы</Link></>
    ) : null;
    if (catalog.models.length === 0 && (catalog.video?.models.length ?? 0) === 0) {
      return (
        <Banner tone="neutral" className="prompt-bar__blocked" data-testid="generation-blocked">
          {bootstrap?.generationBlocked?.message ?? "Нет доступных моделей для генерации"}{adminKeysLink}
        </Banner>
      );
    }
    return (
      <section className="prompt-bar prompt-bar--empty-mode" aria-label="Новая генерация" data-testid="prompt-bar" data-mode={state.mode}>
        <div className="prompt-bar__main">
          <div className="prompt-bar__top"><ModeSwitch mode={state.mode} onChange={setMode} /></div>
          <Banner tone="neutral" data-testid="prompt-bar-mode-unavailable">
            {state.mode === "video" ? "Модели видео недоступны в вашем наборе ключей" : "Модели изображений недоступны в вашем наборе ключей"}{adminKeysLink}
          </Banner>
        </div>
      </section>
    );
  }

  const { cost } = controls;
  const lowBalancePrefix = catalog.creditCurrency ? "Недостаточно средств" : "Не хватает кредитов";
  const blocker = runBlockerOf({
    settingsMessage: controls.settingsMessage,
    mentionIssue: promptIssueOf(state, catalog),
    referencesBlocked: controls.blocked,
    enough: cost !== null && balance >= cost,
    creditsText: mobile ? `${lowBalancePrefix}: на счёте ${formatCredits(balance, catalog)}` : lowBalancePrefix,
    promptMissing: controls.promptRequired && state.prompt.trim().length === 0,
    uploading: uploading ? controls.uploadsLabel : null,
  });
  const canRun = blocker === null;

  const run = async () => {
    if (!canRun || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    try {
      const launched = promptBar.get();
      const result = await launchGeneration(client, launched, catalog);
      if (result.joined) return;
      if (result.ok) bumpUsage(client, launched.mode === "video" ? "video" : "image", launched.mode === "video" ? launched.video.modelId : launched.modelId);
      if (result.ok && result.notice) toast.show({ message: result.notice });
      if (!result.ok) toast.show({ message: result.message });
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  const stepper = <Stepper {...controls.count} />;
  const runButton = (
    <Button className="run-button" onClick={() => void run()} disabled={!canRun} loading={sending} kbd={null}
      data-tip={blocker?.text ?? "Создать · ⌘↵"} data-testid="run-button">
      <span className="run-button__label">Создать</span>
      <Icon icon={ArrowUpIcon} size={18} className="run-button__arrow" aria-hidden="true" />
      {cost !== null && <span className="run-button__price"><Credits value={cost} className="run-button__cost" /></span>}
    </Button>
  );
  const mentionButton = (
    <Button variant="secondary" size="sm" icon={AtIcon} className="mention-button" {...tip("Сослаться на референс · @")}
      onPointerDown={(e) => e.preventDefault()} onClick={() => editorRef.current?.openMentions()} data-testid="mention-button" />
  );

  return (
    <section className="prompt-bar" aria-label="Новая генерация" data-testid="prompt-bar" data-mode={state.mode} onFocusCapture={prepareLaunchChunks} onPointerEnter={prepareLaunchChunks} {...drop}>
      <div className="prompt-bar__main">
        <div className="prompt-bar__top">
          <ModeSwitch mode={state.mode} onChange={setMode} />
          <span className="ref-strip__sep" aria-hidden="true" />
          <ReferenceStrip frames={controls.frames} references={controls.references} notSentCount={controls.notSentCount} />
          {mobile && mentionButton}
        </div>
        {controls.notice && <StripNotice {...controls.notice} />}

        <PromptEditor ref={editorRef} value={state.prompt} onChange={(p) => promptBar.setPrompt(p)} references={state.references}
          otherReferences={state.otherReferences} notSent={controls.references.notSent} placeholder={controls.placeholder} onSubmit={() => void run()} />

        {blocker?.shown && <span className="prompt-bar__warn" data-testid="run-blocker">{blocker.text}</span>}

        <div className="prompt-bar__params">
          {!mobile && mentionButton}
          <Picker title="Модель" value={controls.modelId} onChange={controls.onModel} width={500}
            content={({ choose, mobile: compact }) => (
              <Suspense fallback={null}>
                <LazyModelPickerBody kind={controls.modelKind} models={controls.modelOptions} value={controls.modelId} onChoose={choose} mobile={compact} />
              </Suspense>
            )}
            trigger={({ open, toggle }) => <ModelTrigger icon={controls.modelIcon} label={controls.modelName} open={open} toggle={toggle} />} />
          {mobile ? (
            <MobileSettings groups={controls.groups} count={stepper} variants={controls.count.value} math={<RunMath count={controls.count.value} cost={cost} />} />
          ) : (
            <>{controls.groups.map((g) => <ParamControl key={g.title} group={g} />)}{stepper}</>
          )}
          {mobile && runButton}
        </div>
        {state.mode === "video" && videoRetentionDays > 0 && (
          <p className="prompt-bar__retention" data-testid="prompt-video-retention">
            Готовые видеофайлы хранятся {formatVideoRetentionDays(videoRetentionDays)} — скачивайте заранее
          </p>
        )}
      </div>
      {!mobile && runButton}
    </section>
  );
}
