import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  ArrowCounterClockwiseIcon, ArrowUpRightIcon, CircleNotchIcon, EraserIcon, FrameCornersIcon, ImageIcon,
  MagicWandIcon, MinusIcon, PaintBrushIcon, PlusIcon, SlidersHorizontalIcon, SquareIcon, TextTIcon, TrashIcon, XIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox, SegmentedControl, Textarea } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import { editPriceOf, editReferenceLimit, type EditAction } from "@shared/brush-edit";
import { fitQualityResolution, qualityResolutionIssue, type PublicCatalog } from "@shared/catalog-core";
import { hasText, normalizeAnnotations } from "@shared/photo-edit/annotations";
import { maskAreaOf, type AiArea } from "@shared/photo-edit/controls";
import { EMPTY_RECIPE, type EditRecipe } from "@shared/photo-edit/recipe";
import { Credits } from "@/app/BalanceChip";
import { tip } from "@/app/TipLayer";
import { ModelPickerBody } from "@/features/model-sets";
import { ModelTrigger, ParamControl, Stepper } from "@/features/prompt-bar/controls";
import type { LaunchResult } from "@/features/prompt-bar/launch";
import { Picker } from "@/features/prompt-bar/Picker";
import { useBackToClose } from "@/features/prompt-bar/sheet-gestures";
import { promptBar, usePromptBar, type PromptSettings } from "@/features/prompt-bar/store";
import { perVariant, type ParamGroup } from "@/features/prompt-bar/video-options";
import { ReferenceStrip, StripNotice, useReferenceDrop, useUploading, VIDEO_ONLY_IN_VIDEO_MODE } from "@/features/references";
import { holdStaleReload } from "@/lib/staleBuildReload";
import { useSpendable } from "@/lib/wallet";
import { areaPending, areaStroke, BRUSH_AREAS, brushAreaKinds, brushAreaStatus, loadAreaAlpha, MARK_LABELS, withAreaStroke, type BrushAreaStatus } from "./brush-areas";
import { drawPicture, drawZone, editQuoteOf, editUnavailable, hasZone, launchBrushEdit, maskDataUrl, type BrushStroke, type BrushZone } from "./brush-edit";
import { brushPlan, spendZone, zoneOfAction } from "./brush-zones";
import { AnnotationLayer, AnnotationView } from "./editor/annotations/AnnotationLayer";
import { AnnotationsPanel } from "./editor/annotations/AnnotationsPanel";
import type { NoteTool } from "./editor/annotations/annotation-draft";
import { useAnnotationFont } from "./editor/annotations/useAnnotationFont";
import { useAnnotations } from "./editor/annotations/useAnnotations";
import { KindMenuButton } from "./editor/masks/MasksPanel";
import { useAreaMasks } from "./editor/masks/useAreaMasks";
import { DiscardDialog, useBeforeUnload } from "./editor/editor-shared";
import { useFocusInside, useViewerLayers } from "./layers";

const OPEN_POPUP = ".yk-overlay, .picker__pop, .add-menu, .mask-menu";
const SIZE_MIN = 0.015, SIZE_MAX = 0.2, SIZE_DEFAULT = 0.06, PAINT_COLOR = "#ff3b30";

type Tool = BrushStroke["mode"] | NoteTool;
const isNoteTool = (tool: Tool): tool is NoteTool => tool !== "paint" && tool !== "erase";
const TOOLS = [
  { value: "paint", label: "Кисть", icon: PaintBrushIcon },
  { value: "erase", label: "Ластик", icon: EraserIcon },
  { value: "arrow", label: "Стрелка", icon: ArrowUpRightIcon },
  { value: "rect", label: "Рамка", icon: SquareIcon },
  { value: "text", label: "Текст", icon: TextTIcon },
];
const closePopupLikeEscape = () => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

