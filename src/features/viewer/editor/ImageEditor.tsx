import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  ArrowCounterClockwiseIcon, ChartBarIcon, CircleHalfIcon, CropIcon, DropHalfIcon, MagicWandIcon,
  PaletteIcon, SelectionPlusIcon, SparkleIcon, SunIcon, TriangleIcon, XIcon,
} from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@ykurilov/ds-react";
import type { FeedItem } from "@shared/api/feed";
import type { MaskArea } from "@shared/api/image-masks";
import type { CropAspectId, CropFrame } from "@shared/crop";
import { hasText } from "@shared/photo-edit/annotations";
import { SECTIONS, type SectionId } from "@shared/photo-edit/controls";
import { normalizeRecipe, type EditRecipe } from "@shared/photo-edit/recipe";
import { autoAdjustments } from "@shared/photo-edit/stats";
import { tip } from "@/app/TipLayer";
import { applyResult, feedKeys } from "@/features/feed/cache";
import { rememberSavingPreview } from "@/features/feed/saving-previews";
import { CropControls, CropStage } from "../CropTool";
import { useViewerLayers } from "../layers";
import { errorText } from "../ViewerParts";
import { AnnotationView } from "./annotations/AnnotationLayer";
import { drawNotesOnThumb } from "./annotations/thumb";
import { useAnnotationFont } from "./annotations/useAnnotationFont";
import { applyAuto, changedSections, editOf, hasUnsavedEdit, resetSection, setLook, setLookAmount, startDraft, type EditorDraft, type Resume } from "./draft";
import { DiscardDialog, useEditorShell, type LeaveEditor } from "./editor-shared";
import { appendStroke, fillAreaIds, hasWaitingAreas, previewMasks, updatePart, usedAreas } from "./masks/mask-draft";
import { MaskOverlay, NO_ZOOM, type BrushSettings, type Zoom } from "./masks/MaskOverlay";
import { MaskChips, MasksPanel, PhoneMasksSheet, type MasksController } from "./masks/MasksPanel";
import { useAreaMasks } from "./masks/useAreaMasks";
import { useMaskThumbs } from "./masks/useMaskThumbs";
import { OpenMenuContext } from "./open-menu";
import { Histogram } from "./panels/Histogram";
import { LooksPanel } from "./panels/LooksPanel";
import { Disclosure, SectionBody, SectionPart, SUBS, subChanged, type SubId } from "./panels/Sections";
import { attemptAfter, isEarlierSave, nextAttempt, saveGate, sendImageEdit, type SaveAttempt } from "./save-edit";
import { cropThumb, releaseThumb, SAVING_THUMB_WAIT_MS, thumbWithin } from "./saving-thumb";
import { useEditPreview } from "./useEditPreview";
import "./editor.css";

const OPEN_POPUP = ".yk-overlay, .picker__pop, .mask-menu";
const HISTOGRAM_KEY = "editor-histogram";
const SAVING_THUMB_SIDE = 320;
const BRUSH: BrushSettings = { size: 0.08, feather: 50, flow: 100, erase: false };

type Tab = "looks" | "adjust" | "masks" | "crop";
type Group = "looks" | SectionId | "masks" | "crop";
export type { LeaveEditor } from "./editor-shared";

const TABS: { id: Tab; label: string }[] = [
  { id: "looks", label: "Стили" }, { id: "adjust", label: "Настройка" }, { id: "masks", label: "Выделения" }, { id: "crop", label: "Кадр" },
];
const GROUP_ICONS: Record<Group, typeof SunIcon> = {
  looks: SparkleIcon, light: SunIcon, color: PaletteIcon, detail: TriangleIcon, effects: CircleHalfIcon, masks: SelectionPlusIcon, crop: CropIcon,
};
const GROUPS: { id: Group; label: string }[] = [{ id: "looks", label: "Стили" }, ...SECTIONS, { id: "masks", label: "Выделения" }, { id: "crop", label: "Кадр" }];
const tabOf = (tool: Group): Tab => (SECTIONS.some((s) => s.id === tool) ? "adjust" : (tool as Tab));

export function hasEditorUnsavedWork(
  item: Pick<FeedItem, "width" | "height">,
  start: EditorDraft,
  draft: EditorDraft,
  areaStates?: Partial<Record<MaskArea, { status: string }>>,
): boolean {
  return hasUnsavedEdit(item, start, draft) || hasWaitingAreas(draft.recipe, areaStates);
}

