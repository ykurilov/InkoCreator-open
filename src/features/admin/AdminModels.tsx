import { useMemo, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, DotsSixVerticalIcon, PlusIcon, SparkleIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, EmptyState, Icon, MonoNum, SearchField, SegmentedControl, Skeleton, useToast } from "@ykurilov/ds-react";
import type { AdminModelsCatalog, AdminModelsKind } from "@shared/api/model-sets";
import { publicCatalog } from "@shared/catalog";
import { searchModels } from "@shared/model-search";
import type { ModelKind } from "@shared/model-sets";
import { studioCreditsOf, type PriceTable } from "@shared/price-calc";
import { videoCatalog } from "@shared/video-models";
import { videoPriceVersion } from "@shared/video-pricing";
import type { VideoModel } from "@shared/video-types";
import { useSortable } from "@/features/model-sets";
import { ApiRequestError } from "@/lib/api";
import { adminKeys, loadAdminModels, saveNovelty, saveStarter } from "./admin-api";
import { QueryLoadError } from "./admin-ui";
import { formatCredits, formatDay, noveltyLabel } from "./format";
import { markSavesFor, MarksOutdatedError, type MarkSaves, type MarksApi } from "./mark-saves";

const KINDS = [
  { value: "image", label: "Картинки" },
  { value: "video", label: "Видео" },
] as const;

type CatalogItem = {
  id: string;
  name: string;
  note: string;
  priceHint: string | null;
};

const marksApi: MarksApi = { starter: saveStarter, novelty: saveNovelty };

function imageMinPriceHint(modelId: string, priceTable: PriceTable, markup: number): string | null {
  const entry = priceTable.models[modelId];
  if (!entry) return null;
  let minEl = Infinity;
  for (const byRes of Object.values(entry.base)) {
    for (const byAspect of Object.values(byRes)) {
      for (const credits of Object.values(byAspect)) {
        if (credits > 0 && credits < minEl) minEl = credits;
      }
    }
  }
  return Number.isFinite(minEl) ? `от ${formatCredits(studioCreditsOf(minEl, markup))} кр.` : null;
}

function videoMinPriceHint(model: VideoModel, markup: number): string | null {
  let minEl = Infinity;
  for (const rate of model.rates) {
    if (rate.creditsPerSecond > 0 && rate.creditsPerSecond < minEl) minEl = rate.creditsPerSecond;
  }
  return Number.isFinite(minEl) ? `от ${formatCredits(studioCreditsOf(minEl, markup))} кр./сек` : null;
}

let cachedFallbackCatalog: AdminModelsCatalog | null = null;

function fallbackAdminCatalog(): AdminModelsCatalog {
  if (!cachedFallbackCatalog) {
    cachedFallbackCatalog = {
      ...publicCatalog(1),
      video: { priceVersion: videoPriceVersion(1, videoCatalog), models: videoCatalog },
    };
  }
  return cachedFallbackCatalog;
}

export function AdminModels() {
  const [kind, setKind] = useState<ModelKind>("image");
  const queryClient = useQueryClient();
  const markSaves = markSavesFor(queryClient, marksApi);
  const state = useQuery({
    queryKey: adminKeys.models,
    queryFn: async () => markSaves.fresher(await loadAdminModels()),
  });

  const serverCatalog = state.data?.catalog;
  const catalog =
    serverCatalog && serverCatalog.models.length > 0
      ? serverCatalog
      : state.data
        ? fallbackAdminCatalog()
        : undefined;
  const ready = Boolean(state.data && catalog);
  const loadError = state.error;

  const models: CatalogItem[] = useMemo(() => {
    if (!catalog) return [];
    if (kind === "image") {
      return catalog.models.map((m) => ({
        id: m.id,
        name: m.name,
        note: m.note,
        priceHint: imageMinPriceHint(m.id, catalog.priceTable, catalog.markup),
      }));
    }
    return (catalog.video?.models ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      note: m.note,
      priceHint: videoMinPriceHint(m, catalog.markup),
    }));
  }, [catalog, kind]);

  return (
    <section className="flex min-w-0 flex-col gap-4" aria-label="Модели">
      <h1 className="m-0 text-xl font-semibold">Модели</h1>
      <SegmentedControl
        aria-label="Вкладка"
        options={KINDS}
        value={kind}
        onValueChange={(v) => setKind(v as ModelKind)}
        className="self-start"
      />
      {!ready ? (
        loadError ? (
          <QueryLoadError
            title="Не загрузилось"
            message={loadError.message}
            loading={state.isFetching}
            onRetry={() => {
              void state.refetch();
            }}
          />
        ) : (
          <Skeleton label="Загружаем модели" />
        )
      ) : (
        <KindMarks key={kind} kind={kind} marks={state.data![kind]} models={models} markSaves={markSaves} />
      )}
    </section>
  );
}