export function BrushEdit({ item, catalog, onClose, onLaunched }: { item: FeedItem; catalog: PublicCatalog; onClose: () => void; onLaunched: (result: LaunchResult) => boolean }) {
  const client = useQueryClient(), panel = usePromptBar(), uploading = useUploading();
  const [strokes, setStrokes] = useState<BrushStroke[]>([]);
  const [painted, setPainted] = useState(false), [erased, setErased] = useState(false);
  const [locked, setLocked] = useState(0);
  const [tool, setTool] = useState<Tool>("paint"), [mode, setMode] = useState<BrushStroke["mode"]>("paint");
  const [size, setSize] = useState(SIZE_DEFAULT), [clearing, setClearing] = useState(false);
  const [prompt, setPrompt] = useState(""), [keepRest, setKeepRest] = useState(true), [notesOnly, setNotesOnly] = useState(false);
  const [sending, setSending] = useState<EditAction | null>(null);
  const busy = sending !== null;
  const inFlight = useRef(false);

  const [noteRecipe, setNoteRecipe] = useState<EditRecipe>(EMPTY_RECIPE);
  const onNoteRecipe = useCallback((change: (r: EditRecipe) => EditRecipe) => setNoteRecipe(change), []);
  const noteFrame = useMemo(() => ({ left: 0, top: 0, width: item.width, height: item.height }), [item.width, item.height]);
  const noteImage = useMemo(() => ({ width: item.width, height: item.height }), [item.width, item.height]);
  const noting = isNoteTool(tool);
  const font = useAnnotationFont(tool === "text" || hasText(noteRecipe.annotations));
  const notesCtl = useAnnotations({
    recipe: noteRecipe, onRecipe: onNoteRecipe, frame: noteFrame, image: noteImage,
    font: font.font, fontFailed: font.failed, retryFont: font.retry, fontStale: font.stale, open: noting, locked: busy,
  });
  const notes = normalizeAnnotations(notesCtl.notes) ?? [], noted = notes.length > 0, boxed = notes.some((n) => n.kind === "rect");

  const spendable = useSpendable(), host = useViewerLayers();
  const rootRef = useRef<HTMLDivElement>(null), frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null), pictureRef = useRef<HTMLCanvasElement>(null), sourceRef = useRef<HTMLImageElement>(null);
  const scratch = useRef<HTMLCanvasElement | null>(null), ringRef = useRef<HTMLDivElement>(null);
  const live = useRef<{ pointerId: number; stroke: BrushStroke } | null>(null);
  const [frameWidth, setFrameWidth] = useState(0);

  const redraw = () => {
    const canvas = canvasRef.current, ctx = canvas?.getContext("2d"), picture = pictureRef.current?.getContext("2d");
    if (!canvas || !ctx || !picture) return;
    const all = live.current ? [...strokes, live.current.stroke] : strokes;
    drawZone(ctx, all, "paint", canvas.width, canvas.height, PAINT_COLOR);
    const source = sourceRef.current;
    scratch.current ??= document.createElement("canvas");
    drawPicture(picture, source?.complete && source.naturalWidth > 0 ? source : null, all, scratch.current);
  };
  const redrawRef = useRef(redraw);
  redrawRef.current = redraw;

  useLayoutEffect(() => {
    const frame = frameRef.current, canvas = canvasRef.current, picture = pictureRef.current;
    if (!frame || !canvas || !picture) return undefined;
    const fit = () => {
      const rect = frame.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(rect.width * ratio)), h = Math.max(1, Math.round(rect.height * ratio));
      setFrameWidth(rect.width);
      if (canvas.width === w && canvas.height === h && picture.width === w && picture.height === h) return;
      canvas.width = picture.width = w;
      canvas.height = picture.height = h;
      redrawRef.current();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  useEffect(redraw, [strokes]);

  useEffect(() => {
    if (promptBar.get().mode !== "image") promptBar.setMode("image");
    rootRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => holdStaleReload(), []);

  const unselectNote = useRef<() => boolean>(() => false);
  unselectNote.current = () => {
    if (!notesCtl.selected) return false;
    notesCtl.select(null);
    return true;
  };

  const [leaving, setLeaving] = useState<{ proceed: () => void } | null>(null);
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;
  const unsavedRef = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const requestClose = useCallback(() => {
    if (inFlight.current) return;
    if (!unsavedRef.current) return closeRef.current();
    setLeaving({ proceed: () => closeRef.current() });
  }, []);
  useBeforeUnload(() => unsavedRef.current || inFlight.current);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(OPEN_POPUP)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!unselectNote.current() && !inFlight.current) requestClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [requestClose]);

  const backRef = useRef<{ open: () => void } | null>(null);
  const onBack = useCallback((open: boolean) => {
    if (open) return;
    if (inFlight.current) { backRef.current?.open(); return; }
    if (leavingRef.current) { backRef.current?.open(); setLeaving(null); return; }
    const popup = document.querySelector(OPEN_POPUP);
    if (popup) { backRef.current?.open(); closePopupLikeEscape(); return; }
    if (unselectNote.current()) { backRef.current?.open(); return; }
    if (!unsavedRef.current) return closeRef.current();
    backRef.current?.open();
    setLeaving({ proceed: () => closeRef.current() });
  }, []);
  backRef.current = useBackToClose(true, onBack, "brushEdit");
  useFocusInside(rootRef);

  const commit = (next: BrushStroke[]) => {
    setStrokes(next);
    setPainted(hasZone(next, "paint", item.width, item.height));
    setErased(hasZone(next, "erase", item.width, item.height));
  };

  const areas = useAreaMasks(item);
  const [pick, setPick] = useState<{ kind: AiArea; mode: BrushZone; clear: boolean; applied: boolean; failed: boolean } | null>(null);
  const alphas = useRef(new Map<AiArea, Promise<HTMLCanvasElement>>());
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const pickState = pick ? areas.states[maskAreaOf(pick.kind)] : null;
  useEffect(() => {
    if (!pick || pick.applied || pick.failed || sending !== null || pickState?.status !== "ready" || !pickState.mask.url) return undefined;
    let alive = true;
    let loading = alphas.current.get(pick.kind);
    if (!loading) { loading = loadAreaAlpha(pickState.mask.url, false); alphas.current.set(pick.kind, loading); }
    loading.then(
      (alpha) => { if (!alive) return; commit(withAreaStroke(strokesRef.current, areaStroke(pick.kind, pick.mode, alpha, pick.clear))); setPick({ ...pick, applied: true }); },
      () => { alphas.current.delete(pick.kind); if (alive) setPick({ ...pick, failed: true }); },
    );
    return () => { alive = false; };
  }, [pick, pickState, sending]);

  const areaStatus: BrushAreaStatus | null = !pick ? null
    : pick.failed ? { text: "Не получилось загрузить выделение. Попробуйте ещё раз", busy: false, retry: true }
      : pickState?.status === "ready"
        ? pick.applied ? (pick.clear ? null : brushAreaStatus(pick.kind, pickState, pick.mode)) : brushAreaStatus(pick.kind, { status: "loading" }, pick.mode)
        : brushAreaStatus(pick.kind, pickState!, pick.mode);
  const pendingArea = areaPending(pick, pickState);

  const chooseTool = (next: Tool) => {
    setTool(next);
    if (!pendingArea) setPick(null);
    if (isNoteTool(next)) notesCtl.onTool(next);
    else { if (next !== mode) setClearing(false); setMode(next); }
  };

  const pointOf = (e: { clientX: number; clientY: number }) => {
    const r = frameRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (live.current) { live.current = null; return redraw(); }
    e.currentTarget.setPointerCapture(e.pointerId);
    live.current = { pointerId: e.pointerId, stroke: { mode, size, points: [pointOf(e)], ...(clearing ? { clear: true } : {}) } };
    redraw();
  };
  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const ring = ringRef.current, rect = frameRef.current?.getBoundingClientRect();
    if (ring && rect) { ring.style.transform = `translate(${e.clientX - rect.left}px, ${e.clientY - rect.top}px)`; ring.hidden = e.pointerType !== "mouse"; }
    const cur = live.current;
    if (!cur || cur.pointerId !== e.pointerId) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    for (const ev of events.length ? events : [e.nativeEvent]) cur.stroke.points.push(pointOf(ev));
    redraw();
  };
  const onUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const cur = live.current;
    if (!cur || cur.pointerId !== e.pointerId) return;
    live.current = null;
    commit([...strokes, cur.stroke]);
    if (!areaStatus?.busy) setPick(null);
  };

  const retryArea = () => {
    if (!pick) return;
    const area = maskAreaOf(pick.kind);
    if (pick.failed) {
      for (const { kind } of BRUSH_AREAS) if (maskAreaOf(kind) === area) alphas.current.delete(kind);
      areas.request(area, true);
      setPick({ ...pick, failed: false });
    } else areas.request(area);
  };
  const areaMenu = BRUSH_AREAS.filter(({ kind }) => brushAreaKinds(areas.states).includes(kind));

  const model = catalog.models.find((m) => m.id === panel.modelId);

  const references = panel.references, onlyNotes = noted && notesOnly, hasPrompt = prompt.trim().length > 0;
  unsavedRef.current = strokes.length > 0 || notesCtl.notes.length > 0 || hasPrompt || pendingArea;
  const plan = brushPlan({ painted, erased, hasPrompt, noted }), whole = plan.editWhole;
  const limit = model ? editReferenceLimit(model, references.length, { notes, notesOnly: onlyNotes, whole }) : null;
  const ask = { prompt, references: references.length, notes };
  const editQuote = editQuoteOf(item, panel, { ...ask, notesOnly: onlyNotes, whole, action: "edit" }, catalog);
  const removeQuote = editQuoteOf(item, panel, { ...ask, action: "remove" }, catalog);
  const waitBlocker = (uploading ? "Загружаем референсы…" : null) ?? (pendingArea ? "Дождитесь выделения" : null);
  const removeBlocker = removeQuote.blocker ?? waitBlocker, editBlocker = editQuote.blocker ?? waitBlocker, blocker = removeBlocker ?? editBlocker;
  const canAfford = (price: number | null) => price !== null && spendable >= price;
  const wholePicture = noted ? !painted && !boxed : whole && !erased && hasPrompt;
  const removeReady = removeBlocker === null && plan.removeEnabled && canAfford(removeQuote.price);
  const editReady = editBlocker === null && plan.editEnabled && canAfford(editQuote.price);
  const short = blocker === null && !canAfford(plan.main === "edit" ? editQuote.price : removeQuote.price);

  const canUndoStroke = strokes.length > locked;
  const undo = () => {
    if (pendingArea) return setPick(null);
    const undoStroke = () => commit(strokes.slice(0, -1));
    if (noting) return notesCtl.canUndo ? notesCtl.undo() : canUndoStroke && undoStroke();
    if (canUndoStroke) return undoStroke();
    return notesCtl.canUndo && notesCtl.undo();
  };

  const run = async (action: EditAction) => {
    const quote = action === "edit" ? editQuote : removeQuote;
    if (inFlight.current || !(action === "edit" ? editReady : removeReady) || quote.price === null) return;
    inFlight.current = true;
    setSending(action);
    try {
      const result = await launchBrushEdit(client, item, {
        modelId: panel.modelId, quality: panel.quality, resolution: panel.resolution, count: panel.count, action, prompt,
        referenceIds: references.map((r) => r.id), keepRest: keepRest && !wholePicture,
        mask: maskDataUrl(strokes, zoneOfAction(action), item.width, item.height),
        annotations: action === "edit" ? notes : undefined, notesOnly: action === "edit" && onlyNotes,
        expectedPrice: quote.price,
      });
      if (!onLaunched(result)) return;
      if (plan.closesAfter(action)) return onClose();
      const next = spendZone(strokes, zoneOfAction(action));
      commit(next);
      setLocked(next.length);
      if (action === "edit") { setPrompt(""); notesCtl.clear(); }
    } finally { inFlight.current = false; setSending(null); }
  };

  const set = (patch: Partial<PromptSettings>) => promptBar.setSettings(patch, catalog);
  const priceWith = (patch: Partial<PromptSettings>) =>
    editPriceOf(
      { ...panel, ...patch, ...(model ? fitQualityResolution(model, { quality: patch.quality ?? panel.quality, resolution: patch.resolution ?? panel.resolution }, patch.resolution ? "resolution" : "quality") : {}), count: 1, prompt, references: references.length, notes, notesOnly: onlyNotes, whole, source: { width: item.width, height: item.height } },
      catalog.markup, catalog.priceTable, catalog.models,
    );
  const qualityLabel = model?.qualities.find((q) => q.id === panel.quality)?.label;
  const groups: ParamGroup[] = model ? [
    ...(model.qualities.length > 0 && qualityLabel ? [{
      title: "Качество", icon: SlidersHorizontalIcon, width: 240, current: qualityLabel, value: panel.quality,
      onChange: (q: string) => set({ quality: q as PromptSettings["quality"] }),
      options: model.qualities.map((q) => ({ value: q.id, label: q.label, caption: perVariant(priceWith({ quality: q.id as PromptSettings["quality"] })) })),
    }] : []),
    {
      title: "Разрешение", icon: FrameCornersIcon, width: 220, current: panel.resolution, value: panel.resolution,
      onChange: (r: string) => set({ resolution: r as PromptSettings["resolution"] }),
      options: model.resolutions.map((r) => {
        const unavailable = qualityResolutionIssue(model, panel.quality, r);
        return unavailable ? { value: r, label: r, unavailable } : { value: r, label: r, caption: perVariant(priceWith({ resolution: r as PromptSettings["resolution"] })) };
      }),
    },
  ] : [];
  const modelOptions = catalog.models.map((m) => ({ id: m.id, name: m.name, note: m.note, icon: ImageIcon, unavailable: editUnavailable(m) ?? undefined }));
  const strip = { max: limit?.max, canAdd: (limit?.max ?? 0) > 0, slots: { image: Math.max(0, (limit?.max ?? 0) - references.length), video: 0 }, videoBlock: VIDEO_ONLY_IN_VIDEO_MODE };
  const drop = useReferenceDrop({ ...strip, canAdd: strip.canAdd && sending === null });
  const ringSize = size * frameWidth;

  const actionButton = (action: EditAction, label: string, ready: boolean, price: number | null, tipText: string, testId: string) => (
    <Button variant={plan.main === action ? "primary" : "secondary"} className="brush__run" onClick={() => void run(action)}
      loading={sending === action} disabled={!ready || sending !== null} data-tip={tipText} data-testid={testId}>
      {label}
      {price !== null && <><span aria-hidden="true"> · </span><Credits value={price} /></>}
    </Button>
  );

  return createPortal(
    <>
    <div ref={rootRef} className="brush" role="dialog" aria-modal="true" aria-label="Править кистью" tabIndex={-1}
      style={{ ["--brush-ratio" as string]: item.width / item.height } as CSSProperties} data-testid="brush-edit" {...drop}>
      <div className="brush__stage" inert={sending !== null}>
        <div ref={frameRef} className="brush__frame" style={{ aspectRatio: `${item.width} / ${item.height}` }}>
          {item.previewUrl && <img ref={sourceRef} className="brush__source" src={item.previewUrl} alt="" hidden onLoad={redraw} />}
          <canvas ref={pictureRef} className="brush__picture" role="img" aria-label={item.prompt} data-testid="brush-picture" />
          <canvas ref={canvasRef} className="brush__canvas" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}
            onPointerCancel={() => { live.current = null; redraw(); }} onPointerLeave={() => ringRef.current && (ringRef.current.hidden = true)} data-testid="brush-canvas" />
          <div ref={ringRef} className={`brush__ring${clearing ? " brush__ring--clear" : ""}`} hidden style={{ width: ringSize, height: ringSize, margin: -ringSize / 2 }} aria-hidden />
          {noting ? <AnnotationLayer c={notesCtl} /> : <AnnotationView notes={notesCtl.notes} image={noteImage} view={noteFrame} font={font.font} />}
        </div>
      </div>

      <aside className="brush__panel">
        <header className="brush__head">
          <strong>Править кистью</strong>
          <Button variant="ghost" icon={XIcon} {...tip("Закрыть")} onClick={requestClose} disabled={sending !== null} data-testid="brush-close" />
        </header>

        <div className="brush__tools" inert={sending !== null}>
          <SegmentedControl aria-label="Чем рисовать" size="sm" className="brush__tool-switch" options={TOOLS} value={tool} onValueChange={(v) => chooseTool(v as Tool)} data-testid="brush-tools" />
          {!noting && (
            <KindMenuButton label="Выделить" icon={MagicWandIcon} size="sm" className="brush__select" kinds={areaMenu}
              onPick={(kind) => { setPick({ kind: kind as AiArea, mode, clear: clearing, applied: false, failed: false }); areas.request(maskAreaOf(kind as AiArea)); }}
              disabled={areaMenu.length === 0 || pendingArea}
              disabledTip={pendingArea ? "Дождитесь выделения" : "Нейросеть не нашла, что выделить. Закрасьте вручную"} testId="brush-select" />
          )}
          <div className="brush__history">
            <Button variant="secondary" size="sm" icon={ArrowCounterClockwiseIcon} disabled={!pendingArea && !canUndoStroke && !notesCtl.canUndo}
              onClick={undo} {...tip("Отменить")} data-testid="brush-undo">
              <span className="brush__history-label">Отменить</span>
            </Button>
            <Button variant="secondary" size="sm" icon={TrashIcon} disabled={strokes.length === 0 && notesCtl.notes.length === 0}
              onClick={() => { commit([]); setLocked(0); setPick(null); notesCtl.clear(); }} {...tip("Очистить")} data-testid="brush-clear">
              <span className="brush__history-label">Очистить</span>
            </Button>
          </div>
          {!noting && (
            <div className="brush__stroke">
              <SegmentedControl aria-label={mode === "paint" ? "Кисть закрашивает или снимает" : "Ластик стирает или возвращает"} size="sm" className="brush__mark-switch"
                options={[{ value: "add", label: MARK_LABELS[mode].add, icon: PlusIcon }, { value: "clear", label: MARK_LABELS[mode].clear, icon: MinusIcon }]}
                value={clearing ? "clear" : "add"} onValueChange={(v) => setClearing(v === "clear")} data-testid="brush-mark" />
              <label className="brush__size">
                <span className="brush__size-label">Размер</span>
                <input type="range" min={SIZE_MIN} max={SIZE_MAX} step={0.005} value={size} onChange={(e) => setSize(Number(e.target.value))} data-testid="brush-size" />
              </label>
            </div>
          )}
        </div>
        {areaStatus && (
          <div className={`brush__note brush__area-status${areaStatus.retry ? " brush__note--warn" : ""}`} role="status" data-testid="brush-area-status">
            {areaStatus.busy && <CircleNotchIcon className="mask-spin" size={14} aria-hidden />}
            <span>{areaStatus.text}</span>
            {areaStatus.retry && <Button variant="secondary" size="sm" onClick={retryArea} data-testid="brush-area-retry">Повторить</Button>}
          </div>
        )}

        {noting && <AnnotationsPanel c={notesCtl} />}

        <Textarea label="Что сделать" rows={3} autoGrow value={prompt} onChange={(e) => setPrompt(e.target.value)} readOnly={sending !== null} data-testid="brush-prompt" />
        <Checkbox disabled={sending !== null || wholePicture} checked={keepRest && !wholePicture} onChange={(e) => setKeepRest(e.target.checked)} data-testid="brush-keep-rest">
          Сохранить остальное в точности
        </Checkbox>
        {wholePicture && (
          <p className="brush__note" data-testid="brush-whole">
            {noted ? "Есть только стрелки и подписи — нейросеть правит всю картинку." : "Ничего не выделено — изменится вся картинка."} Чтобы остальное не менялось, закрасьте или обведите рамкой, что изменить.
          </p>
        )}
        {noted && (
          <Checkbox disabled={sending !== null} checked={notesOnly} onChange={(e) => setNotesOnly(e.target.checked)} data-testid="brush-notes-only">Только картинка с пометками</Checkbox>
        )}

        <div className="brush__refs" role="group" aria-label="Референсы" inert={sending !== null}>
          <span className="brush__label yk-mono-label">Референсы</span>
          <ReferenceStrip frames={null} references={strip} notSentCount={0} />
        </div>
        {limit?.message && <StripNotice text={limit.message} testId="reference-limit" alert />}

        <div className="brush__settings" data-testid="brush-settings" inert={sending !== null}>
          <Picker title="Модель" value={panel.modelId} onChange={(modelId) => set({ modelId })} width={460}
            content={({ choose, mobile }) => <ModelPickerBody kind="image" models={modelOptions} value={panel.modelId} onChoose={choose} mobile={mobile} />}
            trigger={({ open, toggle }) => <ModelTrigger icon={ImageIcon} label={editQuote.modelName} open={open} toggle={toggle} testId="brush-model" />} />
          {groups.map((g) => <ParamControl key={g.title} group={g} />)}
          <Stepper value={panel.count} max={model?.maxCount ?? 1} onChange={(count) => set({ count })} />
        </div>

        {blocker && <p className="brush__note brush__note--warn" data-testid="brush-blocker">{blocker}</p>}
        {short && <p className="brush__note brush__note--warn" data-testid="brush-blocker">Не хватает кредитов</p>}
        {!blocker && !short && plan.hint && <p className="brush__note" data-testid="brush-hint">{plan.hint}</p>}

        <div className="brush__actions">
          {actionButton("remove", "Убрать", removeReady, removeQuote.price, "Стёртое исчезнет, на его месте будет фон", "brush-remove")}
          {actionButton("edit", "Изменить", editReady, editQuote.price, "Закрашенное или отмеченное изменится, как написано или показано пометками. Ничего не выделено — изменится вся картинка", "brush-run")}
        </div>
      </aside>
    </div>
    <DiscardDialog leaving={leaving} onClose={() => setLeaving(null)} testPrefix="brush" />
    </>,
    host,
  );
}
