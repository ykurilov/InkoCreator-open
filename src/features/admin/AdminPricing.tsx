import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Banner,
  Button,
  Chip,
  EmptyState,
  SearchField,
  SegmentedControl,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  TextField,
} from "@ykurilov/ds-react";
import { ELEVENLABS_PRICES } from "@shared/elevenlabs-prices";
import { normalizeSearch } from "@shared/model-search";
import { studioCreditsOf } from "@shared/price-calc";
import type { AdminPricing as Pricing, ElevenLabsPricingResponse } from "@shared/api/key-sets";
import type { VideoModel, VideoRate } from "@shared/video-types";
import { adminKeys, loadElevenLabsPricing, loadPricing, saveElevenLabsOverrides, savePricing } from "./admin-api";
import { ErrorBanner, QueryLoadError } from "./admin-ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatCredits, formatMarkup } from "./format";
import { MARKUP_RANGE_ERROR, markupText, parseMarkup } from "./markup";
import {
  calculateVideoOrderPrice,
  cellsOf,
  getElModelMap,
  modelMinClientPrice,
  summarizeDraftChanges,
  syncElevenLabsDraft,
  syncRateDraft,
  videoSampleDurations,
  type ElevenLabsEffective,
  type PriceCell,
  type RateDraft,
} from "./pricing-draft";

export function AdminPricing() {
  const pricing = useQuery({ queryKey: adminKeys.pricing, queryFn: loadPricing });
  const prices = useQuery({ queryKey: adminKeys.elevenLabsPricing, queryFn: loadElevenLabsPricing });

  if (!pricing.data || !prices.data) {
    if (pricing.isPending || prices.isPending) return <Skeleton label="Загружаем цены" />;
    return (
      <QueryLoadError
        title="Цены не загрузились"
        message={(pricing.error ?? prices.error)?.message}
        loading={pricing.isFetching || prices.isFetching}
        onRetry={() => {
          void pricing.refetch();
          void prices.refetch();
        }}
      />
    );
  }

  return (
    <AdminPricingContent
      pricing={pricing.data}
      prices={prices.data}
      refetchError={pricing.error ?? prices.error}
      refetching={pricing.isFetching || prices.isFetching}
      onRetry={() => {
        void pricing.refetch();
        void prices.refetch();
      }}
    />
  );
}

function AdminPricingContent({
  pricing,
  prices,
  refetchError,
  refetching,
  onRetry,
}: {
  pricing: Pricing;
  prices: ElevenLabsPricingResponse;
  refetchError: Error | null;
  refetching: boolean;
  onRetry: () => void;
}) {
  const [rateDraft, setRateDraft] = useState<RateDraft>(() => ({ markupInput: markupText(pricing.priceMarkup), synced: pricing }));

  useEffect(() => setRateDraft((cur) => syncRateDraft(cur, pricing)), [pricing]);

  const parsedMarkup = parseMarkup(rateDraft.markupInput);
  const savedMarkup = pricing.priceMarkup;
  const previewMarkup = parsedMarkup.ok && parsedMarkup.value !== null ? parsedMarkup.value : savedMarkup;

  return (
    <>
      <h1 className="m-0 text-xl font-semibold">Цены</h1>
      {refetchError && (
        <Banner tone="danger" title="Не удалось обновить цены в фоне">
          {refetchError.message}{" "}
          <Button variant="link" size="sm" loading={refetching} onClick={onRetry}>
            Повторить
          </Button>
        </Banner>
      )}
      <RateForm
        pricing={pricing}
        effective={prices.effective}
        draft={rateDraft}
        onDraftChange={setRateDraft}
        savedMarkup={savedMarkup}
        previewMarkup={previewMarkup}
      />
      <ElevenLabsPrices data={prices} savedMarkup={savedMarkup} previewMarkup={previewMarkup} />
    </>
  );
}

type PreviewSample = {
  id: string;
  label: string;
  nowCredits: number;
  nextCredits: number;
};