type NoveltyInput = { modelId: string; on: boolean };

function KindMarks({
  kind,
  marks,
  models,
  markSaves,
}: {
  kind: ModelKind;
  marks: AdminModelsKind;
  models: CatalogItem[];
  markSaves: MarkSaves;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [onlyNovelties, setOnlyNovelties] = useState(false);

  const byId = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const starter = (markSaves.pending(kind) ?? marks.starter).filter((id) => byId.has(id));

  const failed = (error: unknown) => {
    if (error instanceof MarksOutdatedError) {
      if (!error.alreadyShown) toast.show({ message: error.message });
    } else {
      const conflict = error instanceof ApiRequestError && error.status === 409;
      toast.show({ message: conflict ? error.message : "Не удалось сохранить. Попробуйте ещё раз" });
    }
    void queryClient.invalidateQueries({ queryKey: adminKeys.models });
  };
  const saveStarterList = (ids: string[]) => markSaves.save(kind, ids, failed);
  const noveltyKey = ["admin", "novelty", kind];
  const noveltySave = useMutation({
    mutationKey: noveltyKey,
    mutationFn: ({ modelId, on }: NoveltyInput) => markSaves.novelty(kind, modelId, on),
    onError: failed,
  });
  const noveltyPending = useMutationState({
    filters: { mutationKey: noveltyKey, status: "pending" },
    select: (m) => (m.state.variables as NoveltyInput).modelId,
  });
  const sortable = useSortable(starter, saveStarterList);
  const now = new Date();

  const addToStarter = (model: CatalogItem) => {
    if (starter.includes(model.id)) return;
    const next = [...starter, model.id];
    saveStarterList(next);
    toast.show({ message: `«${model.name}» добавлена на позицию ${next.length}` });
  };

  const removeFromStarter = (model: CatalogItem) => {
    const previous = [...starter];
    const next = starter.filter((other) => other !== model.id);
    saveStarterList(next);
    toast.show({
      message: `Модель «${model.name}» убрана из стартового`,
      actionLabel: "Вернуть",
      onAction: () => saveStarterList(previous),
      duration: 8000,
    });
  };

  const moveStarter = (fromIndex: number, toIndex: number) => {
    if (toIndex < 0 || toIndex >= starter.length || fromIndex === toIndex) return;
    const next = [...starter];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    saveStarterList(next);
  };

  const activeNoveltyIds = useMemo(() => new Set(marks.novelties.map((n) => n.modelId)), [marks.novelties]);

  const filteredCatalog = useMemo(() => {
    const base = onlyNovelties ? models.filter((m) => activeNoveltyIds.has(m.id)) : models;
    return search.trim() ? searchModels(base, search) : base;
  }, [models, onlyNovelties, activeNoveltyIds, search]);

  return (
    <div className="grid gap-6 md:grid-cols-2 md:items-start">
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">
          Стартовый набор <MonoNum className="my-models__count">{starter.length}</MonoNum>
        </h2>
        <p className="m-0 text-sm text-[var(--yk-muted)]">
          Стартовый набор — модели, с которых начинают новые клиенты при первом входе, в этом порядке. Моделей лучше 5–7.
        </p>
        {starter.length > 0 ? (
          <ul className="my-models__list" aria-label="Стартовый набор" data-sortable-list="">
            {sortable.order.map((id, index) => {
              const model = byId.get(id)!;
              const canUp = index > 0;
              const canDown = index < sortable.order.length - 1;
              return (
                <li
                  key={id}
                  className={`my-models__row${sortable.draggingId === id ? " is-dragging" : ""}`}
                  data-sortable-row=""
                >
                  {starter.length > 1 && (
                    <button
                      type="button"
                      className="my-models__grip"
                      aria-label={`Переместить: ${model.name}`}
                      {...sortable.gripProps(id)}
                    >
                      <Icon icon={DotsSixVerticalIcon} size={16} />
                    </button>
                  )}
                  <MonoNum className="w-5 shrink-0 text-center text-xs text-[var(--yk-muted)]">{index + 1}</MonoNum>
                  <span className="my-models__text">
                    <span className="my-models__name admin-models__name">{model.name}</span>
                    {model.priceHint && <span className="text-xs text-[var(--yk-muted)]">{model.priceHint}</span>}
                  </span>
                  <span className="flex flex-none items-center gap-0.5">
                    {starter.length > 1 && (
                      <>
                        {index >= 2 && (
                          <button
                            type="button"
                            className="inline-flex h-8 cursor-pointer items-center justify-center rounded border-0 bg-transparent px-1.5 text-xs font-medium text-[var(--yk-muted)] hover:bg-[var(--yk-surface-2)] hover:text-[var(--yk-text)]"
                            aria-label={`На первое место: ${model.name}`}
                            title="На 1-е место"
                            onClick={() => moveStarter(index, 0)}
                          >
                            На 1-е
                          </button>
                        )}
                        <button
                          type="button"
                          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 text-[var(--yk-muted)] hover:bg-[var(--yk-surface-2)] hover:text-[var(--yk-text)] disabled:cursor-default disabled:opacity-30"
                          aria-label={`Поднять выше: ${model.name}`}
                          disabled={!canUp}
                          onClick={() => moveStarter(index, index - 1)}
                        >
                          <Icon icon={ArrowUpIcon} size={15} />
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 text-[var(--yk-muted)] hover:bg-[var(--yk-surface-2)] hover:text-[var(--yk-text)] disabled:cursor-default disabled:opacity-30"
                          aria-label={`Опустить ниже: ${model.name}`}
                          disabled={!canDown}
                          onClick={() => moveStarter(index, index + 1)}
                        >
                          <Icon icon={ArrowDownIcon} size={15} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="my-models__remove"
                      aria-label={`Убрать: ${model.name}`}
                      data-tip="Убрать из стартового набора"
                      onClick={() => removeFromStarter(model)}
                    >
                      <Icon icon={XIcon} size={16} />
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="my-models__empty">Пусто: новичок начнёт без набора. Добавьте модели из каталога</p>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        <h2 className="m-0 text-lg font-semibold">Каталог</h2>
        <p className="m-0 text-sm text-[var(--yk-muted)]">
          Новинка 14 дней показывает «Новое» и сама попадает в наборы всех, кто её не убирал.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[180px] flex-1">
            <SearchField
              aria-label="Поиск по каталогу моделей"
              placeholder="Поиск по названию или описанию"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onClear={() => setSearch("")}
              size="sm"
              kbd={null}
            />
          </div>
          <button
            type="button"
            aria-pressed={onlyNovelties}
            onClick={() => setOnlyNovelties((cur) => !cur)}
            className={`cursor-pointer rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
              onlyNovelties
                ? "border-[var(--yk-text)] bg-[var(--yk-text)] text-[var(--yk-bg)]"
                : "border-[var(--yk-border)] bg-[var(--yk-surface)] text-[var(--yk-text)]"
            }`}
          >
            Новинки ({activeNoveltyIds.size})
          </button>
        </div>

        {filteredCatalog.length === 0 ? (
          <EmptyState
            title="Модели не найдены"
            description="Попробуйте изменить запрос или снять фильтр новинок"
            actions={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setOnlyNovelties(false);
                }}
              >
                Показать все
              </Button>
            }
          />
        ) : (
          <ul className="my-models__list" aria-label="Каталог">
            {filteredCatalog.map((model) => {
              const novelty = marks.novelties.find((m) => m.modelId === model.id);
              const inStarter = starter.includes(model.id);
              return (
                <li key={model.id} className="my-models__row flex-wrap">
                  <span className="my-models__text">
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="my-models__name">{model.name}</span>
                      {model.priceHint && <span className="text-xs tabular-nums text-[var(--yk-muted)]">{model.priceHint}</span>}
                    </span>
                    {model.note && <span className="my-models__note">{model.note}</span>}
                    {novelty && (
                      <span className="text-xs font-medium text-[var(--yk-accent-text,var(--yk-accent))]">
                        {noveltyLabel(novelty.until, now)} · до {formatDay(novelty.until)}
                      </span>
                    )}
                  </span>
                  <span className="flex flex-none flex-wrap gap-2">
                    {inStarter ? (
                      <Button
                        variant="outline"
                        size="sm"
                        icon={CheckIcon}
                        aria-label={`Убрать из стартового: ${model.name}`}
                        title="Нажмите, чтобы убрать из стартового набора"
                        onClick={() => removeFromStarter(model)}
                      >
                        В стартовом
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={PlusIcon}
                        aria-label={`В стартовый набор: ${model.name}`}
                        onClick={() => addToStarter(model)}
                      >
                        В стартовый
                      </Button>
                    )}
                    <Button
                      variant={novelty ? "primary" : "secondary"}
                      size="sm"
                      icon={SparkleIcon}
                      aria-label={`Новинка: ${model.name}`}
                      aria-pressed={Boolean(novelty)}
                      title="На 14 дней для всех клиентов"
                      data-tip="На 14 дней для всех клиентов"
                      loading={noveltyPending.includes(model.id)}
                      onClick={() => !noveltyPending.includes(model.id) && noveltySave.mutate({ modelId: model.id, on: !novelty })}
                    >
                      Новинка
                    </Button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