export function ImageEditor({
  item, resume, phone, onClose, onSaved, leaveRef,
}: {
  item: FeedItem; resume?: Resume | null; phone: boolean; onClose: () => void;
  onSaved: (result: FeedItem, open: boolean) => void; leaveRef?: RefObject<LeaveEditor | null>;
}) {
  const client = useQueryClient(), host = useViewerLayers();
  const [tool, setTool] = useState<Group>(resume?.recipe?.look ? "looks" : "light");
  const [sheetClosed, setSheetClosed] = useState(false), [aspect, setAspect] = useState<CropAspectId>("free");
  const [draft, setDraft] = useState(() => startDraft(item, resume));
  const startRef = useRef(draft), savingRef = useRef(false), rootRef = useRef<HTMLDivElement>(null), attempt = useRef<SaveAttempt | null>(null);
  const [saving, setSaving] = useState(false), [error, setError] = useState<string | null>(null);
  const [before, setBefore] = useState({ hold: false, key: false });
  const [selectedMask, setSelectedMask] = useState<string | null>(null), [maskPart, setMaskPart] = useState(0);
  const [overlay, setOverlay] = useState(true), [sliding, setSliding] = useState(false);
  const [brush, setBrush] = useState(BRUSH), [zoom, setZoom] = useState<Zoom>(NO_ZOOM);
  const tab = tabOf(tool), group = sheetClosed ? null : tool;
  const chooseTab = (next: Tab) => { setTool((cur) => (next === "adjust" ? (tabOf(cur) === "adjust" ? cur : "light") : next)); setSheetClosed(false); };
  const chooseGroup = (next: Group | null) => { if (next) setTool(next); setSheetClosed(next === null); };

  const cropping = phone ? group === "crop" : tab === "crop", masksOpen = phone ? group === "masks" : tab === "masks";
  const areas = useAreaMasks(item);
  const { look, global, curve, mixer, grading, masks } = draft.recipe;
  const shownMasks = useMemo(() => previewMasks({ v: 2, masks }), [masks]);
  const recipe = useMemo(() => {
    const normal = normalizeRecipe({ v: 2, look, global, curve, mixer, grading });
    return shownMasks.length ? { ...normal, masks: shownMasks } : normal;
  }, [look, global, curve, mixer, grading, shownMasks]);

  const textNotes = hasText(draft.recipe.annotations), fontState = useAnnotationFont(textNotes), font = fontState.font, waitsFont = textNotes && !font;
  const showBefore = (before.hold || before.key) && !cropping;
  const showMask = masksOpen && overlay && !sliding && selectedMask && shownMasks.some((m) => m.id === selectedMask) ? selectedMask : null;
  const preview = useEditPreview(item, recipe, { frame: draft.frame, view: cropping ? "whole" : "frame", maskUrls: areas.urls, showMask, before: showBefore });
  const thumbs = useMaskThumbs(masksOpen ? (item.thumbUrl ?? item.previewUrl) : null, shownMasks, areas.urls);

  const { request: requestArea, ids: areaIds } = areas;
  useEffect(() => { if (masksOpen) requestArea("sky"); }, [masksOpen, requestArea]);
  useEffect(() => { for (const area of usedAreas(draft.recipe)) requestArea(area); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  useEffect(() => {
    const fill = (cur: typeof draft) => { const next = fillAreaIds(cur.recipe, areaIds); return next === cur.recipe ? cur : { ...cur, recipe: next }; };
    startRef.current = fill(startRef.current);
    setDraft(fill);
  }, [areaIds]);
  useEffect(() => { if (!masksOpen || !phone) setZoom(NO_ZOOM); }, [masksOpen, phone]);
  useEffect(() => { if (!phone) setSheetClosed(false); }, [phone]);

  const edit = editOf(item, draft), changed = changedSections(item, draft), nothingToSave = !edit || (!edit.frame && !edit.recipe);
  const waitsAreas = hasWaitingAreas(draft.recipe, areas.states);
  const saveControl = saveGate({ nothingToSave, saving, waitsFont, waitsAreas });
  const unsavedRef = useRef(false);
  unsavedRef.current = hasEditorUnsavedWork(item, startRef.current, draft, areas.states);

  const openMenu = useRef<(() => void) | null>(null);
  const { mounted, leaving, setLeaving, close } = useEditorShell({ onClose, leaveRef, savingRef, unsavedRef, rootRef, openMenuRef: openMenu });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "\\" && !e.repeat && !(e.target instanceof HTMLInputElement && e.target.type === "text") && !(e.target instanceof HTMLTextAreaElement)) {
        return setBefore((b) => ({ ...b, key: e.type === "keydown" }));
      }
      if (e.type !== "keydown" || e.key !== "Escape" || document.querySelector(OPEN_POPUP)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!savingRef.current) close();
    };
    const onBlur = () => setBefore({ hold: false, key: false });
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("keyup", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("keyup", onKey, true); window.removeEventListener("blur", onBlur); };
  }, [close]);

  const setFrame = (frame: CropFrame) => { if (!savingRef.current) { setError(null); setDraft((c) => ({ ...c, frame })); } };
  const changeRecipe = useCallback((change: (r: EditRecipe) => EditRecipe) => {
    if (!savingRef.current) { setError(null); setDraft((c) => ({ ...c, recipe: change(c.recipe) })); }
  }, []);
  const image = useMemo(() => ({ width: item.width, height: item.height }), [item.width, item.height]);
  const auto = () => { const px = preview.sample(); if (px) changeRecipe((r) => applyAuto(r, autoAdjustments(px))); };
  const resetAll = () => changeRecipe((r) => ({ v: 2, ...(r.masks ? { masks: r.masks } : {}), ...(r.annotations ? { annotations: r.annotations } : {}) }));

  const savingThumb = async (frame: CropFrame | undefined): Promise<string | null> => {
    if (preview.state !== "ready") return null;
    const shot = await preview.renderThumb(recipe, SAVING_THUMB_SIDE);
    const list = draft.recipe.annotations ?? [];
    const view = cropping ? { left: 0, top: 0, ...image } : draft.frame;
    const url = shot && list.length ? await drawNotesOnThumb(shot, list, image, view, font) : shot;
    return url && cropping && frame ? cropThumb(url, frame, item) : url;
  };

  const save = async () => {
    if (!edit || savingRef.current || saveControl.disabled) return;
    savingRef.current = true;
    const current = (attempt.current = nextAttempt(attempt.current, edit));
    setSaving(true);
    setError(null);
    const thumb = savingThumb(edit.frame).catch(() => null);
    try {
      const result = await sendImageEdit(item.id, edit, current);
      applyResult(client, result);
      if (result.status === "pending") {
        const early = await thumbWithin(thumb, SAVING_THUMB_WAIT_MS);
        if (early) rememberSavingPreview(result.id, early);
        else void thumb.then((late) => late && rememberSavingPreview(result.id, late));
      } else void thumb.then(releaseThumb);
      onSaved(result, mounted.current);
    } catch (failure) {
      attempt.current = attemptAfter(current, failure);
      if (isEarlierSave(failure)) void client.invalidateQueries({ queryKey: feedKeys.root });
      void thumb.then(releaseThumb);
      setError(errorText(failure, "Не получилось сохранить"));
      savingRef.current = false;
      setSaving(false);
    }
  };

  const setHold = (hold: boolean) => setBefore((b) => ({ ...b, hold }));
  const holdBefore = {
    onPointerDown: (e: ReactPointerEvent) => { if (e.button <= 0) setHold(true); },
    onPointerUp: () => setHold(false),
    onPointerCancel: () => setHold(false),
    onPointerLeave: () => setHold(false),
    onContextMenu: (e: ReactMouseEvent) => e.preventDefault(),
  };

  const masksController: MasksController = {
    recipe: draft.recipe, onRecipe: changeRecipe, areas, thumbs, selected: selectedMask,
    onSelect: (id, part = 0) => { setSelectedMask(id); setMaskPart(part); },
    part: maskPart, onPart: setMaskPart, overlay, onOverlay: setOverlay, onSliding: setSliding, brush, onBrush: setBrush,
  };
  const selected = draft.recipe.masks?.find((m) => m.id === selectedMask) ?? null;
  const activePart = selected ? (selected.parts[maskPart] ?? selected.parts[0] ?? null) : null;
  const activeIndex = selected?.parts[maskPart] ? maskPart : 0;
  const overlayPart = activePart && activePart.kind !== "ai" ? activePart : null;

  const picture = preview.state === "failed"
    ? <img className="crop__picture" src={item.previewUrl ?? item.thumbUrl ?? undefined} alt={item.prompt} draggable={false} />
    : <canvas key={preview.canvasKey} ref={preview.canvasRef} className="crop__picture" role="img" aria-label={item.prompt} data-testid="editor-picture" />;
  const noteList = draft.recipe.annotations ?? [];
  const stage = cropping ? (
    <CropStage item={item} frame={draft.frame} aspect={aspect} onFrame={setFrame} picture={<>{picture}<AnnotationView notes={noteList} image={image} view={{ left: 0, top: 0, ...image }} font={font} /></>} />
  ) : (
    <div
      className="editor__shot"
      style={{
        ["--shot-ratio" as string]: draft.frame.width / draft.frame.height,
        aspectRatio: `${draft.frame.width} / ${draft.frame.height}`,
        ...(phone && zoom.scale > 1 ? { transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` } : {}),
      } as CSSProperties}
      {...holdBefore}
      data-testid="editor-shot"
    >
      {picture}
      {masksOpen && (
        <MaskOverlay part={overlayPart} size={image} frame={draft.frame} brush={brush} phone={phone} zoom={zoom} onZoom={setZoom}
          onShape={(shape) => selectedMask && changeRecipe((r) => updatePart(r, selectedMask, activeIndex, shape))}
          onStroke={(stroke) => selectedMask && changeRecipe((r) => appendStroke(r, selectedMask, activeIndex, stroke))} />
      )}
      {!showBefore && <AnnotationView notes={noteList} image={image} view={draft.frame} font={font} />}
      {preview.state === "loading" && <span className="lr-badge lr-badge--wait">Готовлю картинку…</span>}
      {showBefore && <span className="lr-badge" data-testid="editor-before-badge">До</span>}
    </div>
  );

  const cropControls = <CropControls item={item} frame={draft.frame} aspect={aspect} onAspect={(next, frame) => { setAspect(next); setFrame(frame); }} />;
  const looks = (
    <LooksPanel recipe={draft.recipe} fallbackSrc={item.thumbUrl ?? item.previewUrl} renderThumb={preview.renderThumb}
      onLook={(id) => changeRecipe((r) => setLook(r, id, id ? (r.look?.id === id ? r.look.amount : 100) : 0))}
      onAmount={(amount) => changeRecipe((r) => setLookAmount(r, amount))} />
  );
  const fontNote = textNotes && fontState.failed && (
    <p className="crop__note crop__note--warn" role="alert" data-testid="editor-font-failed">
      {fontState.stale ? (
        <>Вышла новая версия студии — подписи не видны, сохранить их можно только после обновления страницы. Несохранённая правка пропадёт.{" "}
          <button type="button" className="annot__retry" onClick={() => window.location.reload()} data-testid="editor-font-reload">Обновить страницу</button></>
      ) : (
        <>Шрифт подписей не загрузился — подписи не видны, сохранить их пока нельзя.{" "}
          <button type="button" className="annot__retry" onClick={fontState.retry} data-testid="editor-font-retry">Повторить</button></>
      )}
    </p>
  );
  const errorNote = (error || fontNote) && (<>{fontNote}{error && <p className="crop__note crop__note--warn" role="alert" data-testid="editor-error">{error}</p>}</>);
  const saveButton = (
    <Button variant="primary" className="crop__run" onClick={() => void save()} loading={saving} disabled={saveControl.disabled}
      data-tip={saveControl.tip}
      data-testid="editor-save">
      Сохранить
    </Button>
  );
  const cancelButton = <Button variant="secondary" className="crop__run" onClick={close} disabled={saving} data-testid="editor-cancel">Отмена</Button>;

  const portal = (node: ReactNode) => createPortal(
    <OpenMenuContext value={openMenu}>
      {node}
      <DiscardDialog leaving={leaving} onClose={() => setLeaving(null)} testPrefix="editor" />
    </OpenMenuContext>,
    host,
  );

  if (phone) {
    return portal(
      <PhoneLayout rootRef={rootRef} stage={stage} group={group} onGroup={chooseGroup} changed={changed} recipe={draft.recipe} onRecipe={changeRecipe}
        histogram={<Histogram data={preview.histogram} />} looks={looks} crop={cropControls}
        masks={<PhoneMasksSheet c={masksController} />} maskChips={<MaskChips c={masksController} />}
        maskTitle={selected?.name ?? null} hasMasks={!!draft.recipe.masks?.length} onAuto={auto} autoReady={preview.state === "ready"}
        onBefore={setHold} before={showBefore} cancel={cancelButton} save={saveButton} error={errorNote} locked={saving} />,
    );
  }

  return portal(
    <div ref={rootRef} className="crop editor lr" role="dialog" aria-modal="true" aria-label="Редактор" tabIndex={-1} data-testid="image-editor">
      <div className="crop__stage" inert={saving}>{stage}</div>
      <aside className="crop__panel">
        <header className="crop__head editor__head">
          <div className="editor__tools" role="tablist" aria-label="Инструменты">
            {TABS.map((opt) => (
              <button key={opt.id} type="button" role="tab" className="editor__tool" aria-selected={tab === opt.id} onClick={() => chooseTab(opt.id)} disabled={saving} data-testid={`editor-tool-${opt.id}`}>
                {opt.label}
                {(opt.id === "adjust" ? changed.light || changed.color || changed.detail || changed.effects : changed[opt.id]) && <i className="editor__dot" aria-label="есть изменения" />}
              </button>
            ))}
          </div>
          <Button variant="ghost" icon={XIcon} {...tip("Закрыть")} onClick={close} disabled={saving} data-testid="editor-close" />
        </header>
        {tab !== "crop" && <DesktopHistogram data={<Histogram data={preview.histogram} />} />}
        <div className="editor__body" role="tabpanel" inert={saving}>
          {tab === "crop" ? cropControls : tab === "looks" ? looks : tab === "masks" ? <MasksPanel c={masksController} /> : (
            <DesktopAdjust recipe={draft.recipe} changed={changed} onRecipe={changeRecipe} onAuto={auto} autoReady={preview.state === "ready"} onReset={resetAll} />
          )}
        </div>
        {errorNote}
        <div className="crop__actions">{cancelButton}{saveButton}</div>
      </aside>
    </div>,
  );
}

function DesktopHistogram({ data }: { data: ReactNode }) {
  const [open, setOpen] = useState(() => localStorage.getItem(HISTOGRAM_KEY) !== "closed");
  return (
    <Disclosure label="Гистограмма" open={open} changed={false} testId="histogram-toggle" level="sub"
      onToggle={() => { localStorage.setItem(HISTOGRAM_KEY, open ? "closed" : "open"); setOpen(!open); }}>
      {data}
    </Disclosure>
  );
}

function DesktopAdjust({
  recipe, changed, onRecipe, onAuto, autoReady, onReset,
}: { recipe: EditRecipe; changed: ReturnType<typeof changedSections>; onRecipe: (change: (r: EditRecipe) => EditRecipe) => void; onAuto: () => void; autoReady: boolean; onReset: () => void }) {
  const [open, setOpen] = useState<Set<SectionId>>(() => new Set(["light"]));
  const any = changed.light || changed.color || changed.detail || changed.effects || changed.looks;
  return (
    <div className="tune" data-testid="adjust-panel">
      <div className="tune__quick">
        <Button variant="secondary" icon={MagicWandIcon} onClick={onAuto} disabled={!autoReady} data-tip="Подобрать баланс белого и свет по картинке" data-testid="editor-auto">Авто</Button>
        <Button variant="secondary" icon={ArrowCounterClockwiseIcon} onClick={onReset} disabled={!any} data-tip="Вернуть все ползунки и стиль" data-testid="editor-reset">Сбросить</Button>
      </div>
      {SECTIONS.map((s) => (
        <Disclosure key={s.id} level="section" label={s.label} open={open.has(s.id)} changed={changed[s.id]} testId={`section-${s.id}`}
          onToggle={() => setOpen((cur) => { const next = new Set(cur); if (next.has(s.id)) next.delete(s.id); else next.add(s.id); return next; })}>
          <SectionBody section={s.id} recipe={recipe} onRecipe={onRecipe} />
        </Disclosure>
      ))}
    </div>
  );
}

function PhoneLayout({
  rootRef, stage, group, onGroup, changed, recipe, onRecipe, histogram, looks, crop, masks, maskChips, maskTitle, hasMasks, onAuto, autoReady, onBefore, before, cancel, save, error, locked,
}: {
  rootRef: RefObject<HTMLDivElement | null>; stage: ReactNode; group: Group | null; onGroup: (g: Group | null) => void;
  changed: ReturnType<typeof changedSections>; recipe: EditRecipe; onRecipe: (c: (r: EditRecipe) => EditRecipe) => void;
  histogram: ReactNode; looks: ReactNode; crop: ReactNode; masks: ReactNode; maskChips: ReactNode; maskTitle: string | null; hasMasks: boolean;
  onAuto: () => void; autoReady: boolean; onBefore: (hold: boolean) => void; before: boolean; cancel: ReactNode; save: ReactNode; error: ReactNode; locked: boolean;
}) {
  const [subs, setSubs] = useState<Partial<Record<SectionId, SubId>>>({});
  const [showHistogram, setShowHistogram] = useState(false);
  const section = group && group !== "looks" && group !== "crop" && group !== "masks" ? group : null;
  const sub = section ? (subs[section] ?? "sliders") : null;
  const label = (group === "masks" && maskTitle) || (GROUPS.find((g) => g.id === group)?.label ?? "");

  return (
    <div ref={rootRef} className="crop editor lr lr--phone" role="dialog" aria-modal="true" aria-label="Редактор" tabIndex={-1} data-testid="image-editor">
      <header className="lr-top">
        {cancel}
        <button type="button" className="lr-before" aria-pressed={before} onPointerDown={() => onBefore(true)} onPointerUp={() => onBefore(false)}
          onPointerCancel={() => onBefore(false)} onPointerLeave={() => onBefore(false)} onContextMenu={(e) => e.preventDefault()} data-testid="editor-before">
          <DropHalfIcon aria-hidden />До
        </button>
        {save}
      </header>

      <div className="crop__stage" inert={locked}>{stage}</div>

      {group && (
        <section className="lr-sheet" aria-label={label} data-testid={`sheet-${group}`} inert={locked}>
          <div className="lr-sheet__head">
            {section && SUBS[section].length > 1 ? (
              <div className="lr-chips" role="tablist" aria-label={label}>
                {SUBS[section].map((opt) => (
                  <button key={opt.id} type="button" role="tab" className="lr-chip" aria-selected={sub === opt.id}
                    onClick={() => setSubs((c) => ({ ...c, [section]: opt.id }))} data-testid={`sub-${opt.id}`}>
                    {opt.label}{subChanged(recipe, section, opt.id) && <i className="editor__dot" aria-label="есть изменения" />}
                  </button>
                ))}
              </div>
            ) : <h2 className="lr-sheet__title">{label}</h2>}
            <div className="lr-sheet__tools">
              {section === "light" && (
                <>
                  <Button variant="ghost" icon={ChartBarIcon} aria-pressed={showHistogram} {...tip("Гистограмма")} onClick={() => setShowHistogram(!showHistogram)} data-testid="histogram-toggle" />
                  <Button variant="ghost" icon={MagicWandIcon} {...tip("Авто: баланс белого и свет")} onClick={onAuto} disabled={!autoReady} data-testid="editor-auto" />
                </>
              )}
              {section && <Button variant="ghost" icon={ArrowCounterClockwiseIcon} {...tip(`Сбросить «${label}»`)} disabled={!changed[section]} onClick={() => onRecipe((r) => resetSection(r, section))} data-testid="section-reset" />}
            </div>
          </div>
          <div className="lr-sheet__body">
            {section === "light" && showHistogram && histogram}
            {group === "looks" ? looks : group === "crop" ? crop : group === "masks" ? masks : section && sub ? <SectionPart section={section} sub={sub} recipe={recipe} onRecipe={onRecipe} /> : null}
          </div>
        </section>
      )}
      {error}
      {group === "masks" && hasMasks && <div className="lr-maskbar-lock" inert={locked}>{maskChips}</div>}

      <nav className="lr-strip" role="tablist" aria-label="Группы настроек">
        {GROUPS.map((opt) => {
          const Icon = GROUP_ICONS[opt.id];
          return (
            <button key={opt.id} type="button" role="tab" className="lr-strip__item" aria-selected={group === opt.id}
              onClick={() => onGroup(group === opt.id ? null : opt.id)} disabled={locked} data-testid={`editor-group-${opt.id}`}>
              <Icon className="lr-strip__icon" aria-hidden />
              <span>{opt.label}</span>
              {changed[opt.id] && <i className="editor__dot lr-strip__dot" aria-label="есть изменения" />}
            </button>
          );
        })}
      </nav>
    </div>
  );
}