function buildPopularSamples(effective: ElevenLabsEffective, savedMarkup: number, previewMarkup: number): PreviewSample[] {
  const modelMap = getElModelMap();
  const samples: PreviewSample[] = [];

  const nb2 = effective.images["gemini-3.1-flash-image"]?.credits.standard?.["1K"]?.["*"];
  if (nb2 !== undefined) {
    samples.push({
      id: "nb2",
      label: `${modelMap.get("gemini-3.1-flash-image")?.name ?? "Nano Banana 2"} (1K)`,
      nowCredits: studioCreditsOf(nb2, savedMarkup),
      nextCredits: studioCreditsOf(nb2, previewMarkup),
    });
  }

  const gpt25 = effective.images["gpt-image-2.5-sunburst"]?.credits.medium?.["1K"]?.["*"];
  if (gpt25 !== undefined) {
    samples.push({
      id: "gpt25",
      label: `${modelMap.get("gpt-image-2.5-sunburst")?.name ?? "GPT Image 2.5 Sunburst"} (Обычное · 1K)`,
      nowCredits: studioCreditsOf(gpt25, savedMarkup),
      nextCredits: studioCreditsOf(gpt25, previewMarkup),
    });
  }

  const veoInfo = modelMap.get("veo-3.1-fast-generate-001");
  const veoRates = effective.videos["veo-3.1-fast-generate-001"];
  if (veoInfo?.videoModel && veoRates && veoRates.length > 0) {
    const nowCredits = calculateVideoOrderPrice(veoInfo.videoModel, veoRates, 0, 8, savedMarkup);
    const nextCredits = calculateVideoOrderPrice(veoInfo.videoModel, veoRates, 0, 8, previewMarkup);
    if (nowCredits !== null && nextCredits !== null) {
      samples.push({
        id: "veo",
        label: `${veoInfo.name} (${veoRates[0]!.resolution} · 8 с)`,
        nowCredits,
        nextCredits,
      });
    }
  }

  return samples;
}

function RateForm({
  pricing,
  effective,
  draft,
  onDraftChange,
  savedMarkup,
  previewMarkup,
}: {
  pricing: Pricing;
  effective: ElevenLabsEffective;
  draft: RateDraft;
  onDraftChange: (updater: RateDraft | ((cur: RateDraft) => RateDraft)) => void;
  savedMarkup: number;
  previewMarkup: number;
}) {
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(false);

  const { markupInput } = draft;
  const markup = parseMarkup(markupInput);
  const markupValid = markup.ok && markup.value !== null;

  const save = useMutation({
    mutationFn: () => savePricing({ priceMarkup: markup.ok && markup.value !== null ? markup.value : pricing.priceMarkup }),
    onSuccess: (next) => {
      onDraftChange({ markupInput: markupText(next.priceMarkup), synced: next });
      queryClient.setQueryData(adminKeys.pricing, next);
      setSaved(true);
    },
  });
  const changed = markupValid && markup.ok && markup.value !== pricing.priceMarkup;
  const previewDiffers = previewMarkup !== savedMarkup;
  const samples = useMemo(() => buildPopularSamples(effective, savedMarkup, previewMarkup), [effective, savedMarkup, previewMarkup]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    if (!changed || save.isPending) return;
    save.mutate();
  };

  return (
    <form className="flex max-w-2xl flex-col gap-3" onSubmit={submit} aria-label="Общая наценка" data-testid="admin-pricing-form">
      <h2 className="m-0 text-base font-semibold">Общая наценка</h2>
      <TextField
        label="Общая наценка"
        inputMode="decimal"
        hint="Цена в студии = кредиты ElevenLabs × 0,1 × наценка (при наценке 1: 10 кредитов ElevenLabs = 1 кредит студии)"
        value={markupInput}
        onChange={(e) => {
          setSaved(false);
          onDraftChange((c) => ({ ...c, markupInput: e.target.value }));
        }}
        error={!markup.ok ? markup.error : markup.value === null ? MARKUP_RANGE_ERROR : undefined}
      />
      <p className="m-0 text-xs text-[var(--yk-muted)]">
        Общая наценка действует для всех клиентов, у которых не задана персональная наценка.
      </p>

      {samples.length > 0 && (
        <div
          className="rounded-lg border border-[var(--yk-border)] bg-[var(--yk-surface-2)] p-3 text-sm"
          data-testid="admin-pricing-preview"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-[var(--yk-muted)]">
            <span>Ориентир по популярным моделям</span>
            <span>
              Сейчас: {formatMarkup(savedMarkup)}
              {previewDiffers ? ` → Станет: ${formatMarkup(previewMarkup)}` : ""}
            </span>
          </div>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {samples.map((sample) => (
              <li key={sample.id} className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-[var(--yk-text)]">{sample.label}</span>
                <span className="tabular-nums">
                  {previewDiffers ? (
                    <>
                      <span className="text-[var(--yk-muted)]">{formatCredits(sample.nowCredits)} кр.</span>
                      {" → "}
                      <strong className="font-semibold text-[var(--yk-text)]">{formatCredits(sample.nextCredits)} кр.</strong>
                    </>
                  ) : (
                    <span className="font-medium text-[var(--yk-text)]">{formatCredits(sample.nowCredits)} кр.</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!changed}>
          Сохранить
        </Button>
      </div>
      <ErrorBanner error={save.error} />
      {saved && !save.error && (
        <Banner role="status" data-testid="admin-pricing-saved">
          Сохранено. Открытые вкладки клиентов обновят цены сами
        </Banner>
      )}
    </form>
  );
}

const clone = <T,>(v: T): T => structuredClone(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const KIND_FILTER_OPTIONS = [
  { value: "all", label: "Все" },
  { value: "image", label: "Картинки" },
  { value: "video", label: "Видео" },
] as const;

type KindFilter = "all" | "image" | "video";
type StatusFilter = "all" | "custom" | "unsaved" | "invalid";

function VideoOrderPreview({
  videoModel,
  rates,
  savedMarkup,
  previewMarkup,
}: {
  videoModel: VideoModel;
  rates: readonly VideoRate[];
  savedMarkup: number;
  previewMarkup: number;
}) {
  const durations = useMemo(() => videoSampleDurations(videoModel.duration), [videoModel.duration]);
  const [duration, setDuration] = useState<number>(() => durations[Math.min(1, durations.length - 1)] ?? durations[0] ?? 5);
  const [rateIndex, setRateIndex] = useState(0);

  const safeRateIndex = rateIndex < rates.length ? rateIndex : 0;
  const activeDuration = durations.includes(duration) ? duration : durations[0] ?? 5;
  const activeRate = rates[safeRateIndex];
  const previewPrice = calculateVideoOrderPrice(videoModel, rates, safeRateIndex, activeDuration, previewMarkup);
  const savedPrice = calculateVideoOrderPrice(videoModel, rates, safeRateIndex, activeDuration, savedMarkup);
  const previewDiffers = previewMarkup !== savedMarkup;

  if (!activeRate || previewPrice === null || savedPrice === null) return null;

  const rateLabel = (r: VideoRate) => `${r.resolution}${r.sound === null ? "" : r.sound ? " со звуком" : " без звука"}`;

  return (
    <div
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--yk-border)] bg-[var(--yk-surface-2)] px-3 py-2 text-xs"
      data-testid="admin-video-order-preview"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-[var(--yk-muted)]">Пример заказа:</span>
        {rates.length > 1 && (
          <select
            aria-label={`Тариф для примера ${videoModel.name}`}
            value={safeRateIndex}
            onChange={(e) => setRateIndex(Number(e.target.value))}
            className="rounded border border-[var(--yk-border)] bg-[var(--yk-surface)] px-2 py-1 text-xs text-[var(--yk-text)]"
          >
            {rates.map((r, idx) => (
              <option key={idx} value={idx}>
                {rateLabel(r)}
              </option>
            ))}
          </select>
        )}
        <div className="inline-flex flex-wrap gap-1" role="group" aria-label={`Длительность для примера ${videoModel.name}`}>
          {durations.map((sec) => {
            const active = sec === activeDuration;
            return (
              <button
                key={sec}
                type="button"
                aria-pressed={active}
                onClick={() => setDuration(sec)}
                className={`cursor-pointer rounded border px-2 py-0.5 text-xs font-medium ${
                  active
                    ? "border-[var(--yk-text)] bg-[var(--yk-text)] text-[var(--yk-bg)]"
                    : "border-[var(--yk-border)] bg-[var(--yk-surface)] text-[var(--yk-text)]"
                }`}
              >
                {sec} с
              </button>
            );
          })}
        </div>
      </div>
      <div className="tabular-nums text-sm">
        {previewDiffers ? (
          <>
            <strong className="font-semibold text-[var(--yk-text)]">
              при {formatMarkup(previewMarkup)}: {formatCredits(previewPrice)} кр.
            </strong>{" "}
            <span className="text-xs text-[var(--yk-muted)]">(сейчас {formatCredits(savedPrice)} кр.)</span>
          </>
        ) : (
          <strong className="font-semibold text-[var(--yk-text)]">{formatCredits(savedPrice)} кр.</strong>
        )}
      </div>
    </div>
  );
}

function ElevenLabsPrices({
  data,
  savedMarkup,
  previewMarkup,
}: {
  data: ElevenLabsPricingResponse;
  savedMarkup: number;
  previewMarkup: number;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => ({
    working: clone(data.effective),
    texts: {} as Record<string, string>,
    invalid: new Set<string>(),
    synced: data.effective,
  }));
  const [resetting, setResetting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [openModels, setOpenModels] = useState<Set<string>>(() => new Set());
  const containerRef = useRef<HTMLElement>(null);

  useEffect(() => setDraft((cur) => syncElevenLabsDraft(cur, data.effective)), [data.effective]);

  const { working, texts, invalid } = draft;
  const cells = useMemo(() => cellsOf(working), [working]);
  const defaults = ELEVENLABS_PRICES;
  const modelMap = getElModelMap();

  const models = useMemo(() => {
    const unique = [...new Set(cells.map((c) => c.model))];
    return unique.map((elModel) => {
      const modelCells = cells.filter((c) => c.model === elModel);
      const info = modelMap.get(elModel);
      const kind = info?.kind ?? modelCells[0]!.kind;
      const name = info?.name ?? elModel;
      return { elModel, name, kind, videoModel: info?.videoModel, cells: modelCells };
    });
  }, [cells, modelMap]);

  const summary = useMemo(
    () => summarizeDraftChanges(cells, working, data.effective, defaults, invalid),
    [cells, working, data.effective, defaults, invalid],
  );

  const overrides = () => ({
    images: Object.fromEntries(Object.entries(working.images).filter(([m, p]) => !same(p, defaults.images[m]))),
    videos: Object.fromEntries(Object.entries(working.videos).filter(([m, r]) => !same(r, defaults.videos[m]))),
  });
  const dirty = !same(working, data.effective);
  const hasUnsaved = dirty || invalid.size > 0;

  const save = useMutation({
    mutationFn: (body: ReturnType<typeof overrides>) => saveElevenLabsOverrides(body),
    onMutate: () => setSaved(false),
    onSuccess: (next) => {
      setDraft({ working: clone(next.effective), texts: {}, invalid: new Set(), synced: next.effective });
      queryClient.setQueryData(adminKeys.elevenLabsPricing, next);
      setResetting(false);
      setSaved(true);
    },
  });

  const edit = (cell: PriceCell, text: string) => {
    setSaved(false);
    const value = Number(text.trim());
    const ok = text.trim() !== "" && Number.isInteger(value) && value > 0 && value <= 10_000_000;
    setDraft((cur) => {
      const nextInvalid = new Set(cur.invalid);
      if (ok) nextInvalid.delete(cell.key);
      else nextInvalid.add(cell.key);
      const nextWorking = ok ? clone(cur.working) : cur.working;
      if (ok) cell.write(nextWorking, value);
      return { ...cur, working: nextWorking, texts: { ...cur.texts, [cell.key]: text }, invalid: nextInvalid };
    });
  };

  const resetCell = (cell: PriceCell) => {
    const fallback = cell.read(defaults);
    if (fallback === undefined) return;
    setSaved(false);
    setDraft((cur) => {
      const nextInvalid = new Set(cur.invalid);
      nextInvalid.delete(cell.key);
      const nextWorking = clone(cur.working);
      cell.write(nextWorking, fallback);
      const { [cell.key]: _removed, ...restTexts } = cur.texts;
      return { ...cur, working: nextWorking, texts: restTexts, invalid: nextInvalid };
    });
  };

  const discardDraft = () => {
    setSaved(false);
    setDraft({ working: clone(data.effective), texts: {}, invalid: new Set(), synced: data.effective });
    if (statusFilter === "unsaved" || statusFilter === "invalid") setStatusFilter("all");
  };

  const toggleModel = (elModel: string) => {
    setOpenModels((cur) => {
      const next = new Set(cur);
      if (next.has(elModel)) next.delete(elModel);
      else next.add(elModel);
      return next;
    });
  };

  const focusFirstError = () => {
    const first = summary.firstInvalidCell;
    if (!first) return;
    setSearch("");
    setKindFilter("all");
    setStatusFilter("all");
    setOpenModels((cur) => new Set(cur).add(first.model));
    requestAnimationFrame(() => {
      const selector = `[data-cell-key="${CSS.escape(first.key)}"] input`;
      const inputs = [...(containerRef.current?.querySelectorAll<HTMLInputElement>(selector) ?? [])];
      const visibleInput = inputs.find((el) => el.offsetParent !== null) ?? inputs[0];
      if (visibleInput) {
        visibleInput.scrollIntoView({ behavior: "smooth", block: "center" });
        visibleInput.focus();
      }
    });
  };

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    const normQ = normalizeSearch(search);
    return models.filter((m) => {
      if (kindFilter !== "all" && m.kind !== kindFilter) return false;
      if (statusFilter === "custom" && !summary.customModels.has(m.elModel)) return false;
      if (statusFilter === "unsaved" && !summary.unsavedModels.has(m.elModel)) return false;
      if (statusFilter === "invalid" && !summary.invalidModels.has(m.elModel)) return false;
      if (q) {
        const matchRaw = m.name.toLowerCase().includes(q) || m.elModel.toLowerCase().includes(q);
        const matchNorm = normQ.length > 0 && (normalizeSearch(m.name).includes(normQ) || normalizeSearch(m.elModel).includes(normQ));
        if (!matchRaw && !matchNorm) return false;
      }
      return true;
    });
  }, [models, kindFilter, statusFilter, search, summary]);

  const hasOverrides = Object.keys(data.overrides.images ?? {}).length + Object.keys(data.overrides.videos ?? {}).length > 0;
  const previewDiffers = previewMarkup !== savedMarkup;
  const hasActiveFilter = search.trim() !== "" || kindFilter !== "all" || statusFilter !== "all";

  const renderClientPrice = (elCredits: number, isInvalid: boolean) => {
    if (isInvalid) return "—";
    const currentPrice = formatCredits(studioCreditsOf(elCredits, savedMarkup));
    if (!previewDiffers) return `${currentPrice} кр.`;
    const nextPrice = formatCredits(studioCreditsOf(elCredits, previewMarkup));
    return (
      <span className="inline-flex flex-col items-end">
        <span className="font-medium text-[var(--yk-text)]">
          при {formatMarkup(previewMarkup)}: {nextPrice} кр.
        </span>
        <span className="text-xs font-normal text-[var(--yk-muted)]">(сейчас {currentPrice} кр.)</span>
      </span>
    );
  };

  const toggleStatusFilter = (next: Exclude<StatusFilter, "all">) => {
    setStatusFilter((cur) => (cur === next ? "all" : next));
  };

  return (
    <section ref={containerRef} className="flex flex-col gap-3 pb-4" aria-label="Цены ElevenLabs" data-testid="admin-el-prices">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-base font-semibold">Цены ElevenLabs</h2>
        {hasOverrides && (
          <Button variant="outline" size="sm" onClick={() => setResetting(true)}>
            Вернуть встроенные для всех моделей
          </Button>
        )}
      </div>
      <p className="m-0 max-w-[70ch] text-sm text-[var(--yk-muted)]">
        Слева — кредиты ElevenLabs. В столбце «Клиенту» — стоимость в кредитах студии при общей наценке{" "}
        {formatMarkup(previewMarkup)} (10 кредитов ElevenLabs = 1 кредит студии при наценке 1). Правка заменяет встроенное число; «Сбросить» возвращает его.
      </p>

      <div className="flex flex-col gap-2.5" data-testid="admin-el-filters">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="min-w-[220px] flex-1">
            <SearchField
              aria-label="Поиск модели"
              placeholder="Поиск по названию или ID модели"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onClear={() => setSearch("")}
              kbd={null}
            />
          </div>
          <SegmentedControl
            aria-label="Тип моделей"
            options={KIND_FILTER_OPTIONS}
            value={kindFilter}
            onValueChange={(v) => setKindFilter(v as KindFilter)}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={statusFilter === "custom"}
            onClick={() => toggleStatusFilter("custom")}
            className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              statusFilter === "custom"
                ? "border-[var(--yk-text)] bg-[var(--yk-text)] text-[var(--yk-bg)]"
                : "border-[var(--yk-border)] bg-[var(--yk-surface)] text-[var(--yk-text)]"
            }`}
          >
            Свои тарифы ({summary.customModels.size})
          </button>
          <button
            type="button"
            aria-pressed={statusFilter === "unsaved"}
            onClick={() => toggleStatusFilter("unsaved")}
            className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              statusFilter === "unsaved"
                ? "border-[var(--yk-text)] bg-[var(--yk-text)] text-[var(--yk-bg)]"
                : "border-[var(--yk-border)] bg-[var(--yk-surface)] text-[var(--yk-text)]"
            }`}
          >
            Не сохранено ({summary.unsavedModels.size})
          </button>
          {summary.invalidModels.size > 0 && (
            <button
              type="button"
              aria-pressed={statusFilter === "invalid"}
              onClick={() => toggleStatusFilter("invalid")}
              className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                statusFilter === "invalid"
                  ? "border-[var(--yk-danger,#d93829)] bg-[var(--yk-danger,#d93829)] text-white"
                  : "border-[var(--yk-danger,#d93829)] bg-[var(--yk-surface)] text-[var(--yk-danger,#d93829)]"
              }`}
            >
              С ошибкой ({summary.invalidModels.size})
            </button>
          )}
        </div>
      </div>

      {filteredModels.length === 0 ? (
        <EmptyState
          title="Ничего не найдено"
          description="Попробуйте изменить запрос или снять фильтры"
          actions={
            hasActiveFilter ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setKindFilter("all");
                  setStatusFilter("all");
                }}
              >
                Сбросить фильтры
              </Button>
            ) : undefined
          }
        />
      ) : (
        filteredModels.map(({ elModel, name, kind, videoModel, cells: modelCells }) => {
          const isOpen = openModels.has(elModel);
          const isCustom = summary.customModels.has(elModel);
          const isUnsaved = summary.unsavedModels.has(elModel);
          const isInvalid = summary.invalidModels.has(elModel);
          const minPrice = modelMinClientPrice(modelCells, working, previewMarkup);

          return (
            <details key={elModel} open={isOpen} className="rounded border border-[var(--yk-border)]" data-testid="admin-el-model">
              <summary
                className="flex cursor-pointer flex-wrap items-center justify-between gap-2 p-3 text-sm font-semibold"
                onClick={(e) => {
                  e.preventDefault();
                  toggleModel(elModel);
                }}
              >
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-[var(--yk-text)]">{name}</span>
                  {name !== elModel && <span className="font-mono text-xs font-normal text-[var(--yk-muted)]">{elModel}</span>}
                  <span className="text-xs font-normal text-[var(--yk-muted)]">· {kind === "video" ? "видео" : "картинки"}</span>
                </span>
                <span className="flex flex-wrap items-center gap-2 font-normal">
                  {minPrice !== null && (
                    <span className="text-xs tabular-nums text-[var(--yk-muted)]">
                      от {formatCredits(minPrice)} {kind === "video" ? "кр./сек" : "кр."}
                    </span>
                  )}
                  {isInvalid && <Chip tone="danger">Ошибка</Chip>}
                  {isUnsaved && !isInvalid && <Chip tone="live">Не сохранено</Chip>}
                  {isCustom && <Chip tone="neutral">Свой тариф</Chip>}
                </span>
              </summary>

              {isOpen && (
                <div className="p-3 pt-0">
                  {kind === "video" && videoModel && working.videos[elModel] && (
                    <VideoOrderPreview
                      videoModel={videoModel}
                      rates={working.videos[elModel]!}
                      savedMarkup={savedMarkup}
                      previewMarkup={previewMarkup}
                    />
                  )}

                  <div className="hidden overflow-x-auto md:block">
                    <Table aria-label={`Цены ${name}`}>
                      <TableHead>
                        <TableRow>
                          <TableHeaderCell>Вариант</TableHeaderCell>
                          <TableHeaderCell numeric>По умолчанию</TableHeaderCell>
                          <TableHeaderCell>Сейчас</TableHeaderCell>
                          <TableHeaderCell numeric>Клиенту</TableHeaderCell>
                          <TableHeaderCell>
                            <span className="sr-only">Действие</span>
                          </TableHeaderCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {modelCells.map((cell) => {
                          const base = cell.read(defaults);
                          const now = cell.read(working) ?? 0;
                          const cellInvalid = invalid.has(cell.key);
                          return (
                            <TableRow key={cell.key} data-testid="admin-el-price-row">
                              <TableCell>
                                {cell.variant}
                                <span className="block text-xs font-normal opacity-70">{cell.unit}</span>
                              </TableCell>
                              <TableCell numeric>{base === undefined ? "—" : formatCredits(base)}</TableCell>
                              <TableCell>
                                <div data-cell-key={cell.key}>
                                  <TextField
                                    aria-label={`${name}: ${cell.variant}`}
                                    size="sm"
                                    inputMode="numeric"
                                    value={texts[cell.key] ?? String(now)}
                                    onChange={(e) => edit(cell, e.target.value)}
                                    error={cellInvalid ? "Целое число больше нуля" : undefined}
                                  />
                                </div>
                              </TableCell>
                              <TableCell numeric>{renderClientPrice(now, cellInvalid)}</TableCell>
                              <TableCell>
                                {(base !== now || texts[cell.key] !== undefined) && (
                                  <Button type="button" variant="link" size="sm" onClick={() => resetCell(cell)}>
                                    Сбросить
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>

                  <ul className="m-0 flex list-none flex-col gap-2 p-0 md:hidden" aria-label={`Цены ${name}`}>
                    {modelCells.map((cell) => {
                      const base = cell.read(defaults);
                      const now = cell.read(working) ?? 0;
                      const cellInvalid = invalid.has(cell.key);
                      return (
                        <li
                          key={cell.key}
                          className="flex flex-col gap-2 rounded-md border border-[var(--yk-border)] bg-[var(--yk-surface)] p-3"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="text-sm font-medium text-[var(--yk-text)]">{cell.variant}</div>
                              <div className="text-xs text-[var(--yk-muted)]">
                                {cell.unit} · по умолчанию: {base === undefined ? "—" : formatCredits(base)}
                              </div>
                            </div>
                            {(base !== now || texts[cell.key] !== undefined) && (
                              <Button type="button" variant="link" size="sm" onClick={() => resetCell(cell)}>
                                Сбросить
                              </Button>
                            )}
                          </div>
                          <div className="flex items-end justify-between gap-3">
                            <div className="min-w-0 flex-1" data-cell-key={cell.key}>
                              <TextField
                                aria-label={`${name}: ${cell.variant}`}
                                size="sm"
                                inputMode="numeric"
                                value={texts[cell.key] ?? String(now)}
                                onChange={(e) => edit(cell, e.target.value)}
                                error={cellInvalid ? "Целое число больше нуля" : undefined}
                              />
                            </div>
                            <div className="shrink-0 text-right text-sm tabular-nums">{renderClientPrice(now, cellInvalid)}</div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </details>
          );
        })
      )}

      {invalid.size > 0 && (
        <Banner tone="danger">
          В {invalid.size === 1 ? "одной цене" : "нескольких ценах"} не целое число больше нуля: сначала исправьте
        </Banner>
      )}
      {!resetting && <ErrorBanner error={save.error} />}
      {saved && !hasUnsaved && !save.isPending && !save.error && (
        <Banner role="status" data-testid="admin-el-prices-saved">
          Сохранено. Открытые вкладки клиентов обновят цены сами
        </Banner>
      )}

      {hasUnsaved && (
        <div
          className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--yk-border)] bg-[var(--yk-surface)] px-4 py-3 shadow-lg"
          role="region"
          aria-label="Несохранённые изменения цен"
          data-testid="admin-el-sticky-bar"
        >
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium text-[var(--yk-text)]">Не сохранено строк: {summary.unsavedCellCount}</span>
            {invalid.size > 0 && (
              <Button type="button" variant="link" size="sm" onClick={focusFirstError}>
                К первой ошибке
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={save.isPending} onClick={discardDraft}>
              Отменить ввод
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={save.isPending && !resetting}
              disabled={!dirty || invalid.size > 0}
              onClick={() => save.mutate(overrides())}
            >
              Сохранить цены
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={resetting}
        title="Вернуть встроенные цены для всех моделей?"
        confirmLabel="Вернуть встроенные"
        tone="danger"
        loading={save.isPending}
        onClose={() => setResetting(false)}
        onConfirm={() => save.mutate({ images: {}, videos: {} })}
      >
        Все ваши переопределения заменятся встроенной таблицей ElevenLabs. Цены клиентов поменяются сразу.
        <ErrorBanner error={save.error} />
      </ConfirmDialog>
    </section>
  );
}
